# 对比测试与基准方法

完整数据、图表与结论见 `report/index.html`（由 `report/build_report.py` 从原始 JSON 生成）。

## 1. 测试台

- 主机：macOS · Intel Core i5-1038NG7（4 核 / 8 线程）
- 浏览器：Google Chrome 150 headless（`--headless=new --no-sandbox --disable-gpu`，软件合成/光栅，无硬件视频解码）
- 视口：1920×1080，DPR=1
- 素材：1920×1080 / 30fps / 12.93s / H.264 High + AAC 128k，12.2 MB

每个用例独立启动 Chrome（全新 user-data-dir），2.5s 预热后测 10s 窗口；关键用例交错顺序跑 3 轮取中位数，消除机器负载漂移。

## 2. 指标定义

| 指标 | 采集方式 | 含义 |
| --- | --- | --- |
| `cpuCores` | CDP `SystemInfo.getProcessInfo` 全进程 `cpuTime` 增量 ÷ 墙钟 | 整机 Chrome 进程树 CPU 占用；1.00 = 占满 1 核；包含约 0.17 核空页底噪 |
| `taskPct` | CDP `Performance.getMetrics` `TaskDuration` 增量 ÷ 墙钟 | 渲染进程任务时间占比（含主线程与光栅线程） |
| `scriptPct` | `ScriptDuration` ÷ 墙钟 | 主线程 JS 执行占比 |
| `rafFps` / `rafP95` / `rafMax` | 页面 Monitors rAF 回调间隔 | 页面节奏与长帧 |
| `renderedFrames` / `missed` / `resets` | 组件统计 | 实际绘制帧、丢帧、窗口重置次数 |
| `decodeMs` | `createImageBitmap` 端到端耗时 | 解码延迟（含排队，不等于 CPU 时间） |

## 3. 用例矩阵（`research/bench/cases.js`）

- 基线：`blank`（空页）、`static`（静态首帧）
- 视频路径：`video_orig`（原 MP4 + AAC）、`video_noaudio`（`-an` 仅去音轨）、`video_960_15`（H.264 960×540 15fps 无音轨）
- 图像动画：`apng_960_15`、`animwebp_960_15`、`animwebp_640_15`
- 其它：`sprite_480_12`（雪碧图 + canvas 裁切）、`webcodecs_960_15`（Annex-B H.264 → VideoDecoder → canvas）
- BGZ 帧包：`pack_960_10`、`pack_960_15`、`pack_640_10`、`pack_640_15`、`pack_960_12`、`pack_960_30`、`pack_1280_15`、`pack_960_15_main_vp`（主线程+视口）、`pack_960_15_w_src`（Worker+源尺寸）、`pack_960_15_main_src`、`pack_960_15_ahead10`

## 4. 复现命令

```bash
# 全量单轮（21 个用例）
node research/bench/bench.mjs --sec 10 --settle 2.5

# 关键用例交错 3 轮
CASES="blank,video_orig,video_960_15,animwebp_640_15,pack_960_15,pack_960_15_main_vp,pack_960_15_w_src,pack_960_10,pack_640_15,pack_640_10"
for r in 1 2 3; do
  SH=$(python3 -c "import random; c='$CASES'.split(','); random.seed($r*7); random.shuffle(c); print(','.join(c))")
  node research/bench/bench.mjs --cases "$SH" --out final.json --append --sec 10 --settle 2.5
done

# 重建对比报告
python3 report/build_report.py
```

## 5. 核心结果摘要（3 轮交错中位数）

| 方案 | 体积 | 整机 CPU | 主线程任务占比 |
| --- | --- | --- | --- |
| 原方案 1080p30 MP4 + AAC | 12.2 MB | 0.61 核 | 1.4% |
| 仅去音轨 MP4 | 12.0 MB | 0.50 核（单轮，落在波动区间） | 1.3% |
| H.264 960×540 15fps 无音轨 | 3.4 MB | 0.57 核 | 1.5% |
| APNG 960×540 15fps | 110.3 MB | 0.58 核 | 1.1% |
| 动画 WebP 640×360 15fps | 4.1 MB | 0.52 核 | 1.3% |
| WebCodecs H.264 960×540 15fps | 3.4 MB | 0.46 核 | 4.6% |
| 雪碧图 480×270 12fps | 2.2 MB | 0.38 核 | 2.2% |
| **BGZ 960×540 10fps（Worker+视口，推荐）** | **5.1 MB** | **0.39 核** | **1.2%** |
| BGZ 960×540 15fps（Worker+视口） | 7.9 MB | 0.47 核 | 1.2% |
| BGZ 960×540 15fps（主线程+视口） | 7.9 MB | 0.51 核 | 20.3% |
| BGZ 960×540 15fps（Worker+源尺寸） | 7.9 MB | 0.61 核 | 1.1% |

## 6. 迁移到目标环境

上述绝对核数依赖宿主机 CPU；迁移到 Robot 的 Linux 容器时，把 `research/bench/` 与 `assets/` 拷过去，执行 §4 命令复测绝对值。相对关系（Worker+视口 > 主线程+视口 > Worker+源尺寸；10fps > 15fps > 30fps）由合成架构决定，具备跨机器参考性。
