// bgzpack — BGZLoop 帧包转换器（跨平台单文件 CLI + 本地 Web UI）。
//
// 用法：
//
//	bgzpack convert <input.mp4> -o out.bgz [--codec h264|webp] [参数…]
//	bgzpack inspect <out.bgz>
//	bgzpack doctor
//	bgzpack ui [--port 17863] [--no-open]
//
// 与 tools/bgzpack/python/pack_h264.py / pack.py 参数、产物、manifest 字节保持一致。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"bgzloop/tools/bgzpack/internal/bgz"
	"bgzloop/tools/bgzpack/internal/server"
	"bgzloop/tools/bgzpack/internal/toolchain"
)

var version = "0.1.0"

func main() {
	server.Version = version
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		fmt.Print(usage)
		return 0
	}
	switch args[0] {
	case "help", "-h", "--help":
		fmt.Print(usage)
		return 0
	case "version", "-v", "--version":
		fmt.Printf("bgzpack %s (%s)\n", version, platform())
		return 0
	case "doctor":
		return cmdDoctor(args[1:])
	case "inspect":
		return cmdInspect(args[1:])
	case "unpack":
		return cmdUnpack(args[1:])
	case "ui", "gui":
		return cmdUI(args[1:])
	case "view":
		return cmdView(args[1:])
	case "probe":
		return cmdProbe(args[1:])
	case "convert", "pack":
		return cmdConvert(args[1:])
	default:
		// 允许 bgzpack <input> -o out.bgz 的简写
		if strings.HasPrefix(args[0], "-") {
			fmt.Print(usage)
			return 2
		}
		return cmdConvert(args)
	}
}

func platform() string {
	return runtime.GOOS + "/" + runtime.GOARCH
}

const usage = `bgzpack — 把视频转成 BGZLoop 的 .bgz 循环背景帧包

用法：
  bgzpack convert <input> -o <output.bgz> [参数…]     转换（省略 -o 时输出到输入同目录 <stem>.bgz）
  bgzpack convert <input> -o out.bgz --codec webp    逐帧 WebP 帧包（兼容优先，需要 cwebp）
  bgzpack ui [--port 17863] [--no-open]              启动本地图形界面（浏览器打开）
  bgzpack view [file.bgz|video.mp4] [--port 17864] [--no-open]
                                                     独立查看器（拖放播放 webp/h264/原片，同 tools/bgzpack/view.html）
  bgzpack probe [--port 17865] [--no-open]           终端能力自检（WebCodecs / H.264 / Worker，可拖入 .bgz 实测）
  bgzpack inspect <file.bgz>                         校验已有 .bgz 的结构
  bgzpack unpack <file.bgz> [-o dir] [--frame N]     解出 webp 帧包的逐帧 WebP 与 manifest.json
  bgzpack doctor                                     检查 ffmpeg / ffprobe / cwebp
  bgzpack version | help

h264 参数（默认 codec）：
  -o, --output PATH       输出 .bgz 路径
      --width INT         输出宽度（默认按 --height 等比推算，偶数）
      --height INT        输出高度（默认 540）
      --fps FLOAT         输出帧率（默认 15）
      --crf INT           x264 CRF 0-51（默认 23）
      --gop INT           关键帧间隔帧数（默认 15）
      --all-intra         每帧都是 IDR（-g 1）
      --preset NAME       x264 preset（默认 slow）
      --start FLOAT       起始秒（默认 0）
      --duration FLOAT    片段时长秒（默认到片尾）
      --threads INT       x264 线程数（默认 4，固定以保证确定性）
      --poster-quality INT  poster WebP 质量（默认 72）
      --no-poster         不生成 <stem>.poster.webp
      --keep-h264 PATH    另存 H.264 Annex-B 裸流

webp 参数（--codec webp）：
      --quality INT       WebP 质量 0-100（默认 72）
      --method INT        WebP 压缩档 0-6（默认 4）
      --color-matrix NAME auto|bt709|bt601|smpte170m|bt470bg
      --max-frames INT    最多取帧数
      --keep-frames       保留逐帧 WebP 到 <stem>.frames/

通用：
      --codec h264|webp   负载格式（默认 h264）
      --quiet             不打印进度
`

func cmdDoctor(args []string) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	jsonOut := fs.Bool("json", false, "输出 JSON")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	ts := toolchain.Resolve()
	info := ts.Info()
	h264OK := ts.RequireH264() == nil
	webpOK := ts.RequireWebp() == nil
	if *jsonOut {
		emitJSON(map[string]any{"platform": platform(), "tools": info, "ready": map[string]bool{"h264": h264OK, "webp": webpOK}})
	} else {
		for _, it := range info {
			status := "MISSING"
			if it.OK {
				status = "ok"
			}
			fmt.Printf("%-8s %-8s %-8s %s\n", it.Name, status, it.Source, it.Path)
			if it.Version != "" {
				fmt.Printf("%-8s %s\n", "", it.Version)
			}
		}
		fmt.Printf("\nh264 打包: %s    webp 打包: %s\n", yesNo(h264OK), yesNo(webpOK))
	}
	if !h264OK && !webpOK {
		return 1
	}
	return 0
}

func yesNo(b bool) string {
	if b {
		return "可用"
	}
	return "不可用"
}

func cmdInspect(args []string) int {
	fs := flag.NewFlagSet("inspect", flag.ContinueOnError)
	flags, pos := splitArgs(args, map[string]bool{"h": true, "help": true})
	if err := fs.Parse(append(flags, pos...)); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "用法: bgzpack inspect <file.bgz>")
		return 2
	}
	res, err := bgz.Inspect(fs.Arg(0))
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	emitJSON(res)
	if !res.OK {
		return 1
	}
	return 0
}

func cmdUnpack(args []string) int {
	fs := flag.NewFlagSet("unpack", flag.ContinueOnError)
	output := fs.String("o", "", "output directory")
	fs.StringVar(output, "output", "", "output directory")
	frame := fs.Int("frame", -1, "extract only frame N (0-based)")
	flags, pos := splitArgs(args, map[string]bool{"h": true, "help": true})
	if err := fs.Parse(append(flags, pos...)); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "用法: bgzpack unpack <file.bgz> [-o dir] [--frame N]")
		return 2
	}
	var fp *int
	if *frame >= 0 {
		fp = frame
	}
	res, err := bgz.Unpack(bgz.UnpackOptions{Input: fs.Arg(0), Output: *output, Frame: fp})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	emitJSON(res)
	return 0
}

func cmdConvert(args []string) int {
	fs := flag.NewFlagSet("convert", flag.ContinueOnError)
	var (
		output        string
		codec         string
		width         int
		height        int
		fps           float64
		crf           int
		gop           int
		allIntra      bool
		preset        string
		start         float64
		duration      float64
		threads       int
		posterQuality int
		noPoster      bool
		keepH264      string
		quality       int
		method        int
		colorMatrix   string
		maxFrames     int
		keepFrames    bool
		quiet         bool
	)
	fs.StringVar(&output, "o", "", "output .bgz path")
	fs.StringVar(&output, "output", "", "output .bgz path")
	fs.StringVar(&codec, "codec", "h264", "h264 | webp")
	fs.IntVar(&width, "width", 0, "output width")
	fs.IntVar(&height, "height", 540, "output height")
	fs.Float64Var(&fps, "fps", 15, "output fps")
	fs.IntVar(&crf, "crf", 23, "x264 CRF")
	fs.IntVar(&gop, "gop", 15, "keyframe interval (frames)")
	fs.BoolVar(&allIntra, "all-intra", false, "every frame an IDR")
	fs.StringVar(&preset, "preset", "slow", "x264 preset")
	fs.Float64Var(&start, "start", 0, "start time (s)")
	fs.Float64Var(&duration, "duration", 0, "clip duration (s), 0 = rest")
	fs.IntVar(&threads, "threads", 4, "x264 threads")
	fs.IntVar(&posterQuality, "poster-quality", 72, "poster WebP quality")
	fs.BoolVar(&noPoster, "no-poster", false, "skip poster")
	fs.StringVar(&keepH264, "keep-h264", "", "also keep Annex-B stream here")
	fs.IntVar(&quality, "quality", 72, "WebP quality (webp codec)")
	fs.IntVar(&method, "method", 4, "WebP compression method (webp codec)")
	fs.StringVar(&colorMatrix, "color-matrix", "auto", "auto|bt709|bt601|smpte170m|bt470bg")
	fs.IntVar(&maxFrames, "max-frames", 0, "max frames (webp codec)")
	fs.BoolVar(&keepFrames, "keep-frames", false, "keep per-frame WebP files")
	fs.BoolVar(&quiet, "quiet", false, "no progress on stderr")
	fs.Usage = func() {
		fmt.Fprintf(os.Stderr, "用法: bgzpack convert <input> -o <output.bgz> [参数…]\n\n")
		fs.PrintDefaults()
	}
	flags, pos := splitArgs(args, map[string]bool{
		"all-intra": true, "no-poster": true, "keep-frames": true, "quiet": true, "h": true, "help": true,
	})
	if err := fs.Parse(append(flags, pos...)); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "bgzpack: 需要且仅需要一个输入文件（用法: bgzpack convert <input> -o <out.bgz>）")
		return 2
	}
	input := fs.Arg(0)
	codec = strings.ToLower(codec)
	if codec != "h264" && codec != "webp" {
		fmt.Fprintf(os.Stderr, "bgzpack: --codec 只能是 h264 或 webp，收到 %q\n", codec)
		return 2
	}
	if output == "" {
		ext := filepath.Ext(input)
		stem := strings.TrimSuffix(filepath.Base(input), ext)
		output = filepath.Join(filepath.Dir(input), stem+".bgz")
	}
	if _, err := os.Stat(input); err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: 输入文件不存在: %s\n", input)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	ts := toolchain.Resolve()
	var onProg func(bgz.Progress)
	if !quiet {
		onProg = ttyProgress()
	}
	var summary any
	var err error
	if codec == "h264" {
		var d *float64
		if duration > 0 {
			d = &duration
		}
		summary, err = bgz.PackH264(ctx, bgz.H264Options{
			Input: input, Output: output, Width: width, Height: height, FPS: fps,
			CRF: crf, GOP: gop, AllIntra: allIntra, Preset: preset, Start: start,
			Duration: d, Threads: threads, PosterQuality: posterQuality,
			NoPoster: noPoster, KeepH264: keepH264, Tools: ts, OnProgress: onProg,
		})
	} else {
		var d *float64
		if duration > 0 {
			d = &duration
		}
		summary, err = bgz.PackWebp(ctx, bgz.WebpOptions{
			Input: input, Output: output, Width: width, Height: height, FPS: fps,
			Quality: quality, Method: method, ColorMatrix: colorMatrix, Start: start,
			Duration: d, MaxFrames: maxFrames, KeepFrames: keepFrames,
			NoPoster: noPoster, Tools: ts, OnProgress: onProg,
		})
	}
	if err != nil {
		if errors.Is(err, context.Canceled) {
			fmt.Fprintln(os.Stderr, "\nbgzpack: 已取消")
			return 130
		}
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	emitJSON(summary)
	return 0
}

func cmdView(args []string) int {
	fs := flag.NewFlagSet("view", flag.ContinueOnError)
	port := fs.Int("port", 0, "本地端口（0 = 自动，默认 17864）")
	noOpen := fs.Bool("no-open", false, "不自动打开浏览器")
	flags, pos := splitArgs(args, map[string]bool{"no-open": true, "h": true, "help": true})
	if err := fs.Parse(append(flags, pos...)); err != nil {
		return 2
	}
	if fs.NArg() > 1 {
		fmt.Fprintln(os.Stderr, "用法: bgzpack view [file.bgz|video.mp4] [--port N] [--no-open]")
		return 2
	}
	file := ""
	if fs.NArg() == 1 {
		file = fs.Arg(0)
		if st, err := os.Stat(file); err != nil || st.IsDir() {
			fmt.Fprintf(os.Stderr, "bgzpack: 文件不存在或不是普通文件: %s\n", file)
			return 1
		}
	}
	v := server.NewViewer(server.ViewerConfig{
		Port: *port, OpenBrowser: !*noOpen, File: file,
	})
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Fprintln(os.Stderr, "bgzpack 查看器已启动（仅监听本机，Ctrl+C 退出；/probe 为能力自检）")
	err := v.ListenAndServe(ctx, func(url string) {
		fmt.Fprintf(os.Stderr, "→ %s\n", url)
		if file != "" {
			fmt.Fprintf(os.Stderr, "  自动加载: %s\n", file)
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	return 0
}

func cmdProbe(args []string) int {
	fs := flag.NewFlagSet("probe", flag.ContinueOnError)
	port := fs.Int("port", 0, "本地端口（0 = 自动，默认 17865）")
	noOpen := fs.Bool("no-open", false, "不自动打开浏览器")
	flags, pos := splitArgs(args, map[string]bool{"no-open": true, "h": true, "help": true})
	if err := fs.Parse(append(flags, pos...)); err != nil {
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(os.Stderr, "用法: bgzpack probe [--port N] [--no-open]")
		return 2
	}
	v := server.NewViewer(server.ViewerConfig{
		Port: *port, OpenBrowser: !*noOpen, StartPath: "probe",
	})
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Fprintln(os.Stderr, "bgzpack 能力自检已启动（仅监听本机，Ctrl+C 退出；检测 WebCodecs / H.264 / Worker，可拖入 .bgz 实测解码）")
	err := v.ListenAndServe(ctx, func(url string) {
		fmt.Fprintf(os.Stderr, "→ %s\n", url)
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	return 0
}

func cmdUI(args []string) int {
	fs := flag.NewFlagSet("ui", flag.ContinueOnError)
	port := fs.Int("port", 17863, "本地端口（0 = 自动）")
	noOpen := fs.Bool("no-open", false, "不自动打开浏览器")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	srv, err := server.New(server.Config{
		Port: *port, OpenBrowser: !*noOpen, Tools: toolchain.Resolve(),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	defer srv.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Fprintln(os.Stderr, "bgzpack UI 已启动（仅监听本机，Ctrl+C 退出）")
	err = srv.ListenAndServe(ctx, func(url string) {
		fmt.Fprintf(os.Stderr, "→ %s\n", url)
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "bgzpack: %v\n", err)
		return 1
	}
	return 0
}

// splitArgs 让「位置参数 + 选项」可以任意穿插（Go flag 默认在首个位置参数处停止解析）。
func splitArgs(args []string, boolFlags map[string]bool) (flags []string, pos []string) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if len(a) > 1 && a[0] == '-' {
			name := strings.TrimLeft(a, "-")
			if eq := strings.IndexByte(name, '='); eq >= 0 {
				flags = append(flags, a)
				continue
			}
			flags = append(flags, a)
			if boolFlags[name] {
				continue
			}
			if i+1 < len(args) {
				flags = append(flags, args[i+1])
				i++
			}
			continue
		}
		pos = append(pos, a)
	}
	return flags, pos
}

func emitJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func ttyProgress() func(bgz.Progress) {
	st, err := os.Stderr.Stat()
	tty := err == nil && st.Mode()&os.ModeCharDevice != 0
	if !tty {
		return nil
	}
	return func(p bgz.Progress) {
		if p.Stage == "done" {
			fmt.Fprintf(os.Stderr, "\r\x1b[2K[%-8s] 100%% %s\n", p.Stage, p.Detail)
			return
		}
		fmt.Fprintf(os.Stderr, "\r\x1b[2K[%-8s] %3.0f%% %s", p.Stage, p.Frac*100, p.Detail)
	}
}
