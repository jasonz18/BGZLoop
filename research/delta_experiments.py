#!/usr/bin/env python3
"""Prototype and measure inter-frame compression for BGZ.

Modes:
  baseline       independent lossy WebP (current pack.py behavior)
  delta          keyframe + lossless signed pixel residual (G controls GOP)
  mc_delta       keyframe + coarse block motion compensation + lossless residual
  denoise        temporal exponential moving average + independent lossy WebP

Residual format for the prototype: signed RGB residual d = source - reference,
packed as positive and negative uint8 channels in a lossless WebP image.
The reference is always the previous *reconstructed* frame, so drift cannot
accumulate silently. If residual bytes exceed the keyframe bytes, a new
keyframe is inserted automatically.
"""
import argparse
import base64
import io
import json
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr[-1500:])


def encode_webp(image, dst, quality=72, lossless=False, method=4):
    if isinstance(image, np.ndarray):
        image = Image.fromarray(image.astype(np.uint8))
    image.save(dst, "WEBP", quality=quality, lossless=lossless, method=method)
    return dst.stat().st_size


def decode_rgb(path):
    return np.asarray(Image.open(path).convert("RGB"), dtype=np.int16)


def psnr(a, b):
    mse = float(np.mean((a.astype(np.float32) - b.astype(np.float32)) ** 2))
    return 10 * np.log10(255 * 255 / mse) if mse > 0 else 100.0


def pack_rgb_residual(residual, path, step=4, res_quality=70):
    """Quantize signed RGB residual around 128 and encode as one lossy WebP."""
    quantized = np.clip(np.round(residual / step), -127, 127).astype(np.int16) + 128
    return encode_webp(quantized.astype(np.uint8), path, quality=res_quality)


def unpack_rgb_residual(path, shape, step=4):
    return (decode_rgb(path) - 128) * step


def estimate_motion_blocks(reference, target, block=32, search=12, step=4):
    """Integer block matching on 2x downsampled luma, returning full-res vectors."""
    ref = reference[::2, ::2].mean(axis=2).astype(np.int16)
    tgt = target[::2, ::2].mean(axis=2).astype(np.int16)
    h, w = ref.shape
    bs = block // 2
    sr = search // 2
    dx_grid = np.zeros((h // bs, w // bs), dtype=np.int8)
    dy_grid = np.zeros_like(dx_grid)
    for by, y0 in enumerate(range(0, h - bs + 1, bs)):
        for bx, x0 in enumerate(range(0, w - bs + 1, bs)):
            patch = tgt[y0:y0 + bs, x0:x0 + bs]
            best_cost = np.inf
            best_dx = best_dy = 0
            for dy in range(-sr, sr + 1, max(1, step // 2)):
                for dx in range(-sr, sr + 1, max(1, step // 2)):
                    x1, y1 = x0 + dx, y0 + dy
                    if x1 < 0 or y1 < 0 or x1 + bs > w or y1 + bs > h:
                        continue
                    cost = float(np.mean(np.abs(patch - ref[y1:y1 + bs, x1:x1 + bs])))
                    if cost < best_cost:
                        best_cost, best_dx, best_dy = cost, dx * 2, dy * 2
            dx_grid[by, bx] = best_dx
            dy_grid[by, bx] = best_dy
    return dx_grid, dy_grid


def warp_blocks(reference, dx_grid, dy_grid, block=32):
    out = reference.copy()
    h, w, _ = reference.shape
    for by in range(dx_grid.shape[0]):
        y0 = by * block
        for bx in range(dx_grid.shape[1]):
            x0 = bx * block
            y1 = y0 + int(dy_grid[by, bx])
            x1 = x0 + int(dx_grid[by, bx])
            y2, x2 = min(h, y1 + block), min(w, x1 + block)
            if y1 >= 0 and x1 >= 0 and y2 <= h and x2 <= w:
                out[y0:y0 + (y2 - y1), x0:x0 + (x2 - x1)] = reference[y1:y2, x1:x2]
    return out


def encode_sequence(frames, root, mode, gop=8, quality=72, denoise_alpha=0.35,
                    res_step=4, res_quality=70):
    root.mkdir(parents=True, exist_ok=True)
    recon_dir = root / "recon"
    if recon_dir.exists():
        for old in recon_dir.glob("*"):
            old.unlink()
    else:
        recon_dir.mkdir()
    root = recon_dir
    n = len(frames)
    h, w, _ = frames[0].shape
    total_bytes = 0
    keyframes = 0
    residuals = 0
    psnrs = []
    t0 = time.time()
    recon = None

    for i, source in enumerate(frames):
        key_path = root / f"k_{i:04d}.webp"
        res_path = root / f"r_{i:04d}.webp"
        mot_path = root / f"m_{i:04d}.webp"
        is_key = (i == 0) or (mode in ("delta", "mc_delta") and i % gop == 0)

        if mode == "baseline":
            frame_bytes = encode_webp(source, key_path, quality=quality)
            recon = decode_rgb(key_path)
            keyframes += 1
        elif mode == "denoise":
            smoothed = source if i == 0 else np.clip(
                denoise_alpha * source + (1 - denoise_alpha) * recon, 0, 255).astype(np.int16)
            frame_bytes = encode_webp(smoothed, key_path, quality=quality)
            recon = decode_rgb(key_path)
            keyframes += 1
            # Evaluate reconstructed denoised frame against original source.
            psnrs.append(psnr(source, recon))
            total_bytes += frame_bytes
            continue
        else:
            if is_key:
                frame_bytes = encode_webp(source, key_path, quality=quality)
                recon = decode_rgb(key_path)
                keyframes += 1
            else:
                predicted = recon
                motion_bytes = 0
                if mode == "mc_delta":
                    dx, dy = estimate_motion_blocks(recon, source)
                    predicted = warp_blocks(recon, dx, dy)
                    motion = np.stack([dx.astype(np.uint8) + 16, dy.astype(np.uint8) + 16,
                                       np.zeros_like(dx, dtype=np.uint8)], axis=2)
                    motion_bytes = encode_webp(motion, mot_path, lossless=True)
                residual = source - predicted
                residual_bytes = pack_rgb_residual(residual, res_path, step=res_step,
                                                   res_quality=res_quality)
                frame_bytes = residual_bytes + motion_bytes
                decoded_residual = unpack_rgb_residual(res_path, source.shape, step=res_step)
                candidate = np.clip(predicted + decoded_residual, 0, 255).astype(np.int16)
                # Fallback to an independent keyframe if the residual was not worth it.
                key_cost = encode_webp(source, key_path, quality=quality)
                if frame_bytes > key_cost:
                    recon = decode_rgb(key_path)
                    frame_bytes = key_cost
                    keyframes += 1
                    res_path.unlink(missing_ok=True)
                    mot_path.unlink(missing_ok=True)
                else:
                    recon = candidate
                    residuals += 1
        total_bytes += frame_bytes
        psnrs.append(psnr(source, recon))

    return {
        "mode": mode,
        "gop": gop,
        "quality": quality,
        "denoise_alpha": denoise_alpha if mode == "denoise" else None,
        "residual_step": res_step if mode in ("delta", "mc_delta") else None,
        "residual_quality": res_quality if mode in ("delta", "mc_delta") else None,
        "frames": n,
        "bytes": total_bytes,
        "kib": round(total_bytes / 1024, 1),
        "keyframes": keyframes,
        "residual_frames": residuals,
        "psnr_min_db": round(min(psnrs), 3),
        "psnr_mean_db": round(float(np.mean(psnrs)), 3),
        "seconds": round(time.time() - t0, 1),
        "reconstructed_dir": str(root),
    }


def build_preview(sequences, out_html, fps=15, sample_step=2, thumb_width=384):
    """Generate a self-contained HTML viewer with embedded data-URI frames."""
    cards = []
    for row in sequences:
        directory = Path(row["reconstructed_dir"])
        paths = sorted(directory.glob("k_*.webp"))[::sample_step]
        frames = []
        for p in paths:
            image = Image.open(p).convert("RGB")
            thumb_height = round(image.height * thumb_width / image.width)
            image = image.resize((thumb_width, thumb_height), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            image.save(buf, "WEBP", quality=60, method=2)
            frames.append("data:image/webp;base64," + base64.b64encode(buf.getvalue()).decode("ascii"))
        cards.append({"label": row["label"], "bytes": row["bytes"],
                      "psnr": row["psnr_mean_db"], "frames": frames})
    data = json.dumps(cards, separators=(",", ":"))
    html = """<!doctype html><meta charset="utf-8"><title>BGZ 帧间压缩对照</title>
<style>
body{margin:0;background:#0c1118;color:#e8eef6;font:14px system-ui;padding:18px}
h1{font-size:20px;margin:0 0 6px}p.sub{color:#94a3b8;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:14px}
.card{background:#151d28;border:1px solid #293548;border-radius:10px;overflow:hidden}
.card header{display:flex;justify-content:space-between;align-items:baseline;padding:10px 12px;gap:8px}
.card b{font-size:15px}.meta{color:#93c5fd;font-variant-numeric:tabular-nums;font-size:12px}
canvas{width:100%;display:block;aspect-ratio:16/9;background:#000}
.controls{display:flex;gap:12px;align-items:center;padding:12px;background:#111823}
input[type=range]{flex:1}button{background:#2563eb;color:white;border:0;border-radius:6px;padding:7px 14px;cursor:pointer}
</style><h1>BGZ 帧间压缩对照</h1><p class="sub">所有视图同步播放（预览抽帧 7.5fps），可拖动进度条对比细节与运动连续性；1:1 细节请看 detail_crop.jpg。</p>
<div class="controls"><button id=toggle>暂停</button><input id=seek type=range min=0 value=0><span id=frame></span></div>
<div class="grid" id=grid></div>
<script>
const CARDS = __DATA__;
const N = Math.max(...CARDS.map(c=>c.frames.length));
const FPS = __FPS__;
const grid = document.getElementById('grid');
const canvases = CARDS.map(c=>{
  const el = document.createElement('div'); el.className='card';
  el.innerHTML = `<header><b>${c.label}</b><span class="meta">${(c.bytes/1048576).toFixed(2)} MiB · PSNR ${c.psnr} dB</span></header><canvas width=960 height=540></canvas>`;
  grid.appendChild(el);
  const canvas = el.querySelector('canvas');
  return {ctx:canvas.getContext('2d'), img:new Image(), files:c.frames};
});
let idx=0, playing=true, last=performance.now(), acc=0;
function render(i){
  canvases.forEach(c=>{
    const f=c.files[Math.min(i,c.files.length-1)];
    if(!f) return;
    c.img.onload=()=>c.ctx.drawImage(c.img,0,0,960,540);
    c.img.src=f;
  });
  document.getElementById('seek').value=i;
  document.getElementById('frame').textContent=(i+1)+' / '+N;
}
function tick(now){
  const dt=now-last; last=now;
  if(playing){acc+=dt; const step=1000/FPS; if(acc>=step){idx=(idx+Math.floor(acc/step))%N; acc%=step; render(idx);}}
  requestAnimationFrame(tick);
}
document.getElementById('seek').max=N-1;
document.getElementById('seek').oninput=e=>{idx=+e.target.value; render(idx)};
document.getElementById('toggle').onclick=e=>{playing=!playing;e.target.textContent=playing?'暂停':'播放'};
render(0);requestAnimationFrame(tick);
</script>""".replace("__DATA__", data).replace("__FPS__", str(fps))
    out_html.write_text(html)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input", type=Path)
    ap.add_argument("--output-dir", type=Path, default=Path("research/output/delta_compare"))
    ap.add_argument("--height", type=int, default=540)
    ap.add_argument("--fps", type=float, default=15)
    ap.add_argument("--quality", type=int, default=72)
    ap.add_argument("--gop", type=int, nargs="+", default=[4, 8])
    ap.add_argument("--steps", type=int, nargs="+", default=[2, 4, 8])
    ap.add_argument("--limit", type=int, default=None)
    args = ap.parse_args()

    out = args.output_dir.resolve()
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="bgz-delta-") as tmp:
        tmp = Path(tmp)
        width = int(round(args.height * 16 / 9 / 2) * 2)
        run(["ffmpeg", "-v", "error", "-y", "-i", str(args.input), "-an", "-vf",
             f"fps={args.fps},scale={width}:{args.height}:flags=lanczos",
             str(tmp / "f_%04d.png")])
        paths = sorted(tmp.glob("*.png"))
        if args.limit:
            paths = paths[:args.limit]
        frames = [np.asarray(Image.open(p).convert("RGB"), dtype=np.int16) for p in paths]
        n = len(frames)
        baseline_bytes = None
        configs = [("baseline", {"mode": "baseline"})]
        for step in args.steps:
            configs.append((f"delta-G8-S{step}", {"mode": "delta", "gop": 8, "res_step": step}))
            configs.append((f"mc-delta-G8-S{step}", {"mode": "mc_delta", "gop": 8, "res_step": step}))
        configs.append(("denoise-a0.60", {"mode": "denoise", "denoise_alpha": 0.60}))

        results = []
        for label, kwargs in configs:
            print(f"running {label} ...", flush=True)
            row = encode_sequence(frames, out / label.replace("-", "_"), **kwargs)
            row["label"] = label
            if baseline_bytes is None:
                baseline_bytes = row["bytes"]
            row["saved_pct_vs_baseline"] = round((1 - row["bytes"] / baseline_bytes) * 100, 2)
            results.append(row)
            print(json.dumps({k: v for k, v in row.items() if k != "reconstructed_dir"}, ensure_ascii=False), flush=True)

        report = {
            "input": str(args.input.resolve()),
            "settings": {"width": width, "height": args.height, "fps": args.fps,
                         "quality": args.quality, "frames": n, "seconds": round(n / args.fps, 3)},
            "results": results,
        }
        (out / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        build_preview(results, out / "compare.html", args.fps / 2, sample_step=2)


if __name__ == "__main__":
    main()
