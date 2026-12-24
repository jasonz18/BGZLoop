# BGZLoop · React 示例

以 **npm 三方包** 的方式接入 `bgzloop`。

## 运行

先在仓库根目录构建可发布产物，再启动示例：

```bash
cd ../..
npm install && npm run build
cd examples/react
npm install
npm run dev          # http://127.0.0.1:5174
```

`npm run dev` / `npm run build` 会自动把 `../../assets/` 中的 `.bgz` 与 poster 复制到 `public/bgz/`。

## 三方包用法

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

- `bgzloop/react` 导出 React 组件 `BgLoopView`，`react` 为可选 peerDependency（>=18）；
- props：`src`、`paused`、`speed`、`ahead`、`backing`、`worker`、`maxFps`、`dprCap`、`smooth`、`fit`、`poster`、`background`、`className`、`style`；
- 回调：`onReady`、`onError`、`onDecodeError`、`onWorkerFallback`；
- ref 暴露 `pause()`、`resume()`、`setSpeed(v)`、`resize()`、`getStats()`、`resetStats()`、`player`、`isReady`；
- 原生自定义元素用法：先 `import { defineBgLoopTag } from 'bgzloop'; defineBgLoopTag();`，再在 JSX 中写 `<bg-loop src="/bgz/bg.bgz" />`；若需监听 `bgloop:ready` / `bgloop:error`，用 ref + `addEventListener`（React 18/19 对自定义事件的绑定方式不同，addEventListener 最稳妥）。

外部项目安装发布版：

```bash
npm install bgzloop react react-dom
```
