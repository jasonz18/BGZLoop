#!/usr/bin/env python3
"""
pack.py — 把一段 mp4/gif/webm 转成 webp 帧包（`.bgz`，无音轨、循环、逐帧 WebP）。

用法：
  python3 pack.py input.mp4 -o out/bg.bgz --height 540 --fps 15 --quality 72
  python3 pack.py input.mp4 -o out/bg.bgz --width 960 --height 540 --fps 12 --quality 70 --start 0 --duration 12.9

产物：
  bg.bgz            webp 帧包：magic "webp" + manifest + 每帧 WebP（顺序独立，不依赖任何视频编解码器）
  bg.poster.webp    首帧静图（占位 / 首屏 / 不支持 JS 时的静态背景）

容器布局（小端）：
  "webp" | u32 manifest_len | manifest(JSON) | u32[n] offsets | payload(WebP 帧拼接)
  旧版 magic "BGZ1" 仍可被读取端识别，但不再写出；规范见 docs/SPEC-webp.md。

依赖：ffmpeg、ffprobe、cwebp（libwebp）。
"""
import argparse, json, os, shutil, struct, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor

MAGIC = b"webp"


def die(msg):
    print("pack.py: " + msg, file=sys.stderr)
    raise SystemExit(1)


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        die(f"{' '.join(cmd[:4])} ... failed:\n{r.stderr[-800:]}")
    return r


def probe(src):
    r = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=width,height,avg_frame_rate,duration:format=duration", "-of", "json", src])
    j = json.loads(r.stdout)
    st = j["streams"][0]
    dur = float(st.get("duration") or j["format"].get("duration") or 0)
    num, den = (st.get("avg_frame_rate") or "30/1").split("/")
    fps = float(num) / float(den or 1)
    return int(st["width"]), int(st["height"]), fps, dur


def main():
    ap = argparse.ArgumentParser(description="Convert a clip into a webp .bgz background-animation pack")
    ap.add_argument("input")
    ap.add_argument("-o", "--output", required=True, help="output .bgz path")
    ap.add_argument("--width", type=int, default=None, help="output width (default: keep aspect from --height)")
    ap.add_argument("--height", type=int, default=540, help="output height (default 540)")
    ap.add_argument("--fps", type=float, default=15, help="output frame rate (default 15; 12–15 is enough for ambient backgrounds)")
    ap.add_argument("--quality", type=int, default=72, help="WebP quality 0-100 (default 72)")
    ap.add_argument("--method", type=int, default=4, help="WebP compression method 0-6 (default 4; 6 = smaller, slower to build)")
    ap.add_argument("--color-matrix", default="auto", choices=["auto", "bt709", "bt601", "smpte170m", "bt470bg"],
                    help="input YUV->RGB matrix (default auto = ffmpeg default; use bt709 for HD video if your player looks brighter)")
    ap.add_argument("--start", type=float, default=0, help="start time in seconds")
    ap.add_argument("--duration", type=float, default=None, help="clip length in seconds (default: rest of file)")
    ap.add_argument("--max-frames", type=int, default=None)
    ap.add_argument("--keep-frames", action="store_true", help="also keep the WebP frame sequence next to the .bgz")
    ap.add_argument("--no-poster", action="store_true")
    a = ap.parse_args()

    for tool in ("ffmpeg", "ffprobe", "cwebp"):
        if not shutil.which(tool):
            die(f"{tool} not found in PATH")

    sw, sh, sfps, sdur = probe(a.input)
    dur = a.duration if a.duration is not None else max(0.0, sdur - a.start)
    out_w = a.width if a.width else int(round(a.height * sw / sh / 2) * 2)
    out_h = a.height
    n = max(1, int(round(dur * a.fps)))
    if a.max_frames:
        n = min(n, a.max_frames)

    out_path = os.path.abspath(a.output)
    out_dir = os.path.dirname(out_path)
    os.makedirs(out_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(out_path))[0]
    t0 = time.time()
    tmp = tempfile.mkdtemp(prefix="bgz-")
    try:
        png_dir = os.path.join(tmp, "png")
        webp_dir = os.path.join(tmp, "webp")
        os.makedirs(png_dir); os.makedirs(webp_dir)
        vf = f"fps={a.fps},scale={out_w}:{out_h}:flags=lanczos"
        if a.color_matrix != "auto":
            vf += f":in_color_matrix={a.color_matrix}"
        run(["ffmpeg", "-v", "error", "-y", "-ss", str(a.start), "-i", a.input, "-t", f"{dur + 0.5}",
             "-an", "-vf", vf, "-frames:v", str(n), os.path.join(png_dir, "f_%04d.png")])
        pngs = sorted(os.path.join(png_dir, f) for f in os.listdir(png_dir))
        n = len(pngs)
        if n == 0:
            die("no frames decoded")

        def enc(pair):
            i, p = pair
            dst = os.path.join(webp_dir, f"f{i:04d}.webp")
            run(["cwebp", "-quiet", "-q", str(a.quality), "-m", str(a.method), "-mt", p, "-o", dst])
            return dst

        with ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 4)) as ex:
            frames = list(ex.map(enc, enumerate(pngs)))
        payload = [open(f, "rb").read() for f in frames]

        manifest = {
            "v": 1, "w": out_w, "h": out_h, "fps": a.fps, "n": n, "codec": "webp",
            "q": a.quality, "loop": True, "dur": round(n / a.fps, 3),
        }
        mj = json.dumps(manifest, separators=(",", ":")).encode()
        offs, cur = [], 0
        for b in payload:
            offs.append(cur); cur += len(b)
        tmp_out = out_path + ".tmp"
        with open(tmp_out, "wb") as fh:
            fh.write(MAGIC)
            fh.write(struct.pack("<I", len(mj)))
            fh.write(mj)
            fh.write(struct.pack(f"<{n}I", *offs))
            for b in payload:
                fh.write(b)
        os.replace(tmp_out, out_path)

        poster_bytes = 0
        if not a.no_poster:
            poster = os.path.join(out_dir, stem + ".poster.webp")
            shutil.copyfile(frames[0], poster)
            poster_bytes = os.path.getsize(poster)
        if a.keep_frames:
            dst = os.path.join(out_dir, stem + ".frames")
            shutil.rmtree(dst, ignore_errors=True)
            shutil.copytree(webp_dir, dst)

        total = os.path.getsize(out_path)
        # loop seam diagnostic: mean abs luma difference first vs last frame, vs adjacent frames
        seam = None
        try:
            from PIL import Image, ImageChops, ImageStat
            def mad(p, q):
                return sum(ImageStat.Stat(ImageChops.difference(Image.open(p).convert("L"), Image.open(q).convert("L"))).mean)
            seam = {
                "first_last": round(mad(frames[0], frames[-1]), 2),
                "adjacent_med": round(sorted(mad(frames[i], frames[i + 1]) for i in range(0, n - 1, max(1, n // 24)))[n // 48 or 0], 2),
            }
        except Exception:
            pass
        print(json.dumps({
            "output": out_path, "bytes": total, "kb": round(total / 1024),
            "poster_bytes": poster_bytes, "w": out_w, "h": out_h, "fps": a.fps, "frames": n,
            "avg_frame_bytes": round(sum(len(b) for b in payload) / n), "quality": a.quality,
            "loop_seam": seam, "seconds": round(time.time() - t0, 1),
        }, ensure_ascii=False, indent=2))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
