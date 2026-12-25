#!/usr/bin/env python3
"""Generate candidate web-background assets from the source mp4 (v2, incremental).

Per profile under research/assets/<name>/:
  frames/f0000.webp ...   still WebP sequence (feeds pack.zip / pack.bgz / anim.webp)
  anim.webp               animated WebP (img2webp -min_size -lossy)
  anim.apng               APNG (only when --apng, ffmpeg plays=0)
  sprite.webp             sprite atlas + sprite.json (only when --sprite)
  pack.zip / pack.bgz     frame packs (STORE zip / webp .bgz container)
  info.json

H.264 bench packs (h264 .bgz, via bgpack/pack_h264.py) live under research/assets/h264/:
  wcw_960_15.bgz          GOP crf23 / gop15, 960x540 15fps
  wcw_960_10.bgz          GOP crf23 / gop15, 960x540 10fps
  wcai_960_15.bgz         All-Intra crf23,   960x540 15fps
  info.json               per-pack manifest summary
Run: python3 research/gen_assets.py h264 [name ...]   ("bgz2" is accepted as a legacy alias)
"""
import json, os, shutil, struct, subprocess, sys, time, zipfile
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.abspath(__file__))
ORIGINAL = "/Users/wells/Downloads/7926e5d465b4c1e40e70d17887b425ad.mp4"
LOCAL_COPY = os.path.join(ROOT, "assets", "video", "orig_1080_30.mp4")
SRC = ORIGINAL if os.path.exists(ORIGINAL) else LOCAL_COPY
OUT = os.path.join(ROOT, "assets")
DUR = 12.9333

PROFILES = {
    "p1280_15_q72": (1280, 720, 15, 72),
    "p960_15_q72": (960, 540, 15, 72),
    "p960_15_q60": (960, 540, 15, 60),
    "p960_12_q70": (960, 540, 12, 70),
    "p960_30_q72": (960, 540, 30, 72),
    "p640_15_q70": (640, 360, 15, 70),
    "p640_12_q70": (640, 360, 12, 70),
    "p960_10_q70": (960, 540, 10, 70),
    "p640_10_q70": (640, 360, 10, 70),
    "p480_12_q70": (480, 270, 12, 70),
}


def run(cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[:3]}... failed:\n{r.stderr[-600:]}")
    return r


def nframes(fps):
    return int(round(DUR * fps))


def build(name, apng=False, sprite=False, anim=True):
    w, h, fps, q = PROFILES[name]
    pdir = os.path.join(OUT, name)
    frame_dir = os.path.join(pdir, "frames")
    n = nframes(fps)
    info_p = os.path.join(pdir, "info.json")
    info = json.load(open(info_p)) if os.path.exists(info_p) and os.path.exists(frame_dir) and len(os.listdir(frame_dir)) == n else {}
    t0 = time.time()

    if not info:
        shutil.rmtree(pdir, ignore_errors=True)
        png_dir = os.path.join(pdir, "png")
        os.makedirs(png_dir)
        os.makedirs(frame_dir)
        run(["ffmpeg", "-v", "error", "-y", "-i", SRC,
             "-vf", f"fps={fps},scale={w}:{h}:flags=lanczos", "-frames:v", str(n),
             os.path.join(png_dir, "f_%04d.png")])
        pngs = sorted(os.path.join(png_dir, f) for f in os.listdir(png_dir))

        def enc(a):
            i, p = a
            run(["cwebp", "-quiet", "-q", str(q), "-m", "4", "-mt", p, "-o", os.path.join(frame_dir, f"f{i:04d}.webp")])

        with ThreadPoolExecutor(max_workers=8) as ex:
            list(ex.map(enc, enumerate(pngs)))
        frames = sorted(os.path.join(frame_dir, f) for f in os.listdir(frame_dir))
        fb = [open(f, "rb").read() for f in frames]
        info = {"name": name, "width": w, "height": h, "fps": fps, "q": q, "frames": n,
                "frames_webp_sum_bytes": sum(len(b) for b in fb), "avg_frame_bytes": round(sum(len(b) for b in fb) / n)}
        if apng:
            ap = os.path.join(pdir, "anim.apng")
            run(["ffmpeg", "-v", "error", "-y", "-framerate", str(fps), "-i", os.path.join(png_dir, "f_%04d.png"),
                 "-plays", "0", "-f", "apng", ap])
            info["apng_bytes"] = os.path.getsize(ap)
        if sprite:
            cols = 13
            rows = (n + cols - 1) // cols
            sp_png = os.path.join(pdir, "sprite.png")
            sp = os.path.join(pdir, "sprite.webp")
            run(["ffmpeg", "-v", "error", "-y", "-framerate", str(fps), "-i", os.path.join(png_dir, "f_%04d.png"),
                 "-vf", f"tile={cols}x{rows}", "-frames:v", "1", sp_png])
            run(["cwebp", "-quiet", "-q", str(q), "-m", "2", "-mt", "-o", sp, sp_png])
            os.remove(sp_png)
            info["sprite"] = {"cols": cols, "rows": rows, "bytes": os.path.getsize(sp),
                              "decoded_mb": round(cols * w * rows * h * 4 / 1e6, 1)}
        shutil.rmtree(png_dir)

        # frame packs
        zp = os.path.join(pdir, "pack.zip")
        with zipfile.ZipFile(zp, "w", compression=zipfile.ZIP_STORED) as z:
            z.writestr("manifest.json", json.dumps(info))
            for i, b in enumerate(fb):
                z.writestr(f"f{i:04d}.webp", b)
        info["zip_bytes"] = os.path.getsize(zp)
        man = {"v": 1, "w": w, "h": h, "fps": fps, "n": len(fb), "codec": "webp", "q": q, "loop": True}
        mj = json.dumps(man, separators=(",", ":")).encode()
        offs, cur = [], 0
        for b in fb:
            offs.append(cur)
            cur += len(b)
        bp = os.path.join(pdir, "pack.bgz")
        with open(bp, "wb") as fh:
            fh.write(b"webp")
            fh.write(struct.pack("<I", len(mj)))
            fh.write(mj)
            fh.write(struct.pack(f"<{len(offs)}I", *offs))
            for b in fb:
                fh.write(b)
        info["bgz_bytes"] = os.path.getsize(bp)
        json.dump(info, open(info_p, "w"), indent=2)

    if anim and not os.path.exists(os.path.join(pdir, "anim.webp")):
        dur = int(round(1000 / fps))
        frames = sorted(os.path.join(frame_dir, f) for f in os.listdir(frame_dir))
        args = ["img2webp", "-loop", "0", "-min_size", "-lossy", "-q", str(q), "-d", str(dur)] + frames + \
               ["-o", os.path.join(pdir, "anim.webp")]
        run(args)
        info["anim_webp_bytes"] = os.path.getsize(os.path.join(pdir, "anim.webp"))
        json.dump(info, open(info_p, "w"), indent=2)

    print(f"{name}: {json.dumps({k: v for k, v in info.items() if k != 'name'})} [{time.time()-t0:.0f}s]")


H264_DIR = os.path.join(OUT, "h264")
H264_PROFILES = {
    "wcw_960_15": {"height": 540, "fps": 15, "crf": 23, "gop": 15, "all_intra": False},
    "wcw_960_10": {"height": 540, "fps": 10, "crf": 23, "gop": 15, "all_intra": False},
    "wcai_960_15": {"height": 540, "fps": 15, "crf": 23, "gop": 1, "all_intra": True},
}


def build_h264(names=None):
    """Encode h264 bench packs with bgpack/pack_h264.py (deterministic flags) and write info.json."""
    os.makedirs(H264_DIR, exist_ok=True)
    info_p = os.path.join(H264_DIR, "info.json")
    infos = json.load(open(info_p)) if os.path.exists(info_p) else {}
    packer = os.path.join(ROOT, "..", "bgpack", "pack_h264.py")
    for nm in names or list(H264_PROFILES):
        p = H264_PROFILES[nm]
        out = os.path.join(H264_DIR, nm + ".bgz")
        cmd = [sys.executable, packer, SRC, "-o", out, "--height", str(p["height"]), "--fps", str(p["fps"]),
               "--crf", str(p["crf"]), "--no-poster"]
        cmd += ["--all-intra"] if p["all_intra"] else ["--gop", str(p["gop"])]
        r = run(cmd)
        pk = json.loads(r.stdout)
        infos[nm] = {
            "name": nm, "file": nm + ".bgz", "width": pk["w"], "height": pk["h"], "fps": pk["fps"],
            "frames": pk["frames"], "bytes": pk["bytes"], "avg_au_bytes": pk["avg_au_bytes"],
            "codec": pk["codec"], "allIntra": pk["allIntra"], "gop": pk["gop"], "keyframes": pk["keyframes"],
            "crf": pk["crf"], "dur": round(pk["frames"] / pk["fps"], 3),
        }
        json.dump(infos, open(info_p, "w"), indent=2)
        print(f"{nm}: {json.dumps({k: v for k, v in infos[nm].items() if k != 'name'})}")


if __name__ == "__main__":
    argv = sys.argv[1:]
    if argv and argv[0] in ("h264", "bgz2"):
        build_h264(argv[1:])
        sys.exit(0)
    which = []
    flags = set()
    for a in sys.argv[1:]:
        if a.startswith("--"):
            flags.add(a[2:])
        else:
            which.append(a)
    names = which or list(PROFILES)
    for nm in names:
        build(nm, apng="apng" in flags, sprite="sprite" in flags, anim="noanim" not in flags)
