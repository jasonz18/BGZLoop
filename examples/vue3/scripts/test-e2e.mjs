// Vue 3 示例 E2E：headless Chrome 验证三方包组件播放、暂停/恢复、切素材、重建与原生元素
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../dist');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webp': 'image/webp', '.bgz': 'application/octet-stream',
};
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  const f = fs.existsSync(p) && fs.statSync(p).isDirectory() ? path.join(p, 'index.html') : p;
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgz-vue3-'));
const debugPort = 32000 + Math.floor(Math.random() * 2000);
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const proc = spawn(chrome, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1440,900',
  '--user-data-dir=' + dir, '--remote-debugging-port=' + debugPort, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

let stderr = '';
await new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error('Chrome 启动超时')), 15000);
  proc.stderr.on('data', (d) => {
    stderr += d;
    if (stderr.includes('DevTools listening')) { clearTimeout(t); res(); }
  });
  proc.on('exit', (c) => { clearTimeout(t); rej(new Error('Chrome 退出: ' + c)); });
});

const ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pend = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) {
    const p = pend.get(m.id);
    pend.delete(m.id);
    m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
  }
};
const rpc = (method, params = {}, sessionId) =>
  new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { targetId } = await rpc('Target.createTarget', { url: `http://127.0.0.1:${PORT}/` });
const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
await rpc('Runtime.enable', {}, sessionId);
const ev = async (expr) => {
  const r = await rpc('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
};

const snap = () => ev(`JSON.stringify({
  errs: window.__errs || [],
  canvas: (() => { const c = document.querySelector('.bgzloop-canvas'); return c ? { w: c.width, h: c.height, opacity: c.style.opacity } : null; })(),
  drawn: +(document.getElementById('s-drawn')?.textContent || 0),
  meta: document.querySelectorAll('.v')[1]?.textContent,
  frames: document.querySelectorAll('.v')[2]?.textContent,
  log: [...document.querySelectorAll('.log li b')].map(x => x.textContent),
  custom: !!customElements.get('bg-loop') && !!(document.querySelector('bg-loop')?.player),
})`);

await ev(`window.__errs = []; addEventListener('error', e => __errs.push(String(e.message))); addEventListener('unhandledrejection', e => __errs.push(String(e.reason)))`);
await sleep(2600);
const init = JSON.parse(await snap());
console.log('initial   ', init);

await ev(`document.getElementById('b-pause').click()`);
await sleep(700);
const p1 = JSON.parse(await snap());
await sleep(800);
const p2 = JSON.parse(await snap());
console.log('paused    ', { drawn1: p1.drawn, drawn2: p2.drawn, frozen: p1.drawn === p2.drawn });

await ev(`document.getElementById('b-pause').click()`);
await sleep(1000);
const r1 = JSON.parse(await snap());
await sleep(1000);
const r2 = JSON.parse(await snap());
console.log('resumed   ', { drawnDelta: r2.drawn - r1.drawn, ok: r2.drawn > r1.drawn });

await ev(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('渐变波纹')).click()`);
await sleep(2200);
const switched = JSON.parse(await snap());
console.log('switched  ', { meta: switched.meta, frames: switched.frames, canvas: switched.canvas, log: switched.log });

await ev(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('backing:')).click()`);
await sleep(1800);
await ev(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('worker:')).click()`);
await sleep(1800);
const rebuilt = JSON.parse(await snap());
console.log('rebuilt   ', { canvas: rebuilt.canvas, drawn: rebuilt.drawn, errs: rebuilt.errs });

await rpc('Browser.close').catch(() => {});
proc.kill('SIGKILL');
fs.rmSync(dir, { recursive: true, force: true });
server.close();

const ok = init.canvas?.opacity === '1' && init.custom && !init.errs.length &&
  p1.drawn === p2.drawn && r2.drawn > r1.drawn && switched.log.includes('ready') &&
  rebuilt.drawn > 0 && !rebuilt.errs.length;
console.log(ok ? 'PASS: Vue 3 三方包示例 E2E 全部通过' : 'FAIL: Vue 3 三方包示例 E2E 未通过');
process.exit(ok ? 0 : 1);
