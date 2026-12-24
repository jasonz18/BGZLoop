// Benchmark cases for the background-animation study.
// Each case sets up a full-viewport (1920x1080) background and resolves ready when it is playing.
import { BgLoop } from '/bgpack/bg-loop.js';

const A = '/research/assets';
const stage = document.getElementById('stage');
const params = new URLSearchParams(location.search);
const caseId = params.get('case') || 'blank';
const dataPostfix = params.get('d') || '';

const pm = new Promise((r) => { window.__markStart = r; });

const rafTimes = [];
let measuring = false;
(function monitor(t) {
  if (measuring) rafTimes.push(t);
  requestAnimationFrame(monitor);
})(performance.now());

function readyWhen(pred, timeout = 20000) {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    (function poll() {
      let ok = false;
      try { ok = pred(); } catch (e) { /* not yet */ }
      if (ok) return res(performance.now() - t0);
      if (performance.now() - t0 > timeout) return rej(new Error('ready timeout: ' + caseId));
      setTimeout(poll, 10);
    })();
  });
}

function addVideo(src) {
  const v = document.createElement('video');
  v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true; v.preload = 'auto';
  v.src = src;
  stage.appendChild(v);
  return readyWhen(() => v.readyState >= 3 && !v.paused, 20000).then(() => {
    v.play().catch(() => {});
  });
}

function addImg(src) {
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  stage.appendChild(img);
  return img.decode().then(() => undefined);
}

async function loadInfo(name) {
  return (await fetch(`${A}/${name}/info.json`)).json();
}

const cases = {
  blank: async () => undefined,

  static: async () => {
    await addImg(`${A}/p960_15_q72/still.webp`);
  },

  video_orig: () => addVideo('/research/assets/video/orig_1080_30.mp4'),
  video_noaudio: () => addVideo('/research/assets/video/v1080_30_noaudio.mp4'),
  video_960_15: () => addVideo('/research/assets/video/v960_15_h264.mp4'),

  animwebp_960_15: () => addImg(`${A}/p960_15_q72/anim.webp`),
  animwebp_640_15: () => addImg(`${A}/p640_15_q70/anim.webp`),
  apng_960_15: () => addImg(`${A}/p960_15_q72/anim.apng`),

  pack_1280_15: () => addPack('p1280_15_q72', {}),
  pack_960_15: () => addPack('p960_15_q72', {}),
  pack_960_15_w_src: () => addPack('p960_15_q72', { backing: 'source' }),
  pack_960_15_main_vp: () => addPack('p960_15_q72', { worker: 'off', backing: 'viewport' }),
  pack_960_15_main_src: () => addPack('p960_15_q72', { worker: 'off', backing: 'source' }),
  pack_960_15_ahead10: () => addPack('p960_15_q72', { ahead: 10 }),
  pack_960_15_nn: () => addPack('p960_15_q72', { smooth: 'off' }),
  pack_960_12: () => addPack('p960_12_q70', {}),
  pack_960_10: () => addPack('p960_10_q70', {}),
  pack_960_30: () => addPack('p960_30_q72', {}),
  pack_640_15: () => addPack('p640_15_q70', {}),
  pack_640_12: () => addPack('p640_12_q70', {}),
  pack_640_10: () => addPack('p640_10_q70', {}),

  sprite_480_12: async () => {
    const info = await loadInfo('p480_12_q70');
    const img = new Image();
    img.src = `${A}/p480_12_q70/sprite.webp`;
    await img.decode();
    const cv = document.createElement('canvas');
    cv.width = info.width; cv.height = info.height;
    stage.appendChild(cv);
    const ctx = cv.getContext('2d', { alpha: false });
    const { cols } = info.sprite;
    const n = info.frames, fm = 1000 / info.fps;
    const t0 = performance.now();
    let last = -1;
    (function tick(now) {
      const idx = Math.floor((now - t0) / fm) % n;
      if (idx !== last) {
        last = idx;
        const sx = (idx % cols) * info.width, sy = Math.floor(idx / cols) * info.height;
        ctx.drawImage(img, sx, sy, info.width, info.height, 0, 0, info.width, info.height);
        st.drawn++;
      }
      requestAnimationFrame(tick);
    })(t0);
  },

  webcodecs_960_15: async () => {
    const info = await loadInfo('p960_15_q72');
    const buf = new Uint8Array(await (await fetch('/research/assets/video/v960_15_annexb.h264')).arrayBuffer());
    // split Annex-B: NAL units, access units start at AUD (type 9)
    const units = [];
    const n = buf.length;
    let i = 0, curStart = -1;
    const findStart = (from) => {
      for (let k = from; k + 3 < n; k++) {
        if (buf[k] === 0 && buf[k + 1] === 0 && (buf[k + 2] === 1 || (buf[k + 2] === 0 && buf[k + 3] === 1))) return k;
      }
      return -1;
    };
    const starts = [];
    let p = findStart(0);
    while (p >= 0) {
      starts.push(p);
      const codeLen = buf[p + 2] === 1 ? 3 : 4;
      p = findStart(p + codeLen);
    }
    for (let s = 0; s < starts.length; s++) {
      const a = starts[s], b = s + 1 < starts.length ? starts[s + 1] : n;
      const codeLen = buf[a + 2] === 1 ? 3 : 4;
      const type = buf[a + codeLen] & 0x1f;
      if (type === 9) { if (curStart >= 0) units.push(buf.subarray(curStart, a)); curStart = a; }
    }
    if (curStart >= 0) units.push(buf.subarray(curStart, n));
    const chunks = units.map((u, i) => {
      let key = false;
      for (let k = 0; k + 3 < u.length; k++) {
        if (u[k] === 0 && u[k + 1] === 0 && u[k + 2] === 1) {
          const t = u[k + 3] & 0x1f;
          if (t === 5) { key = true; break; }
          if (t === 1) break;
        }
      }
      return { data: u, key };
    });
    const fm = 1000 / info.fps;
    const cv = document.createElement('canvas');
    cv.width = info.width; cv.height = info.height;
    stage.appendChild(cv);
    const ctx = cv.getContext('2d', { alpha: false });
    const queue = new Map(); // ms timestamp -> VideoFrame
    let fed = 0, tBase = performance.now(), lastIdx = -1, decodingErr = null;
    let decoder = null;
    let flushAt = null;
    const makeDecoder = () => {
      decoder = new VideoDecoder({
        output: (frame) => {
          queue.set(Math.round(frame.timestamp / (fm * 1000)), frame);
        },
        error: (e) => { decodingErr = e; },
      });
      decoder.configure({ codec: 'avc1.4D401F', optimizeForLatency: true });
    };
    makeDecoder();
    const feed = (idx, tsMs) => {
      decoder.decode(new EncodedVideoChunk({
        type: chunks[idx].key ? 'key' : 'delta',
        timestamp: Math.round(tsMs * 1000),
        data: chunks[idx].data,
      }));
    };
    const loop = (now) => {
      if (decodingErr) { st.error = String(decodingErr); return; }
      const elapsed = now - tBase;
      const total = chunks.length * fm;
      if (elapsed >= total) {
        // loop: flush, reset
        decoder.flush().then(() => { queue.forEach((f) => f.close()); queue.clear(); fed = 0; tBase = performance.now(); });
        requestAnimationFrame(loop);
        return;
      }
      const idx = Math.floor(elapsed / fm);
      const wantFed = Math.min(chunks.length, idx + 8);
      try {
        while (fed < wantFed) { feed(fed, fed * fm); fed++; }
      } catch (e) { st.error = 'feed@' + fed + ': ' + e.message; return; }
      if (idx !== lastIdx) {
        const f = queue.get(idx);
        if (f) { ctx.drawImage(f, 0, 0); f.close(); queue.delete(idx); lastIdx = idx; st.drawn++; }
      }
      // drop very old frames
      queue.forEach((f, k) => { if (k < idx - 2) { f.close(); queue.delete(k); } });
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  },
};

const st = { drawn: 0, error: null };
window.__st = st;

async function addPack(name, opts) {
  const el = document.createElement('bg-loop');
  el.setAttribute('src', `${A}/${name}/pack.bgz`);
  for (const [k, v] of Object.entries(opts)) el.setAttribute(k, String(v));
  const done = new Promise((res, rej) => {
    el.addEventListener('bgloop:ready', () => res(el), { once: true });
    el.addEventListener('bgloop:error', (e) => rej(e.detail), { once: true });
  });
  stage.appendChild(el);
  const host = await done;
  window.__player = host.player;
  return undefined;
}

const api = {
  async ready() {
    if (caseId === 'pack_custom') return;
    const fn = cases[caseId];
    if (!fn) throw new Error('unknown case ' + caseId);
    await fn();
  },
  begin() {
    rafTimes.length = 0;
    measuring = true;
    if (window.__player) window.__player.resetStats();
    st.drawn = 0;
  },
  async end() {
    const pstats = window.__player ? await window.__player.getStats() : null;
    measuring = false;
    const d = [];
    for (let i = 1; i < rafTimes.length; i++) d.push(rafTimes[i] - rafTimes[i - 1]);
    const sorted = [...d].sort((a, b) => a - b);
    const q = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
    const wall = rafTimes.length > 1 ? rafTimes[rafTimes.length - 1] - rafTimes[0] : 0;
    let long25 = 0, long50 = 0, long100 = 0, frozen = 0;
    for (const x of d) { if (x > 25) long25++; if (x > 50) { long50++; frozen += x; } if (x > 100) long100++; }
    const pl = window.__player;
    return {
      case: caseId,
      rafCount: d.length,
      rafFps: +(1000 * d.length / wall).toFixed(1),
      rafP50: +q(0.5).toFixed(2), rafP95: +q(0.95).toFixed(2), rafP99: +q(0.99).toFixed(2), rafMax: +q(1).toFixed(1),
      long25, long50, long100,
      renderedFrames: pstats ? pstats.drawn : st.drawn,
      missed: pstats ? pstats.missed : 0,
      resets: pstats ? pstats.resets : 0,
      decodeMsAvg: pstats && pstats.decodeCount ? +(pstats.decodeMs / pstats.decodeCount).toFixed(2) : null,
      decodeCount: pstats ? pstats.decodeCount : 0,
      mode: pl ? pl._mode : undefined,
      error: st.error,
    };
  },
};

window.__bench = api;
