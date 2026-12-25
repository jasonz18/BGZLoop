package bgz

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// InspectResult 是对已有 .bgz 的结构校验结果（不依赖 ffmpeg）。
type InspectResult struct {
	Path        string          `json:"path"`
	Magic       string          `json:"magic"`
	Legacy      bool            `json:"legacy"`
	Manifest    json.RawMessage `json:"manifest"`
	SizeBytes   int64           `json:"size_bytes"`
	PayloadSize int             `json:"payload_bytes"`
	Frames      int             `json:"frames"`
	Keyframes   int             `json:"keyframes"`
	Codec       string          `json:"codec"`
	W           int             `json:"w"`
	H           int             `json:"h"`
	FPS         float64         `json:"fps"`
	Fmt         string          `json:"fmt,omitempty"`
	OK          bool            `json:"ok"`
	Problems    []string        `json:"problems,omitempty"`
}

type inspectManifest struct {
	V        int     `json:"v"`
	W        int     `json:"w"`
	H        int     `json:"h"`
	FPS      float64 `json:"fps"`
	N        int     `json:"n"`
	Codec    string  `json:"codec"`
	Fmt      string  `json:"fmt"`
	AllIntra bool    `json:"allIntra"`
	GOP      int     `json:"gop"`
	Loop     bool    `json:"loop"`
}

// Inspect 按 docs/SPEC-h264.md §6 / docs/SPEC-webp.md 校验容器结构。
func Inspect(path string) (*InspectResult, error) {
	buf, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(buf) < 12 {
		return nil, errors.New("file too small to be a .bgz pack")
	}
	res := &InspectResult{Path: path, SizeBytes: int64(len(buf))}
	magic := string(buf[:4])
	res.Magic = magic
	isH264 := false
	switch magic {
	case MagicH264:
		isH264 = true
	case "BGZ2":
		isH264 = true
		res.Legacy = true
	case MagicWebp:
	case "BGZ1":
		res.Legacy = true
	default:
		return nil, fmt.Errorf("unknown magic %q (not a .bgz pack)", magic)
	}
	ml := int(binary.LittleEndian.Uint32(buf[4:8]))
	if ml <= 0 || 8+ml > len(buf) {
		return nil, fmt.Errorf("invalid manifest length %d", ml)
	}
	res.Manifest = json.RawMessage(append([]byte(nil), buf[8:8+ml]...))
	var m inspectManifest
	if err := json.Unmarshal(res.Manifest, &m); err != nil {
		return nil, fmt.Errorf("invalid manifest JSON: %w", err)
	}
	problems := []string{}
	wantV := 1
	if res.Legacy {
		wantV = 2
	}
	if m.V != wantV {
		problems = append(problems, fmt.Sprintf("manifest.v=%d does not match magic %q (want %d)", m.V, magic, wantV))
	}
	if !m.Loop {
		problems = append(problems, "manifest.loop must be true")
	}
	if m.W <= 0 || m.H <= 0 || m.W%2 != 0 || m.H%2 != 0 {
		problems = append(problems, fmt.Sprintf("invalid dimensions %dx%d (must be positive even)", m.W, m.H))
	}
	if m.FPS <= 0 {
		problems = append(problems, "fps must be > 0")
	}
	base := 8 + ml
	if m.N <= 0 || base+4*m.N > len(buf) {
		return nil, fmt.Errorf("invalid frame count %d for file size %d", m.N, len(buf))
	}
	offs := make([]uint32, m.N)
	for i := range offs {
		offs[i] = binary.LittleEndian.Uint32(buf[base+4*i:])
	}
	pBase := base + 4*m.N
	payloadLen := len(buf) - pBase
	if offs[0] != 0 {
		problems = append(problems, "offsets[0] must be 0")
	}
	for i := 1; i < m.N; i++ {
		if offs[i] <= offs[i-1] {
			problems = append(problems, fmt.Sprintf("offsets not strictly increasing at %d", i))
			break
		}
	}
	if int(offs[m.N-1]) >= payloadLen {
		problems = append(problems, "last offset out of payload")
	}
	res.Frames = m.N
	res.W, res.H, res.FPS, res.Codec, res.Fmt = m.W, m.H, m.FPS, m.Codec, m.Fmt
	res.PayloadSize = payloadLen
	if isH264 {
		keyCount := 0
		for i := 0; i < m.N && len(problems) == 0; i++ {
			s := pBase + int(offs[i])
			e := payloadLen + pBase
			if i+1 < m.N {
				e = pBase + int(offs[i+1])
			}
			if e > len(buf) || s >= e {
				problems = append(problems, fmt.Sprintf("AU %d out of range", i))
				break
			}
			au := buf[s:e]
			types := rawNALTypes(au)
			if len(types) == 0 || types[0] != 9 {
				if !res.Legacy {
					problems = append(problems, fmt.Sprintf("AU %d does not start with AUD (type 9)", i))
				}
			}
			hasIDR := false
			for _, t := range types {
				if t == 5 {
					hasIDR = true
					break
				}
			}
			if m.AllIntra {
				if !hasIDR {
					problems = append(problems, fmt.Sprintf("AU %d has no IDR slice in allIntra mode", i))
					break
				}
			} else if hasIDR {
				keyCount++
				if m.GOP > 0 && i%m.GOP != 0 {
					problems = append(problems, fmt.Sprintf("IDR at AU %d is not on a gop boundary (%d)", i, m.GOP))
					break
				}
			}
			if i == 0 {
				hasSPS := false
				for _, t := range types {
					if t == 7 {
						hasSPS = true
						break
					}
				}
				if !hasSPS {
					problems = append(problems, "first AU has no SPS (type 7)")
				}
			}
		}
		if m.AllIntra {
			keyCount = m.N
		} else if m.GOP > 0 && m.N > 0 {
			want := (m.N + m.GOP - 1) / m.GOP
			if keyCount != want {
				problems = append(problems, fmt.Sprintf("keyframe count %d, want %d", keyCount, want))
			}
		}
		res.Keyframes = keyCount
	} else {
		for i := 0; i < m.N; i++ {
			s := pBase + int(offs[i])
			if s+4 > len(buf) || string(buf[s:s+4]) != "RIFF" {
				problems = append(problems, fmt.Sprintf("frame %d is not a WebP (RIFF) chunk", i))
				break
			}
		}
		res.Keyframes = m.N
	}
	res.Problems = problems
	res.OK = len(problems) == 0
	return res, nil
}

// rawNALTypes 扫描一段 Annex-B 字节流，返回各 NAL 的类型。
func rawNALTypes(buf []byte) []byte {
	var types []byte
	i := 0
	n := len(buf)
	for i+2 < n {
		if buf[i] == 0 && buf[i+1] == 0 && buf[i+2] == 1 {
			if i+3 < n {
				types = append(types, buf[i+3]&0x1F)
			}
			i += 3
		} else {
			i++
		}
	}
	return types
}
