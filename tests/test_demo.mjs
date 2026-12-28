// Smoke test for the webp runtime (tools/bgzpack/internal/server/web/bg-loop.js) in headless Chrome:
// exercises worker mode, pause/resume, resize, re-init, and bad frames.
// The test page is generated inline (no demo/ directory needed).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RUNTIME = '/tools/bgzpack/internal/server/web/bg-loop.js';
const HARNESS = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>bg-loop test harness</title></head>
<body>
<bg-loop id="bg" src="/assets/webp/bg.bgz"></bg-loop>
<div>
  <span id="s-size">—</span><span id="s-meta">—</span><span id="s-fps">—</span><span id="s-dec">—</span>
</div>
<button id="b-pause" aria-pressed="false">暂停</button>
<button id="b-backing" aria-pressed="true">canvas 后备：viewport</button>
<script type="module" src="${RUNTIME}"></script>
<script type="module">
  const $ = (id) => document.getElementById(id);
  const bg = $('bg');
  let lastDrawn = 0, lastAt = performance.now();
  setInterval(() => {
    const p = bg.player; if (!p) return;
    const m = p.manifest, s = p.stats;
    if (m) $('s-meta').textContent = m.w + '×' + m.h + ' / ' + m.fps + 'fps / ' + m.n + '帧';
    $('s-size').textContent = '5.1 MB';
    $('s-dec').textContent = (s.decodeCount ? (s.decodeMs / s.decodeCount).toFixed(1) : '—') + ' ms';
    const now = performance.now(), dt = (now - lastAt) / 1000;
    if (dt > 0.25) { $('s-fps').textContent = ((s.drawn - lastDrawn) / dt).toFixed(1) + ' fps'; lastDrawn = s.drawn; lastAt = now; }
  }, 250);
  $('b-pause').addEventListener('click', (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on));
    e.currentTarget.textContent = on ? '继续' : '暂停';
    if (on) bg.player?.pause(); else bg.player?.resume();
  });
  $('b-backing').addEventListener('click', (e) => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on));
    e.currentTarget.textContent = on ? 'canvas 后备：viewport' : 'canvas 后备：source';
    bg.setAttribute('backing', on ? 'viewport' : 'source');
    bg._teardown(); bg._init();
  });
</script>
</body>
</html>`;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webp': 'image/webp', '.bgz': 'application/octet-stream', '.mp4': 'video/mp4' };
const http = await import('node:http');
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (pathname === '/__harness__.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(HARNESS); return; }
  const f = path.join(ROOT, decodeURIComponent(pathname));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't-'));
const port = 31000 + Math.floor(Math.random() * 2000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1440,900', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let buf = '';
await new Promise((res) => proc.stderr.on('data', (d) => { buf += d; if (buf.includes('DevTools listening')) res(); }));
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } };
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { targetId } = await rpc('Target.createTarget', { url: `http://127.0.0.1:${PORT}/__harness__.html` });
const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
await rpc('Runtime.enable', {}, sessionId);
const ev = async (expr) => {
  const r = await rpc('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
await sleep(2500);
const snap = () => ev(`JSON.stringify({errs: (window.__errs||[]).length, mode: bg.player && bg.player._mode, dw: bg.player && bg.player.canvas.width, dh: bg.player && bg.player.canvas.height, manifest: bg.player && bg.player.manifest && {w: bg.player.manifest.w, fps: bg.player.manifest.fps, n: bg.player.manifest.n}, drawn: bg.player && bg.player.stats.drawn, missed: bg.player && bg.player.stats.missed, hud: {size: s_size(), meta: s_meta(), fps: s_fps(), dec: s_dec()}})`);
await ev(`window.s_size=()=>document.getElementById('s-size').textContent; window.s_meta=()=>document.getElementById('s-meta').textContent; window.s_fps=()=>document.getElementById('s-fps').textContent; window.s_dec=()=>document.getElementById('s-dec').textContent; window.__errs=[]; addEventListener('error',e=>__errs.push(String(e.message))); addEventListener('unhandledrejection',e=>__errs.push(String(e.reason)))`);
console.log('initial   ', await snap());

await ev(`document.getElementById('b-pause').click()`); await sleep(900);
const p1 = JSON.parse(await snap()); await sleep(700); const p2 = JSON.parse(await snap());
console.log('paused    ', { drawn1: p1.drawn, drawn2: p2.drawn, frozen: p1.drawn === p2.drawn, mode: p2.mode });
await ev(`document.getElementById('b-pause').click()`); await sleep(800);
const r1 = JSON.parse(await snap()); await sleep(900); const r2 = JSON.parse(await snap());
console.log('resumed   ', { drawnDelta: r2.drawn - r1.drawn, ok: r2.drawn > r1.drawn });

await ev(`document.getElementById('b-backing').click()`); await sleep(1800);
console.log('to source ', await snap());
await ev(`document.getElementById('b-backing').click()`); await sleep(1800);
console.log('to vp     ', await snap());

// corrupt-frame tolerance: inject bad frame into a copy of the bgz and load standalone BgLoop
const badUrl = `/assets/webp/bg.bgz`;
const badRes = await ev(`(async () => {
  const buf = await (await fetch('${badUrl}')).arrayBuffer();
  const u8 = new Uint8Array(buf.slice(0));
  // zero out the first 200 bytes of frame 0 payload (payload start = header + manifest + offsets)
  const dv = new DataView(u8.buffer); const ml = dv.getUint32(4, true);
  const realN = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + ml))).n; const b0 = 8 + ml + 4 * realN;
  for (let i = 0; i < 200; i++) u8[b0 + i] = 0;
  // frame 3 corrupt as well
  const o3 = dv.getUint32(8 + ml + 4 * 3, true); for (let i = 0; i < 10; i++) u8[b0 + o3 + i] = 0;
  const c = document.createElement('canvas'); c.width = 320; c.height = 180; c.style.cssText = 'position:fixed;left:0;top:0;z-index:99';
  document.body.appendChild(c);
  const { BgLoop } = await import('${RUNTIME}');
  const events = [];
  const loop = new BgLoop({ src: u8.buffer, canvas: c, onEvent: (e) => events.push(e.type) });
  const m = await loop.ready; await loop.start();
  await new Promise(r => setTimeout(r, 1200));
  const st = await loop.getStats(); loop.destroy();
  return JSON.stringify({ ok: !!m, drawn: st.drawn, missed: st.missed, resets: st.resets, events: [...new Set(events)] });
})()`);
console.log('bad frames', badRes);

// legacy magic BGZ1 (webp pack) read-compat: worker path must still decode; sniff must flag legacy
const legacyRes = await ev(`(async () => {
  const buf = await (await fetch('/assets/webp/demo2.bgz')).arrayBuffer();
  const u8 = new Uint8Array(buf.slice(0)); u8.set([0x42,0x47,0x5a,0x31], 0);   // "BGZ1"
  const { BgLoop, sniffBgz } = await import('${RUNTIME}');
  const sniffNew = sniffBgz(buf), sniffLegacy = sniffBgz(u8.buffer);
  const c = document.createElement('canvas'); c.width = 320; c.height = 180; c.style.cssText = 'position:fixed;left:0;top:0;z-index:99'; document.body.appendChild(c);
  const loop = new BgLoop({ src: u8.buffer, canvas: c });
  const m = await loop.ready; await loop.start(); await new Promise(r => setTimeout(r, 900));
  const st = await loop.getStats(); loop.destroy(); c.remove();
  return JSON.stringify({ sniffNew, sniffLegacy, ok: !!m, n: m.n, drawn: st.drawn, mode: loop._mode });
})()`);
const lg = JSON.parse(legacyRes);
console.log('legacy webp ', { sniffNew: lg.sniffNew, sniffLegacy: lg.sniffLegacy, ok: lg.ok && lg.drawn > 1, n: lg.n, drawn: lg.drawn, mode: lg.mode });
if (!(lg.sniffNew.codec === 'webp' && !lg.sniffNew.legacy && lg.sniffLegacy.codec === 'webp' && lg.sniffLegacy.legacy && lg.ok && lg.drawn > 1)) {
  console.log('LEGACY WEBP CHECK FAILED'); process.exitCode = 1;
}

console.log('final errs', await ev(`JSON.stringify(window.__errs||[])`));
await rpc('Browser.close').catch(() => {}); proc.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); server.close(); process.exit(0);
