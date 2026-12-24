import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type CSSProperties } from 'react';
import { BgLoop, type BgLoopEvent, type BgLoopStats, type BgzManifest } from '../core/bg-loop.js';

const NS = 'bgzloop';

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

/**
 * React 组件封装：<BgLoopView src="/bg.bgz" />
 * 直接管理自有 canvas 与 BgLoop 实例；容器需有定位与尺寸，组件铺满父容器。
 * 每次重建（src / backing / worker / ahead / dprCap / maxFps / smooth 变化）都会换新 canvas，
 * 因为执行过 transferControlToOffscreen 的 canvas 无法二次 transfer 或 getContext。
 */
export const BgLoopView = forwardRef<BgLoopViewHandle, BgLoopViewProps>(function BgLoopView(props, ref) {
  const {
    src,
    paused = false,
    speed = 1,
    ahead = 6,
    backing = 'viewport',
    worker = true,
    maxFps = Infinity,
    dprCap = 1.5,
    smooth = true,
    fit = 'cover',
    poster = '',
    background = '#04101f',
    className = '',
    style,
    onReady,
    onError,
    onDecodeError,
    onWorkerFallback,
  } = props;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playerRef = useRef<BgLoop | null>(null);
  const readyRef = useRef(false);
  const cbRef = useRef({ onReady, onError, onDecodeError, onWorkerFallback });
  const [ready, setReady] = useState(false);
  cbRef.current = { onReady, onError, onDecodeError, onWorkerFallback };

  useImperativeHandle(ref, () => ({
    get player() { return playerRef.current; },
    get isReady() { return readyRef.current; },
    pause: () => playerRef.current?.pause(),
    resume: () => playerRef.current?.resume(),
    setSpeed: (v: number) => playerRef.current?.setSpeed(v),
    resize: () => playerRef.current?.resize(),
    getStats: () => (playerRef.current ? playerRef.current.getStats() : Promise.resolve(null)),
    resetStats: () => playerRef.current?.resetStats(),
  }), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !src) return undefined;
    let cancelled = false;
    const objectFit = fit === 'fill' ? 'fill' : 'cover';

    const cv = document.createElement('canvas');
    cv.className = `${NS}-canvas`;
    cv.setAttribute('part', 'canvas');
    cv.style.cssText = `position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:${objectFit};opacity:0;transition:opacity .25s linear;pointer-events:none`;
    host.appendChild(cv);
    canvasRef.current = cv;
    readyRef.current = false;
    setReady(false);

    const p = new BgLoop({
      src,
      canvas: cv,
      worker,
      ahead,
      speed,
      paused,
      backing,
      maxFps,
      dprCap,
      smooth,
      onEvent(ev: BgLoopEvent) {
        if (cancelled) return;
        if (ev.type === 'error') cbRef.current.onError?.(ev.detail);
        else if (ev.type === 'decode-error') cbRef.current.onDecodeError?.(ev.detail);
        else if (ev.type === 'worker-fallback') cbRef.current.onWorkerFallback?.(ev.detail);
      },
    });
    playerRef.current = p;

    p.ready.then((manifest: BgzManifest) => {
      if (cancelled || playerRef.current !== p) return;
      readyRef.current = true;
      setReady(true);
      cv.style.opacity = '1';
      cbRef.current.onReady?.(manifest);
      return p.start();
    }).catch((err: unknown) => {
      if (!cancelled) cbRef.current.onError?.(err);
    });

    let ro: ResizeObserver | null = null;
    if (backing === 'viewport' && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => p.resize());
      ro.observe(host);
    }

    return () => {
      cancelled = true;
      if (ro) ro.disconnect();
      p.destroy();
      cv.remove();
      if (playerRef.current === p) playerRef.current = null;
      canvasRef.current = null;
      readyRef.current = false;
    };
    // paused / speed / fit 由下方独立 effect 更新，避免无关重渲染重建播放器
  }, [src, worker, backing, ahead, maxFps, dprCap, smooth]);

  useEffect(() => {
    if (paused) playerRef.current?.pause();
    else playerRef.current?.resume();
  }, [paused]);

  useEffect(() => {
    playerRef.current?.setSpeed(speed);
  }, [speed]);

  useEffect(() => {
    if (canvasRef.current) canvasRef.current.style.objectFit = fit === 'fill' ? 'fill' : 'cover';
  }, [fit]);

  return (
    <div
      ref={hostRef}
      className={className ? `${NS}-root ${className}` : `${NS}-root`}
      style={{
        position: 'absolute', inset: '0', overflow: 'hidden', contain: 'strict',
        background, ...style,
      }}
    >
      {poster && !ready ? (
        <img
          src={poster}
          alt=""
          style={{
            position: 'absolute', inset: '0', width: '100%', height: '100%',
            display: 'block', objectFit: fit === 'fill' ? 'fill' : 'cover',
          }}
        />
      ) : null}
    </div>
  );
});

export default BgLoopView;
