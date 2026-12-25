#!/usr/bin/env python3
"""Generate a controlled ambient background and run frame_redundancy.py on it.

The clip has a perfectly static gradient background and a few small moving
sprites. It verifies that the patch estimator detects localized motion rather
than reporting a whole-frame change for every frame.
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
OUT = HERE / "output" / "synthetic_redundancy"
W, H, FPS, SECONDS = 960, 540, 15, 10
N = FPS * SECONDS


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    y = np.linspace(0, 1, H, dtype=np.float32)[:, None, None]
    top = np.array([28, 78, 158], dtype=np.float32)[None, None, :]
    bottom = np.array([8, 24, 62], dtype=np.float32)[None, None, :]
    background = np.broadcast_to(top * (1 - y) + bottom * y, (H, W, 3)).astype(np.uint8).copy()
    video = OUT / "localized_motion.mp4"
    command = [
        "ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-an", "-c:v", "libx264",
        "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", str(video),
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE)
    for i in range(N):
        image = Image.fromarray(background)
        draw = ImageDraw.Draw(image)
        x = int(100 + (W - 200) * i / (N - 1))
        yy = int(H * 0.55 + 70 * np.sin(i / N * np.pi * 2))
        draw.ellipse((x - 22, yy - 22, x + 22, yy + 22), fill=(245, 205, 95))
        draw.ellipse((x - 8, yy - 8, x + 8, yy + 8), fill=(255, 240, 170))
        for p in range(5):
            px = int(x - 55 + p * 26 + 5 * np.sin(i / 12 + p))
            py = int(yy + 55 + 18 * np.cos(i / 17 + p))
            draw.ellipse((px - 4, py - 4, px + 4, py + 4), fill=(150, 205, 240))
        process.stdin.write(image.tobytes())
    process.stdin.close()
    if process.wait():
        raise RuntimeError("ffmpeg failed")
    subprocess.run([sys.executable, str(HERE / "frame_redundancy.py"), str(video),
                    "--output-dir", str(OUT / "analysis")], check=True)
    summary = json.loads((OUT / "analysis" / "summary.json").read_text())
    patch = summary["patch_estimate"]
    assert patch["median_changed_box_area_pct"] < 25, patch
    assert patch["saved_pct"] > 60, patch
    print("Synthetic localized-motion assertions passed.")


if __name__ == "__main__":
    main()
