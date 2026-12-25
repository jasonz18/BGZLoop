# bgpack —— BGZLoop 核心包

> 项目总览见根目录 `README.md`；webp 帧包协议见 `docs/SPEC-webp.md`；h264 帧包协议见 `docs/SPEC-h264.md`；设计取舍见 `docs/DESIGN.md`；常见问题见 `docs/FAQ.md`。

把一段背景视频（mp4/webm/gif）转成 **无音轨、逐帧 WebP 的 webp 帧包**（单文件 `.bgz`，magic `webp`），页面里用 `<bg-loop>` 组件循环播放。
同一套 `.bgz` 容器还有 h264 帧包（magic `h264`，`pack_h264.py` + `<bg-video>`，见 `docs/SPEC-h264.md`）；统一查看器 `view.html` 会按 magic 自动分流。
不经过 `<video>`、不依赖任何视频编解码器、没有音频时钟；解码与放大都在 Worker + OffscreenCanvas 里完成，主线程只收统计消息。

```
bgpack/
├── pack.py        # 转换器：mp4 → webp 帧包 bg.bgz (+ bg.poster.webp)
├── pack_h264.py   # 转换器：mp4 → h264 帧包 bg.bgz (+ bg.poster.webp)
├── unpack.py      # 解包器（仅 webp 帧包）：bg.bgz → 独立 WebP 帧 / 缩略图拼图
├── bg-loop.js     # 兼容入口：由 scripts/build.mjs 从 src/core/bg-loop.ts 编译生成，勿手改
├── bg-video.js    # 兼容入口：由 scripts/build.mjs 从 src/core/bg-video.ts 编译生成，勿手改
├── view.html      # 统一查看器：双击打开，拖入任意 .bgz 按 magic 自动分流（无需服务器）
├── view-video.html # 旧链接兼容壳（约 0.7KB，自动跳转到 view.html；不再重复打包查看器）
├── probe.html     # 终端能力自检（WebCodecs / H.264 / Worker）
├── build_view.py  # 由 bg-loop.js + bg-video.js 重新生成 view.html / probe.html（并写出 view-video.html 跳转壳）
└── README.md      # 本说明
```

前端运行时的 TypeScript 源码在 `src/core/bg-loop.ts`（严格模式），`npm run build` 会同步生成 `bgpack/bg-loop.js` 与 `dist/` 下的 npm 包产物及类型声明。

实测（Chrome 150 headless、`--disable-gpu` 软件合成、1920×1080 视口，10s 窗口 × 3 轮交错中位数；1.0 = 占满 1 核，空页底噪约 0.17 核）：

| 方案 | 体积 | 整机 CPU | 主线程任务占比 |
| --- | --- | --- | --- |
| 原方案：1080p30 MP4 + AAC（muted） | 12.2 MB | 0.61 核 | 1.4% |
| H.264 960×540 15fps（去音轨） | 3.4 MB | 0.57 核 | 1.5% |
| 动画 WebP（`<img>`）640×360 15fps | 4.1 MB | 0.52 核 | 1.3% |
| **webp 帧包 960×540 10fps q70（Worker + 视口尺寸，默认推荐）** | **5.1 MB** | **0.39 核** | **1.2%** |
| webp 帧包 960×540 15fps q72（画质优先） | 7.9 MB | 0.47 核 | 1.2% |
| webp 帧包 640×360 10fps q70（体积优先） | 2.9 MB | 0.40 核 | 1.4% |
| webp 帧包 960×540 15fps，主线程绘制 + 视口尺寸 | 7.9 MB | 0.51 核 | 20.3% |
| webp 帧包 960×540 15fps，Worker + 素材尺寸（由合成器放大） | 7.9 MB | 0.61 核 | 1.1% |

结论：**默认用 `worker`（OffscreenCanvas）+ `backing="viewport"`**；素材尺寸交给合成器逐帧放大反而更贵。

## 0. 如何查看 `.bgz` 文件

`.bgz` 是本项目自定义的 **帧包容器**（不是 gzip / bgzip，不能用 gzip 或归档工具解压）：前 4 字节 magic 为 `webp`（webp 帧包，旧称 BGZ1）或 `h264`（h264 帧包，旧称 BGZ2），读取端也接受旧 magic `BGZ1` / `BGZ2`。三种查看方式：

1. **动起来看**：双击 `bgpack/view.html`（浏览器直接打开即可，不需要起服务器），把任意 `.bgz` 拖进窗口或点「选择 .bgz / .mp4 文件」，立即循环播放（按 magic 自动选 `<bg-loop>` 或 `<bg-video>`），并显示分辨率、帧率、帧数与播放状态。播放时会自动移除拖放区的暗色遮罩，画面亮度与源视频一致。
2. **逐帧看**（仅 webp 帧包）：`python3 bgpack/unpack.py assets/webp/bg.bgz -o out/frames --sheet out/contact.png`，解出 129 张 `f0000.webp … f0128.webp` 和 `manifest.json`，用 macOS 预览、Chrome、PhotoShop 等任意支持 WebP 的软件打开；`--sheet` 会额外生成一张带时间戳的缩略图拼图（需 Pillow）。只取某一帧：`--frame 30`。
3. **在页面里看**：`demo/index.html` 或任何接入了 `<bg-loop>` 的页面（需通过 http(s) 访问，因为 `fetch` 本地文件受浏览器限制）。

## 1. 转换

依赖：`ffmpeg`、`ffprobe`、`cwebp`（libwebp，`brew install webp`）。

```bash
# 默认推荐：960×540 / 10fps / q70 → 约 5.1 MB（按高度等比，宽度自动取偶）
python3 bgpack/pack.py background.mp4 -o assets/webp/bg.bgz --height 540 --fps 10 --quality 70

# 画质/顺滑优先：960×540 / 15fps / q72 → 约 7.9 MB
python3 bgpack/pack.py background.mp4 -o assets/webp/bg.bgz --height 540 --fps 15 --quality 72

# 体积优先：640×360 / 10fps / q70 → 约 2.9 MB
python3 bgpack/pack.py background.mp4 -o assets/webp/bg.bgz --height 360 --fps 10 --quality 70
```

产物：

- `bg.bgz`：webp 帧包（magic `webp`，见 §4）
- `bg.poster.webp`：首帧静图（约 44 KB），用作首屏占位 / 无 JS 兜底 / 静态贴片场景

源视频若没有色彩空间标签（如 `assets/src/demo2.mp4`），ffmpeg 默认按 BT.601 解码，而 Chrome 对 1080p `<video>` 通常按 BT.709 解码，两者会有约 2–3/255 的亮度与 R/G 偏移。需要强制指定时加 `--color-matrix bt709`；实测默认 `auto`（BT.601）与 Chrome `<video>` 的平均色差反而更小，一般无需改。

`--fps` 建议取 **整除 30 的值**：Robot 侧画面是 30fps，15fps 素材每帧停 2 个输出帧、10fps 停 3 个，节奏均匀；12fps 会出现 2/3 帧交替的轻微不均。该素材运动很慢（10fps 下相邻帧平均亮度差 3.1/255），10fps 与 15fps 观感差异很小。

## 2. 页面接入

```html
<div class="page" style="position:relative; background:#04101f">
  <!-- 宿主铺满父容器（position:absolute; inset:0），默认 worker + 视口像素后备尺寸 -->
  <bg-loop src="assets/webp/bg.bgz"></bg-loop>
  <main>…前景内容…</main>
</div>

<script type="module" src="bgpack/bg-loop.js"></script>
```

等 `bgloop:ready` 再开始抓帧/推流，避免首屏闪底（首帧解码约 30–60 ms）。容器已有底色 `#04101f`，canvas 就绪后 0.25s 淡入。

### 属性

| 属性 | 默认 | 说明 |
| --- | --- | --- |
| `src` | — | `.bgz` 地址 |
| `backing` | `viewport` | `viewport`：canvas 后备尺寸 = 视口像素，在 canvas 内放大一次（总 CPU 最低）；`source`：canvas = 素材尺寸，由合成器每帧放大（无 GPU 时明显更贵，不推荐） |
| `worker` | 开 | `worker="off"` 强制主线程绘制（CSP 禁止 blob worker 或需要完全避开 Worker 时） |
| `ahead` | `6` | 预解码环形缓冲帧数（内存 ≈ (ahead+2)×w×h×4，960×540 约 16 MB） |
| `maxfps` | 不限 | 绘制帧率上限 |
| `speed` | `1` | 倍速 |
| `paused` | 无 | 存在即暂停（如静态贴片、页面不可见） |
| `smooth` | 开 | `smooth="off"` 最近邻放大（画面偏硬，省一点插值） |
| `dprcap` | `1.5` | `backing=viewport` 时设备像素比上限 |
| `fit` | `cover` | `cover` / `fill` |

事件：`bgloop:ready`（`detail` = manifest）、`bgloop:error`。

### 命令式 API

```js
import { BgLoop, parseBgz } from './bgpack/bg-loop.js';

const loop = new BgLoop({ src: 'assets/bg.bgz', canvas });
await loop.ready;                         // 首帧已绘制
await loop.start();
loop.pause(); loop.resume(); loop.setSpeed(0.5); loop.resize();
loop.getStats().then(console.log);        // { drawn, missed, resets, decodeMs, decodeCount }
loop.destroy();

console.log(loop.manifest);               // { w, h, fps, n, q, dur, ... }
```

React / Vue 里直接渲染自定义元素即可（`<bg-loop src="assets/bg.bgz" />`），或 `ref` 里 `new BgLoop(...)` 挂到自己的 canvas 上。

### 运行时行为

- **数据**：整包一次 `fetch`（5–8 MB，本地/内网可忽略），按帧 `Blob.slice` 零拷贝切片。
- **解码**：`createImageBitmap` 在解码线程池完成；Worker 内常驻 `[当前, 当前+ahead)` 窗口，滑出的 `ImageBitmap` 立即 `close()`。
- **调度**：墙钟 → 帧号；同一帧不重绘（10fps 素材在 60Hz rAF 下每 6 个回调才画一次）；目标帧未就绪时保持上一帧并记 `missed`，从不在渲染回调里 `await`。
- **时间跳变**：切后台回来 / 掉帧导致帧号跳出窗口时，整窗重建并对齐当前时间。
- **健壮性**：首帧损坏自动顺延到下一帧；个别帧解码失败跳过并记入 `_bad`；Worker 创建失败自动退回主线程路径。
- **组件重建**：`disconnected → connected` 或切 `backing` 时会重建 canvas。用 `BgLoop` 类直接操作自有 canvas 时，每次 `destroy()` 后也必须换一个 **全新的 canvas 元素**：已执行 `transferControlToOffscreen` 的 canvas 无法再 `getContext` 或二次 transfer。

## 3. 选型与调参

| 档位 | 体积 | 整机 CPU | 适用 |
| --- | --- | --- | --- |
| 960×540 / 10fps / q70 | 5.1 MB | 0.39 核 | **默认推荐**：CPU 最低档，30fps 节奏均匀 |
| 960×540 / 15fps / q72 | 7.9 MB | 0.47 核 | 画质/顺滑优先 |
| 960×540 / 12fps / q70 | 6.1 MB | 0.51 核 | 不推荐（不整除 30） |
| 960×540 / 30fps / q72 | 15.6 MB | 0.81 核 | 不推荐（运动本身很慢） |
| 640×360 / 10fps / q70 | 2.9 MB | 0.40 核 | 体积优先；放大 3× 后细点略糊 |
| 640×360 / 15fps / q70 | 4.4 MB | 0.45 核 | 体积与顺滑折中 |

CPU 收益主要来自：无音轨无时钟、更少像素（0.5MP vs 2MP）、更低帧率（10 vs 30）、Worker 内一次放大。体积比同画质 H.264 大约 1.5–2.3 倍，是换取“无编解码依赖 + 可调度”的代价。

## 4. webp 帧包容器格式（magic `webp`）

小端序：

```
偏移  长度           内容
0     4              magic "webp"（4 字节 ASCII；旧版 "BGZ1" 只读兼容）
4     4              u32 manifest_len
8     manifest_len   manifest JSON（UTF-8）：
                     {"v":1,"w":960,"h":540,"fps":10,"n":129,"codec":"webp","q":70,"loop":true,"dur":12.9}
8+M   4*n            u32 offsets[n]  各帧相对 payload 起点的字节偏移（递增）
...   payload        帧数据顺序拼接；第 i 帧 = payload[offsets[i] : offsets[i+1] or EOF]，即一张完整 WebP 静帧
```

- 每帧是独立可解码的 WebP 静帧（关键帧），按需切片后交给 `createImageBitmap`，无需整包解码。
- 与 h264 帧包（`docs/SPEC-h264.md`）共用这套容器骨架，仅 magic（`h264`）与 manifest / payload 语义不同；解析器按 magic 分流。
- `manifest.durations`（毫秒数组）为可选字段，用于变帧率；缺省按 `fps` 均匀。
- 与 `research/assets/*/pack.zip`（STORE 方式，`manifest.json` + `f0000.webp…`）负载完全相同，只是换成了单文件 + 偏移表。

## 5. 兼容性

- 依赖 `createImageBitmap`（Chrome 50+ / Edge / Firefox / Safari 15+）、`fetch`、ES Module、Custom Elements v1；Worker 路径另需 `OffscreenCanvas` + `transferControlToOffscreen`（Chrome 69+ / Firefox 105+ / Safari 16.4+），不满足时自动回退主线程 canvas 2D。
- 不依赖 H.264/HEVC 等专有编解码器，Playwright 自带 Chromium 也能跑。
- Worker 由 `blob:` URL 创建，页面 CSP 需要允许 `worker-src blob:`（不允许时自动回退主线程）。

## 6. 自检

```bash
# 复跑基准（需本机 Chrome）：用例见 research/bench/bench.mjs
node research/bench/bench.mjs --cases pack_960_10,pack_960_15,video_orig --rep 3 --out final.json

# 全量一键测试（webp/h264 规范单测 + 统一查看器 E2E + 组件 E2E + 报告生成）
bash tests/run_all.sh

# 组件交互冒烟（Worker、暂停/恢复、切换 backing、坏帧容错）
node tests/test_demo.mjs

# 重新生成报告（report/index.html）
python3 report/build_report.py
```
