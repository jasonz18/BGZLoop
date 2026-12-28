package bgz

import (
	"archive/zip"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestUnpackBgzWebp(t *testing.T) {
	dir := t.TempDir()
	pack := filepath.Join(dir, "bg.bgz")
	man := []byte(`{"v":1,"w":960,"h":540,"fps":10,"n":2,"codec":"webp","q":70,"loop":true,"dur":0.2}`)
	f0 := []byte("RIFF0000WEBPframe0")
	f1 := []byte("RIFF0000WEBPframe1")
	if _, err := writeContainer(pack, MagicWebp, man, [][]byte{f0, f1}); err != nil {
		t.Fatal(err)
	}

	out := filepath.Join(dir, "frames")
	res, err := Unpack(UnpackOptions{Input: pack, Output: out})
	if err != nil {
		t.Fatal(err)
	}
	if res.Extracted != 2 || res.Frames != 2 || res.W != 960 || res.H != 540 || res.FPS != 10 {
		t.Fatalf("unexpected summary: %+v", res)
	}
	for i, want := range [][]byte{f0, f1} {
		got, err := os.ReadFile(filepath.Join(out, frameName(i)))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != string(want) {
			t.Errorf("frame %d = %q, want %q", i, got, want)
		}
	}
	if _, err := os.Stat(filepath.Join(out, "manifest.json")); err != nil {
		t.Fatal(err)
	}

	// --frame 1
	one := filepath.Join(dir, "one")
	fp := 1
	res, err = Unpack(UnpackOptions{Input: pack, Output: one, Frame: &fp})
	if err != nil {
		t.Fatal(err)
	}
	if res.Extracted != 1 {
		t.Fatalf("extracted=%d want 1", res.Extracted)
	}
	if _, err := os.Stat(filepath.Join(one, frameName(1))); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(one, frameName(0))); !os.IsNotExist(err) {
		t.Fatalf("frame 0 should not be extracted")
	}
}

func TestUnpackRejectsH264AndMcDelta(t *testing.T) {
	dir := t.TempDir()
	pack := filepath.Join(dir, "x.bgz")
	if _, err := writeContainer(pack, MagicH264,
		[]byte(`{"v":1,"w":2,"h":2,"fps":1,"n":1,"codec":"avc1.4D401F","fmt":"annexb","loop":true,"dur":1.0}`),
		[][]byte{sc4(0x09, 0xF0)}); err != nil {
		t.Fatal(err)
	}
	if _, err := Unpack(UnpackOptions{Input: pack, Output: filepath.Join(dir, "o")}); err == nil {
		t.Fatal("expected error for h264 pack")
	}
	delta := filepath.Join(dir, "d.bgz")
	if _, err := writeContainer(delta, MagicWebp,
		[]byte(`{"v":1,"w":2,"h":2,"fps":1,"n":1,"codec":"webp","loop":true,"dur":1.0,"mode":"mc_delta"}`),
		[][]byte{[]byte("RIFF0000WEBPkey")}); err != nil {
		t.Fatal(err)
	}
	if _, err := Unpack(UnpackOptions{Input: delta, Output: filepath.Join(dir, "o2")}); err == nil {
		t.Fatal("expected error for mc_delta pack")
	}
}

func TestUnpackStoreZip(t *testing.T) {
	dir := t.TempDir()
	zp := filepath.Join(dir, "pack.zip")
	f, err := os.Create(zp)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	w, _ := zw.Create("manifest.json")
	_, _ = w.Write([]byte(`{"v":1,"w":960,"h":540,"fps":10,"n":2,"codec":"webp","loop":true,"dur":0.2}`))
	w, _ = zw.Create("f0000.webp")
	_, _ = w.Write([]byte("RIFF0000WEBPa"))
	w, _ = zw.Create("f0001.webp")
	_, _ = w.Write([]byte("RIFF0000WEBPb"))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	out := filepath.Join(dir, "zf")
	res, err := Unpack(UnpackOptions{Input: zp, Output: out})
	if err != nil {
		t.Fatal(err)
	}
	if res.Extracted != 2 {
		t.Fatalf("extracted=%d want 2", res.Extracted)
	}
	got, err := os.ReadFile(filepath.Join(out, frameName(0)))
	if err != nil || string(got) != "RIFF0000WEBPa" {
		t.Fatalf("zip frame 0 = %q err=%v", got, err)
	}
}

func frameName(i int) string {
	return fmt.Sprintf("f%04d.webp", i)
}
