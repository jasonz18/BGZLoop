#!/usr/bin/env python3
"""pack_delta.py — 把视频打包成 webp 帧包的「运动补偿＋量化残差」变体（容器头与 webp 帧包相同，manifest.mode="mc_delta"）。

帧载荷：
  K 关键帧：完整 WebP 字节
  D 差分帧："BGZD" + uint32(运动矢量 WebP 长度) + 运动矢量 WebP + 残差 WebP
    运动矢量 WebP：R=dx+range, G=dy+range, B=0，grid 尺寸为 ceil(w/block) x ceil(h/block)
    残差 WebP：RGB 三通道 = clip(round((source - prediction) / quantStep), -127, 127) + 128

manifest 中与差分相关的元数据：
  mode="mc_delta", quantStep, residualQ, gop, motion{block,range,search,stride,grid}, frameTypes

用法：
  python3 bgpack/pack_delta.py assets/src/bg.mp4 -o assets/webp/bg.delta.bgz --quant-step 2
"""
import argparse
import json
import os
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

MAGIC = b"webp"
DELTA_MAGIC = b"BGZD"


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(" ".join(str(c) for c in cmd[:4]) + " failed:\n" + r.stderr[-1500:])
    return r


def encode_webp(array_or_path, dst, quality=72, lossless=False, method=4):
    image = Image.open(array_or_path).convert("RGB") if isinstance(array_or_path, (str, Path)) else Image.fromarray(array_or_path.astype(np.uint8))
    image.save(dst, "WEBP", quality=quality, lossless=lossless, method=method)
    return dst.stat().st_size


def psnr(a, b):
    mse = float(np.mean((a.astype(np.float32) - b.astype(np.float32)) ** 2))
    return 10 * np.log10(255 * 255 / mse) if mse > 0 else 100.0


def estimate_motion(reference, target, block, search, stride):
    ref = reference[::2, ::2].mean(axis=2).astype(np.int16)
    tgt = target[::2, ::2].mean(axis=2).astype(np.int16)
    h, w = ref.shape
    bs = block // 2
    sr = search // 2
    step = max(1, stride // 2)
    gw = (w + bs - 1) // bs
    gh = (h + bs - 1) // bs
    dx_grid = np.zeros((gh, gw), dtype=np.int8)
    dy_grid = np.zeros((gh, gw), dtype=np.int8)
    for by in range(gh):
        y0 = min(by * bs, h - bs)
        for bx in range(gw):
            x0 = min(bx * bs, w - bs)
            patch = tgt[y0:y0 + bs, x0:x0 + bs]
            best_cost, best_dx, best_dy = float("inf"), 0, 0
            for dy in range(-sr, sr + 1, step):
                for dx in range(-sr, sr + 1, step):
                    x1, y1 = x0 + dx, y0 + dy
                    if x1 < 0 or y1 < 0 or x1 + bs > w or y1 + bs > h:
                        continue
                    cost = float(np.mean(np.abs(patch - ref[y1:y1 + bs, x1:x1 + bs])))
                    if cost < best_cost:
                        best_cost, best_dx, best_dy = cost, dx * 2, dy * 2
            dx_grid[by, bx] = best_dx
            dy_grid[by, bx] = best_dy
    scale = search
    motion = np.stack([dx_grid.astype(np.uint8) + scale,
                       dy_grid.astype(np.uint8) + scale,
                       np.zeros_like(dx_grid, dtype=np.uint8)], axis=2)
    return motion, [gw, gh]


def warp(reference, motion, block, search):
    out = reference.copy()
    h, w, _ = reference.shape
    dx_grid = motion[..., 0].astype(np.int16) - search
    dy_grid = motion[..., 1].astype(np.int16) - search
    gh, gw = dx_grid.shape
    for by in range(gh):
        y0 = by * block
        for bx in range(gw):
            x0 = bx * block
            y1, x1 = y0 + int(dy_grid[by, bx]), x0 + int(dx_grid[by, bx])
            cw = max(0, min(block, w - x0, w - x1))
            ch = max(0, min(block, h - y0, h - y1))
            if y1 >= 0 and x1 >= 0 and cw > 0 and ch > 0:
                out[y0:y0 + ch, x0:x0 + cw] = reference[y1:y1 + ch, x1:x1 + cw]
    return out


def main():
    ap = argparse.ArgumentParser(description="Pack a video into the webp .bgz motion-compensated residual variant (manifest.mode=mc_delta)")
    ap.add_argument("input")
    ap.add_argument("-o", "--output", required=True)
    ap.add_argument("--width", type=int, default=None)
    ap.add_argument("--height", type=int, default=540)
    ap.add_argument("--fps", type=float, default=15)
    ap.add_argument("--duration", type=float, default=None, help="clip duration in seconds")
    ap.add_argument("--quality", type=int, default=72, help="keyframe WebP quality")
    ap.add_argument("--residual-quality", type=int, default=70, help="residual WebP quality")
    ap.add_argument("--quant-step", type=int, default=2, help="signed residual quantization step (written to manifest)")
    ap.add_argument("--gop", type=int, default=8, help="max frames between keyframes")
    ap.add_argument("--method", type=int, default=4)
    ap.add_argument("--block", type=int, default=32)
    ap.add_argument("--search", type=int, default=12)
    ap.add_argument("--stride", type=int, default=4)
    ap.add_argument("--no-poster", action="store_true")
    args = ap.parse_args()
    if not 1 <= args.quant_step <= 127:
        raise SystemExit("--quant-step must be between 1 and 127")
    if args.search >= 127:
        raise SystemExit("--search must be < 127")

    probe = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                 "stream=width,height:format=duration", "-of", "json", args.input])
    info = json.loads(probe.stdout)
    sw = int(info["streams"][0]["width"])
    sh = int(info["streams"][0]["height"])
    w = args.width or int(round(args.height * sw / sh / 2) * 2)
    h = args.height
    out_path = Path(args.output).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.time()

    with tempfile.TemporaryDirectory(prefix="bgz-delta-pack-") as tmp:
        tmp = Path(tmp)
        png_dir = tmp / "png"
        webp_dir = tmp / "webp"
        png_dir.mkdir(); webp_dir.mkdir()
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", args.input, "-an"]
        if args.duration is not None:
            cmd += ["-t", str(args.duration)]
        cmd += ["-vf", f"fps={args.fps},scale={w}:{h}:flags=lanczos", str(png_dir / "f_%04d.png")]
        run(cmd)
        paths = sorted(png_dir.glob("*.png"))
        if not paths:
            raise RuntimeError("no frames decoded")
        frames = [np.asarray(Image.open(p).convert("RGB"), dtype=np.int16) for p in paths]
        n = len(frames)
        payload = []
        frame_types = []
        psnrs = []
        key_count = 0
        delta_count = 0
        anchor = None
        motion_grid = None

        for i, source in enumerate(frames):
            key_file = webp_dir / f"k_{i:04d}.webp"
            key_size = encode_webp(source, key_file, quality=args.quality, method=args.method)
            force_key = (i == 0 or i % args.gop == 0)
            chosen = None
            if not force_key and anchor is not None:
                motion, motion_grid = estimate_motion(anchor, source, args.block, args.search, args.stride)
                motion_file = webp_dir / f"m_{i:04d}.webp"
                motion_size = encode_webp(motion, motion_file, lossless=True, method=args.method)
                predicted = warp(anchor, motion, args.block, args.search)
                residual = source - predicted
                quantized = np.clip(np.round(residual / args.quant_step), -127, 127).astype(np.int16) + 128
                residual_file = webp_dir / f"r_{i:04d}.webp"
                residual_size = encode_webp(quantized, residual_file, quality=args.residual_quality, method=args.method)
                delta_size = 4 + 4 + motion_size + residual_size
                if delta_size < key_size:
                    motion_bytes = motion_file.read_bytes()
                    residual_bytes = residual_file.read_bytes()
                    chosen = DELTA_MAGIC + struct.pack("<I", len(motion_bytes)) + motion_bytes + residual_bytes
                    decoded = (np.asarray(Image.open(residual_file).convert("RGB"), dtype=np.int16) - 128) * args.quant_step
                    recon = np.clip(predicted + decoded, 0, 255).astype(np.int16)
                    delta_count += 1
            if chosen is None:
                chosen = key_file.read_bytes()
                anchor = np.asarray(Image.open(key_file).convert("RGB"), dtype=np.int16)
                recon = anchor
                key_count += 1
                frame_types.append("K")
            else:
                frame_types.append("D")
            payload.append(chosen)
            psnrs.append(psnr(source, recon))

        manifest = {
            "v": 1, "w": w, "h": h, "fps": args.fps, "n": n, "codec": "webp",
            "q": args.quality, "loop": True, "dur": round(n / args.fps, 3),
            "mode": "mc_delta",
            "quantStep": args.quant_step,
            "residualQ": args.residual_quality,
            "gop": args.gop,
            "motion": {
                "block": args.block, "range": args.search, "search": args.search,
                "stride": args.stride, "grid": motion_grid,
            },
            "frameTypes": "".join(frame_types),
        }
        mj = json.dumps(manifest, separators=(",", ":")).encode()
        offs = []
        cur = 0
        for b in payload:
            offs.append(cur)
            cur += len(b)
        tmp_out = str(out_path) + ".tmp"
        with open(tmp_out, "wb") as fh:
            fh.write(MAGIC)
            fh.write(struct.pack("<I", len(mj)))
            fh.write(mj)
            fh.write(struct.pack(f"<{n}I", *offs))
            for b in payload:
                fh.write(b)
        os.replace(tmp_out, out_path)
        poster_bytes = 0
        if not args.no_poster:
            poster = out_path.with_name(out_path.stem + ".poster.webp")
            poster.write_bytes(payload[0] if frame_types[0] == "K" else encode_webp(frames[0], poster, quality=args.quality, method=args.method))
            poster_bytes = poster.stat().st_size
        print(json.dumps({
            "output": str(out_path), "bytes": out_path.stat().st_size,
            "kib": round(out_path.stat().st_size / 1024, 1),
            "frames": n, "keyframes": key_count, "delta_frames": delta_count,
            "quantStep": args.quant_step, "poster_bytes": poster_bytes,
            "psnr_mean_db": round(float(np.mean(psnrs)), 3),
            "psnr_min_db": round(min(psnrs), 3),
            "seconds": round(time.time() - t0, 1),
        }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
