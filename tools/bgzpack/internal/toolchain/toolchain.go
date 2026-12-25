// Package toolchain 负责定位 ffmpeg / ffprobe / cwebp 三个外部工具。
//
// 查找顺序（先命中先用）：
//  1. 环境变量覆盖：BGZPACK_FFMPEG / BGZPACK_FFPROBE / BGZPACK_CWEBP
//  2. 编译期内嵌：bundle/<goos>_<goarch>/<tool>（即 build 时 -tags bundle 或把二进制放进该目录），
//     运行时解包到用户缓存目录
//  3. 可执行文件同目录：<exeDir>/<tool>、<exeDir>/bin/<tool>、<exeDir>/tools/<goos>_<goarch>/<tool>
//     这是「绿色版 zip」分发方式，解压即用
//  4. PATH
package toolchain

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

//go:embed bundle/*
var bundleFS embed.FS

// Toolset 保存三个外部工具的绝对路径；缺失的为空字符串。
type Toolset struct {
	FFmpeg  string
	FFprobe string
	Cwebp   string
	// Sources 记录每个工具的来源：env / bundled / local / path，缺失为 ""
	Sources map[string]string
}

type ToolInfo struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Source  string `json:"source"`
	Version string `json:"version"`
	OK      bool   `json:"ok"`
}

func ExeName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

func exeDir() string {
	p, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		p = r
	}
	return filepath.Dir(p)
}

func isExecutable(p string) bool {
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return st.Mode()&0o111 != 0
}

// Resolve 解析三件套路径；缺失的工具留空，调用方按需报错。
func Resolve() Toolset {
	ts := Toolset{Sources: map[string]string{}}
	ts.FFmpeg, ts.Sources["ffmpeg"] = resolveTool("ffmpeg", os.Getenv("BGZPACK_FFMPEG"))
	ts.FFprobe, ts.Sources["ffprobe"] = resolveTool("ffprobe", os.Getenv("BGZPACK_FFPROBE"))
	ts.Cwebp, ts.Sources["cwebp"] = resolveTool("cwebp", os.Getenv("BGZPACK_CWEBP"))
	return ts
}

func resolveTool(name, override string) (string, string) {
	if override != "" {
		if isExecutable(override) {
			return override, "env"
		}
	}
	if p, err := extractBundled(name); err == nil && p != "" {
		return p, "bundled"
	}
	if dir := exeDir(); dir != "" {
		cands := []string{
			filepath.Join(dir, ExeName(name)),
			filepath.Join(dir, "bin", ExeName(name)),
			filepath.Join(dir, "tools", runtime.GOOS+"_"+runtime.GOARCH, ExeName(name)),
		}
		for _, c := range cands {
			if isExecutable(c) {
				return c, "local"
			}
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p, "path"
	}
	return "", ""
}

// extractBundled 把内嵌的当前平台工具解包到缓存目录；未内嵌时返回 ("", nil)。
func extractBundled(name string) (string, error) {
	key := runtime.GOOS + "_" + runtime.GOARCH
	data, err := bundleFS.ReadFile("bundle/" + key + "/" + ExeName(name))
	if err != nil || len(data) == 0 {
		return "", nil
	}
	cache, err := os.UserCacheDir()
	if err != nil || cache == "" {
		cache = os.TempDir()
	}
	dir := filepath.Join(cache, "bgzpack", "bin", key)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	dst := filepath.Join(dir, ExeName(name))
	stamp := dst + ".sha256"
	if b, err := os.ReadFile(stamp); err == nil && strings.TrimSpace(string(b)) == hex.EncodeToString(sum[:]) {
		if isExecutable(dst) {
			return dst, nil
		}
	}
	tmp := dst + ".tmp"
	if err := os.WriteFile(tmp, data, 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		// Windows 上目标被占用时退化为直接覆盖
		if werr := os.WriteFile(dst, data, 0o755); werr != nil {
			return "", werr
		}
		_ = os.Remove(tmp)
	}
	_ = os.Chmod(dst, 0o755)
	_ = os.WriteFile(stamp, []byte(hex.EncodeToString(sum[:])), 0o644)
	return dst, nil
}

// Version 返回工具版本（第一行输出）。
func Version(bin string) string {
	if bin == "" {
		return ""
	}
	out, err := exec.Command(bin, "-version").CombinedOutput()
	if err != nil && len(out) == 0 {
		return ""
	}
	line := strings.SplitN(string(out), "\n", 2)[0]
	return strings.TrimSpace(line)
}

// Info 汇总当前工具链状态，供 CLI doctor 与 UI 顶部状态条使用。
func (ts Toolset) Info() []ToolInfo {
	items := []ToolInfo{
		{Name: "ffmpeg", Path: ts.FFmpeg, Source: ts.Sources["ffmpeg"]},
		{Name: "ffprobe", Path: ts.FFprobe, Source: ts.Sources["ffprobe"]},
		{Name: "cwebp", Path: ts.Cwebp, Source: ts.Sources["cwebp"]},
	}
	for i := range items {
		if items[i].Path != "" {
			items[i].Version = Version(items[i].Path)
			items[i].OK = true
		}
	}
	return items
}

// RequireH264 校验 h264 打包所需工具。
func (ts Toolset) RequireH264() error {
	var miss []string
	if ts.FFmpeg == "" {
		miss = append(miss, "ffmpeg")
	}
	if ts.FFprobe == "" {
		miss = append(miss, "ffprobe")
	}
	if len(miss) > 0 {
		return fmt.Errorf("%s not found (put it next to bgzpack, install it in PATH, or set BGZPACK_<NAME>)", strings.Join(miss, ", "))
	}
	return nil
}

// RequireWebp 校验 webp 打包所需工具。
func (ts Toolset) RequireWebp() error {
	if err := ts.RequireH264(); err != nil {
		return err
	}
	if ts.Cwebp == "" {
		return fmt.Errorf("cwebp not found (needed for --codec webp; install libwebp or set BGZPACK_CWEBP)")
	}
	return nil
}
