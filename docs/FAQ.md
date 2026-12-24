# 常见问题

## 怎么查看 `.bgz` 文件？

`.bgz` 是 BGZ1 自定义单文件容器，不是 gzip/bgzip，不能用系统归档工具解压。三种方式：

1. **动起来看**：双击 `bgpack/view.html`（无需服务器/联网），拖入 `.bgz` 即可循环播放，支持暂停、切换后备尺寸、换文件。
2. **逐帧看**：`python3 bgpack/unpack.py assets/bg.bgz -o out/frames --sheet out/contact.png`，解出 WebP 静帧与缩略图拼图；也可 `python3 bgpack/unpack.py assets/bg.bgz --frame 30 -o out/` 只取一帧。
3. **页面里看**：`<bg-loop src="assets/bg.bgz"></bg-loop>`，通过 http(s) 打开 `demo/index.html`。

## 为什么在查看器里感觉比原视频暗？

先确认刷新了最新版 `bgpack/view.html`：旧版播放时盖着一层暗色渐变遮罩（中心 15%、边缘 72%），现已改为播放态自动隐藏。其余可能原因：

- 源视频无色彩标签时，ffmpeg 默认 BT.601 解码，Chrome `<video>` 对 HD 视频按 BT.709 解码，存在约 2–3/255 的亮度与 R/G 微差；如需强制 BT.709 可给 `pack.py` 加 `--color-matrix bt709`，但实测默认 `auto` 与 Chrome 视频平均色差更小。
- 动画本身可能随时间缓慢变亮，比较时需停在同一时刻。

## 「后备：视口像素 / 素材分辨率」是什么？

「后备」指 canvas 后备缓冲区的像素尺寸（`canvas.width/height`），不是 CSS 显示尺寸。

- **视口像素（viewport，默认）**：canvas 缓冲区 = 窗口像素×DPR，帧在 Worker 内放大后写入，合成器 1:1 贴图，总 CPU 最低（0.39 核 @10fps）。
- **素材分辨率（source）**：canvas 缓冲区 = 960×540，Worker 只做 1:1 拷贝，但合成器每帧要把整屏放大重光栅化，无 GPU 时最贵（0.61 核 @15fps，rAF 掉到 ~49fps）。

按钮是查看器/演示页的调试对比开关，生产页面不要写 `backing` 属性即默认 viewport。

## 为什么报 `Cannot get context from a canvas that has transferred its control to offscreen`？

Worker 模式对 canvas 调用了 `transferControlToOffscreen()`，该 canvas 之后不能再 `getContext()` 或二次 transfer。直接使用 `BgLoop` 类时，每次 `destroy()` 后需传入**全新的 canvas 元素**；`<bg-loop>` 自定义元素与 `view.html` 已自动重建 canvas。

## fps 选多少？

- 输出为 30fps 捕获时，取 **10 或 15**（整除 30，节奏均匀），不要取 12（2/3 帧交替）。
- 素材运动慢、追求低 CPU/小体积 → 10fps；要更顺滑 → 15fps；30fps 一般没必要（体积与 CPU 翻倍）。
- 输出为 25fps 时，取 5 或 12.5（或 10，节奏轻微不均但通常无感）。

## 体积能再小吗？

按优先级：降 fps（15→10）→ 降分辨率（540→360，注意放大倍数）→ 降 q（72→60）。例如 `assets/demo2/demo2.bgz` 这类平滑渐变素材，10fps/q70 仅 0.86 MB；复杂粒子光球素材 960×540/10fps/q70 约 5.1 MB。也可试 `--method 6` 换更小编码（转换更慢，运行时不变）。

## 为什么不用 APNG / 动画 WebP / WebCodecs / 纯 MP4 去音轨？

- **仅去音轨 MP4**：稳态 CPU 几乎不变，且仍走媒体管线与内部时钟，无法根治抖动。
- **APNG**：zlib 逐帧解码重，同素材 110 MB，最差。
- **动画 WebP `<img>`**：一行代码最省事，但播放节奏不可控、无丢帧保流畅机制，CPU 与视频解码同档（0.52–0.53 核）。
- **WebCodecs**：仍是 H.264 软解且需自行解封装，CPU 无优势（0.46 核），还引入编解码器兼容风险。
- **雪碧图**：体积可控，但解码后常驻位图内存巨大（480×270/12fps 都要 ~81 MB）。

详见 `docs/DESIGN.md` 与 `report/index.html`。

## CSP 环境怎么用？

Worker 由 `blob:` URL 创建，页面 CSP 需允许 `worker-src blob:`；不允许时 `BgLoop` 自动回退主线程 canvas 2D（仍可用，主线程占用约 20%，可用 `maxfps` 限速，或设 `worker="off"` 显式禁用）。
