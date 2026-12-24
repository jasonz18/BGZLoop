import type { DefineComponent } from 'vue';
import type { BgLoop, BgLoopStats, BgzManifest } from './index';

export interface BgLoopViewProps {
  src: string;
  paused?: boolean;
  speed?: number;
  ahead?: number;
  backing?: 'viewport' | 'source';
  worker?: boolean;
  maxFps?: number;
  dprCap?: number;
  smooth?: boolean;
  fit?: 'cover' | 'fill';
  poster?: string;
  background?: string;
}

export interface BgLoopViewInstance {
  readonly player: BgLoop | null;
  readonly isReady: boolean;
  pause(): void;
  resume(): void;
  setSpeed(v: number): void;
  resize(): void;
  getStats(): Promise<BgLoopStats | null>;
  resetStats(): void;
}

export declare const BgLoopView: DefineComponent<BgLoopViewProps>;
export default BgLoopView;

export type { BgLoop, BgLoopStats, BgzManifest };
