package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ViewerConfig 是独立查看器（bgzpack view）的启动参数。
type ViewerConfig struct {
	Port        int
	OpenBrowser bool
	File        string // 可选：启动后自动加载的本地 .bgz / 视频文件
	StartPath   string // 可选：浏览器自动打开的路径（如 "probe" 直达能力自检页）
}

// Viewer 提供与 tools/bgzpack/view.html 同功能的本地查看器：
// 按 magic 自动分流 webp / h264 帧包，原片走原生 <video> 对照，支持暂停、后备切换、换文件；
// 另附 /probe 能力自检页。仅监听 127.0.0.1。
type Viewer struct {
	cfg ViewerConfig
}

func NewViewer(cfg ViewerConfig) *Viewer { return &Viewer{cfg: cfg} }

func (v *Viewer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /", v.handleView)
	mux.HandleFunc("GET /probe", v.handleProbe)
	mux.HandleFunc("GET /file", v.handleFile)
	return mux
}

func (v *Viewer) render(name string, autoLoad bool) ([]byte, error) {
	data, err := webFS.ReadFile("web/" + name)
	if err != nil {
		return nil, err
	}
	if !autoLoad || v.cfg.File == "" {
		return data, nil
	}
	label, err := json.Marshal(filepath.Base(v.cfg.File))
	if err != nil {
		return nil, err
	}
	// 复用查看器原有的拖放入口：构造 File + DragEvent('drop')，不改动内嵌 HTML。
	inject := fmt.Sprintf(`<script>
(async function(){
  try{
    var r = await fetch('/file', {cache:'no-store'});
    if(!r.ok) throw new Error('HTTP ' + r.status);
    var buf = await r.arrayBuffer();
    var dt = new DataTransfer();
    dt.items.add(new File([buf], %s));
    document.getElementById('stage').dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt}));
  }catch(e){
    var el = document.getElementById('err');
    if(el){ el.textContent = '自动加载失败：' + e + '（可直接拖放文件）'; el.style.display = 'block'; }
  }
})();
</script>`, label)
	html := string(data)
	idx := strings.LastIndex(html, "</body>")
	if idx < 0 {
		return data, nil
	}
	return []byte(html[:idx] + inject + html[idx:]), nil
}

func (v *Viewer) handleView(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	data, err := v.render("view.html", true)
	if err != nil {
		http.Error(w, "viewer not found", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func (v *Viewer) handleProbe(w http.ResponseWriter, r *http.Request) {
	data, err := v.render("probe.html", false)
	if err != nil {
		http.Error(w, "probe page not found", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(data)
}

func (v *Viewer) handleFile(w http.ResponseWriter, r *http.Request) {
	if v.cfg.File == "" {
		http.NotFound(w, r)
		return
	}
	if _, err := os.Stat(v.cfg.File); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, v.cfg.File)
}

func (v *Viewer) startURL(addr string) string {
	return "http://" + addr + "/" + strings.TrimPrefix(v.cfg.StartPath, "/")
}

// ListenAndServe 监听 127.0.0.1（默认 17864，占用顺延），ctx 取消时优雅关闭。
func (v *Viewer) ListenAndServe(ctx context.Context, onReady func(url string)) error {
	ln, err := listen(v.cfg.Port, 17864)
	if err != nil {
		return err
	}
	addr := ln.Addr().String()
	url := v.startURL(addr)
	if onReady != nil {
		onReady(url)
	}
	if v.cfg.OpenBrowser {
		go openBrowser(url)
	}
	srv := &http.Server{Handler: v.Handler(), ReadHeaderTimeout: 10 * time.Second}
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
