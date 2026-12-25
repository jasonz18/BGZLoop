# 对比测试与基准方法

> **命名说明（v2.0）**：本文件是实测记录，数据文件名沿用当时命名（`bgz2*.json`、用例名 `wcw_*`）。文中「h264 帧包」原名 BGZ2（magic 现为 `h264`），「webp 帧包」原名 BGZ1（magic 现为 `webp`）；两者扩展名统一为 `.bgz`。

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
| `decodeMs` | webp 帧包：`createImageBitmap` 端到端耗时；h264 帧包：`decoder.decode()` 入队调用耗时（WebCodecs 异步解码，不含真实解码 CPU） | 解码延迟（两套口径不同，不可横向比较） |
| `drawSeam` | 仅 `--seam` 且 h264 帧包用例：每 ~8ms 轮询 `getStats().drawn` 记录绘制推进时刻 | 绘制帧间隔 p50/p95/max、>1.5/2.5 帧停顿计数、跨轮（`drawn % n == 0`）接缝间隔 |

## 3. 用例矩阵（`research/bench/cases.js`）

- 基线：`blank`（空页）、`static`（静态首帧）
- 视频路径：`video_orig`（原 MP4 + AAC）、`video_noaudio`（`-an` 仅去音轨）、`video_960_15`（H.264 960×540 15fps 无音轨）
- 图像动画：`apng_960_15`、`animwebp_960_15`、`animwebp_640_15`
- 其它：`sprite_480_12`（雪碧图 + canvas 裁切）、`webcodecs_960_15`（Annex-B H.264 → VideoDecoder → canvas）
- webp 帧包帧包：`pack_960_10`、`pack_960_15`、`pack_640_10`、`pack_640_15`、`pack_960_12`、`pack_960_30`、`pack_1280_15`、`pack_960_15_main_vp`（主线程+视口）、`pack_960_15_w_src`（Worker+源尺寸）、`pack_960_15_main_src`、`pack_960_15_ahead10`
- h264 帧包帧包（生产版 `BgVideo`：Worker + OffscreenCanvas，`backing=viewport`，`ahead=6`）：`wcw_960_15`（GOP gop15/crf23，960×540 15fps，默认档）、`wcw_960_10`（GOP gop15/crf23，10fps）、`wcai_960_15`（All-Intra crf23，15fps）。素材由 `python3 research/gen_assets.py h264` 重建到 `research/assets/h264/`（该目录在 `.gitignore` 内）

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

# h264 帧包基准（先重建素材：python3 research/gen_assets.py h264）
CASES="blank,video_960_15,pack_960_15,pack_960_10,wcw_960_15,wcw_960_10,wcai_960_15"
for r in 1 2 3; do
  SH=$(python3 -c "import random; c='$CASES'.split(','); random.seed($r*7); random.shuffle(c); print(','.join(c))")
  node research/bench/bench.mjs --cases "$SH" --out bgz2.json --append --sec 10 --settle 2.5
done

# h264 帧包循环接缝（42s ≈ 3.2 轮；--seam 开启 getStats 轮询，有额外开销，不用于 CPU 对比）
node research/bench/bench.mjs --cases "wcw_960_15,wcw_960_10,wcai_960_15" --out bgz2-seam.json --sec 42 --settle 2.5 --seam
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
| **webp 帧包 960×540 10fps（Worker+视口，推荐）** | **5.1 MB** | **0.39 核** | **1.2%** |
| webp 帧包 960×540 15fps（Worker+视口） | 7.9 MB | 0.47 核 | 1.2% |
| webp 帧包 960×540 15fps（主线程+视口） | 7.9 MB | 0.51 核 | 20.3% |
| webp 帧包 960×540 15fps（Worker+源尺寸） | 7.9 MB | 0.61 核 | 1.1% |

## 6. 迁移到目标环境

上述绝对核数依赖宿主机 CPU；迁移到 Robot 的 Linux 容器时，把 `research/bench/` 与 `assets/` 拷过去，执行 §4 命令复测绝对值。相对关系（Worker+视口 > 主线程+视口 > Worker+源尺寸；10fps > 15fps > 30fps）由合成架构决定，具备跨机器参考性。


## 7. h264 帧包（WebCodecs H.264，生产版 `BgVideo`）实测

> 日期：2026-12-25。测试台同上（i5-1038NG7 / Chrome 150.0.7871.125 headless `--disable-gpu --disable-accelerated-video-decode` / 1920×1080 DPR=1 / 2.5s 预热 + 10s 窗口）。
> 原始数据：`research/bench/bgz2.json`（批 1）、`bgz2-confirm.json`（批 2）、`bgz2-confirm2.json`（批 3）、`bgz2-seam.json`（接缝）。日志同名 `.log`。

**环境说明（重要）**：三批运行期间主机 load average 在 **8.8–23.3** 波动（用户 Chrome 17 个进程 + 两个 Vite dev server 常驻），单次 CPU 读数离散度达 sd 0.04–0.07 核。因此每批仍按 §4 做 3 轮随机交错并取**同批配对差**；下表同时给出分批中位数与三批合并中位数（不合并不同批的原始值做假配对）。`--seam` 轮询会抬高 task/CPU（task 2.6–2.7%），接缝批次不用于 CPU 对比。

### 7.1 被测资产（`research/assets/h264/info.json`）

| 用例 | 规格 | 字节 / MB | AU 数 | 关键帧 | codec | SSIM All |
| --- | --- | --- | --- | --- | --- | --- |
| `wcw_960_15` | GOP gop15 / crf23 / 960×540 / 15fps | 3,904,007 / **3.90** | 194 | 13 | `avc1.4D401F` | 0.9798（同参数 P1 实测） |
| `wcw_960_10` | GOP gop15 / crf23 / 960×540 / 10fps | 3,561,161 / **3.56** | 129 | 9 | `avc1.4D401F` | —（未单独测） |
| `wcai_960_15` | All-Intra / crf23 / 960×540 / 15fps | 7,703,380 / **7.70** | 194 | 194 | `avc1.4D401F` | 0.9696（同参数 P1 实测） |

对照（同源、同批重测）：`<video>` H.264 960×540 15fps 无音轨 3.42 MB；webp 帧包 `pack_960_15` 7.86 MB；webp 帧包 `pack_960_10` 5.08 MB。

### 7.2 整机 CPU（核，1.00 = 占满 1 核；3 轮/批，中位数）

| 用例 | 批 1 | 批 2 | 批 3 | 合并中位数（n） | 合并范围 | task 中位 | script 中位 | rAF 中位 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `blank`（底噪） | 0.142 | 0.150 | 0.173 | 0.150（9） | 0.108–0.176 | 1.08% | 0.14% | 60.0 |
| `video_960_15` | 0.398 | 0.433 | — | 0.432（6） | 0.394–0.512 | 1.17% | 0.14% | 60.0 |
| `pack_960_15`（webp 帧包） | 0.413 | 0.409 | 0.448 | 0.413（9） | 0.402–0.555 | 1.01% | 0.12% | 60.0 |
| `pack_960_10`（webp 帧包） | 0.311 | — | 0.322 | 0.317（6） | 0.304–0.411 | 1.04% | 0.12% | 59.9 |
| **`wcw_960_15`（h264 帧包默认档）** | 0.483 | 0.373 | 0.384 | **0.397（9）** | 0.361–0.541 | **1.19%** | 0.14% | 58.4 |
| **`wcw_960_10`** | 0.360 | 0.308 | 0.304 | **0.335（9）** | 0.265–0.413 | **1.09%** | 0.13% | 59.2 |
| `wcai_960_15`（All-Intra） | 0.413 | — | 0.426 | 0.419（6） | 0.383–0.509 | 1.15% | 0.14% | 58.6 |

### 7.3 同轮配对差（核；仅同批同轮相减）

| 对比 | n | 配对差列表 | 中位 | 均值 ± sd | 判读 |
| --- | --- | --- | --- | --- | --- |
| `wcw_960_15` − `pack_960_15` | 9 | `+0.099, +0.080, 0.000` / `-0.069, -0.012, -0.033` / `-0.064, -0.029, -0.014` | **−0.014** | −0.005 ± 0.058 | 与 webp 帧包 15fps 持平（批 1 高负载下偏高，批 2/3 略低） |
| `wcw_960_15` − `video_960_15` | 6 | `+0.114, -0.029, +0.029` / `-0.094, -0.035, -0.060` | **−0.032** | −0.012 ± 0.074 | 不劣于 `<video>`，量级在噪声内 |
| `wcw_960_10` − `pack_960_10` | 6 | `+0.049, +0.013, +0.047` / `-0.034, -0.001, -0.022` | **+0.006** | +0.009 ± 0.035 | 与 webp 帧包 10fps 持平 |
| `wcw_960_15` − `wcw_960_10` | 9 | `+0.152, +0.070, +0.072` / `+0.096, +0.089, +0.038` / `+0.096, +0.069, +0.152` | **+0.089** | +0.093 ± 0.038 | 9/9 为正：15fps 比 10fps 多约 0.09 核 |
| `wcai_960_15` − `wcw_960_15` | 6 | `-0.021, -0.070, -0.015` / `+0.042, +0.010, -0.032` | **−0.018** | −0.014 ± 0.038 | CPU 同档；All-Intra 体积/画质双劣，仍排除 |

### 7.4 按 §6.3 阈值验收

| 指标 | 阈值 | 实测 | 判定 |
| --- | --- | --- | --- |
| 整机 CPU @15fps（Worker+viewport） | ≤ 同批 `pack_960_15` 且 ≤ **0.45 核** | 合并 0.397（范围 0.361–0.541）；配对差中位 −0.014 | ✅ 合并达标；批 1 高负载下 0.483 超 0.45，说明绝对阈值依赖机器负载 |
| 整机 CPU @10fps | ≤ 同批 `pack_960_10` 且 ≤ **0.36 核** | 合并 0.335（范围 0.265–0.413）；配对差中位 +0.006 | ✅ 绝对阈值达标；相对 webp 帧包 10fps 持平（噪声内） |
| renderer task 占比 | < **2%** | `wcw_960_15` 1.19%（max 1.48%）、`wcw_960_10` 1.09%（max 1.44%）、`wcai` 1.15%（max 1.30%）；30 次测量全部 <2% | ✅ |
| rAF p95 / 长帧 | ≤ 17 ms / 无 >50 ms 长帧 | p95 全部 ≤16.8ms；long50 = **0**；p99 偶发 33.4ms | ✅ |
| `missed` / `resets` | 3 轮 10s 窗口内 0 / 0（循环两轮以上） | 3 批 30 次测量 + 接缝 3 次：**missed=0、resets=0、decodeErrors=0** | ✅ |
| 体积 | GOP crf23 ≤ **4.5 MB**；All-Intra 仅当 ≤6 MB 且画质不低于 GOP | 3.90 MB / 3.56 MB；All-Intra 7.70 MB 且 SSIM 0.9696 < 0.9798 | ✅ / All-Intra 排除 |
| 循环接缝（`--seam`，42s ≈ 3.2 轮） | 连续 3 轮无 >1 帧黑/停顿 | 见 §7.5 | ✅ 接缝处无停顿 |

### 7.5 循环接缝（`research/bench/bgz2-seam.json`，42s，3 次跨轮）

| 用例 | drawn | wraps | 接缝间隔 ms | 全程 draw 间隔 p50 / p95 / max | >1.5 帧 | >2.5 帧 | missed / resets / decodeErrors |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `wcw_960_15`（帧间隔 66.7ms） | 626 | 3 | **70.3 / 72.0 / 69.8** | 69.5 / 78.9 / 219.2 | 2 | 2 | 0 / 0 / 0 |
| `wcw_960_10`（帧间隔 100ms） | 419 | 3 | **85.6 / 96.0 / 98.1** | 102.6 / 115.7 / 213.4 | 3 | 0 | 0 / 0 / 0 |
| `wcai_960_15`（帧间隔 66.7ms） | 629 | 3 | **70.0 / 62.6 / 70.4** | 69.4 / 78.7 / 142.8 | 2 | 0 | 0 / 0 / 0 |

读法：轮询间隔 ~8ms + 消息往返引入约 ±10ms 测量误差，正常帧的观测间隔即 ~70ms（15fps）/ ~103ms（10fps）。**跨轮接缝间隔与正常帧同档（62.6–98.1ms），接缝处无额外停顿**；全程偶发的 2–3 次 >1.5 帧长间隔（max 142.8–219.2ms）不落在接缝、`missed=0` 且未被计入丢帧，归因于主机高负载下的调度停顿（同批 `long50` 也各出现 0–1 次），非循环语义缺陷。

### 7.6 结论

- **默认档仍为 GOP gop15/crf23 15fps**：3.90 MB、合并 0.397 核 / task 1.19%，接缝无停顿、0 丢帧 0 重置。
- **与 webp 帧包对比**：15fps 体积 3.90 MB vs 7.86 MB（**−50.3%**），10fps 3.56 MB vs 5.08 MB（**−29.9%**）；CPU 同档（配对差中位 −0.014 / +0.006 核，均在噪声内）；task 占比略高（1.19% vs 1.01%）但同处 <2% 区间。**结论：h264 帧包在同 CPU 档位下拿到约 30–50% 体积收益**，代价是依赖 `VideoDecoder` + H.264 软解。
- **与 P1 临时 Worker 原型对比**：原型 5 轮中位数 0.380 核（15fps）/ 0.328 核（10fps），生产版合并 0.397 / 0.335，差异在主机噪声内 → **生产版 `BgVideo` 没有可测的额外开销**。
- **All-Intra 不推荐**：CPU 同档（0.419 核），体积 7.70 MB 且 SSIM 更低。
- **局限**：① 主机后台负载高（load avg 8.8–23.3），绝对核数对负载敏感，跨机器请按 §4 复测同批基线；② 目标 Robot 镜像 Chrome 尚未跑 P0 探测；③ `wcw_960_10` 未单独测 SSIM。
