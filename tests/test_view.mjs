// Verify tools/bgzpack/view.html works on file:// (no server) and survives repeated loads / backing switches.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VIEW = path.join(ROOT, 'tools/bgzpack/view.html');
const BGZ = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'assets/webp/bg.bgz');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v-'));
const port = 33000 + Math.floor(Math.random() * 2000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,800', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let buf = '';
await new Promise((res) => proc.stderr.on('data', (d) => { buf += d; if (buf.includes('DevTools listening')) res(); }));
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map();
const excs = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') excs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
};
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { targetId } = await rpc('Target.createTarget', { url: 'file://' + VIEW });
const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
await rpc('Runtime.enable', {}, sessionId);
await rpc('DOM.enable', {}, sessionId);
await rpc('Page.enable', {}, sessionId);
const ev = async (expr) => (await rpc('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)).result.value;
const state = () => ev(`JSON.stringify({center: document.getElementById('center').style.display, err: document.getElementById('err').textContent, meta: document.getElementById('meta').textContent, status: document.getElementById('chip-stat') && document.getElementById('chip-stat').textContent, mode: document.getElementById('chip-mode') && document.getElementById('chip-mode').textContent, canvas: cv.width+'x'+cv.height})`);
const setFile = async () => {
  const { root } = await rpc('DOM.getDocument', { depth: 2 }, sessionId);
  const { nodeId } = await rpc('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }, sessionId);
  await rpc('DOM.setFileInputFiles', { files: [BGZ], nodeId }, sessionId);
};
await sleep(600);
await setFile(); await sleep(1800);
console.log('1st load      ', await state());
await ev(`document.getElementById('b-back').click()`); await sleep(1600);
console.log('switch backing', await state());
await ev(`document.getElementById('b-reopen').click()`); await sleep(300);
await setFile(); await sleep(1800);
console.log('2nd load      ', await state());
await ev(`document.getElementById('b-pause').click()`); await sleep(400);
const a = await ev(`document.getElementById('chip-stat').textContent`); await sleep(700); const b = await ev(`document.getElementById('chip-stat').textContent`);
console.log('pause         ', { frozen: a === b, drawn: a });
await ev(`document.getElementById('b-pause').click()`); await sleep(700);
console.log('resume        ', { status: await ev(`document.getElementById('chip-stat').textContent`) });
// legacy alias: view-video.html is now only a tiny redirect shell -> merged view.html
const { targetId: aliasId } = await rpc('Target.createTarget', { url: 'file://' + path.join(ROOT, 'tools/bgzpack/view-video.html') });
await sleep(900);
const { sessionId: aliasSid } = await rpc('Target.attachToTarget', { targetId: aliasId, flatten: true });
const alias = JSON.parse((await rpc('Runtime.evaluate', { expression: `JSON.stringify({href: location.href.split('/').pop(), hasViewer: !!document.getElementById('file') && !!document.getElementById('cv')})`, returnByValue: true }, aliasSid)).result.value);
const aliasOk = alias.href === 'view.html' && alias.hasViewer;
console.log('alias redirect', { ...alias, ok: aliasOk });
console.log('exceptions    ', excs.length ? excs : 'none');
const shot = await rpc('Page.captureScreenshot', { format: 'png' }, sessionId);
fs.writeFileSync('/tmp/view_shot2.png', Buffer.from(shot.data, 'base64'));
await rpc('Browser.close').catch(() => {}); proc.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); process.exit(aliasOk && excs.length === 0 ? 0 : 1);
