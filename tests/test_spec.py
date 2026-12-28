#!/usr/bin/env python3
"""BGZLoop webp 帧包规范与转换链路单元测试（仅依赖标准库 + ffmpeg/cwebp）。"""
import io, json, os, shutil, struct, subprocess, sys, tempfile, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PY_DIR = os.path.join(ROOT, "tools", "bgzpack", "python")
sys.path.insert(0, PY_DIR)
from unpack import unpack  # noqa: E402

PACK = os.path.join(PY_DIR, "pack.py")
SRC = os.path.join(ROOT, "assets", "src", "demo2.mp4")
ASSET = os.path.join(ROOT, "assets", "webp", "bg.bgz")
DEMO2 = os.path.join(ROOT, "assets", "webp", "demo2.bgz")

passed = 0
failed = 0


def check(name, fn):
    global passed, failed
    try:
        fn()
        print(f"  PASS  {name}")
        passed += 1
    except Exception as e:
        print(f"  FAIL  {name}: {e}")
        failed += 1


def assert_webp(b):
    assert len(b) >= 16, "frame too short"
    assert b[:4] == b"RIFF" and b[8:12] == b"WEBP", "bad WebP magic"
    assert struct.unpack_from("<I", b, 4)[0] + 8 == len(b), "RIFF size mismatch"


def test_parse_assets():
    for path in (ASSET, DEMO2):
        man, frames = unpack(path)
        assert man["v"] == 1 and man["codec"] == "webp" and man["loop"] is True
        assert man["n"] == len(frames) and man["n"] > 0
        assert man["w"] > 0 and man["h"] > 0 and man["fps"] > 0
        assert os.path.getsize(path) == man["_bytes"]
        for b in frames:
            assert_webp(b)
        assert abs(man["dur"] - man["n"] / man["fps"]) < 0.01


def test_offsets_monotonic():
    for path in (ASSET, DEMO2):
        buf = open(path, "rb").read()
        assert buf[:4] == b"webp"
        ml = struct.unpack_from("<I", buf, 4)[0]
        man = json.loads(buf[8:8 + ml])
        n = man["n"]
        base = 8 + ml + 4 * n
        offs = struct.unpack_from(f"<{n}I", buf, 8 + ml)
        assert offs[0] == 0, "first offset must be 0"
        assert all(offs[i] < offs[i + 1] for i in range(n - 1)), "offsets must be strictly increasing"
        assert offs[-1] < len(buf) - base, "last offset out of payload"
        assert base + offs[-1] < len(buf), "payload truncated"


def test_bad_magic_and_truncation():
    tmp = tempfile.mktemp(suffix=".bgz")
    try:
        open(tmp, "wb").write(b"GZIPxxxx")
        try:
            unpack(tmp)
            raise AssertionError("should reject non-webp pack")
        except SystemExit as e:
            assert "不是 webp" in str(e)
        good = open(ASSET, "rb").read()
        open(tmp, "wb").write(good[:100])
        try:
            unpack(tmp)
            raise AssertionError("should reject truncated header/offset table")
        except (struct.error, SystemExit):
            pass
        open(tmp, "wb").write(good[:-1000])  # 头/偏移表完整，仅负载尾部被截断
        man, frames = unpack(tmp)
        assert len(frames) == man["n"]
        assert any(not f.startswith(b"RIFF") or struct.unpack_from("<I", f, 4)[0] + 8 != len(f) for f in frames)
    finally:
        os.remove(tmp)


def test_pack_roundtrip_and_poster():
    tmp = tempfile.mkdtemp(prefix="bgzspec-")
    try:
        out = os.path.join(tmp, "sample.bgz")
        r = subprocess.run([sys.executable, PACK, SRC, "-o", out, "--height", "180", "--fps", "5",
                            "--duration", "2", "--quality", "70"], capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-600:]
        info = json.loads(r.stdout)
        assert info["w"] == 320 and info["h"] == 180 and info["fps"] == 5.0 and info["frames"] == 10
        assert info["bytes"] == os.path.getsize(out)
        poster = os.path.join(tmp, "sample.poster.webp")
        assert os.path.exists(poster) and os.path.getsize(poster) == info["poster_bytes"]
        assert open(out, "rb").read(4) == b"webp", "pack.py must write magic webp"
        man, frames = unpack(out)
        assert_webp(open(poster, "rb").read())
        assert frames[0] == open(poster, "rb").read(), "poster must equal frame 0"
        assert len(frames) == 10
        for b in frames:
            assert_webp(b)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_determinism():
    tmp = tempfile.mkdtemp(prefix="bgzdet-")
    try:
        a, b = os.path.join(tmp, "a.bgz"), os.path.join(tmp, "b.bgz")
        for out in (a, b):
            r = subprocess.run([sys.executable, PACK, SRC, "-o", out, "--height", "180", "--fps", "5",
                                "--duration", "1", "--quality", "70", "--no-poster"], capture_output=True)
            assert r.returncode == 0
        assert open(a, "rb").read() == open(b, "rb").read(), "pack.py must be deterministic"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_zip_compatibility():
    # 自包含：由 tracked 资产现场拼一个 STORE zip（含旧版 frames/width/height 清单字段）
    m, frames = unpack(ASSET)
    tmp = tempfile.mkdtemp(prefix="bgzzip-")
    try:
        zp = os.path.join(tmp, "pack.zip")
        with zipfile.ZipFile(zp, "w", zipfile.ZIP_STORED) as z:
            z.writestr("manifest.json", json.dumps({
                "frames": len(frames), "width": m["w"], "height": m["h"],
                "fps": m["fps"], "q": m.get("q", 70), "loop": True,
            }))
            for i, b in enumerate(frames):
                z.writestr(f"f{i:04d}.webp", b)
        man, zf = unpack(zp)
        assert man["n"] == len(zf) == len(frames)
        assert (man["w"], man["h"]) == (m["w"], m["h"])
        for b in zf:
            assert_webp(b)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_color_matrix_option():
    tmp = tempfile.mkdtemp(prefix="bgzcm-")
    try:
        out = os.path.join(tmp, "cm.bgz")
        r = subprocess.run([sys.executable, PACK, SRC, "-o", out, "--height", "180", "--fps", "5",
                            "--duration", "1", "--quality", "70", "--color-matrix", "bt709", "--no-poster"],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-600:]
        man, frames = unpack(out)
        assert len(frames) == 5
        for b in frames:
            assert_webp(b)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_pack_delta_quant_step():
    from unpack import restore_frames
    tmp = tempfile.mkdtemp(prefix="bgzdelta-")
    try:
        out = os.path.join(tmp, "delta.bgz")
        r = subprocess.run([sys.executable, os.path.join(PY_DIR, "pack_delta.py"),
                            SRC, "-o", out, "--height", "180", "--fps", "5", "--duration", "2",
                            "--quant-step", "3", "--gop", "4", "--no-poster"],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr[-600:]
        info = json.loads(r.stdout)
        assert info["quantStep"] == 3 and info["bytes"] == os.path.getsize(out)
        man, raw = unpack(out)
        assert man["mode"] == "mc_delta" and man["quantStep"] == 3 and man["gop"] == 4
        assert man["motion"]["block"] == 32 and len(man["frameTypes"]) == man["n"] == 10
        assert man["frameTypes"].startswith("KDDD")
        assert raw[1][:4] == b"BGZD"
        frames = restore_frames(man, raw)
        assert len(frames) == 10
        for b in frames:
            assert_webp(b)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_legacy_magic_compat():
    """旧版 magic BGZ1 仍可读（只读兼容），内容与等价的 webp 帧包一致。"""
    tmp = tempfile.mkdtemp(prefix="bgzlegacy-")
    try:
        good = open(ASSET, "rb").read()
        legacy = os.path.join(tmp, "legacy.bgz")
        open(legacy, "wb").write(b"BGZ1" + good[4:])
        man, frames = unpack(legacy)
        man2, frames2 = unpack(ASSET)
        assert man["n"] == man2["n"] and frames[0] == frames2[0]
        # unpack.py 对 h264 帧包的报错要明确
        h264 = os.path.join(ROOT, "assets", "h264", "bg.bgz")
        if os.path.exists(h264):
            try:
                unpack(h264)
                raise AssertionError("unpack.py should reject h264 pack")
            except SystemExit as e:
                assert "h264" in str(e)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    print("BGZLoop webp spec tests")
    for fn in (test_parse_assets, test_offsets_monotonic, test_bad_magic_and_truncation,
               test_pack_roundtrip_and_poster, test_determinism, test_zip_compatibility,
               test_color_matrix_option, test_pack_delta_quant_step, test_legacy_magic_compat):
        check(fn.__name__, fn)
    print(f"result: {passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)
