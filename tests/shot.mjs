// Screenshot helper: node tests/shot.mjs <url> <out.png> [width] [height] [waitMs] [fullPage]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [url, out, w = '1440', h = '900', wait = '3500', full = '1'] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-'));
const port = 30000 + Math.floor(Math.random() * 10000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--force-device-scale-factor=1',
  `--window-size=${w},${h}`, `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let buf = '';
await new Promise((res, rej) => {
  proc.stderr.on('data', (d) => { buf += d; if (buf.includes('DevTools listening')) res(); });
  setTimeout(() => rej(new Error('chrome timeout')), 15000);
});
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } };
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const { targetId } = await rpc('Target.createTarget', { url });
const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
await rpc('Emulation.setDeviceMetricsOverride', { width: +w, height: +h, deviceScaleFactor: 1, mobile: false }, sessionId);
await new Promise((r) => setTimeout(r, +wait));
const errs = await rpc('Runtime.evaluate', { expression: 'JSON.stringify({errs: window.__errs||[], hasEl: !!customElements.get("bg-loop"), mode: window.__mode||null})', returnByValue: true }, sessionId).catch(() => ({ result: { value: '{}' } }));
console.log('page state:', errs.result && errs.result.value);
let clip;
if (full === '1') {
  const m = await rpc('Page.getLayoutMetrics', {}, sessionId);
  const cs = m.cssContentSize || m.contentSize;
  clip = { x: 0, y: 0, width: +w, height: Math.min(cs.height, 12000), scale: 1 };
}
const shot = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full === '1', clip }, sessionId);
fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out, fs.statSync(out).size);
await rpc('Browser.close').catch(() => {});
proc.kill('SIGKILL');
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
