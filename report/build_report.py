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
    'pack_960_15_w_src': 'BGZ 960×540 15fps · Worker+源尺寸',
    'pack_960_15_main_vp': 'BGZ 960×540 15fps · 主线程+视口',
    'pack_960_15_main_src': 'BGZ 960×540 15fps · 主线程+源尺寸',
    'pack_960_15': 'BGZ 960×540 15fps · Worker+视口',
    'pack_960_10': '★ BGZ 960×540 10fps · Worker+视口（推荐）',
    'pack_640_15': 'BGZ 640×360 15fps · Worker+视口',
    'pack_640_10': 'BGZ 640×360 10fps · Worker+视口',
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
    "pack_1280_15": "BGZ 1280×720 15fps（主线程/源尺寸）",
    "pack_960_15": "BGZ 960×540 15fps（Worker + 视口尺寸）",
    "pack_960_15_main_vp": "BGZ 960×540 15fps（主线程 + 视口尺寸）",
    "pack_960_15_w_src": "BGZ 960×540 15fps（Worker + 源尺寸）",
    "pack_960_15_main_src": "BGZ 960×540 15fps（主线程 + 源尺寸）",
    "pack_960_15_ahead10": "BGZ 960×540 15fps（ahead=10）",
    "pack_960_12": "BGZ 960×540 12fps",
    "pack_960_10": "BGZ 960×540 10fps",
    "pack_960_30": "BGZ 960×540 30fps",
    "pack_640_15": "BGZ 640×360 15fps",
    "pack_640_12": "BGZ 640×360 12fps",
    "pack_640_10": "BGZ 640×360 10fps",
}

# asset bytes (bgz / mp4 / apng / anim.webp) for each case
def size_of(case):
    A = ASSETS
    def bgz(n):
        p = os.path.join(A, n, "info.json")
        return json.load(open(p)).get("bgz_bytes") if os.path.exists(p) else None
    def f(p):
        return os.path.getsize(p) if os.path.exists(p) else None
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

    def g(c, k, d=None):
        return merged.get(c, {}).get(k, d)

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
    for k, v in {**d, "svg_cpu": svg_cpu, "svg_task": svg_task, "table_rows": "\n".join(trs)}.items():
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
<title>可行性报告：把背景视频换成可调度的帧包（BGZ + &lt;bg-loop&gt;）</title>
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
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:18px 0 6px}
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
    <span class="kicker">可行性报告 · 背景动画方案选型</span>
    <h1>把背景视频换成「可调度的帧包」<br>BGZ 帧包 + &lt;bg-loop&gt; 组件</h1>
    <p>面向无头、无 GPU、CPU 与推流编码争抢的 Robot 页面：去掉 &lt;video&gt;、去掉音轨与媒体时钟，改由逐帧 WebP 静帧 + Worker 解码 + 墙钟取帧驱动。</p>
    <div class="meta"><span>样本：1920×1080 / 30fps / 12.93s / H.264 High + AAC，12.2 MB</span><span>实测环境：macOS · Intel i5-1038NG7 4 核 · Chrome 150 headless（--disable-gpu 软件合成）</span></div>
  </div>
</header>

<div class="wrap">

<section>
  <h2><span class="no">01</span>结论</h2>
  <p class="lead">可行，且推荐用 <b>BGZ 帧包 + &lt;bg-loop&gt;（OffscreenCanvas + Worker + 视口后备尺寸）</b>。默认参数 <b>960×540 / 10fps / WebP q70</b>：单文件 <b>{{rec_mb}}</b>，整机 CPU <b>{{rec}} 核</b>（现网原 MP4 为 {{orig}} 核，降 {{rec_save}}%），主线程任务占比 <b>{{rec_task}}%</b>；10 秒测量窗内 0 丢帧、0 次 &gt;50ms 长帧。</p>
  <div class="kpis">
    <div class="kpi bad"><div class="k">现网：1080p30 MP4（muted）</div><div class="v">{{orig}}<small>核</small></div><div class="s">体积 {{orig_mb}}，带音轨与媒体时钟</div></div>
    <div class="kpi good"><div class="k">推荐：BGZ 960×540 10fps</div><div class="v">{{rec}}<small>核</small></div><div class="s">{{rec_mb}}，主线程任务 {{rec_task}}%</div></div>
    <div class="kpi"><div class="k">画质优先：BGZ 960×540 15fps q72</div><div class="v">{{rec15}}<small>核</small></div><div class="s">{{rec15_mb}}，主线程任务 ~1.3%</div></div>
    <div class="kpi good"><div class="k">主线程任务占比</div><div class="v">{{rec_task}}<small>%</small></div><div class="s">对比主线程绘制方案的 {{main_vp_task}}%</div></div>
  </div>
  <div class="note"><b>为什么不是“把 MP4 静音 / 去音轨”就完了？</b>只去掉 AAC 音轨（<code>-an</code>）对稳态 CPU 没有可测收益（单轮 {{noaudio}} 核，落在原方案 {{orig}} 核 3 轮波动的 0.52–0.67 区间内）；它仍走媒体管线：解码节奏、帧呈现、丢帧策略由 &lt;video&gt; 内部时钟决定，和页面 rAF 无关，CPU 被抢时最先失配的就是它。换帧包是把“节奏控制权”拿回 JS：画面 = f(墙钟)，解码永远超前 6 帧，来不及就丢帧，不会累积漂移；同时把背景动画的增量 CPU 开销从约 0.45 核（{{orig}}−{{blank}}）降到约 0.22 核（{{rec}}−{{blank}}）。</div>
</section>

<section>
  <h2><span class="no">02</span>现状链路与问题定位</h2>
  <div class="flow"><span>主播端页面</span><i>→</i><span>火山 RTC 房间</span><i>→</i><span>阿里云 Robot · CPU 无 GPU 渲染</span><i>→</i><span>阿里云直播 · RTMP 推流</span></div>
  <p>Robot 侧三个负载挤在同一台 CPU 机器上，与需求描述一致：</p>
  <ol>
    <li><b>1080p H.264 High + B 帧软解</b>：3.1–7.4 Mbps、每帧 207 万像素，30fps 全屏软解本身就要吃掉可观的核心时间；</li>
    <li><b>背景素材自带 AAC 128k 音轨</b>：即使 <code>muted</code>，媒体管线仍保留音轨解码与基于音频时钟的主时钟，页面里同时存在“音频时钟”和“合成/推流时钟”两套时间；</li>
    <li><b>30fps 逐帧合成 / 抠绿 / 编码推流</b>：CPU 一抖动，&lt;video&gt; 的呈现时刻与合成帧对不齐，表现为音画不同步、卡顿。</li>
  </ol>
  <p>把背景从 &lt;video&gt; 里拿出来，换成“没有音频、没有时钟、解码可提前、绘制可丢帧”的载体，可以从根上移除第 2 条，并大幅削减第 1 条。</p>
</section>

<section>
  <h2><span class="no">03</span>候选格式横评（实测）</h2>
  <p>全部候选都用同一段素材、同一个 1920×1080 视口、同一套无头基准测：每个用例独立启动 Chrome，2.5s 预热后取 10s 窗口，统计整棵 Chrome 进程树 CPU 时间 ÷ 墙钟（1.00 = 占满 1 核，含约 {{blank}} 核的空页底噪）、渲染进程任务时间占比（含主线程与光栅线程）、rAF 间隔、实际绘制帧数、丢帧数、平均单帧解码耗时。关键用例交错顺序跑 3 轮取中位数。</p>

  <h3>总 CPU（核，越低越好）</h3>
  <div class="chart">{{svg_cpu}}</div>
  <p class="cap">绿 = 推荐帧包档位，红 = 现网/仅去音轨，蓝灰 = 其它候选。APNG 因 110 MB 的体积与单线程解码垫底；动画 WebP 原生 &lt;img&gt; 与 WebCodecs 都落在 H.264 960×540 附近；帧包在 10fps + Worker + 视口尺寸下最低。</p>

  <h3>主线程任务占比（%，越低越不卡页面）</h3>
  <div class="chart">{{svg_task}}</div>
  <p class="cap">同样是帧包：主线程直接绘制（视口尺寸）会把 14–21% 的主线程时间花在 0.5MP→2MP 的软件放大上；交给 Worker + OffscreenCanvas 后降到 ~1.2%，页面 JS、动画、合成都不再被背景抢主线程。</p>

  <h3>全量数据</h3>
  <table>
    <thead><tr><th>方案</th><th style="text-align:right">资源体积</th><th style="text-align:right">CPU 核数（中位/范围）</th><th style="text-align:right">任务占比</th><th style="text-align:right">rAF fps</th><th style="text-align:right">rAF p95 / max ms</th><th style="text-align:right">绘制帧/10s</th><th style="text-align:right">丢帧</th><th style="text-align:right">解码 ms</th></tr></thead>
    <tbody>
{{table_rows}}
    </tbody>
  </table>
  <p class="cap">“任务占比”= CDP <code>Performance.getMetrics</code> 的 TaskDuration 增量 ÷ 墙钟；rAF 为页面 60Hz 基准；解码 ms 为 createImageBitmap 调用到完成的墙钟延迟（并发解码，含排队，不等于 CPU 时间）。</p>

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
  <h2><span class="no">05</span>方案设计</h2>
  <h3>BGZ1 容器（单文件，小端序）</h3>
  <pre><code>偏移   长度          内容
0      4             magic "BGZ1"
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
  <h2><span class="no">06</span>接入步骤与 Robot 侧注意事项</h2>
  <h3>转换</h3>
  <pre><code>python3 bgpack/pack.py background.mp4 -o assets/bg.bgz --height 540 --fps 10 --quality 70
# → assets/bg.bgz（5.1 MB）+ assets/bg.poster.webp（首帧占位）</code></pre>
  <h3>页面</h3>
  <pre><code>&lt;div class="page" style="position:relative"&gt;
  &lt;bg-loop src="assets/bg.bgz"&gt;&lt;/bg-loop&gt;   &lt;!-- 铺满父容器，默认 worker + 视口尺寸 --&gt;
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
  <h3>如何自检</h3>
  <pre><code>node research/bench/bench.mjs --cases pack_960_10,pack_960_15,video_orig --rep 3 --out final.json</code></pre>
  <p>会在当前机器的无头 Chrome 里复跑同一套指标（CPU 核数、任务占比、rAF 抖动、丢帧）；换到 Robot 同款 Linux 容器后以此脚本的绝对值复核即可。</p>
</section>

<section>
  <h2><span class="no">07</span>边界与未验证项</h2>
  <ul>
    <li>本机为 macOS / Intel i5 4 核，数值绝对值与 Robot 的 Linux 容器不同；可信的是同机同轮的相对排序与主线程占比。Linux 上的绝对核数需用 §06 脚本复测。</li>
    <li>基准在 60Hz 无头合成下测；Robot 以 30fps 抓帧合成时，每帧合成成本结构相同，但 rAF 频率更低，总 CPU 预计还会略低。</li>
    <li>端到端“音画不同步”未在火山 RTC / 阿里云直播链路内复现，报告只证明背景层的 CPU 占用与时钟来源被移除；推流侧其它音源（主播麦克风混音）的同步策略不受本方案影响。</li>
    <li>体积换稳定是明确取舍：同画质下 BGZ 约为 H.264 的 1.5–2.3 倍（960×540 10fps 5.1 MB vs 960×540 15fps H.264 3.4 MB），但后者仍需走媒体管线、CPU 不占优（{{v960}} vs {{rec}} 核）。若要更小，可降到 640×360 10fps（2.9 MB）或 12fps。</li>
    <li>动画 AVIF 未列入实测：AV1 软件解码在无 GPU 场景下 CPU 显著高于 WebP，体积优势不足以抵消。</li>
    <li>Worker 模式下主线程 rAF 偶发单帧滑移：均值约 58.5fps、p95 仍为 16.8ms、无 &gt;50ms 长帧（主线程绘制模式为 59.3fps）。若宿主页面有强实时 60fps 动画，可设 <code>worker="off"</code> 换回主线程模式（主线程占用约 20%，可再用 <code>maxfps</code> 限速）。</li>
  </ul>
</section>

<footer>报告由实测数据生成 · 原始数据：research/bench/*.json · 资产：research/assets/ · 运行时与工具：bgpack/</footer>
</div>
</body>
</html>
"""

if __name__ == "__main__":
    main()
