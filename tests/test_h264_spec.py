#!/usr/bin/env python3
"""h264 帧包（H.264 Annex-B，.bgz，magic "h264"）规范与打包器单元测试（标准库 + ffmpeg/cwebp）。"""
import json, os, re, shutil, struct, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK2 = os.path.join(ROOT, "tools", "bgzpack", "python", "pack_h264.py")
SRC = os.path.join(ROOT, "assets", "src", "demo2.mp4")
ASSETS = [os.path.join(ROOT, "assets", "h264", "bg.bgz"),
          os.path.join(ROOT, "assets", "h264", "demo2.bgz")]
CODEC_RE = re.compile(r"^avc1\.[0-9A-F]{6}$")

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


def parse_h264(path):
    buf = open(path, "rb").read()
    magic = buf[:4]
    assert magic in (b"h264", b"BGZ2"), "bad magic: %r" % magic
    ml = struct.unpack_from("<I", buf, 4)[0]
    man = json.loads(buf[8:8 + ml].decode("utf-8"))
    assert man["v"] == (2 if magic == b"BGZ2" else 1), "version must match magic (h264->1, legacy BGZ2->2)"
    n = man["n"]
    p = 8 + ml
    offs = struct.unpack_from("<%dI" % n, buf, p)
    base = p + 4 * n
    payload_len = len(buf) - base
    assert offs[0] == 0, "offsets[0] must be 0"
    assert all(offs[i] < offs[i + 1] for i in range(n - 1)), "offsets must be strictly increasing"
    assert offs[-1] < payload_len, "last offset out of payload"
    aus = [buf[base + offs[i]: base + (offs[i + 1] if i + 1 < n else payload_len)] for i in range(n)]
    return man, aus, buf


def nal_types(au):
    types = []
    i = 0
    while i + 2 < len(au):
        if au[i] == 0 and au[i + 1] == 0 and au[i + 2] == 1:
            types.append(au[i + 3] & 0x1F)
            i += 3
        else:
            i += 1
    return types


def assert_h264(path):
    man, aus, buf = parse_h264(path)
    assert man["fmt"] == "annexb" and man["loop"] is True
    assert man["w"] > 0 and man["h"] > 0 and man["w"] % 2 == 0 and man["h"] % 2 == 0
    assert CODEC_RE.match(man["codec"]), "bad codec string: " + man["codec"]
    assert abs(man["dur"] - man["n"] / man["fps"]) < 0.01
    types = [nal_types(a) for a in aus]
    for i, t in enumerate(types):
        assert t and t[0] == 9, f"AU {i} must start with AUD (type 9), got {t[:3]}"
    assert 7 in types[0], "first AU must carry SPS (type 7)"
    keys = [i for i, t in enumerate(types) if 5 in t]
    if man["allIntra"]:
        assert len(keys) == man["n"] and "keyframes" not in man
        assert man["gop"] == 1
    else:
        assert man["gop"] >= 1
        assert keys == list(range(0, man["n"], man["gop"])), "key layout must be i % gop == 0"
        assert keys[0] == 0, "frame 0 must be IDR"
        if "keyframes" in man:
            assert man["keyframes"] == keys
    return man, aus


def test_assets_h264():
    for path in ASSETS:
        assert os.path.exists(path), f"missing {path}"
        assert open(path, "rb").read(4) == b"h264"
        man, _ = assert_h264(path)
        assert man["v"] == 1 and man["allIntra"] is False
        if os.path.basename(path) == "bg.bgz":
            assert man["w"] == 960 and man["h"] == 540 and man["fps"] == 15.0 and man["n"] == 194
            assert man["codec"] == "avc1.4D401F"


def run_pack(args, expect_ok=True):
    r = subprocess.run([sys.executable, PACK2] + args, capture_output=True, text=True)
    if expect_ok:
        assert r.returncode == 0, r.stderr[-600:]
        return json.loads(r.stdout)
    assert r.returncode != 0, "expected failure but succeeded"
    return r.stderr


def test_pack_roundtrip_and_poster():
    tmp = tempfile.mkdtemp(prefix="h264spec-")
    try:
        out = os.path.join(tmp, "sample.bgz")
        info = run_pack([SRC, "-o", out, "--height", "180", "--fps", "5", "--duration", "2"])
        assert info["w"] == 320 and info["h"] == 180 and info["fps"] == 5.0 and info["frames"] == 10
        assert info["bytes"] == os.path.getsize(out)
        assert CODEC_RE.match(info["codec"]), "bad codec string: " + info["codec"]
        assert open(out, "rb").read(4) == b"h264", "pack_h264.py must write magic h264"
        poster = os.path.join(tmp, "sample.poster.webp")
        assert os.path.exists(poster) and os.path.getsize(poster) == info["poster_bytes"]
        p = open(poster, "rb").read()
        assert p[:4] == b"RIFF" and p[8:12] == b"WEBP", "poster must be WebP"
        man, aus = assert_h264(out)
        assert man["v"] == 1
        assert len(aus) == 10 and man["n"] == 10
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_determinism():
    tmp = tempfile.mkdtemp(prefix="h264det-")
    try:
        a, b = os.path.join(tmp, "a.bgz"), os.path.join(tmp, "b.bgz")
        for out in (a, b):
            run_pack([SRC, "-o", out, "--height", "180", "--fps", "5", "--duration", "1", "--no-poster"])
        assert open(a, "rb").read() == open(b, "rb").read(), "pack_h264.py must be byte-deterministic"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_all_intra():
    tmp = tempfile.mkdtemp(prefix="h264ai-")
    try:
        out = os.path.join(tmp, "ai.bgz")
        info = run_pack([SRC, "-o", out, "--height", "180", "--fps", "5", "--duration", "2",
                         "--all-intra", "--crf", "28", "--no-poster"])
        assert info["allIntra"] is True and info["gop"] == 1 and info["keyframes"] == info["frames"]
        man, aus = assert_h264(out)
        assert man["allIntra"] is True and man["crf"] == 28
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_partial_gop_tail():
    tmp = tempfile.mkdtemp(prefix="h264tail-")
    try:
        out = os.path.join(tmp, "tail.bgz")
        # 10 frames with gop=4 -> keys 0,4,8; last GOP is partial and must be accepted
        info = run_pack([SRC, "-o", out, "--height", "180", "--fps", "5", "--duration", "2",
                         "--gop", "4", "--no-poster"])
        assert info["frames"] == 10 and info["keyframes"] == 3
        man, _ = assert_h264(out)
        assert man["keyframes"] == [0, 4, 8]
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_reject_odd_dimensions():
    tmp = tempfile.mkdtemp(prefix="h264odd-")
    try:
        out = os.path.join(tmp, "odd.bgz")
        err = run_pack([SRC, "-o", out, "--width", "321", "--height", "181", "--no-poster"], expect_ok=False)
        assert "even" in err.lower()
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_legacy_bgz2_magic_compat():
    """旧版 magic BGZ2 + manifest.v=2 仍可读（只读兼容）：头部原位改写后结构校验全部通过。"""
    tmp = tempfile.mkdtemp(prefix="bgz2legacy-")
    try:
        good = open(ASSETS[0], "rb").read()
        ml = struct.unpack_from("<I", good, 4)[0]
        man = good[8:8 + ml]
        assert b'"v":1' in man
        man2 = man.replace(b'"v":1', b'"v":2', 1)
        assert len(man2) == ml
        legacy = os.path.join(tmp, "legacy.bgz")
        open(legacy, "wb").write(b"BGZ2" + good[4:8] + man2 + good[8 + ml:])
        man_l, aus_l, _ = parse_h264(legacy)
        man_n, aus_n, _ = parse_h264(ASSETS[0])
        assert man_l["v"] == 2 and man_l["n"] == man_n["n"] and aus_l[0] == aus_n[0]
        assert_h264(legacy)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    print("h264 pack spec tests")
    for fn in (test_assets_h264, test_pack_roundtrip_and_poster, test_determinism,
               test_all_intra, test_partial_gop_tail, test_reject_odd_dimensions,
               test_legacy_bgz2_magic_compat):
        check(fn.__name__, fn)
    print(f"result: {passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)
