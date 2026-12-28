// Package server 提供 bgzpack 的本地 Web UI 后端：
// 一个只监听 127.0.0.1 的 HTTP 服务，负责接收上传、调用打包器、汇报进度与回传产物。
package server

import (
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"bgzloop/tools/bgzpack/internal/bgz"
	"bgzloop/tools/bgzpack/internal/toolchain"
)

//go:embed web
var webFS embed.FS

// Version 由 main 注入。
var Version = "dev"

// Config 是服务启动参数。
type Config struct {
	Port        int
	OpenBrowser bool
	Tools       toolchain.Toolset
	Verbose     bool
}

// Server 持有任务表与工作目录。
type Server struct {
	cfg  Config
	work string
	mu   sync.Mutex
	jobs map[string]*Job
}

type Job struct {
	ID         string
	Name       string
	Codec      string
	Stage      string
	Detail     string
	Frac       float64
	Done       bool
	Error      string
	Summary    any
	Dir        string
	Input      string
	OutPath    string
	PosterPath string
	Created    time.Time

	mu sync.Mutex
}

func (j *Job) set(stage, detail string, frac float64) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if stage != "" {
		j.Stage = stage
	}
	if detail != "" {
		j.Detail = detail
	}
	if frac >= 0 && frac <= 1 {
		j.Frac = frac
	}
}

func (j *Job) snapshot() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	v := map[string]any{
		"id":     j.ID,
		"name":   j.Name,
		"codec":  j.Codec,
		"stage":  j.Stage,
		"detail": j.Detail,
		"frac":   j.Frac,
		"done":   j.Done,
		"error":  j.Error,
	}
	if j.Summary != nil {
		v["summary"] = j.Summary
	}
	if j.OutPath != "" && j.Error == "" {
		base := "/api/jobs/" + j.ID
		files := map[string]string{
			"bgz":      base + "/download?kind=bgz",
			"bgz_name": filepath.Base(j.OutPath),
		}
		if j.PosterPath != "" {
			files["poster"] = base + "/download?kind=poster"
			files["poster_name"] = filepath.Base(j.PosterPath)
		}
		v["files"] = files
		v["preview"] = base + "/preview"
		v["preview_codec"] = j.Codec
	}
	return v
}

// New 创建服务并准备临时工作目录。
func New(cfg Config) (*Server, error) {
	work, err := os.MkdirTemp("", "bgzpack-ui-")
	if err != nil {
		return nil, err
	}
	return &Server{cfg: cfg, work: work, jobs: map[string]*Job{}}, nil
}

// Handler 返回 HTTP 处理器（便于测试注入）。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", s.handleIndex)
	mux.HandleFunc("GET /probe", s.handleProbePage)
	mux.HandleFunc("GET /assets/bg-video.js", s.handleAsset("web/bg-video.js"))
	mux.HandleFunc("GET /assets/bg-loop.js", s.handleAsset("web/bg-loop.js"))
	mux.HandleFunc("GET /api/health", s.handleHealth)
	mux.HandleFunc("POST /api/probe", s.handleProbe)
	mux.HandleFunc("POST /api/convert", s.handleConvert)
	mux.HandleFunc("GET /api/jobs/{id}", s.handleJob)
	mux.HandleFunc("GET /api/jobs/{id}/download", s.handleDownload)
	mux.HandleFunc("GET /api/jobs/{id}/preview", s.handlePreview)
	return mux
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	data, err := webFS.ReadFile("web/index.html")
	if err != nil {
		http.Error(w, "ui not found", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

// handleProbePage 返回与 tools/bgzpack/probe.html 同源的终端能力自检页（WebCodecs / H.264 / Worker）。
func (s *Server) handleProbePage(w http.ResponseWriter, r *http.Request) {
	data, err := webFS.ReadFile("web/probe.html")
	if err != nil {
		http.Error(w, "probe page not found", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func (s *Server) handleAsset(name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		data, err := webFS.ReadFile(name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(data)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"version": Version,
		"tools":   s.cfg.Tools.Info(),
		"ready": map[string]bool{
			"h264": s.cfg.Tools.RequireH264() == nil,
			"webp": s.cfg.Tools.RequireWebp() == nil,
		},
		"platform": runtime.GOOS + "_" + runtime.GOARCH,
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// sanitizeStem 把上传文件名变成安全的输出主名（保留中文/字母/数字/_-，其余折叠成 -）。
func sanitizeStem(name string) string {
	base := filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	var b strings.Builder
	lastDash := false
	for _, r := range stem {
		ok := unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-'
		if ok {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash {
			b.WriteByte('-')
			lastDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		out = "out"
	}
	if utf8.RuneCountInString(out) > 48 {
		out = string([]rune(out)[:48])
	}
	return out
}

func newID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func formFloat(v string, def float64) (float64, error) {
	if strings.TrimSpace(v) == "" {
		return def, nil
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
	if err != nil || f < 0 {
		return 0, fmt.Errorf("invalid number %q", v)
	}
	return f, nil
}

func formInt(v string, def int) (int, error) {
	if strings.TrimSpace(v) == "" {
		return def, nil
	}
	i, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil {
		return 0, fmt.Errorf("invalid integer %q", v)
	}
	return i, nil
}

func formBool(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "on", "yes":
		return true
	}
	return false
}

// handleProbe 读取上传视频的分辨率 / 帧率 / 时长，供 UI 按源视频自适应预设；临时文件用完即删。
func (s *Server) handleProbe(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Tools.FFprobe == "" {
		writeErr(w, http.StatusServiceUnavailable, "ffprobe not found")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<30)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, "无法解析上传内容："+err.Error())
		return
	}
	file, fh, err := r.FormFile("file")
	if err != nil {
		file, fh, err = r.FormFile("video")
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, "缺少上传文件（字段名 file）")
		return
	}
	defer file.Close()
	dir := filepath.Join(s.work, "probe-"+newID())
	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer os.RemoveAll(dir)
	ext := strings.ToLower(filepath.Ext(strings.ReplaceAll(fh.Filename, "\\", "/")))
	if len(ext) > 10 || strings.ContainsAny(ext, "/\\") {
		ext = ".mp4"
	}
	path := filepath.Join(dir, "input"+ext)
	if err := saveUpload(file, path); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存上传文件失败："+err.Error())
		return
	}
	info, err := bgz.Probe(r.Context(), s.cfg.Tools.FFprobe, path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "无法读取视频信息："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleConvert(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<30)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, "无法解析上传内容："+err.Error())
		return
	}
	file, fh, err := r.FormFile("file")
	if err != nil {
		file, fh, err = r.FormFile("video")
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, "缺少上传文件（字段名 file）")
		return
	}
	defer file.Close()

	codec := strings.ToLower(strings.TrimSpace(r.FormValue("codec")))
	if codec == "" {
		codec = "h264"
	}
	if codec != "h264" && codec != "webp" {
		writeErr(w, http.StatusBadRequest, "codec 只能是 h264 或 webp")
		return
	}
	height, err := formInt(r.FormValue("height"), 540)
	if err != nil || height < 16 || height > 8192 {
		writeErr(w, http.StatusBadRequest, "height 需为 16~8192 的整数")
		return
	}
	width, err := formInt(r.FormValue("width"), 0)
	if err != nil || width < 0 || width > 8192 {
		writeErr(w, http.StatusBadRequest, "width 需为 0~8192 的整数")
		return
	}
	fps, err := formFloat(r.FormValue("fps"), 15)
	if err != nil || fps <= 0 || fps > 120 {
		writeErr(w, http.StatusBadRequest, "fps 需在 (0, 120] 内")
		return
	}
	crf, err := formInt(r.FormValue("crf"), 23)
	if err != nil || crf < 0 || crf > 51 {
		writeErr(w, http.StatusBadRequest, "crf 需为 0~51 的整数")
		return
	}
	gop, err := formInt(r.FormValue("gop"), 15)
	if err != nil || gop < 1 || gop > 600 {
		writeErr(w, http.StatusBadRequest, "gop 需为 1~600 的整数")
		return
	}
	quality, err := formInt(r.FormValue("quality"), 72)
	if err != nil || quality < 0 || quality > 100 {
		writeErr(w, http.StatusBadRequest, "quality 需为 0~100 的整数")
		return
	}
	method, err := formInt(r.FormValue("method"), 4)
	if err != nil || method < 0 || method > 6 {
		writeErr(w, http.StatusBadRequest, "method 需为 0~6 的整数")
		return
	}
	start, err := formFloat(r.FormValue("start"), 0)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "start 需为非负数")
		return
	}
	durF, err := formFloat(r.FormValue("duration"), 0)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "duration 需为非负数（留空=整段）")
		return
	}
	threads, err := formInt(r.FormValue("threads"), 4)
	if err != nil || threads < 1 || threads > 64 {
		writeErr(w, http.StatusBadRequest, "threads 需为 1~64 的整数")
		return
	}
	posterQ, err := formInt(r.FormValue("poster_quality"), 72)
	if err != nil || posterQ < 0 || posterQ > 100 {
		writeErr(w, http.StatusBadRequest, "poster_quality 需为 0~100 的整数")
		return
	}
	noPoster := formBool(r.FormValue("no_poster"))
	allIntra := formBool(r.FormValue("all_intra"))
	preset := strings.TrimSpace(r.FormValue("preset"))
	if preset == "" {
		preset = "slow"
	}
	switch preset {
	case "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow", "placebo":
	default:
		writeErr(w, http.StatusBadRequest, "未知 preset："+preset)
		return
	}
	matrix := strings.TrimSpace(r.FormValue("color_matrix"))
	if matrix == "" {
		matrix = "auto"
	}

	if codec == "h264" {
		if err := s.cfg.Tools.RequireH264(); err != nil {
			writeErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
	} else {
		if err := s.cfg.Tools.RequireWebp(); err != nil {
			writeErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
	}
	stem := sanitizeStem(fh.Filename)
	id := newID()
	dir := filepath.Join(s.work, id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	ext := strings.ToLower(filepath.Ext(strings.ReplaceAll(fh.Filename, "\\", "/")))
	if len(ext) > 10 || strings.ContainsAny(ext, "/\\") {
		ext = ".mp4"
	}
	inPath := filepath.Join(dir, "input"+ext)
	if err := saveUpload(file, inPath); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存上传文件失败："+err.Error())
		return
	}
	job := &Job{
		ID: id, Name: stem, Codec: codec, Stage: "queued", Frac: 0,
		Dir: dir, Input: inPath, Created: time.Now(),
		OutPath:    filepath.Join(dir, stem+".bgz"),
		PosterPath: filepath.Join(dir, stem+".poster.webp"),
	}
	if noPoster || (codec == "h264" && s.cfg.Tools.Cwebp == "") {
		job.PosterPath = ""
		noPoster = true
	}
	s.mu.Lock()
	s.jobs[id] = job
	s.mu.Unlock()
	s.cleanup()

	go s.runJob(job, opts{
		codec: codec, width: width, height: height, fps: fps, crf: crf, gop: gop,
		allIntra: allIntra, preset: preset, start: start, dur: durF, threads: threads,
		posterQ: posterQ, noPoster: noPoster, quality: quality, method: method, matrix: matrix,
	})
	writeJSON(w, http.StatusAccepted, map[string]string{"id": id, "name": stem, "codec": codec})
}

type opts struct {
	codec    string
	width    int
	height   int
	fps      float64
	crf      int
	gop      int
	allIntra bool
	preset   string
	start    float64
	dur      float64
	threads  int
	posterQ  int
	noPoster bool
	quality  int
	method   int
	matrix   string
}

func saveUpload(src multipart.File, dst string) error {
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, src); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func (s *Server) runJob(j *Job, o opts) {
	ctx := context.Background()
	var summary any
	var err error
	prog := func(p bgz.Progress) {
		// 打包器阶段进度 0..1 → 界面总进度（留 2% 给收尾）
		j.set(p.Stage, p.Detail, 0.02+0.96*p.Frac)
	}
	if o.codec == "h264" {
		var d *float64
		if o.dur > 0 {
			d = &o.dur
		}
		summary, err = bgz.PackH264(ctx, bgz.H264Options{
			Input: j.Input, Output: j.OutPath,
			Width: o.width, Height: o.height, FPS: o.fps,
			CRF: o.crf, GOP: o.gop, AllIntra: o.allIntra, Preset: o.preset,
			Start: o.start, Duration: d, Threads: o.threads,
			PosterQuality: o.posterQ, NoPoster: o.noPoster,
			Tools: s.cfg.Tools, OnProgress: prog,
		})
	} else {
		var d *float64
		if o.dur > 0 {
			d = &o.dur
		}
		summary, err = bgz.PackWebp(ctx, bgz.WebpOptions{
			Input: j.Input, Output: j.OutPath,
			Width: o.width, Height: o.height, FPS: o.fps,
			Quality: o.quality, Method: o.method, ColorMatrix: o.matrix,
			Start: o.start, Duration: d, NoPoster: o.noPoster,
			Tools: s.cfg.Tools, OnProgress: prog,
		})
	}
	j.mu.Lock()
	if err != nil {
		j.Error = err.Error()
		j.Stage = "error"
		j.Done = true
		j.mu.Unlock()
		_ = os.Remove(j.Input)
		return
	}
	j.Summary = summary
	j.Done = true
	j.Stage = "done"
	j.Detail = "完成"
	j.Frac = 1
	j.mu.Unlock()
	_ = os.Remove(j.Input)
}

func (s *Server) getJob(id string) *Job {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.jobs[id]
}

func (s *Server) handleJob(w http.ResponseWriter, r *http.Request) {
	j := s.getJob(r.PathValue("id"))
	if j == nil {
		writeErr(w, http.StatusNotFound, "job not found")
		return
	}
	writeJSON(w, http.StatusOK, j.snapshot())
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	j := s.getJob(r.PathValue("id"))
	if j == nil || j.Done == false || j.Error != "" {
		writeErr(w, http.StatusNotFound, "result not ready")
		return
	}
	kind := r.URL.Query().Get("kind")
	path := j.OutPath
	if kind == "poster" {
		if j.PosterPath == "" {
			writeErr(w, http.StatusNotFound, "no poster")
			return
		}
		path = j.PosterPath
	}
	f, err := os.Open(path)
	if err != nil {
		writeErr(w, http.StatusNotFound, "file missing")
		return
	}
	defer f.Close()
	name := filepath.Base(path)
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=\"%s\"; filename*=UTF-8''%s", asciiName(name), urlEncode(name)))
	if kind == "poster" {
		w.Header().Set("Content-Type", "image/webp")
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	http.ServeContent(w, r, name, time.Now(), f)
}

func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	j := s.getJob(r.PathValue("id"))
	if j == nil || !j.Done || j.Error != "" {
		writeErr(w, http.StatusNotFound, "result not ready")
		return
	}
	f, err := os.Open(j.OutPath)
	if err != nil {
		writeErr(w, http.StatusNotFound, "file missing")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, filepath.Base(j.OutPath), time.Time{}, f)
}

func asciiName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r < 128 && r != '"' && r != '\\' && r >= 32 {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func urlEncode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// cleanup 删除已结束且超过 1 小时的任务目录。
func (s *Server) cleanup() {
	cut := time.Now().Add(-time.Hour)
	var dead []string
	s.mu.Lock()
	for id, j := range s.jobs {
		j.mu.Lock()
		done := j.Done
		j.mu.Unlock()
		if done && j.Created.Before(cut) {
			dead = append(dead, id)
		}
	}
	for _, id := range dead {
		delete(s.jobs, id)
	}
	s.mu.Unlock()
	for _, id := range dead {
		_ = os.RemoveAll(filepath.Join(s.work, id))
	}
}

// Close 清理工作目录。
func (s *Server) Close() {
	s.mu.Lock()
	jobs := s.jobs
	s.jobs = map[string]*Job{}
	s.mu.Unlock()
	for _, j := range jobs {
		_ = os.RemoveAll(j.Dir)
	}
	_ = os.RemoveAll(s.work)
}

// ListenAndServe 监听 127.0.0.1，返回实际访问地址；ctx 取消时优雅关闭。
func (s *Server) ListenAndServe(ctx context.Context, onReady func(url string)) error {
	ln, err := listen(s.cfg.Port, 17863)
	if err != nil {
		return err
	}
	addr := ln.Addr().String()
	url := "http://" + addr + "/"
	if onReady != nil {
		onReady(url)
	}
	if s.cfg.OpenBrowser {
		go openBrowser(url)
	}
	srv := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()
	select {
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
		return nil
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func listen(port, defaultPort int) (net.Listener, error) {
	if port == 0 {
		port = defaultPort
	}
	for p := port; p < port+11; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			return ln, nil
		}
	}
	return net.Listen("tcp", "127.0.0.1:0")
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}
