export {
  BgLoop,
  BgLoopElement,
  parseBgz,
  sniffBgz,
  BgzLoop,
  defineBgLoopTag,
  isBgLoopTag,
} from './plugin.js';
export {
  BgVideo,
  BgVideoElement,
  defineBgVideoTag,
  parseBgzH264,
  parseBgz2,
} from './plugin.js';
export type { BgzCodec, BgzSniff } from './plugin.js';
export type {
  BgzManifest,
  BgLoopEvent,
  BgLoopEventHandler,
  BgLoopOptions,
  BgLoopStats,
  ResolvedBgLoopOptions,
  VueAppLike,
  BgzLoopPlugin,
} from './plugin.js';
export type {
  BgVideoEvent,
  BgVideoEventHandler,
  BgVideoManifest,
  BgVideoOptions,
  BgVideoStats,
  ResolvedBgVideoOptions,
} from './plugin.js';
export { default } from './plugin.js';

export const version = '0.1.0';
