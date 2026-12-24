#!/usr/bin/env python3
"""Aggregate bench results: medians per case from trials.json, single-run numbers from results.json."""
import json, os, statistics as st

HERE = os.path.dirname(os.path.abspath(__file__))
B = os.path.join(HERE, "bench")


def load(name):
    p = os.path.join(B, name)
    return json.load(open(p))["results"] if os.path.exists(p) else []


def agg(rows):
    out = {}
    for r in rows:
        if "fail" in r:
            out.setdefault(r["case"], {"fail": r["fail"]})
            continue
        out.setdefault(r["case"], []).append(r)
    res = {}
    for c, rs in out.items():
        if isinstance(rs, dict):
            res[c] = rs
            continue
        g = lambda key, src=None: [ (x if src is None else src(x)) for x in rs ]
        res[c] = {
            "n": len(rs),
            "cpu": round(st.median([x["cpuCores"] for x in rs]), 3) if rs[0].get("cpuCores") is not None else None,
            "task": round(st.median([x["taskPct"] for x in rs]), 2),
            "script": round(st.median([x["scriptPct"] for x in rs]), 2),
            "rafFps": round(st.median([x["page"]["rafFps"] for x in rs]), 1),
            "p95": round(st.median([x["page"]["rafP95"] for x in rs]), 2),
            "max": round(max(x["page"]["rafMax"] for x in rs), 1),
            "long50": sum(x["page"]["long50"] for x in rs),
            "drawn": round(st.median([x["page"]["renderedFrames"] for x in rs])),
            "missed": sum(x["page"]["missed"] for x in rs),
            "decodeMs": round(st.median([x["page"]["decodeMsAvg"] for x in rs if x["page"].get("decodeMsAvg")]), 2) if any(x["page"].get("decodeMsAvg") for x in rs) else None,
        }
    return res


if __name__ == "__main__":
    single = agg(load("results.json"))
    trials = agg(load("trials.json"))
    merged = {}
    for c in list(dict.fromkeys(list(single) + list(trials))):
        merged[c] = trials.get(c) or single.get(c)
    json.dump({"merged": merged, "single": single, "trials": trials}, open(os.path.join(B, "summary.json"), "w"), indent=2, ensure_ascii=False)
    print(f"{'case':24s} {'n':>2s} {'cpu':>6s} {'task%':>6s} {'scr%':>5s} {'raf':>6s} {'p95':>5s} {'max':>5s} {'l50':>3s} {'drawn':>5s} {'miss':>4s} {'dec':>5s}")
    for c, v in merged.items():
        if "fail" in v:
            print(f"{c:24s} FAIL {v['fail'][:60]}")
            continue
        print(f"{c:24s} {v['n']:>2d} {v['cpu']:>6.3f} {v['task']:>6.2f} {v['script']:>5.2f} {v['rafFps']:>6.1f} {v['p95']:>5.2f} {v['max']:>5.1f} {v['long50']:>3d} {v['drawn']:>5d} {v['missed']:>4d} {str(v['decodeMs']):>5s}")
