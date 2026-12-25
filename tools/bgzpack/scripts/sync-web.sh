#!/usr/bin/env bash
# 把仓库根 bgpack/ 下的播放器脚本同步进 Go 工具的嵌入目录（UI 预览用）。
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cp "$ROOT/bgpack/bg-video.js" "$HERE/internal/server/web/bg-video.js"
cp "$ROOT/bgpack/bg-loop.js" "$HERE/internal/server/web/bg-loop.js"
echo "synced bg-video.js / bg-loop.js -> internal/server/web/"
