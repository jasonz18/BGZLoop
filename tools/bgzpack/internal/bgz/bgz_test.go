package bgz

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func sc4(b ...byte) []byte { return append([]byte{0, 0, 0, 1}, b...) }
func sc3(b ...byte) []byte { return append([]byte{0, 0, 1}, b...) }

func TestPyFloat(t *testing.T) {
	cases := map[float64]string{15: "15.0", 10.5: "10.5", 0.25: "0.25", 100: "100.0"}
	for in, want := range cases {
		if got := pyFloat(in); got != want {
			t.Errorf("pyFloat(%v)=%q want %q", in, got, want)
		}
	}
}

func TestRoundTo(t *testing.T) {
	if got := roundTo(194.0/15.0, 3); got != 12.933 {
		t.Errorf("roundTo=%v want 12.933", got)
	}
}

// 构造含 AUD+SPS+PPS+IDR / AUD+non-IDR 的 Annex-B 流，验证 NAL 扫描、AU 切分与 codec 串推导。
func TestParseSplitAndCodec(t *testing.T) {
	var buf bytes.Buffer
	buf.Write(sc4(0x09, 0xF0))                   // AUD
	buf.Write(sc4(0x67, 0x64, 0x00, 0x1F, 0xAA)) // SPS: header 0x67, profile 0x64, flags 0x00, level 0x1F
	buf.Write(sc3(0x68, 0xEE, 0x3C, 0x80))       // PPS
	buf.Write(sc4(0x65, 0x88, 0x84, 0x00))       // IDR slice
	buf.Write(sc3(0x09, 0xF0))                   // AUD
	buf.Write(sc3(0x41, 0x9A, 0x00))             // non-IDR slice
	b := buf.Bytes()

	nals := parseNals(b)
	types := make([]byte, len(nals))
	for i, n := range nals {
		types[i] = n.typ
	}
	want := []byte{9, 7, 8, 5, 9, 1}
	if !bytes.Equal(types, want) {
		t.Fatalf("NAL types=%v want %v", types, want)
	}
	aus, usedAud, err := splitAus(b, nals)
	if err != nil {
		t.Fatal(err)
	}
	if !usedAud || len(aus) != 2 {
		t.Fatalf("usedAud=%v aus=%d want true/2", usedAud, len(aus))
	}
	if !hasIDR(aus[0].types) || hasIDR(aus[1].types) {
		t.Fatalf("IDR detection wrong: %v / %v", aus[0].types, aus[1].types)
	}
	codec, err := codecString(nals, b)
	if err != nil {
		t.Fatal(err)
	}
	if codec != "avc1.64001F" {
		t.Fatalf("codec=%q want avc1.64001F", codec)
	}
}

// 无 AUD 时回退边界：SPS 起新 AU，non-IDR 不得并入前一个 IDR AU 的下一帧。
func TestSplitWithoutAUD(t *testing.T) {
	var buf bytes.Buffer
	buf.Write(sc4(0x67, 0x4D, 0x40, 0x1F, 0x00))
	buf.Write(sc4(0x65, 0x88, 0x84, 0x00))
	buf.Write(sc4(0x41, 0x9A, 0x00))
	b := buf.Bytes()
	nals := parseNals(b)
	aus, usedAud, err := splitAus(b, nals)
	if err != nil {
		t.Fatal(err)
	}
	if usedAud || len(aus) != 2 {
		t.Fatalf("usedAud=%v aus=%d want false/2", usedAud, len(aus))
	}
}

func TestH264ManifestFormat(t *testing.T) {
	gop, crf := 15, 23
	allIntra := false
	m := Manifest{V: 1, W: 960, H: 540, FPS: 15, N: 194, Codec: "avc1.4D401F", Fmt: "annexb",
		AllIntra: &allIntra, GOP: &gop, Loop: true, Dur: 12.933, Crf: &crf, Keyfrm: []int{0, 15, 180}}
	got := string(formatH264Manifest(m))
	want := `{"v":1,"w":960,"h":540,"fps":15.0,"n":194,"codec":"avc1.4D401F","fmt":"annexb","allIntra":false,"gop":15,"loop":true,"dur":12.933,"crf":23,"keyframes":[0,15,180]}`
	if got != want {
		t.Fatalf("manifest mismatch:\n got %s\nwant %s", got, want)
	}
	ai := true
	m2 := Manifest{V: 1, W: 320, H: 180, FPS: 5, N: 10, Codec: "avc1.4D400B", Fmt: "annexb", AllIntra: &ai, GOP: func() *int { v := 1; return &v }(), Loop: true, Dur: 2, Crf: &crf}
	got2 := string(formatH264Manifest(m2))
	if bytes.Contains([]byte(got2), []byte("keyframes")) {
		t.Fatalf("allIntra manifest must not contain keyframes: %s", got2)
	}
}

func TestWriteAndInspectWebpAndH264(t *testing.T) {
	dir := t.TempDir()
	frame := func() []byte { return append([]byte("RIFF\x10\x00\x00\x00WEBPVP8 "), make([]byte, 8)...) }

	// webp 容器
	q := 72
	wm := formatWebpManifest(Manifest{V: 1, W: 320, H: 180, FPS: 10, N: 2, Codec: "webp", Q: &q, Loop: true, Dur: 0.2})
	wp := filepath.Join(dir, "w.bgz")
	if _, err := writeContainer(wp, MagicWebp, wm, [][]byte{frame(), frame()}); err != nil {
		t.Fatal(err)
	}
	res, err := Inspect(wp)
	if err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.Magic != "webp" || res.Frames != 2 || res.Legacy {
		t.Fatalf("webp inspect: %+v", res)
	}

	// h264 容器（单 AU 含 AUD+SPS+PPS+IDR）
	var au bytes.Buffer
	au.Write(sc4(0x09, 0xF0))
	au.Write(sc4(0x67, 0x4D, 0x40, 0x1F, 0x00))
	au.Write(sc4(0x68, 0xEE, 0x3C, 0x80))
	au.Write(sc4(0x65, 0x88, 0x84, 0x00))
	gop, crf := 15, 23
	ai := false
	hm := formatH264Manifest(Manifest{V: 1, W: 320, H: 180, FPS: 15, N: 1, Codec: "avc1.4D401F", Fmt: "annexb",
		AllIntra: &ai, GOP: &gop, Loop: true, Dur: 0.067, Crf: &crf, Keyfrm: []int{0}})
	hp := filepath.Join(dir, "h.bgz")
	if _, err := writeContainer(hp, MagicH264, hm, [][]byte{au.Bytes()}); err != nil {
		t.Fatal(err)
	}
	res, err = Inspect(hp)
	if err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.Magic != "h264" || res.Frames != 1 || res.Keyframes != 1 || res.Codec != "avc1.4D401F" {
		t.Fatalf("h264 inspect: %+v", res)
	}
	// manifest 必须是合法 JSON 且可反序列化
	var anyMap map[string]any
	if err := json.Unmarshal(res.Manifest, &anyMap); err != nil {
		t.Fatalf("manifest not JSON: %v", err)
	}

	// 篡改 magic 后应报错
	bad := filepath.Join(dir, "bad.bgz")
	b, _ := os.ReadFile(hp)
	b[0] = 'X'
	_ = os.WriteFile(bad, b, 0o644)
	if _, err := Inspect(bad); err == nil {
		t.Fatal("expected unknown magic error")
	}
}
