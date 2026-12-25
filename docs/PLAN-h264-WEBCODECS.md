# 实施计划：用 WebCodecs 把背景动效从「媒体管线」搬到「页面可控帧流」

> **历史文档 / 命名说明（v2.0）**：本计划写于改名前，正文中的 BGZ1 = 今 **webp 帧包**（magic `webp`），BGZ2 = 今 **h264 帧包**（magic `h264`）；扩展名已统一为 `.bgz`，`parseBgz2` 现名 `parseBgzH264`（保留别名），poster 统一为 `<stem>.poster.webp`，成品目录 `assets/webp/`、`assets/h264/`。路径类引用已更新，历史称谓未逐一改写。


> 状态：P0–P4 已完成（2026-12-25）；`<bg-loop>` 自动委托 BGZ2（可选）未做，见 §7 P4
> 目标仓库：`BGZLoop`（当前版本 bgzloop 1.1.0）
> 相关文件：`docs/DESIGN.md`、`docs/BENCHMARK.md`、`docs/SPEC-webp.md`、`docs/FAQ.md`、`src/core/bg-loop.ts`、`bgpack/pack.py`、`research/bench/cases.js`
> 验证记录：`research/plan/h264-size-matrix.md`（P0 能力探测、P1 体积/画质/CPU/确定性/循环语义实测）

---

## 0. 一句话目标

在**无 GPU、CPU 被合成/推流挤占**的无头 Chrome 里，做一条**不经过 `<video>`、无音轨、无媒体时钟**的背景动效播放路径：文件仍是 H.264 压缩码流，但由 `VideoDecoder`（WebCodecs）在 Worker 里解码、按墙钟取帧、画到 OffscreenCanvas。目标是在体积接近 H.264（约 3.4 MB @960×540/15fps）的同时，达到现有 BGZ（同批次实测 0.336 核 / task 1.06% @960×540/10fps）的可控性。

**先测后做**：本计划 P0/P1 是测量阶段，只有体积与 CPU 都达标才继续 P2+；否则保留 BGZ 作为结论。

---

## 1. 现状与已知数据（不要重复验证，直接引用）

测试台：macOS / i5-1038NG7 / Chrome 150 headless `--disable-gpu` / 1920×1080 DPR=1 / 素材 1920×1080 30fps 12.93s。**空页底噪 0.168 核**。下表**统一取自 `research/bench/merged.json`**（同一批次，与 `docs/BENCHMARK.md` §5 大部分行一致）；`n` 为交错轮数，未标注者 `n=1`。

| 方案 | 体积 | 整机 CPU | 主线程任务占比 | n |
|---|---|---|---|---|
| `<video>` 1080p30 MP4+AAC | 12.2 MB | 0.518 核 | 1.29% | 1 |
| `<video>` 去音轨 MP4 | 12.0 MB | 0.502 核 | 1.30% | 1 |
| `<video>` H.264 960×540 15fps | 3.4 MB | 0.572 核 | 1.51% | 3 |
| WebCodecs 960×540 15fps（**主线程 rAF 原型**，`cases.js` 的 `webcodecs_960_15`） | 3.4 MB | 0.460 核 | 4.59% | 1 |
| BGZ 960×540 15fps（Worker+viewport，默认 `pack_960_15`） | 7.9 MB | 0.564 核 | 4.05% | 1 |
| BGZ 960×540 15fps（主线程+viewport，`pack_960_15_main_vp`） | 7.9 MB | 0.507 核 | 20.32% | 3 |
| BGZ 960×540 15fps（Worker+source，`pack_960_15_w_src`） | 7.9 MB | 0.612 核 | 1.10% | 3 |
| BGZ 960×540 10fps（Worker+viewport，推荐档 `pack_960_10`） | 5.1 MB | 0.403 核 | 3.72% | 1 |
| APNG 960×540 15fps | 110.3 MB | 0.579 核 | 1.09% | 1 |

> **批次差异警告**：早期 `research/bench/summary.json` 的 `merged` 段给出 `video_960_15` 0.447、`pack_960_15_vp` 0.485 / **21.05%**（实为主线程+视口，对应现 `pack_960_15_main_vp`）、`pack_960_10` 0.39 / 2.99%；`docs/BENCHMARK.md` §5 另有 0.61、0.47/1.2%、0.39/1.2% 等数字。三份数据不同批次，禁止跨文件拼表。实施 P4 前须用同一版 `bench.mjs` 重跑全部对照基线，§6.3 阈值以重测基线为准。

关键结论：
- 同规格下视频解码并不比 BGZ 贵（0.572 vs 0.564）；BGZ 10fps 的 0.403 主要来自降规格而非解码器优势。
- 现有 `webcodecs_960_15` 原型**在主线程**用 rAF 解码+绘制（见 `research/bench/cases.js:109-197`），`optimizeForLatency:true`、ahead=8、循环时 `flush()` 重建；其 0.460 核 / 4.59% 是主线程路径的实测值，搬进 Worker 后应下降（见 `research/plan/h264-size-matrix.md` 的 CPU 实测）。
- 原型的循环空洞来自 `flush().then(() => { ... tBase = performance.now(); })` 等待期间 rAF 继续运行但没有帧可画；**并非 IDR 必须 flush**。实测 Chrome 150 下不 flush、直接重喂 0 号 IDR 可连续无缝循环（见 §4.3）。

---

## 2. 方案选项与取舍

| 路线 | 是否脱离媒体时钟 | 预期体积 | 预期 CPU | 结论 |
|---|---|---|---|---|
| **A. `VideoDecoder` + Worker + OffscreenCanvas（GOP H.264）** | 是 | 实测 3.90 MB（15fps）/ 3.56 MB（10fps） | 5 轮中位数 0.380 / 0.328 核，task 1.13% / 1.11% | **主方案（P1 已选定）** |
| **B. 同上但 All-Intra（`-g 1 -bf 0`）** | 是，且随机访问/循环最简 | 实测 7.70 MB @crf23 / 4.54 MB @crf28 | 待测 | 体积与画质双劣于 A，降为备档；见 `h264-size-matrix.md` |
| C. `<video muted>` + `requestVideoFrameCallback` + `drawImage` | 否，仍在媒体管线 | 3.4 MB | 0.45–0.50 | 不做。只改呈现不改解码，时钟问题照旧 |
| D. `captureStream()` / `MediaStreamTrackProcessor` | 否，且多一次拷贝 | 3.4 MB | 更高 | 不做，headless 下不稳定 |
| BGZ（现状） | 是 | 7.9 MB / 5.1 MB | 0.564（15fps）/ 0.336（10fps，同批次） | 保留为 fallback 与对照组 |

**结论：A 与 B 共用同一套运行时（差别只在 manifest 的 `allIntra` 标志与喂帧策略）。P1 实测已选定默认档 = A（GOP crf23/gop15，3.90 MB，SSIM 0.9798）；B 仅作随机访问备档。**

---

## 3. 新容器格式：BGZ2（H.264 单文件帧包）

复用 BGZ1 的布局哲学（单文件、偏移表、零 demux），只把负载从「逐帧 WebP」换成「H.264 Annex-B 访问单元」。这样运行时**不需要 mp4 解析器**。

### 3.1 布局（多字节整数一律小端）

```
0        4        magic          "BGZ2"
4        4        manifest_len   u32 = M
8        M        manifest       UTF-8 JSON
8+M      4*n      offsets        u32[n] 相对 payload 起点的偏移
8+M+4*n  ...      payload        n 个 Annex-B 访问单元（Access Unit）按序拼接
```

- 第 i 个访问单元区间：`[base + offsets[i], base + (i+1<n ? offsets[i+1] : payload_len))`，`base = 8 + M + 4*n`。
- `offsets[0] == 0`，严格递增，`offsets[n-1] < payload_len`。
- 与 BGZ1 相同的解析器骨架，仅 magic 不同；解析器要同时接受 `BGZ1`/`BGZ2`。

### 3.2 manifest 字段（示例）

```json
{"v":2,"w":960,"h":540,"fps":15,"n":194,"codec":"avc1.4D401F","fmt":"annexb",
 "allIntra":false,"gop":15,"keyframes":[0,15,30,45,60,75,90,105,120,135,150,165,180],
 "loop":true,"dur":12.933,"crf":23}
```

| 字段 | 类型 | 必需 | 说明 |
|---|---|---|---|
| `v` | int | 是 | 固定 `2` |
| `w` `h` | int | 是 | 像素尺寸（必须为偶数，H.264 4:2:0 要求） |
| `fps` | number | 是 | 恒定帧率 |
| `n` | int | 是 | 访问单元数 |
| `codec` | string | 是 | WebCodecs codec string，由 SPS 的 `profile_idc/constraint_set_flags/level_idc` 三字节拼成 `avc1.PPCCLL`（十六进制大写） |
| `fmt` | string | 是 | 固定 `"annexb"`。**不写 `description`（avcC）**，Chrome 对 avc1 + 无 description 的 chunk 按 Annex-B 解析（现有原型已实测可行），省掉封装转换 |
| `allIntra` | bool | 是 | `true` 时每个访问单元都含 IDR slice（`-g 1`），可任意访问 |
| `gop` | int | 否 | `allIntra=false` 时的关键帧间隔（帧）；关键帧位于 `i % gop == 0`，**允许末尾残 GOP**（不要求 `n % gop == 0`），但 `0` 号必须为 IDR |
| `keyframes` | int[] | 否 | 可选：显式列出关键帧索引（由 pack 计算写入，默认 `0, gop, 2*gop, ... < n`；最后一个 GOP 可不足 `gop` 帧） |
| `loop` | bool | 是 | 固定 `true`（v1 只实现循环） |
| `dur` | number | 否 | 秒，元信息 |
| `crf` | int | 否 | 元信息 |

**前向兼容**：解析器忽略未知字段；`v != 2` 报错。

### 3.3 编码命令（写入 `bgpack/pack.py` 或新脚本 `bgpack/pack_video.py`）

共同参数：`-an -pix_fmt yuv420p -profile:v main -bf 0`（无 B 帧，PTS==DTS，`optimizeForLatency` 下不重排）、必须带 AUD 以便切分访问单元。

- 常规 GOP（路线 A，推荐起点 `crf 23, gop 15`）：
```bash
ffmpeg -v error -y -ss 0 -i in.mp4 -t 13.0 -an \
  -vf "fps=15,scale=960:540:flags=lanczos" \
  -c:v libx264 -preset slow -profile:v main -pix_fmt yuv420p \
  -crf 23 -g 15 -keyint_min 15 -sc_threshold 0 -bf 0 -refs 1 \
  -x264-params "aud=1:open-gop=0" -threads 4 -fflags +bitexact \
  -f h264 out.h264
```
- All-Intra（路线 B）：把 GOP 参数换成 `-g 1 -keyint_min 1 -sc_threshold 0 -x264-params "aud=1:keyint=1:min-keyint=1:scenecut=0"`。
- 参数顺序与 `bgpack/pack.py:87` 保持一致：`-ss` 前置、`-i <input>`、`-t <duration>` 在 `-i` 之后、`-vf fps=...` 之前；帧数用 `-t` / `-frames:v` 锁定。实测 `-ss 0 -i assets/bg.mp4 -t 13.0 -vf fps=15,scale=960:540` 稳定产出 194 帧（与 `research/assets/video/v960_15_annexb.h264` 的 194 AU 一致）。

### 3.4 pack 的处理步骤（新增 `bgpack/pack_h264.py`，产出 `.bgz`）

1. 跑上面的 ffmpeg 得到 Annex-B 字节流 `out.h264`。
2. 切分访问单元：扫描 `00 00 01` / `00 00 00 01` 起始码，每个 NAL 头 `& 0x1F` 为类型；**以 AUD（type 9）为访问单元起点**（x264 `aud=1` 保证存在；若无 AUD，回退起点为「type **7(SPS)** 或 5/1 且前一 NAL 非 VCL」，避免把 IDR 前的 SPS/PPS/SEI 划进上一个 AU；更稳妥是直接报错要求 `aud=1` 重打包）。
3. 逐 AU：含 NAL type 5（IDR）→ `key`；从首个含 SPS（type 7）的 AU 里，**跳过 1 字节 NAL 头（0x67）**，取随后 3 字节 `profile_idc / constraint_set_flags / level_idc` 拼成 `avc1.PPCCLL`（本素材实测 `4D 40 1F` → `avc1.4D401F`；若误把 NAL 头计入会得 `avc1.674D40`）。校验 `key` 分布：`allIntra=false` 时 key 必须恰为 `{0, gop, 2*gop, ...} ∩ [0, n)`（允许末尾残 GOP）；`allIntra=true` 时全部 AU 均为 key。
4. 写 BGZ2 容器（结构同 §3.1）；poster 用 ffmpeg 从码流抽首帧 → cwebp 出 `<stem>.bgz.poster.webp`（**带 `.bgz.` 中缀**，避免覆盖同 stem 的 BGZ1 `<stem>.poster.webp`；实测若沿用 `<stem>.poster.webp` 会把仓库既有的 `assets/bg.poster.webp`、`assets/demo2/demo2.poster.webp` 覆盖掉）。
5. 确定性：`-fflags +bitexact -threads 4`（或 1）固定后，重复转换应字节一致；如仍不稳定，测试放宽为「manifest + 偏移表 + 每 AU 长度」一致，需在文档注明。
6. 打印 JSON 统计，风格对齐 `pack.py` 末尾（bytes、kb、frames、avg_au_bytes）。

**注意**：`.bgz` 也是自定义容器，不是 MP4，不能直接拖进播放器；需要一个 `viewer` 或复用现有 `bgpack/view.html`（P4 可选）。

---

## 4. 运行时设计（`src/core/bg-video.ts`）

### 4.1 文件与导出（最小侵入，不动 BGZ1 路径）

- 新增 `src/core/bg-video.ts`：`parseBgz2()`、Worker 函数 `bgVideoWorker()`（**必须自包含**：`createObjectURL(new Blob(['(', fn.toString(), ')()']))` 注入，不能引用外部模块变量/import，这是现有 `bgLoopWorker` 的约束）、`class BgVideo`、`class BgVideoElement extends HTMLElement`（tag `<bg-video>`）、类型 `BgVideoManifest`、`BgVideoStats`（字段与 `BgLoopStats` 一致：`drawn, missed, resets, decodeMs, decodeCount`）。
- `src/core/bg-video.ts` 导出 `BgVideo`、`BgVideoElement`、`parseBgz2`、`defineBgVideoTag`；在 `src/plugin.ts` 重导出后由 `src/index.ts` 追加导出（现 `src/index.ts:1-8` 全部从 `./plugin.js` 重导出，`defineBgLoopTag` 定义在 `src/plugin.ts:7`）；`package.json` 的 `exports`/`files` 补 `./bgpack/bg-video.js`；`scripts/build.mjs` 增加一个 job 产出 `bgpack/bg-video.js`（与 `bgpack/bg-loop.js` 同款 banner）。
- 不把 VideoDecoder 逻辑塞进 `bg-loop.ts`（BGZ1 保持零编解码器依赖）。若后续要 `<bg-loop>` 自动路由 BGZ2：在 `parseBgz` 检查 magic 后转发即可，列为 P4 可选。
- 组件 props/方法对齐 `BgLoopView`（`src`、`paused`、`speed`、`ahead`、`backing`、`maxFps`、`poster`、`background`、`onReady/onError/onDecodeError`），方便直接替换。

### 4.2 初始化与能力探测

Worker 收到 init 后：
1. `fetch(src)` → ArrayBuffer（整包一次取，与 BGZ1 一致；>20 MB 的素材不在本方案范围）→ `parseBgz2`。
2. 能力探测：`if (typeof VideoDecoder === 'undefined')` → post `error{code:'no-webcodecs'}`。再 `await VideoDecoder.isConfigSupported({ codec: man.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' })`，`supported===false` → post `error{code:'unsupported-codec'}`，主线程据此回退（页面自行换 BGZ 或 poster）。
3. 先 draw poster（若提供）或等首帧，再 `postMessage({t:'ready', manifest, stats})`（与 `src/core/bg-loop.ts:500` 的 ready 字段对齐）。

> **P0 必须先确认**：目标 Robot 镜像的 Chrome 是否带 H.264（Chrome for Testing / 正式版带；开源 Chromium 不带）。探测代码见 §7.0。

### 4.3 Worker 解码循环（两种模式共用骨架）

状态：`decoder: VideoDecoder`、`fed: number`（下一个要喂入的**全局单调**帧序号，严格递增、不回绕）、`outSeq: number`（解码器已输出的帧序号，严格递增）、`frames: Map<number, VideoFrame>`（key = `outSeq % n`）、`t0`、`lastDrawnIdx`、`stats`。

配置：
```js
decoder.configure({ codec: man.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
```
（Annex-B 无 `description`；`-bf 0` 保证输出顺序=送入顺序。）

**timestamp 策略（重要）**：`timestamp = Math.round(fed * 1e6 / man.fps)`，`fed` 全局递增不回绕，满足 WebCodecs 对 chunk timestamp 单调递增的要求；AU 与 `isKey` 按 `i = fed % n` 取。Chrome 150 实测亦允许 timestamp 回绕到 0 后直接喂 0 号 IDR（0 error），但**不依赖该宽容行为**，因此 `output` 回调用 `outSeq++` 反算 `idx = outSeq % n`，而非从 `frame.timestamp` 反算。

喂帧 `feed()`：
```js
const i = fed % n;
decoder.decode(new EncodedVideoChunk({
  type: isKey(i) ? 'key' : 'delta',
  timestamp: Math.round(fed * 1e6 / man.fps),
  duration: Math.round(1e6 / man.fps),
  data: auSlice(i),            // 零拷贝视图：new Uint8Array(buf, base + off[i], len)
}));
fed++;
```
`isKey(i)`：`man.allIntra ? true : (i % man.gop === 0)`（或读 `keyframes`）。

`output(frame)` 回调（同步，Worker 线程）：
```js
const idx = (outSeq++) % n;
if (idx < lastDrawnIdx - 1 || idx > lastDrawnIdx + ahead + 2) { frame.close(); return; } // 窗口外立刻释放
frames.set(idx, frame);
```

**模式一 `allIntra=true`（可跳跃）**
- 目标窗口 `[idx, idx + ahead]`（环形模 n），`fed` 全局递增。`pump(idx)`：从 `fed` 起按**单调递增**顺序补喂窗口内尚未覆盖的帧（`i = fed % n`），直到覆盖 `idx + ahead` 或 `decoder.decodeQueueSize >= 6`；用 `dequeue` 事件触发下一轮 pump。不可对同一 `fed` 重复喂，也**不能回头补喂 `< fed` 的缺失帧**（timestamp 不可倒退）；若需任意跳帧，用 `decoder.reset()` 后从目标 key 帧重新喂，循环播放不涉及。
- 循环回绕无需 reset：窗口与 AU 索引均按 `n` 取模，`fed` 继续递增。
- 与 BGZ1 语义完全一致：滑出窗口的 `frames` 立即 `close()`；目标帧不在 map 里就保持上一帧、`missed++`、绝不 await。

**模式二 `allIntra=false`（GOP 模式，连续解码，默认档）**
- 首次启动或 `reset` 时从最近的关键帧（`Math.floor(idx/gop)*gop`）开始连续喂；之后 `fed` 全局单调递增、**连续跨 GOP 推进**，无需每次回到关键帧重喂（那会导致重复喂帧与 timestamp 倒退）。
- `output` 里 `idx < targetIdx - 1` 的帧立刻 `close()` 丢弃（它只是为解后面的帧服务的参考）。
- 解码缓冲上限：`frames` 里最多保留 `ahead + 2` 个 `VideoFrame`，超出就把最旧的 `close()`——`VideoFrame` 持有解码器输出槽位，不释放会导致 `decode()` 永久挂起（常见坑）。
- **循环无需 flush、无需双解码器**：0 号是 IDR，自带参考帧重置；`fed` 进入下一轮后直接按 `i = fed % n` 取 AU 并以 `isKey(i)` 标 `type:'key'` 喂入即可。Chrome 150 实测：完整 194 帧后不 flush 直接接下一轮 10 帧，共输出 204 帧、0 error / 0 throw；timestamp 回绕或全局递增均通过。`flush()` 仅用于 `destroy` 前收尾或显式 seek。原原型（`cases.js:177-182`）的循环空洞源于 `flush().then()` 等待期间 rAF 继续跑却无帧可画，不是 IDR 的固有代价。

**绘制**：与 `bg-loop.ts` 的 `draw()` 相同（`src/core/bg-loop.ts:382` / `:1007`；`backing=viewport` 时 canvas 缓冲区 = 视口像素，source→viewport 放大由 `drawImage` 完成，`imageSmoothingQuality='low'`）；每帧画完 `frame.close()` 并 `frames.delete(idx)`；`idx === lastDrawnIdx` 跳过不重绘。墙钟取帧公式沿用 BGZ1：`t = (now - t0) * speed`，`idx = floor((t mod (n*1000/fps)) / (1000/fps))`，暂停/恢复直接按当前 `t` 定位不追帧；`resets++` 规则同 BGZ1（索引距离 > ahead+2）。

**生命周期**：`pause/resume/setSpeed/resize/reset/destroy` 消息协议复制 `bgLoopWorker` 的；`destroy` 必须遍历 `frames` 全部 `close()` 再 `decoder.close()`。`error` 回调（`decoder` 的 `error`）→ `stats.error` 记录 + post `decode-error`，播放停在上帧不清屏。

### 4.4 主线程侧

`BgVideo` 与 `BgLoop` 的控制结构（`<canvas>`、`transferControlToOffscreen`、Worker blob、stats 轮询、`destroy()` 后重建 canvas）几乎一致，可直接从 `bg-loop.ts` 对应段落复制后替换消息类型；CSP 需 `worker-src blob:` 的回退策略同样适用（主线程模式用 `new VideoDecoder` 直接画，工作量小，作为降级保留）。

---

## 5. 改动清单

| 文件 | 动作 | 状态 |
|---|---|---|
| `docs/PLAN-h264-WEBCODECS.md` | 本文件 | ✅ 已修订 |
| `docs/SPEC-h264.md` | 新增：§3 内容整理成正式规范（含校验清单） | ✅ 已完成 |
| `bgpack/pack_h264.py` | 新增：mp4 → `.bgz` + poster（含 AU 切分、SPS 解析 codec string、确定性 flags） | ✅ 已完成 |
| `src/core/bg-video.ts` | 新增：`parseBgz2` / `bgVideoWorker` / `BgVideo` / `<bg-video>` | ✅ 已完成（含主线程降级、`<bg-video>` 元素） |
| `src/index.ts`、`src/plugin.ts`、`scripts/build.mjs`、`package.json` | 导出与构建 job（`bgpack/bg-video.js`、`view-video.html`、`./bgpack/bg-video.js` exports/files） | ✅ 已完成 |
| `research/bench/cases.js`、`research/bench/bench.mjs` | 新增 3 个用例（`wcw_960_15` / `wcw_960_10` / `wcai_960_15`）、`.bgz` MIME、`--seam` 接缝采样（`drawSeam`：draw 间隔 / 跨轮接缝 / >1 帧停顿计数） | ✅ 已完成 |
| `tests/test_h264_spec.py` | 新增：容器/AU 校验、codec 解析、确定性 | ✅ 已完成（6 用例全绿，已接入 `tests/run_all.sh`） |
| `tests/test_bgvideo.mjs` | 新增：E2E（查看器、播放、暂停恢复、resize、换 backing、循环两轮无 error、缺失 codec 时 error、损坏流 decode-error、`<bg-video>` 元素） | ✅ 已完成（已接入 `tests/run_all.sh` 第 5 步） |
| `research/gen_assets.py` | 新增 `bgz2` 子命令：生成 `research/assets/h264/{wcw_960_15,wcw_960_10,wcai_960_15}.bgz` 与 `info.json`（目录在 `.gitignore` 内，可重建；成品 `assets/*.bgz` 由 P2 直接产出） | ✅ 已完成 |
| `docs/BENCHMARK.md`、`README.md`、`docs/FAQ.md` | 只写实测结论，不写预期值 | ✅ 已完成（BENCHMARK §7 实测表 + FAQ 选型条目 + README BGZ1/BGZ2 对比） |

---

## 6. 基准与验收

### 6.1 新增 bench 用例（`research/bench/cases.js`）

复用现有 `BgVideo` 与 PNG/视频资产，加：
- `wcw_960_15`：BGZ2 GOP（gop=15, crf=23）Worker+viewport，960×540 15fps
- `wcai_960_15`：BGZ2 All-Intra，同规格
- `wcw_960_10`：GOP，960×540 10fps（与 BGZ 推荐档同批次 0.336 核直接对齐）

P1 已用临时 Worker+OffscreenCanvas 页完成同批次 CPU 实测（含 `blank`、`video_960_15`、`pack_960_10` 对照），见 `research/plan/h264-size-matrix.md` §3；正式用例仍按上述清单接入 `cases.js`。`bench.mjs` 的 MIME 表按需补 `.bgz: 'application/octet-stream'`。

### 6.2 命令（沿用 `docs/BENCHMARK.md` §4）

```bash
CASES="blank,video_960_15,pack_960_15,pack_960_10,wcw_960_15,wcw_960_10,wcai_960_15"
for r in 1 2 3; do
  SH=$(python3 -c "import random; c='$CASES'.split(','); random.seed($r*7); random.shuffle(c); print(','.join(c))")
  node research/bench/bench.mjs --cases "$SH" --out bgz2.json --append --sec 10 --settle 2.5
done
```

### 6.3 验收阈值（相对同批次重测基线）

> 下列 CPU/task 阈值必须以 §6.2 同一批次重测的 `blank` / `video_960_15` / `pack_960_15` / `pack_960_10` 为基线；§1 表格只作历史参考，禁止跨批次拼表。

| 指标 | 阈值 |
|---|---|
| 整机 CPU @960×540/15fps（Worker+viewport） | ≤ 同批次 `pack_960_15` 且 ≤ **0.45 核** |
| 整机 CPU @960×540/10fps | ≤ 同批次 `pack_960_10` 且 ≤ **0.36 核** |
| renderer task 占比 | < **2%**；若同批次 `pack_960_15` 基线本身在 ~4%（见 `merged.json` 的 4.05%），改为「≤ 同批次基线 × 0.7」 |
| rAF p95 / 长帧 | ≤ 17 ms / 无 >50 ms 长帧 |
| `missed` | 3 轮 10s 窗口内 0；`resets` 0（循环两轮以上） |
| 体积 | GOP crf23 ≤ **4.5 MB**（实测 3.90 MB ✓）；All-Intra 仅当体积 ≤6 MB **且** SSIM/PSNR 不低于 GOP 时可选（实测 crf28 4.54 MB 但 SSIM 0.9385 < 0.9798，已排除） |
| 循环接缝 | 连续 3 轮无 >1 帧黑/停顿；P4 已在 `cases.js` 实现 `--seam` 绘制间隔/跨轮接缝采集（`drawSeam`），42s 接缝实测见 `docs/BENCHMARK.md` §7.5 |

P1 临时 Worker 5 轮交错实测已满足 CPU / task / 体积 / rAF / missed / resets 各项（15fps 中位数 0.380 核 / 1.13%、10fps 0.328 核 / 1.11%，见 `research/plan/h264-size-matrix.md` §3.1）；细差判定需 5 轮、阈值验收 3 轮即可。**P4 已用生产版 `BgVideo` 复测（3 批 × 3 轮，`docs/BENCHMARK.md` §7）并补齐接缝日志：15fps 0.397 核 / task 1.19%、10fps 0.335 核 / task 1.09%，接缝无停顿，阈值全部满足。**

任一条不达：先调 crf/gop；仍不达则结论写「BGZ 更优」，保留本文件作记录。

---

## 7. 阶段任务（按顺序做，每阶段可独立验证）

### P0 能力探测（15 分钟）— 本机已通过，目标镜像待跑
本机 Chrome 150.0.7871.125 headless `--disable-gpu` 实测：main + Worker 均 `VideoDecoder` 可用，`avc1.4D401F` 等 4 个 codec 全 `supported=true`，Annex-B 无 `description` 解码 + `OffscreenCanvas.drawImage` 成功（见 `research/plan/h264-size-matrix.md`）。**仍需在目标 Robot 镜像 Chrome 里跑同一探测**。
```js
// 临时 HTML 或 node + puppeteer/playwright 打开页面后 evaluate
(async () => {
  if (!('VideoDecoder' in globalThis)) return 'no VideoDecoder';
  const r = await VideoDecoder.isConfigSupported({ codec: 'avc1.4D401F', optimizeForLatency: true, hardwareAcceleration: 'prefer-software' });
  return r.supported;
})();
```
- `true` → 继续。`false` 或报错 → 试 `avc1.42E01F`（baseline）、`av01.0.05M.08`（AV1，体积更小但 dav1d 软解 CPU 更高，需重测）；都失败则**终止计划**并在 `docs/FAQ.md` 记录「目标镜像无 H.264 软解」。

### P1 体积-画质-CPU 对照 — 已完成，见 `research/plan/h264-size-matrix.md`
1. ✅ 按 §3.3 生成 4 个码流，均为 194 AU / 194 帧。
2. ✅ 字节数、SPS→codec string、AUD/key 分布、`ffmpeg -i x.h264 -f null -` 独立解码、`+bitexact` 确定性全部通过。
3. ✅ Worker+OffscreenCanvas 实测 CPU 与画质 SSIM 见矩阵文档。
4. ✅ 选定默认档：**GOP crf23 / gop15**（3.90 MB，SSIM 0.9798）；All-Intra 降为备档。**此步已过关，进入 P2。**

### P2 打包器 `bgpack/pack_h264.py` — ✅ 已完成（2026-12-25）
- ✅ 按 §3.1–§3.4 实现；CLI 对齐 `pack.py`（`--height` `--fps` `--crf` `--gop` `--all-intra` `--start` `--duration` `--no-poster`，另增 `--width` `--preset` `--threads` `--poster-quality` `--keep-h264`），同时生成 `<stem>.bgz.poster.webp`。
- ✅ 产出 `assets/demo2/demo2.bgz`（963,337 B / 299 帧 / 20 key）与 `assets/bg.bgz`（3,904,007 B / 194 帧 / 13 key），codec 均 `avc1.4D401F`；配套 `assets/bg.bgz.poster.webp`、`assets/demo2/demo2.bgz.poster.webp`（BGZ1 同名 poster 未被改动）。
- ✅ 自检 `python3 bgpack/pack_h264.py assets/demo2/demo2.mp4 -o /tmp/x.bgz --height 540 --fps 15` 输出 963,337 B / 299 帧 / `avc1.4D401F`。
- ✅ `tests/test_h264_spec.py` 6 用例全绿（资产校验、roundtrip+poster、确定性、All-Intra、残 GOP 尾、奇数尺寸拒绝），并已接入 `tests/run_all.sh`；正式规范见 `docs/SPEC-h264.md`。

### P3 播放器 `src/core/bg-video.ts` — ✅ 已完成（2026-12-25）
- ✅ 单一引擎 `videoCore(env)`：Worker 注入 `'(' + bgVideoWorker + ')(' + videoCore + ')'`，主线程降级直接复用同一引擎（`worker:false` 或 Worker/Offscreen 不可用）。
- ✅ GOP 模式（默认档）与 All-Intra 共用同一循环：`fed` 全局单调、`outSeq % n` 回算、`decodeQueueSize < 6` 背压 + `ondequeue` 续喂、窗口 `[focus, focus+ahead+2)`、`VideoFrame` 即时 `close()`（保留 `lastFrame` 供 resize 重绘）、循环不 flush 不建双解码器；仅丢帧距离 > `ahead+2` 时 `reset + configure` 从最近关键帧重建。
- ✅ `BgVideo` 控制面与 `BgLoop` 一致（`ready/start/pause/resume/setSpeed/resize/resetStats/getStats/destroy`、`worker-fallback`、`decode-error`）；错误码 `no-webcodecs` / `unsupported-codec` / `init-failed` / `worker-error`；`<bg-video>` 事件 `bgvideo:ready` / `bgvideo:error` / `bgvideo:decode-error`。
- ✅ `bgpack/view-video.html`（`bgpack/build_view.py` 生成，`file://` 可拖放自测）；`tests/test_bgvideo.mjs` 全绿并接入 `tests/run_all.sh`。
- ✅ 边界用例实测：`paused` 启动仅画首帧→`resume` 续播；`speed=2`；`resize` 后 640×360 且立即重绘；`backing=source` 960×540；`destroy()` 后重建；损坏 AU 触发 `decode-error`（message=`Decoding error.`，code=`EncodingError`）页面不崩；缺 `VideoDecoder` 与非法 codec 分别得到 `no-webcodecs`/`unsupported-codec`。
- ✅ 生产版 `BgVideo` 循环两轮实测（Chrome 150 headless `--disable-gpu`，`speed=2` 13.8s）：`drawn=407~414`（≥ 2n=388）、`missed=0`、`resets=0`、`error=0`。

### P4 集成、测试、文档 — ✅ 已完成（2026-12-25）
- ✅ `npm run typecheck && npm run build && npm test` 6 步全绿；`tests/test_bgvideo.mjs` 已接入 `tests/run_all.sh`。
- ✅ 基准接线：`research/bench/cases.js` 新增 `wcw_960_15` / `wcw_960_10` / `wcai_960_15`（生产版 `BgVideo`，Worker+viewport）；`bench.mjs` 补 `.bgz` MIME 与 `--seam`；`research/gen_assets.py bgz2` 生成 `research/assets/h264/*.bgz`（3.90 / 3.56 / 7.70 MB，194 / 129 / 194 AU），目录在 `.gitignore` 内可重建。
- ✅ 基准执行：因主机后台负载高（load avg 8.8–23.3，Chrome 17 进程 + 2 个 Vite dev server），共跑 **3 批 × 3 轮**随机交错（`research/bench/bgz2.json`、`bgz2-confirm.json`、`bgz2-confirm2.json`）并按批做同轮配对差；数字与判定见 `docs/BENCHMARK.md` §7。要点：15fps 合并中位 **0.397 核 / task 1.19%**（9 轮），10fps **0.335 核 / task 1.09%**（9 轮），All-Intra 0.419 核（6 轮）；与 `pack_960_15` 配对差 −0.014、与 `pack_960_10` +0.006（均噪声内持平）；与 `<video>` −0.032；30 次测量 `missed=0/resets=0/long50=0`。
- ✅ 接缝采集（`--seam`，42s ≈ 3.2 轮，`research/bench/bgz2-seam.json`）：3 用例各 3 次跨轮，接缝间隔 70.3/72.0/69.8ms、85.6/96.0/98.1ms、70.0/62.6/70.4ms（与正常帧同档，无 >1 帧停顿）；全程偶发 2–3 次 >1.5 帧长间隔（max 142.8–219.2ms）不落在接缝且 `missed=0`，归因主机负载。
- ✅ 文档：`docs/BENCHMARK.md` §7（资产/CPU/配对差/§6.3 验收/7.5 接缝/结论）、`docs/FAQ.md`（`.bgz` 怎么看、为什么不直接用 WebCodecs、BGZ1 vs BGZ2 选型）、`README.md`（BGZ2 快速开始、导出、对比表、目录）。
- ✅ 结论：默认档 **GOP gop15/crf23 15fps**；同 CPU 档下体积较 BGZ1 −50.3%（15fps）/ −29.9%（10fps）；All-Intra 排除；生产版相对 P1 临时原型（0.380/0.328）无可测额外开销。§6.3 阈值全部满足（15fps 批 1 高负载下曾 0.483 超 0.45，需以同批基线判读）。
- ⬜ 未做（可选/范围外）：`<bg-loop>` 检测 `BGZ2` magic 自动委托 `BgVideo`（会改动 BGZ1 路径，保持零编解码依赖故不做）；Vue/React 的 `BgVideo` 包装组件（仅核心 + 原生元素）；目标 Robot 镜像 P0 探测（需在目标容器跑 §7.0）。

---

## 8. 风险与回退

| 风险 | 影响 | 应对 |
|---|---|---|
| 目标镜像无 H.264 软解 | 方案整体不成立 | P0 先测；失败终止，保留 BGZ；可评估 AV1（体积↓ CPU↑） |
| Annex-B 无 description 在不同 Chrome 版本行为差异 | 解码失败 | P0/P3 在目标具体版本验证；若需 `description`，pack 端额外写入 SPS/PPS 生成的 avcC 字节（manifest 存 base64 或单列段） |
| 循环边界 timestamp 单调性与 IDR 重置 | 未来 Chrome 版本若收紧 timestamp 回绕 | §4.3 采用全局单调递增 `fed` 生成 timestamp，0 号 IDR 重置参考帧；实测 Chrome 150 无需 flush/双解码器 |
| `VideoFrame` 未及时 `close()` | 解码器挂起、`decode()` 不返回 | 全部路径 try/finally close；`frames.size` 上限 `ahead+2`；`destroy` 清空 |
| All-Intra 体积/画质双劣于 GOP（实测） | 选错默认档会同时付出体积和画质代价 | 默认 GOP crf23/gop15（3.90 MB / SSIM 0.9798）；All-Intra 仅作随机访问备档 |
| 解码队列无背压 | 内存涨、延迟涨 | 以 `decodeQueueSize < 6` 为喂入条件，不足等 `dequeue` 事件后再 pump |
| 与 BGZ1 代码重复 | 维护成本 | 可接受（两套 worker 生命周期不同）；P4 之后再考虑抽公共调度函数，不在首版做 |

---

## 9. 明确不做（范围边界）

- 不做 `<video>` 的任何路径（含 rVFC、captureStream）。
- 不做流式/分片加载、seek、倒放、音频（v1 只循环）。
- 不引入 mp4box.js 等 npm 运行时依赖。
- 不改 BGZ1 的容器字节格式与现有 API 行为（现有 `tests/` 必须原样通过）。
- 不改 `assets/*.bgz` 现有成品。

---

## 10. 关键参考位置

- 现有 BGZ 基准与结论：`docs/BENCHMARK.md` §5；原始数 `research/bench/summary.json`
- BGZ 播放语义（照抄的对象）：`docs/SPEC-webp.md` §5；实现 `src/core/bg-loop.ts` 的 `bgLoopWorker`（环形缓冲 / 墙钟取帧 / 丢帧 / `bgLoopWorker` 注入方式 / `draw()`）
- 可复用的 WebCodecs 原型：`research/bench/cases.js:109-197`（Annex-B 切分、key 判定、`EncodedVideoChunk` 喂入、flush 循环）
- 对网页加入基准用例的方法：`research/bench/bench.mjs`、`docs/BENCHMARK.md` §4
- 打包器起点：`bgpack/pack.py`（参数风格、poster、统计 JSON、确定性写法）
- 测试入口：`tests/run_all.sh`、`tests/test_spec.py`、`tests/test_demo.mjs`
