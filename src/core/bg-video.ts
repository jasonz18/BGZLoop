/*!
 * bg-video.ts — `h264` 帧包（H.264 Annex-B，`.bgz` 单文件容器）播放组件：WebCodecs VideoDecoder + Worker + OffscreenCanvas
 *
 * 与 webp 帧包运行时（bg-loop.ts）保持同一套控制面与播放语义，差异只在解码与装帧：
 *  - 数据格式：`h264` 帧包（magic "h264"，兼容旧版 "BGZ2"；见 docs/SPEC-h264.md、tools/bgzpack/python/pack_h264.py），内含 manifest、AU 偏移表与 H.264 Annex-B 访问单元。
 *  - 解码：VideoDecoder（WebCodecs）在 Worker 内解码，无需 description（Annex-B 直喂），硬件加速策略 prefer-software（无 GPU 机器一致）。
 *  - 循环：单一解码器、`fed` 全局单调递增生成 timestamp、输出按 `outSeq % n` 回算索引、**不 flush、不建双解码器**（0 号 IDR 自带参考重置）。
 *  - 背压：decodeQueueSize < 6 才继续喂；dequeue 事件触发续喂；VideoFrame 窗口外立即 close()，最多保留 ahead + 2 个。
 *  - 绘制：OffscreenCanvas + Worker（默认）；不支持时在主线程运行同一套引擎（主线程 canvas 2D）。
 *  - 能力探测：缺 VideoDecoder → error.code='no-webcodecs'；codec 不支持 → error.code='unsupported-codec'（调用方回退 webp 帧包或 poster）。
 *
 * 用法：
 *   <script type="module" src="tools/bgzpack/internal/server/web/bg-video.js"></script>
 *   <bg-video src="assets/h264/bg.bgz"></bg-video>
 *
 *   import { BgVideo } from 'bgzloop';
 *   const v = new BgVideo({ src: 'assets/h264/bg.bgz', canvas });
 *
 * 实现说明：Worker 注入用 `'(' + bgVideoWorker.toString() + ')(' + videoCore.toString() + ')'`，
 * 因此 videoCore / bgVideoWorker 均不得在运行时引用模块作用域的任何绑定（类型标注除外，编译时会被擦除）。
 */

import { sniffBgz, magicText } from './bgz-magic.js';
export { sniffBgz } from './bgz-magic.js';
export type { BgzCodec, BgzSniff } from './bgz-magic.js';

export interface BgVideoManifest {
  v: number;
  w: number;
  h: number;
  fps: number;
  n: number;
  codec: string;
  fmt: string;
  allIntra: boolean;
  gop?: number;
  keyframes?: number[];
  loop: boolean;
  dur?: number;
  crf?: number;
  [key: string]: unknown;
}

export interface BgVideoStats {
  drawn: number;
  missed: number;
  resets: number;
  decodeMs: number;
  decodeCount: number;
  error: number;
}

export type BgVideoEvent =
  | { type: 'ready'; detail: BgVideoManifest }
  | { type: 'error'; detail: string | Error; code?: string }
  | { type: 'decode-error'; detail: { idx?: number; message?: string; code?: string } }
  | { type: 'worker-fallback'; detail: unknown };

export type BgVideoEventHandler = (ev: BgVideoEvent) => void;

export interface BgVideoOptions {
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
  onEvent?: BgVideoEventHandler;
}

export type ResolvedBgVideoOptions = Required<Omit<BgVideoOptions, 'onEvent'>>;

type CoreInitMessage = {
  t: 'init';
  canvas: OffscreenCanvas | HTMLCanvasElement;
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

type CoreMessage =
  | CoreInitMessage
  | { t: 'start' | 'pause' | 'resume' | 'reset' | 'destroy' }
  | { t: 'speed'; v: number }
  | { t: 'resize'; w: number; h: number }
  | { t: 'stats'; reqId: number };

type CoreOutMessage =
  | { t: 'ready'; manifest: BgVideoManifest; stats: BgVideoStats }
  | { t: 'stats'; stats: BgVideoStats; reqId?: number }
  | { t: 'error'; message: string; code?: string }
  | { t: 'decode-error'; idx?: number; message?: string; code?: string };

/** 引擎运行环境：Worker 与主线程两种宿主都提供这一组能力 */
export interface VideoCoreEnv {
  canvas: OffscreenCanvas | HTMLCanvasElement | null;
  post: (msg: CoreOutMessage) => void;
  close: () => void;
  schedule: (cb: (now: number) => void) => number;
  cancel: (id: number) => void;
}

export interface VideoCoreApi {
  message: (msg: CoreMessage) => void;
}

const zeroStats = (): BgVideoStats => ({
  drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0, error: 0,
});

interface ParsedContainer {
  manifest: BgVideoManifest;
  offsets: Uint32Array;
  base: number;
  total: number;
}

/**
 * 校验并读取 h264 帧包容器头（与 videoCore 内的 parseContainer 规则一致；后者因需自包含而单独复制一份）。
 * 现行 magic "h264" 的 manifest.v 必须为 1；旧版 magic "BGZ2" 的 manifest.v 必须为 2。
 */
function readH264(u8: Uint8Array): ParsedContainer {
  const kind = sniffBgz(u8);
  if (u8.length < 12 || !kind || kind.codec !== 'h264') {
    throw new Error('bg-video: not an h264 .bgz pack (magic "' + magicText(u8) + '")');
  }
  const expectV = kind.legacy ? 2 : 1;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const manLen = dv.getUint32(4, true);
  if (8 + manLen + 4 > u8.length) throw new Error('bg-video: truncated manifest');
  let manifest: BgVideoManifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + manLen))) as BgVideoManifest;
  } catch (e) {
    void e;
    throw new Error('bg-video: invalid manifest JSON');
  }
  if (!manifest || manifest.v !== expectV) throw new Error('bg-video: unsupported h264 pack version: ' + String(manifest && manifest.v));
  if (manifest.fmt !== 'annexb') throw new Error('bg-video: unsupported payload format: ' + String(manifest.fmt));
  if (manifest.loop !== true) throw new Error('bg-video: loop=false is not supported');
  if (!Number.isInteger(manifest.w) || manifest.w <= 0 || manifest.w % 2 !== 0 ||
      !Number.isInteger(manifest.h) || manifest.h <= 0 || manifest.h % 2 !== 0) {
    throw new Error('bg-video: invalid dimensions');
  }
  if (!(manifest.fps > 0) || typeof manifest.codec !== 'string' || !manifest.codec) {
    throw new Error('bg-video: invalid manifest (fps/codec)');
  }
  if (!Number.isInteger(manifest.n) || manifest.n <= 0) throw new Error('bg-video: invalid manifest (n)');
  const n = manifest.n;
  const offStart = 8 + manLen;
  if (offStart + n * 4 > u8.length) throw new Error('bg-video: truncated offset table');
  const offsets = new Uint32Array(n);
  for (let i = 0; i < n; i++) offsets[i] = dv.getUint32(offStart + i * 4, true);
  const base = offStart + n * 4;
  const total = u8.length - base;
  if (offsets[0] !== 0) throw new Error('bg-video: bad offsets (offsets[0] != 0)');
  for (let i = 0; i < n; i++) {
    if ((offsets[i] as number) >= total) throw new Error('bg-video: bad offsets (out of payload)');
    if (i > 0 && (offsets[i] as number) <= (offsets[i - 1] as number)) throw new Error('bg-video: bad offsets (not increasing)');
  }
  if (manifest.allIntra !== true) {
    if (Array.isArray(manifest.keyframes)) {
      if (!manifest.keyframes.includes(0)) throw new Error('bg-video: bad manifest (keyframes must include 0)');
    } else if (!(typeof manifest.gop === 'number' && manifest.gop > 0)) {
      throw new Error('bg-video: bad manifest (gop/keyframes required when allIntra=false)');
    }
  }
  return { manifest, offsets, base, total };
}

/** 解析 h264 帧包容器，返回 manifest 与按需切片 AU 的零拷贝视图读取器 */
export function parseBgzH264(buffer: ArrayBuffer | ArrayBufferView): {
  manifest: BgVideoManifest;
  auSlice: (i: number) => Uint8Array;
} {
  const u8 = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const { manifest, offsets, base, total } = readH264(u8);
  const n = manifest.n;
  const auSlice = (i: number): Uint8Array => {
    if (!Number.isInteger(i) || i < 0 || i >= n) throw new RangeError('bg-video: AU index out of range: ' + String(i));
    const s = base + (offsets[i] as number);
    const e = base + (i + 1 < n ? (offsets[i + 1] as number) : total);
    return u8.subarray(s, e);
  };
  return { manifest, auSlice };
}

/** @deprecated 旧名，等价于 `parseBgzH264`（BGZ2 已更名为 h264 帧包） */
export const parseBgz2 = parseBgzH264;

/* ------------------------------------------------------------------------------------------------
 * 解码播放引擎（Worker 与主线程共用；必须自包含，不能引用模块作用域绑定）
 * ---------------------------------------------------------------------------------------------- */
function videoCore(env: VideoCoreEnv): VideoCoreApi {
  'use strict';

  type Man = BgVideoManifest;
  type Ctx2D = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  type Frame = VideoFrame;

  const MAX_QUEUE = 6; // decodeQueueSize 上限（背压）
  const MAX_WINDOW_EXTRA = 2; // 窗口 = [focus, focus + ahead + 2)
  /** 单次 tick 间隔超过该值视为「被挂起过」（后台节流 / 系统休眠 / 长阻塞 / 调试断点），这段空白不计入时间轴。
   *  正常 tick 间隔约 16ms（rAF / 16ms 定时器），取 64ms 可覆盖 100ms 级的后台节流。 */
  const STALL_MS = 64;
  /** 正常一次 tick 的名义推进量（ms） */
  const TICK_NOMINAL = 16;
  /** 两次 resync 的最小间隔：给解码器留出重建时间，避免「每拍 reset → 永远出不了帧」的活锁 */
  const RESYNC_MIN_MS = 500;

  let canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  let ctx: Ctx2D | null = null;
  let man: Man | null = null;
  let u8: Uint8Array | null = null;
  let offsets: Uint32Array | null = null;
  let payloadBase = 0;
  let payloadLen = 0;
  let n = 0;
  let fps = 15;
  let frameMs = 1000 / 15;
  let keyMask: Uint8Array | null = null;
  let decoder: VideoDecoder | null = null;
  let config: VideoDecoderConfig | null = null;

  /** 已解码未绘制的帧，key = AU 索引（环形） */
  const frames = new Map<number, Frame>();
  const waiters = new Map<number, { resolve: (f: Frame) => void; reject: (e: Error) => void }>();

  /** 当前画面：保留最近绘制的帧，供 resize 重绘（画布尺寸变化会清空内容） */
  let lastFrame: Frame | null = null;
  let lastDrawnIdx = -1;
  let lastDrawTs = -1e9;

  /** 喂入/输出游标：每次 resync 归零（genStart 为本代首个 AU 索引）；tsSeq 全局单调、永不回绕 */
  let lastResyncAt = -1e9;
  let genStart = 0;
  let fedSeq = 0;
  let outSeq = 0;
  let tsSeq = 0;
  let focusIdx = 0;
  let aheadW = 6;

  let running = false;
  let clockStarted = false;
  let paused = false;
  let pausedAt: number | null = null;
  let speed = 1;
  let t0 = 0;
  let offset = 0;
  let maxFps = Infinity;
  let backing: 'viewport' | 'source' = 'viewport';
  let smooth = true;

  let destroyed = false;
  let readyPosted = false;
  let timer = 0;
  let lastTickNow = 0;
  let statsTimer = 0;
  let stats: BgVideoStats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0, error: 0 };

  function errText(e: unknown): string {
    if (e && typeof e === 'object' && 'message' in e) return String((e as { message?: unknown }).message);
    return String(e);
  }

  function postError(code: string, message: string): void {
    env.post({ t: 'error', message, code });
  }

  function applySmoothing(): void {
    if (!ctx) return;
    ctx.imageSmoothingEnabled = !!smooth;
    ctx.imageSmoothingQuality = 'low';
    const styled = canvas as { style?: { imageRendering?: string } } | null;
    if (styled && styled.style) styled.style.imageRendering = smooth === false ? 'pixelated' : '';
  }

  /* ------------------------------ 容器与关键帧 ------------------------------ */

  function parseContainer(buf: ArrayBuffer): Man {
    const u = new Uint8Array(buf);
    // magic "h264"（0x68 0x32 0x36 0x34）或旧版 "BGZ2"（0x42 0x47 0x5a 0x32）
    const isH264 = u[0] === 0x68 && u[1] === 0x32 && u[2] === 0x36 && u[3] === 0x34;
    const isLegacy = u[0] === 0x42 && u[1] === 0x47 && u[2] === 0x5a && u[3] === 0x32;
    if (u.length < 12 || (!isH264 && !isLegacy)) {
      throw new Error('not an h264 .bgz pack');
    }
    const dv = new DataView(buf);
    const ml = dv.getUint32(4, true);
    if (8 + ml + 4 > u.length) throw new Error('truncated manifest');
    const m = JSON.parse(new TextDecoder().decode(u.subarray(8, 8 + ml))) as Man;
    if (!m || m.v !== (isLegacy ? 2 : 1)) throw new Error('unsupported h264 pack version: ' + String(m && m.v));
    if (m.fmt !== 'annexb') throw new Error('unsupported payload format: ' + String(m.fmt));
    if (m.loop !== true) throw new Error('loop=false is not supported');
    if (!(m.w > 0) || !(m.h > 0) || (m.w % 2) !== 0 || (m.h % 2) !== 0) throw new Error('invalid dimensions');
    if (!(m.fps > 0) || typeof m.codec !== 'string' || !m.codec) throw new Error('invalid manifest (fps/codec)');
    const cnt = m.n | 0;
    if (!(cnt > 0) || !Number.isInteger(m.n)) throw new Error('invalid manifest (n)');
    const p = 8 + ml;
    if (p + cnt * 4 > u.length) throw new Error('truncated offset table');
    const o = new Uint32Array(cnt);
    for (let i = 0; i < cnt; i++) o[i] = dv.getUint32(p + i * 4, true);
    const base = p + cnt * 4;
    const plen = u.length - base;
    if (o[0] !== 0) throw new Error('bad offsets');
    for (let i = 0; i < cnt; i++) {
      if ((o[i] as number) >= plen) throw new Error('bad offsets');
      if (i > 0 && (o[i] as number) <= (o[i - 1] as number)) throw new Error('bad offsets');
    }
    const mask = new Uint8Array(cnt);
    if (m.allIntra === true) {
      mask.fill(1);
    } else if (Array.isArray(m.keyframes)) {
      for (let k = 0; k < m.keyframes.length; k++) {
        const ki = m.keyframes[k] as number;
        if (Number.isInteger(ki) && ki >= 0 && ki < cnt) mask[ki] = 1;
      }
      if (!mask[0]) throw new Error('invalid manifest (keyframes must include 0)');
    } else {
      const g = m.gop as number;
      if (!(g > 0)) throw new Error('invalid manifest (gop/keyframes required)');
      for (let i = 0; i < cnt; i += g) mask[i] = 1;
    }
    u8 = u;
    offsets = o;
    payloadBase = base;
    payloadLen = plen;
    n = cnt;
    keyMask = mask;
    return m;
  }

  function isKey(i: number): boolean {
    const mask = keyMask;
    return mask ? mask[i] === 1 : true;
  }

  /** resync 的起点：最近的不晚于 target 的关键帧（allIntra 即 target 本身） */
  function startFor(target: number): number {
    const mask = keyMask as Uint8Array;
    for (let k = target; k >= 0; k--) if (mask[k] === 1) return k;
    return 0;
  }

  /* ------------------------------ 解码与背压 ------------------------------ */

  function makeDecoder(): VideoDecoder {
    const d = new VideoDecoder({
      output: (frame: Frame) => onOutput(frame),
      error: (e: DOMException) => onDecoderError(e),
    });
    // dequeue 时队列腾出槽位，续喂
    d.ondequeue = () => { if (!destroyed) pump(focusIdx); };
    return d;
  }

  function onDecoderError(e: unknown): void {
    stats.error++;
    const message = errText(e);
    const name = e && typeof e === 'object' && 'name' in e ? String((e as { name?: unknown }).name) : undefined;
    env.post({ t: 'decode-error', idx: lastDrawnIdx >= 0 ? lastDrawnIdx : undefined, message, code: name });
    if (waiters.size) {
      for (const entry of Array.from(waiters.values())) entry.reject(new Error(message));
      waiters.clear();
    }
  }

  function inWindow(idx: number, focus: number): boolean {
    if (aheadW + MAX_WINDOW_EXTRA >= n) return true;
    return (((idx - focus) % n) + n) % n < aheadW + MAX_WINDOW_EXTRA;
  }

  /**
   * 喂入下一块：第 k 次喂入取 AU 索引 i = (genStart + fedSeq) % n；
   * timestamp 由全局单调 tsSeq 生成，回绕循环或 resync 都不会倒退。
   */
  function feedOne(): void {
    const d = decoder as VideoDecoder;
    const o = offsets as Uint32Array;
    const u = u8 as Uint8Array;
    const i = (genStart + fedSeq) % n;
    const s = payloadBase + (o[i] as number);
    const e = payloadBase + (i + 1 < n ? (o[i + 1] as number) : payloadLen);
    const ts = Math.round(tsSeq * 1e6 / fps);
    const dur = Math.max(1, Math.round(1e6 / fps));
    const tStart = performance.now();
    d.decode(new EncodedVideoChunk({
      type: isKey(i) ? 'key' : 'delta',
      timestamp: ts,
      duration: dur,
      data: u.subarray(s, e),
    }));
    stats.decodeMs += performance.now() - tStart;
    stats.decodeCount++;
    tsSeq++;
    fedSeq++;
  }

  /**
   * 按 focus 推进喂入与窗口清理。
   * - 预热段（fedSeq < 本次 resync 起点到 focus 的距离）：必须从关键帧连续喂到 focus；
   * - 稳态：只喂环形距离 (nextIdx - focus) <= ahead 的帧，且队列 < MAX_QUEUE。
   */
  function pump(focus: number): void {
    focusIdx = focus;
    const d = decoder;
    if (!d || d.state !== 'configured' || destroyed || !man) return;
    const targetPos = (((focus - genStart) % n) + n) % n;
    let guard = 0;
    try {
      while (d.decodeQueueSize < MAX_QUEUE && guard++ < 64) {
        if (fedSeq < targetPos) { feedOne(); continue; }
        const nextIdx = (genStart + fedSeq) % n;
        const dist = (((nextIdx - focus) % n) + n) % n;
        if (dist > aheadW) break;
        feedOne();
      }
    } catch (e) {
      onDecoderError(e);
    }
    for (const entry of Array.from(frames.entries())) {
      const idx = entry[0];
      if (idx === focus) continue;
      if (!inWindow(idx, focus)) {
        const fr = entry[1];
        try { fr.close(); } catch (e) { void e; }
        frames.delete(idx);
      }
    }
  }

  function onOutput(frame: Frame): void {
    if (destroyed || !man) { try { frame.close(); } catch (e) { void e; } return; }
    const idx = (genStart + outSeq) % n;
    outSeq++;
    if (!inWindow(idx, focusIdx)) {
      try { frame.close(); } catch (e) { void e; }
      return;
    }
    const prev = frames.get(idx);
    if (prev) { try { prev.close(); } catch (e) { void e; } }
    frames.set(idx, frame);
    const w = waiters.get(idx);
    if (w) { waiters.delete(idx); w.resolve(frame); }
  }

  /** 清空窗口并从 target 最近的关键帧重建解码器（仅在丢帧跳变 / 恢复时发生） */
  function resync(target: number): void {
    for (const fr of Array.from(frames.values())) { try { fr.close(); } catch (e) { void e; } }
    frames.clear();
    if (waiters.size) {
      for (const entry of Array.from(waiters.values())) entry.reject(new Error('resync'));
      waiters.clear();
    }
    try {
      if (!decoder || decoder.state === 'closed') {
        decoder = makeDecoder();
      } else if (decoder.state === 'configured') {
        decoder.reset();
      }
      decoder.configure(config as VideoDecoderConfig);
    } catch (e) {
      env.post({ t: 'decode-error', idx: target, message: 'resync failed: ' + errText(e) });
      return;
    }
    genStart = startFor(target);
    fedSeq = 0;
    outSeq = 0;
    focusIdx = target;
    lastResyncAt = performance.now();
    stats.resets++;
    pump(target);
  }

  /* ------------------------------ 绘制与时钟 ------------------------------ */

  function draw(fr: Frame, idx: number, force?: boolean): void {
    if (!canvas || !ctx || !man) return;
    if (!force && idx === lastDrawnIdx) return;
    const fw = fr.displayWidth || man.w;
    const fh = fr.displayHeight || man.h;
    const cw = canvas.width;
    const ch = canvas.height;
    if (cw === fw && ch === fh) {
      ctx.drawImage(fr, 0, 0);
    } else {
      const sc = Math.max(cw / fw, ch / fh);
      const dw = fw * sc;
      const dh = fh * sc;
      ctx.drawImage(fr, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
    if (lastFrame && lastFrame !== fr) { try { lastFrame.close(); } catch (e) { void e; } }
    lastFrame = fr;
    frames.delete(idx);
    lastDrawnIdx = idx;
    lastDrawTs = performance.now();
    stats.drawn++;
  }

  function timeAt(now: number): number {
    if (pausedAt != null) return pausedAt;
    return offset + (now - t0) * speed;
  }

  function indexAt(t: number): number {
    const totalMs = n * frameMs;
    const lt = ((t % totalMs) + totalMs) % totalMs;
    const idx = Math.floor(lt / frameMs);
    return idx < 0 ? 0 : idx >= n ? n - 1 : idx;
  }

  function tick(): void {
    timer = 0;
    if (!running || destroyed || paused) return;
    timer = env.schedule(tick);
    if (!readyPosted) return;
    const now = performance.now();
    if (!clockStarted) {
      clockStarted = true;
      t0 = now;
      offset = 0;
      pausedAt = null;
    } else if (lastTickNow > 0 && now - lastTickNow > STALL_MS && pausedAt == null) {
      // 定时器长时间没跑到：把整段空白从时间轴里扣掉，只前进一个名义 tick。
      // 否则后台节流 / 休眠恢复后目标帧跨轮跳远 → 帧不在窗口 → resync 风暴（反复 reset+configure+重解 GOP）。
      offset -= (now - lastTickNow - TICK_NOMINAL) * speed;
    }
    lastTickNow = now;
    const target = indexAt(timeAt(now));
    if (target !== focusIdx) pump(target);
    if (target === lastDrawnIdx) return;
    if (now - lastDrawTs < (1000 / maxFps) * 0.9) return;
    const fr = frames.get(target);
    if (!fr) {
      stats.missed++;
      if (lastDrawnIdx >= 0) {
        const d = (((target - lastDrawnIdx) % n) + n) % n;
        if (d > aheadW + MAX_WINDOW_EXTRA && now - lastResyncAt >= RESYNC_MIN_MS) resync(target);
      }
      return;
    }
    draw(fr, target);
    pump(target);
  }

  function startStatsPump(): void {
    if (statsTimer) return;
    statsTimer = setInterval(() => {
      if (!paused && !destroyed) env.post({ t: 'stats', stats });
    }, 300) as unknown as number;
  }

  /* ------------------------------ 初始化 ------------------------------ */

  function waitFrame(idx: number, timeoutMs: number): Promise<Frame> {
    const existing = frames.get(idx);
    if (existing) return Promise.resolve(existing);
    return new Promise<Frame>((resolve, reject) => {
      const tid = setTimeout(() => {
        if (waiters.delete(idx)) reject(new Error('timed out waiting for first frame'));
      }, timeoutMs) as unknown as number;
      waiters.set(idx, {
        resolve: (f) => { clearTimeout(tid); resolve(f); },
        reject: (e) => { clearTimeout(tid); reject(e); },
      });
    });
  }

  async function onInit(m: CoreInitMessage): Promise<void> {
    try {
      if (typeof VideoDecoder === 'undefined') {
        postError('no-webcodecs', 'bg-video: VideoDecoder is unavailable in this environment');
        return;
      }
      canvas = m.canvas;
      env.canvas = m.canvas;
      const holder = canvas as unknown as { getContext: (id: string, opts?: Record<string, unknown>) => unknown };
      const c2d = holder.getContext('2d', { alpha: false }) as Ctx2D | null;
      if (!c2d) throw new Error('2d context unavailable');
      ctx = c2d;

      const o = m.opts;
      speed = o.speed > 0 ? o.speed : 1;
      paused = !!o.paused;
      backing = o.backing;
      maxFps = o.maxFps > 0 ? o.maxFps : Infinity;
      smooth = o.smooth;

      const src = m.src;
      const buf = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
      if (destroyed) return;
      if (!(buf instanceof ArrayBuffer)) throw new Error('invalid source buffer');
      man = parseContainer(buf);
      fps = man.fps > 0 ? man.fps : 15;
      frameMs = 1000 / fps;
      const wantAhead = Math.max(0, Math.round(o.ahead) || 0);
      const maxAhead = n >= 3 ? n - 2 : Math.max(0, n - 1);
      aheadW = Math.min(wantAhead, maxAhead);

      if (backing === 'viewport') {
        canvas.width = Math.max(1, Math.round(o.w));
        canvas.height = Math.max(1, Math.round(o.h));
      } else {
        canvas.width = man.w;
        canvas.height = man.h;
      }
      applySmoothing();

      config = { codec: man.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' };
      let supported = false;
      try {
        const sup = await VideoDecoder.isConfigSupported(config);
        supported = !!(sup && sup.supported);
      } catch (e) {
        if (!destroyed) postError('unsupported-codec', 'bg-video: codec check failed: ' + man.codec + ' (' + errText(e) + ')');
        return;
      }
      if (destroyed) return;
      if (!supported) {
        postError('unsupported-codec', 'bg-video: codec not supported: ' + man.codec);
        return;
      }

      decoder = makeDecoder();
      decoder.configure(config);
      genStart = 0;
      fedSeq = 0;
      outSeq = 0;
      focusIdx = 0;
      lastDrawnIdx = -1;
      pump(0);
      const first = await waitFrame(0, 5000);
      if (destroyed) return;
      draw(first, 0, true);
      readyPosted = true;
      if (paused) pausedAt = 0;
      env.post({ t: 'ready', manifest: man, stats });
    } catch (e) {
      if (!destroyed) postError('init-failed', 'bg-video: ' + errText(e));
    }
  }

  /* ------------------------------ 消息与生命周期 ------------------------------ */

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    running = false;
    if (timer) { env.cancel(timer); timer = 0; }
    if (statsTimer) { clearInterval(statsTimer); statsTimer = 0; }
    for (const fr of Array.from(frames.values())) { try { fr.close(); } catch (e) { void e; } }
    frames.clear();
    if (lastFrame) { try { lastFrame.close(); } catch (e) { void e; } lastFrame = null; }
    if (waiters.size) {
      for (const entry of Array.from(waiters.values())) entry.reject(new Error('destroyed'));
      waiters.clear();
    }
    const d = decoder;
    decoder = null;
    if (d) { try { if (d.state !== 'closed') d.close(); } catch (e) { void e; } }
    env.close();
  }

  function message(m: CoreMessage): void {
    if (destroyed) return;
    if (m.t === 'init') { void onInit(m); return; }
    if (m.t === 'start') {
      if (!running) {
        running = true;
        lastTickNow = 0;
        if (!paused && !timer) timer = env.schedule(tick);
      }
      startStatsPump();
    } else if (m.t === 'pause') {
      if (!paused) {
        // 锚定到最后一拍的时刻（而不是消息处理时刻）：后台时 worker 可能被浏览器挂起，
        // pause 消息要到回到前台才被处理，若按处理时刻停表，pausedAt 已经跳过了整个后台时长。
        pausedAt = lastTickNow > 0 ? timeAt(lastTickNow) : (clockStarted ? timeAt(performance.now()) : 0);
        paused = true;
        if (timer) { env.cancel(timer); timer = 0; }
        lastTickNow = 0;
      }
    } else if (m.t === 'resume') {
      if (pausedAt != null) {
        offset = pausedAt;
        t0 = performance.now();
        pausedAt = null;
      }
      paused = false;
      lastTickNow = 0;
      if (running && !timer && !destroyed) timer = env.schedule(tick);
    } else if (m.t === 'speed') {
      const v = m.v > 0 ? m.v : 1;
      if (!paused) {
        const now = performance.now();
        offset = timeAt(now);
        t0 = now;
      }
      lastTickNow = 0;
      speed = v;
    } else if (m.t === 'resize') {
      if (backing === 'viewport' && canvas && ctx && man) {
        canvas.width = Math.max(1, Math.round(m.w));
        canvas.height = Math.max(1, Math.round(m.h));
        applySmoothing();
        if (lastFrame) draw(lastFrame, lastDrawnIdx, true);
      }
    } else if (m.t === 'reset') {
      stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0, error: 0 };
    } else if (m.t === 'stats') {
      env.post({ t: 'stats', stats, reqId: m.reqId });
    } else if (m.t === 'destroy') {
      destroy();
    }
  }

  return { message };
}

/* ------------------------------------------------------------------------------------------------
 * Worker 入口（被 toString() 注入 Blob Worker，不能引用外部作用域；引擎通过参数传入）
 * ---------------------------------------------------------------------------------------------- */
function bgVideoWorker(core: (env: VideoCoreEnv) => VideoCoreApi): void {
  type WorkerScope = {
    postMessage: (msg: unknown) => void;
    onmessage: ((e: { data: CoreMessage }) => void) | null;
    close: () => void;
  };
  const W = self as unknown as WorkerScope;
  const api = core({
    canvas: null,
    post: (msg) => W.postMessage(msg),
    close: () => W.close(),
    // DedicatedWorker 无 requestAnimationFrame；定时器节拍与 bgLoopWorker 的回退路径一致
    schedule: (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number,
    cancel: (id) => { clearTimeout(id); },
  });
  W.onmessage = (e) => api.message(e.data);
}

/* ------------------------------------------------------------------------------------------------
 * BgVideo：单 canvas 播放器。默认 OffscreenCanvas + Worker；不支持时主线程运行同一引擎。
 * ---------------------------------------------------------------------------------------------- */
export class BgVideo {
  opts: ResolvedBgVideoOptions;
  canvas: HTMLCanvasElement;
  onEvent: BgVideoEventHandler;
  manifest: BgVideoManifest | null = null;
  stats: BgVideoStats = zeroStats();
  ready!: Promise<BgVideoManifest>;

  _destroyed = false;
  _mode: 'main' | 'worker' = 'main';
  _worker: Worker | null = null;
  _engine: VideoCoreApi | null = null;
  _transferred = false;
  _statsWaiter: ((s: BgVideoStats) => void) | null = null;
  _resolveReady: ((m: BgVideoManifest) => void) | null = null;
  _rejectReady: ((e: Error) => void) | null = null;
  /** 页面当前是否处于后台（visibilitychange 驱动的自动暂停；与用户 pause() 相互独立） */
  _visPaused = false;
  _started = false;
  _onVis: () => void = () => {};

  constructor(o: BgVideoOptions) {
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
          const msg = 'bg-video: canvas 已转交 OffscreenCanvas，无法回退主线程，请传入新的 canvas 元素（' + ((err && (err as Error).message) || err) + '）';
          this.ready = Promise.reject(new Error(msg));
          this.ready.catch(() => {});
          this.onEvent({ type: 'error', detail: msg, code: 'worker-error' });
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
    const blob = new Blob(
      ['(' + bgVideoWorker.toString() + ')(' + videoCore.toString() + ');'],
      { type: 'text/javascript' },
    );
    const url = URL.createObjectURL(blob);
    let w: Worker;
    try { w = new Worker(url); } finally { URL.revokeObjectURL(url); }
    this._worker = w;
    this._mode = 'worker';
    w.onmessage = (e: MessageEvent) => this._onWorkerMessage(e.data as CoreOutMessage);
    w.onerror = (e: ErrorEvent) => {
      const err = new Error(e.message || 'worker error');
      const rej = this._rejectReady;
      this._resolveReady = null;
      this._rejectReady = null;
      if (rej) rej(err);
      this.onEvent({ type: 'error', detail: err, code: 'worker-error' });
    };
    this.ready = new Promise<BgVideoManifest>((res, rej) => { this._resolveReady = res; this._rejectReady = rej; });
    this.ready.catch(() => {});

    const off = this.canvas.transferControlToOffscreen();
    this._transferred = true;
    const absSrc = typeof src === 'string' ? new URL(src, location.href).href : src;
    w.postMessage(this._initMessage(absSrc, off), [off]);
  }

  _initMessage(src: string | ArrayBuffer, canvas: OffscreenCanvas | HTMLCanvasElement): CoreInitMessage {
    const [vw, vh] = this._viewportPx();
    return {
      t: 'init',
      canvas,
      src,
      opts: {
        w: vw,
        h: vh,
        ahead: this.opts.ahead,
        speed: this.opts.speed,
        paused: !!this.opts.paused,
        backing: this.opts.backing,
        maxFps: this.opts.maxFps,
        smooth: !!this.opts.smooth,
      },
    };
  }

  _viewportPx(): [number, number] {
    const dpr = Math.min(window.devicePixelRatio || 1, this.opts.dprCap);
    const r = this.canvas.getBoundingClientRect();
    return [
      Math.max(1, Math.round((r.width || window.innerWidth || 1920) * dpr)),
      Math.max(1, Math.round((r.height || window.innerHeight || 1080) * dpr)),
    ];
  }

  _onWorkerMessage(m: CoreOutMessage): void {
    if (this._destroyed) return;
    if (m.t === 'ready') {
      this.manifest = m.manifest;
      if (m.stats) this.stats = m.stats;
      const res = this._resolveReady;
      this._resolveReady = null;
      this._rejectReady = null;
      if (res) res(m.manifest);
      this.onEvent({ type: 'ready', detail: m.manifest });
    } else if (m.t === 'stats') {
      this.stats = m.stats;
      if (this._statsWaiter) { const r = this._statsWaiter; this._statsWaiter = null; r(m.stats); }
    } else if (m.t === 'decode-error') {
      this.onEvent({ type: 'decode-error', detail: { idx: m.idx, message: m.message, code: m.code } });
    } else if (m.t === 'error') {
      const err = new Error(m.message) as Error & { code?: string };
      if (m.code) err.code = m.code;
      const rej = this._rejectReady;
      this._resolveReady = null;
      this._rejectReady = null;
      if (rej) rej(err);
      this.onEvent({ type: 'error', detail: err, code: m.code });
    }
  }

  /* ------------------------------ 主线程模式（降级） ------------------------------ */

  _initMain(src: string | ArrayBuffer): void {
    this._mode = 'main';
    this.ready = new Promise<BgVideoManifest>((res, rej) => { this._resolveReady = res; this._rejectReady = rej; });
    this.ready.catch(() => {});
    const schedule = (cb: (now: number) => void): number =>
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(cb)
        : setTimeout(() => cb(performance.now()), 16) as unknown as number;
    const cancel = (id: number): void => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    };
    const engine = videoCore({
      canvas: this.canvas,
      post: (m) => this._onWorkerMessage(m),
      close: () => {},
      schedule,
      cancel,
    });
    this._engine = engine;
    engine.message(this._initMessage(src, this.canvas));
  }

  /* ------------------------------ 控制面 ------------------------------ */

  _send(msg: CoreMessage): void {
    if (this._destroyed) return;
    if (this._mode === 'worker') {
      const w = this._worker;
      if (w) { try { w.postMessage(msg); } catch (e) { void e; } }
      return;
    }
    const eng = this._engine;
    if (eng) eng.message(msg);
  }

  async start(): Promise<void> {
    await this.ready;
    if (this._destroyed) return;
    this._started = true;
    this._send({ t: 'start' });
    // 在后台标签页里启动：先把时间轴停住，回到前台再开始走
    if (this._visPaused && !this.opts.paused) this._send({ t: 'pause' });
  }

  /** 页面在后台/前台之间切换：后台停表（不跳帧、不空转、不 resync），回前台接着播 */
  _applyVisibility(): void {
    if (this._destroyed) return;
    const hidden = typeof document !== 'undefined' && !!document.hidden;
    if (hidden === this._visPaused) return;
    this._visPaused = hidden;
    if (!this._started || this.opts.paused) return;
    this._send({ t: hidden ? 'pause' : 'resume' });
  }

  stop(): void {
    this.opts.paused = true;
    this._send({ t: 'pause' });
  }

  pause(): void {
    this.opts.paused = true;
    this._send({ t: 'pause' });
  }

  resume(): void {
    this.opts.paused = false;
    // 后台期间恢复：只解除用户暂停，引擎仍停表，等回到前台再继续
    if (this._visPaused) return;
    this._send({ t: 'resume' });
  }

  setSpeed(v: number): void {
    this.opts.speed = v;
    this._send({ t: 'speed', v });
  }

  resize(): void {
    if (!this.manifest || this.opts.backing !== 'viewport') return;
    const [w, h] = this._viewportPx();
    this._send({ t: 'resize', w, h });
  }

  /** 重置统计计数（基准测试/自检用） */
  resetStats(): void {
    this.stats = zeroStats();
    if (this._mode === 'main') {
      const eng = this._engine;
      if (eng) eng.message({ t: 'reset' });
      return;
    }
    this._send({ t: 'reset' });
  }

  /** 取一份最新统计（worker 模式为消息往返） */
  getStats(): Promise<BgVideoStats> {
    if (this._mode !== 'worker' || !this._worker) return Promise.resolve(this.stats);
    return new Promise<BgVideoStats>((res) => {
      this._statsWaiter = res;
      const w = this._worker;
      if (w) { try { w.postMessage({ t: 'stats', reqId: 1 }); } catch (e) { void e; } }
      setTimeout(() => { if (this._statsWaiter) { const r = this._statsWaiter; this._statsWaiter = null; r(this.stats); } }, 300);
    });
  }

  destroy(): void {
    this._destroyed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this._onVis);
    const rej = this._rejectReady;
    this._resolveReady = null;
    this._rejectReady = null;
    if (rej) rej(new Error('bg-video: destroyed'));
    if (this._mode === 'worker') {
      try { this._worker && this._worker.postMessage({ t: 'destroy' }); } catch (e) { void e; }
      try { this._worker && this._worker.terminate(); } catch (e) { void e; }
      this._worker = null;
      return;
    }
    const eng = this._engine;
    this._engine = null;
    if (eng) { try { eng.message({ t: 'destroy' }); } catch (e) { void e; } }
  }
}

/**
 * <bg-video src="xxx.bgz"> 自定义元素：铺满宿主，作为页面/区块背景（h264 帧包 / WebCodecs）。
 * 属性：src, ahead, speed, paused, backing(="viewport"|"source"), maxfps, dprcap, fit(="cover"|"fill"), smooth(="off"), worker(="off")
 * 事件：bgvideo:ready（detail=manifest）、bgvideo:error（detail=error）、bgvideo:decode-error（detail={idx,message,code}）
 */
const HTMLElementBase: typeof HTMLElement = typeof HTMLElement !== 'undefined'
  ? HTMLElement
  : (class {} as unknown as typeof HTMLElement);

export class BgVideoElement extends HTMLElementBase {
  canvas!: HTMLCanvasElement;
  player: BgVideo | null = null;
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
    const player = new BgVideo({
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
      onEvent: (ev) => {
        if (ev.type === 'decode-error') this.dispatchEvent(new CustomEvent('bgvideo:decode-error', { detail: ev.detail }));
      },
    });
    this.player = player;
    try {
      await player.ready;
      if (this.player !== player) return;
      this.canvas.classList.add('on');
      await player.start();
      this.dispatchEvent(new CustomEvent('bgvideo:ready', { detail: player.manifest }));
    } catch (e) {
      if (this.player === player) this.dispatchEvent(new CustomEvent('bgvideo:error', { detail: e }));
    }
    if (this.player === player && (this.getAttribute('backing') || 'viewport') === 'viewport' && window.ResizeObserver) {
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

/** 注册 <bg-video> 自定义元素（重复调用安全） */
export function defineBgVideoTag(): void {
  if (typeof customElements !== 'undefined' && !customElements.get('bg-video')) {
    customElements.define('bg-video', BgVideoElement);
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('bg-video')) {
  customElements.define('bg-video', BgVideoElement);
}

declare global {
  interface HTMLElementTagNameMap {
    'bg-video': BgVideoElement;
  }
}
