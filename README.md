# BGZLoop

> 把背景视频变成「低 CPU、无音轨、无时钟」的循环帧包，并用一个前端组件播放。

**BGZLoop** 面向无头、无 GPU、CPU 被合成/推流编码挤占的页面（如直播 Robot 背景）。它把视频预解码成逐帧 WebP 的 **`webp` 帧包**（单文件 `.bgz`），由 `<bg-loop>` 在 Worker + OffscreenCanvas 中预解码、按墙钟取帧、循环播放：不经过 `<video>`、没有音频时钟、解码落后就丢帧而不阻塞主线程。

另提供 **`h264` 帧包**（H.264 Annex-B 单文件 `.bgz` + WebCodecs `VideoDecoder` + `<bg-video>` / `BgVideo`）：同样在 Worker + OffscreenCanvas 中按墙钟取帧、单解码器无 flush 循环；体积约为同规格 webp 帧包的 50%（15fps 3.90 vs 7.86 MB）/ 70%（10fps 3.56 vs 5.08 MB），整机 CPU 与 webp 帧包同档（配对差在噪声内），代价是依赖浏览器 H.264 软解。

> **命名约定（v2.0）**：扩展名统一为 `.bgz`；容器头第 0~3 字节的 magic 直接写明负载 codec —— `webp`（WebP 帧包，v1 规范，原名 BGZ1）与 `h264`（H.264 帧包，v1 规范，原名 BGZ2）。读取端同时兼容旧 magic `BGZ1` / `BGZ2`（只读，不再写出）。成品分目录存放：`assets/webp/`、`assets/h264/`，poster 统一命名为 `<stem>.poster.webp`。

实测（Chrome 150 headless 软件合成，1920×1080 视口）：webp 帧包 10fps 推荐档 3 轮交错中位数 **0.39 核**（现网 1080p30 MP4 为 0.61 核，降 37%），主线程任务占比 **1.2%**；h264 帧包 GOP 15fps 为 **0.40 核 / task 1.19%**、10fps 为 **0.34 核 / task 1.09%**，0 丢帧、0 重置、无 >50ms 长帧，3 次跨轮接缝无停顿（`docs/BENCHMARK.md` §5、§7）。

## 快速开始

```bash
# 1. 视频 → webp 帧包（同时生成首帧静图 bg.poster.webp；无需 Python）
npx bgzpack convert background.mp4 -o assets/webp/bg.bgz --codec webp --height 540 --fps 10 --quality 70

# 2. 页面接入（无需打包器、零依赖）
#    <bg-loop src="assets/webp/bg.bgz"></bg-loop>
#    <script type="module" src="tools/bgzpack/internal/server/web/bg-loop.js"></script>

# 3. 本地可视化查看（双击打开也可，无需服务器）
open tools/bgzpack/view.html            # 拖入任意 .bgz 即循环播放（webp / h264 自动分流）

# 4. 解包逐帧查看（导出 f0000.webp… 与 manifest.json）
npx bgzpack unpack assets/webp/bg.bgz -o out/frames
```

`npx bgzpack` 来自 `npm install bgzloop` 随包分发的 Go 单文件二进制（跨平台自动选择）；在本仓库源码目录里等价命令为 `node bin/bgzpack.mjs …`。

h264 帧包（H.264 码流 + WebCodecs，体积更小，需要支持 `VideoDecoder` 与 H.264 的 Chrome）：

```bash
# 视频 → h264 帧包（默认 codec=h264、GOP gop15/crf23；同时生成 bg.poster.webp）
npx bgzpack convert background.mp4 -o assets/h264/bg.bgz --height 540 --fps 15

# 页面接入（无需打包器）
#    <bg-video src="assets/h264/bg.bgz"></bg-video>
#    <script type="module" src="tools/bgzpack/internal/server/web/bg-video.js"></script>

open tools/bgzpack/view.html           # 同一个查看器：拖入任意 .bgz（webp / h264 / 旧 BGZ1·BGZ2 均可）；.mp4/.webm 原片走原生 <video> 作画质对照
open tools/bgzpack/probe.html          # 终端能力自检（P0）：WebCodecs / H.264 / Worker，可拖入 .bgz（h264 帧包）实测解码，结果一键复制
```

`tools/bgzpack/view-video.html` 已不再重复打包：它只是约 0.7 KB 的跳转壳，旧链接/书签会自动跳到 `view.html`。

也可直接看 `tools/bgzpack/view.html`（离线查看器：拖入任意 `.bgz` 即循环播放）。

## 作为 npm 三方包使用

```bash
npm install bgzloop vue
```

主入口导出 `<bg-loop>` 自定义元素、`BgLoop` 类、`parseBgz`（webp 帧包）、`<bg-video>` 自定义元素、`BgVideo` 类、`parseBgzH264`（h264 帧包，旧名 `parseBgz2` 保留为别名）、`defineBgVideoTag`、`sniffBgz`（按 magic 嗅探 codec）与 Vue 插件 `BgzLoop`；`bgzloop/vue` 导出 Vue 3 组件 `BgzView`（推荐：自动嗅探 `.bgz` 容器头并调度 webp/h264 运行时）、`BgLoopView`（webp 帧包）与 `BgVideoView`（h264 帧包，底层 `BgVideo`/WebCodecs）；`vue` 为可选 peerDependency，不使用 Vue 时不会加载。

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
import { BgzView } from 'bgzloop/vue';

const loop = ref(null);
</script>

<template>
  <div style="position:relative;height:100vh">
    <BgzView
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

`BgzView` 会自动嗅探 `.bgz` 容器头：`webp` → `BgLoopView`，`h264` → `BgVideoView`，业务方无需关心 codec；嗅探完成前或嗅探失败时展示 `poster`，失败时 `@error` 收到带 `code`（`fetch-error` / `invalid-pack`）的 `Error`，ref 额外暴露 `codec`（`webp` / `h264` / `null`）与联合类型 `player`。`BgVideoView`（h264 帧包）与 `BgLoopView` 的 props / 事件 / ref 方法完全一致，也仍单独导出；浏览器不支持 WebCodecs 或 H.264 解码时，`ready` 会 reject 并通过 `@error` 传入带 `code`（`no-webcodecs` / `unsupported-codec`）的 `Error`，调用方可保留 poster 或改用 WebP 帧包 / `BgLoopView`：

```vue
<script setup>
import { ref } from 'vue';
import { BgVideoView } from 'bgzloop/vue';

const video = ref(null);
</script>

<template>
  <div style="position:relative;height:100vh">
    <BgVideoView
      ref="video"
      src="/bgz/bg.bgz"
      poster="/bgz/bg.poster.webp"
      @ready="(m) => console.log('manifest', m)"
      @error="(e) => console.error(e)"
    />
  </div>
</template>
```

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
npm run build       # esbuild 产出 dist/（ESM + CJS + Vue/React 入口 + .d.ts）
npm run copy:cli    # 把 6 平台 Go 二进制同步到 bin/（prepack 自动执行）
npm pack            # 生成 bgzloop-0.1.0.tgz，发布前预览包内容
npm publish         # 发布到 npm（prepublishOnly 自动执行 build + test）
```

`package.json` 的 `exports` 映射：`bgzloop` / `bgzloop/core` → `dist/bgzloop.{js,cjs}`，`bgzloop/vue` → `dist/vue.{mjs,cjs}`，`bgzloop/react` → `dist/react.{mjs,cjs}`，`bgzloop/bgzpack`（→ `bin/bgzpack.mjs`，跨平台 Go CLI 启动器）、`bgzloop/bin/*`（各平台预编译二进制）、`bgzloop/bgpack/bg-loop.js`、`bgzloop/bgpack/bg-video.js`（→ `tools/bgzpack/internal/server/web/bg-{loop,video}.js`，旧 specifier 保持不变）、`bgzloop/view.html`（→ `tools/bgzpack/view.html`）、`bgzloop/spec-webp`（`docs/SPEC-webp.md`）、`bgzloop/spec-h264`（`docs/SPEC-h264.md`）、`bgzloop/spec`（= spec-webp）与 `bgzloop/assets/*` 指向对应源资源。`bin` 字段注册 `bgzpack` 命令，`files` 只列出查看器与浏览器运行时所需的 `tools/bgzpack/` 产物：**npm 包不含任何 Python 脚本或导出，消费者只需 Go 二进制（随包）与 ffmpeg/ffprobe/cwebp**。

源码侧的 Python 参考实现（`pack.py` / `pack_h264.py` / `pack_delta.py` / `unpack.py`）已统一迁到 `tools/bgzpack/python/`，仅作为 Go 版逐字节对照基准与维护脚本使用，不随 npm 包分发；查看器生成脚本为 `tools/bgzpack/scripts/build_view.py`。

## 客户交付：bgzpack（Go 单文件 CLI + 本地 UI）

不需要 Python / Go 环境：npm 安装后 `npx bgzpack` 即调起随包的 Go 工具；也可单独下载 `tools/bgzpack/` 产出的单文件可执行文件（约 3–7 MB，不含随包 ffmpeg 时），既是 CLI 也是本地图形界面。参数与源码侧 `pack_h264.py` / `pack.py` 一一对应，**同环境下产物逐字节一致**（`scripts/test.sh` 守护），`unpack` 逐帧结果与 `unpack.py` 逐字节一致。

```bash
cd tools/bgzpack
go test ./...                       # Go 单测（切 AU / 容器 / server 路由 / 文件名安全化）
bash scripts/test.sh                # 单测 + 与 Python 版逐字节对比（h264×4 组 + webp）+ 规范断言
bash scripts/build-release.sh       # 交叉编译 macOS / Windows / Linux × amd64/arm64 → dist/*.zip

# CLI（convert / inspect / unpack / doctor / ui / view / probe / version）
./dist/darwin_amd64/bgzpack convert assets/src/bg.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
./dist/darwin_amd64/bgzpack convert assets/src/bg.mp4 -o assets/webp/bg.bgz --codec webp --height 540 --fps 10
./dist/darwin_amd64/bgzpack inspect assets/h264/bg.bgz
./dist/darwin_amd64/bgzpack unpack assets/webp/bg.bgz -o out/frames
./dist/darwin_amd64/bgzpack view assets/h264/bg.bgz     # 独立查看器（拖放播放 webp/h264/原片，同 tools/bgzpack/view.html）
./dist/darwin_amd64/bgzpack probe                       # 终端能力自检（WebCodecs / H.264 / Worker，可拖入 .bgz 实测）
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
| ① 转换方式 | `bin/bgzpack.mjs`、`tools/bgzpack/internal/bgz/webp.go`（源码侧参考实现 `tools/bgzpack/python/pack.py`） | Go CLI `convert --codec webp`：ffmpeg 解帧 → cwebp 编码独立 WebP → `webp` 帧包；支持尺寸/fps/q/片段/色彩矩阵、确定性输出、poster 导出；npm 包随附 6 平台二进制，无需 Python |
| ①' h264 转换与播放 | `tools/bgzpack/internal/bgz/h264.go`、`docs/SPEC-h264.md`、`src/core/bg-video.ts`、`tools/bgzpack/view.html` | Go CLI 默认 `convert` 生成 `h264` 帧包（H.264 Annex-B 按 AU 切片 + manifest + poster，`-fflags +bitexact` 确定性）；`BgVideo` / `<bg-video>`：VideoDecoder 单解码器无 flush 循环、`fed` 全局单调 timestamp、`decodeQueueSize<6` 背压、窗口外 `VideoFrame` 即时 `close()`；Worker+OffscreenCanvas 默认、主线程同引擎降级 |
| ② 文件规范 | `docs/SPEC-webp.md`、`docs/SPEC-h264.md` | `.bgz` 统一容器：magic 标识 codec（`webp` / `h264`）、小端头、manifest、u32 偏移表、独立 WebP 帧 / Annex-B 访问单元、播放/循环语义、校验清单、STORE zip 兼容变体；读取端兼容旧 magic `BGZ1` / `BGZ2` |
| ③ 前端组件 | `src/core/bg-loop.ts`、`src/core/bg-video.ts`、`src/core/bgz-magic.ts` | TypeScript 严格模式实现：`<bg-loop>`/`<bg-video>` 自定义元素 + `BgLoop`/`BgVideo` 类；Worker+OffscreenCanvas 默认，主线程回退；环形预解码缓冲、墙钟取帧、丢帧不阻塞、坏帧容错；`sniffBgz` 统一嗅探 magic；页面切后台自动停表（`visibilitychange`）、单拍间隔 >64ms 视为挂起不计入时间轴，回到前台从原帧续播（详见 FAQ「页面切到后台一段时间，回来会卡顿吗？」） |
| ④ 本地可视化 | `tools/bgzpack/view.html`、`tools/bgzpack/probe.html`、`tools/bgzpack/scripts/build_view.py`、`tools/bgzpack/internal/bgz/unpack.go` | 独立拖放播放器（`file://` 直接打开，或 `bgzpack view` 启动本地服务；`.bgz` 按 magic 自动选引擎，mp4 原片走原生 `<video>` 对照）、终端能力自检、查看器生成脚本、Go CLI `unpack` 逐帧解包（与 `tools/bgzpack/python/unpack.py` 逐字节一致；缩略图拼图仅源码侧 Python Pillow） |
| ④' npm 包与框架示例 | `src/`、`tsconfig.json`、`scripts/build.mjs`、`examples/vue3/`、`examples/react/` | 全 TypeScript 源码（ESM/CJS 双格式 + `tsc` 生成声明）、Vue 3 组件 `BgzView`（统一自动嗅探）/ `BgLoopView` / `BgVideoView`、React 组件 `BgLoopView`、安装插件、以三方包方式接入的 Vite 示例 |
| ⑤ 测试用例 | `tests/run_all.sh`、`tests/test_spec.py`、`tests/test_h264_spec.py`、`tests/test_view.mjs`、`tests/test_demo.mjs`、`tests/test_bgvideo.mjs`、`tests/test_visibility.mjs`、`tests/test_vue_views.mjs`、`tests/test_vue_auto_view.mjs` | webp 帧包单测 9 项（含旧 magic `BGZ1` 兼容）+ h264 帧包单测 7 项（含旧 magic `BGZ2` 兼容）+ 统一查看器 E2E + 组件 E2E（含旧 magic 运行时兼容）+ h264 播放器 E2E（循环两轮、暂停/恢复、resize、backing、`no-webcodecs`/`unsupported-codec`、损坏流 `decode-error`、`<bg-video>`）+ 后台/前台切换 E2E（隐藏停表、回前台 0 丢帧 0 重置、无 `visibilitychange` 时时钟补差不触发 resync 风暴）+ Vue 组件 E2E（`BgLoopView` webp / `BgVideoView` h264：ready、播放、prop 暂停恢复、ref API、错误分支）+ 统一组件 `BgzView` E2E（自动嗅探分流 h264/webp、codec/player 暴露、poster 占位、非法帧包 `invalid-pack`） |
| ⑥ Go 转换器 / 随包 CLI | `tools/bgzpack/`、`tools/bgzpack/scripts/`、`bin/bgzpack.mjs` | Go 单文件 CLI + 本地 Web UI + 独立查看器 + 能力自检（`convert` / `inspect` / `unpack` / `doctor` / `ui` / `view` / `probe`），复刻 `tools/bgzpack/python/` 下 `pack_h264.py` / `pack.py` / `unpack.py` 的参数与产物并逐字节对齐，`view` 与 `tools/bgzpack/view.html` 同源；内嵌 `<bg-video>` / `<bg-loop>` 实时预览；`build-release.sh` 交叉编译 macOS / Windows / Linux（amd64 + arm64），`copy-cli.mjs` 同步进 npm 包 `bin/` |
| 设计文档 | `docs/DESIGN.md`、`docs/FAQ.md` | 架构取舍（viewport vs source、Worker vs 主线程）、调参与常见问题 |
| 成品示例 | `assets/webp/{bg,demo2}.bgz`、`assets/h264/{bg,demo2,bg.1080p}.bgz` + 各自 `<stem>.poster.webp`；原片在 `assets/src/` | 复杂粒子光球与平滑渐变波纹的 webp 帧包（5.08 MB / 0.86 MB）与 h264 帧包（3.90 MB / 0.96 MB / 1080p 10.41 MB）实际转换产物 |

## 目录结构

```
BGZLoop/
├── README.md / package.json / package-lock.json / tsconfig.json / LICENSE / .gitignore
├── src/                       # 全 TypeScript 源码（strict）
│   ├── index.ts               # 主入口（<bg-loop>、<bg-video>、parseBgz、parseBgzH264、sniffBgz 等）
│   ├── plugin.ts              # Vue 安装插件 BgzLoop + isBgLoopTag
│   ├── core/
│   │   ├── bgz-magic.ts       # .bgz magic（webp / h264）与统一嗅探 sniffBgz
│   │   ├── bg-loop.ts         # webp 帧包运行时：BgLoop 类 + <bg-loop> + parseBgz
│   │   └── bg-video.ts        # h264 帧包运行时：BgVideo 类 + <bg-video> + parseBgzH264 + WebCodecs 引擎
│   ├── vue/index.ts           # Vue 入口（导出 BgzView / BgLoopView / BgVideoView）
│   ├── vue/BgzView.ts         # Vue 3 统一组件（自动嗅探 codec，内部调度下面两个视图）
│   ├── vue/BgLoopView.ts      # Vue 3 组件（webp 帧包）
│   ├── vue/BgVideoView.ts     # Vue 3 组件（h264 帧包）
│   └── react/BgLoopView.tsx   # React 组件
├── bin/                       # npm 随包 Go CLI
│   ├── bgzpack.mjs            # 跨平台启动器（npx bgzpack / bin 字段入口）
│   └── <os>_<arch>/           # 6 平台预编译二进制（由 copy-cli.mjs 同步，已 gitignore）
├── scripts/
│   ├── build.mjs              # 构建：esbuild + tsc 声明 + 刷新 tools/bgzpack/internal/server/web/*.js
│   └── copy-cli.mjs           # 把 tools/bgzpack/dist 的 6 平台二进制同步到 bin/
├── examples/
│   ├── vue3/                  # Vue 3 + Vite 示例（以三方包方式安装 bgzloop）
│   └── react/                 # React + Vite 示例（以三方包方式安装 bgzloop）
├── assets/                    # 成品素材
│   ├── src/                   # 源视频：bg.mp4、demo2.mp4、demo2.poster.miora（不随 npm 发布）
│   ├── webp/                  # webp 帧包：bg.bgz、demo2.bgz、bg.delta.bgz、bg.delta.1080p.bgz + 各自 <stem>.poster.webp
│   ├── h264/                  # h264 帧包：bg.bgz、demo2.bgz、bg.1080p.bgz + 各自 <stem>.poster.webp
│   │                          #   bg.1080p：1920×1080 / 15 fps / 194 帧 / GOP 15 / crf 23
│   └── sample-unpacked/       # unpack.py 解包示例输出（f0030.webp + manifest.json）
├── docs/
│   ├── SPEC-webp.md / SPEC-h264.md   # 两类 .bgz 帧包规范
│   ├── DESIGN.md / FAQ.md / BENCHMARK.md / PLAN-h264-WEBCODECS.md
│   └── notes/                 # 调研笔记（.miora）
├── tests/
│   ├── run_all.sh             # 一键测试入口
│   ├── test_spec.py / test_h264_spec.py       # webp / h264 容器与转换器单测
│   ├── test_view.mjs / test_demo.mjs          # 统一查看器 E2E 与 webp 运行时冒烟（test_demo 自带内联测试页）
│   ├── test_bgvideo.mjs / test_visibility.mjs # h264 播放器与前后台切换 E2E
│   └── shot.mjs               # 截图工具
├── tools/bgzpack/             # 客户交付：Go 单文件 CLI + 本地 Web UI + 独立查看器
│   ├── main.go / go.mod / README.md
│   ├── view.html / view-video.html / probe.html # 独立查看器、旧链接跳转壳与能力自检页（可双击打开；probe 命令直达 /probe）
│   ├── python/                # Python 参考实现：pack.py / pack_h264.py / pack_delta.py / unpack.py（逐字节对照基准）
│   ├── internal/
│   │   ├── bgz/               # 容器读写、webp / h264 切分、inspect、unpack、能力探测（含 *_test.go）
│   │   ├── server/            # 本地 UI 服务与路由 + viewer.go（含 *_test.go）
│   │   │   └── web/           # 内嵌 UI 与运行时：index.html / view.html / probe.html / bg-loop.js / bg-video.js
│   │   └── toolchain/         # ffmpeg / ffprobe / cwebp 查找与 go:embed 内嵌解包（bundle/）
│   ├── scripts/               # test.sh / build-release.sh / build_view.py / sync-web.sh
│   ├── docs/                  # UI 截图（ui-h264.png / ui-webp.png / ui-fullscreen.png）
│   └── dist/                  # 交叉编译产物（各平台可执行文件与 *.zip，已 gitignore）
└── dist/                      # npm run build 产物（ESM/CJS + Vue/React 入口 + types/，已 gitignore）
```

`node_modules/`、`*.tgz` 与 `tools/bgzpack/third_party/` 为依赖或本地构建/随包工具目录，均已 gitignore，故不列入上表。

## 常用命令

```bash
npm run typecheck        # TypeScript 严格类型检查
npm run build            # 打包 dist/（ESM + CJS + Vue/React 入口 + tsc 生成的 .d.ts）并刷新 tools/bgzpack/internal/server/web/bg-loop.js / bg-video.js
npm run build:cli        # 交叉编译 6 平台 Go 二进制到 tools/bgzpack/dist/
npm run copy:cli         # 同步 6 平台二进制到 bin/（prepack 自动执行）
npm pack                 # 生成可发布的 .tgz 包并预览内容
npm test                 # 一键跑全部测试（或 bash tests/run_all.sh）
npm run test:spec        # 仅规范与转换器单测
npm run test:e2e         # 仅浏览器 E2E
npm run test:go          # Go 单测 + 与源码侧 Python 版逐字节对比
npm run build:viewer     # 源码维护：由 bg-loop.js / bg-video.js 重新生成 tools/bgzpack/view.html、probe.html 与内嵌副本
npm run convert -- assets/src/demo2.mp4 -o assets/webp/demo2.bgz --height 540 --fps 10   # Go CLI（webp）
npm run unpack -- assets/webp/bg.bgz -o out/frames                                      # Go CLI 解包
npx bgzpack convert assets/src/bg.mp4 -o assets/h264/bg.bgz --height 540 --fps 15
npx bgzpack convert assets/src/bg.mp4 -o assets/h264/bg.1080p.bgz --width 1920 --height 1080 --fps 15  # 1080p 版
npx bgzpack view assets/webp/bg.bgz                                          # 独立查看器（拖放播放 /probe 能力自检）
npx bgzpack probe                                                           # 终端能力自检（WebCodecs / H.264 / Worker，可拖入 .bgz 实测）
```

用户侧转换与解包全部走 Go CLI（`npx bgzpack`），无需 Python；上表末尾及 `npm run build:viewer` / `test:spec` 中的 Python 仅用于源码维护与字节对照基准，不随 npm 包分发。

## 关键参数建议

- 推荐默认：`--height 540 --fps 10 --quality 70`（960×540 / 10fps，30fps 输出下每帧停 3 帧，节奏均匀）。
- 画质优先：`--fps 15 --quality 72`；体积优先：`--height 360 --fps 10`。
- 页面默认 `<bg-loop src="...">`（`backing=viewport` + `worker` 开），不要用 `backing="source"`。
- 源视频若带音轨会自动忽略；无色彩标签时默认 BT.601 解码，可用 `--color-matrix bt709` 对齐特定播放器。

## 许可

MIT，见 `LICENSE`。
