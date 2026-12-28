/*!
 * bg-loop.ts — 低 CPU 背景动画播放组件（BGZ 帧包运行时）
 *
 * 设计目标：在无头、无 GPU、CPU 被推流编码挤占的页面里，以最低开销循环播放一段背景动画。
 *
 *  - 数据格式：`webp` 帧包（`.bgz` 单文件容器，见 docs/SPEC-webp.md、tools/bgzpack/python/pack.py），
 *    magic "webp" + manifest + 每帧独立 WebP 静帧；兼容旧版 magic "BGZ1"。
 *  - 解码：createImageBitmap 在解码线程池完成；预解码 ahead 帧进环形缓冲，滑出窗口立即 close()。
 *  - 调度：墙钟取帧号；同一帧不重绘；解码没跟上就保持上一帧并记 missed，绝不在渲染回调里 await。
 *  - 绘制：优先 OffscreenCanvas + Worker（主线程零贴图开销，默认）；否则退回主线程 canvas 2D。
 *          默认 backing='viewport' 在 canvas 内直接输出到视口像素尺寸，避免合成器逐帧做整屏缩放栅格化。
 *
 * 用法：
 *   <script type="module" src="tools/bgzpack/internal/server/web/bg-loop.js"></script>
 *   <bg-loop src="assets/webp/bg.bgz"></bg-loop>
 *
 *   import { BgLoop } from 'bgzloop';
 *   const loop = new BgLoop({ src: 'assets/webp/bg.bgz', canvas });
 */

import { sniffBgz, magicText } from './bgz-magic.js';
export { sniffBgz } from './bgz-magic.js';
export type { BgzCodec, BgzSniff } from './bgz-magic.js';

/** 单次 tick 间隔超过该值视为「被挂起过」（后台节流 / 系统休眠 / 长阻塞 / 调试断点），这段空白不计入时间轴 */
const STALL_MS = 64;
/** 正常一次 tick 的名义推进量（ms） */
const TICK_NOMINAL = 16;

export interface BgzMotion {
  block: number;
  range: number;
  grid: [number, number];
  search?: number;
  stride?: number;
}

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
  mode?: 'webp' | 'mc_delta';
  quantStep?: number;
  residualQ?: number;
  gop?: number;
  motion?: BgzMotion;
  frameTypes?: string;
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

export type BgLoopEventHandler = (ev: BgLoopEvent) => void;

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
  onEvent?: BgLoopEventHandler;
}

export type ResolvedBgLoopOptions = Required<Omit<BgLoopOptions, 'onEvent'>>;

type WorkerInitMessage = {
  t: 'init';
  canvas: OffscreenCanvas;
  src: string | ArrayBuffer;
  opts: {
    w: number;
    h: number;
    ahead: number;
    speed: number;
    paused: boolean;
    backing: 'viewport' | 'source';
    maxFps: number;
    smooth: boolean;
  };
};

type WorkerMessage =
  | WorkerInitMessage
  | { t: 'start' | 'pause' | 'resume' | 'reset' | 'destroy' }
  | { t: 'speed'; v: number }
  | { t: 'resize'; w: number; h: number }
  | { t: 'stats'; reqId: number };

const zeroStats = (): BgLoopStats => ({ drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 });

/** 解析 webp 帧包容器头（magic "webp"，兼容旧版 "BGZ1"），返回 manifest 与按需切片的帧 Blob 读取器（主线程回退路径使用） */
export function parseBgz(buffer: ArrayBuffer | ArrayBufferView): {
  manifest: BgzManifest;
  frameBlob: (i: number) => Blob;
} {
  const u8 = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const kind = sniffBgz(u8);
  if (u8.length < 12 || !kind || kind.codec !== 'webp') {
    throw new Error('bg-loop: not a webp .bgz pack (magic "' + magicText(u8) + '")');
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const manLen = dv.getUint32(4, true);
  const manifest = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + manLen))) as BgzManifest;
  const n = manifest.n | 0;
  const offs = new Uint32Array(n);
  let p = 8 + manLen;
  for (let i = 0; i < n; i++, p += 4) offs[i] = dv.getUint32(p, true);
  const payload = new Blob([u8.slice(p)]);
  const total = u8.length - p;
  const frameBlob = (i: number): Blob => {
    const s = offs[i] ?? 0;
    const e = i + 1 < n ? (offs[i + 1] ?? total) : total;
    const mime = manifest.mode === 'mc_delta' ? 'application/octet-stream' : 'image/webp';
    return payload.slice(s, e, manifest.codec === 'webp' && mime === 'image/webp' ? 'image/webp' : mime);
  };
  return { manifest, frameBlob };
}

/* ------------------------------------------------------------------------------------------------
 * Worker 运行时（被 toString() 注入 Blob Worker，不能引用外部作用域）
 * ---------------------------------------------------------------------------------------------- */
function bgLoopWorker(): void {
  'use strict';

  type WorkerScope = {
    postMessage: (msg: unknown) => void;
    onmessage: ((e: { data: WorkerMessage }) => void | Promise<void>) | null;
    close: () => void;
    requestAnimationFrame?: (cb: (t: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  type Manifest = {
    n: number; w: number; h: number; fps: number; durations?: number[];
    mode?: string; quantStep?: number; gop?: number;
    motion?: { block: number; range: number; grid: [number, number] };
    frameTypes?: string; [k: string]: unknown;
  };
  type Stats = { drawn: number; missed: number; resets: number; decodeMs: number; decodeCount: number };
  type InitMsg = {
    t: 'init';
    canvas: OffscreenCanvas;
    src: string | ArrayBuffer;
    opts: { w: number; h: number; ahead: number; speed: number; paused: boolean; backing: 'viewport' | 'source'; maxFps: number; smooth: boolean };
  };
  type Msg = InitMsg
    | { t: 'start' | 'pause' | 'resume' | 'reset' | 'destroy' }
    | { t: 'speed'; v: number }
    | { t: 'resize'; w: number; h: number }
    | { t: 'stats'; reqId: number };

  const W = self as unknown as WorkerScope;
  const cache = new Map<number, ImageBitmap>();
  const pending = new Set<number>();
  const bad = new Set<number>();
  let canvas: OffscreenCanvas | null = null;
  let ctx: OffscreenCanvasRenderingContext2D | null = null;
  let man: Manifest | null = null;
  let offs: Uint32Array | null = null;
  let total = 0;
  let payload: Blob | null = null;
  let frameMs = 1000 / 15;
  let starts: Float64Array | null = null;
  let drawnIdx = -1;
  let lastDrawTs = -1e9;
  let lastTickNs = 0;
  /** 单次 tick 间隔超过该值视为「被挂起过」（后台定时器节流 / 系统休眠 / 长阻塞），这段空白不计入时间轴 */
  const STALL_MS = 64;
  /** 正常一次 tick 的名义推进量（ms） */
  const TICK_NOMINAL = 16;
  let timer = 0;
  let running = false;
  let destroyed = false;
  let t0 = 0;
  let offset = 0;
  let pausedAt: number | null = null;
  let paused = false;
  let speed = 1;
  let ahead = 6;
  let backing: 'viewport' | 'source' = 'viewport';
  let maxFps = Infinity;
  let smooth = true;
  let stats: Stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 };
  let statsTimer = 0;
  const schedule = (cb: (t: number) => void): number =>
    typeof W.requestAnimationFrame === 'function'
      ? W.requestAnimationFrame(cb)
      : setTimeout(() => cb(performance.now()), 16) as unknown as number;
  const cancel = (id: number): void => {
    if (typeof W.cancelAnimationFrame === 'function') W.cancelAnimationFrame(id);
    else clearTimeout(id);
  };

  function parse(buffer: ArrayBuffer): Manifest {
    const u8 = new Uint8Array(buffer);
    // magic "webp"（0x77 0x65 0x62 0x70）或旧版 "BGZ1"（0x42 0x47 0x5a 0x31）
    const isWebp = u8[0] === 0x77 && u8[1] === 0x65 && u8[2] === 0x62 && u8[3] === 0x70;
    const isLegacy = u8[0] === 0x42 && u8[1] === 0x47 && u8[2] === 0x5a && u8[3] === 0x31;
    if (u8.length < 12 || (!isWebp && !isLegacy)) throw new Error('not a webp .bgz pack');
    const dv = new DataView(buffer);
    const ml = dv.getUint32(4, true);
    const m = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + ml))) as Manifest;
    const n = m.n | 0;
    const o = new Uint32Array(n);
    let p = 8 + ml;
    for (let i = 0; i < n; i++, p += 4) o[i] = dv.getUint32(p, true);
    payload = new Blob([u8.slice(p)]);
    total = u8.length - p;
    offs = o;
    return m;
  }

  const frameBlob = (i: number): Blob => {
    const o = offs as Uint32Array;
    const m = man as Manifest;
    const p = payload as Blob;
    return p.slice(o[i] ?? 0, i + 1 < m.n ? (o[i + 1] ?? total) : total,
      m.mode === 'mc_delta' ? 'application/octet-stream' : 'image/webp');
  }

  const makeCanvas = (w: number, h: number): OffscreenCanvas => new OffscreenCanvas(w, h);
  const keyPixels = new Map<number, Uint8ClampedArray>();
  let deltaQueue: Promise<unknown> = Promise.resolve();
  let motionCanvas: OffscreenCanvas | null = null;
  let motionCtx: OffscreenCanvasRenderingContext2D | null = null;
  let workCanvas: OffscreenCanvas | null = null;
  let workCtx: OffscreenCanvasRenderingContext2D | null = null;
  let outputImage: ImageData | null = null;

  function deltaBuffers(gw: number, gh: number): { motionCtx: OffscreenCanvasRenderingContext2D; workCtx: OffscreenCanvasRenderingContext2D; output: ImageData } {
    const m = man as Manifest;
    if (!motionCanvas) {
      motionCanvas = makeCanvas(gw, gh);
      motionCtx = motionCanvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    }
    if (!workCanvas) {
      workCanvas = makeCanvas(m.w, m.h);
      workCtx = workCanvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
      outputImage = workCtx.createImageData(m.w, m.h);
    }
    return { motionCtx: motionCtx as OffscreenCanvasRenderingContext2D,
             workCtx: workCtx as OffscreenCanvasRenderingContext2D, output: outputImage as ImageData };
  }

  function keyIndexOf(i: number): number {
    const m = man as Manifest;
    const ft = m.frameTypes;
    if (ft) { for (let k = i; k >= 0; k--) if (ft[k] === 'K') return k; }
    const gop = m.gop || 8;
    return Math.floor(i / gop) * gop;
  }

  async function getKeyPixels(keyIdx: number): Promise<Uint8ClampedArray> {
    const cached = keyPixels.get(keyIdx);
    if (cached) return cached;
    const bmp = await createImageBitmap(frameBlob(keyIdx));
    const m = man as Manifest;
    const c = makeCanvas(m.w, m.h);
    const cctx = c.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
    cctx.drawImage(bmp, 0, 0, m.w, m.h);
    bmp.close();
    const data = cctx.getImageData(0, 0, m.w, m.h).data;
    if (keyPixels.size >= 2) keyPixels.delete(keyPixels.keys().next().value as number);
    keyPixels.set(keyIdx, data);
    return data;
  }

  async function decodeDelta(blob: Blob, idx: number): Promise<ImageBitmap> {
    const m = man as Manifest;
    const step = m.quantStep || 2;
    const block = m.motion?.block || 32;
    const range = m.motion?.range || 12;
    const [gw, gh] = m.motion?.grid || [Math.ceil(m.w / block), Math.ceil(m.h / block)];
    const buf = await blob.arrayBuffer();
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x445a4742) { // "BGZD" little-endian
      return createImageBitmap(new Blob([buf], { type: 'image/webp' }));
    }
    const motionLen = dv.getUint32(4, true);
    const motionBlob = new Blob([buf.slice(8, 8 + motionLen)], { type: 'image/webp' });
    const residualBlob = new Blob([buf.slice(8 + motionLen)], { type: 'image/webp' });
    const base = await getKeyPixels(keyIndexOf(idx));
    const [motionBmp, residualBmp] = await Promise.all([
      createImageBitmap(motionBlob), createImageBitmap(residualBlob),
    ]);
    const buffers = deltaBuffers(gw, gh);
    buffers.motionCtx.drawImage(motionBmp, 0, 0, gw, gh);
    const mv = buffers.motionCtx.getImageData(0, 0, gw, gh).data;
    motionBmp.close();

    buffers.workCtx.drawImage(residualBmp, 0, 0, m.w, m.h);
    residualBmp.close();
    const res = buffers.workCtx.getImageData(0, 0, m.w, m.h).data;
    const out = buffers.output.data;
    const rowStride = m.w * 4;
    out.fill(0);
    for (let by = 0; by < gh; by++) {
      const y0 = by * block;
      for (let bx = 0; bx < gw; bx++) {
        const x0 = bx * block;
        const vi = (by * gw + bx) * 4;
        const sx = x0 + mv[vi] - range;
        const sy = y0 + mv[vi + 1] - range;
        const cw = Math.min(block, m.w - x0, m.w - sx);
        const ch = Math.min(block, m.h - y0, m.h - sy);
        if (sx < 0 || sy < 0 || cw <= 0 || ch <= 0) continue;
        for (let r = 0; r < ch; r++) {
          const src = (sy + r) * rowStride + sx * 4;
          const dst = (y0 + r) * rowStride + x0 * 4;
          out.set(base.subarray(src, src + cw * 4), dst);
        }
      }
    }
    // Uint8ClampedArray assignment performs the required 0..255 clamp.
    for (let p = 0; p < out.length; p += 4) {
      out[p] += (res[p] - 128) * step;
      out[p + 1] += (res[p + 1] - 128) * step;
      out[p + 2] += (res[p + 2] - 128) * step;
      out[p + 3] = 255;
    }
    buffers.workCtx.putImageData(buffers.output, 0, 0);
    return createImageBitmap(workCanvas as OffscreenCanvas);
  }

  async function decode(i: number): Promise<ImageBitmap> {
    const t = performance.now();
    const m = man as Manifest;
    const blob = frameBlob(i);
    let bmp: ImageBitmap;
    if (m.mode === 'mc_delta' && m.frameTypes?.[i] === 'D') {
      // Heavy residual reconstruction must not fan out across every ahead frame.
      // Serialize it; the decoded ImageBitmap is independent of the reused canvas.
      const job = deltaQueue.then(() => decodeDelta(blob, i));
      deltaQueue = job.catch(() => undefined);
      bmp = await job;
    } else {
      bmp = await createImageBitmap(blob);
    }
    stats.decodeMs += performance.now() - t;
    stats.decodeCount++;
    return bmp;
  }

  function inWindow(idx: number): boolean {
    const m = man as Manifest;
    if (drawnIdx < 0) return idx < ahead + 2;
    const d = (idx - drawnIdx + m.n) % m.n;
    return d < ahead + 2;
  }

  function pump(cur: number): void {
    const m = man as Manifest;
    const n = m.n;
    for (let k = 0; k < ahead; k++) {
      const idx = (cur + k) % n;
      if (cache.has(idx) || pending.has(idx) || bad.has(idx)) continue;
      pending.add(idx);
      decode(idx).then((bmp) => {
        pending.delete(idx);
        if (destroyed) { bmp.close(); return; }
        if (inWindow(idx)) cache.set(idx, bmp); else bmp.close();
      }).catch((err: unknown) => {
        pending.delete(idx);
        bad.add(idx);
        W.postMessage({ t: 'decode-error', idx, message: String((err as Error)?.message || err) });
      });
    }
    for (const [idx, bmp] of cache) {
      if (idx === drawnIdx) continue;
      if (!inWindow(idx)) { bmp.close(); cache.delete(idx); }
    }
  }

  function draw(bmp: ImageBitmap, idx: number, force = false): void {
    if (!force && idx === drawnIdx) return;
    const c = canvas as OffscreenCanvas;
    const context = ctx as OffscreenCanvasRenderingContext2D;
    const m = man as Manifest;
    const cw = c.width, ch = c.height;
    if (cw === bmp.width && ch === bmp.height) {
      context.drawImage(bmp, 0, 0);
    } else {
      const sc = Math.max(cw / m.w, ch / m.h);
      const dw = m.w * sc, dh = m.h * sc;
      context.drawImage(bmp, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
    drawnIdx = idx;
    lastDrawTs = performance.now();
    stats.drawn++;
  }

  function timeAt(now: number): number {
    if (pausedAt != null) return pausedAt;
    return offset + (now - t0) * speed;
  }

  function indexAt(t: number): number {
    const m = man as Manifest;
    const n = m.n;
    if (starts) {
      const tot = starts[n] as number;
      const tt = ((t % tot) + tot) % tot;
      let lo = 0, hi = n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if ((starts[mid + 1] as number) <= tt) lo = mid + 1; else hi = mid; }
      return Math.min(lo, n - 1);
    }
    const totalMs = n * frameMs;
    const lt = ((t % totalMs) + totalMs) % totalMs;
    return Math.floor(lt / frameMs);
  }

  function resetTo(idx: number): void {
    for (const [, b] of cache) b.close();
    cache.clear();
    pending.clear();
    stats.resets++;
    drawnIdx = idx;
    pump(idx);
  }

  function tick(now: number): void {
    if (!running) return;
    timer = schedule(tick);
    if (paused) return;
    if (lastTickNs > 0 && now - lastTickNs > STALL_MS && pausedAt == null) {
      // 定时器长时间没跑到：把这整段空白从时间轴里扣掉，只前进一个名义 tick。
      // 否则后台节流 / 休眠恢复后目标帧会跨轮跳远，触发 cache 失配 → 每拍一次 resetTo 的解码风暴。
      offset -= (now - lastTickNs - TICK_NOMINAL) * speed;
    }
    lastTickNs = now;
    const m = man as Manifest;
    const idx = indexAt(timeAt(now));
    if (idx === drawnIdx) return;
    if (now - lastDrawTs < (1000 / maxFps) * 0.9) return;
    const bmp = cache.get(idx);
    if (!bmp) {
      stats.missed++;
      const d = (idx - drawnIdx + m.n) % m.n;
      if (d > ahead + 2) resetTo(idx);
      else pump(drawnIdx < 0 ? idx : drawnIdx);
      return;
    }
    draw(bmp, idx);
    pump(idx);
  }

  function startStatsPump(): void {
    if (statsTimer) return;
    statsTimer = setInterval(() => { if (!paused) W.postMessage({ t: 'stats', stats }); }, 300) as unknown as number;
  }

  W.onmessage = async (e: { data: Msg }) => {
    const m = e.data;
    if (m.t === 'init') {
      try {
        canvas = m.canvas;
        ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D | null;
        ahead = m.opts.ahead;
        speed = m.opts.speed;
        paused = !!m.opts.paused;
        backing = m.opts.backing;
        maxFps = m.opts.maxFps;
        smooth = m.opts.smooth;
        const styleHolder = canvas as unknown as { style?: CSSStyleDeclaration };
        if (styleHolder.style) styleHolder.style.imageRendering = smooth === false ? 'pixelated' : '';
        const buf = typeof m.src === 'string' ? await (await fetch(m.src)).arrayBuffer() : m.src;
        man = parse(buf);
        frameMs = man.fps > 0 ? 1000 / man.fps : 1000 / 15;
        if (man.durations) {
          starts = new Float64Array(man.n + 1);
          for (let i = 0; i < man.n; i++) starts[i + 1] = (starts[i] as number) + man.durations[i];
        }
        if (backing === 'viewport') {
          canvas.width = Math.max(1, Math.round(m.opts.w));
          canvas.height = Math.max(1, Math.round(m.opts.h));
        } else {
          canvas.width = man.w;
          canvas.height = man.h;
        }
        if (ctx) {
          ctx.imageSmoothingEnabled = !!smooth;
          ctx.imageSmoothingQuality = 'low';
        }
        let first: ImageBitmap | null = null;
        let fi = 0;
        for (let k = 0; k < Math.min(4, man.n); k++) {
          try { first = await decode(k); fi = k; break; }
          catch (err) {
            bad.add(k);
            W.postMessage({ t: 'decode-error', idx: k, message: String((err as Error)?.message || err) });
          }
        }
        if (!first) throw new Error('no decodable frame');
        cache.set(fi, first);
        draw(first, fi);
        pump(fi);
        t0 = performance.now();
        W.postMessage({ t: 'ready', manifest: man, stats });
        if (paused) pausedAt = timeAt(performance.now());
      } catch (err) {
        W.postMessage({ t: 'error', message: String((err as Error)?.message || err) });
      }
    } else if (m.t === 'start') {
      if (!running) {
        running = true;
        if (pausedAt != null) pausedAt = timeAt(performance.now());
        lastTickNs = 0;
        if (!paused && !timer) timer = schedule(tick);
      }
      startStatsPump();
    } else if (m.t === 'pause') {
      // 锚定到最后一拍的时刻（而不是消息处理时刻）：后台时 worker 可能被挂起，pause 消息会晚到
      if (pausedAt == null) pausedAt = lastTickNs > 0 ? timeAt(lastTickNs) : timeAt(performance.now());
      paused = true;
      if (timer) { cancel(timer); timer = 0; }
      lastTickNs = 0;
    } else if (m.t === 'resume') {
      if (pausedAt != null) { offset = pausedAt; t0 = performance.now(); pausedAt = null; }
      paused = false;
      lastTickNs = 0;
      if (running && !timer && !destroyed) timer = schedule(tick);
    } else if (m.t === 'speed') {
      // 保持当前时间轴连续
      const cur = timeAt(performance.now());
      offset = cur - (performance.now() - t0) * m.v;
      speed = m.v;
      lastTickNs = 0;
    } else if (m.t === 'resize') {
      if (backing === 'viewport' && man && canvas && ctx) {
        canvas.width = Math.max(1, Math.round(m.w));
        canvas.height = Math.max(1, Math.round(m.h));
        ctx.imageSmoothingEnabled = !!smooth;
        ctx.imageSmoothingQuality = 'low';
        const bmp = cache.get(drawnIdx);
        if (bmp) draw(bmp, drawnIdx, true);
      }
    } else if (m.t === 'reset') {
      stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 };
    } else if (m.t === 'stats') {
      W.postMessage({ t: 'stats', stats, reqId: m.reqId });
    } else if (m.t === 'destroy') {
      destroyed = true;
      running = false;
      cancel(timer);
      clearInterval(statsTimer);
      for (const [, b] of cache) b.close();
      cache.clear();
      pending.clear();
      W.close();
    }
  };
}

/* ------------------------------------------------------------------------------------------------
 * BgLoop：单 canvas 播放器。默认 OffscreenCanvas + Worker；不支持时在主线程运行同一套逻辑。
 * ---------------------------------------------------------------------------------------------- */
export class BgLoop {
  opts: ResolvedBgLoopOptions;
  canvas: HTMLCanvasElement;
  onEvent: BgLoopEventHandler;
  manifest: BgzManifest | null = null;
  stats: BgLoopStats = zeroStats();
  ready!: Promise<BgzManifest>;
  ctx: CanvasRenderingContext2D | null = null;

  _destroyed = false;
  _mode: 'main' | 'worker' = 'main';
  _worker: Worker | null = null;
  _transferred = false;
  _statsWaiter: ((s: BgLoopStats) => void) | null = null;
  _resolveReady: ((m: BgzManifest) => void) | null = null;
  _rejectReady: ((e: Error) => void) | null = null;

  _cache = new Map<number, ImageBitmap>();
  _pending = new Set<number>();
  _bad = new Set<number>();
  _frameBlob: ((i: number) => Blob) | null = null;
  _keyPixels = new Map<number, Uint8ClampedArray>();
  _deltaQueue: Promise<unknown> = Promise.resolve();
  _motionCanvas: HTMLCanvasElement | null = null;
  _motionCtx: CanvasRenderingContext2D | null = null;
  _workCanvas: HTMLCanvasElement | null = null;
  _workCtx: CanvasRenderingContext2D | null = null;
  _outputImage: ImageData | null = null;
  _frameMs = 1000 / 15;
  _starts: Float64Array | null = null;
  _drawnIdx = -1;
  _lastDrawTs = -1e9;
  _lastTickNs = 0;
  _raf = 0;
  _running = false;
  _t0 = 0;
  _offset = 0;
  _pausedAt: number | null = null;
  /** 页面当前是否处于后台（visibilitychange 驱动的自动暂停；与用户 pause() 相互独立） */
  _visPaused = false;
  _started = false;
  _onVis: () => void = () => {};

  constructor(o: BgLoopOptions) {
    this.opts = {
      worker: true,
      ahead: 6,
      speed: 1,
      paused: false,
      backing: 'viewport',
      maxFps: Infinity,
      dprCap: 1.5,
      smooth: true,
      ...o,
    };
    this.canvas = o.canvas;
    this.onEvent = o.onEvent || (() => {});
    if (typeof document !== 'undefined') {
      this._visPaused = !!document.hidden;
      this._onVis = () => this._applyVisibility();
      document.addEventListener('visibilitychange', this._onVis);
    }

    if (this.opts.worker !== false && typeof Worker !== 'undefined' &&
        typeof this.canvas.transferControlToOffscreen === 'function') {
      try {
        this._initWorker(o.src);
        return;
      } catch (err) {
        if (this._transferred) {
          // canvas 已经交出控制权，无法回退到主线程 getContext；给出明确错误，由调用方换一个 canvas
          const msg = 'bg-loop: canvas 已转交 OffscreenCanvas，无法回退主线程，请传入新的 canvas 元素（' + (err && (err as Error).message || err) + '）';
          this.ready = Promise.reject(new Error(msg));
          this.ready.catch(() => {});
          this.onEvent({ type: 'error', detail: msg });
          return;
        }
        this.onEvent({ type: 'worker-fallback', detail: err });
        this._worker = null;
      }
    }
    this._initMain(o.src);
  }

  /* ------------------------------ worker 模式 ------------------------------ */
  _initWorker(src: string | ArrayBuffer): void {
    const url = URL.createObjectURL(new Blob(['(' + bgLoopWorker.toString() + ')();'], { type: 'text/javascript' }));
    let w: Worker;
    try { w = new Worker(url); } finally { URL.revokeObjectURL(url); }
    this._worker = w;
    this._mode = 'worker';
    w.onmessage = (e: MessageEvent) => this._onWorkerMessage(e.data as WorkerOutMessage);
    w.onerror = (e: ErrorEvent) => {
      this.onEvent({ type: 'error', detail: e.message || 'worker error' });
      if (this._rejectReady) this._rejectReady(new Error(e.message || 'worker error'));
    };
    this.ready = new Promise<BgzManifest>((res, rej) => { this._resolveReady = res; this._rejectReady = rej; });
    this.ready.catch(() => {});

    const off = this.canvas.transferControlToOffscreen();
    this._transferred = true;
    const [vw, vh] = this._viewportPx();
    const absSrc = typeof src === 'string' ? new URL(src, location.href).href : src;
    const init: WorkerInitMessage = {
      t: 'init',
      canvas: off,
      src: absSrc,
      opts: {
        w: vw, h: vh, ahead: this.opts.ahead, speed: this.opts.speed, paused: !!this.opts.paused,
        backing: this.opts.backing, maxFps: this.opts.maxFps, smooth: !!this.opts.smooth,
      },
    };
    w.postMessage(init, [off]);
  }

  _viewportPx(): [number, number] {
    const dpr = Math.min(window.devicePixelRatio || 1, this.opts.dprCap);
    const r = this.canvas.getBoundingClientRect();
    return [
      Math.max(1, Math.round((r.width || window.innerWidth || 1920) * dpr)),
      Math.max(1, Math.round((r.height || window.innerHeight || 1080) * dpr)),
    ];
  }

  _onWorkerMessage(m: WorkerOutMessage): void {
    if (m.t === 'ready') {
      this.manifest = m.manifest;
      if (m.stats) this.stats = m.stats;
      if (this._resolveReady) this._resolveReady(m.manifest);
      this.onEvent({ type: 'ready', detail: m.manifest });
    } else if (m.t === 'stats') {
      this.stats = m.stats;
      if (this._statsWaiter) { const r = this._statsWaiter; this._statsWaiter = null; r(m.stats); }
    } else if (m.t === 'decode-error') {
      this.onEvent({ type: 'decode-error', detail: m });
    } else if (m.t === 'error') {
      if (this._rejectReady) this._rejectReady(new Error(m.message));
      this.onEvent({ type: 'error', detail: m.message });
    }
  }

  /* ------------------------------ 主线程模式 ------------------------------ */
  _initMain(src: string | ArrayBuffer): void {
    this._mode = 'main';
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this._cache = new Map();
    this._pending = new Set();
    this._bad = new Set();
    this._drawnIdx = -1;
    this._lastDrawTs = -1e9;
    this._raf = 0;
    this._running = false;
    this._t0 = 0;
    this._offset = 0;
    this._pausedAt = null;
    this.ready = this._load(src);
    this.ready.catch(() => {});
  }

  async _load(src: string | ArrayBuffer): Promise<BgzManifest> {
    const buf = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
    const { manifest, frameBlob } = parseBgz(buf);
    if (!manifest || !manifest.n) throw new Error('bg-loop: bad manifest');
    this.manifest = manifest;
    this._frameBlob = frameBlob;
    this._keyPixels.clear();
    this._frameMs = manifest.fps > 0 ? 1000 / manifest.fps : 1000 / 15;
    if (manifest.durations) {
      this._starts = new Float64Array(manifest.n + 1);
      for (let i = 0; i < manifest.n; i++) {
        this._starts[i + 1] = (this._starts[i] as number) + (manifest.durations[i] as number);
      }
    }
    this._applyBacking();
    let first: ImageBitmap | null = null;
    let firstIdx = 0;
    for (let k = 0; k < Math.min(4, manifest.n); k++) {
      try { first = await this._decode(k); firstIdx = k; break; }
      catch (err) { this._bad.add(k); this.onEvent({ type: 'decode-error', detail: { idx: k, err } }); }
    }
    if (!first) throw new Error('bg-loop: no decodable frame');
    if (this._destroyed) { first.close(); return manifest; }
    this._cache.set(firstIdx, first);
    this._draw(first, firstIdx);
    this._pump(firstIdx);
    return manifest;
  }

  _applyBacking(): void {
    const m = this.manifest as BgzManifest;
    const cv = this.canvas;
    const ctx = this.ctx as CanvasRenderingContext2D;
    if (this.opts.backing === 'viewport') {
      const [w, h] = this._viewportPx();
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    } else if (cv.width !== m.w || cv.height !== m.h) {
      cv.width = m.w;
      cv.height = m.h;
    }
    // alpha:false 的 2D 上下文在 resize 后会被重置，统一重设一次平滑开关
    ctx.imageSmoothingEnabled = !!this.opts.smooth;
    ctx.imageSmoothingQuality = 'low';
    cv.style.imageRendering = this.opts.smooth === false ? 'pixelated' : '';
  }

  _keyIndexOf(i: number): number {
    const m = this.manifest as BgzManifest;
    const ft = m.frameTypes;
    if (ft) { for (let k = i; k >= 0; k--) if (ft[k] === 'K') return k; }
    const gop = m.gop || 8;
    return Math.floor(i / gop) * gop;
  }

  async _getKeyPixels(keyIdx: number): Promise<Uint8ClampedArray> {
    const cached = this._keyPixels.get(keyIdx);
    if (cached) return cached;
    const m = this.manifest as BgzManifest;
    const bmp = await createImageBitmap((this._frameBlob as (idx: number) => Blob)(keyIdx));
    const c = document.createElement('canvas');
    c.width = m.w; c.height = m.h;
    const cctx = c.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    cctx.drawImage(bmp, 0, 0, m.w, m.h);
    bmp.close();
    const data = cctx.getImageData(0, 0, m.w, m.h).data;
    if (this._keyPixels.size >= 2) this._keyPixels.delete(this._keyPixels.keys().next().value as number);
    this._keyPixels.set(keyIdx, data);
    return data;
  }

  async _decodeDelta(blob: Blob, idx: number): Promise<ImageBitmap> {
    const m = this.manifest as BgzManifest;
    const step = m.quantStep || 2;
    const block = m.motion?.block || 32;
    const range = m.motion?.range || 12;
    const [gw, gh] = m.motion?.grid || [Math.ceil(m.w / block), Math.ceil(m.h / block)];
    const buf = await blob.arrayBuffer();
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x445a4742) {
      return createImageBitmap(new Blob([buf], { type: 'image/webp' }));
    }
    const motionLen = dv.getUint32(4, true);
    const motionBlob = new Blob([buf.slice(8, 8 + motionLen)], { type: 'image/webp' });
    const residualBlob = new Blob([buf.slice(8 + motionLen)], { type: 'image/webp' });
    const base = await this._getKeyPixels(this._keyIndexOf(idx));
    const [motionBmp, residualBmp] = await Promise.all([
      createImageBitmap(motionBlob), createImageBitmap(residualBlob),
    ]);
    if (!this._motionCanvas) {
      this._motionCanvas = document.createElement('canvas');
      this._motionCanvas.width = gw; this._motionCanvas.height = gh;
      this._motionCtx = this._motionCanvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    }
    if (!this._workCanvas) {
      this._workCanvas = document.createElement('canvas');
      this._workCanvas.width = m.w; this._workCanvas.height = m.h;
      this._workCtx = this._workCanvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      this._outputImage = this._workCtx.createImageData(m.w, m.h);
    }
    const mctx = this._motionCtx as CanvasRenderingContext2D;
    mctx.drawImage(motionBmp, 0, 0, gw, gh);
    const mv = mctx.getImageData(0, 0, gw, gh).data;
    motionBmp.close();

    const rctx = this._workCtx as CanvasRenderingContext2D;
    rctx.drawImage(residualBmp, 0, 0, m.w, m.h);
    residualBmp.close();
    const res = rctx.getImageData(0, 0, m.w, m.h).data;

    const output = this._outputImage as ImageData;
    const out = output.data;
    const rowStride = m.w * 4;
    out.fill(0);
    for (let by = 0; by < gh; by++) {
      const y0 = by * block;
      for (let bx = 0; bx < gw; bx++) {
        const x0 = bx * block;
        const vi = (by * gw + bx) * 4;
        const sx = x0 + mv[vi] - range;
        const sy = y0 + mv[vi + 1] - range;
        const cw = Math.min(block, m.w - x0, m.w - sx);
        const ch = Math.min(block, m.h - y0, m.h - sy);
        if (sx < 0 || sy < 0 || cw <= 0 || ch <= 0) continue;
        for (let r = 0; r < ch; r++) {
          const src = (sy + r) * rowStride + sx * 4;
          const dst = (y0 + r) * rowStride + x0 * 4;
          out.set(base.subarray(src, src + cw * 4), dst);
        }
      }
    }
    for (let p = 0; p < out.length; p += 4) {
      out[p] += (res[p] - 128) * step;
      out[p + 1] += (res[p + 1] - 128) * step;
      out[p + 2] += (res[p + 2] - 128) * step;
      out[p + 3] = 255;
    }
    rctx.putImageData(output, 0, 0);
    return createImageBitmap(this._workCanvas as HTMLCanvasElement);
  }

  async _decode(i: number): Promise<ImageBitmap> {
    const t = performance.now();
    const m = this.manifest as BgzManifest;
    const blob = (this._frameBlob as (idx: number) => Blob)(i);
    let bmp: ImageBitmap;
    if (m.mode === 'mc_delta' && m.frameTypes?.[i] === 'D') {
      const job = this._deltaQueue.then(() => this._decodeDelta(blob, i));
      this._deltaQueue = job.catch(() => undefined);
      bmp = await job;
    } else {
      bmp = await createImageBitmap(blob);
    }
    this.stats.decodeMs += performance.now() - t;
    this.stats.decodeCount++;
    return bmp;
  }

  _pump(cur: number): void {
    if (!this._frameBlob || !this.manifest) return;
    const n = this.manifest.n;
    for (let k = 0; k < this.opts.ahead; k++) {
      const idx = (cur + k) % n;
      if (this._cache.has(idx) || this._pending.has(idx) || this._bad.has(idx)) continue;
      this._pending.add(idx);
      this._decode(idx).then((bmp) => {
        this._pending.delete(idx);
        if (this._destroyed) { bmp.close(); return; }
        if (this._inWindow(idx)) this._cache.set(idx, bmp); else bmp.close();
      }).catch((err: unknown) => {
        this._pending.delete(idx);
        this._bad.add(idx);
        this.onEvent({ type: 'decode-error', detail: { idx, err } });
      });
    }
    for (const [idx, bmp] of this._cache) {
      if (idx === this._drawnIdx) continue;
      if (!this._inWindow(idx)) { bmp.close(); this._cache.delete(idx); }
    }
  }

  _inWindow(idx: number): boolean {
    if (this._drawnIdx < 0) return idx < this.opts.ahead + 2;
    const n = (this.manifest as BgzManifest).n;
    return (idx - this._drawnIdx + n) % n < this.opts.ahead + 2;
  }

  _timeAt(now: number): number {
    if (this._pausedAt != null) return this._pausedAt;
    return this._offset + (now - this._t0) * this.opts.speed;
  }

  async start(): Promise<void> {
    await this.ready;
    if (this._destroyed) return;
    this._started = true;
    if (this._mode === 'worker') {
      this._worker?.postMessage({ t: 'start' });
      if (this._visPaused && !this.opts.paused) this._worker?.postMessage({ t: 'pause' });
      return;
    }
    if (this._running) return;
    this._running = true;
    this._t0 = performance.now() - this._offset / (this.opts.speed || 1);
    this._lastTickNs = 0;
    if (this.opts.paused) this.pause();
    if (this._visPaused && !this.opts.paused) this._enginePause();
    const loop = (now: number): void => {
      if (!this._running) return;
      this._raf = requestAnimationFrame(loop);
      this._tick(now);
    };
    this._raf = requestAnimationFrame(loop);
  }

  /** 引擎级暂停（不修改 opts.paused）：页面切后台时用 */
  _enginePause(): void {
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'pause' }); return; }
    // 锚定到最后一拍的时刻，避免切后台时定时器已停摆、停表却记成「切回时」的时刻
    if (this._pausedAt == null) this._pausedAt = this._lastTickNs > 0 ? this._timeAt(this._lastTickNs) : this._timeAt(performance.now());
    this._lastTickNs = 0;
  }

  /** 引擎级继续（不检查 opts.paused）：页面回到前台时用 */
  _engineResume(): void {
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'resume' }); return; }
    if (this._pausedAt == null) return;
    this._offset = this._pausedAt;
    this._t0 = performance.now();
    this._pausedAt = null;
    this._lastTickNs = 0;
  }

  _applyVisibility(): void {
    if (this._destroyed) return;
    const hidden = typeof document !== 'undefined' && !!document.hidden;
    if (hidden === this._visPaused) return;
    this._visPaused = hidden;
    if (!this._started || this.opts.paused) return;
    if (hidden) this._enginePause(); else this._engineResume();
  }

  stop(): void {
    this.opts.paused = true;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'pause' }); return; }
    this._enginePause();
  }

  pause(): void {
    this.opts.paused = true;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'pause' }); return; }
    this._enginePause();
  }

  resume(): void {
    this.opts.paused = false;
    // 后台期间用户/代码恢复：只解除用户暂停，引擎仍保持后台暂停，等回到前台再接着播
    if (this._visPaused) return;
    this._engineResume();
  }

  setSpeed(v: number): void {
    this.opts.speed = v;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'speed', v }); return; }
    const now = performance.now();
    this._offset = this._timeAt(now);
    this._t0 = now;
    this._lastTickNs = 0;
  }

  resize(): void {
    if (!this.manifest) return;
    if (this._mode === 'worker') {
      if (this.opts.backing === 'viewport') {
        const [w, h] = this._viewportPx();
        this._worker && this._worker.postMessage({ t: 'resize', w, h });
      }
      return;
    }
    if (this.opts.backing === 'viewport') {
      this._applyBacking();
      const bmp = this._cache.get(this._drawnIdx);
      if (bmp) this._draw(bmp, this._drawnIdx, true);
    }
  }

  /** 重置统计计数（基准测试/自检用） */
  resetStats(): void {
    this.stats = zeroStats();
    if (this._mode === 'worker' && this._worker) this._worker.postMessage({ t: 'reset' });
  }

  /** 取一份最新统计（worker 模式为消息往返） */
  getStats(): Promise<BgLoopStats> {
    if (this._mode !== 'worker' || !this._worker) return Promise.resolve(this.stats);
    return new Promise<BgLoopStats>((res) => {
      this._statsWaiter = res;
      this._worker && this._worker.postMessage({ t: 'stats', reqId: 1 });
      setTimeout(() => { if (this._statsWaiter) { this._statsWaiter = null; res(this.stats); } }, 300);
    });
  }

  _tick(now: number): void {
    if (this.opts.paused || !this.manifest) return;
    if (this._lastTickNs > 0 && now - this._lastTickNs > STALL_MS && this._pausedAt == null) {
      // 长时间没跑到本拍（页面切后台 rAF 停摆 / 系统休眠 / 长阻塞）：空白时间不计入时间轴
      this._offset -= (now - this._lastTickNs - TICK_NOMINAL) * this.opts.speed;
    }
    this._lastTickNs = now;
    const [idx] = this._indexAt(this._timeAt(now));
    if (idx === this._drawnIdx) return;
    if (now - this._lastDrawTs < (1000 / this.opts.maxFps) * 0.9) return;
    const bmp = this._cache.get(idx);
    if (!bmp) {
      this.stats.missed++;
      const n = this.manifest.n;
      if ((idx - this._drawnIdx + n) % n > this.opts.ahead + 2) {
        for (const [, b] of this._cache) b.close();
        this._cache.clear();
        this._pending.clear();
        this.stats.resets++;
        this._drawnIdx = idx;
        this._pump(idx);
      } else {
        this._pump(this._drawnIdx < 0 ? idx : this._drawnIdx);
      }
      return;
    }
    this._draw(bmp, idx);
    this._pump(idx);
  }

  _indexAt(t: number): [number] {
    const n = (this.manifest as BgzManifest).n;
    if (this._starts) {
      const tot = this._starts[n] as number;
      const tt = ((t % tot) + tot) % tot;
      let lo = 0, hi = n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if ((this._starts[mid + 1] as number) <= tt) lo = mid + 1; else hi = mid; }
      return [Math.min(lo, n - 1)];
    }
    const tot = n * this._frameMs;
    const lt = ((t % tot) + tot) % tot;
    return [Math.floor(lt / this._frameMs)];
  }

  _draw(bmp: ImageBitmap, idx: number, force = false): void {
    if (!force && idx === this._drawnIdx) return;
    const ctx = this.ctx as CanvasRenderingContext2D;
    const cw = this.canvas.width, ch = this.canvas.height;
    if (cw === bmp.width && ch === bmp.height) {
      ctx.drawImage(bmp, 0, 0);
    } else {
      const m = this.manifest as BgzManifest;
      const sc = Math.max(cw / m.w, ch / m.h);
      const dw = m.w * sc, dh = m.h * sc;
      ctx.drawImage(bmp, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
    this._drawnIdx = idx;
    this._lastDrawTs = performance.now();
    this.stats.drawn++;
  }

  destroy(): void {
    this._destroyed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._onVis);
    if (this._mode === 'worker') {
      try { this._worker && this._worker.postMessage({ t: 'destroy' }); } catch (e) { void e; }
      try { this._worker && this._worker.terminate(); } catch (e) { void e; }
      this._worker = null;
      return;
    }
    this._running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    for (const [, b] of this._cache) b.close();
    this._cache.clear();
    this._pending.clear();
  }
}

type WorkerOutMessage =
  | { t: 'ready'; manifest: BgzManifest; stats: BgLoopStats }
  | { t: 'stats'; stats: BgLoopStats; reqId?: number }
  | { t: 'error'; message: string }
  | { t: 'decode-error'; idx: number; message?: string };

/**
 * <bg-loop src="xxx.bgz"> 自定义元素：铺满宿主，作为页面/区块背景。
 * 属性：src, ahead, speed, paused, backing(="viewport"|"source"), maxfps, dprcap, fit(="cover"|"fill"), smooth(="off"), worker(="off")
 */
const HTMLElementBase: typeof HTMLElement = typeof HTMLElement !== 'undefined'
  ? HTMLElement
  : (class {} as unknown as typeof HTMLElement);

export class BgLoopElement extends HTMLElementBase {
  canvas!: HTMLCanvasElement;
  player: BgLoop | null = null;
  private _ro: ResizeObserver | null = null;
  /** connectedCallback 已执行。元素从静态 HTML 升级（upgrade）时会先回调 attributeChangedCallback 再回调 connectedCallback，
   *  用此标记避免带 src 的既有标签被初始化两次（第二次 transferControlToOffscreen 会抛错并导致无法播放）。 */
  private _live = false;

  static get observedAttributes(): string[] { return ['src', 'paused', 'speed']; }

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{position:absolute;inset:0;display:block;overflow:hidden;contain:strict;background:#04101f}
      canvas{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:cover;opacity:0;transition:opacity .25s linear;pointer-events:none}
      canvas.fill{object-fit:fill}
      canvas.on{opacity:1}
    </style><canvas part="canvas"></canvas>`;
    this.canvas = root.querySelector('canvas') as HTMLCanvasElement;
  }

  get fit(): string { return this.getAttribute('fit') || 'cover'; }
  connectedCallback(): void { this._live = true; this._init(); }
  disconnectedCallback(): void { this._live = false; this._teardown(); }

  attributeChangedCallback(name: string, oldV: string | null, newV: string | null): void {
    if (oldV === newV) return;
    if (name === 'src') { if (this._live) { this._teardown(); this._init(); } }
    if (name === 'paused' && this.player) { newV != null ? this.player.pause() : this.player.resume(); }
    if (name === 'speed' && this.player) { this.player.setSpeed(parseFloat(newV || '') || 1); }
  }

  async _init(): Promise<void> {
    const src = this.getAttribute('src');
    if (!src) return;
    const num = (n: string, d: number): number => {
      const v = parseFloat(this.getAttribute(n) || '');
      return Number.isFinite(v) ? v : d;
    };
    this.canvas.classList.toggle('fill', this.fit === 'fill');
    const player = new BgLoop({
      src,
      canvas: this.canvas,
      worker: this.getAttribute('worker') !== 'off',
      ahead: num('ahead', 6),
      speed: num('speed', 1),
      paused: this.hasAttribute('paused'),
      backing: (this.getAttribute('backing') as 'viewport' | 'source') || 'viewport',
      maxFps: num('maxfps', Infinity),
      dprCap: num('dprcap', 1.5),
      smooth: this.getAttribute('smooth') !== 'off',
    });
    this.player = player;
    try {
      await player.ready;
      if (this.player !== player) return;
      this.canvas.classList.add('on');
      await player.start();
      this.dispatchEvent(new CustomEvent('bgloop:ready', { detail: player.manifest }));
    } catch (e) {
      this.dispatchEvent(new CustomEvent('bgloop:error', { detail: e }));
    }
    if ((this.getAttribute('backing') || 'viewport') === 'viewport' && window.ResizeObserver) {
      this._ro = new ResizeObserver(() => player.resize());
      this._ro.observe(this);
    }
  }

  _teardown(): void {
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    if (this.player) { this.player.destroy(); this.player = null; }
    // 已 transferControlToOffscreen 的 canvas 不能再次 transfer，重建一个干净的 canvas 以便重新 init
    const fresh = this.canvas.cloneNode(false) as HTMLCanvasElement;
    fresh.className = '';
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('bg-loop')) {
  customElements.define('bg-loop', BgLoopElement);
}

declare global {
  interface HTMLElementTagNameMap {
    'bg-loop': BgLoopElement;
  }
}
