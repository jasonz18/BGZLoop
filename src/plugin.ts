import { BgLoop, BgLoopElement, parseBgz } from './core/bg-loop.js';
import { BgVideo, BgVideoElement, defineBgVideoTag, parseBgz2, parseBgzH264 } from './core/bg-video.js';
import { sniffBgz } from './core/bgz-magic.js';

export { BgLoop, BgLoopElement, parseBgz, sniffBgz };
export type { BgzManifest, BgLoopEvent, BgLoopEventHandler, BgLoopOptions, BgLoopStats, ResolvedBgLoopOptions } from './core/bg-loop.js';
export type { BgzCodec, BgzSniff } from './core/bgz-magic.js';

export { BgVideo, BgVideoElement, defineBgVideoTag, parseBgzH264, parseBgz2 };
export type { BgVideoEvent, BgVideoEventHandler, BgVideoManifest, BgVideoOptions, BgVideoStats, ResolvedBgVideoOptions } from './core/bg-video.js';

/** 注册 <bg-loop> 自定义元素（重复调用安全） */
export function defineBgLoopTag(): void {
  if (typeof customElements !== 'undefined' && !customElements.get('bg-loop')) {
    customElements.define('bg-loop', BgLoopElement);
  }
}

/** 供 Vite / Vue 编译器配置 isCustomElement 使用 */
export function isBgLoopTag(tag: string): boolean {
  return tag === 'bg-loop';
}

export interface VueAppLike {
  config?: {
    compilerOptions?: {
      isCustomElement?: (tag: string) => boolean;
    };
  };
}

export interface BgzLoopPlugin {
  install(app: VueAppLike): void;
}

/**
 * Vue 3 安装插件：
 *   app.use(BgzLoop)
 * 注册 <bg-loop> 自定义元素，并让 Vue 模板编译器把它当作原生元素处理。
 * 主入口已导入核心运行时，自定义元素在模块加载时即完成注册；
 * 显式调用 install 主要解决 Vue 模板的 isCustomElement 配置。
 */
export const BgzLoop: BgzLoopPlugin = {
  install(app: VueAppLike): void {
    defineBgLoopTag();
    if (app && app.config && app.config.compilerOptions) {
      const prev = app.config.compilerOptions.isCustomElement;
      app.config.compilerOptions.isCustomElement = (tag: string): boolean =>
        tag === 'bg-loop' || (typeof prev === 'function' ? prev(tag) : false);
    }
  },
};

export default BgzLoop;
