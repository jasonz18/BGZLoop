// Package bgz 实现 BGZLoop 的 .bgz 容器打包（h264 / webp 两种 codec）与校验。
package bgz

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// 容器 magic（docs/SPEC-h264.md、docs/SPEC-webp.md）
const (
	MagicH264 = "h264"
	MagicWebp = "webp"
)

// Manifest 是 .bgz 容器头的 JSON。字段顺序即写出顺序，与 pack_h264.py / pack.py 保持一致，
// 以保证同参数同工具链下产物逐字节一致。
type Manifest struct {
	V        int     `json:"v"`
	W        int     `json:"w"`
	H        int     `json:"h"`
	FPS      float64 `json:"fps"`
	N        int     `json:"n"`
	Codec    string  `json:"codec"`
	Fmt      string  `json:"fmt,omitempty"`
	Q        *int    `json:"q,omitempty"`
	AllIntra *bool   `json:"allIntra,omitempty"`
	GOP      *int    `json:"gop,omitempty"`
	Loop     bool    `json:"loop"`
	Dur      float64 `json:"dur"`
	Crf      *int    `json:"crf,omitempty"`
	Keyfrm   []int   `json:"keyframes,omitempty"`
}

// pyFloat 模拟 Python json.dumps 对 float 的写法：15.0 而非 15。
func pyFloat(f float64) string {
	s := strconv.FormatFloat(f, 'g', -1, 64)
	if !strings.ContainsAny(s, ".eE") {
		s += ".0"
	}
	return s
}

// roundTo 先按十进制四舍五入（ties-to-even，与 Python round 一致）再返回浮点值。
func roundTo(f float64, places int) float64 {
	s := strconv.FormatFloat(f, 'f', places, 64)
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return f
	}
	return v
}

// formatH264Manifest 复刻 pack_h264.py 的 manifest 字节（字段顺序与数字写法）。
func formatH264Manifest(m Manifest) []byte {
	var b strings.Builder
	gop := 0
	if m.GOP != nil {
		gop = *m.GOP
	}
	allIntra := m.AllIntra != nil && *m.AllIntra
	crf := 0
	if m.Crf != nil {
		crf = *m.Crf
	}
	codec, _ := json.Marshal(m.Codec)
	fmt.Fprintf(&b, `{"v":%d,"w":%d,"h":%d,"fps":%s,"n":%d,"codec":%s,"fmt":%s,"allIntra":%t,"gop":%d,"loop":true,"dur":%s,"crf":%d`,
		m.V, m.W, m.H, pyFloat(m.FPS), m.N, codec, strconv.Quote(m.Fmt), allIntra, gop, pyFloat(m.Dur), crf)
	if m.AllIntra == nil || !*m.AllIntra {
		b.WriteString(`,"keyframes":[`)
		for i, k := range m.Keyfrm {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(strconv.Itoa(k))
		}
		b.WriteByte(']')
	}
	b.WriteByte('}')
	return []byte(b.String())
}

// formatWebpManifest 复刻 pack.py 的 manifest 字节。
func formatWebpManifest(m Manifest) []byte {
	q := 0
	if m.Q != nil {
		q = *m.Q
	}
	return []byte(fmt.Sprintf(`{"v":%d,"w":%d,"h":%d,"fps":%s,"n":%d,"codec":"webp","q":%d,"loop":true,"dur":%s}`,
		m.V, m.W, m.H, pyFloat(m.FPS), m.N, q, pyFloat(m.Dur)))
}

// writeContainer 写 .bgz：magic | u32 manifest_len | manifest | u32[n] offsets | payload。
// 与 python 版一致：先写 <out>.tmp 再原子替换。
func writeContainer(path, magic string, manifest []byte, chunks [][]byte) (int64, error) {
	if len(magic) != 4 {
		return 0, errors.New("magic must be 4 bytes")
	}
	n := len(chunks)
	offs := make([]uint32, n)
	var cur uint64
	for i, c := range chunks {
		if cur > math.MaxUint32 || cur+uint64(len(c)) > math.MaxUint32 {
			return 0, errors.New("payload exceeds 4 GiB u32 offset limit")
		}
		offs[i] = uint32(cur)
		cur += uint64(len(c))
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return 0, err
	}
	tmp := path + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return 0, err
	}
	w := bufio.NewWriterSize(f, 1<<20)
	writeErr := func() error {
		if _, err := w.WriteString(magic); err != nil {
			return err
		}
		var u4 [4]byte
		binary.LittleEndian.PutUint32(u4[:], uint32(len(manifest)))
		if _, err := w.Write(u4[:]); err != nil {
			return err
		}
		if _, err := w.Write(manifest); err != nil {
			return err
		}
		ob := make([]byte, 4*n)
		for i, o := range offs {
			binary.LittleEndian.PutUint32(ob[4*i:], o)
		}
		if _, err := w.Write(ob); err != nil {
			return err
		}
		for _, c := range chunks {
			if _, err := w.Write(c); err != nil {
				return err
			}
		}
		return w.Flush()
	}()
	cerr := f.Close()
	if writeErr != nil {
		_ = os.Remove(tmp)
		return 0, writeErr
	}
	if cerr != nil {
		_ = os.Remove(tmp)
		return 0, cerr
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return 0, err
	}
	st, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}
