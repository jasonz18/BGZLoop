# BGZLoop

> 把背景视频变成「低 CPU、无音轨、无时钟」的循环帧包，并用一个前端组件播放。

**BGZLoop** 面向无头、无 GPU、CPU 被合成/推流编码挤占的页面（如直播 Robot 背景）。它把视频预解码成逐帧 WebP 的 **`webp` 帧包**（单文件 `.bgz`），由 `<bg-loop>` 在 Worker + OffscreenCanvas 中预解码、按墙钟取帧、循环播放：不经过 `<video>`、没有音频时钟、解码落后就丢帧而不阻塞主线程。

另提供 **`h264` 帧包**（H.264 Annex-B 单文件 `.bgz` + WebCodecs `VideoDecoder` + `<bg-video>` / `BgVideo`）：同样在 Worker + OffscreenCanvas 中按墙钟取帧、单解码器无 flush 循环；体积约为同规格 webp 帧包的 50%（15fps 3.90 vs 7.86 MB）/ 70%（10fps 3.56 vs 5.08 MB），整机 CPU 与 webp 帧包同档（配对差在噪声内），代价是依赖浏览器 H.264 软解。

> **命名约定（v2.0）**：扩展名统一为 `.bgz`；容器头第 0~3 字节的 magic 直接写明负载 codec —— `webp`（WebP 帧包，v1 规范，原名 BGZ1）与 `h264`（H.264 帧包，v1 规范，原名 BGZ2）。读取端同时兼容旧 magic `BGZ1` / `BGZ2`（只读，不再写出）。成品分目录存放：`assets/webp/`、`assets/h264/`，poster 统一命名为 `<stem>.poster.webp`。

实测（Chrome 150 headless 软件合成，1920×1080 视口）：webp 帧包 10fps 推荐档 3 轮交错中位数 **0.39 核**（现网 1080p30 MP4 为 0.61 核，降 37%），主线程任务占比 **1.2%**；h264 帧包 GOP 15fps 为 **0.40 核 / task 1.19%**、10fps 为 **0.34 核 / task 1.09%**，0 丢帧、0 重置、无 >50ms 长帧，3 次跨轮接缝无停顿（`docs/BENCHMARK.md` §5、§7）。

## 快速开始

```bash
# 1. 视频 → webp 帧包（同时生成首帧静图 bg.poster.webp）
python3 bgpack/pack.py background.mp4 -o assets/webp/bg.bgz --height 540 --fps 10 --quality 70

# 2. 页面接入（无需打包器、零依赖）
#    <bg-loop src="assets/webp/bg.bgz"></bg-loop>
#    <script type="module" src="bgpack/bg-loop.js"></script>

# 3. 本地可视化查看（双击打开也可，无需服务器）
python3 bgpack/build_view.py     # 如需重新生成独立查看器
open bgpack/view.html            # 拖入任意 .bgz 即循环播放（webp / h264 自动分流）

# 4. 解包逐帧查看
python3 bgpack/unpack.py assets/webp/bg.bgz -o out/frames --sheet out/contact.png
```

h264 帧包（H.264 码流 + WebCodecs，体积更小，需要支持 `VideoDecoder` 与 H.264 的 Chrome）：

```bash
# 视频 → h264 帧包（默认 GOP gop15/crf23；同时生成 bg.poster.webp）
python3 bgpack/pack_h264.py background.mp4 -o assets/h264/bg.bgz --height 540 --fps 15

# 页面接入（无需打包器）
#    <bg-video src="assets/h264/bg.bgz"></bg-video>
#    <script type="module" src="bgpack/bg-video.js"></script>

open bgpack/view.html           # 同一个查看器：拖入任意 .bgz（webp / h264 / 旧 BGZ1·BGZ2 均可）；.mp4/.webm 原片走原生 <video> 作画质对照
open bgpack/probe.html          # 终端能力自检（P0）：WebCodecs / H.264 / Worker，可拖入 .bgz（h264 帧包）实测解码，结果一键复制
```

`bgpack/view-video.html` 已不再重复打包：它只是约 0.7 KB 的跳转壳，旧链接/书签会自动跳到 `view.html`。

也可直接看 `demo/index.html`（webp 帧包，`python3 -m http.server 8080` → `http://localhost:8080/demo/`）、`demo/video.html`（h264 帧包）与 `report/index.html`（可行性报告与全量对比数据）。

## 作为 npm 三方包使用

```bash
npm install bgzloop vue
```

主入口导出 `<bg-loop>` 自定义元素、`BgLoop` 类、`parseBgz`（webp 帧包）、`<bg-video>` 自定义元素、`BgVideo` 类、`parseBgzH264`（h264 帧包，旧名 `parseBgz2` 保留为别名）、`defineBgVideoTag`、`sniffBgz`（按 magic 嗅探 codec）与 Vue 插件 `BgzLoop`；`bgzloop/vue` 导出 Vue 3 组件 `BgLoopView`（`vue` 为可选 peerDependency，不使用 Vue 时不会加载）。

```js
// 按文件头 magic 选择运行时
import { sniffBgz } from 'bgzloop';
const kind = sniffBgz(buf);   // { codec: 'webp' | 'h264', legacy: boolean } | null
```

```js
// main.js
import { createApp } from 'vue';
import { BgzLoop } from 'bgzloop';
import App from './App.vue';

createApp(App).use(BgzLoop).mount('#app');
```

```vue
<!-- App.vue：容器需有定位与尺寸，组件铺满父容器 -->
<script setup>
import { ref } from 'vue';
import { BgLoopView } from 'bgzloop/vue';

const loop = ref(null);
</script>

<template>
  <div style="position:relative;height:100vh">
    <BgLoopView
      ref="loop"
      src="/bgz/bg.bgz"
      poster="/bgz/bg.poster.webp"
      :paused="false"
      :speed="1"
      @ready="(m) => console.log('manifest', m)"
      @error="(e) => console.error(e)"
    />
  </div>
</template>
```

组件 ref 暴露 `pause()` / `resume()` / `setSpeed(v)` / `resize()` / `getStats()` / `resetStats()` / `player` / `isReady`；props 支持 `src`、`paused`、`speed`、`ahead`、`backing`、`worker`、`maxFps`、`dprCap`、`smooth`、`fit`、`poster`、`background`。

若模板里直接使用 `<bg-loop>` 原生标签，需让编译器把它当自定义元素：

```js
// vite.config.js
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { isBgLoopTag } from 'bgzloop';

export default defineConfig({
  plugins: [vue({ template: { compilerOptions: { isCustomElement: isBgLoopTag } } })],
});
```

完整可运行示例见 `examples/vue3/`（以 `file:../..` 依赖三方包形式接入，含素材切换、暂停/倍速、backing/worker 切换与实时统计）。

### React 用法

```bash
npm install bgzloop react react-dom
```

`bgzloop/react` 导出 React 组件 `BgLoopView`（`react` 为可选 peerDependency，>=18）：

```jsx
import { useRef } from 'react';
import { BgLoopView } from 'bgzloop/react';

function Background() {
  const loop = useRef(null);
  return (
    <div style={{ position: 'relative', width: '100%', height: '100vh', overflow: 'hidden' }}>
      <BgLoopView
        ref={loop}
        src="/bgz/bg.bgz"
        poster="/bgz/bg.poster.webp"
        paused={false}
        speed={1}
        onReady={(manifest) => console.log('就绪', manifest)}
        onError={(err) => console.error(err)}
      />
    </div>
  );
}
```

props 与 Vue 版一致，回调使用 `onReady` / `onError` / `onDecodeError` / `onWorkerFallback`；ref 暴露 `pause()` / `resume()` / `setSpeed(v)` / `resize()` / `getStats()` / `resetStats()` / `player` / `isReady`。原生 `<bg-loop>` 标签可先 `import { defineBgLoopTag } from 'bgzloop'; defineBgLoopTag();` 后在 JSX 中直接使用，监听 `bgloop:ready` / `bgloop:error` 建议用 ref + `addEventListener`。完整示例见 `examples/react/`。

## webp 帧包还是 h264 帧包？

| | webp 帧包（magic `webp`，旧称 BGZ1） | h264 帧包（magic `h264`，旧称 BGZ2） |
| --- | --- | --- |
| 扩展名 / 目录 | `.bgz` / `assets/webp/` | `.bgz` / `assets/h264/` |
| 负载格式 | 逐帧独立 WebP | H.264 Annex-B 访问单元 |
| 解码 | `createImageBitmap` + Canvas | WebCodecs `VideoDecoder`（Worker，`prefer-software`） |
| 运行组件 | `<bg-loop>` / `BgLoop` / `parseBgz` | `<bg-video>` / `BgVideo` / `parseBgzH264` |
| 960×540 15fps 体积 | 7.86 MB | **3.90 MB**（−50%） |
| 960×540 10fps 体积 | 5.08 MB | **3.56 MB**（−30%） |
| 整机 CPU（15fps / 10fps） | 0.41 / 0.32 核 | 0.40 / 0.34 核（与 webp 帧包同档，配对差在噪声内） |
| 依赖 | 任何有 Canvas 的浏览器 | 需 `VideoDecoder` + H.264 软解（Chrome 等；开源 Chromium 无 H.264） |
| 失败回退 | — | `error.code = 'no-webcodecs' / 'unsupported-codec'`，调用方回退 webp 帧包或 poster |

体积敏感且环境可控（目标 Chrome 已通过 P0 能力探测）选 h264 帧包；兼容优先或环境不确定选 webp 帧包。完整实测、接缝与配对差见 `docs/BENCHMARK.md` §7 与 `docs/PLAN-h264-WEBCODECS.md`，详见 `docs/FAQ.md`。

## 打包与发布

```bash
npm run build       # esbuild 产出 dist/（ESM + CJS + Vue 入口 + .d.ts）
npm pack            # 生成 bgzloop-2.0.0.tgz，发布前预览包内容
npm publish         # 发布到 npm（prepublishOnly 自动执行 build + test）
```

`package.json` 的 `exports` 映射：`bgzloop` / `bgzloop/core` → `dist/bgzloop.{js,cjs}`，`bgzloop/vue` → `dist/vue.{mjs,cjs}`，`bgzloop/react` → `dist/react.{mjs,cjs}`，`bgzloop/bgpack/bg-loop.js`、`bgzloop/bgpack/bg-video.js`、`bgzloop/pack.py`、`bgzloop/unpack.py`、`bgzloop/pack_h264.py`、`bgzloop/view.html`、`bgzloop/spec-webp`（`docs/SPEC-webp.md`）、`bgzloop/spec-h264`（`docs/SPEC-h264.md`）、`bgzloop/spec`（= spec-webp）与 `bgzloop/assets/*` 指向对应源资源。

## 客户交付：bgzpack（Go 单文件 CLI + 本地 UI）

客户不想装 Python / 不想敲命令时，用 `tools/bgzpack/` 下的 Go 工具：一个约 3 MB 的可执行文件，既是 CLI 也是本地图形界面；参数与 `pack_h264.py` / `pack.py` 一一对应，**同环境下产物逐字节一致**（`scripts/test.sh` 守护）。

```bash
cd tools/bgzpack
go test ./...                       # Go 单测（切 AU / 容器 / server 路由 / 文件名安全化）
bash scripts/test.sh                # 单测 + 与 Python 版逐字节对比（h264×4 组 + webp）+ 规范断言
bash scripts/build-release.sh       # 交叉编译 macOS / Windows / Linux × amd64/arm64 → dist/*.zip

# CLI（用法等价于 python3 bgpack/pack_h264.py …）
./dist/darwin_amd64/bgzpack convert assets/src/bg.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
./dist/darwin_amd64/bgzpack convert assets/src/bg.mp4 -o assets/webp/bg.bgz --codec webp --height 540 --fps 10
./dist/darwin_amd64/bgzpack inspect assets/h264/bg.bgz
./dist/darwin_amd64/bgzpack doctor

# 图形界面（双击可执行文件等价于 ui；自动打开 http://127.0.0.1:17863/，仅监听本机）
./dist/darwin_amd64/bgzpack ui
```

界面支持拖放视频、三档**随源视频自适应的预设**（不放大画面：体积优先 ≤360p·10fps / 推荐 ≤540p·15fps / 画质优先 ≤1080p·24fps，帧率不超过源帧率；如 640×360 源三档为 360p·10 / 360p·15 / 360p·24fps，1920×1080 源为 360p·10 / 540p·15 / 1080p·24fps）、H.264·WebP 切换、阶段进度条、统计卡片、下载 `.bgz` 与 `poster.webp`，并用内嵌的 `<bg-video>` / `<bg-loop>` 页内实时循环预览（支持全屏预览：按钮 / 双击进入，Esc / 双击 / 退出按钮返回）。

`ffmpeg / ffprobe / cwebp` 有三种随包方式，详细说明见 `tools/bgzpack/README.md`：

| 方式 | 做法 | 适用 |
| --- | --- | --- |
| 便携 zip（推荐） | 目标平台三件套放 `tools/bgzpack/third_party/<os>_<arch>/`，`build-release.sh` 一并打进 zip（与 `bgzpack` 同目录，解压即用） | 普通用户交付 |
| 单文件内嵌 | 放进 `internal/toolchain/bundle/<os>_<arch>/` 再构建，`go:embed` 编进二进制，首次运行解包到用户缓存目录 | 只发一个文件 |
| 客户自备 | 只发 3 MB 可执行文件，客户把 ffmpeg 装进 PATH 或用 `BGZPACK_FFMPEG` 指定 | 已有环境 |

## 项目内容

| 模块 | 位置 | 说明 |
| --- | --- | --- |
| ① 转换方式 | `bgpack/pack.py` | ffmpeg 解帧 → cwebp 编码独立 WebP → `webp` 帧包；支持尺寸/fps/q/片段/色彩矩阵、确定性输出、首尾循环接缝诊断、poster 导出 |
| ①' h264 转换与播放 | `bgpack/pack_h264.py`、`docs/SPEC-h264.md`、`src/core/bg-video.ts`、`bgpack/view.html` | mp4 → `h264` 帧包（H.264 Annex-B 按 AU 切片 + manifest + poster，`-fflags +bitexact` 确定性）；`BgVideo` / `<bg-video>`：VideoDecoder 单解码器无 flush 循环、`fed` 全局单调 timestamp、`decodeQueueSize<6` 背压、窗口外 `VideoFrame` 即时 `close()`；Worker+OffscreenCanvas 默认、主线程同引擎降级 |
| ② 文件规范 | `docs/SPEC-webp.md`、`docs/SPEC-h264.md` | `.bgz` 统一容器：magic 标识 codec（`webp` / `h264`）、小端头、manifest、u32 偏移表、独立 WebP 帧 / Annex-B 访问单元、播放/循环语义、校验清单、STORE zip 兼容变体；读取端兼容旧 magic `BGZ1` / `BGZ2` |
| ③ 前端组件 | `src/core/bg-loop.ts`、`src/core/bg-video.ts`、`src/core/bgz-magic.ts` | TypeScript 严格模式实现：`<bg-loop>`/`<bg-video>` 自定义元素 + `BgLoop`/`BgVideo` 类；Worker+OffscreenCanvas 默认，主线程回退；环形预解码缓冲、墙钟取帧、丢帧不阻塞、坏帧容错；`sniffBgz` 统一嗅探 magic；页面切后台自动停表（`visibilitychange`）、单拍间隔 >64ms 视为挂起不计入时间轴，回到前台从原帧续播（详见 FAQ「页面切到后台一段时间，回来会卡顿吗？」） |
| ④ 本地可视化 | `bgpack/view.html`、`bgpack/probe.html`、`bgpack/unpack.py`、`demo/` | 独立拖放播放器（`file://` 直接打开，`.bgz` 按 magic 自动选引擎，mp4 原片走原生 `<video>` 对照）、终端能力自检、解包与缩略图拼图、`demo/index.html`（webp）与 `demo/video.html`（h264）实播演示 |
| ④' npm 包与框架示例 | `src/`、`tsconfig.json`、`scripts/build.mjs`、`examples/vue3/`、`examples/react/` | 全 TypeScript 源码（ESM/CJS 双格式 + `tsc` 生成声明）、Vue 3 / React 组件 `BgLoopView`、安装插件、以三方包方式接入的 Vite 示例 |
| ⑤ 测试用例 | `tests/run_all.sh`、`tests/test_spec.py`、`tests/test_h264_spec.py`、`tests/test_view.mjs`、`tests/test_demo.mjs`、`tests/test_bgvideo.mjs`、`tests/test_visibility.mjs` | webp 帧包单测 9 项（含旧 magic `BGZ1` 兼容）+ h264 帧包单测 7 项（含旧 magic `BGZ2` 兼容）+ 统一查看器 E2E + 组件 E2E（含旧 magic 运行时兼容）+ h264 播放器 E2E（循环两轮、暂停/恢复、resize、backing、`no-webcodecs`/`unsupported-codec`、损坏流 `decode-error`、`<bg-video>`）+ 后台/前台切换 E2E（隐藏停表、回前台 0 丢帧 0 重置、无 `visibilitychange` 时时钟补差不触发 resync 风暴） |
| ⑥ 对比测试 | `research/bench/`、`report/index.html`、`docs/BENCHMARK.md` | 24 个候选格式/档位的 headless 基准台、CDP CPU/主线程/抖动采样、3 轮交错中位数、h264 `--seam` 接缝采样、自动生成的对比报告 |
| ⑦ 客户交付转换器 | `tools/bgzpack/`、`tools/bgzpack/scripts/` | Go 单文件 CLI + 本地 Web UI（`convert` / `inspect` / `doctor` / `ui`），复刻 `pack_h264.py` / `pack.py` 参数与产物并逐字节对齐；内嵌 `<bg-video>` / `<bg-loop>` 实时预览；`build-release.sh` 交叉编译 macOS / Windows / Linux（amd64 + arm64） |
| 设计文档 | `docs/DESIGN.md`、`docs/FAQ.md` | 架构取舍（viewport vs source、Worker vs 主线程）、调参与常见问题 |
| 成品示例 | `assets/webp/{bg,demo2}.bgz`、`assets/h264/{bg,demo2,bg.1080p}.bgz` + 各自 `<stem>.poster.webp`；原片在 `assets/src/` | 复杂粒子光球与平滑渐变波纹的 webp 帧包（5.08 MB / 0.86 MB）与 h264 帧包（3.90 MB / 0.96 MB / 1080p 10.41 MB）实际转换产物 |

## 目录结构

```
BGZLoop/
├── README.md / package.json / tsconfig.json / LICENSE / .gitignore
├── src/                # 全 TypeScript 源码（strict）
│   ├── core/bgz-magic.ts # .bgz magic（webp / h264）与统一嗅探 sniffBgz
│   ├── core/bg-loop.ts # webp 帧包运行时：BgLoop 类 + <bg-loop> 自定义元素 + parseBgz
│   ├── core/bg-video.ts # h264 帧包运行时：BgVideo 类 + <bg-video> 自定义元素 + parseBgzH264 + WebCodecs 引擎
│   ├── index.ts        # 主入口
│   ├── plugin.ts       # Vue 安装插件 + isBgLoopTag
│   ├── vue/BgLoopView.ts    # Vue 3 组件
│   └── react/BgLoopView.tsx # React 组件
├── scripts/            # 构建脚本：build.mjs（esbuild + tsc 声明 + 兼容入口）
├── examples/vue3/      # Vue 3 + Vite 示例（以三方包方式安装 bgzloop）
├── examples/react/     # React + Vite 示例（以三方包方式安装 bgzloop）
├── bgpack/             # 核心包：pack.py / pack_h264.py / unpack.py / bg-loop.js · bg-video.js(生成) / build_view.py / view.html（统一查看器）· view-video.html(旧链接跳转壳) · probe.html
├── assets/             # 成品素材
│   ├── src/            # 源视频：bg.mp4、demo2.mp4（不随 npm 发布）
│   ├── webp/           # webp 帧包：bg.bgz、demo2.bgz、bg.delta*.bgz + 各自 <stem>.poster.webp
│   ├── h264/           # h264 帧包：bg.bgz、demo2.bgz、bg.1080p.bgz + 各自 <stem>.poster.webp
│   │                   #   bg.1080p：1920×1080 / 15 fps / 194 帧 / GOP 15 / crf 23
│   └── sample-unpacked/ # unpack.py 解包示例输出
├── demo/               # 页面背景实播演示：index.html（webp 帧包）、video.html（h264 帧包，含 HUD）
├── docs/               # SPEC-webp / SPEC-h264 / DESIGN / BENCHMARK / FAQ
│   ├── PLAN-h264-WEBCODECS.md
│   └── notes/          # 调研笔记
├── report/             # 可行性报告与自动生成器
├── tests/              # 一键测试、规范单测、浏览器 E2E、截图工具
└── research/           # 调研与对比测试
    ├── bench/          # headless 基准台、用例与原始数据（历史数据文件名沿用 bgz2*.json）
    ├── assets/         # 候选格式资产（各 profile 的 pack.bgz / pack.zip；h264/ 下为 h264 帧包）
    ├── frames/         # 画质对比图与拼图
    ├── gen_assets.py   # 候选资产生成器（可重建各 profile 下可再生的 frames/ 目录）
    └── analyze.py      # 基准结果汇总
```

> `research/assets/<profile>/frames/`（约 66 MB 逐帧 WebP 中间产物）未随项目迁移；需要逐帧原件时运行 `python3 research/gen_assets.py <profile>` 即可重建。

## 常用命令

```bash
npm run typecheck        # TypeScript 严格类型检查
npm run build            # 打包 dist/（ESM + CJS + Vue/React 入口 + tsc 生成的 .d.ts）并刷新 bgpack/bg-loop.js / bg-video.js
npm pack                 # 生成可发布的 .tgz 包并预览内容
npm test                 # 一键跑全部测试（或 bash tests/run_all.sh）
npm run test:spec        # 仅规范与转换器单测
npm run test:e2e         # 仅浏览器 E2E
npm run bench            # 全量对比基准
npm run report           # 重建 report/index.html
npm run build:viewer     # 由 bg-loop.js / bg-video.js 重新生成 view.html（统一查看器）与 probe.html
npm run convert -- assets/src/demo2.mp4 -o assets/webp/demo2.bgz --height 540 --fps 10
python3 bgpack/pack_h264.py assets/src/bg.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
python3 bgpack/pack_h264.py assets/src/bg.mp4 -o assets/h264/bg.1080p.bgz --width 1920 --height 1080 --fps 15  # 1080p 版
python3 research/gen_assets.py h264   # 重建 h264 基准素材（research/assets/h264/，已 gitignore）
```

## 关键参数建议

- 推荐默认：`--height 540 --fps 10 --quality 70`（960×540 / 10fps，30fps 输出下每帧停 3 帧，节奏均匀）。
- 画质优先：`--fps 15 --quality 72`；体积优先：`--height 360 --fps 10`。
- 页面默认 `<bg-loop src="...">`（`backing=viewport` + `worker` 开），不要用 `backing="source"`。
- 源视频若带音轨会自动忽略；无色彩标签时默认 BT.601 解码，可用 `--color-matrix bt709` 对齐特定播放器。

## 许可

MIT，见 `LICENSE`。
