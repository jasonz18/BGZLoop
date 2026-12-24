# BGZLoop · Vue 3 示例

以 **npm 三方包** 的方式接入 `bgzloop`，而不是相对路径引用源码。

## 运行

先在仓库根目录构建可发布产物，再启动示例：

```bash
cd ../..
npm install && npm run build
cd examples/vue3
npm install
npm run dev          # http://127.0.0.1:5173
```

`npm run dev` / `npm run build` 会自动把 `../../assets/` 中的 `.bgz` 与 poster 复制到 `public/bgz/`，模拟线上把帧包放在静态资源目录下的用法。

## 三方包用法

```js
// main.js
import { createApp } from 'vue';
import { BgzLoop } from 'bgzloop';
import App from './App.vue';

createApp(App).use(BgzLoop).mount('#app');
```

```vue
<!-- App.vue -->
<script setup>
import { ref } from 'vue';
import { BgLoopView } from 'bgzloop/vue';

const loop = ref(null);
</script>

<template>
  <div style="position:relative;width:100%;height:100vh;overflow:hidden">
    <BgLoopView
      ref="loop"
      src="/bgz/bg.bgz"
      poster="/bgz/bg.poster.webp"
      :paused="false"
      :speed="1"
      @ready="(manifest) => console.log('就绪', manifest)"
      @error="(err) => console.error(err)"
    />
  </div>
</template>
```

- `app.use(BgzLoop)` 注册 `<bg-loop>` 自定义元素并配置 Vue 模板编译器；
- `BgLoopView` 组件封装了 canvas 生命周期、props 响应、ResizeObserver 与 `ready/error/decode-error/worker-fallback` 事件；
- 组件 ref 暴露 `pause()`、`resume()`、`setSpeed(v)`、`resize()`、`getStats()`、`resetStats()`、`player`、`isReady`；
- 在纯 JS / 非 Vue 项目里可直接 `import { BgLoop, parseBgz } from 'bgzloop'`。

外部项目安装发布版：

```bash
npm install bgzloop vue
```
