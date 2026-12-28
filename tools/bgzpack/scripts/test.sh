#!/usr/bin/env bash
# bgzpack 自测：go test + 构建 + 与 Python 打包器逐字节对比 + 规范断言 + UI 冒烟。
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d /tmp/bgzpack-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bgzpack"

echo "[1/5] go test ./..."
(cd "$HERE" && go test ./...)

echo "[2/5] go build"
(cd "$HERE" && go build -o "$BIN" .)

command -v ffmpeg >/dev/null || { echo "skip: ffmpeg not found"; exit 0; }

echo "[3/5] h264 产物逐字节对比 pack_h264.py"
for spec in \
  "small:--height 180 --fps 5 --duration 2" \
  "allintra:--height 180 --fps 5 --duration 2 --all-intra --crf 28 --no-poster" \
  "tail:--height 180 --fps 5 --duration 2 --gop 4 --no-poster" \
  "seg:--height 240 --fps 10 --start 1.5 --duration 3 --gop 6 --crf 26 --preset medium --threads 2"; do
  name="${spec%%:*}"; args="${spec#*:}"
  mkdir -p "$TMP/go/$name" "$TMP/py/$name"
  "$BIN" convert "$ROOT/assets/src/demo2.mp4" -o "$TMP/go/$name/out.bgz" $args --quiet >/dev/null
  python3 "$HERE/python/pack_h264.py" "$ROOT/assets/src/demo2.mp4" -o "$TMP/py/$name/out.bgz" $args >/dev/null
  cmp "$TMP/go/$name/out.bgz" "$TMP/py/$name/out.bgz" || { echo "FAIL h264 $name bytes differ"; exit 1; }
  if [ -f "$TMP/py/$name/out.poster.webp" ]; then
    cmp "$TMP/go/$name/out.poster.webp" "$TMP/py/$name/out.poster.webp" || { echo "FAIL h264 $name poster differs"; exit 1; }
  fi
  echo "  PASS $name"
done

echo "[4/5] 规范断言 + inspect"
python3 - "$TMP" "$ROOT" <<'EOF'
import json, os, subprocess, sys
tmp, root = sys.argv[1], sys.argv[2]
sys.path.insert(0, os.path.join(root, "tests"))
import test_h264_spec as spec
for name in os.listdir(os.path.join(tmp, "go")):
    p = os.path.join(tmp, "go", name, "out.bgz")
    spec.assert_h264(p)
    r = subprocess.run([os.path.join(tmp, "bgzpack"), "inspect", p], capture_output=True, text=True, check=True)
    d = json.loads(r.stdout)
    assert d["ok"] and not d.get("problems"), d
print("  PASS spec + inspect")
EOF

if command -v cwebp >/dev/null; then
  echo "[5/5] webp 产物逐字节对比 pack.py"
  mkdir -p "$TMP/go/w" "$TMP/py/w"
  "$BIN" convert "$ROOT/assets/src/demo2.mp4" -o "$TMP/go/w/out.bgz" --codec webp --height 180 --fps 5 --duration 2 --quality 70 --quiet >/dev/null
  python3 "$HERE/python/pack.py" "$ROOT/assets/src/demo2.mp4" -o "$TMP/py/w/out.bgz" --height 180 --fps 5 --duration 2 --quality 70 >/dev/null
  cmp "$TMP/go/w/out.bgz" "$TMP/py/w/out.bgz" || { echo "FAIL webp bytes differ"; exit 1; }
  echo "  PASS webp"
else
  echo "[5/5] skip webp（无 cwebp）"
fi
echo "ALL PASS"
