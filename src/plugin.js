import { BgLoop, BgLoopElement, parseBgz } from '../bgpack/bg-loop.js';

/** 注册 <bg-loop> 自定义元素（重复调用安全） */
export function defineBgLoopTag() {
  if (typeof customElements !== 'undefined' && !customElements.get('bg-loop')) {
    customElements.define('bg-loop', BgLoopElement);
  }
}

/** 供 Vite / Vue 编译器配置 isCustomElement 使用 */
export function isBgLoopTag(tag) {
  return tag === 'bg-loop';
}

/**
 * Vue 3 安装插件：
 *   app.use(BgzLoop)
 * 注册 <bg-loop> 自定义元素，并让 Vue 模板编译器把它当作原生元素处理。
 * 主入口已导入 bg-loop.js，自定义元素在模块加载时即完成注册；
 * 显式调用 install 主要解决 Vue 模板的 isCustomElement 配置。
 */
export const BgzLoop = {
  install(app) {
    defineBgLoopTag();
    if (app && app.config && app.config.compilerOptions) {
      const prev = app.config.compilerOptions.isCustomElement;
      app.config.compilerOptions.isCustomElement = (tag) =>
        tag === 'bg-loop' || (typeof prev === 'function' ? prev(tag) : false);
    }
  },
};

export { BgLoop, BgLoopElement, parseBgz };
export default BgzLoop;
