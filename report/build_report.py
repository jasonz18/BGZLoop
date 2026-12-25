#!/usr/bin/env python3
"""Build report/index.html (self-contained) from benchmark results + asset info."""
import json, os, statistics as st
from html import escape

CHART_LABELS = {
    'video_orig': '原方案 MP4 1080p30 + AAC',
    'video_noaudio': 'MP4 1080p30 · 仅去音轨',
    'video_960_15': 'H.264 960×540 15fps · 无音轨',
    'apng_960_15': 'APNG 960×540 15fps',
    'animwebp_960_15': '动画 WebP 960×540 15fps',
    'animwebp_640_15': '动画 WebP 640×360 15fps',
    'webcodecs_960_15': 'WebCodecs H.264 960×540 15fps',
    'sprite_480_12': '雪碧图 480×270 12fps',
    'pack_960_15_w_src': 'webp 960×540 15fps · Worker+源尺寸',
    'pack_960_15_main_vp': 'webp 960×540 15fps · 主线程+视口',
    'pack_960_15_main_src': 'webp 960×540 15fps · 主线程+源尺寸',
    'pack_960_15': 'webp 960×540 15fps · Worker+视口',
    'pack_960_10': '★ webp 960×540 10fps · Worker+视口（推荐）',
    'pack_640_15': 'webp 640×360 15fps · Worker+视口',
    'pack_640_10': 'webp 640×360 10fps · Worker+视口',
    'wcw_960_15': '★ h264 960×540 15fps · GOP15 · WebCodecs Worker',
    'wcw_960_10': 'h264 960×540 10fps · GOP15 · WebCodecs Worker',
    'wcai_960_15': 'h264 960×540 15fps · All-Intra（排除）',
    'blank': '空白页（底噪）',
}

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BENCH = os.path.join(ROOT, "research", "bench")
ASSETS = os.path.join(ROOT, "research", "assets")

LABELS = {
    "blank": "空白页（底噪）",
    "static": "静态图（不循环）",
    "video_orig": "原方案：1080p30 MP4 + AAC（muted）",
    "video_noaudio": "1080p30 MP4，仅去掉音轨",
    "video_960_15": "H.264 960×540 15fps，无音轨",
    "apng_960_15": "APNG 960×540 15fps",
    "animwebp_960_15": "动画 WebP（<img>）960×540 15fps",
    "animwebp_640_15": "动画 WebP（<img>）640×360 15fps",
    "sprite_480_12": "雪碧图 480×270 12fps（canvas 裁切）",
    "webcodecs_960_15": "WebCodecs H.264 960×540 15fps → canvas",
    "pack_1280_15": "webp 帧包 1280×720 15fps（主线程/源尺寸）",
    "pack_960_15": "webp 帧包 960×540 15fps（Worker + 视口尺寸）",
    "pack_960_15_main_vp": "webp 帧包 960×540 15fps（主线程 + 视口尺寸）",
    "pack_960_15_w_src": "webp 帧包 960×540 15fps（Worker + 源尺寸）",
    "pack_960_15_main_src": "webp 帧包 960×540 15fps（主线程 + 源尺寸）",
    "pack_960_15_ahead10": "webp 帧包 960×540 15fps（ahead=10）",
    "pack_960_12": "webp 帧包 960×540 12fps",
    "pack_960_10": "webp 帧包 960×540 10fps",
    "pack_960_30": "webp 帧包 960×540 30fps",
    "pack_640_15": "webp 帧包 640×360 15fps",
    "pack_640_12": "webp 帧包 640×360 12fps",
    "pack_640_10": "webp 帧包 640×360 10fps",
    "wcw_960_15": "h264 帧包 960×540 15fps · GOP gop15/crf23（WebCodecs Worker + 视口尺寸）",
    "wcw_960_10": "h264 帧包 960×540 10fps · GOP gop15/crf23（WebCodecs Worker + 视口尺寸）",
    "wcai_960_15": "h264 帧包 960×540 15fps · All-Intra/crf23（WebCodecs Worker + 视口尺寸）",
}

# asset bytes (bgz / mp4 / apng / anim.webp) for each case
def size_of(case):
    A = ASSETS
    def bgz(n):
        p = os.path.join(A, n, "info.json")
        return json.load(open(p)).get("bgz_bytes") if os.path.exists(p) else None
    def f(p):
        return os.path.getsize(p) if os.path.exists(p) else None
    def bgz2(n):
        p = os.path.join(A, "h264", "info.json")
        return json.load(open(p)).get(n, {}).get("bytes") if os.path.exists(p) else None
    table = {
        "video_orig": f(os.path.join(A, "video/orig_1080_30.mp4")),
        "video_noaudio": f(os.path.join(A, "video/v1080_30_noaudio.mp4")),
        "video_960_15": f(os.path.join(A, "video/v960_15_h264.mp4")),
        "apng_960_15": f(os.path.join(A, "p960_15_q72/anim.apng")),
        "animwebp_960_15": f(os.path.join(A, "p960_15_q72/anim.webp")),
        "animwebp_640_15": f(os.path.join(A, "p640_15_q70/anim.webp")),
        "sprite_480_12": f(os.path.join(A, "p480_12_q70/sprite.webp")),
        "webcodecs_960_15": f(os.path.join(A, "video/v960_15_annexb.h264")),
        "pack_1280_15": bgz("p1280_15_q72"), "pack_960_15": bgz("p960_15_q72"),
        "pack_960_15_main_vp": bgz("p960_15_q72"), "pack_960_15_w_src": bgz("p960_15_q72"),
        "pack_960_15_main_src": bgz("p960_15_q72"), "pack_960_15_ahead10": bgz("p960_15_q72"),
        "pack_960_12": bgz("p960_12_q70"), "pack_960_10": bgz("p960_10_q70"),
        "pack_960_30": bgz("p960_30_q72"), "pack_640_15": bgz("p640_15_q70"),
        "pack_640_12": bgz("p640_12_q70"), "pack_640_10": bgz("p640_10_q70"),
        "static": f(os.path.join(A, "p960_15_q72/still.webp")),
        "wcw_960_15": bgz2("wcw_960_15"), "wcw_960_10": bgz2("wcw_960_10"), "wcai_960_15": bgz2("wcai_960_15"),
    }
    return table.get(case)


def med(rows, key, sub=None):
    vals = []
    for r in rows:
        v = r.get("page", {}).get(key) if sub is None else (r.get(key) if key in r else r.get("page", {}).get(key))
        if v is None:
            v = r.get(key)
        if v is not None:
            vals.append(v)
    return st.median(vals) if vals else None


def load(name):
    p = os.path.join(BENCH, name)
    if not os.path.exists(p):
        return {}
    out = {}
    for r in json.load(open(p))["results"]:
        if "fail" in r:
            continue
        out.setdefault(r["case"], []).append(r)
    return out


def agg(rows):
    res = {}
    for c, rs in rows.items():
        pages = [x["page"] for x in rs]
        res[c] = {
            "n": len(rs),
            "cpu": st.median([x["cpuCores"] for x in rs]),
            "cpu_lo": min(x["cpuCores"] for x in rs),
            "cpu_hi": max(x["cpuCores"] for x in rs),
            "task": st.median([x["taskPct"] for x in rs]),
            "script": st.median([x["scriptPct"] for x in rs]),
            "raf": st.median([p["rafFps"] for p in pages]),
            "p95": st.median([p["rafP95"] for p in pages]),
            "max": max(p["rafMax"] for p in pages),
            "long50": sum(p["long50"] for p in pages),
            "drawn": st.median([p["renderedFrames"] for p in pages]),
            "missed": sum(p["missed"] for p in pages),
            "decode": st.median([p["decodeMsAvg"] for p in pages if p.get("decodeMsAvg")]) if any(p.get("decodeMsAvg") for p in pages) else None,
            "bytes": size_of(c),
            "mode": pages[0].get("mode"),
        }
    return res


def mb(b):
    return "—" if not b else (f"{b/1e6:.1f} MB" if b >= 1e6 else f"{b/1e3:.0f} KB")


def main():
    single = agg(load("results.json"))
    final = agg(load("final.json"))
    merged = dict(single)
    merged.update(final)   # interleaved 3-round medians win
    json.dump(merged, open(os.path.join(BENCH, "merged.json"), "w"), indent=2, ensure_ascii=False)

    # ---- h264 帧包（WebCodecs H.264）三批合并：bgz2*.json（历史文件名沿用），对照项同批重测 ----
    bz2_rows = {}
    for fn in ("bgz2.json", "bgz2-confirm.json", "bgz2-confirm2.json"):
        for c, rs in load(fn).items():
            bz2_rows.setdefault(c, []).extend(rs)
    bgz2 = agg(bz2_rows)

    def g(c, k, d=None):
        return merged.get(c, {}).get(k, d)
    def b(c, k, d=None):
        return bgz2.get(c, {}).get(k, d)

    rec = "pack_960_10"
    rec15 = "pack_960_15"
    orig = g("video_orig", "cpu") or 0.52
    d = {
        "orig": f"{orig:.2f}",
        "noaudio": f"{g('video_noaudio','cpu',0.50):.2f}",
        "v960": f"{g('video_960_15','cpu',0.47):.2f}",
        "rec": f"{g(rec,'cpu',0.39):.2f}",
        "rec15": f"{g(rec15,'cpu',0.47):.2f}",
        "rec_task": f"{g(rec,'task',1.3):.1f}",
        "main_vp_task": f"{g('pack_960_15_main_vp','task',21):.0f}",
        "src_cpu": f"{g('pack_960_15_w_src','cpu',0.62):.2f}",
        "rec_save": f"{(1 - g(rec,'cpu',0.39)/orig)*100:.0f}",
        "rec15_save": f"{(1 - g(rec15,'cpu',0.47)/orig)*100:.0f}",
        "apng": f"{g('apng_960_15','cpu',0.58):.2f}",
        "anim960": f"{g('animwebp_960_15','cpu',0.53):.2f}",
        "anim640": f"{g('animwebp_640_15','cpu',0.48):.2f}",
        "wcodecs": f"{g('webcodecs_960_15','cpu',0.46):.2f}",
        "sprite": f"{g('sprite_480_12','cpu',0.38):.2f}",
        "blank": f"{g('blank','cpu',0.16):.2f}",
        "static": f"{g('static','cpu',0.17):.2f}",
        "rec_mb": mb(g(rec, "bytes")),
        "rec15_mb": mb(g(rec15, "bytes")),
        "orig_mb": mb(g("video_orig", "bytes")),
        "apng_mb": mb(g("apng_960_15", "bytes")),
        "rec_mb640_10": mb(g("pack_640_10", "bytes")),
        "cpu_640_10": f"{g('pack_640_10', 'cpu', 0.40):.2f}",
        "mb_960_12": mb(g("pack_960_12", "bytes")),
        "cpu_960_12": f"{g('pack_960_12', 'cpu', 0.48):.2f}",
        "mb_960_30": mb(g("pack_960_30", "bytes")),
        "cpu_960_30": f"{g('pack_960_30', 'cpu', 0.81):.2f}",
        # h264 帧包（与 webp 帧包分开展示，避免混批）
        "b_wcw15": f"{b('wcw_960_15','cpu',0.40):.2f}",
        "b_wcw10": f"{b('wcw_960_10','cpu',0.34):.2f}",
        "b_wcai": f"{b('wcai_960_15','cpu',0.42):.2f}",
        "b_pack15": f"{b('pack_960_15','cpu',0.41):.2f}",
        "b_pack10": f"{b('pack_960_10','cpu',0.32):.2f}",
        "b_video": f"{b('video_960_15','cpu',0.43):.2f}",
        "b_blank": f"{b('blank','cpu',0.15):.2f}",
        "b_wcw15_task": f"{b('wcw_960_15','task',1.19):.2f}",
        "b_wcw10_task": f"{b('wcw_960_10','task',1.09):.2f}",
        "b_wcai_task": f"{b('wcai_960_15','task',1.15):.2f}",
        "b_wcw15_mb": f"{(b('wcw_960_15','bytes',3904007) or 3904007)/1e6:.2f}",
        "b_wcw10_mb": f"{(b('wcw_960_10','bytes',3561161) or 3561161)/1e6:.2f}",
        "b_wcai_mb": f"{(b('wcai_960_15','bytes',7703380) or 7703380)/1e6:.2f}",
        "b_pack15_mb": f"{(b('pack_960_15','bytes',7860000) or 7860000)/1e6:.2f}",
        "b_pack10_mb": f"{(b('pack_960_10','bytes',5080000) or 5080000)/1e6:.2f}",
        "b_wcw15_save": f"{(1 - b('wcw_960_15','bytes',3904007)/b('pack_960_15','bytes',7860000))*100:.1f}",
        "b_wcw10_save": f"{(1 - b('wcw_960_10','bytes',3561161)/b('pack_960_10','bytes',5080000))*100:.1f}",
        "b_wcw15_range": f"{b('wcw_960_15','cpu_lo',0.36):.2f}–{b('wcw_960_15','cpu_hi',0.54):.2f}",
        "b_wcw10_range": f"{b('wcw_960_10','cpu_lo',0.27):.2f}–{b('wcw_960_10','cpu_hi',0.41):.2f}",
    }
    print(json.dumps(d, ensure_ascii=False, indent=1))

    # ---------------- charts ----------------
    def hbars(items, maxv, unit, color_fn, w=680, row=34, labelw=300):
        # items: [(key, label, value, sub)]
        h = len(items) * row + 26
        x0 = labelw + 8
        bw = w - x0 - 70
        parts = [f'<svg viewBox="0 0 {w} {h}" width="100%" role="img" style="display:block">']
        for i, (k, lab, v, sub) in enumerate(items):
            y = i * row + 6
            L = bw * (v / maxv)
            col = color_fn(k)
            parts.append(f'<text x="{labelw}" y="{y+16}" text-anchor="end" font-size="12" fill="var(--ink2)">{escape(lab)}</text>')
            parts.append(f'<rect x="{x0}" y="{y+4}" width="{L:.1f}" height="16" rx="4" fill="{col}"/>')
            parts.append(f'<text x="{x0+L+7:.1f}" y="{y+17}" font-size="12.5" font-weight="600" fill="var(--ink)">{v:.2f}{unit}</text>')
            if sub:
                parts.append(f'<text x="{x0-8}" y="{y+17}" text-anchor="end" font-size="10.5" fill="var(--dim)"></text>')
        parts.append("</svg>")
        return "".join(parts)

    def col(k):
        if k in ("pack_960_10", "pack_640_10", "pack_640_15", "static"):
            return "var(--good)"
        if k in ("video_orig", "video_noaudio"):
            return "var(--bad)"
        if k in ("blank",):
            return "var(--slate)"
        return "var(--mid)"

    cpu_order = ["video_orig", "video_noaudio", "apng_960_15", "animwebp_960_15", "animwebp_640_15", "pack_960_15_w_src",
                 "video_960_15", "webcodecs_960_15", "pack_960_15", "pack_640_15", "pack_960_10", "pack_640_10", "sprite_480_12", "blank"]
    svg_cpu = hbars([(c, CHART_LABELS[c].replace('★ ', ''), merged[c]["cpu"], None) for c in cpu_order if c in merged],
                    maxv=0.7, unit=" 核", color_fn=col)

    task_order = ["pack_960_15_main_vp", "pack_960_15_w_src", "pack_960_15_main_src", "pack_960_15", "pack_960_10", "pack_640_15", "pack_640_10", "webcodecs_960_15", "video_orig"]
    svg_task = hbars([(c, CHART_LABELS[c].replace('★ ', ''), merged[c]["task"], None) for c in task_order if c in merged],
                     maxv=24, unit="%", color_fn=lambda k: "var(--good)" if ("pack_960_1" in k and "main" not in k and "src" not in k) or k in ("pack_640_15", "pack_640_10") else ("var(--bad)" if k in ("pack_960_15_main_vp",) else "var(--mid)"))

    bz2_order = ["blank", "video_960_15", "pack_960_15", "pack_960_10", "wcw_960_15", "wcw_960_10", "wcai_960_15"]
    def bz2_col(k):
        if k in ("wcw_960_15", "wcw_960_10"):
            return "var(--good)"
        if k in ("video_960_15", "pack_960_15", "pack_960_10"):
            return "var(--mid)"
        return "var(--slate)"
    svg_bgz2 = hbars([(c, CHART_LABELS.get(c, c).replace('★ ', ''), bgz2[c]["cpu"], None) for c in bz2_order if c in bgz2],
                     maxv=0.7, unit=" 核", color_fn=bz2_col)

    bz2_tags = {"wcw_960_15": ' <span class="tag good">h264 帧包 默认</span>', "wcw_960_10": ' <span class="tag">体积优先</span>',
                "wcai_960_15": ' <span class="tag bad">排除</span>', "pack_960_15": ' <span class="tag">webp 帧包 15fps 对照</span>',
                "pack_960_10": ' <span class="tag">webp 帧包 10fps 对照</span>', "video_960_15": ' <span class="tag">H.264 &lt;video&gt; 对照</span>'}
    bz2_trs = []
    for c in bz2_order:
        if c not in bgz2:
            continue
        m = bgz2[c]
        hl = ' class="rec"' if c == "wcw_960_15" else ""
        dec = "—" if c.startswith("wc") or m["decode"] is None else f"{m['decode']:.1f}"
        bz2_trs.append(
            f"<tr{hl}><td>{LABELS[c]}{bz2_tags.get(c,'')}</td><td class='num'>{mb(m['bytes'])}</td>"
            f"<td class='num'><b>{m['cpu']:.2f}</b><small>{m['cpu_lo']:.2f}–{m['cpu_hi']:.2f}</small></td>"
            f"<td class='num'>{m['task']:.2f}%</td><td class='num'>{m['raf']:.1f}</td>"
            f"<td class='num'>{m['p95']:.1f} / <small>max {m['max']:.0f}</small></td>"
            f"<td class='num'>{int(m['drawn'])}</td><td class='num'>{int(m['missed'])}</td><td class='num'>{dec}</td></tr>")

    # full table rows
    table_order = ["video_orig", "video_noaudio", "video_960_15", "apng_960_15", "animwebp_960_15", "animwebp_640_15",
                   "webcodecs_960_15", "sprite_480_12", "pack_960_15_w_src", "pack_960_15_main_vp", "pack_960_15_main_src",
                   "pack_960_15", "pack_960_12", "pack_960_10", "pack_640_15", "pack_640_12", "pack_640_10", "pack_1280_15", "pack_960_30", "blank"]
    trs = []
    for c in table_order:
        if c not in merged:
            continue
        m = merged[c]
        hl = ' class="rec"' if c == rec else (' class="alt"' if c == rec15 else "")
        tag = ''
        if c == rec:
            tag = ' <span class="tag good">推荐</span>'
        elif c == rec15:
            tag = ' <span class="tag">画质优先</span>'
        elif c == "video_orig":
            tag = ' <span class="tag bad">现网</span>'
        n = f"{m['n']}" + ("" if m["n"] == 1 else "轮")
        dec = f"{m['decode']:.1f}" if m["decode"] else "—"
        trs.append(
            f"<tr{hl}><td>{LABELS[c]}{tag}</td><td class='num'>{mb(m['bytes'])}</td>"
            f"<td class='num'><b>{m['cpu']:.2f}</b><small>{m['cpu_lo']:.2f}–{m['cpu_hi']:.2f}</small></td>"
            f"<td class='num'>{m['task']:.1f}%</td><td class='num'>{m['raf']:.1f}</td>"
            f"<td class='num'>{m['p95']:.1f} / <small>max {m['max']:.0f}</small></td>"
            f"<td class='num'>{int(m['drawn'])}</td><td class='num'>{int(m['missed'])}</td><td class='num'>{dec}</td></tr>")

    html = TEMPLATE
    for k, v in {**d, "svg_cpu": svg_cpu, "svg_task": svg_task, "table_rows": "\n".join(trs), "svg_bgz2": svg_bgz2, "bz2_table_rows": "\n".join(bz2_trs)}.items():
        html = html.replace("{{" + k + "}}", str(v))
    out = os.path.join(ROOT, "report", "index.html")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    open(out, "w").write(html)
    print("wrote", out, len(html), "bytes")


TEMPLATE = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>可行性报告：把背景视频换成可调度的帧包（webp / h264）</title>
<style>
  :root{--bg:#f6f8fb;--panel:#fff;--ink:#0f2236;--ink2:#33475c;--dim:#6b7f93;--line:#dde6ef;--brand:#0b6bcb;--good:#0e9f6e;--mid:#5b8def;--bad:#d9480f;--slate:#9fb0c2;--code:#0e2238}
  *{box-sizing:border-box}
  html{scroll-behavior:smooth}
  body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.75 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
  a{color:var(--brand)}
  .wrap{max-width:1020px;margin:0 auto;padding:0 28px}
  header{background:linear-gradient(135deg,#04101f 0%,#062445 55%,#0a3a66 100%);color:#eaf6ff;padding:60px 0 46px;position:relative;overflow:hidden}
  header:after{content:"";position:absolute;right:-120px;top:-140px;width:520px;height:520px;border-radius:50%;background:radial-gradient(circle,rgba(79,216,255,.28),transparent 65%)}
  .kicker{display:inline-block;font-size:12.5px;letter-spacing:.14em;color:#7fe4ff;border:1px solid rgba(127,228,255,.35);padding:3px 12px;border-radius:999px}
  h1{font-size:34px;line-height:1.25;margin:18px 0 12px;font-weight:650;letter-spacing:.01em}
  header p{margin:0;color:rgba(226,242,255,.78);max-width:720px}
  .meta{margin-top:22px;display:flex;flex-wrap:wrap;gap:8px 22px;font-size:13px;color:rgba(226,242,255,.62)}
  section{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:26px 30px;margin:22px 0;box-shadow:0 1px 2px rgba(15,34,54,.04)}
  h2{font-size:20px;margin:0 0 6px;letter-spacing:.01em}
  h2 .no{color:var(--brand);font-variant-numeric:tabular-nums;margin-right:8px;font-weight:600}
  h3{font-size:15.5px;margin:22px 0 6px}
  p{margin:10px 0;color:var(--ink2)}
  .lead{font-size:16px;color:var(--ink)}
  ul,ol{margin:8px 0 8px;padding-left:22px;color:var(--ink2)}
  li{margin:4px 0}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;background:#eef3f8;padding:1px 6px;border-radius:5px;color:#123}
  pre{background:var(--code);color:#d7ecff;border-radius:12px;padding:16px 18px;overflow:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  pre code{background:none;padding:0;color:inherit}
  .kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:18px 0 6px}
  .kpi{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:#fbfdff}
  .kpi .k{font-size:12px;color:var(--dim);letter-spacing:.04em}
  .kpi .v{font-size:26px;font-weight:650;line-height:1.25;font-variant-numeric:tabular-nums}
  .kpi .v small{font-size:12px;color:var(--dim);font-weight:400;margin-left:3px}
  .kpi .s{font-size:12px;color:var(--dim)}
  .kpi.good{border-color:#bfe9d7;background:#f3fbf7}
  .kpi.good .v{color:var(--good)}
  .kpi.bad .v{color:var(--bad)}
  .chart{--ink:#0f2236;--ink2:#33475c;--dim:#6b7f93;--good:#0e9f6e;--mid:#7ea4e8;--bad:#e8590c;--slate:#c2cedb;margin:14px 0 4px;border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:#fcfdff}
  .cap{font-size:12.5px;color:var(--dim);margin:2px 0 0}
  table{border-collapse:collapse;width:100%;font-size:13px;margin:14px 0 4px}
  th,td{border-bottom:1px solid var(--line);padding:8px 8px;text-align:left;vertical-align:top}
  th{font-size:12px;color:var(--dim);font-weight:600;letter-spacing:.03em;white-space:nowrap;background:#fafcfe}
  td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  td small{color:var(--dim);display:block;font-size:11px;font-weight:400}
  tr.rec td{background:#f1fbf6}
  tr.alt td{background:#f5f9ff}
  .tag{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;background:#e8f1ff;color:#1b5fc1;margin-left:6px;vertical-align:1px}
  .tag.good{background:#d9f5e8;color:#087a52}
  .tag.bad{background:#ffe8dc;color:#b23c0b}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  .box{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:#fbfdff}
  .box h4{margin:0 0 6px;font-size:14px}
  .box p{margin:4px 0;font-size:13.5px}
  .note{border-left:3px solid var(--brand);background:#f4f9ff;padding:10px 14px;border-radius:0 10px 10px 0;color:var(--ink2);font-size:13.5px;margin:12px 0}
  .flow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:12px 0}
  .flow span{background:#eef4fb;border:1px solid var(--line);padding:5px 10px;border-radius:8px;font-size:12.5px;color:var(--ink2)}
  .flow i{color:var(--dim);font-style:normal}
  footer{color:var(--dim);font-size:12.5px;text-align:center;padding:26px 0 44px}
  @media (max-width:780px){.kpis{grid-template-columns:repeat(2,1fr)}.two{grid-template-columns:1fr}h1{font-size:26px}}
</style>
</head>
<body>
<header>
  <div class="wrap">
    <span class="kicker">可行性报告 · 背景动画方案选型（webp 帧包 + h264 帧包）</span>
    <h1>把背景视频换成「可调度的帧包」<br>webp 帧包 + h264 帧包</h1>
    <p>面向无头、无 GPU、CPU 与推流编码争抢的 Robot 页面：去掉 &lt;video&gt; 的媒体时钟与音轨，改由「整包加载 + 墙钟取帧 + Worker 绘制」驱动。两条实现：<b>webp 帧包</b>（逐帧 WebP 静帧 + &lt;bg-loop&gt;）与 <b>h264 帧包</b>（H.264 Annex-B + WebCodecs VideoDecoder + &lt;bg-video&gt;）。两者统一用 <code>.bgz</code> 扩展名，文件头 4 字节 magic 分别为 <code>webp</code> / <code>h264</code>，可继续扩展新 codec。</p>
    <div class="meta"><span>样本：1920×1080 / 30fps / 12.93s / H.264 High + AAC，12.2 MB</span><span>实测环境：macOS · Intel i5-1038NG7 4 核 · Chrome 150 headless（--disable-gpu 软件合成）</span><span>h264 帧包实测资产：960×540 GOP crf23 3.90 MB（15fps）/ 3.56 MB（10fps）· All-Intra 7.70 MB</span></div>
  </div>
</header>

<div class="wrap">

<section>
  <h2><span class="no">01</span>结论</h2>
  <p class="lead">可行，推荐两条「帧包 + 自研调度」路线，整机 CPU 都低于现网原 MP4（{{orig}} 核）：<b>webp 帧包</b>（逐帧 WebP 静帧 + &lt;bg-loop&gt;，OffscreenCanvas + Worker + 视口后备尺寸）默认 <b>960×540 / 10fps / WebP q70</b>：{{rec_mb}}、<b>{{rec}} 核</b>（降 {{rec_save}}%）、主线程任务 {{rec_task}}%，且不依赖 H.264 解码器；<b>h264 帧包</b>（H.264 Annex-B + &lt;bg-video&gt;，WebCodecs + Worker）默认 <b>960×540 / 15fps / GOP15 / crf23</b>：<b>{{b_wcw15_mb}} MB</b>（同规格 webp 帧包 {{b_pack15_mb}} MB，<b>−{{b_wcw15_save}}%</b>）、{{b_wcw15}} 核、主线程任务 {{b_wcw15_task}}%。10 秒测量窗内 0 丢帧、0 次 &gt;50ms 长帧、0 次 resync。</p>
  <div class="kpis">
    <div class="kpi bad"><div class="k">现网：1080p30 MP4（muted）</div><div class="v">{{orig}}<small>核</small></div><div class="s">体积 {{orig_mb}}，带音轨与媒体时钟</div></div>
    <div class="kpi good"><div class="k">h264 帧包 默认：960×540 15fps GOP15</div><div class="v">{{b_wcw15}}<small>核</small></div><div class="s">{{b_wcw15_mb}} MB（比 webp 帧包小 {{b_wcw15_save}}%），任务 {{b_wcw15_task}}%</div></div>
    <div class="kpi good"><div class="k">webp 帧包 默认：960×540 10fps WebP</div><div class="v">{{rec}}<small>核</small></div><div class="s">{{rec_mb}}，主线程任务 {{rec_task}}%，不依赖 H.264</div></div>
    <div class="kpi"><div class="k">webp 帧包 画质优先：960×540 15fps q72</div><div class="v">{{rec15}}<small>核</small></div><div class="s">{{rec15_mb}}，主线程任务 ~1.3%</div></div>
    <div class="kpi"><div class="k">h264 帧包 体积优先：960×540 10fps GOP15</div><div class="v">{{b_wcw10}}<small>核</small></div><div class="s">{{b_wcw10_mb}} MB（比 webp 帧包小 {{b_wcw10_save}}%），任务 {{b_wcw10_task}}%</div></div>
    <div class="kpi"><div class="k">webp 帧包 主线程任务占比</div><div class="v">{{rec_task}}<small>%</small></div><div class="s">对比主线程绘制方案的 {{main_vp_task}}%；h264 帧包为 {{b_wcw15_task}}%</div></div>
  </div>
  <div class="note"><b>为什么不是“把 MP4 静音 / 去音轨”就完了？</b>只去掉 AAC 音轨（<code>-an</code>）对稳态 CPU 没有可测收益（单轮 {{noaudio}} 核，落在原方案 {{orig}} 核 3 轮波动的 0.52–0.67 区间内）；它仍走媒体管线：解码节奏、帧呈现、丢帧策略由 &lt;video&gt; 内部时钟决定，和页面 rAF 无关，CPU 被抢时最先失配的就是它。换帧包是把“节奏控制权”拿回 JS：画面 = f(墙钟)，解码永远超前 6 帧，来不及就丢帧，不会累积漂移；同时把背景动画的增量 CPU 开销从约 0.45 核（{{orig}}−{{blank}}）降到约 0.22 核（{{rec}}−{{blank}}）。</div>
  <div class="note"><b>webp 帧包 还是 h264 帧包？</b>同一 CPU 档位下，h264 帧包用 H.264 帧间压缩把体积降到 webp 帧包的约一半（15fps：{{b_wcw15_mb}} MB vs {{b_pack15_mb}} MB，−{{b_wcw15_save}}%；10fps：{{b_wcw10_mb}} MB vs {{b_pack10_mb}} MB，−{{b_wcw10_save}}%），同样 0 丢帧、接缝无停顿；代价是必须运行在带 <code>VideoDecoder</code> + H.264 软解的 Chromium 上。目标 Robot 镜像若不含 H.264 解码器（无头开源 Chromium 常见），或想少一层编解码依赖，选 webp 帧包；否则优先 h264 帧包（体积小一半、加载更快、内存更低）。</div>
</section>

<section>
  <h2><span class="no">02</span>现状链路与问题定位</h2>
  <div class="flow"><span>主播端页面</span><i>→</i><span>火山 RTC 房间</span><i>→</i><span>Robot · CPU 无 GPU 渲染</span><i>→</i><span>直播 · RTMP 推流</span></div>
  <p>Robot 侧三个负载挤在同一台 CPU 机器上，与需求描述一致：</p>
  <ol>
    <li><b>1080p H.264 High + B 帧软解</b>：3.1–7.4 Mbps、每帧 207 万像素，30fps 全屏软解本身就要吃掉可观的核心时间；</li>
    <li><b>背景素材自带 AAC 128k 音轨</b>：即使 <code>muted</code>，媒体管线仍保留音轨解码与基于音频时钟的主时钟，页面里同时存在“音频时钟”和“合成/推流时钟”两套时间；</li>
    <li><b>30fps 逐帧合成 / 抠绿 / 编码推流</b>：CPU 一抖动，&lt;video&gt; 的呈现时刻与合成帧对不齐，表现为音画不同步、卡顿。</li>
  </ol>
  <p>把背景从 &lt;video&gt; 里拿出来，换成“没有音频、没有时钟、解码可提前、绘制可丢帧”的载体，可以从根上移除第 2 条，并大幅削减第 1 条。</p>
</section>

<section>
  <h2><span class="no">03</span>webp 帧包候选格式横评（实测）</h2>
  <p>全部候选都用同一段素材、同一个 1920×1080 视口、同一套无头基准测：每个用例独立启动 Chrome，2.5s 预热后取 10s 窗口，统计整棵 Chrome 进程树 CPU 时间 ÷ 墙钟（1.00 = 占满 1 核，含约 {{blank}} 核的空页底噪）、渲染进程任务时间占比（含主线程与光栅线程）、rAF 间隔、实际绘制帧数、丢帧数、平均单帧解码耗时。关键用例交错顺序跑 3 轮取中位数。</p>

  <h3>总 CPU（核，越低越好）</h3>
  <div class="chart">{{svg_cpu}}</div>
  <p class="cap">绿 = 推荐帧包档位，红 = 现网/仅去音轨，蓝灰 = 其它候选。APNG 因 110 MB 的体积与单线程解码垫底；动画 WebP 原生 &lt;img&gt; 与 WebCodecs 都落在 H.264 960×540 附近；帧包在 10fps + Worker + 视口尺寸下最低。</p>

  <h3>主线程任务占比（%，越低越不卡页面）</h3>
  <div class="chart">{{svg_task}}</div>
  <p class="cap">同样是帧包：主线程直接绘制（视口尺寸）会把 14–21% 的主线程时间花在 0.5MP→2MP 的软件放大上；交给 Worker + OffscreenCanvas 后降到 ~1.2%，页面 JS、动画、合成都不再被背景抢主线程。</p>

  <h3>全量数据（webp 批次：results.json + final.json）</h3>
  <table>
    <thead><tr><th>方案</th><th style="text-align:right">资源体积</th><th style="text-align:right">CPU 核数（中位/范围）</th><th style="text-align:right">任务占比</th><th style="text-align:right">rAF fps</th><th style="text-align:right">rAF p95 / max ms</th><th style="text-align:right">绘制帧/10s</th><th style="text-align:right">丢帧</th><th style="text-align:right">解码 ms</th></tr></thead>
    <tbody>
{{table_rows}}
    </tbody>
  </table>
  <p class="cap">“任务占比”= CDP <code>Performance.getMetrics</code> 的 TaskDuration 增量 ÷ 墙钟；rAF 为页面 60Hz 基准；解码 ms 为 createImageBitmap 调用到完成的墙钟延迟（并发解码，含排队，不等于 CPU 时间）。h264 帧包（WebCodecs H.264）各档实测、配对差与接缝数据见 §06，本节图表不含 h264 帧包。</p>

  <div class="two">
    <div class="box"><h4>各候选的硬伤</h4><p><b>APNG</b>：110 MB，zlib 解码重，无优势。</p><p><b>动画 WebP / AVIF</b>：一行 &lt;img&gt; 最省事，但节奏不受控、无“丢帧保流畅”手段，<code>-min_size</code> 帧间差分只省约 7% 体积，CPU 与视频解码同档。</p><p><b>雪碧图</b>：体积与 CPU 不错，但 155 帧解码后常驻 ~135 MB 位图内存（480×270 都要 81 MB），裁剪区域全靠手算。</p><p><b>WebCodecs</b>：仍是 H.264 软解，另需解析 Annex-B/时间戳，却换不来更低 CPU。</p></div>
    <div class="box"><h4>帧包为什么赢</h4><p><b>无音频、无时钟</b>：帧号 = 墙钟 × fps，不可能音画不同步。</p><p><b>解码可预算</b>：每帧一张独立 WebP，<code>createImageBitmap</code> 在解码线程池完成，永远领先 6 帧。</p><p><b>绘制可降级</b>：慢就丢帧保持上一帧，永不阻塞；切后台回来直接按当前时间重定位。</p><p><b>零编解码依赖</b>：无 H.264 的 Chromium 构建（如 Playwright 自带）也能跑。</p></div>
  </div>
</section>

<section>
  <h2><span class="no">04</span>一个关键发现：缩放放在哪，决定一半的 CPU</h2>
  <p>帧包素材是 960×540，输出画面是 1920×1080，“放大”这一步放在哪里，结果差很多：</p>
  <ul>
    <li><b>source 后备尺寸</b>（canvas 保持 960×540，靠 CSS <code>object-fit: cover</code> 让合成器放大）：主线程每次只做 1:1 贴图（~1 ms），但无 GPU 时合成器每一帧都要把 0.5MP 的层按 2 倍双线性重光栅化成 200 万像素的整屏 tile，实测 <b>{{src_cpu}} 核</b>，且 rAF 掉到 ~49fps（p95 33ms）——反而比现网 MP4 还重。</li>
    <li><b>viewport 后备尺寸</b>（canvas 直接 1920×1080，在 canvas 内放大一次）：少了合成器的逐帧重缩放与纹理搬运，总 CPU 降到 <b>{{rec}}–{{rec15}} 核</b>。代价是单次 <code>drawImage</code> 放大要 ~8–10 ms——所以再把它挪进 <b>Worker + OffscreenCanvas</b>，主线程任务占比从 {{main_vp_task}}% 降到 {{rec_task}}%，彻底不占主线程。</li>
  </ul>
  <p>因此组件默认就是 <code>worker + backing=viewport</code>；不支持 OffscreenCanvas 的环境自动回退到主线程路径（仍可用，只是主线程每次多 ~10ms）。</p>
</section>

<section>
  <h2><span class="no">05</span>webp 方案设计：WebP 帧包 + &lt;bg-loop&gt;</h2>
  <h3>webp 容器（单文件，小端序）</h3>
  <pre><code>偏移   长度          内容
0      4             magic "webp"
4      4             u32 manifest_len
8      manifest_len  JSON: {"v":1,"w":960,"h":540,"fps":10,"n":129,"codec":"webp","q":70,"loop":true,"dur":12.9}
8+M    4*n           u32 offsets[n]   各帧相对 payload 的字节偏移
...    payload       帧 i = payload[offsets[i] : offsets[i+1]]，即一张完整 WebP 静帧</code></pre>
  <p>每帧独立可解码，运行时按需 <code>Blob.slice</code> 零拷贝切片；没有视频容器、没有索引层级，脚本按帧裁减、抽帧或重打包都很容易。随包另出 <code>bg.poster.webp</code>（首帧静图）用于首屏占位和无 JS 兜底。</p>

  <h3>&lt;bg-loop&gt; 运行时</h3>
  <ul>
    <li><b>解码</b>：Worker 内 <code>fetch</code> 整包（5–8 MB，本地/内网一次到位），环形缓冲常驻 <code>ahead=6</code> 帧，滑出窗口的 <code>ImageBitmap</code> 立即 <code>close()</code>，内存约 (ahead+2)×w×h×4 ≈ 16 MB。</li>
    <li><b>调度</b>：Worker 自带 rAF（无则 16ms 定时器），帧号 = ⌊墙钟 × fps⌋ mod n；同一帧不重绘；目标帧未就绪则保持上一帧并记 <code>missed</code>；时间跳变超过窗口（切后台回来）整体重置。</li>
    <li><b>绘制</b>：OffscreenCanvas 2D，<code>alpha:false</code>、<code>imageSmoothingQuality='low'</code>，按 <code>cover</code> 铺满视口像素尺寸。</li>
    <li><b>控制</b>：<code>pause/resume/setSpeed/resize/destroy</code>；属性 <code>paused/speed/maxfps/backing/ahead/smooth</code>；事件 <code>bgloop:ready / bgloop:error</code>。</li>
    <li><b>健壮性</b>：首帧损坏自动顺延；个别帧解码失败跳过不重试；Worker 创建失败（如 CSP 禁止 blob: worker）自动退主线程。</li>
    <li><b>循环无缝</b>：源素材首尾帧平均亮度差 3.87/255，约为相邻帧差（3.12）的 1.2 倍，直接硬切循环肉眼无感，无需叠化。</li>
  </ul>

  <h3>参数—体积—CPU 关系</h3>
  <table>
    <thead><tr><th>档位</th><th style="text-align:right">体积</th><th style="text-align:right">总 CPU</th><th style="text-align:right">30fps 输出节奏</th><th>建议</th></tr></thead>
    <tbody>
      <tr class="rec"><td>960×540 · 10fps · q70</td><td class="num">5.1 MB</td><td class="num"><b>{{rec}} 核</b></td><td>每帧停 3 个输出帧</td><td>默认推荐：CPU 最低档，体积适中</td></tr>
      <tr class="alt"><td>960×540 · 15fps · q72</td><td class="num">{{rec15_mb}}</td><td class="num">{{rec15}} 核</td><td>每帧停 2 个输出帧</td><td>画质/顺滑优先</td></tr>
      <tr><td>640×360 · 10fps · q70</td><td class="num">{{rec_mb640_10}}</td><td class="num">{{cpu_640_10}} 核</td><td>每帧停 3 个输出帧</td><td>体积优先；放大 3× 后细点略糊</td></tr>
      <tr><td>960×540 · 12fps · q70</td><td class="num">{{mb_960_12}}</td><td class="num">{{cpu_960_12}} 核</td><td>2/3 帧交替</td><td>不推荐：节奏不整除 30</td></tr>
      <tr><td>960×540 · 30fps · q72</td><td class="num">{{mb_960_30}}</td><td class="num">{{cpu_960_30}} 核</td><td>1:1</td><td>不推荐：体积与 CPU 都翻倍，运动本身很慢</td></tr>
    </tbody>
  </table>
  <p class="cap">素材运动很慢：10fps 下相邻帧平均亮度差仅 3.1/255，降到 10fps 主要省的是重复解码与重复合成。fps 取 15 或 10 是因为 30 的输出帧能被整除，节奏均匀。</p>
</section>

<section>
  <h2><span class="no">06</span>h264 方案：H.264 帧包 + WebCodecs（&lt;bg-video&gt;）</h2>
  <p>h264 帧包把同一套「整包 + 墙钟取帧 + Worker 绘制」思路换成 <b>H.264 压缩</b>：不引入 mp4 容器与 demux，直接把 Annex-B 访问单元（AU）按序拼进单文件，运行时用 WebCodecs <code>VideoDecoder</code> 解出 <code>VideoFrame</code>，再 <code>drawImage</code> 到 <code>OffscreenCanvas</code>。CPU 与 webp 帧包同档（{{b_wcw15}} vs {{b_pack15}} 核，配对差中位 −0.014 核），体积只有 webp 帧包的约一半；代价是依赖浏览器提供 <code>VideoDecoder</code> + H.264 软解。</p>

  <h3>h264 容器（单文件，小端序）</h3>
  <pre><code>偏移   长度          内容
0      4             magic "h264"
4      4             u32 manifest_len
8      manifest_len  JSON: {"v":1,"w":960,"h":540,"fps":15,"n":194,"codec":"avc1.4D401F","fmt":"annexb",
                          "allIntra":false,"gop":15,"loop":true,"dur":12.933,"crf":23,"keyframes":[0,15,...]}
8+M    4*n           u32 offsets[n]   AU 相对 payload 的字节偏移
...    payload       AU 0..n-1（Annex-B：AUD + SPS/PPS（仅关键帧）+ 切片）</code></pre>
  <p>manifest 自描述：<code>codec</code> 由 SPS 的 profile/constraint/level 生成（如 <code>avc1.4D401F</code>），<code>keyframes</code> 列出所有 IDR 位置，运行时零解析、按偏移表零拷贝切片直接喂解码器；<code>dur</code> 仅作元数据，循环周期严格取 <code>n / fps</code>。转换工具 <code>bgpack/pack_h264.py</code>：ffmpeg(libx264, Main profile, <code>-bf 0</code>, 固定 4 线程, <code>-fflags +bitexact</code>) 编码 → 按 AUD 切 AU → 写容器与 <code>&lt;stem&gt;.poster.webp</code> 首帧占位图，同输入字节级可复现。</p>

  <h3>&lt;bg-video&gt; / BgVideo 运行时</h3>
  <ul>
    <li><b>解码</b>：Worker 内 <code>fetch</code> 整包 → <code>VideoDecoder.configure({codec, optimizeForLatency:true})</code>；单解码器、不 flush；循环回绕与 <code>resync</code> 都靠全局单调时间戳（<code>tsSeq</code>），不重置解码器序号。</li>
    <li><b>背压与窗口</b>：<code>decodeQueueSize &lt; 6</code> 才继续喂；常驻窗口 <code>[focus, focus+ahead+2)</code>（默认 <code>ahead=6</code>），滑出窗口的 <code>VideoFrame</code> 立即 <code>close()</code>，内存约 (ahead+2) 帧。</li>
    <li><b>调度</b>：帧号 = ⌊墙钟 × fps⌋ mod n，与 webp 帧包同一时钟模型；目标帧未就绪保持上一帧并记 <code>missed</code>，落后超过窗口（切后台、长卡顿）才 <code>reset + configure</code> 从最近关键帧重建并记 <code>resets</code>；暂停/恢复/变速保持时间轴连续。</li>
    <li><b>绘制</b>：OffscreenCanvas 2D（<code>alpha:false</code>）按 <code>cover</code> 铺满视口；<code>backing=viewport</code>（默认，省 CPU）或 <code>source</code>（1:1 素材像素，查看器对照用）；<code>smooth=false</code> 关平滑；保留 <code>lastFrame</code> 供 resize 立即重绘。</li>
    <li><b>控制与事件</b>：<code>start/pause/resume/setSpeed/resize/resetStats/getStats/destroy</code>；<code>bgvideo:ready / error / decode-error</code>；错误码 <code>no-webcodecs</code> / <code>unsupported-codec</code> / <code>init-failed</code> / <code>worker-error</code>；Worker 或 OffscreenCanvas 不可用自动回退主线程（同一引擎）。</li>
  </ul>

  <h3>h264 帧包实测（同机同素材；3 批随机交错共 30 次测量，对照项同批重测）</h3>
  <div class="chart">{{svg_bgz2}}</div>
  <p class="cap">同一 1920×1080 视口、无头 Chrome（--disable-gpu）、2.5s 预热 + 10s 窗口；三批运行期间主机 load average 8.8–23.3，因此同时给出合并中位数与同批配对差。h264 一栏的绿 = 推荐 GOP 档，蓝 = 同批对照，灰 = 底噪。</p>
  <table>
    <thead><tr><th>方案</th><th style="text-align:right">资源体积</th><th style="text-align:right">CPU 核数（中位/范围）</th><th style="text-align:right">任务占比</th><th style="text-align:right">rAF fps</th><th style="text-align:right">rAF p95 / max ms</th><th style="text-align:right">绘制帧/10s</th><th style="text-align:right">丢帧</th><th style="text-align:right">解码 ms</th></tr></thead>
    <tbody>
{{bz2_table_rows}}
    </tbody>
  </table>
  <p class="cap">h264 帧包的 <code>decodeMs</code> 只是 <code>decode()</code> 入队耗时（异步解码无法按帧计时），故显示「—」；webp 帧包的 <code>decodeMs</code> 为 <code>createImageBitmap</code> 延迟。30 次测量全部 <code>missed=0 / resets=0 / decodeErrors=0 / long50=0</code>，rAF p95 ≤16.8ms。</p>

  <div class="two">
    <div class="box"><h4>关键读数（同批配对差，核）</h4><p><b>h264 15fps − webp 15fps</b>：−0.014（n=9，批 1 高负载下偏高、批 2/3 略低，读数在噪声内）。</p><p><b>h264 15fps − H.264 &lt;video&gt; 15fps</b>：−0.032（n=6）。</p><p><b>h264 10fps − webp 10fps</b>：+0.006（n=6）。</p><p><b>15fps − 10fps</b>：+0.089（n=9，9/9 为正）。</p><p><b>All-Intra − GOP 15fps</b>：−0.018（n=6，同档）。</p></div>
    <div class="box"><h4>结论与取舍</h4><p><b>默认档：GOP gop15 / crf23 / 15fps。</b>{{b_wcw15_mb}} MB、{{b_wcw15}} 核（范围 {{b_wcw15_range}}）、任务 {{b_wcw15_task}}%；体积比 webp 15fps（{{b_pack15_mb}} MB）小 <b>{{b_wcw15_save}}%</b>。</p><p><b>体积优先：10fps。</b>{{b_wcw10_mb}} MB、{{b_wcw10}} 核（范围 {{b_wcw10_range}}）、任务 {{b_wcw10_task}}%；比 webp 10fps 小 <b>{{b_wcw10_save}}%</b>，CPU 与 webp 10fps 的配对差中位 +0.006 核。</p><p><b>All-Intra 排除：</b>{{b_wcai_mb}} MB、SSIM 0.9696 &lt; GOP 的 0.9798，CPU 无优势（{{b_wcai}} 核）。</p><p><b>画质：</b>与源同时间帧 SSIM 0.989 / PSNR-Y 43.9 dB（1080p crf23 实测）；fps=15 是 30fps 输出节奏的整数分频，画面冻结感均匀。</p></div>
  </div>

  <h3>循环接缝（<code>--seam</code>，42s ≈ 3 次跨轮；轮询统计 <code>drawn</code> 前进间隔）</h3>
  <table>
    <thead><tr><th>用例</th><th style="text-align:right">drawn</th><th style="text-align:right">跨轮次数</th><th style="text-align:right">接缝间隔 ms</th><th style="text-align:right">全程 draw 间隔 p50 / p95 / max</th><th style="text-align:right">丢帧 / 重置 / 解码错误</th></tr></thead>
    <tbody>
      <tr><td><code>wcw_960_15</code>（帧间隔 66.7ms）</td><td class="num">626</td><td class="num">3</td><td class="num">70.3 / 72.0 / 69.8</td><td class="num">69.5 / 78.9 / 219.2</td><td class="num">0 / 0 / 0</td></tr>
      <tr><td><code>wcw_960_10</code>（帧间隔 100ms）</td><td class="num">419</td><td class="num">3</td><td class="num">85.6 / 96.0 / 98.1</td><td class="num">102.6 / 115.7 / 213.4</td><td class="num">0 / 0 / 0</td></tr>
      <tr><td><code>wcai_960_15</code>（帧间隔 66.7ms）</td><td class="num">629</td><td class="num">3</td><td class="num">70.0 / 62.6 / 70.4</td><td class="num">69.4 / 78.7 / 142.8</td><td class="num">0 / 0 / 0</td></tr>
    </tbody>
  </table>
  <p class="cap">轮询采样间隔约 8ms、有 ±10ms 测量误差；跨轮接缝间隔与正常帧同档（62.6–98.1ms），接缝处无额外停顿。全程偶发 2–3 次 &gt;1.5 帧长间隔（max 142.8–219.2ms）未落在接缝、<code>missed=0</code>，归因于主机高负载调度停顿（采样本身会抬高 task 至 ~2.6%，该批次不参与 CPU 对比）。</p>

  <h3>使用与工具</h3>
  <pre><code>python3 bgpack/pack_h264.py background.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
# → assets/h264/bg.bgz（3.90 MB，magic "h264"）+ assets/h264/bg.poster.webp
# 1080p：加 --width 1920 --height 1080（bg.mp4 → 10.41 MB，实测可正常循环播放）</code></pre>
  <p>查看器 <code>bgpack/view.html</code>（按文件头 magic 自动识别 webp / h264 帧包并循环播放，旧版 <code>BGZ1</code>/<code>BGZ2</code> magic 仍兼容；也接受 <code>.mp4</code> 原片走原生 <code>&lt;video&gt;</code> 作对照）；演示页 <code>demo/video.html</code>（<code>&lt;bg-video&gt;</code>）。规格见 <code>docs/SPEC-h264.md</code>，完整数据、日志与配对差见 <code>docs/BENCHMARK.md §7</code>。</p>
</section>

<section>
  <h2><span class="no">07</span>接入步骤与 Robot 侧注意事项</h2>
  <h3>转换</h3>
  <pre><code>python3 bgpack/pack.py background.mp4 -o assets/webp/bg.bgz --height 540 --fps 10 --quality 70
# → assets/webp/bg.bgz（5.1 MB，magic "webp"）+ assets/webp/bg.poster.webp（首帧占位）</code></pre>
  <h3>页面</h3>
  <pre><code>&lt;div class="page" style="position:relative"&gt;
  &lt;bg-loop src="assets/webp/bg.bgz"&gt;&lt;/bg-loop&gt;   &lt;!-- 铺满父容器，默认 worker + 视口尺寸 --&gt;
  &lt;main&gt;…主播端内容…&lt;/main&gt;
&lt;/div&gt;
&lt;script type="module" src="bgpack/bg-loop.js"&gt;&lt;/script&gt;</code></pre>
  <ul>
    <li><b>首帧预热</b>：等 <code>bgloop:ready</code> 再开始推流/合成，避免开场闪底；首帧解码约 30–60 ms。</li>
    <li><b>静态贴片/冻结场景</b>：给元素加 <code>paused</code>，Worker 停止绘制，合成器不再收到该层更新。</li>
    <li><b>抠绿/合成</b>：背景层是普通 DOM canvas，与前景元素、CSS 动画的叠放关系不变；不需要改动现有合成脚本。</li>
    <li><b>CSP</b>：Worker 由 <code>blob:</code> 创建，需允许 <code>worker-src blob:</code>；不允许时组件自动回退主线程模式。</li>
    <li><b>资源托管</b>：单文件 <code>bg.bgz</code> 加 <code>Cache-Control: immutable</code> 即可；首屏不要用 <code>&lt;link rel=preload&gt;</code> 抢主播流带宽，按空闲加载。</li>
  </ul>
  <h3>h264（H.264 帧包）转换与页面</h3>
  <pre><code>python3 bgpack/pack_h264.py background.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
# → assets/h264/bg.bgz（3.90 MB，magic "h264"）+ assets/h264/bg.poster.webp

&lt;bg-video src="assets/h264/bg.bgz"&gt;&lt;/bg-video&gt;   &lt;!-- 铺满父容器，默认 worker + 视口尺寸 --&gt;
&lt;script type="module" src="bgpack/bg-video.js"&gt;&lt;/script&gt;</code></pre>
  <ul>
    <li><b>就绪信号</b>：等 <code>bgvideo:ready</code>（detail 为 manifest）再开始推流/合成；首帧解码约 100–200ms。失败监听 <code>bgvideo:error</code>，按 <code>code</code>（<code>no-webcodecs</code> / <code>unsupported-codec</code>）回退到 webp 帧包、poster 或静态图。</li>
    <li><b>其他属性</b>：<code>backing="viewport|source"</code>、<code>ahead</code>、<code>maxfps</code>、<code>paused</code>、<code>speed</code>、<code>dprcap</code>、<code>worker="off"</code>（主线程降级）；背景自带 <code>&lt;stem&gt;.poster.webp</code> 兜底。</li>
    <li><b>部署前提</b>：目标 Chromium 必须带 H.264 软解（先跑 P0 探测 <code>VideoDecoder</code> 存在 + <code>isConfigSupported({codec:'avc1.4D401F'})</code>）；未确认前保留 webp 帧包方案作为兜底。</li>
  </ul>
  <h3>如何自检</h3>
  <pre><code>node research/bench/bench.mjs --cases pack_960_10,pack_960_15,video_orig --rep 3 --out final.json
node research/bench/bench.mjs --cases wcw_960_15,wcw_960_10,pack_960_15,pack_960_10 --rep 3 --out bgz2-check.json</code></pre>
  <p>会在当前机器的无头 Chrome 里复跑同一套指标（CPU 核数、任务占比、rAF 抖动、丢帧）；换到 Robot 同款 Linux 容器后以此脚本的绝对值复核即可。h264 帧包用例按同批重测对照项（<code>pack_*</code>）取配对差，绝对核数对主机负载敏感。</p>
</section>

<section>
  <h2><span class="no">08</span>边界与未验证项</h2>
  <ul>
    <li>本机为 macOS / Intel i5 4 核，数值绝对值与 Robot 的 Linux 容器不同；可信的是同机同轮的相对排序与主线程占比。Linux 上的绝对核数需用 §06 脚本复测。</li>
    <li>基准在 60Hz 无头合成下测；Robot 以 30fps 抓帧合成时，每帧合成成本结构相同，但 rAF 频率更低，总 CPU 预计还会略低。</li>
    <li>端到端“音画不同步”未在火山 RTC / 直播链路内复现，报告只证明背景层的 CPU 占用与时钟来源被移除；推流侧其它音源（主播麦克风混音）的同步策略不受本方案影响。</li>
    <li>体积换稳定是明确取舍：同画质下 webp 帧包约为 H.264 的 1.5–2.3 倍（960×540 10fps 5.1 MB vs 960×540 15fps H.264 3.4 MB），但后者仍需走媒体管线、CPU 不占优（{{v960}} vs {{rec}} 核）。若要更小，可降到 640×360 10fps（2.9 MB）或 12fps。</li>
    <li>动画 AVIF 未列入实测：AV1 软件解码在无 GPU 场景下 CPU 显著高于 WebP，体积优势不足以抵消。</li>
    <li>Worker 模式下主线程 rAF 偶发单帧滑移：均值约 58.5fps、p95 仍为 16.8ms、无 &gt;50ms 长帧（主线程绘制模式为 59.3fps）。若宿主页面有强实时 60fps 动画，可设 <code>worker="off"</code> 换回主线程模式（主线程占用约 20%，可再用 <code>maxfps</code> 限速）。</li>
    <li><b>h264 帧包依赖解码能力</b>：必须运行在提供 WebCodecs <code>VideoDecoder</code> 且带 H.264 软解的 Chromium；开源无 H.264 的构建会报 <code>unsupported-codec</code>，需回退 webp 帧包或 poster。目标 Robot 镜像的 P0 探测（Chrome 版本 / VideoDecoder / isConfigSupported）尚未执行，上线前必须补做。</li>
    <li><b>h264 帧包的 CPU 对主机负载敏感</b>：三批实测期间主机 load average 8.8–23.3，合并中位 {{b_wcw15}} 核（范围 {{b_wcw15_range}}），批 1 高负载下 0.48 核超出 0.45 阈值；可信的是同批配对差（与 webp 15fps 中位 −0.014 核）与 task 占比 {{b_wcw15_task}}%。跨机器请按 §07 脚本带同批对照复测。</li>
    <li><b>h264 帧包的极端慢机行为</b>：切后台或长卡顿恢复后按墙钟相位跳转并从最近关键帧 <code>resync</code>（计入 <code>resets</code>），不会累积漂移；但机器极慢时 1080p 解码可能跟不上（本机实体机验证 1080p 15fps 8s 120 帧 0 丢帧；主机 load avg≈48 的瞬时卡顿下曾出现 resync 抖动）。慢机建议用 540p × 15fps 默认档。</li>
    <li><b>h264 查看器呈现</b>：查看器默认 <code>backing=viewport</code> 且 <code>dprcap=1.5</code>（为省 CPU 的页面默认值），在 Retina 上 1080p 素材会被缩到 ~0.75× 设备像素再放大，观感比原生 <code>&lt;video&gt;</code> 略糊；需 1:1 对比时点「后备：视口像素 → 后备：素材分辨率」或直接拖入 <code>.mp4</code> 原片对照。文件本身亮度/锐度与源一致（1:1 合成截屏均值 41.33 vs 41.37，SSIM 0.989）。</li>
  </ul>
</section>

<footer>报告由实测数据生成 · 原始数据：research/bench/results.json、final.json（webp 批次）、bgz2*.json（h264 批次，文件名沿用历史命名） · 资产：research/assets/ · 运行时与工具：bgpack/</footer>
</div>
</body>
</html>
"""

if __name__ == "__main__":
    main()
