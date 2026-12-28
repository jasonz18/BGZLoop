package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"bgzloop/tools/bgzpack/internal/toolchain"
)

func TestSanitizeStem(t *testing.T) {
	cases := map[string]string{
		"demo2.mp4":           "demo2",
		"循环 背景.mp4":           "循环-背景",
		"a b/c\\d.MP4":        "d",
		"  .mp4":              "out",
		"hello_world-01.mov":  "hello_world-01",
		"../../../etc/passwd": "passwd",
		"foo  bar!!baz.webm":  "foo-bar-baz",
	}
	for in, want := range cases {
		if got := sanitizeStem(in); got != want {
			t.Errorf("sanitizeStem(%q)=%q want %q", in, got, want)
		}
	}
}

func newTestServer(t *testing.T) *Server {
	t.Helper()
	s, err := New(Config{Tools: toolchain.Resolve(), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func TestIndexAndHealth(t *testing.T) {
	s := newTestServer(t)
	h := s.Handler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "BGZLoop Converter") {
		t.Fatalf("index: code=%d", rec.Code)
	}
	if ctype := rec.Header().Get("Content-Type"); !strings.Contains(ctype, "text/html") {
		t.Fatalf("index content-type=%q", ctype)
	}

	for _, p := range []string{"/assets/bg-video.js", "/assets/bg-loop.js"} {
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != 200 || rec.Body.Len() == 0 {
			t.Fatalf("%s: code=%d len=%d", p, rec.Code, rec.Body.Len())
		}
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ready"`) {
		t.Fatalf("health: code=%d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/probe", nil))
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "VideoDecoder") || !strings.Contains(body, "__bgzVideo") {
		t.Fatalf("probe page: code=%d len=%d", rec.Code, rec.Body.Len())
	}
	if ctype := rec.Header().Get("Content-Type"); !strings.Contains(ctype, "text/html") {
		t.Fatalf("probe content-type=%q", ctype)
	}
	// UI 顶部须有进入能力自检页的入口
	data, err := webFS.ReadFile("web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `href="/probe"`) {
		t.Fatal("index.html missing /probe entry")
	}
}

// 回归守卫：<bg-video>/<bg-loop> 用 hasAttribute('paused') 判暂停，
// UI 绝不能给预览元素设置 paused 属性（包括 paused="false"），否则预览定格在首帧。
func TestPreviewDoesNotSetPausedAttribute(t *testing.T) {
	data, err := webFS.ReadFile("web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	html := string(data)
	if strings.Contains(html, "setAttribute('paused'") || strings.Contains(html, `setAttribute("paused"`) {
		t.Fatal("index.html must not set a paused attribute on the preview element (hasAttribute('paused') pauses playback)")
	}
	if !strings.Contains(html, "bgvideo:error") || !strings.Contains(html, "bgloop:error") {
		t.Fatal("index.html must listen to bgvideo:error / bgloop:error to surface preview failures")
	}
}

func TestProbeWithoutFile(t *testing.T) {
	s := newTestServer(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/probe", strings.NewReader("--x\r\n"))
	req.Header.Set("Content-Type", "multipart/form-data; boundary=x")
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("code=%d body=%s", rec.Code, rec.Body.String())
	}
}

// 全屏预览能力守卫：UI 需通过 Fullscreen API 全屏 #stage，并提供「全屏预览」入口与退出按钮。
func TestPreviewFullscreenSupport(t *testing.T) {
	data, err := webFS.ReadFile("web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	html := string(data)
	for _, needle := range []string{"requestFullscreen", "exitFullscreen", "fullscreenchange", "全屏预览", "退出全屏"} {
		if !strings.Contains(html, needle) {
			t.Fatalf("index.html missing fullscreen support marker %q", needle)
		}
	}
}

func TestConvertWithoutFile(t *testing.T) {
	s := newTestServer(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/convert", strings.NewReader("--x\r\n"))
	req.Header.Set("Content-Type", "multipart/form-data; boundary=x")
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "缺少上传文件") {
		t.Fatalf("unexpected body: %s", rec.Body.String())
	}
}

func TestJobNotFound(t *testing.T) {
	s := newTestServer(t)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/jobs/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("code=%d", rec.Code)
	}
}

func TestFormParsers(t *testing.T) {
	if v, err := formFloat("", 15); err != nil || v != 15 {
		t.Fatalf("formFloat default: %v %v", v, err)
	}
	if _, err := formFloat("-1", 15); err == nil {
		t.Fatal("negative float must be rejected")
	}
	if v, err := formInt("", 4); err != nil || v != 4 {
		t.Fatalf("formInt default: %v %v", v, err)
	}
	if !formBool("1") || !formBool("true") || formBool("0") || formBool("") {
		t.Fatal("formBool mapping wrong")
	}
}
