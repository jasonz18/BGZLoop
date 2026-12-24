import type { CSSProperties, ForwardRefExoticComponent, RefAttributes } from 'react';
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
  className?: string;
  style?: CSSProperties;
  onReady?: (manifest: BgzManifest) => void;
  onError?: (err: unknown) => void;
  onDecodeError?: (detail: { idx: number; message?: string; err?: unknown }) => void;
  onWorkerFallback?: (detail: unknown) => void;
}

export interface BgLoopViewHandle {
  readonly player: BgLoop | null;
  readonly isReady: boolean;
  pause(): void;
  resume(): void;
  setSpeed(v: number): void;
  resize(): void;
  getStats(): Promise<BgLoopStats | null>;
  resetStats(): void;
}

export declare const BgLoopView: ForwardRefExoticComponent<BgLoopViewProps & RefAttributes<BgLoopViewHandle>>;
export default BgLoopView;

export type { BgLoop, BgLoopStats, BgzManifest };
