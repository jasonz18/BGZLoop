#!/usr/bin/env python3
"""
unpack.py — 把 webp 帧包（`.bgz`，magic "webp"，兼容旧版 "BGZ1"）解成独立的 WebP 帧，方便用任意图片查看器打开。

用法：
  python3 bgpack/unpack.py assets/webp/bg.bgz                # 解到 assets/webp/bg_frames/，打印 manifest
  python3 bgpack/unpack.py assets/webp/bg.bgz -o out/frames  # 指定输出目录
  python3 bgpack/unpack.py assets/webp/bg.bgz --frame 30 -o out/   # 只取第 30 帧
  python3 bgpack/unpack.py assets/webp/bg.bgz --sheet contact.png  # 额外生成缩略图拼图（需 Pillow）

依赖：标准库即可；--sheet 需要 Pillow。
"""
import argparse, json, os, struct, sys


def unpack(path):
    with open(path, "rb") as fh:
        buf = fh.read()
    if buf[:4] not in (b"webp", b"BGZ1"):  # "BGZ1" 为旧版 magic，只读兼容
        # 兼容 research/ 里的 STORE zip 包
        if buf[:2] == b"PK":
            return unpack_zip(path, buf)
        if buf[:4] in (b"h264", b"BGZ2"):
            raise SystemExit(f"unpack.py: {path} 是 h264 帧包（{buf[:4]!r}），unpack.py 只解 webp 帧包")
        raise SystemExit(f"unpack.py: {path} 不是 webp 帧包（前 4 字节 {buf[:4]!r}）")
    ml = struct.unpack_from("<I", buf, 4)[0]
    man = json.loads(buf[8:8 + ml].decode("utf-8"))
    n = man["n"]
    p = 8 + ml
    offs = struct.unpack_from(f"<{n}I", buf, p)
    base = p + 4 * n
    frames = []
    for i in range(n):
        s = base + offs[i]
        e = base + offs[i + 1] if i + 1 < n else len(buf)
        frames.append(buf[s:e])
    man["_bytes"] = len(buf)
    return man, frames


def restore_frames(man, frames):
    """将 mc_delta 的差分载荷重建为独立 WebP；普通 webp 帧包原样返回。"""
    if man.get("mode") != "mc_delta":
        return frames
    import io
    import numpy as np
    from PIL import Image

    step = man.get("quantStep", 2)
    block = man.get("motion", {}).get("block", 32)
    rng = man.get("motion", {}).get("range", 12)
    gw, gh = man.get("motion", {}).get("grid", [0, 0])
    w, h = man["w"], man["h"]
    out = []
    prev = None
    key = None
    for raw in frames:
        if raw[:4] != b"BGZD":
            prev = np.asarray(Image.open(io.BytesIO(raw)).convert("RGB"), dtype=np.int16)
            key = prev
        else:
            mlen = struct.unpack_from("<I", raw, 4)[0]
            motion = np.asarray(Image.open(io.BytesIO(raw[8:8 + mlen])).convert("RGB"), dtype=np.int16)
            residual = np.asarray(Image.open(io.BytesIO(raw[8 + mlen:])).convert("RGB"), dtype=np.int16)
            if not gw or not gh:
                gw, gh = motion.shape[1], motion.shape[0]
            predicted = key.copy()
            for by in range(gh):
                y0 = by * block
                for bx in range(gw):
                    x0 = bx * block
                    vi = (by * gw + bx) * 3
                    sx = x0 + int(motion[by, bx, 0]) - rng
                    sy = y0 + int(motion[by, bx, 1]) - rng
                    cw = max(0, min(block, w - x0, w - sx))
                    ch = max(0, min(block, h - y0, h - sy))
                    if sx >= 0 and sy >= 0 and cw and ch:
                        predicted[y0:y0 + ch, x0:x0 + cw] = key[sy:sy + ch, sx:sx + cw]
            prev = np.clip(predicted + (residual - 128) * step, 0, 255).astype(np.uint8).astype(np.int16)
        buf = io.BytesIO()
        Image.fromarray(prev.astype(np.uint8)).save(buf, "WEBP", quality=95)
        out.append(buf.getvalue())
    return out


def unpack_zip(path, buf):
    import zipfile, io
    with zipfile.ZipFile(io.BytesIO(buf)) as z:
        man = json.loads(z.read("manifest.json"))
        names = sorted([x for x in z.namelist() if x.endswith(".webp")])
        frames = [z.read(x) for x in names]
        # 兼容旧版 info.json 风格的 manifest（frames/width/height 而非 n/w/h）
        man.setdefault("n", man.get("frames", len(frames)))
        man.setdefault("w", man.get("width"))
        man.setdefault("h", man.get("height"))
        man["codec"] = "webp"
    man["_bytes"] = len(buf)
    return man, frames


def main():
    ap = argparse.ArgumentParser(description="Extract frames from a webp .bgz background-animation package")
    ap.add_argument("input")
    ap.add_argument("-o", "--output", default=None, help="output directory (default: <stem>_frames/)")
    ap.add_argument("--frame", type=int, default=None, help="extract only frame N (0-based)")
    ap.add_argument("--sheet", default=None, help="also write a contact sheet PNG (needs Pillow)")
    a = ap.parse_args()

    man, frames = unpack(a.input)
    frames = restore_frames(man, frames)
    stem = os.path.splitext(os.path.basename(a.input))[0]
    out = a.output or os.path.join(os.path.dirname(os.path.abspath(a.input)), stem + "_frames")
    os.makedirs(out, exist_ok=True)
    if a.frame is not None:
        if not 0 <= a.frame < len(frames):
            raise SystemExit(f"unpack.py: frame {a.frame} out of range (0..{len(frames)-1})")
        targets = [a.frame]
    else:
        targets = range(len(frames))

    for i in targets:
        with open(os.path.join(out, f"f{i:04d}.webp"), "wb") as fh:
            fh.write(frames[i])
    with open(os.path.join(out, "manifest.json"), "w") as fh:
        json.dump(man, fh, indent=2, ensure_ascii=False)

    summary = {
        "input": os.path.abspath(a.input),
        "bytes": man.pop("_bytes"),
        "w": man["w"], "h": man["h"], "fps": man["fps"], "frames": man["n"],
        "duration": man.get("dur"), "codec": man.get("codec"), "quality": man.get("q"),
        "extracted": len(list(targets)), "output": os.path.abspath(out),
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if a.sheet:
        from PIL import Image, ImageDraw
        import io
        cols = 8
        tw = 240
        th = round(tw * man["h"] / man["w"])
        rows = (len(frames) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * tw, rows * (th + 22)), (6, 18, 34))
        draw = ImageDraw.Draw(sheet)
        for i, b in enumerate(frames):
            im = Image.open(io.BytesIO(b)).convert("RGB").resize((tw, th), Image.LANCZOS)
            x, y = (i % cols) * tw, (i // cols) * (th + 22)
            sheet.paste(im, (x, y))
            draw.text((x + 5, y + th + 3), f"#{i:03d}  {i / man['fps']:.2f}s", fill=(160, 210, 240))
        sheet.save(a.sheet)
        print("contact sheet:", os.path.abspath(a.sheet))


if __name__ == "__main__":
    main()
