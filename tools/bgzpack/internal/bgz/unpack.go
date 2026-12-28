package bgz

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// UnpackOptions 与 tools/bgzpack/python/unpack.py 的主要参数对齐。
type UnpackOptions struct {
	Input  string
	Output string // 为空则解到 <stem>_frames/
	Frame  *int   // 非 nil 时只导出该帧（0-based）
}

// UnpackResult 是解包统计（字段名与 tools/bgzpack/python/unpack.py 一致）。
type UnpackResult struct {
	Input     string   `json:"input"`
	Bytes     int64    `json:"bytes"`
	W         int      `json:"w"`
	H         int      `json:"h"`
	FPS       float64  `json:"fps"`
	Frames    int      `json:"frames"`
	Duration  *float64 `json:"duration,omitempty"`
	Codec     string   `json:"codec,omitempty"`
	Quality   *int     `json:"quality,omitempty"`
	Extracted int      `json:"extracted"`
	Output    string   `json:"output"`
}

// Unpack 从 webp 帧包（magic "webp" / 旧 "BGZ1"，或 STORE zip）
// 导出独立 WebP 帧与 manifest.json。只做切片，不解码像素，因此无需 Pillow/numpy。
func Unpack(o UnpackOptions) (*UnpackResult, error) {
	buf, err := os.ReadFile(o.Input)
	if err != nil {
		return nil, err
	}
	man, frames, rawMan, err := parseWebpPack(buf)
	if err != nil {
		return nil, err
	}
	if mode, _ := man["mode"].(string); mode == "mc_delta" {
		return nil, errors.New("mc_delta 帧包需要像素级差分重建，bgzpack 暂不支持；请保留 Python unpack.py 处理该实验格式")
	}
	n := len(frames)
	targets := make([]int, 0, n)
	if o.Frame != nil {
		i := *o.Frame
		if i < 0 || i >= n {
			return nil, fmt.Errorf("frame %d out of range (0..%d)", i, n-1)
		}
		targets = append(targets, i)
	} else {
		for i := 0; i < n; i++ {
			targets = append(targets, i)
		}
	}

	inAbs, err := filepath.Abs(o.Input)
	if err != nil {
		return nil, err
	}
	out := o.Output
	if out == "" {
		stem := strings.TrimSuffix(filepath.Base(inAbs), filepath.Ext(inAbs))
		out = filepath.Join(filepath.Dir(inAbs), stem+"_frames")
	}
	if err := os.MkdirAll(out, 0o755); err != nil {
		return nil, err
	}
	for _, i := range targets {
		dst := filepath.Join(out, fmt.Sprintf("f%04d.webp", i))
		if err := os.WriteFile(dst, frames[i], 0o644); err != nil {
			return nil, err
		}
	}
	var mj []byte
	if len(rawMan) > 0 {
		mj, err = formatPythonManifest(rawMan, len(buf))
	} else {
		mj, err = marshalManifest(man)
	}
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(out, "manifest.json"), mj, 0o644); err != nil {
		return nil, err
	}
	outAbs, err := filepath.Abs(out)
	if err != nil {
		return nil, err
	}
	res := &UnpackResult{
		Input:     inAbs,
		Bytes:     int64(len(buf)),
		Frames:    n,
		Extracted: len(targets),
		Output:    outAbs,
	}
	res.W, _ = intField(man, "w")
	res.H, _ = intField(man, "h")
	res.FPS, _ = floatField(man, "fps")
	if v, ok := floatField(man, "dur"); ok {
		res.Duration = &v
	}
	if v, ok := man["codec"].(string); ok {
		res.Codec = v
	}
	if v, ok := intField(man, "q"); ok {
		res.Quality = &v
	}
	return res, nil
}

func intField(m map[string]any, key string) (int, bool) {
	v, ok := m[key].(float64)
	return int(v), ok
}

func floatField(m map[string]any, key string) (float64, bool) {
	v, ok := m[key].(float64)
	return v, ok
}

// formatPythonManifest 按 tools/bgzpack/python/unpack.py 的 json.dump(indent=2) 写出：
// 保留原始键顺序与数字写法（如 10.0），并在末尾追加 _bytes，无末尾换行。
func formatPythonManifest(raw []byte, fileBytes int) ([]byte, error) {
	r := bytes.TrimSpace(raw)
	if len(r) < 2 || r[0] != '{' || r[len(r)-1] != '}' {
		return nil, errors.New("invalid manifest object")
	}
	inner := bytes.TrimSpace(r[1 : len(r)-1])
	var withBytes bytes.Buffer
	withBytes.WriteByte('{')
	if len(inner) > 0 {
		withBytes.Write(inner)
		withBytes.WriteString(`,"_bytes":`)
		withBytes.WriteString(strconv.Itoa(fileBytes))
	}
	withBytes.WriteByte('}')
	var out bytes.Buffer
	if err := json.Indent(&out, withBytes.Bytes(), "", "  "); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func marshalManifest(man map[string]any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(man); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func parseWebpPack(buf []byte) (map[string]any, [][]byte, []byte, error) {
	magic := string(buf[:min(4, len(buf))])
	switch {
	case magic == MagicWebp || magic == "BGZ1":
		return parseBgzWebp(buf)
	case strings.HasPrefix(magic, "PK"):
		return parseStoreZip(buf)
	case magic == MagicH264 || magic == "BGZ2":
		return nil, nil, nil, fmt.Errorf("这是 h264 帧包（%q），unpack 只解 webp 帧包", magic)
	default:
		return nil, nil, nil, fmt.Errorf("不是 webp 帧包（前 4 字节 %q）", magic)
	}
}

func parseBgzWebp(buf []byte) (map[string]any, [][]byte, []byte, error) {
	if len(buf) < 12 {
		return nil, nil, nil, errors.New("file too small to be a .bgz pack")
	}
	ml := int(binary.LittleEndian.Uint32(buf[4:8]))
	if ml <= 0 || 8+ml > len(buf) {
		return nil, nil, nil, fmt.Errorf("invalid manifest length %d", ml)
	}
	rawMan := append([]byte(nil), buf[8:8+ml]...)
	var man map[string]any
	if err := json.Unmarshal(rawMan, &man); err != nil {
		return nil, nil, nil, fmt.Errorf("invalid manifest JSON: %w", err)
	}
	n, ok := intField(man, "n")
	if !ok || n <= 0 {
		return nil, nil, nil, errors.New("invalid manifest.n")
	}
	base := 8 + ml
	if base+4*n > len(buf) {
		return nil, nil, nil, fmt.Errorf("invalid frame count %d for file size %d", n, len(buf))
	}
	offs := make([]uint32, n)
	for i := range offs {
		offs[i] = binary.LittleEndian.Uint32(buf[base+4*i:])
	}
	pBase := base + 4*n
	frames := make([][]byte, n)
	for i := 0; i < n; i++ {
		s := pBase + int(offs[i])
		if s < pBase || s > len(buf) {
			return nil, nil, nil, fmt.Errorf("frame %d offset out of range", i)
		}
		e := len(buf)
		if i+1 < n {
			e = pBase + int(offs[i+1])
		}
		if e <= s || e > len(buf) {
			return nil, nil, nil, fmt.Errorf("frame %d range invalid", i)
		}
		frames[i] = buf[s:e]
	}
	return man, frames, rawMan, nil
}

func parseStoreZip(buf []byte) (map[string]any, [][]byte, []byte, error) {
	zr, err := zip.NewReader(bytes.NewReader(buf), int64(len(buf)))
	if err != nil {
		return nil, nil, nil, err
	}
	var man map[string]any
	var names []string
	files := map[string][]byte{}
	for _, f := range zr.File {
		if f.Name == "manifest.json" || f.Name == "info.json" {
			rc, err := f.Open()
			if err != nil {
				return nil, nil, nil, err
			}
			data, err := io.ReadAll(rc)
			_ = rc.Close()
			if err != nil {
				return nil, nil, nil, err
			}
			if man == nil || f.Name == "manifest.json" {
				if err := json.Unmarshal(data, &man); err != nil {
					return nil, nil, nil, fmt.Errorf("invalid %s: %w", f.Name, err)
				}
			}
		}
		if strings.HasSuffix(f.Name, ".webp") {
			rc, err := f.Open()
			if err != nil {
				return nil, nil, nil, err
			}
			data, err := io.ReadAll(rc)
			_ = rc.Close()
			if err != nil {
				return nil, nil, nil, err
			}
			names = append(names, f.Name)
			files[f.Name] = data
		}
	}
	if man == nil {
		man = map[string]any{}
	}
	sort.Strings(names)
	frames := make([][]byte, 0, len(names))
	for _, name := range names {
		frames = append(frames, files[name])
	}
	if _, ok := man["n"]; !ok {
		man["n"] = len(frames)
	}
	if _, ok := man["w"]; !ok {
		if w, ok := man["width"]; ok {
			man["w"] = w
		}
	}
	if _, ok := man["h"]; !ok {
		if h, ok := man["height"]; ok {
			man["h"] = h
		}
	}
	man["codec"] = "webp"
	return man, frames, nil, nil
}
