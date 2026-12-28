package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestViewerRoutes(t *testing.T) {
	v := NewViewer(ViewerConfig{})
	h := v.Handler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "BGZ 帧包查看器") {
		t.Fatalf("viewer index: code=%d", rec.Code)
	}
	body := rec.Body.String()
	for _, needle := range []string{"__bgzLoop", "__bgzVideo", "sniffBgz", "b-pause", "b-back", "b-reopen", "原生"} {
		if !strings.Contains(body, needle) {
			t.Fatalf("viewer missing marker %q", needle)
		}
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/probe", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "probe") {
		t.Fatalf("probe: code=%d", rec.Code)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/file", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("/file without config: code=%d", rec.Code)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("/nope: code=%d", rec.Code)
	}
}

func TestViewerStartPath(t *testing.T) {
	cases := []struct {
		path string
		want string
	}{
		{"", "http://127.0.0.1:17864/"},
		{"probe", "http://127.0.0.1:17865/probe"},
		{"/probe", "http://127.0.0.1:17865/probe"},
	}
	for _, c := range cases {
		addr := "127.0.0.1:17864"
		if c.path != "" {
			addr = "127.0.0.1:17865"
		}
		if got := NewViewer(ViewerConfig{StartPath: c.path}).startURL(addr); got != c.want {
			t.Errorf("StartPath=%q startURL=%q want %q", c.path, got, c.want)
		}
	}
}

func TestViewerAutoLoad(t *testing.T) {
	dir := t.TempDir()
	name := "循环 bg.bgz"
	payload := []byte("webp\x14\x00\x00\x00FAKE")
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	h := NewViewer(ViewerConfig{File: p}).Handler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	body := rec.Body.String()
	for _, needle := range []string{"fetch('/file'", "new DataTransfer()", "new DragEvent('drop'", `new File([buf], "循环 bg.bgz")`} {
		if !strings.Contains(body, needle) {
			t.Fatalf("auto-load script missing %q", needle)
		}
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/file", nil))
	if rec.Code != 200 || !bytes.Equal(rec.Body.Bytes(), payload) {
		t.Fatalf("/file: code=%d body=%q", rec.Code, rec.Body.Bytes())
	}
}
