#!/usr/bin/env bash
# 把 tools/bgzpack/ 下的查看器 / 自检页同步进 internal/server/web/（go:embed 内嵌）：
#   - bg-loop.js / bg-video.js 由 `npm run build` 直接生成在 tools/bgzpack/internal/server/web/
#   - view.html / probe.html 由 scripts/build_view.py 生成，规范位置在 tools/bgzpack/，
#     同时写回 internal/server/web/；本脚本用于发布前兜底同步
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
for f in view.html probe.html; do
  cp "$HERE/$f" "$HERE/internal/server/web/$f"
done
echo "synced view.html / probe.html -> internal/server/web/"
