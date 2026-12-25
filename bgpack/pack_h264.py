#!/usr/bin/env python3
"""
pack_h264.py — 把一段 mp4/gif/webm 转成 h264 帧包（`.bgz`，H.264 Annex-B 访问单元）。

用法：
  python3 pack_h264.py input.mp4 -o out/bg.bgz --height 540 --fps 15
  python3 pack_h264.py input.mp4 -o out/bg.bgz --height 540 --fps 10 --crf 23 --gop 15
  python3 pack_h264.py input.mp4 -o out/bg.bgz --all-intra --crf 28

产物：
  bg.bgz              h264 帧包：magic "h264" + manifest + 访问单元偏移表 + Annex-B 访问单元序列
  bg.poster.webp      首帧静图（占位 / 首屏 / 不支持 WebCodecs 时的静态背景）
  （webp 帧包与 h264 帧包分目录存放，poster 统一命名 `<stem>.poster.webp`；与 webp 帧包同目录时请确保 stem 不同）

容器布局（小端）：
  "h264" | u32 manifest_len | manifest(JSON) | u32[n] offsets | payload(AU 拼接)
  AU[i] = payload[offsets[i] : (i+1<n ? offsets[i+1] : payload_len)]
  manifest.codec 由 SPS 的 profile_idc/constraint_flags/level_idc 生成，无 description（Annex-B）。
  旧版 magic "BGZ2"（manifest.v=2）仍可被读取端识别，但不再写出；规范见 docs/SPEC-h264.md。

依赖：ffmpeg、ffprobe、cwebp（libwebp）。
"""
import argparse, json, os, shutil, struct, subprocess, sys, tempfile, time

MAGIC = b"h264"


def die(msg):
    print("pack_h264.py: " + msg, file=sys.stderr)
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


def parse_nals(buf):
    """扫描起始码，返回 [(start, end, start_code_len, nal_type)]。"""
    n = len(buf)
    i = 0
    pos = []
    while i + 2 < n:
        if buf[i] == 0 and buf[i + 1] == 0:
            if buf[i + 2] == 1:
                pos.append((i, 3))
                i += 3
                continue
            if i + 3 < n and buf[i + 2] == 0 and buf[i + 3] == 1:
                pos.append((i, 4))
                i += 4
                continue
        i += 1
    nals = []
    for k, (a, cl) in enumerate(pos):
        b = pos[k + 1][0] if k + 1 < len(pos) else n
        if a + cl >= n:
            break
        nals.append((a, b, cl, buf[a + cl] & 0x1F))
    return nals


def split_aus(buf, nals):
    """以 AUD(type 9) 为 AU 起点；无 AUD 时回退到 SPS(7) 或「前一 NAL 非 VCL 的 VCL」。

    返回 (aus, used_aud)，aus 元素为 (start, end, nal_types)。
    """
    has_aud = any(t == 9 for _, _, _, t in nals)
    firsts = []
    prev_vcl = False
    for idx, (a, b, cl, t) in enumerate(nals):
        starts_new = False
        if has_aud:
            starts_new = (t == 9)
        else:
            if t in (7, 9):
                starts_new = True
            elif t in (1, 5) and not prev_vcl:
                starts_new = True
        if starts_new:
            firsts.append(idx)
        prev_vcl = t in (1, 5)
    if not firsts:
        die("no access unit boundary found (no AUD/SPS/IDR); re-encode with -x264-params aud=1")
    if firsts[0] != 0:
        die("leading NAL units before first access unit; re-encode with aud=1")
    aus = []
    for k, si in enumerate(firsts):
        ei = firsts[k + 1] if k + 1 < len(firsts) else len(nals)
        s = nals[si][0]
        e = nals[ei][0] if ei < len(nals) else len(buf)
        aus.append((s, e, [nals[j][3] for j in range(si, ei)]))
    return aus, has_aud


def codec_string(nals, buf):
    sps = next((n for n in nals if n[3] == 7), None)
    if not sps:
        die("no SPS (NAL type 7) found; cannot derive codec string")
    a, b, cl, _ = sps
    # NAL header (1 byte, e.g. 0x67) 之后才是 profile_idc / constraint_flags / level_idc
    if b - (a + cl) < 4:
        die("SPS NAL too short to parse profile/level")
    return "avc1.%02X%02X%02X" % (buf[a + cl + 1], buf[a + cl + 2], buf[a + cl + 3])


def main():
    ap = argparse.ArgumentParser(description="Convert a clip into an h264 (H.264 Annex-B) .bgz background pack")
    ap.add_argument("input")
    ap.add_argument("-o", "--output", required=True, help="output .bgz path")
    ap.add_argument("--width", type=int, default=None, help="output width (default: keep aspect from --height, even)")
    ap.add_argument("--height", type=int, default=540, help="output height (default 540)")
    ap.add_argument("--fps", type=float, default=15, help="output frame rate (default 15)")
    ap.add_argument("--crf", type=int, default=23, help="x264 CRF (default 23)")
    ap.add_argument("--gop", type=int, default=15, help="keyframe interval in frames (default 15; ignored with --all-intra)")
    ap.add_argument("--all-intra", action="store_true", help="encode every frame as IDR (-g 1)")
    ap.add_argument("--preset", default="slow", help="x264 preset (default slow)")
    ap.add_argument("--start", type=float, default=0, help="start time in seconds")
    ap.add_argument("--duration", type=float, default=None, help="clip length in seconds (default: rest of file)")
    ap.add_argument("--threads", type=int, default=4, help="x264 threads (default 4; fixed for determinism)")
    ap.add_argument("--poster-quality", type=int, default=72, help="poster WebP quality (default 72)")
    ap.add_argument("--no-poster", action="store_true")
    ap.add_argument("--keep-h264", default=None, help="also keep the raw Annex-B stream at this path")
    a = ap.parse_args()

    for tool in ("ffmpeg", "ffprobe", "cwebp"):
        if not shutil.which(tool):
            die(f"{tool} not found in PATH")

    sw, sh, sfps, sdur = probe(a.input)
    dur = a.duration if a.duration is not None else max(0.0, sdur - a.start)
    if dur <= 0:
        die("empty duration")
    out_w = a.width if a.width else int(round(a.height * sw / sh / 2) * 2)
    out_h = a.height
    if out_w % 2 or out_h % 2:
        die(f"H.264 4:2:0 requires even dimensions, got {out_w}x{out_h}")
    n_expected = max(1, int(round(dur * a.fps)))
    gop_eff = 1 if a.all_intra else max(1, a.gop)

    out_path = os.path.abspath(a.output)
    out_dir = os.path.dirname(out_path)
    os.makedirs(out_dir, exist_ok=True)
    stem = os.path.splitext(os.path.basename(out_path))[0]
    t0 = time.time()
    tmp = tempfile.mkdtemp(prefix="bgz-h264-")
    try:
        h264 = os.path.join(tmp, "out.h264")
        vf = "fps=%g,scale=%d:%d:flags=lanczos" % (a.fps, out_w, out_h)
        cmd = ["ffmpeg", "-v", "error", "-y", "-ss", str(a.start), "-i", a.input,
               "-t", str(dur), "-an", "-frames:v", str(n_expected),
               "-vf", vf, "-c:v", "libx264", "-preset", a.preset,
               "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0",
               "-crf", str(a.crf), "-g", str(gop_eff), "-keyint_min", str(gop_eff),
               "-sc_threshold", "0", "-refs", "1", "-threads", str(a.threads),
               "-fflags", "+bitexact"]
        if a.all_intra:
            cmd += ["-x264-params", "aud=1:keyint=1:min-keyint=1:scenecut=0"]
        else:
            cmd += ["-x264-params", "aud=1:open-gop=0"]
        cmd += ["-f", "h264", h264]
        run(cmd)

        buf = open(h264, "rb").read()
        nals = parse_nals(buf)
        if not nals:
            die("ffmpeg produced no NAL units")
        aus, used_aud = split_aus(buf, nals)
        if not used_aud:
            print("pack_h264.py: warning: no AUD found, used SPS/VCL fallback boundary", file=sys.stderr)
        codec = codec_string(nals, buf)

        n = len(aus)
        if n != n_expected:
            print(f"pack_h264.py: warning: expected {n_expected} frames, got {n}", file=sys.stderr)
        keys = [i for i, (_, _, types) in enumerate(aus) if 5 in types]
        if a.all_intra:
            if len(keys) != n:
                die(f"--all-intra but only {len(keys)}/{n} access units contain an IDR slice")
        else:
            expected = list(range(0, n, gop_eff))
            if keys != expected:
                die(f"keyframe layout mismatch: got {keys[:6]}... ({len(keys)}), expected {expected[:6]}... ({len(expected)})")

        manifest = {
            "v": 1, "w": out_w, "h": out_h, "fps": a.fps, "n": n,
            "codec": codec, "fmt": "annexb", "allIntra": bool(a.all_intra),
            "gop": gop_eff, "loop": True, "dur": round(n / a.fps, 3), "crf": a.crf,
        }
        if not a.all_intra:
            manifest["keyframes"] = keys
        mj = json.dumps(manifest, separators=(",", ":")).encode()

        offs, cur = [], 0
        for s, e, _ in aus:
            offs.append(cur)
            cur += (e - s)
        tmp_out = out_path + ".tmp"
        with open(tmp_out, "wb") as fh:
            fh.write(MAGIC)
            fh.write(struct.pack("<I", len(mj)))
            fh.write(mj)
            fh.write(struct.pack("<%dI" % n, *offs))
            for s, e, _ in aus:
                fh.write(buf[s:e])
        os.replace(tmp_out, out_path)

        poster_bytes = 0
        if not a.no_poster:
            poster = os.path.join(out_dir, stem + ".poster.webp")
            png = os.path.join(tmp, "poster.png")
            run(["ffmpeg", "-v", "error", "-y", "-i", h264, "-frames:v", "1", png])
            run(["cwebp", "-quiet", "-q", str(a.poster_quality), "-m", "4", png, "-o", poster])
            poster_bytes = os.path.getsize(poster)
        if a.keep_h264:
            shutil.copyfile(h264, a.keep_h264)

        total = os.path.getsize(out_path)
        print(json.dumps({
            "output": out_path, "bytes": total, "kb": round(total / 1024),
            "poster_bytes": poster_bytes, "w": out_w, "h": out_h, "fps": a.fps, "frames": n,
            "avg_au_bytes": round(sum(e - s for s, e, _ in aus) / n),
            "codec": codec, "allIntra": bool(a.all_intra), "gop": gop_eff,
            "keyframes": len(keys), "h264_bytes": len(buf), "crf": a.crf,
            "seconds": round(time.time() - t0, 1),
        }, ensure_ascii=False, indent=2))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
