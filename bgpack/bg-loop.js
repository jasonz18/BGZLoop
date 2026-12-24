/*!
 * bg-loop.js — 低 CPU 背景动画播放组件（BGZ 帧包运行时）
 *
 * 设计目标：在无头、无 GPU、CPU 被推流编码挤占的页面里，以最低开销循环播放一段背景动画。
 *
 *  - 数据格式：BGZ1 单文件容器（见 pack.py），内含 manifest 与每帧独立 WebP 静帧。
 *  - 解码：createImageBitmap 在解码线程池完成；预解码 ahead 帧进环形缓冲，滑出窗口立即 close()。
 *  - 调度：墙钟取帧号；同一帧不重绘；解码没跟上就保持上一帧并记 missed，绝不在渲染回调里 await。
 *  - 绘制：优先 OffscreenCanvas + Worker（主线程零贴图开销，默认）；否则退回主线程 canvas 2D。
 *          默认 backing='viewport' 在 canvas 内直接输出到视口像素尺寸，避免合成器逐帧做整屏缩放栅格化。
 *
 * 用法：
 *   <script type="module" src="bg-loop.js"></script>
 *   <bg-loop src="assets/bg.bgz"></bg-loop>            // 宿主铺满父容器，作为背景
 *
 *   import { BgLoop } from './bg-loop.js';
 *   const loop = new BgLoop({ src: 'assets/bg.bgz', canvas });
 */
const MAGIC = [0x42, 0x47, 0x5a, 0x31]; // "BGZ1"

/** 解析 BGZ1 容器头，返回 manifest 与按需切片的帧 Blob 读取器（主线程回退路径使用） */
export function parseBgz(buffer) {
  const u8 = new Uint8Array(buffer);
  if (u8.length < 12 || u8[0] !== MAGIC[0] || u8[1] !== MAGIC[1] || u8[2] !== MAGIC[2] || u8[3] !== MAGIC[3]) {
    throw new Error('bg-loop: not a BGZ1 package');
  }
  const dv = new DataView(buffer);
  const manLen = dv.getUint32(4, true);
  const manifest = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + manLen)));
  const n = manifest.n | 0;
  const offs = new Uint32Array(n);
  let p = 8 + manLen;
  for (let i = 0; i < n; i++, p += 4) offs[i] = dv.getUint32(p, true);
  const payload = new Blob([u8.subarray(p)]);
  const total = u8.length - p;
  const frameBlob = (i) => {
    const s = offs[i];
    const e = i + 1 < n ? offs[i + 1] : total;
    return payload.slice(s, e, manifest.codec === 'webp' ? 'image/webp' : 'application/octet-stream');
  };
  return { manifest, frameBlob };
}

/* ------------------------------------------------------------------------------------------------
 * Worker 运行时（被 toString() 注入 Blob Worker，不能引用外部作用域）
 * ---------------------------------------------------------------------------------------------- */
function bgLoopWorker() {
  'use strict';
  const cache = new Map();     // idx -> ImageBitmap
  const pending = new Set();
  const bad = new Set();
  let canvas = null, ctx = null;
  let man = null, offs = null, total = 0, payload = null;
  let frameMs = 1000 / 15, starts = null;
  let drawnIdx = -1, lastDrawTs = -1e9, timer = 0, running = false, destroyed = false;
  let t0 = 0, offset = 0, pausedAt = null, paused = false, speed = 1;
  let ahead = 6, backing = 'viewport', maxFps = Infinity, smooth = true;
  let stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 };
  let statsTimer = 0;
  const schedule = (cb) => (typeof self.requestAnimationFrame === 'function')
    ? self.requestAnimationFrame(cb)
    : setTimeout(() => cb(performance.now()), 16);
  const cancel = (id) => { if (typeof self.cancelAnimationFrame === 'function') self.cancelAnimationFrame(id); else clearTimeout(id); };

  function parse(buffer) {
    const u8 = new Uint8Array(buffer);
    if (u8.length < 12 || u8[0] !== 0x42 || u8[1] !== 0x47 || u8[2] !== 0x5a || u8[3] !== 0x31) throw new Error('not a BGZ1 package');
    const dv = new DataView(buffer);
    const ml = dv.getUint32(4, true);
    const m = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + ml)));
    const n = m.n | 0;
    const o = new Uint32Array(n);
    let p = 8 + ml;
    for (let i = 0; i < n; i++, p += 4) o[i] = dv.getUint32(p, true);
    payload = new Blob([u8.subarray(p)]);
    total = u8.length - p;
    offs = o;
    return m;
  }
  const frameBlob = (i) => payload.slice(offs[i], i + 1 < man.n ? offs[i + 1] : total, 'image/webp');

  async function decode(i) {
    const t = performance.now();
    const bmp = await createImageBitmap(frameBlob(i));
    stats.decodeMs += performance.now() - t;
    stats.decodeCount++;
    return bmp;
  }

  function inWindow(idx) {
    if (drawnIdx < 0) return idx < ahead + 2;
    const d = (idx - drawnIdx + man.n) % man.n;
    return d < ahead + 2;
  }

  function pump(cur) {
    const n = man.n;
    for (let k = 0; k < ahead; k++) {
      const idx = (cur + k) % n;
      if (cache.has(idx) || pending.has(idx) || bad.has(idx)) continue;
      pending.add(idx);
      decode(idx).then((bmp) => {
        pending.delete(idx);
        if (destroyed) { bmp.close(); return; }
        if (inWindow(idx)) cache.set(idx, bmp); else bmp.close();
      }).catch((err) => {
        pending.delete(idx);
        bad.add(idx);
        self.postMessage({ t: 'decode-error', idx, message: String(err && err.message || err) });
      });
    }
    for (const [idx, bmp] of cache) {
      if (idx === drawnIdx) continue;
      if (!inWindow(idx)) { bmp.close(); cache.delete(idx); }
    }
  }

  function draw(bmp, idx, force) {
    if (!force && idx === drawnIdx) return;
    const cw = canvas.width, ch = canvas.height;
    if (cw === bmp.width && ch === bmp.height) {
      ctx.drawImage(bmp, 0, 0);
    } else {
      const sc = Math.max(cw / man.w, ch / man.h);
      const dw = man.w * sc, dh = man.h * sc;
      ctx.drawImage(bmp, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
    drawnIdx = idx;
    lastDrawTs = performance.now();
    stats.drawn++;
  }

  function timeAt(now) {
    if (pausedAt != null) return pausedAt;
    return offset + (now - t0) * speed;
  }

  function indexAt(t) {
    const n = man.n;
    if (starts) {
      const tot = starts[n];
      const tt = ((t % tot) + tot) % tot;
      let lo = 0, hi = n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid + 1] <= tt) lo = mid + 1; else hi = mid; }
      return Math.min(lo, n - 1);
    }
    const totalMs = n * frameMs;
    const lt = ((t % totalMs) + totalMs) % totalMs;
    return Math.floor(lt / frameMs);
  }

  function resetTo(idx) {
    for (const [, b] of cache) b.close();
    cache.clear();
    pending.clear();
    stats.resets++;
    drawnIdx = idx;
    pump(idx);
  }

  function tick(now) {
    if (!running) return;
    timer = schedule(tick);
    if (paused) return;
    const idx = indexAt(timeAt(now));
    if (idx === drawnIdx) return;
    if (now - lastDrawTs < (1000 / maxFps) * 0.9) return;
    const bmp = cache.get(idx);
    if (!bmp) {
      stats.missed++;
      const d = (idx - drawnIdx + man.n) % man.n;
      if (d > ahead + 2) resetTo(idx);
      else pump(drawnIdx < 0 ? idx : drawnIdx);
      return;
    }
    draw(bmp, idx);
    pump(idx);
  }

  function startStatsPump() {
    if (statsTimer) return;
    statsTimer = setInterval(() => { if (!paused) self.postMessage({ t: 'stats', stats }); }, 300);
  }

  self.onmessage = async (e) => {
    const m = e.data;
    if (m.t === 'init') {
      try {
        canvas = m.canvas;
        ctx = canvas.getContext('2d', { alpha: false });
        ahead = m.opts.ahead; speed = m.opts.speed; paused = !!m.opts.paused; backing = m.opts.backing;
        maxFps = m.opts.maxFps; smooth = m.opts.smooth;
        if (canvas.style) canvas.style.imageRendering = smooth === false ? 'pixelated' : '';
        const buf = typeof m.src === 'string' ? await (await fetch(m.src)).arrayBuffer() : m.src;
        man = parse(buf);
        frameMs = man.fps > 0 ? 1000 / man.fps : 1000 / 15;
        if (man.durations) {
          starts = new Float64Array(man.n + 1);
          for (let i = 0; i < man.n; i++) starts[i + 1] = starts[i] + man.durations[i];
        }
        if (backing === 'viewport') {
          canvas.width = Math.max(1, Math.round(m.opts.w));
          canvas.height = Math.max(1, Math.round(m.opts.h));
        } else {
          canvas.width = man.w;
          canvas.height = man.h;
        }
        ctx.imageSmoothingEnabled = !!smooth;
        ctx.imageSmoothingQuality = 'low';
        let first = null, fi = 0;
        for (let k = 0; k < Math.min(4, man.n); k++) {
          try { first = await decode(k); fi = k; break; }
          catch (err) { bad.add(k); self.postMessage({ t: 'decode-error', idx: k, message: String(err && err.message || err) }); }
        }
        if (!first) throw new Error('no decodable frame');
        cache.set(fi, first);
        draw(first, fi);
        pump(fi);
        t0 = performance.now();
        self.postMessage({ t: 'ready', manifest: man, stats });
        if (paused) pausedAt = timeAt(performance.now());
      } catch (err) {
        self.postMessage({ t: 'error', message: String(err && err.message || err) });
      }
    } else if (m.t === 'start') {
      if (!running) {
        running = true;
        if (pausedAt != null) pausedAt = timeAt(performance.now());
        timer = schedule(tick);
      }
      startStatsPump();
    } else if (m.t === 'pause') {
      if (pausedAt == null) pausedAt = timeAt(performance.now());
      paused = true;
    } else if (m.t === 'resume') {
      if (pausedAt != null) { offset = pausedAt; t0 = performance.now(); pausedAt = null; }
      paused = false;
    } else if (m.t === 'speed') {
      // 保持当前时间轴连续
      const cur = timeAt(performance.now());
      offset = cur - (performance.now() - t0) * m.v;
      speed = m.v;
    } else if (m.t === 'resize') {
      if (backing === 'viewport' && man) {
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
      self.postMessage({ t: 'stats', stats, reqId: m.reqId });
    } else if (m.t === 'destroy') {
      destroyed = true; running = false; cancel(timer); clearInterval(statsTimer);
      for (const [, b] of cache) b.close();
      cache.clear(); pending.clear();
      self.close();
    }
  };
}

/* ------------------------------------------------------------------------------------------------
 * BgLoop：单 canvas 播放器。默认 OffscreenCanvas + Worker；不支持时在主线程运行同一套逻辑。
 * ---------------------------------------------------------------------------------------------- */
export class BgLoop {
  /**
   * @param {object} o
   * @param {string|ArrayBuffer} o.src       BGZ 地址，或已取回的 ArrayBuffer
   * @param {HTMLCanvasElement} o.canvas
   * @param {boolean} [o.worker=true]       优先用 OffscreenCanvas + Worker（主线程零绘制开销）
   * @param {'viewport'|'source'} [o.backing='viewport'] 画布后备尺寸：视口像素（canvas 内放大）或素材分辨率（合成器缩放）
   * @param {number} [o.ahead=6]             预解码帧数（环形缓冲深度）
   * @param {number} [o.speed=1]             播放倍速
   * @param {boolean} [o.paused=false]
   * @param {number} [o.maxFps=Infinity]     绘制帧率上限
   * @param {number} [o.dprCap=1.5]          backing=viewport 时的设备像素比上限
   * @param {boolean} [o.smooth=true]        false = 最近邻缩放（2× 放大时略省，画面偏硬）
   * @param {(ev:{type:string, detail?:any})=>void} [o.onEvent]
   */
  constructor(o) {
    this.opts = {
      worker: true, ahead: 6, speed: 1, paused: false, backing: 'viewport', maxFps: Infinity,
      dprCap: 1.5, smooth: true, ...o,
    };
    this.canvas = o.canvas;
    this.onEvent = o.onEvent || (() => {});
    this.manifest = null;
    this.stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 };
    this._destroyed = false;
    this._mode = 'main';
    this._worker = null;
    this._transferred = false;
    this._statsWaiter = null;
    this._resolveReady = null;
    this._rejectReady = null;

    if (this.opts.worker !== false && typeof Worker !== 'undefined' &&
        typeof this.canvas.transferControlToOffscreen === 'function') {
      try {
        this._initWorker(o.src);
        return;
      } catch (err) {
        if (this._transferred) {
          // canvas 已经交出控制权，无法回退到主线程 getContext；给出明确错误，由调用方换一个 canvas
          const msg = 'bg-loop: canvas 已转交 OffscreenCanvas，无法回退主线程，请传入新的 canvas 元素（' + (err && err.message || err) + '）';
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
  _initWorker(src) {
    const url = URL.createObjectURL(new Blob(['(' + bgLoopWorker.toString() + ')();'], { type: 'text/javascript' }));
    let w;
    try { w = new Worker(url); } finally { URL.revokeObjectURL(url); }
    this._worker = w;
    this._mode = 'worker';
    w.onmessage = (e) => this._onWorkerMessage(e.data);
    w.onerror = (e) => {
      this.onEvent({ type: 'error', detail: e.message || 'worker error' });
      if (this._rejectReady) this._rejectReady(new Error(e.message || 'worker error'));
    };
    this.ready = new Promise((res, rej) => { this._resolveReady = res; this._rejectReady = rej; });
    this.ready.catch(() => {});

    const off = this.canvas.transferControlToOffscreen();
    this._transferred = true;
    const [vw, vh] = this._viewportPx();
    const absSrc = typeof src === 'string' ? new URL(src, location.href).href : src;
    w.postMessage({
      t: 'init', canvas: off, src: absSrc,
      opts: {
        w: vw, h: vh, ahead: this.opts.ahead, speed: this.opts.speed, paused: !!this.opts.paused,
        backing: this.opts.backing, maxFps: this.opts.maxFps, smooth: !!this.opts.smooth,
      },
    }, [off]);
  }

  _viewportPx() {
    const dpr = Math.min(window.devicePixelRatio || 1, this.opts.dprCap);
    const r = this.canvas.getBoundingClientRect();
    return [Math.max(1, Math.round((r.width || window.innerWidth || 1920) * dpr)),
      Math.max(1, Math.round((r.height || window.innerHeight || 1080) * dpr))];
  }

  _onWorkerMessage(m) {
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
  _initMain(src) {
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

  async _load(src) {
    const buf = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
    const { manifest, frameBlob } = parseBgz(buf);
    if (!manifest || !manifest.n) throw new Error('bg-loop: bad manifest');
    this.manifest = manifest;
    this._frameBlob = frameBlob;
    this._frameMs = manifest.fps > 0 ? 1000 / manifest.fps : 1000 / 15;
    if (manifest.durations) {
      this._starts = new Float64Array(manifest.n + 1);
      for (let i = 0; i < manifest.n; i++) this._starts[i + 1] = this._starts[i] + manifest.durations[i];
    }
    this._applyBacking();
    let first = null, firstIdx = 0;
    for (let k = 0; k < Math.min(4, manifest.n); k++) {
      try { first = await this._decode(k); firstIdx = k; break; }
      catch (err) { this._bad.add(k); this.onEvent({ type: 'decode-error', detail: { idx: k, err } }); }
    }
    if (!first) throw new Error('bg-loop: no decodable frame');
    if (this._destroyed) { first.close(); return; }
    this._cache.set(firstIdx, first);
    this._draw(first, firstIdx);
    this._pump(firstIdx);
    return manifest;
  }

  _applyBacking() {
    const m = this.manifest;
    const cv = this.canvas;
    if (this.opts.backing === 'viewport') {
      const [w, h] = this._viewportPx();
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    } else if (cv.width !== m.w || cv.height !== m.h) {
      cv.width = m.w; cv.height = m.h;
    }
    // alpha:false 的 2D 上下文在 resize 后会被重置，统一重设一次平滑开关
    this.ctx.imageSmoothingEnabled = !!this.opts.smooth;
    this.ctx.imageSmoothingQuality = 'low';
    cv.style.imageRendering = this.opts.smooth === false ? 'pixelated' : '';
  }

  async _decode(i) {
    const t = performance.now();
    const bmp = await createImageBitmap(this._frameBlob(i));
    this.stats.decodeMs += performance.now() - t;
    this.stats.decodeCount++;
    return bmp;
  }

  _pump(cur) {
    if (!this._frameBlob) return;
    const n = this.manifest.n;
    for (let k = 0; k < this.opts.ahead; k++) {
      const idx = (cur + k) % n;
      if (this._cache.has(idx) || this._pending.has(idx) || this._bad.has(idx)) continue;
      this._pending.add(idx);
      this._decode(idx).then((bmp) => {
        this._pending.delete(idx);
        if (this._destroyed) { bmp.close(); return; }
        if (this._inWindow(idx)) this._cache.set(idx, bmp); else bmp.close();
      }).catch((err) => {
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

  _inWindow(idx) {
    if (this._drawnIdx < 0) return idx < this.opts.ahead + 2;
    const n = this.manifest.n;
    return (idx - this._drawnIdx + n) % n < this.opts.ahead + 2;
  }

  _timeAt(now) {
    if (this._pausedAt != null) return this._pausedAt;
    return this._offset + (now - this._t0) * this.opts.speed;
  }

  async start() {
    await this.ready;
    if (this._destroyed) return;
    if (this._mode === 'worker') { this._worker.postMessage({ t: 'start' }); return; }
    if (this._running) return;
    this._running = true;
    this._t0 = performance.now() - this._offset / (this.opts.speed || 1);
    if (this.opts.paused) this.pause();
    const loop = (now) => {
      if (!this._running) return;
      this._raf = requestAnimationFrame(loop);
      this._tick(now);
    };
    this._raf = requestAnimationFrame(loop);
  }

  stop() {
    this.opts.paused = true;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'pause' }); }
  }

  pause() {
    this.opts.paused = true;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'pause' }); return; }
    if (this._pausedAt == null) this._pausedAt = this._timeAt(performance.now());
  }

  resume() {
    this.opts.paused = false;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'resume' }); return; }
    if (this._pausedAt == null) return;
    this._offset = this._pausedAt;
    this._t0 = performance.now();
    this._pausedAt = null;
  }

  setSpeed(v) {
    this.opts.speed = v;
    if (this._mode === 'worker') { this._worker && this._worker.postMessage({ t: 'speed', v }); return; }
    const now = performance.now();
    this._offset = this._timeAt(now);
    this._t0 = now;
  }

  resize() {
    if (!this.manifest) return;
    if (this._mode === 'worker') {
      if (this.opts.backing === 'viewport') { const [w, h] = this._viewportPx(); this._worker.postMessage({ t: 'resize', w, h }); }
      return;
    }
    if (this.opts.backing === 'viewport') {
      this._applyBacking();
      const bmp = this._cache.get(this._drawnIdx);
      if (bmp) this._draw(bmp, this._drawnIdx, true);
    }
  }

  /** 重置统计计数（基准测试/自检用） */
  resetStats() {
    this.stats = { drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 };
    if (this._mode === 'worker' && this._worker) this._worker.postMessage({ t: 'reset' });
  }

  /** 取一份最新统计（worker 模式为消息往返） */
  getStats() {
    if (this._mode !== 'worker' || !this._worker) return Promise.resolve(this.stats);
    return new Promise((res) => {
      this._statsWaiter = res;
      this._worker.postMessage({ t: 'stats', reqId: 1 });
      setTimeout(() => { if (this._statsWaiter) { this._statsWaiter = null; res(this.stats); } }, 300);
    });
  }

  _tick(now) {
    if (this.opts.paused) return;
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

  _indexAt(t) {
    const n = this.manifest.n;
    if (this._starts) {
      const tot = this._starts[n];
      const tt = ((t % tot) + tot) % tot;
      let lo = 0, hi = n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (this._starts[mid + 1] <= tt) lo = mid + 1; else hi = mid; }
      return [Math.min(lo, n - 1)];
    }
    const tot = n * this._frameMs;
    const lt = ((t % tot) + tot) % tot;
    return [Math.floor(lt / this._frameMs)];
  }

  _draw(bmp, idx, force = false) {
    if (!force && idx === this._drawnIdx) return;
    const ctx = this.ctx;
    const cw = this.canvas.width, ch = this.canvas.height;
    if (cw === bmp.width && ch === bmp.height) {
      ctx.drawImage(bmp, 0, 0);
    } else {
      const m = this.manifest;
      const sc = Math.max(cw / m.w, ch / m.h);
      const dw = m.w * sc, dh = m.h * sc;
      ctx.drawImage(bmp, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
    }
    this._drawnIdx = idx;
    this._lastDrawTs = performance.now();
    this.stats.drawn++;
  }

  destroy() {
    this._destroyed = true;
    if (this._mode === 'worker') {
      try { this._worker && this._worker.postMessage({ t: 'destroy' }); } catch (e) {}
      try { this._worker && this._worker.terminate(); } catch (e) {}
      this._worker = null;
      return;
    }
    this._running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    if (this._cache) { for (const [, b] of this._cache) b.close(); this._cache.clear(); }
    if (this._pending) this._pending.clear();
  }
}

/**
 * <bg-loop src="xxx.bgz"> 自定义元素：铺满宿主，作为页面/区块背景。
 * 属性：src, ahead, speed, paused, backing(="viewport"|"source"), maxfps, dprcap, fit(="cover"|"fill"), smooth(="off"), worker(="off")
 */
// Node / SSR 构建配置里导入本包时没有 HTMLElement，退化为普通基类以保证 import 安全
const HTMLElementBase = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};
export class BgLoopElement extends HTMLElementBase {
  static get observedAttributes() { return ['src', 'paused', 'speed']; }
  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host{position:absolute;inset:0;display:block;overflow:hidden;contain:strict;background:#04101f}
      canvas{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:cover;opacity:0;transition:opacity .25s linear;pointer-events:none}
      canvas.fill{object-fit:fill}
      canvas.on{opacity:1}
    </style><canvas part="canvas"></canvas>`;
    this.canvas = root.querySelector('canvas');
    this.player = null;
    this._ro = null;
  }
  get fit() { return this.getAttribute('fit') || 'cover'; }
  connectedCallback() { this._init(); }
  disconnectedCallback() { this._teardown(); }
  attributeChangedCallback(name, oldV, newV) {
    if (oldV === newV) return;
    if (name === 'src') { if (this.isConnected) { this._teardown(); this._init(); } }
    if (name === 'paused' && this.player) { newV != null ? this.player.pause() : this.player.resume(); }
    if (name === 'speed' && this.player) { this.player.setSpeed(parseFloat(newV) || 1); }
  }
  async _init() {
    const src = this.getAttribute('src');
    if (!src) return;
    const num = (n, d) => { const v = parseFloat(this.getAttribute(n)); return Number.isFinite(v) ? v : d; };
    this.canvas.classList.toggle('fill', this.fit === 'fill');
    const player = new BgLoop({
      src,
      canvas: this.canvas,
      worker: this.getAttribute('worker') !== 'off',
      ahead: num('ahead', 6),
      speed: num('speed', 1),
      paused: this.hasAttribute('paused'),
      backing: this.getAttribute('backing') || 'viewport',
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
  _teardown() {
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    if (this.player) { this.player.destroy(); this.player = null; }
    // 已 transferControlToOffscreen 的 canvas 不能再次 transfer，重建一个干净的 canvas 以便重新 init
    const fresh = this.canvas.cloneNode(false);
    fresh.className = '';
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('bg-loop')) {
  customElements.define('bg-loop', BgLoopElement);
}
