#!/usr/bin/env bash
# 交叉编译 bgzpack 发布包（CLI + 本地 UI 共用一个可执行文件）。
#
# 用法：
#   tools/bgzpack/scripts/build-release.sh
#
# 产物：tools/bgzpack/dist/<os>_<arch>/bgzpack(.exe) 与 bgzpack_<ver>_<os>_<arch>.zip
#
# 三种随包分发 ffmpeg 的方式（任选）：
#   A. 便携 zip：把目标平台的 ffmpeg/ffprobe(.exe)/cwebp 放进
#      tools/bgzpack/third_party/<os>_<arch>/ ，脚本会一并塞进 zip（放在 bgzpack 同目录）。
#   B. 单文件内嵌：把二进制放进 internal/toolchain/bundle/<os>_<arch>/ 后再构建
#      （go:embed 会把它们编译进 bgzpack；首次运行时解包到用户缓存目录）。
#   C. 不随包：客户端自行安装 ffmpeg 到 PATH（macOS: brew install ffmpeg webp）。
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
VERSION="${VERSION:-$(sed -n 's/.*"version": *"\([0-9][^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)}"
VERSION="${VERSION:-1.0.0}"
DIST="$HERE/dist"
TP="$HERE/third_party"

"$HERE/scripts/sync-web.sh" >/dev/null

TARGETS=("darwin amd64" "darwin arm64" "windows amd64" "windows arm64" "linux amd64" "linux arm64")
rm -rf "$DIST"
mkdir -p "$DIST"

for t in "${TARGETS[@]}"; do
  set -- $t
  os="$1"; arch="$2"
  ext=""; [ "$os" = "windows" ] && ext=".exe"
  outdir="$DIST/${os}_${arch}"
  mkdir -p "$outdir"
  ( cd "$HERE" && GOOS="$os" GOARCH="$arch" CGO_ENABLED=0 go build -trimpath \
      -ldflags "-s -w -X main.version=${VERSION}" -o "$outdir/bgzpack${ext}" . )
  # 随包 ffmpeg（方式 A）
  if [ -d "$TP/${os}_${arch}" ]; then
    cp -R "$TP/${os}_${arch}/." "$outdir/"
  fi
  # 使用说明
  cat > "$outdir/README.txt" <<EOF
BGZLoop Converter (bgzpack ${VERSION}) — ${os}_${arch}

本目录自包含转换器，解压后无需安装 Python：

  GUI（推荐给客户）：双击运行 bgzpack${ext}  （等价于 bgzpack${ext} ui）
     会启动本地页面 http://127.0.0.1:17863/ 并自动打开浏览器

  CLI：
     ./bgzpack${ext} convert input.mp4 -o bg.bgz --height 540 --fps 15
     ./bgzpack${ext} convert input.mp4 -o bg.bgz --codec webp --height 540 --fps 10
     ./bgzpack${ext} inspect bg.bgz
     ./bgzpack${ext} unpack assets/webp/bg.bgz -o out/frames
     ./bgzpack${ext} view assets/h264/bg.bgz     # 独立查看器（拖放播放 webp/h264/原片）
     ./bgzpack${ext} doctor

依赖 ffmpeg / ffprobe（H.264 帧包必需）；WebP 帧包与 poster 还需要 cwebp。
若本目录内没有这些程序，请安装到 PATH，或用 BGZPACK_FFMPEG / BGZPACK_FFPROBE / BGZPACK_CWEBP 指定路径。
预览与页面上线请用 Chrome / Edge（需要 WebCodecs H.264）。
EOF
  ( cd "$DIST" && zip -qr "bgzpack_${VERSION}_${os}_${arch}.zip" "${os}_${arch}" )
  echo "built ${outdir}/bgzpack${ext}"
done
echo "release done -> $DIST"
