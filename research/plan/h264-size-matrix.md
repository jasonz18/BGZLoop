# BGZ2 体积 / 画质 / CPU 对照矩阵（P0 + P1 实测）

> 命名说明（v2.0）：BGZ2 = 今 h264 帧包（magic `h264`，扩展名 `.bgz`）；数据目录已更名 `research/assets/h264/`，下文历史称谓未逐一改写。

> 日期：2026-12-24
> 对应计划：`docs/PLAN-h264-WEBCODECS.md` §7.0 P0/P1
> 测试台：macOS 12.7.4 / Intel i5-1038NG7 / **Google Chrome 150.0.7871.125** headless `--headless=new --no-sandbox --disable-gpu --disable-accelerated-video-decode` / 1920×1080 DPR=1 / 10s 测量 + 2.5s 预热
> 素材：`assets/bg.mp4`（1920×1080 30fps 12.93s）；对照基线 `research/assets/video/v960_15_annexb.h264`（194 AU）
> 说明：本文件只记录**实测数字**，不抄预期值。CPU 为 Chrome 进程树 `SystemInfo.getProcessInfo` cpuTime 增量 ÷ 墙钟（1.00 = 占满 1 核）；`task` 为 CDP `Performance.getMetrics` `TaskDuration` 增量 ÷ 墙钟；`script` 为 `ScriptDuration` ÷ 墙钟。

---

## 1. P0 能力探测（本机通过，目标镜像待跑）

| 检查项 | 结果 |
|---|---|
| `typeof VideoDecoder`（主线程 / Blob Worker） | `function` / `function` |
| `isConfigSupported({ optimizeForLatency:true, hardwareAcceleration:'prefer-software' })` | `avc1.4D401F` ✅、`avc1.42E01F` ✅、`avc1.64001F` ✅、`av01.0.05M.08` ✅（全 `supported:true`） |
| Annex-B 无 `description` 实际解码（主线程 / Worker） | 均成功输出 5 帧，时间戳 `0, 66667, 133333, 200000, 266667` μs，`error=null` |
| Worker 内 `OffscreenCanvas(960,540).getContext('2d').drawImage(VideoFrame)` | 成功 |
| SPS → codec string | `4D 40 1F`（跳过 1 字节 NAL 头 `0x67`）→ `avc1.4D401F`，与 `isConfigSupported` 一致 |

> ⚠️ 本项在**本机** Chrome 150 通过，不能替代计划 §7.0 要求的「目标 Robot 镜像 Chrome」探测；目标镜像需跑同一脚本。

---

## 2. P1 体积 / 结构 / 画质

编码命令遵循计划 §3.3 修订版（`-ss 0 -i assets/bg.mp4 -t 13.0 -an -vf fps=15,scale=960:540:flags=lanczos -c:v libx264 -preset slow -profile:v main -pix_fmt yuv420p -bf 0 -x264-params aud=1:open-gop=0 -threads 4 -fflags +bitexact -f h264`）。

| 码流 | 字节 / MB | AU 数 | 关键帧数 | key 索引（前 5 / 末 3） | SSIM All（相对原片） | 独立解码 | codec |
|---|---|---|---|---|---|---|---|
| `gop15_crf23` | 3,903,026 / **3.90** | 194 | 13 | `0,15,30,45,60` / `150,165,180` | **0.9798** | OK | `avc1.4D401F` |
| `gop30_crf23` | 3,625,418 / 3.63 | 194 | 7 | `0,30,60,90,120` / `120,150,180` | — | OK | `avc1.4D401F` |
| `allintra_crf23` | 7,702,459 / **7.70** | 194 | 194 | 全关键帧 | 0.9696 | OK | `avc1.4D401F` |
| `allintra_crf28` | 4,542,623 / **4.54** | 194 | 194 | 全关键帧 | 0.9385 | OK | `avc1.4D401F` |
| `gop15_crf23_10fps` | 3,560,458 / 3.56 | 129 | 9 | `-vf fps=10`，其余同 `gop15_crf23` | — | OK | `avc1.4D401F` |

结构与确定性：
- 194 个 AU **全部以 AUD(type 9) 开头**；NAL 类型集合 GOP = `[1,5,6,7,8,9]`、All-Intra = `[5,6,7,8,9]`；SPS 出现在每个 IDR AU。
- ffprobe：H.264 / Main / Level 3.1 / 960×540 / yuv420p / 194 帧 / 无音轨。
- 重复运行 `gop15_crf23` 两次：sha256 前 16 位均 `4ff464e5635153a4`，**字节完全一致**（`-fflags +bitexact -threads 4`）。
- `n=194`，故 `194 % 15 = 14`、`194 % 30 = 14`：末尾允许残 GOP，计划 §3.2 已删除「`gop` 必须整除 `n`」约束。

**画质结论**：All-Intra 在体积与画质双维度均劣于 GOP —— `allintra_crf23` 比 `gop15_crf23` 大 3.80 MB 且 SSIM 反低 0.010；`allintra_crf28` 体积仍大 0.64 MB，SSIM 从 0.9798 掉到 0.9385。

---

## 3. P1 CPU 实测（Worker + OffscreenCanvas，单轮 7 用例；5 轮交错见 §3.1）

临时 Worker 按计划 §4.3 修订版实现：`fed` 全局单调 timestamp、`outSeq % n` 反算索引、`decodeQueueSize < 6` 背压、`ahead=6`、`VideoFrame` 窗口外立即 `close()`、`backing=viewport`（canvas = 视口像素）、无 flush 循环。对照 `video_960_15` / `pack_960_10` 直接复用 `research/bench/cases.js`，同一测量口径。

| 用例 | 体积 | 整机 CPU | 净 CPU（减 blank） | task | script | rAF fps | p95 | >50ms | drawn | missed | resets |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `blank`（底噪） | — | 0.152 | 0 | 1.09% | 0.14% | 60.0 | 16.8 | 0 | 0 | 0 | 0 |
| **BGZ2 GOP 15fps (`gop15_crf23`)** | **3.90 MB** | **0.403** | 0.251 | **1.17%** | 0.14% | 58.9 | 16.8 | 0 | 146 | 0 | 0 |
| **BGZ2 GOP 10fps (`gop15_crf23_10fps`)** | **3.56 MB** | **0.340** | 0.188 | **1.12%** | 0.14% | 58.6 | 16.8 | 0 | 98 | 0 | 0 |
| BGZ2 All-Intra 15fps crf23 | 7.70 MB | 0.439 | 0.287 | 1.13% | 0.14% | 59.2 | 16.8 | 0 | 147 | 0 | 0 |
| BGZ2 All-Intra 15fps crf28 | 4.54 MB | 0.409 | 0.257 | 1.16% | 0.15% | 58.5 | 16.8 | 0 | 147 | 0 | 0 |
| `<video>` 960×540 15fps（`video_960_15`） | 3.4 MB | 0.406 | 0.254 | 1.20% | 0.14% | 60.0 | 16.8 | 0 | — | 0 | 0 |
| BGZ 960×540 10fps（`pack_960_10`，现状推荐） | 5.1 MB | 0.336 | 0.184 | 1.06% | 0.12% | 59.9 | 16.7 | 0 | 100 | 0 | 0 |

解读：
- 搬进 Worker 后，renderer task 从主线程原型的 **4.59%** 降到 **1.17%**（-74%），整机 CPU 从 0.460 降到 0.403；满足计划 §6.3 的 `<2%` 与 `≤0.45 核`。
- 15fps GOP 与同规格 `<video>` 基本持平（0.403 vs 0.406），但**完全脱离媒体管线与媒体时钟**，且无音轨。
- 10fps GOP（0.340 / 3.56 MB）相对 BGZ 10fps（0.336 / 5.1 MB）：**CPU 持平**（差 0.004 核，在波动内），**体积减少 30%**，同样满足 `≤0.36 核`。
- All-Intra 均为 CPU 最高档（0.409~0.439），叠加体积/画质劣势，排除出默认档。
- `drawn=146~147`（理论 150）为 10s 窗口首尾边界帧，非丢帧；`missed=0 / resets=0 / long50=0`。

### 3.1 多轮交错与轮数充分性（5 轮，关键 5 用例）

按计划 §6.2 的交错打乱方式（`random.seed(r*7)`）跑 5 轮，每轮独立启动 Chrome、2.5s 预热 + 10s 窗口；数字为整机 CPU（核）：

| 用例 | R1 | R2 | R3 | R4 | R5 | 中位数 | 标准差 | 95% CI |
|---|---|---|---|---|---|---|---|---|
| `blank` | 0.154 | 0.185 | 0.137 | 0.136 | 0.110 | 0.137 | 0.028 | ±0.032 |
| `gop15_crf23`（15fps） | 0.408 | 0.336 | 0.404 | 0.380 | 0.371 | **0.380** | 0.029 | ±0.033 |
| `gop15_crf23_10fps` | 0.325 | 0.328 | 0.347 | 0.359 | 0.308 | **0.328** | 0.020 | ±0.023 |
| `video_960_15`（`<video>`） | 0.434 | 0.412 | 0.434 | 0.386 | 0.421 | 0.421 | 0.020 | ±0.023 |
| `pack_960_10`（BGZ） | 0.315 | 0.333 | 0.340 | 0.336 | 0.360 | 0.336 | 0.016 | ±0.019 |

task 占比 5 轮中位数：`blank` 1.09%、`gop15_crf23` 1.13%、`gop15_crf23_10fps` 1.11%、`video_960_15` 1.18%、`pack_960_10` 1.05%；全部 `p95 ≤ 16.8 ms`、`long50 = 0`、`missed = 0`、`resets = 0`。

**同轮配对差**（消除机器负载漂移，单位核）：

| 对比 | 5 轮差值 | 中位数 | 均值 ± 95% CI | 配对 t | 判定 |
|---|---|---|---|---|---|
| GOP 15fps − `<video>` 15fps | `-0.026, -0.076, -0.030, -0.006, -0.050` | **-0.030** | -0.038 ± 0.031 | 3.17 | 5 轮达 95% 显著：GOP 15fps 确实省 ~0.03 核 |
| GOP 10fps − BGZ 10fps | `+0.010, -0.005, +0.007, +0.023, -0.052` | +0.007 | -0.003 ± 0.033 | 0.26 | 无统计差异，**CPU 持平** |
| GOP 15fps − GOP 10fps | `+0.083, +0.008, +0.057, +0.021, +0.063` | +0.057 | +0.046 ± 0.036 | 3.35 | 降帧率确实省 CPU |

**收敛（前 k 轮配对差中位数）**：

| k | GOP15 中位数 | GOP10 中位数 | GOP15 − video | GOP10 − pack |
|---|---|---|---|---|
| 1 | 0.408 | 0.325 | -0.026 | +0.010 |
| 2 | 0.372 | 0.327 | -0.051 | +0.003 |
| 3 | 0.404 | 0.328 | -0.030 | +0.007 |
| 4 | 0.392 | 0.338 | -0.028 | +0.008 |
| 5 | 0.380 | 0.328 | -0.030 | +0.007 |

**「还要几轮」的答案（基于实测噪声，而非经验值）**：
- **3 轮**：中位数已稳定（k=3→5 配对差中位数仅变 0.000–0.001 核），足以判定「是否 ≤ 阈值」「是否不劣于 BGZ」，即计划 §6.2 的 3 轮对验收阈值够用。
- **5 轮**：才能对 0.03 核量级的细差下统计结论。GOP15 vs `<video>` 的 3 轮配对 t=2.82 < 临界值 4.303（不显著），5 轮 t=3.17 > 2.776（显著）。**正式对外写「优于 `<video>`」建议 5 轮。**
- **无需更多轮**：GOP10 vs BGZ10 的配对差在 5 轮内均值 -0.003、t=0.26，即便加到 10 轮也只会继续落在噪声内；准确结论是「CPU 持平，体积少 30%」，不是「CPU 更优」。
- 若换到目标 Robot 镜像，噪声水平可能不同，需先跑 3 轮测出该机 `sd`，再按 `n ≈ (t·sd / 期望可分辨差值)²` 估算（本机配对差 sd≈0.027，分辨 0.03 核需 5 轮）。

> 局限性：10s 窗口不跨 12.93s 循环边界（循环接缝由 §4 的 194+10 帧场景验证）；正式 P4 仍需在 `cases.js` 补接缝采集并用生产版 `BgVideo` 按 §6.2 复测 3–5 轮。

---

## 4. 循环语义实测（Chrome 150）

| 场景 | 输出帧数 | error / throw | 末帧 timestamp |
|---|---|---|---|
| 喂 30 帧 → `flush()` → 重喂 0..4（timestamp 回绕 0） | 35 | 0 / 0 | `0..266667` |
| 喂 30 帧 → **不 flush** → 重喂 0..4（timestamp 回绕 0） | 35 | 0 / 0 | `0..266667` |
| 喂 30 帧 → 不 flush → 重喂 30..34（timestamp 连续） | 35 | 0 / 0 | `2000000..2266667` |
| 完整一轮 194 帧 → **不 flush** → 下一轮 0..9 | **204** | 0 / 0 | `333333..600000` |
| All-Intra 从 AU 20 跳喂 5 帧 | 5 | 0 / 0 | `1333333..1600000` |

结论：**GOP 循环无需 `flush()`，也无需双解码器**；IDR 自带参考帧重置。计划 §4.3 / §8 据此删除了双解码器与「flush 空洞」风险项。

---

## 5. 选定默认档与进入 P2 的判据

| 决策项 | 结论 |
|---|---|
| 默认档 | **GOP，`crf=23`，`gop=15`，15fps**（3.90 MB / SSIM 0.9798 / 5 轮中位数 0.380 核 / task 1.13%）；若需进一步省 CPU 用同源 10fps 档（3.56 MB / 0.328 核 / task 1.11%） |
| All-Intra | 降为随机访问备档，不作为默认 |
| 容器 codec | `avc1.4D401F`（SPS 跳过 1 字节 NAL 头取 3 字节） |
| 运行时循环 | 单 `VideoDecoder`，`fed` 全局单调 timestamp + `outSeq % n`，无 flush / 无双解码器 |
| P1 关卡 | ✅ 全部达标，进入 P2 `bgpack/pack_h264.py` |

未决项：① 目标 Robot 镜像 Chrome 的 P0 探测；② P4 按 §6.2 跑 3 轮交错并取得正式基线；③ `cases.js` 补循环接缝采集；④ 生产级 `BgVideo` 的 `speed` / `paused` / `resize` / `backing=source` / 错误回退边界测试。

---

## 6. 复现

```bash
# 生成 gop15_crf23
ffmpeg -v error -y -ss 0 -i assets/bg.mp4 -t 13.0 -an \
  -vf "fps=15,scale=960:540:flags=lanczos" \
  -c:v libx264 -preset slow -profile:v main -pix_fmt yuv420p \
  -crf 23 -g 15 -keyint_min 15 -sc_threshold 0 -bf 0 \
  -x264-params "aud=1:open-gop=0" -refs 1 -threads 4 -fflags +bitexact \
  -f h264 /tmp/bgz2_verify/gop15_crf23.h264

# 画质
ffmpeg -hide_banner -i assets/bg.mp4 -i /tmp/bgz2_verify/gop15_crf23.h264 \
  -filter_complex "[0:v]fps=15,scale=960:540:flags=lanczos,format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]ssim" \
  -f null - 2>&1 | grep SSIM

# 临时验证脚本（未合入仓库）
node /tmp/p0_verify.mjs
node /tmp/wc_loop_verify.mjs
node /tmp/bgz2_verify/cpu_bench.mjs
```
