#!/usr/bin/env python3
"""Measure frame redundancy without changing the BGZ format.

Stages:
1. Decode a clip at the same settings as pack.py and encode independent WebP frames.
2. Measure exact deduplication and greedy near-duplicate suppression.
3. Measure the changing-region bounding box against the previous retained frame.
4. Encode cropped patches to estimate static-background + patch savings.

The near-duplicate comparison is deliberately anchored to the last retained
frame. This avoids silently accumulating error across long chains of skipped
frames. Thresholds are 8-bit luma mean absolute differences (MAD).
"""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageStat


def run(cmd):
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError(result.stderr[-2000:])
    return result


def mad(a, b):
    return float(ImageStat.Stat(ImageChops.difference(a, b)).mean[0])


def psnr(a, b):
    x = np.asarray(a, dtype=np.float32)
    y = np.asarray(b, dtype=np.float32)
    mse = float(np.mean((x - y) ** 2))
    return round(10 * np.log10(255 * 255 / mse), 3) if mse else 100.0


def changed_box(a, b, threshold=2):
    x = np.asarray(a, dtype=np.int16)
    y = np.asarray(b, dtype=np.int16)
    mask = np.max(np.abs(x - y), axis=2) > threshold
    if not mask.any():
        return None
    ys, xs = np.where(mask)
    pad = 8
    return [max(0, int(xs.min()) - pad), max(0, int(ys.min()) - pad),
            min(a.width, int(xs.max()) + pad + 1), min(a.height, int(ys.max()) + pad + 1)]


def greedy_keep(frames, threshold):
    """Return retained indexes; threshold=0 means exact pixel equality."""
    kept = []
    for i, frame in enumerate(frames):
        if not kept or mad(frame, frames[kept[-1]]) > threshold:
            kept.append(i)
    return kept


def durations_for_keep(n, fps, kept):
    durations = []
    for pos, idx in enumerate(kept):
        end = kept[pos + 1] if pos + 1 < len(kept) else n
        durations.append(round((end - idx) / fps, 6))
    assert abs(sum(durations) - n / fps) < 1e-4
    return durations


def encode(src, dst, quality, method):
    if isinstance(src, Image.Image):
        src.save(dst, "WEBP", quality=quality, method=method)
    else:
        run(["cwebp", "-quiet", "-q", str(quality), "-m", str(method), "-mt", str(src), "-o", str(dst)])
    return dst.stat().st_size


def timeline_sheet(frames, keep, durations, output, thumb_w=192):
    cols = 8
    tw = thumb_w
    th = round(frames[0].height * tw / frames[0].width)
    rows = (len(keep) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * tw, rows * (th + 24)), "#20242c")
    draw = ImageDraw.Draw(sheet)
    for pos, idx in enumerate(keep):
        x, y = (pos % cols) * tw, (pos // cols) * (th + 24)
        sheet.paste(frames[idx].resize((tw, th), Image.Resampling.LANCZOS), (x, y))
        draw.text((x + 4, y + th + 4), f"#{idx}  {durations[pos]:.3f}s", fill="white")
    sheet.save(output)


def patch_sheet(frames, boxes, keep, output, thumb_w=192):
    cols = 6
    tw = thumb_w
    th = round(frames[0].height * tw / frames[0].width)
    rows = (len(keep) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * tw, rows * (th + 24)), "#20242c")
    draw = ImageDraw.Draw(sheet)
    for pos, idx in enumerate(keep):
        x, y = (pos % cols) * tw, (pos // cols) * (th + 24)
        image = frames[idx].resize((tw, th), Image.Resampling.LANCZOS)
        if boxes[idx] is not None:
            ImageDraw.Draw(image).rectangle(boxes[idx], outline="#ff4d4d", width=1)
        sheet.paste(image, (x, y))
        box = boxes[idx]
        area = 0 if box is None else (box[2] - box[0]) * (box[3] - box[1])
        draw.text((x + 4, y + th + 4), f"#{idx}  {area / (frames[0].width * frames[0].height):.1%}", fill="white")
    sheet.save(output)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("--output-dir", type=Path, default=Path("research/output/frame_redundancy"))
    parser.add_argument("--height", type=int, default=540)
    parser.add_argument("--fps", type=float, default=15)
    parser.add_argument("--quality", type=int, default=72)
    parser.add_argument("--method", type=int, default=4)
    parser.add_argument("--thresholds", type=float, nargs="+", default=[0.1, 0.3, 0.5, 1.0, 2.0])
    parser.add_argument("--keep", action="store_true", help="keep decoded PNGs (default: only results and previews)")
    args = parser.parse_args()

    started = time.time()
    out = args.output_dir.resolve()
    out.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="bgz-redundancy-") as tmp:
        tmp = Path(tmp)
        png_dir = tmp / "png"
        webp_dir = tmp / "webp"
        png_dir.mkdir()
        webp_dir.mkdir()
        width = int(round(args.height * 16 / 9 / 2) * 2)
        run(["ffmpeg", "-v", "error", "-y", "-i", str(args.input), "-an", "-vf",
             f"fps={args.fps},scale={width}:{args.height}:flags=lanczos",
             str(png_dir / "f_%04d.png")])
        paths = sorted(png_dir.glob("*.png"))
        if not paths:
            raise RuntimeError("no frames decoded")
        frames = [Image.open(p).convert("RGB") for p in paths]
        sizes = [encode(p, webp_dir / f"{i:04d}.webp", args.quality, args.method) for i, p in enumerate(paths)]
        n = len(frames)
        full_bytes = sum(sizes)

        adjacent_mad = [mad(frames[i - 1], frames[i]) for i in range(1, n)]
        exact_hashes = [hashlib.sha256(frame.tobytes()).digest() for frame in frames]
        exact_unique = 1 + sum(exact_hashes[i] != exact_hashes[i - 1] for i in range(1, n))

        strategies = []
        for threshold in args.thresholds:
            keep = greedy_keep(frames, threshold)
            durations = durations_for_keep(n, args.fps, keep)
            selected_bytes = sum(sizes[i] for i in keep)
            # Use the retained frame owning each source interval for an exact error estimate.
            ownership = []
            owner = 0
            for pos, idx in enumerate(keep):
                end = keep[pos + 1] if pos + 1 < len(keep) else n
                ownership.extend([idx] * (end - idx))
            errors = [mad(frames[i], frames[ownership[i]]) for i in range(n)]
            owner_psnr = [psnr(frames[i], frames[ownership[i]]) for i in range(n)]
            strategies.append({
                "threshold_mad": threshold,
                "retained_frames": len(keep),
                "removed_frames": n - len(keep),
                "webp_payload_bytes": selected_bytes,
                "payload_saved_pct": round((1 - selected_bytes / full_bytes) * 100, 2),
                "worst_owner_mad": round(max(errors), 4),
                "mean_owner_mad": round(float(np.mean(errors)), 4),
                "owner_psnr_min_db": round(min(owner_psnr), 3),
                "owner_psnr_median_db": round(float(np.median(owner_psnr)), 3),
                "duration_seconds": round(sum(durations), 6),
                "keep_indexes": keep,
                "durations_seconds": durations,
            })

        # Compare every source frame to the previous retained frame. Crop only
        # pixels that changed by >2 levels, with 8 pixels of motion padding.
        boxes = []
        patch_bytes = 0
        changed_pixels = []
        anchor = frames[0]
        for i, frame in enumerate(frames):
            box = changed_box(anchor, frame)
            boxes.append(box)
            if i and box is not None:
                x0, y0, x1, y1 = box
                patch_path = tmp / f"patch_{i:04d}.webp"
                patch_png = tmp / f"patch_{i:04d}.png"
                frame.crop(box).save(patch_png)
                encode(patch_png, patch_path, args.quality, args.method)
                patch_bytes += patch_path.stat().st_size
                changed_pixels.append((x1 - x0) * (y1 - y0))
            anchor = frame
        baseline_size = sizes[0]
        patch_total = baseline_size + patch_bytes
        # Scan mask thresholds: low thresholds catch codec noise and global
        # lighting, while higher thresholds expose genuinely localized motion.
        area_by_threshold = {}
        for threshold in (2, 5, 10, 15, 20):
            areas = []
            for i in range(1, n):
                box = changed_box(frames[i - 1], frames[i], threshold)
                if box is not None:
                    areas.append((box[2] - box[0]) * (box[3] - box[1]))
            area_by_threshold[str(threshold)] = {
                "median_box_area_pct": round(float(np.median(areas)) / (width * args.height) * 100, 2) if areas else 0,
                "frames_with_changes_pct": round(len(areas) / max(1, n - 1) * 100, 2),
            }
        # A contact sheet shows why a single global box can be misleading.
        patch_sheet(frames, boxes, list(range(0, n, max(1, n // 30))), out / "changed_regions.jpg")
        timeline_sheet(frames, strategies[-1]["keep_indexes"], strategies[-1]["durations_seconds"], out / "retained_timeline.jpg")
        for strategy in strategies:
            timeline_sheet(frames, strategy["keep_indexes"], strategy["durations_seconds"],
                           out / f"timeline_mad_{strategy['threshold_mad']}.jpg")

        # Cross-check threshold=0 against cryptographic exact duplicates.
        exact_strategy = greedy_keep(frames, 0)
        assert len(exact_strategy) == exact_unique, "exact dedup mismatch"

        report = {
            "input": str(args.input.resolve()),
            "settings": {"width": width, "height": args.height, "fps": args.fps,
                         "quality": args.quality, "method": args.method},
            "source_frames": n,
            "duration_seconds": round(n / args.fps, 6),
            "baseline": {"webp_payload_bytes": full_bytes, "webp_payload_kib": round(full_bytes / 1024, 1),
                         "avg_frame_bytes": round(full_bytes / n, 1)},
            "adjacent_mad": {"min": round(min(adjacent_mad), 4), "median": round(float(np.median(adjacent_mad)), 4),
                             "max": round(max(adjacent_mad), 4)},
            "exact_consecutive_unique_frames": exact_unique,
            "near_duplicate_strategies": strategies,
            "patch_estimate": {
                "note": "Single anchor = first frame; each patch compared with previous source frame; full-size WebP for all changes.",
                "first_frame_bytes": baseline_size,
                "patch_payload_bytes": patch_bytes,
                "total_bytes": patch_total,
                "saved_pct": round((1 - patch_total / full_bytes) * 100, 2),
                "median_changed_box_area_pct": round(float(np.median(changed_pixels)) / (width * args.height) * 100, 2) if changed_pixels else 0,
                "max_changed_box_area_pct": round(max(changed_pixels) / (width * args.height) * 100, 2) if changed_pixels else 0,
                "area_by_mask_threshold": area_by_threshold,
            },
            "elapsed_seconds": round(time.time() - started, 2),
        }
        (out / "results.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        summary = {k: v for k, v in report.items() if k != "near_duplicate_strategies"}
        summary["near_duplicate_strategies"] = [
            {k: v for k, v in row.items() if k not in ("keep_indexes", "durations_seconds")}
            for row in strategies
        ]
        (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2))
        print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
