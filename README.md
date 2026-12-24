# BGZLoop

> 把背景视频变成「低 CPU、无音轨、无时钟」的循环帧包，并用一个前端组件播放。

**BGZLoop** 面向无头、无 GPU、CPU 被合成/推流编码挤占的页面（如直播 Robot 背景）。它把视频预解码成逐帧 WebP 的 **BGZ1 单文件容器**（`.bgz`），由 `<bg-loop>` 在 Worker + OffscreenCanvas 中预解码、按墙钟取帧、循环播放：不经过 `<video>`、没有音频时钟、解码落后就丢帧而不阻塞主线程。

实测（Chrome 150 headless 软件合成，1920×1080 视口，10s×3 轮交错中位数）：现网 1080p30 MP4 占 **0.61 核**，推荐档位 BGZ 960×540/10fps 占 **0.39 核**（降 37%），主线程任务占比 **1.2%**，0 丢帧、无 >50ms 长帧。

## 快速开始

```bash
# 1. 视频 → BGZ 帧包（同时生成首帧静图 poster.webp）
python3 bgpack/pack.py background.mp4 -o bg.bgz --height 540 --fps 10 --quality 70

# 2. 页面接入（无需打包器、零依赖）
#    <bg-loop src="bg.bgz"></bg-loop>
#    <script type="module" src="bgpack/bg-loop.js"></script>

# 3. 本地可视化查看（双击打开也可，无需服务器）
python3 bgpack/build_view.py     # 如需重新生成独立查看器
open bgpack/view.html            # 拖入 .bgz 即循环播放

# 4. 解包逐帧查看
python3 bgpack/unpack.py bg.bgz -o out/frames --sheet out/contact.png
```

也可直接看 `demo/index.html`（`python3 -m http.server 8080` → `http://localhost:8080/demo/`）与 `report/index.html`（可行性报告与全量对比数据）。

## 作为 npm 三方包使用

```bash
npm install bgzloop vue
```

主入口导出 `<bg-loop>` 自定义元素、`BgLoop` 类、`parseBgz` 与 Vue 插件 `BgzLoop`；`bgzloop/vue` 导出 Vue 3 组件 `BgLoopView`（`vue` 为可选 peerDependency，不使用 Vue 时不会加载）。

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

## 打包与发布

```bash
npm run build       # esbuild 产出 dist/（ESM + CJS + Vue 入口 + .d.ts）
npm pack            # 生成 bgzloop-1.1.0.tgz，发布前预览包内容
npm publish         # 发布到 npm（prepublishOnly 自动执行 build + test）
```

`package.json` 的 `exports` 映射：`bgzloop` / `bgzloop/core` → `dist/bgzloop.{js,cjs}`，`bgzloop/vue` → `dist/vue.{mjs,cjs}`，`bgzloop/react` → `dist/react.{mjs,cjs}`，`bgzloop/pack.py`、`bgzloop/unpack.py`、`bgzloop/view.html`、`bgzloop/spec`、`bgzloop/assets/*` 指向对应源资源。

## 项目内容

| 模块 | 位置 | 说明 |
| --- | --- | --- |
| ① 转换方式 | `bgpack/pack.py` | ffmpeg 解帧 → cwebp 编码独立 WebP → BGZ1 容器；支持尺寸/fps/q/片段/色彩矩阵、确定性输出、首尾循环接缝诊断、poster 导出 |
| ② 文件规范 | `docs/BGZ1-SPEC.md` | BGZ1 协议：magic、小端头、manifest、u32 偏移表、独立 WebP 帧、播放/循环语义、校验清单、STORE zip 兼容变体 |
| ③ 前端组件 | `src/core/bg-loop.ts` | TypeScript 严格模式实现：`<bg-loop>` 自定义元素 + `BgLoop` 类；Worker+OffscreenCanvas 默认，主线程回退；环形预解码缓冲、墙钟取帧、丢帧不阻塞、坏帧容错。`bgpack/bg-loop.js` 由构建脚本自动生成，供页面与测试零构建引用 |
| ④ 本地可视化 | `bgpack/view.html`、`bgpack/unpack.py`、`demo/index.html` | 独立拖放播放器（`file://` 直接打开）、解包与缩略图拼图、页面背景实播演示与实时 HUD |
| ④' npm 包与框架示例 | `src/`、`tsconfig.json`、`scripts/build.mjs`、`examples/vue3/`、`examples/react/` | 全 TypeScript 源码（ESM/CJS 双格式 + `tsc` 生成声明）、Vue 3 / React 组件 `BgLoopView`、安装插件、以三方包方式接入的 Vite 示例 |
| ⑤ 测试用例 | `tests/run_all.sh`、`tests/test_spec.py`、`tests/test_view.mjs`、`tests/test_demo.mjs` | 协议/转换单测（7 项）+ 查看器 E2E + 组件 E2E（Worker、暂停恢复、切换后备、坏帧容错） |
| ⑥ 对比测试 | `research/bench/`、`report/index.html`、`docs/BENCHMARK.md` | 21 个候选格式的 headless 基准台、CDP CPU/主线程/抖动采样、3 轮交错中位数、自动生成的对比报告 |
| 设计文档 | `docs/DESIGN.md`、`docs/FAQ.md` | 架构取舍（viewport vs source、Worker vs 主线程）、调参与常见问题 |
| 成品示例 | `assets/bg.bgz`、`assets/demo2/demo2.bgz` + 各自 `.poster.webp` | 复杂粒子光球（5.08 MB）与平滑渐变波纹（0.86 MB）两份实际转换产物 |

## 目录结构

```
BGZLoop/
├── README.md / package.json / tsconfig.json / LICENSE / .gitignore
├── src/                # 全 TypeScript 源码（strict）
│   ├── core/bg-loop.ts # 运行时核心：BgLoop 类 + <bg-loop> 自定义元素 + parseBgz
│   ├── index.ts        # 主入口
│   ├── plugin.ts       # Vue 安装插件 + isBgLoopTag
│   ├── vue/BgLoopView.ts    # Vue 3 组件
│   └── react/BgLoopView.tsx # React 组件
├── scripts/            # 构建脚本：build.mjs（esbuild + tsc 声明 + 兼容入口）
├── examples/vue3/      # Vue 3 + Vite 示例（以三方包方式安装 bgzloop）
├── examples/react/     # React + Vite 示例（以三方包方式安装 bgzloop）
├── bgpack/             # 核心包：pack.py / unpack.py / bg-loop.js(生成) / build_view.py / view.html
├── assets/             # 成品素材
│   ├── bg.bgz, bg.poster.webp          # 推荐成品：粒子光球
│   ├── demo2/                          # 第二份素材：原片、BGZ、海报
│   └── sample-unpacked/                # unpack.py 解包示例输出
├── demo/               # 页面背景实播演示（含 HUD）
├── docs/               # BGZ1-SPEC / DESIGN / BENCHMARK / FAQ
│   └── notes/          # 调研笔记
├── report/             # 可行性报告与自动生成器
├── tests/              # 一键测试、规范单测、浏览器 E2E、截图工具
└── research/           # 调研与对比测试
    ├── bench/          # headless 基准台、用例与原始数据
    ├── assets/         # 候选格式资产（各 profile 的 pack.bgz / pack.zip / anim.webp / info.json）
    ├── frames/         # 画质对比图与拼图
    ├── gen_assets.py   # 候选资产生成器（可重建各 profile 下可再生的 frames/ 目录）
    └── analyze.py      # 基准结果汇总
```

> `research/assets/<profile>/frames/`（约 66 MB 逐帧 WebP 中间产物）未随项目迁移；需要逐帧原件时运行 `python3 research/gen_assets.py <profile>` 即可重建。

## 常用命令

```bash
npm run typecheck        # TypeScript 严格类型检查
npm run build            # 打包 dist/（ESM + CJS + Vue/React 入口 + tsc 生成的 .d.ts）并刷新 bgpack/bg-loop.js
npm pack                 # 生成可发布的 .tgz 包并预览内容
npm test                 # 一键跑全部测试（或 bash tests/run_all.sh）
npm run test:spec        # 仅规范与转换器单测
npm run test:e2e         # 仅浏览器 E2E
npm run bench            # 全量对比基准
npm run report           # 重建 report/index.html
npm run build:viewer     # 由 bg-loop.js 重新生成 view.html
npm run convert -- assets/demo2/demo2.mp4 -o assets/demo2/demo2.bgz --height 540 --fps 10
```

## 关键参数建议

- 推荐默认：`--height 540 --fps 10 --quality 70`（960×540 / 10fps，30fps 输出下每帧停 3 帧，节奏均匀）。
- 画质优先：`--fps 15 --quality 72`；体积优先：`--height 360 --fps 10`。
- 页面默认 `<bg-loop src="...">`（`backing=viewport` + `worker` 开），不要用 `backing="source"`。
- 源视频若带音轨会自动忽略；无色彩标签时默认 BT.601 解码，可用 `--color-matrix bt709` 对齐特定播放器。

## 许可

MIT，见 `LICENSE`。
