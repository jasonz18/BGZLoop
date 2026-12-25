package bgz

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
)

// MediaInfo 是 ffprobe 读出的源视频信息。
type MediaInfo struct {
	Width    int     `json:"width"`
	Height   int     `json:"height"`
	FPS      float64 `json:"fps"`
	Duration float64 `json:"duration"`
}

type probeJSON struct {
	Streams []struct {
		Width        int    `json:"width"`
		Height       int    `json:"height"`
		AvgFrameRate string `json:"avg_frame_rate"`
		Duration     string `json:"duration"`
	} `json:"streams"`
	Format struct {
		Duration string `json:"duration"`
	} `json:"format"`
}

// Probe 调用 ffprobe 读取首个视频流参数，语义与 pack*.py 的 probe() 对齐。
func Probe(ctx context.Context, ffprobe, src string) (MediaInfo, error) {
	args := []string{"-v", "error", "-select_streams", "v:0", "-show_entries",
		"stream=width,height,avg_frame_rate,duration:format=duration", "-of", "json", src}
	var out, errb bytes.Buffer
	cmd := exec.CommandContext(ctx, ffprobe, args...)
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		return MediaInfo{}, fmt.Errorf("ffprobe failed: %v\n%s", err, tail(errb.String(), 800))
	}
	var pj probeJSON
	if err := json.Unmarshal(out.Bytes(), &pj); err != nil {
		return MediaInfo{}, fmt.Errorf("ffprobe: bad JSON: %w", err)
	}
	if len(pj.Streams) == 0 {
		return MediaInfo{}, errors.New("no video stream found in input")
	}
	st := pj.Streams[0]
	dur, _ := parseFloat(st.Duration)
	if dur == 0 {
		dur, _ = parseFloat(pj.Format.Duration)
	}
	fps := parseRational(st.AvgFrameRate)
	if fps <= 0 {
		fps = 30
	}
	return MediaInfo{Width: st.Width, Height: st.Height, FPS: fps, Duration: dur}, nil
}

func parseFloat(s string) (float64, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, errors.New("empty")
	}
	return strconv.ParseFloat(s, 64)
}

// parseRational 解析 ffprobe 的 "num/den" 帧率写法。
func parseRational(s string) float64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	parts := strings.SplitN(s, "/", 2)
	num, err := strconv.ParseFloat(parts[0], 64)
	if err != nil {
		return 0
	}
	if len(parts) == 1 {
		return num
	}
	den, err := strconv.ParseFloat(parts[1], 64)
	if err != nil || den == 0 {
		return 0
	}
	return num / den
}

func tail(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return "..." + s[len(s)-n:]
}
