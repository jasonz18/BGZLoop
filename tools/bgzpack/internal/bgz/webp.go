package bgz

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"bgzloop/tools/bgzpack/internal/toolchain"
)

// WebpOptions 与 pack.py 的 CLI 参数一一对应。
type WebpOptions struct {
	Input         string
	Output        string
	Width         int
	Height        int
	FPS           float64
	Quality       int
	Method        int
	ColorMatrix   string // auto / bt709 / bt601 / smpte170m / bt470bg
	Start         float64
	Duration      *float64
	MaxFrames     int
	KeepFrames    bool
	NoPoster      bool
	PosterQuality int // 未用，poster 直接复用首帧 WebP
	Tools         toolchain.Toolset
	OnProgress    func(Progress)
}

// WebpSummary 是 webp 打包产出的统计（字段名与 pack.py 的 JSON 输出一致，loop_seam 除外）。
type WebpSummary struct {
	Output        string  `json:"output"`
	Bytes         int64   `json:"bytes"`
	KB            int64   `json:"kb"`
	PosterBytes   int64   `json:"poster_bytes"`
	W             int     `json:"w"`
	H             int     `json:"h"`
	FPS           float64 `json:"fps"`
	Frames        int     `json:"frames"`
	AvgFrameBytes int     `json:"avg_frame_bytes"`
	Quality       int     `json:"quality"`
	Seconds       float64 `json:"seconds"`
}

var validColorMatrix = map[string]bool{
	"auto": true, "bt709": true, "bt601": true, "smpte170m": true, "bt470bg": true,
}

// PackWebp 复刻 tools/bgzpack/python/pack.py：ffmpeg 解帧成 PNG → cwebp 逐帧编码 → .bgz（magic webp）。
func PackWebp(ctx context.Context, o WebpOptions) (*WebpSummary, error) {
	t0 := time.Now()
	rep := func(stage string, frac float64, detail string) {
		if o.OnProgress != nil {
			o.OnProgress(Progress{Stage: stage, Frac: frac, Detail: detail})
		}
	}
	if err := o.Tools.RequireWebp(); err != nil {
		return nil, err
	}
	if o.FPS <= 0 {
		return nil, errors.New("--fps must be > 0")
	}
	if o.Height <= 0 {
		return nil, errors.New("--height must be > 0")
	}
	if o.Method < 0 {
		o.Method = 0
	}
	if o.Method > 6 {
		o.Method = 6
	}
	if o.ColorMatrix == "" {
		o.ColorMatrix = "auto"
	}
	if !validColorMatrix[o.ColorMatrix] {
		return nil, fmt.Errorf("invalid --color-matrix %q", o.ColorMatrix)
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
		outW = int(float64(o.Height)*float64(info.Width)/float64(info.Height)/2+0.5) * 2
	}
	outH := o.Height
	nExp := int(math.RoundToEven(dur * o.FPS))
	if nExp < 1 {
		nExp = 1
	}
	if o.MaxFrames > 0 && nExp > o.MaxFrames {
		nExp = o.MaxFrames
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

	tmp, err := os.MkdirTemp("", "bgz-webp-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	pngDir := filepath.Join(tmp, "png")
	webpDir := filepath.Join(tmp, "webp")
	if err := os.MkdirAll(pngDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(webpDir, 0o755); err != nil {
		return nil, err
	}

	vf := fmt.Sprintf("fps=%s,scale=%d:%d:flags=lanczos", fmtG(o.FPS, 6), outW, outH)
	if o.ColorMatrix != "auto" {
		vf += ":in_color_matrix=" + o.ColorMatrix
	}
	args := []string{
		"-v", "error", "-nostdin", "-progress", "pipe:1", "-nostats", "-y",
		"-ss", fmtG(o.Start, -1), "-i", o.Input, "-t", fmtG(dur+0.5, -1),
		"-an", "-vf", vf, "-frames:v", strconv.Itoa(nExp),
		filepath.Join(pngDir, "f_%04d.png"),
	}
	rep("encoding", 0.02, "ffmpeg 解码帧序列")
	if err := runEncode(ctx, o.Tools.FFmpeg, args, dur+0.5, func(frac float64) {
		rep("encoding", 0.02+0.3*frac, "ffmpeg 解码帧序列")
	}); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(pngDir)
	if err != nil {
		return nil, err
	}
	var pngs []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".png") {
			pngs = append(pngs, filepath.Join(pngDir, e.Name()))
		}
	}
	sort.Strings(pngs)
	n := len(pngs)
	if n == 0 {
		return nil, errors.New("no frames decoded")
	}

	// 并行 cwebp（线程数上限 8，与 python 版一致）
	type job struct {
		i int
		p string
	}
	jobs := make(chan job)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var firstErr error
	doneCh := make(chan int, n)
	workers := runtime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 1 {
		workers = 1
	}
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobs {
				mu.Lock()
				failed := firstErr != nil
				mu.Unlock()
				if failed {
					doneCh <- j.i
					continue
				}
				dst := filepath.Join(webpDir, fmt.Sprintf("f%04d.webp", j.i))
				_, err := runQuiet(ctx, o.Tools.Cwebp, "-quiet", "-q", strconv.Itoa(o.Quality), "-m", strconv.Itoa(o.Method), "-mt", j.p, "-o", dst)
				if err != nil {
					mu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					mu.Unlock()
				}
				doneCh <- j.i
			}
		}()
	}
	go func() {
		for i, p := range pngs {
			jobs <- job{i, p}
		}
		close(jobs)
	}()
	for i := 0; i < n; i++ {
		<-doneCh
		rep("encoding", 0.32+0.56*float64(i+1)/float64(n), fmt.Sprintf("WebP 编码 %d/%d", i+1, n))
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	rep("packing", 0.9, "写入容器")

	chunks := make([][]byte, n)
	totalPayload := 0
	for i := 0; i < n; i++ {
		b, err := os.ReadFile(filepath.Join(webpDir, fmt.Sprintf("f%04d.webp", i)))
		if err != nil {
			return nil, err
		}
		chunks[i] = b
		totalPayload += len(b)
	}
	q := o.Quality
	man := Manifest{
		V: 1, W: outW, H: outH, FPS: o.FPS, N: n, Codec: "webp", Q: &q,
		Loop: true, Dur: roundTo(float64(n)/o.FPS, 3),
	}
	total, err := writeContainer(outPath, MagicWebp, formatWebpManifest(man), chunks)
	if err != nil {
		return nil, err
	}
	posterBytes := int64(0)
	if !o.NoPoster {
		poster := filepath.Join(outDir, stem+".poster.webp")
		if err := os.WriteFile(poster, chunks[0], 0o644); err != nil {
			return nil, err
		}
		posterBytes = int64(len(chunks[0]))
	}
	if o.KeepFrames {
		dst := filepath.Join(outDir, stem+".frames")
		_ = os.RemoveAll(dst)
		if err := os.MkdirAll(dst, 0o755); err != nil {
			return nil, err
		}
		for i := 0; i < n; i++ {
			if err := os.WriteFile(filepath.Join(dst, fmt.Sprintf("f%d.webp", i)), chunks[i], 0o644); err != nil {
				return nil, err
			}
		}
	}
	rep("done", 1, "完成")
	return &WebpSummary{
		Output: outPath, Bytes: total, KB: int64(math.RoundToEven(float64(total) / 1024)), PosterBytes: posterBytes,
		W: outW, H: outH, FPS: o.FPS, Frames: n, AvgFrameBytes: totalPayload / n,
		Quality: o.Quality, Seconds: roundTo(time.Since(t0).Seconds(), 1),
	}, nil
}
