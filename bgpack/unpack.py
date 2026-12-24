#!/usr/bin/env python3
"""
unpack.py — 把 BGZ1 帧包解成独立的 WebP 帧，方便用任意图片查看器打开。

用法：
  python3 bgpack/unpack.py assets/bg.bgz                 # 解到 assets/bg_frames/，打印 manifest
  python3 bgpack/unpack.py assets/bg.bgz -o out/frames   # 指定输出目录
  python3 bgpack/unpack.py assets/bg.bgz --frame 30 -o out/   # 只取第 30 帧
  python3 bgpack/unpack.py assets/bg.bgz --sheet contact.png # 额外生成缩略图拼图（需 Pillow）

依赖：标准库即可；--sheet 需要 Pillow。
"""
import argparse, json, os, struct, sys


def unpack(path):
    with open(path, "rb") as fh:
        buf = fh.read()
    if buf[:4] != b"BGZ1":
        # 兼容 research/ 里的 STORE zip 包
        if buf[:2] == b"PK":
            return unpack_zip(path, buf)
        raise SystemExit(f"unpack.py: {path} 不是 BGZ1 容器（前 4 字节 {buf[:4]!r}）")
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
    ap = argparse.ArgumentParser(description="Extract frames from a BGZ1 background-animation package")
    ap.add_argument("input")
    ap.add_argument("-o", "--output", default=None, help="output directory (default: <stem>_frames/)")
    ap.add_argument("--frame", type=int, default=None, help="extract only frame N (0-based)")
    ap.add_argument("--sheet", default=None, help="also write a contact sheet PNG (needs Pillow)")
    a = ap.parse_args()

    man, frames = unpack(a.input)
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
