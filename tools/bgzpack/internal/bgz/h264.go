package bgz

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"bgzloop/tools/bgzpack/internal/toolchain"
)

// Progress 是打包各阶段的上报；Stage 取值：probe / encoding / packing / poster / done。
type Progress struct {
	Stage  string
	Frac   float64 // 0..1（全局进度）
	Detail string
}

// H264Options 与 pack_h264.py 的 CLI 参数一一对应。
type H264Options struct {
	Input         string
	Output        string
	Width         int // 0 = 按 --height 等比推算
	Height        int
	FPS           float64
	CRF           int
	GOP           int
	AllIntra      bool
	Preset        string
	Start         float64
	Duration      *float64
	Threads       int
	PosterQuality int
	NoPoster      bool
	KeepH264      string
	Tools         toolchain.Toolset
	OnProgress    func(Progress)
}

// H264Summary 是 h264 打包产出的统计（字段名与 pack_h264.py 的 JSON 输出一致）。
type H264Summary struct {
	Output      string  `json:"output"`
	Bytes       int64   `json:"bytes"`
	KB          int64   `json:"kb"`
	PosterBytes int64   `json:"poster_bytes"`
	W           int     `json:"w"`
	H           int     `json:"h"`
	FPS         float64 `json:"fps"`
	Frames      int     `json:"frames"`
	AvgAUBytes  int     `json:"avg_au_bytes"`
	Codec       string  `json:"codec"`
	AllIntra    bool    `json:"allIntra"`
	GOP         int     `json:"gop"`
	Keyframes   int     `json:"keyframes"`
	H264Bytes   int     `json:"h264_bytes"`
	Crf         int     `json:"crf"`
	Seconds     float64 `json:"seconds"`
}

type nalUnit struct {
	start, end int
	codeLen    int
	typ        byte
}

type accessUnit struct {
	start, end int
	types      []byte
}

// parseNals 扫描 Annex-B 起始码（00 00 01 或 00 00 00 01），与 pack_h264.py 同语义。
func parseNals(buf []byte) []nalUnit {
	n := len(buf)
	var pos [][2]int // [offset, startCodeLen]
	i := 0
	for i+2 < n {
		if buf[i] == 0 && buf[i+1] == 0 {
			if buf[i+2] == 1 {
				pos = append(pos, [2]int{i, 3})
				i += 3
				continue
			}
			if i+3 < n && buf[i+2] == 0 && buf[i+3] == 1 {
				pos = append(pos, [2]int{i, 4})
				i += 4
				continue
			}
		}
		i++
	}
	nals := make([]nalUnit, 0, len(pos))
	for k, p := range pos {
		a, cl := p[0], p[1]
		b := n
		if k+1 < len(pos) {
			b = pos[k+1][0]
		}
		if a+cl >= n {
			break
		}
		nals = append(nals, nalUnit{start: a, end: b, codeLen: cl, typ: buf[a+cl] & 0x1F})
	}
	return nals
}

// splitAus 以 AUD(type 9) 为 AU 起点；无 AUD 时回退到 SPS(7) 或「前一 NAL 非 VCL 的 VCL」。
func splitAus(buf []byte, nals []nalUnit) ([]accessUnit, bool, error) {
	hasAud := false
	for _, nu := range nals {
		if nu.typ == 9 {
			hasAud = true
			break
		}
	}
	var firsts []int
	prevVCL := false
	for idx, nu := range nals {
		startsNew := false
		if hasAud {
			startsNew = nu.typ == 9
		} else {
			if nu.typ == 7 || nu.typ == 9 {
				startsNew = true
			} else if (nu.typ == 1 || nu.typ == 5) && !prevVCL {
				startsNew = true
			}
		}
		if startsNew {
			firsts = append(firsts, idx)
		}
		prevVCL = nu.typ == 1 || nu.typ == 5
	}
	if len(firsts) == 0 {
		return nil, hasAud, errors.New("no access unit boundary found (no AUD/SPS/IDR); re-encode with -x264-params aud=1")
	}
	if firsts[0] != 0 {
		return nil, hasAud, errors.New("leading NAL units before first access unit; re-encode with aud=1")
	}
	aus := make([]accessUnit, 0, len(firsts))
	for k, si := range firsts {
		ei := len(nals)
		if k+1 < len(firsts) {
			ei = firsts[k+1]
		}
		s := nals[si].start
		e := len(buf)
		if ei < len(nals) {
			e = nals[ei].start
		}
		types := make([]byte, 0, ei-si)
		for j := si; j < ei; j++ {
			types = append(types, nals[j].typ)
		}
		aus = append(aus, accessUnit{start: s, end: e, types: types})
	}
	return aus, hasAud, nil
}

// codecString 由首个 SPS 的 profile_idc / constraint_flags / level_idc 拼 avc1.PPCCLL（跳过 NAL 头 1 字节）。
func codecString(nals []nalUnit, buf []byte) (string, error) {
	var sps *nalUnit
	for i := range nals {
		if nals[i].typ == 7 {
			sps = &nals[i]
			break
		}
	}
	if sps == nil {
		return "", errors.New("no SPS (NAL type 7) found; cannot derive codec string")
	}
	body := sps.end - (sps.start + sps.codeLen)
	if body < 4 {
		return "", errors.New("SPS NAL too short to parse profile/level")
	}
	o := sps.start + sps.codeLen
	return fmt.Sprintf("avc1.%02X%02X%02X", buf[o+1], buf[o+2], buf[o+3]), nil
}

func hasIDR(types []byte) bool {
	for _, t := range types {
		if t == 5 {
			return true
		}
	}
	return false
}

func fmtG(f float64, prec int) string {
	return strconv.FormatFloat(f, 'g', prec, 64)
}

// PackH264 复刻 tools/bgzpack/python/pack_h264.py：ffmpeg(libx264, annex-b) → 按 AU 切 → .bgz + poster。
func PackH264(ctx context.Context, o H264Options) (*H264Summary, error) {
	t0 := time.Now()
	rep := func(stage string, frac float64, detail string) {
		if o.OnProgress != nil {
			o.OnProgress(Progress{Stage: stage, Frac: frac, Detail: detail})
		}
	}
	if err := o.Tools.RequireH264(); err != nil {
		return nil, err
	}
	if o.FPS <= 0 {
		return nil, errors.New("--fps must be > 0")
	}
	if o.Height <= 0 {
		return nil, errors.New("--height must be > 0")
	}
	if _, err := os.Stat(o.Input); err != nil {
		return nil, fmt.Errorf("input not readable: %w", err)
	}
	rep("probe", 0.01, "读取源视频信息")
	info, err := Probe(ctx, o.Tools.FFprobe, o.Input)
	if err != nil {
		return nil, err
	}
	if info.Width <= 0 || info.Height <= 0 {
		return nil, errors.New("invalid source dimensions")
	}
	dur := 0.0
	if o.Duration != nil {
		dur = *o.Duration
	} else {
		dur = info.Duration - o.Start
		if dur < 0 {
			dur = 0
		}
	}
	if dur <= 0 {
		return nil, errors.New("empty duration")
	}
	outW := o.Width
	if outW == 0 {
		outW = int(math.RoundToEven(float64(o.Height)*float64(info.Width)/float64(info.Height)/2)) * 2
	}
	outH := o.Height
	if outW%2 != 0 || outH%2 != 0 {
		return nil, fmt.Errorf("H.264 4:2:0 requires even dimensions, got %dx%d", outW, outH)
	}
	nExp := int(math.RoundToEven(dur * o.FPS))
	if nExp < 1 {
		nExp = 1
	}
	gopEff := o.GOP
	if o.AllIntra {
		gopEff = 1
	}
	if gopEff < 1 {
		gopEff = 1
	}
	preset := o.Preset
	if preset == "" {
		preset = "slow"
	}
	threads := o.Threads
	if threads <= 0 {
		threads = 4
	}
	if o.PosterQuality <= 0 {
		o.PosterQuality = 72
	}

	outPath, err := filepath.Abs(o.Output)
	if err != nil {
		return nil, err
	}
	outDir := filepath.Dir(outPath)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, err
	}
	stem := strings.TrimSuffix(filepath.Base(outPath), filepath.Ext(outPath))

	tmp, err := os.MkdirTemp("", "bgz-h264-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)

	h264Path := filepath.Join(tmp, "out.h264")
	vf := fmt.Sprintf("fps=%s,scale=%d:%d:flags=lanczos", fmtG(o.FPS, 6), outW, outH)
	args := []string{
		"-v", "error", "-nostdin", "-progress", "pipe:1", "-nostats", "-y",
		"-ss", fmtG(o.Start, -1), "-i", o.Input,
		"-t", fmtG(dur, -1), "-an", "-frames:v", strconv.Itoa(nExp),
		"-vf", vf, "-c:v", "libx264", "-preset", preset,
		"-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0",
		"-crf", strconv.Itoa(o.CRF), "-g", strconv.Itoa(gopEff), "-keyint_min", strconv.Itoa(gopEff),
		"-sc_threshold", "0", "-refs", "1", "-threads", strconv.Itoa(threads),
		"-fflags", "+bitexact",
	}
	if o.AllIntra {
		args = append(args, "-x264-params", "aud=1:keyint=1:min-keyint=1:scenecut=0")
	} else {
		args = append(args, "-x264-params", "aud=1:open-gop=0")
	}
	args = append(args, "-f", "h264", h264Path)

	rep("encoding", 0.03, "ffmpeg libx264 编码中")
	if err := runEncode(ctx, o.Tools.FFmpeg, args, dur, func(frac float64) {
		rep("encoding", 0.03+0.72*frac, "ffmpeg libx264 编码中")
	}); err != nil {
		return nil, err
	}
	rep("packing", 0.78, "切分访问单元并写入容器")

	buf, err := os.ReadFile(h264Path)
	if err != nil {
		return nil, err
	}
	nals := parseNals(buf)
	if len(nals) == 0 {
		return nil, errors.New("ffmpeg produced no NAL units")
	}
	aus, usedAud, err := splitAus(buf, nals)
	if err != nil {
		return nil, err
	}
	if !usedAud {
		fmt.Fprintln(os.Stderr, "bgzpack: warning: no AUD found, used SPS/VCL fallback boundary")
	}
	codec, err := codecString(nals, buf)
	if err != nil {
		return nil, err
	}
	n := len(aus)
	if n != nExp {
		fmt.Fprintf(os.Stderr, "bgzpack: warning: expected %d frames, got %d\n", nExp, n)
	}
	var keys []int
	for i, au := range aus {
		if hasIDR(au.types) {
			keys = append(keys, i)
		}
	}
	if o.AllIntra {
		if len(keys) != n {
			return nil, fmt.Errorf("--all-intra but only %d/%d access units contain an IDR slice", len(keys), n)
		}
	} else {
		mismatch := len(keys) != (n+gopEff-1)/gopEff
		if !mismatch {
			for k, v := range keys {
				if v != k*gopEff {
					mismatch = true
					break
				}
			}
		}
		if mismatch {
			return nil, fmt.Errorf("keyframe layout mismatch: got %v (%d), expected every %d frames", firstN(keys, 6), len(keys), gopEff)
		}
	}

	gopCP, crfCP := gopEff, o.CRF
	allIntraCP := o.AllIntra
	man := Manifest{
		V: 1, W: outW, H: outH, FPS: o.FPS, N: n, Codec: codec, Fmt: "annexb",
		AllIntra: &allIntraCP, GOP: &gopCP, Loop: true, Dur: roundTo(float64(n)/o.FPS, 3), Crf: &crfCP,
	}
	if !o.AllIntra {
		man.Keyfrm = keys
	}
	mj := formatH264Manifest(man)

	chunks := make([][]byte, n)
	var payloadBytes int
	for i, au := range aus {
		chunks[i] = buf[au.start:au.end]
		payloadBytes += au.end - au.start
	}
	total, err := writeContainer(outPath, MagicH264, mj, chunks)
	if err != nil {
		return nil, err
	}
	rep("poster", 0.9, "生成首帧 poster")

	posterBytes := int64(0)
	if !o.NoPoster {
		poster := filepath.Join(outDir, stem+".poster.webp")
		png := filepath.Join(tmp, "poster.png")
		if out, err := runQuiet(ctx, o.Tools.FFmpeg, "-v", "error", "-y", "-nostdin", "-i", h264Path, "-frames:v", "1", png); err != nil {
			return nil, err
		} else {
			_ = out
		}
		if _, err := runQuiet(ctx, o.Tools.Cwebp, "-quiet", "-q", strconv.Itoa(o.PosterQuality), "-m", "4", png, "-o", poster); err != nil {
			return nil, fmt.Errorf("poster: %w (use -no-poster to skip)", err)
		}
		if st, err := os.Stat(poster); err == nil {
			posterBytes = st.Size()
		}
	}
	if o.KeepH264 != "" {
		if err := os.MkdirAll(filepath.Dir(o.KeepH264), 0o755); err == nil {
			if err := os.WriteFile(o.KeepH264, buf, 0o644); err != nil {
				return nil, fmt.Errorf("keep-h264: %w", err)
			}
		}
	}
	rep("done", 1, "完成")
	return &H264Summary{
		Output: outPath, Bytes: total, KB: int64(math.RoundToEven(float64(total) / 1024)), PosterBytes: posterBytes,
		W: outW, H: outH, FPS: o.FPS, Frames: n, AvgAUBytes: payloadBytes / n,
		Codec: codec, AllIntra: o.AllIntra, GOP: gopEff, Keyframes: len(keys),
		H264Bytes: len(buf), Crf: o.CRF, Seconds: roundTo(time.Since(t0).Seconds(), 1),
	}, nil
}

func firstN(a []int, n int) []int {
	if len(a) < n {
		return a
	}
	return a[:n]
}

// runQuiet 运行外部命令并在失败时带上 stderr 尾部。
func runQuiet(ctx context.Context, bin string, args ...string) (string, error) {
	var out, errb bytes.Buffer
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		short := args
		if len(short) > 3 {
			short = short[:3]
		}
		return "", fmt.Errorf("%s %s ... failed: %v\n%s", filepath.Base(bin), strings.Join(short, " "), err, tail(errb.String(), 800))
	}
	return out.String(), nil
}

type tailBuf struct {
	b []byte
	n int
}

func (t *tailBuf) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > t.n {
		t.b = t.b[len(t.b)-t.n:]
	}
	return len(p), nil
}
func (t *tailBuf) String() string { return string(t.b) }

// runEncode 运行 ffmpeg 并从 -progress pipe:1 读取编码进度。
func runEncode(ctx context.Context, bin string, args []string, totalDur float64, onFrac func(float64)) error {
	cmd := exec.CommandContext(ctx, bin, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	errb := &tailBuf{n: 8192}
	cmd.Stderr = errb
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start ffmpeg: %w", err)
	}
	sc := bufio.NewScanner(stdout)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "out_time_us=") {
			// 首帧前 ffmpeg 会输出负数时间，直接忽略
			v, err := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(line, "out_time_us=")), 10, 64)
			if err == nil && v >= 0 && totalDur > 0 {
				frac := float64(v) / (totalDur * 1e6)
				if frac > 1 {
					frac = 1
				}
				onFrac(frac)
			}
		}
	}
	_ = sc.Err()
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("ffmpeg encode failed: %v\n%s", err, tail(errb.String(), 800))
	}
	onFrac(1)
	return nil
}
