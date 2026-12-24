# 架构与性能设计

## 1. 问题定义

在无头、无 GPU 的渲染环境（如 CPU 容器里的页面截图/合成/推流 Robot）中，用 `<video muted loop autoplay>` 播放 1080p30 背景：

- 音频轨道虽被静音，媒体管线仍保留音频时钟；解码与呈现节奏由 `<video>` 内部控制，与页面 rAF 和推流时钟解耦。
- 当 CPU 被合成、抠绿、H.264 编码推流争抢时，媒体时钟与输出时钟失配，表现为音画不同步、卡顿。
- 1080p H.264 High + B 帧软解本身占用大量核心时间。

BGZLoop 把背景素材从「媒体管线」搬到「页面可控的帧数据」：无音轨、无时钟、解码可预算、绘制可丢帧。

## 2. 分层结构

```
assets/demo2/demo2.mp4 ── pack.py (ffmpeg 解帧 → cwebp 编码静帧) ──▶ assets/demo2/demo2.bgz (+ poster.webp)
                                                              │
                                                              ▼
  <bg-loop> / BgLoop ──▶ Worker (bgLoopWorker) ──▶ OffscreenCanvas 2D
        │                     │
        │ 控制消息             ├─ fetch + parseBgz（一次）
        │ pause/speed/resize  ├─ createImageBitmap 环形缓冲（ahead=6）
        │ 统计消息             └─ 墙钟取帧 → drawImage(cover) → 自动提交
        ▼
   主线程：仅收 stats 消息（~1.2% 任务占比）
```

主线程不支持 `transferControlToOffscreen` / `Worker` 时，`BgLoop` 自动在同一套调度逻辑下退回主线程 canvas 2D；`<bg-loop>` 重建时先 `destroy()` 再 clone 替换 canvas（已 transfer 的 canvas 不可再用）。

## 3. 三个关键设计决策

### 3.1 canvas 后备尺寸：viewport 而非 source

素材 960×540，输出 1920×1080，放大发生在哪里决定一半的 CPU：

| 方式 | 放大执行者 | 实测 CPU（960×540 15fps） |
| --- | --- | --- |
| `backing=source`（canvas 960×540 + CSS 放大） | 合成器每帧重光栅化整屏 tile | 0.61 核，rAF 掉到 ~49fps |
| `backing=viewport`（canvas 1920×1080） | canvas 内一次放大，合成器 1:1 贴图 | 0.47 核 |

所以默认 `backing=viewport`。

### 3.2 把放大挪进 Worker

`backing=viewport` 时单次 `drawImage` 放大 0.5MP→2MP 需要约 8–10ms；留在主线程会占到 20.3% 的任务时间。通过 `OffscreenCanvas + Worker` 把解码、调度、放大全部移出主线程后，主线程任务占比降到 1.2%。代价是主线程 rAF 偶发单帧滑移（均值 ~58.5fps、p95 仍 16.8ms、无 >50ms 长帧），对 30fps 捕获不可见；若页面有强实时 60fps 动画，可 `worker="off"` 换回主线程。

### 3.3 帧率取整除输出帧率的值

30fps 输出下，素材取 10fps（每帧停 3 个输出帧）或 15fps（停 2 个），节奏均匀；12fps 会产生 2/3 帧交替。本素材运动很慢（10fps 下相邻帧平均亮度差 3.1/255），降帧率主要省重复解码与合成，观感损失极小。

## 4. 调度与内存

- **解码缓冲**：`[idx, idx+ahead)` 窗口（ahead=6），`createImageBitmap` 在浏览器解码线程池异步完成；滑出窗口立即 `close()`。解码延迟（墙钟，含排队）约 8–20ms/帧，15fps 下单帧间隔 66.7ms，缓冲充足。
- **内存上限**：`(ahead+2) × w × h × 4`，960×540 ≈ 16.6 MB；另有整包 ArrayBuffer（5.1 MB）与 WebP Blob 切片引用（零拷贝）。
- **丢帧不阻塞**：目标帧未就绪就保持上一帧并记 `missed`，从不在渲染回调 `await`；时间跳变超过窗口时整体 `resets++` 并重建缓冲。
- **整包 fetch**：一次 HTTP 请求取回全部字节（5–8 MB，本地/内网可忽略），帧 Blob 通过 `Blob.slice` 零拷贝生成。

## 5. 色彩与画质

- 源视频若无色彩空间标签，ffmpeg 默认按 BT.601 解码为 RGB，而 Chrome 对 1080p `<video>` 通常按 BT.709 解码，两者存在约 2–3/255 的亮度与 R/G 偏移。转换器提供 `--color-matrix bt709` 可选项；实测默认 `auto`（BT.601）与 Chrome `<video>` 的平均色差反而更小，故保留默认。
- 演示查看器在拖放态显示暗色渐变遮罩，播放态自动隐藏，避免误判亮度。
- q70 与 q90 对平滑渐变素材的 PSNR 约 48 dB，肉眼无差别；对细节丰富的粒子光球素材，q72 与源帧 PSNR 约 36 dB。

## 6. 取舍

| 收益 | 代价 |
| --- | --- |
| 无音轨、无媒体时钟，不可能音画不同步 | 需要转换步骤，资源体积约为同画质 H.264 的 1.5–2.3 倍 |
| 整机 CPU 降低约 37%（0.61 → 0.39 核） | 低帧率（10fps）在快速运动素材上会显得步进，需要按素材调速 |
| 主线程任务占比 1.2%，无编解码器依赖 | 依赖 OffscreenCanvas/Worker（老环境自动回退主线程） |
