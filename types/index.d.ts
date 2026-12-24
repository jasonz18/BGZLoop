export interface BgzManifest {
  v: number;
  w: number;
  h: number;
  fps: number;
  n: number;
  codec: string;
  q: number;
  loop: boolean;
  dur: number;
  durations?: number[];
  [key: string]: unknown;
}

export interface BgLoopStats {
  drawn: number;
  missed: number;
  resets: number;
  decodeMs: number;
  decodeCount: number;
}

export type BgLoopEvent =
  | { type: 'ready'; detail: BgzManifest }
  | { type: 'error'; detail: string | Error }
  | { type: 'worker-fallback'; detail: unknown }
  | { type: 'decode-error'; detail: { idx: number; message?: string; err?: unknown } };

export interface BgLoopOptions {
  src: string | ArrayBuffer;
  canvas: HTMLCanvasElement;
  worker?: boolean;
  ahead?: number;
  speed?: number;
  paused?: boolean;
  backing?: 'viewport' | 'source';
  maxFps?: number;
  dprCap?: number;
  smooth?: boolean;
  onEvent?: (ev: BgLoopEvent | { type: string; detail?: any }) => void;
}

export declare function parseBgz(buffer: ArrayBuffer | Uint8Array): {
  manifest: BgzManifest;
  frameBlob: (i: number) => Blob;
};

export declare class BgLoop {
  constructor(o: BgLoopOptions);
  opts: Required<Omit<BgLoopOptions, 'src' | 'canvas' | 'onEvent'>> & { src: string | ArrayBuffer };
  canvas: HTMLCanvasElement;
  manifest: BgzManifest | null;
  stats: BgLoopStats;
  ready: Promise<BgzManifest>;
  start(): Promise<void>;
  stop(): void;
  pause(): void;
  resume(): void;
  setSpeed(v: number): void;
  resize(): void;
  resetStats(): void;
  getStats(): Promise<BgLoopStats>;
  destroy(): void;
}

export declare class BgLoopElement extends HTMLElement {
  canvas: HTMLCanvasElement;
  player: BgLoop | null;
  fit: 'cover' | 'fill';
  static get observedAttributes(): string[];
}

export declare function defineBgLoopTag(): void;
export declare function isBgLoopTag(tag: string): boolean;

export interface BgzLoopPlugin {
  install(app: { config?: { compilerOptions?: { isCustomElement?: (tag: string) => boolean } } }): void;
}

export declare const BgzLoop: BgzLoopPlugin;
export declare const version: string;
export default BgzLoop;

declare global {
  interface HTMLElementTagNameMap {
    'bg-loop': BgLoopElement;
  }
}
