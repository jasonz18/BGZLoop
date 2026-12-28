# 常见问题

## 怎么查看 `.bgz` 文件？

`.bgz` 是 BGZLoop 自定义单文件容器（不是 gzip/bgzip，不能用系统归档工具解压）。所有帧包共用 `.bgz` 扩展名，文件头前 4 字节 magic 标明负载 codec：`webp`（WebP 帧包）或 `h264`（H.264 帧包）；读取端同时兼容旧 magic `BGZ1` / `BGZ2`。三种方式：

1. **动起来看**：双击 `tools/bgzpack/view.html`（无需服务器/联网），拖入任意 `.bgz` 即可循环播放 —— 查看器按 magic 自动分流到 `<bg-loop>`（webp）或 `<bg-video>`（h264），支持暂停、切换后备尺寸、换文件；也接受 `.mp4/.webm` 原片走原生 `<video>` 做画质对照。
2. **逐帧看**（仅 webp 帧包）：`python3 tools/bgzpack/python/unpack.py assets/webp/bg.bgz -o out/frames --sheet out/contact.png`，解出 WebP 静帧与缩略图拼图；也可 `python3 tools/bgzpack/python/unpack.py assets/webp/bg.bgz --frame 30 -o out/` 只取一帧。
3. **页面里看**：webp 帧包 `<bg-loop src="assets/webp/bg.bgz"></bg-loop>`（引入 `tools/bgzpack/internal/server/web/bg-loop.js`）；h264 帧包 `<bg-video src="assets/h264/bg.bgz"></bg-video>`（引入 `tools/bgzpack/internal/server/web/bg-video.js`），通过 http(s) 打开；Vue / React 示例见 `examples/vue3/`、`examples/react/`。

## 为什么在查看器里感觉比原视频暗？

先确认刷新了最新版 `tools/bgzpack/view.html`：旧版播放时盖着一层暗色渐变遮罩（中心 15%、边缘 72%），现已改为播放态自动隐藏。其余可能原因：

- 源视频无色彩标签时，ffmpeg 默认 BT.601 解码，Chrome `<video>` 对 HD 视频按 BT.709 解码，存在约 2–3/255 的亮度与 R/G 微差；如需强制 BT.709 可给 `pack.py` 加 `--color-matrix bt709`，但实测默认 `auto` 与 Chrome 视频平均色差更小。
- 动画本身可能随时间缓慢变亮，比较时需停在同一时刻。

## 「后备：视口像素 / 素材分辨率」是什么？

「后备」指 canvas 后备缓冲区的像素尺寸（`canvas.width/height`），不是 CSS 显示尺寸。

- **视口像素（viewport，默认）**：canvas 缓冲区 = 窗口像素×DPR，帧在 Worker 内放大后写入，合成器 1:1 贴图，总 CPU 最低（0.39 核 @10fps）。
- **素材分辨率（source）**：canvas 缓冲区 = 960×540，Worker 只做 1:1 拷贝，但合成器每帧要把整屏放大重光栅化，无 GPU 时最贵（0.61 核 @15fps，rAF 掉到 ~49fps）。

按钮是查看器/演示页的调试对比开关，生产页面不要写 `backing` 属性即默认 viewport。

## 页面切到后台一段时间，回来会卡顿吗？

不会（2.0.0 起已修复）。现象与原因：过去页面隐藏后后台标签页里的定时器被浏览器节流（1s/次，5 分钟后更慢），worker 每次醒来发现墙钟已跳过一大段，目标帧不在解码窗口 → `missed++` 并触发 `resync`（重置解码器 + 从关键帧重解 GOP），紧接着下一拍又没等到出帧再 `resync`，形成「每拍一次 reset」的风暴（实测后台 25s：`重置 236 / 丢 246`，CPU 空转），回到前台恢复时也会闪一下。

现在的行为：

- **后台自动停表**：`BgLoop` / `BgVideo`（含 `<bg-loop>` / `<bg-video>`）监听 `visibilitychange`，页面隐藏时给引擎发 `pause`（取消 tick、时间轴冻结，worker 完全空闲），回到前台 `resume` 从原位置接着播——后台时间不计入时间轴，实测后台 25s 回来 `0 丢帧 / 0 重置`，rAF p95 16.8ms。与用户手动 `pause()` 相互独立：手动暂停的，切回前台仍保持暂停。
- **引擎级时钟补差（兜底）**：即使环境不派发 `visibilitychange`（或系统休眠、主线程长阻塞），单拍 tick 间隔 > 64ms 时这段空白不计入时间轴、只按名义 16ms 前进；另加 `resync` 最小间隔 500ms，避免解码器未出帧就被反复 `reset` 的活锁。
- **和 `<video>` 的区别**：帧包在后台**不继续走时间轴**（回来从原帧继续）；若业务需要后台也保持推进，可在 `visibilitychange` 里自行 `pause()/resume()` 或另建实例，默认行为以「回来不卡顿」为准。

验证用例：`tests/test_visibility.mjs`（A 合成 `visibilitychange` 停表/续播；B 真实后台标签页 6s：隐藏期间 `drawn/missed/resets` 全冻结，回前台 0 新丢帧/0 重置、无 >100ms rAF 长帧；C 屏蔽 `visibilitychange` 只靠时钟补差：无 `resets` 风暴）。

## 为什么报 `Cannot get context from a canvas that has transferred its control to offscreen`？

Worker 模式对 canvas 调用了 `transferControlToOffscreen()`，该 canvas 之后不能再 `getContext()` 或二次 transfer。直接使用 `BgLoop` 类时，每次 `destroy()` 后需传入**全新的 canvas 元素**；`<bg-loop>` 自定义元素与 `view.html` 已自动重建 canvas。

## fps 选多少？

- 输出为 30fps 捕获时，取 **10 或 15**（整除 30，节奏均匀），不要取 12（2/3 帧交替）。
- 素材运动慢、追求低 CPU/小体积 → 10fps；要更顺滑 → 15fps；30fps 一般没必要（体积与 CPU 翻倍）。
- 输出为 25fps 时，取 5 或 12.5（或 10，节奏轻微不均但通常无感）。

## 体积能再小吗？

按优先级：降 fps（15→10）→ 降分辨率（540→360，注意放大倍数）→ 降 q（72→60）。例如 `assets/webp/demo2.bgz` 这类平滑渐变素材，10fps/q70 仅 0.86 MB；复杂粒子光球素材 960×540/10fps/q70 约 5.1 MB。也可试 `--method 6` 换更小编码（转换更慢，运行时不变）。

## `.bgz` 里 webp 和 h264 怎么区分？h264 帧包怎么播放 / 生成？

v2.0 起扩展名统一为 `.bgz`，看前 4 字节 magic 即可区分（不需要读 manifest）：

| magic | 名称 | 负载 | 规范 | 运行时 / API | 成品目录 |
| --- | --- | --- | --- | --- | --- |
| `webp`（旧 `BGZ1`） | webp 帧包 | 逐帧独立 WebP | `docs/SPEC-webp.md` | `<bg-loop>` / `BgLoop` / `parseBgz` | `assets/webp/` |
| `h264`（旧 `BGZ2`） | h264 帧包 | H.264 Annex-B 访问单元 | `docs/SPEC-h264.md` | `<bg-video>` / `BgVideo` / `parseBgzH264` | `assets/h264/` |

代码里用 `sniffBgz(buf)` → `{ codec: 'webp' | 'h264', legacy: boolean } | null`。h264 帧包**不是 MP4**，不能拖进系统播放器或解压工具。

1. **动起来看**：双击 `tools/bgzpack/view.html`，拖入 `.bgz` 即循环播放（`file://` 可用）。h264 帧包需要支持 `VideoDecoder` 且带 H.264 软解的 Chrome；开源 Chromium（无 H.264）会报 `unsupported-codec`。查看器也接受 `.mp4/.webm` 等原片，走浏览器原生 `<video>` 循环播放并标记「原生 <video> 对照（不走 WebCodecs）」，仅用于画质/清晰度对照。
2. **页面里用**：`<script type="module" src="tools/bgzpack/internal/server/web/bg-video.js"></script>` + `<bg-video src="assets/h264/bg.bgz"></bg-video>`，或 `new BgVideo({ src, canvas })`（`bgzloop` 主入口同样导出 `BgVideo` / `BgVideoElement` / `parseBgzH264` / `defineBgVideoTag` / `sniffBgz`；`parseBgz2` 保留为旧名别名）。
3. **生成**：`python3 tools/bgzpack/python/pack_h264.py input.mp4 -o assets/h264/bg.bgz --height 540 --fps 15`（默认 GOP gop15/crf23；`--all-intra` 为备档），同时产出同目录首帧海报 `<stem>.poster.webp`（如 `assets/h264/bg.poster.webp`）。
4. v1 只做循环背景：无音轨、无流式/分片加载、无 seek、无倒放。

## 为什么不直接用 WebCodecs？什么时候该用 h264 帧包而不是 webp 帧包？

先澄清：**h264 帧包本身就是 WebCodecs 方案**——`VideoDecoder` 在 Worker 解码、`OffscreenCanvas` 贴图、按墙钟取帧。通常说的「直接用 WebCodecs」是早期主线程原型（`webcodecs_960_15`）：主线程解码 + 手写 Annex-B 切分 + 循环处 `flush()`，实测 CPU 无优势（0.46 核 / task 4.6%）。把它工程化为生产版 `BgVideo`（搬进 Worker、单解码器不 flush 循环、`decodeQueueSize < 6` 背压、窗口外 `VideoFrame` 即时 `close()`）后，才做到与 webp 帧包 / `<video>` 同档 CPU（见 `docs/BENCHMARK.md` §7）。

| 场景 | 选择 |
| --- | --- |
| 目标浏览器确定有 `VideoDecoder` + H.264 软解（Chrome / Chrome for Testing 等），且要更小体积 | **h264 帧包**：GOP gop15/crf23 960×540 15fps **3.90 MB**（同规格 webp 帧包 15fps 7.86 MB，−50%）；10fps 档 3.56 MB（webp 帧包 10fps 5.08 MB，−30%），CPU 与 webp 帧包同档（配对差中位 −0.014 / +0.006 核） |
| 要最大兼容性：开源 Chromium（无 H.264 解码）、旧浏览器、不能保证 `VideoDecoder` | **webp 帧包**：逐帧 WebP，纯 Canvas 解码，不依赖编解码器 |
| 可以容忍解码器不可用的风险，但要有明确回退 | h264 帧包优先，监听 `error`/`ready` 的 rejected（`error.code` 为 `no-webcodecs` / `unsupported-codec`）后换 webp 帧包或 poster 静图 |
| 需要任意随机访问 / 单帧跳转 | h264 帧包 All-Intra（`--all-intra`）可随机访问，但 7.70 MB、SSIM 0.9696 双劣于 GOP，仅作备档 |

一句话：**体积敏感且环境可控选 h264 帧包；兼容优先或环境不确定选 webp 帧包**。目标 Robot 镜像上线前需按 `docs/PLAN-h264-WEBCODECS.md` §7.0 先跑 `VideoDecoder.isConfigSupported` 探测。

## 为什么不用 APNG / 动画 WebP / WebCodecs / 纯 MP4 去音轨？

- **仅去音轨 MP4**：稳态 CPU 几乎不变，且仍走媒体管线与内部时钟，无法根治抖动。
- **APNG**：zlib 逐帧解码重，同素材 110 MB，最差。
- **动画 WebP `<img>`**：一行代码最省事，但播放节奏不可控、无丢帧保流畅机制，CPU 与视频解码同档（0.52–0.53 核）。
- **WebCodecs（主线程原型）**：仍是 H.264 软解且需自行解封装，主线程原型 CPU 无优势（0.46 核 / task 4.6%）；其工程化版本即 h264 帧包的 `BgVideo`（见上一条与 `docs/BENCHMARK.md` §7）。
- **雪碧图**：体积可控，但解码后常驻位图内存巨大（480×270/12fps 都要 ~81 MB）。

详见 `docs/DESIGN.md`。

## CSP 环境怎么用？

Worker 由 `blob:` URL 创建，页面 CSP 需允许 `worker-src blob:`；不允许时 `BgLoop` 自动回退主线程 canvas 2D（仍可用，主线程占用约 20%，可用 `maxfps` 限速，或设 `worker="off"` 显式禁用）。

### 目标终端浏览器不支持 WebCodecs 或 H.264 怎么办？

所有终端都是 Chromium 内核也不等于一定能跑 h264 帧包：WebCodecs `VideoDecoder` 需要 Chromium ≥ 94，而且 H.264 解码能力取决于发行版（Google Chrome / 多数 Electron、Android WebView 自带；开源 Chromium、Playwright 自带 Chromium、部分 Linux 发行版构建没有 H.264）。

1. **先探测**：在目标终端打开 `tools/bgzpack/probe.html`（离线可双击），它检查版本、`VideoDecoder`、`isConfigSupported('avc1.4D401F'/'avc1.4D4028')`、Worker/OffscreenCanvas、`createImageBitmap`，并可拖入一个 `.bgz` 做真实解码（先 Worker 再主线程），给出「可用 h264 帧包 / 仅主线程 / 请用 webp 帧包」的结论，支持一键复制 JSON 结果。
2. **按结果选**：支持 → 直接用 h264 帧包（`<bg-video>`）；不支持 → 用 webp 帧包（`<bg-loop>` + `.bgz`，WebP 帧包，任何 Chromium 都能解，CPU 同档，体积约为 h264 帧包的 2 倍），或仅显示 `poster` 静态图。
3. **应用层降级阶梯**：`poster` 静图铺底（L0，零成本）→ `bgvideo:error` 且 `code` 为 `no-webcodecs`/`unsupported-codec` 时换成 `<bg-loop>`（L1，需同时发布 `.bgz` 文件）→ L1 也失败或不需要动效则只留 poster（L2）。`worker-error`/CSP 限制已由组件内部自动回退主线程，不属于降级。
