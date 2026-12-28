// E2E for h264 pack runtime (tools/bgzpack/internal/server/web/bg-video.js / BgVideo / <bg-video>), asset magic "h264" (assets/h264/*.bgz):
//   A. unified viewer tools/bgzpack/view.html on file:// (drag-drop: h264 pack, pause/resume, backing switch, reload, mp4 compare)
//   B. direct API on http:// (Worker + OffscreenCanvas): 2 loop rounds, paused start/resume, speed, resize, backing=source
//   B3. legacy magic "BGZ2" + manifest.v=2 read-compat (sniff/parse/BgVideo)
//   C. error paths: no VideoDecoder (main fallback) -> error.code='no-webcodecs'; bad codec -> 'unsupported-codec';
//      corrupted AUs -> decode-error event with message, page stays alive
//   D. <bg-video> custom element: bgvideo:ready + playing
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BGZ = path.join(ROOT, 'assets/h264/bg.bgz');
const VIEW = path.join(ROOT, 'tools/bgzpack/view.html');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.bgz': 'application/octet-stream', '.mp4': 'video/mp4', '.webp': 'image/webp' };
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgv-'));
const port = 33000 + Math.floor(Math.random() * 2000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,800', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let boot = '';
await new Promise((res) => proc.stderr.on('data', (d) => { boot += d; if (boot.includes('DevTools listening')) res(); }));
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
};
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let fails = 0;
const check = (name, ok, info) => {
  if (!ok) fails++;
  console.log((ok ? '  PASS ' : '  FAIL ') + name + (info !== undefined ? '  ' + (typeof info === 'string' ? info : JSON.stringify(info)) : ''));
};

async function openTarget(url, opts = {}) {
  const { targetId } = await rpc('Target.createTarget', { url });
  const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
  const excs = [];
  // per-session event listener via a thin wrapper: CDP events carry sessionId
  const onMsg = (raw) => {
    const m = JSON.parse(raw.data);
    if (m.sessionId === sessionId && m.method === 'Runtime.exceptionThrown') {
      excs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  ws.addEventListener('message', onMsg);
  await rpc('Runtime.enable', {}, sessionId);
  await rpc('Page.enable', {}, sessionId);
  await rpc('DOM.enable', {}, sessionId);
  const ev = async (expr) => {
    const r = await rpc('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  return { targetId, sessionId, ev, excs, close: () => ws.removeEventListener('message', onMsg) };
}

/* ------------------------------------------------------------------ A. viewer on file:// */
console.log('[A] tools/bgzpack/view.html on file://');
{
  const t = await openTarget('file://' + VIEW);
  await sleep(500);
  const setFile = async (file = BGZ) => {
    const { root } = await rpc('DOM.getDocument', { depth: 2 }, t.sessionId);
    const { nodeId } = await rpc('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }, t.sessionId);
    await rpc('DOM.setFileInputFiles', { files: [file], nodeId }, t.sessionId);
  };
  const state = () => t.ev(`JSON.stringify({center: document.getElementById('center').style.display, err: document.getElementById('err').textContent,
    meta: document.getElementById('meta').textContent, stat: document.getElementById('chip-stat') && document.getElementById('chip-stat').textContent,
    mode: document.getElementById('chip-mode') && document.getElementById('chip-mode').textContent, canvas: cv.width+'x'+cv.height})`);
  const drawnOf = (stat) => parseInt((stat || '').match(/(\d+)\s*帧/)?.[1] || '-1', 10);
  await setFile(); await sleep(2200);
  const s1 = JSON.parse(await state());
  check('loaded & meta', /avc1\.4D401F/.test(s1.meta) && /GOP 15/.test(s1.meta) && s1.center === 'none' && !s1.err, { mode: s1.mode, canvas: s1.canvas });
  check('worker mode', s1.mode === 'worker');
  const d1 = drawnOf(s1.stat); await sleep(800); const s2 = JSON.parse(await state()); const d2 = drawnOf(s2.stat);
  check('playing', d2 > d1 && d1 >= 0, { d1, d2 });

  await t.ev(`document.getElementById('b-pause').click()`); await sleep(500);
  const a = drawnOf(JSON.parse(await state()).stat); await sleep(700); const b = drawnOf(JSON.parse(await state()).stat);
  check('pause freezes', a === b && a > 0, { a, b });
  await t.ev(`document.getElementById('b-pause').click()`); await sleep(900);
  const c = drawnOf(JSON.parse(await state()).stat);
  check('resume advances', c > b, { b, c });

  await t.ev(`document.getElementById('b-back').click()`); await sleep(1800);
  const s3 = JSON.parse(await state());
  check('backing=source -> 960x540', s3.canvas === '960x540' && s3.mode === 'worker' && !s3.err, { canvas: s3.canvas, err: s3.err });
  const d3 = drawnOf(s3.stat); await sleep(600); const d4 = drawnOf(JSON.parse(await state()).stat);
  check('playing after backing switch', d4 > d3, { d3, d4 });

  await t.ev(`document.getElementById('b-reopen').click()`); await sleep(300);
  await setFile(); await sleep(1800);
  const s4 = JSON.parse(await state());
  const d5 = drawnOf(s4.stat); await sleep(600); const d6 = drawnOf(JSON.parse(await state()).stat);
  check('reload works', s4.center === 'none' && !s4.err && d6 > d5, { err: s4.err, d5, d6 });

  // A2: 直接打开 .mp4 原片 -> 走原生 <video> 对照（不走 WebCodecs）
  const vstate = () => t.ev(`JSON.stringify({center: document.getElementById('center').style.display, err: document.getElementById('err').textContent,
    meta: document.getElementById('meta').innerText.replace(/\\n/g, ' '), vidOn: document.getElementById('vid').classList.contains('on'),
    vw: document.getElementById('vid').videoWidth, vh: document.getElementById('vid').videoHeight,
    paused: document.getElementById('vid').paused, t: document.getElementById('vid').currentTime,
    back: document.getElementById('b-back').style.display, pauseBtn: document.getElementById('b-pause').textContent})`);
  await sleep(300);
  await setFile(path.join(ROOT, 'assets/src/demo2.mp4')); await sleep(2200);
  const v1 = JSON.parse(await vstate());
  await sleep(800); const v2 = JSON.parse(await vstate());
  check('mp4 opens via native <video>', !v1.err && v1.center === 'none' && v1.vidOn && v1.vw === 1920 && v1.vh === 1080 && v1.back === 'none' && /原生 <video> 对照/.test(v1.meta) && v2.t > v1.t + 0.2, { vw: v1.vw, vh: v1.vh, t1: +v1.t.toFixed(2), t2: +v2.t.toFixed(2), back: v1.back });
  await t.ev(`document.getElementById('b-pause').click()`); await sleep(400);
  const vp = JSON.parse(await vstate()); await sleep(500); const vp2 = JSON.parse(await vstate());
  check('mp4 pause freezes native <video>', vp.paused && vp.pauseBtn === '继续' && Math.abs(vp2.t - vp.t) < 0.05, { paused: vp.paused, btn: vp.pauseBtn, dt: +(vp2.t - vp.t).toFixed(3) });
  await t.ev(`document.getElementById('b-pause').click()`); await sleep(600);
  const vr = JSON.parse(await vstate());
  check('mp4 resume advances', !vr.paused && vr.pauseBtn === '暂停' && vr.t > vp2.t + 0.2, { paused: vr.paused, t: +vr.t.toFixed(2) });
  await setFile(); await sleep(2200);
  const s5 = JSON.parse(await state());
  const d7 = drawnOf(s5.stat); await sleep(600); const d8 = drawnOf(JSON.parse(await state()).stat);
  check('h264 pack again after mp4 (canvas + worker)', s5.center === 'none' && !s5.err && s5.mode === 'worker' && s5.canvas !== '1920x1080' && d8 > d7, { canvas: s5.canvas, mode: s5.mode, d7, d8, err: s5.err });
  check('no page exceptions (A)', t.excs.length === 0, t.excs.length ? t.excs : 'none');
  t.close();
  await rpc('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
}

/* ------------------------------------------------------------------ B/C/D. direct API on http:// */
console.log('[B] direct API: loop 2 rounds at speed=2, pause/resume, worker mode');
{
  const t = await openTarget(`http://127.0.0.1:${PORT}/tools/bgzpack/view.html`);
  await sleep(400);
  const r = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const c = document.createElement('canvas'); c.width = 640; c.height = 360; document.body.appendChild(c);
    const events = [];
    const v = new mod.BgVideo({ src: buf, canvas: c, speed: 2, onEvent: (e) => events.push(e.type + (e.code ? ':' + e.code : '')) });
    const m = await v.ready;
    await v.start();
    await new Promise((r) => setTimeout(r, 13800));
    const st = await v.getStats();
    v.pause(); await new Promise((r) => setTimeout(r, 200)); const a = (await v.getStats()).drawn;
    await new Promise((r) => setTimeout(r, 400)); const b = (await v.getStats()).drawn;
    v.resume(); await new Promise((r) => setTimeout(r, 500)); const c2 = (await v.getStats()).drawn;
    const out = { mode: v._mode, n: m.n, codec: m.codec, allIntra: m.allIntra, gop: m.gop, st, frozen: a === b, resumed: c2 > b, events: [...new Set(events)] };
    v.destroy();
    return JSON.stringify(out);
  })()`));
  check('worker mode + manifest', r.mode === 'worker' && r.codec === 'avc1.4D401F' && r.n === 194 && r.gop === 15 && r.allIntra === false, { mode: r.mode, codec: r.codec, n: r.n });
  check('loop >= 2 rounds (drawn >= 2n)', r.st.drawn >= 2 * r.n, { drawn: r.st.drawn, n: r.n });
  check('resets=0 missed small error=0', r.st.resets === 0 && r.st.error === 0 && r.st.missed <= 6, { missed: r.st.missed, resets: r.st.resets, error: r.st.error });
  check('pause freezes / resume advances', r.frozen && r.resumed, { frozen: r.frozen, resumed: r.resumed });
  check('no error events', !r.events.some((e) => e.startsWith('error') || e.startsWith('decode-error')), r.events);

  console.log('[B2] paused start / speed / resize / backing=source');
  const r2 = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const c = document.createElement('canvas'); c.style.cssText = 'position:fixed;left:0;top:0;width:480px;height:270px'; document.body.appendChild(c);
    const events = [];
    // paused:true starts frozen on first frame, resume() plays from t=0
    const v = new mod.BgVideo({ src: buf, canvas: c, paused: true, onEvent: (e) => events.push(e.type) });
    await v.ready; await v.start(); await new Promise((r) => setTimeout(r, 450));
    const s0 = await v.getStats();
    v.resume(); await new Promise((r) => setTimeout(r, 700));
    const s1 = await v.getStats();
    v.setSpeed(2); await new Promise((r) => setTimeout(r, 600));
    const s2 = await v.getStats();
    // resize: viewport pixel size changes when CSS box changes
    c.style.width = '640px'; c.style.height = '360px';
    v.resize(); await new Promise((r) => setTimeout(r, 400));
    const dimResized = c.width + 'x' + c.height;
    const s3 = await v.getStats();
    v.destroy();
    // backing=source uses a fresh canvas (previous canvas was transferred to Offscreen)
    const c2 = document.createElement('canvas'); c2.style.cssText = 'position:fixed;left:0;top:0;width:480px;height:270px'; document.body.appendChild(c2);
    const v2 = new mod.BgVideo({ src: buf, canvas: c2, backing: 'source' });
    await v2.ready; await v2.start(); await new Promise((r) => setTimeout(r, 600));
    const dimSource = c2.width + 'x' + c2.height;
    const st2 = await v2.getStats();
    v2.destroy();
    return JSON.stringify({ s0d: s0.drawn, s1d: s1.drawn, s2d: s2.drawn, s3d: s3.drawn, dimResized, dimSource, st2d: st2.drawn, events: [...new Set(events)] });
  })()`));
  check('paused start draws 1 frame then resume advances', r2.s0d === 1 && r2.s1d > r2.s0d, { s0: r2.s0d, s1: r2.s1d });
  check('speed=2 keeps drawing', r2.s2d > r2.s1d + 6, { s1: r2.s1d, s2: r2.s2d });
  check('resize -> 640x360 & redraw', r2.dimResized === '640x360' && r2.s3d > r2.s2d, { dim: r2.dimResized, s2: r2.s2d, s3: r2.s3d });
  check('backing=source -> 960x540 & plays', r2.dimSource === '960x540' && r2.st2d > 1, { dim: r2.dimSource, drawn: r2.st2d });
  check('no error events (B2)', !r2.events.some((e) => e === 'error' || e === 'decode-error'), r2.events);

  console.log('[B3] legacy magic BGZ2 + manifest.v=2 still accepted (read-compat)');
  const r2b = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const sniffNew = mod.sniffBgz(buf);
    const u8 = new Uint8Array(buf.slice(0));
    u8.set([0x42, 0x47, 0x5a, 0x32], 0);            // "BGZ2"
    const dv = new DataView(u8.buffer); const ml = dv.getUint32(4, true);
    const man = new TextDecoder().decode(u8.subarray(8, 8 + ml));
    const at = man.indexOf('"v":1');
    u8[8 + at + 4] = 0x32;                           // "v":2
    const sniff = mod.sniffBgz(u8.buffer);
    const parsed = mod.parseBgzH264(u8.buffer).manifest;
    const c = document.createElement('canvas'); c.width = 320; c.height = 180; document.body.appendChild(c);
    const v = new mod.BgVideo({ src: u8.buffer, canvas: c });
    const m = await v.ready; v.destroy(); c.remove();
    return JSON.stringify({ sniffNew, sniff, parsedV: parsed.v, v: m.v, n: m.n, alias: mod.parseBgz2 === mod.parseBgzH264 });
  })()`));
  check('new magic sniffed as h264 (not legacy)', r2b.sniffNew && r2b.sniffNew.codec === 'h264' && r2b.sniffNew.legacy === false, r2b.sniffNew);
  check('legacy BGZ2 magic + v2 accepted by sniff/parse/BgVideo', r2b.sniff && r2b.sniff.codec === 'h264' && r2b.sniff.legacy === true && r2b.parsedV === 2 && r2b.v === 2 && r2b.n === 194 && r2b.alias === true, r2b);

  console.log('[C1] missing VideoDecoder (main fallback) -> error.code=no-webcodecs');
  const r3 = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const c = document.createElement('canvas'); document.body.appendChild(c);
    const desc = Object.getOwnPropertyDescriptor(window, 'VideoDecoder');
    window.VideoDecoder = undefined;
    const events = [];
    const v = new mod.BgVideo({ src: buf, canvas: c, worker: false, onEvent: (e) => events.push({ type: e.type, code: e.code }) });
    let code = null, msg = null;
    try { await v.ready; } catch (e) { code = e.code || null; msg = e.message; }
    if (desc) Object.defineProperty(window, 'VideoDecoder', desc); else delete window.VideoDecoder;
    const out = { mode: v._mode, code, msg, events };
    v.destroy();
    return JSON.stringify(out);
  })()`));
  check('main fallback rejects with no-webcodecs', r3.mode === 'main' && r3.code === 'no-webcodecs' && r3.events.some((e) => e.type === 'error' && e.code === 'no-webcodecs'), { mode: r3.mode, code: r3.code, msg: r3.msg });

  console.log('[C2] unsupported codec (worker mode) -> error.code=unsupported-codec');
  const r4 = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const u8 = new Uint8Array(buf.slice(0));
    const needle = new TextEncoder().encode('avc1.4D401F');
    const repl = new TextEncoder().encode('avc1.000000');
    let at = -1; for (let i = 0; i + needle.length <= u8.length; i++) { let ok = true; for (let k = 0; k < needle.length; k++) if (u8[i + k] !== needle[k]) { ok = false; break; } if (ok) { at = i; break; } }
    // 只改 manifest 区（JSON 字符串），码流负载不受影响
    for (let k = 0; k < repl.length; k++) u8[at + k] = repl[k];
    const c = document.createElement('canvas'); document.body.appendChild(c);
    const events = [];
    const v = new mod.BgVideo({ src: u8.buffer, canvas: c, onEvent: (e) => events.push({ type: e.type, code: e.code }) });
    let code = null, msg = null;
    try { await v.ready; } catch (e) { code = e.code || null; msg = e.message; }
    const out = { at, mode: v._mode, code, msg, events };
    v.destroy();
    return JSON.stringify(out);
  })()`));
  check('patched manifest + unsupported-codec error', r4.at > 0 && r4.code === 'unsupported-codec' && r4.events.some((e) => e.type === 'error' && e.code === 'unsupported-codec'), { at: r4.at, code: r4.code, msg: r4.msg });

  console.log('[C3] corrupted AUs -> decode-error event, page stays alive');
  const r5 = JSON.parse(await t.ev(`(async () => {
    const mod = await import('/tools/bgzpack/internal/server/web/bg-video.js');
    const buf = await (await fetch('/assets/h264/bg.bgz')).arrayBuffer();
    const u8 = new Uint8Array(buf.slice(0));
    const dv = new DataView(u8.buffer);
    const ml = dv.getUint32(4, true);
    const m = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + ml)));
    const n = m.n, offBase = 8 + ml, base = offBase + 4 * n;
    const auOff = (i) => dv.getUint32(offBase + i * 4, true);
    // 破坏第 1 个 GOP 的若干 AU（非首帧，避免 ready 阶段就失败）：把 IDR 切片内容涂成 0xFF
    for (let i = 30; i < 36; i++) {
      const s = base + auOff(i), e = base + (i + 1 < n ? auOff(i + 1) : u8.length - base);
      for (let p = s + 16; p < Math.min(e, s + 200); p++) u8[p] = 0xFF;
    }
    const c = document.createElement('canvas'); c.width = 640; c.height = 360; document.body.appendChild(c);
    const events = [];
    const v = new mod.BgVideo({ src: u8.buffer, canvas: c, speed: 3, onEvent: (e) => events.push(e) });
    const ready = await v.ready.then(() => true).catch(() => false);
    await v.start();
    await new Promise((r) => setTimeout(r, 4500));
    const st = await v.getStats();
    const de = events.filter((e) => e.type === 'decode-error').map((e) => ({ message: e.detail && e.detail.message, code: e.detail && e.detail.code }));
    const out = { ready, drawn: st.drawn, missed: st.missed, resets: st.resets, error: st.error, decodeErrors: de.length, firstDe: de[0] || null };
    v.destroy();
    return JSON.stringify(out);
  })()`));
  check('decode-error emitted with message, still alive', r5.ready && r5.decodeErrors > 0 && !!r5.firstDe && typeof r5.firstDe.message === 'string' && r5.firstDe.message.length > 0, { errs: r5.decodeErrors, first: r5.firstDe, drawn: r5.drawn, resets: r5.resets });

  console.log('[D] <bg-video> custom element');
  const r6 = JSON.parse(await t.ev(`(async () => {
    const el = document.createElement('bg-video');
    el.setAttribute('src', '/assets/h264/demo2.bgz');
    el.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;display:block';
    const p = new Promise((res) => { el.addEventListener('bgvideo:ready', (e) => res({ ok: true, detail: e.detail })); el.addEventListener('bgvideo:error', (e) => res({ ok: false, err: String(e.detail && e.detail.message || e.detail) })); setTimeout(() => res({ ok: false, err: 'timeout' }), 6000); });
    document.body.appendChild(el);
    const r = await p;
    await new Promise((x) => setTimeout(x, 900));
    const out = { ok: r.ok, err: r.err || null, codec: r.detail && r.detail.codec, n: r.detail && r.detail.n, drawn: el.player && el.player.stats.drawn, mode: el.player && el.player._mode, canvas: el.canvas.width + 'x' + el.canvas.height };
    el.remove();
    return JSON.stringify(out);
  })()`));
  check('<bg-video> ready + playing', r6.ok && r6.codec === 'avc1.4D401F' && r6.n === 299 && r6.drawn > 2 && r6.mode === 'worker', r6);

  console.log('[D2] <bg-video src> in static HTML (attribute present at upgrade)');
  // 回归：静态标签升级时浏览器先触发 attributeChangedCallback 再触发 connectedCallback，
  // 旧实现会初始化两次（第二次 transferControlToOffscreen 失败 -> 落主线程死掉，页面不播）。
  const r6b = JSON.parse(await t.ev(`(async () => {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;display:block';
    document.body.appendChild(host);
    host.innerHTML = '<bg-video src="/assets/h264/bg.bgz" style="position:relative;display:block;width:320px;height:180px"></bg-video>';
    const el = host.querySelector('bg-video');
    const r = await new Promise((res) => { el.addEventListener('bgvideo:ready', (e) => res({ ok: true, n: e.detail.n })); el.addEventListener('bgvideo:error', (e) => res({ ok: false, err: String((e.detail && e.detail.message) || e.detail) })); setTimeout(() => res({ ok: false, err: 'timeout' }), 8000); });
    await new Promise((x) => setTimeout(x, 1200));
    const p = el.player;
    const out = { ok: r.ok, err: r.err || null, n: r.n || null, mode: p && p._mode, drawn: p && p.stats.drawn, resets: p && p.stats.resets };
    el.remove(); host.remove();
    return JSON.stringify(out);
  })()`));
  check('<bg-video src> static markup plays (single init, worker)', r6b.ok && r6b.n === 194 && r6b.mode === 'worker' && r6b.drawn > 2 && r6b.resets === 0, r6b);
  check('no page exceptions (B/C/D)', t.excs.length === 0, t.excs.length ? t.excs : 'none');
  t.close();
  await rpc('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
}

console.log(fails === 0 ? 'BGVIDEO E2E ALL PASS' : `BGVIDEO E2E FAILED: ${fails} check(s)`);
await rpc('Browser.close').catch(() => {});
proc.kill('SIGKILL');
fs.rmSync(dir, { recursive: true, force: true });
server.close();
process.exit(fails === 0 ? 0 : 1);
