#!/usr/bin/env node
// Headless, CPU-only (software rendering) benchmark harness.
// For each case: launch fresh headless Chrome -> load bench page -> warm up -> measure 10 s wall:
//   * process CPU time (CDP SystemInfo.getProcessInfo, summed over all Chrome processes)
//   * renderer task time (CDP Performance.getMetrics TaskDuration/ScriptDuration)
//   * page rAF pacing (frame intervals, long frames), rendered frame count, decode ms/frame
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = path.join(__dirname, opt0('out', 'results.json'));
function opt0(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 ? process.argv[i + 1] : d; }

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const MEASURE_S = parseFloat(opt('sec', '10'));
const SETTLE_S = parseFloat(opt('settle', '2.5'));
const filter = opt('cases', '') ? opt('cases', '').split(',') : null;
const SEAM = args.includes('--seam'); // enable draw-seam sampling (polls getStats; adds overhead -> only for long seam runs)

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.apng': 'image/apng', '.mp4': 'video/mp4', '.h264': 'application/octet-stream', '.bgz': 'application/octet-stream', '.zip': 'application/zip' };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const file = path.join(ROOT, decodeURIComponent(u.pathname));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('nf'); return; }
  const st = fs.statSync(file);
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  if (range) {
    const s = range[1] ? parseInt(range[1]) : 0;
    const e = range[2] ? parseInt(range[2]) : st.size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Length': e - s + 1, 'Content-Range': `bytes ${s}-${e}/${st.size}`, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(file, { start: s, end: e }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(file).pipe(res);
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

let msgId = 0;
function rpc(ws, pending, method, params = {}, sessionId) {
  const id = ++msgId;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  ws.send(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('rpc timeout ' + method)); } }, 60000);
  });
}

function launch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgbench-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const flags = [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--user-data-dir=' + dir, '--remote-debugging-port=' + port,
    '--window-size=1920,1080', '--force-device-scale-factor=1',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-component-update',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-accelerated-video-decode',
    '--disable-features=CalculateNativeWinOcclusion,Translate,MediaRouter,InterestFeedContentSuggestions',
    'about:blank',
  ];
  const proc = spawn(CHROME, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('chrome start timeout: ' + buf.slice(-400))), 20000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) { clearTimeout(t); resolve({ proc, wsUrl: m[1], dir }); }
    });
    proc.on('exit', (c) => { if (!buf.includes('DevTools listening')) reject(new Error('chrome exited ' + c + ': ' + buf.slice(-400))); });
  });
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map();
    ws.onopen = () => resolve({ ws, pending });
    ws.onerror = (e) => reject(new Error('ws error ' + (e.message || '')));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id); pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      }
    };
  });
}

async function sumCpu(b, s) {
  try {
    const r = await rpc(b.ws, b.pending, 'SystemInfo.getProcessInfo', {}, undefined);
    return r.processInfo.reduce((a, p) => a + (p.cpuTime || 0), 0);
  } catch (e) { return null; }
}
async function metrics(b, s) {
  const r = await rpc(b.ws, b.pending, 'Performance.getMetrics', {}, s);
  const o = {};
  for (const m of r.metrics) o[m.name] = m.value;
  return o;
}
async function evalIn(b, s, expr, awaitPromise = true) {
  const r = await rpc(b.ws, b.pending, 'Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true }, s);
  if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runCase(id) {
  const { proc, wsUrl, dir } = await launch();
  let ws, pending;
  try {
    const b = await connect(wsUrl);
    ws = b.ws; pending = b.pending;
    const { targetId } = await rpc(b.ws, b.pending, 'Target.createTarget', { url: `http://127.0.0.1:${PORT}/research/bench/index.html?case=${id}${SEAM ? '&seam=1' : ''}` });
    const { sessionId } = await rpc(b.ws, b.pending, 'Target.attachToTarget', { targetId, flatten: true });
    const B = { ws, pending };
    await rpc(ws, pending, 'Runtime.enable', {}, sessionId);
    await rpc(ws, pending, 'Performance.enable', {}, sessionId);
    await evalIn(B, sessionId, "window.__errs=[];addEventListener('error',e=>__errs.push(String(e.message||e.error)));addEventListener('unhandledrejection',e=>__errs.push('rejection:'+String(e.reason&&e.reason.stack||e.reason)))", false).catch(() => {});

    // wait for page module to define __bench
    const t0 = Date.now();
    let has = false;
    while (Date.now() - t0 < 20000) {
      has = await evalIn(B, sessionId, '!!window.__bench', false).catch(() => false);
      if (has) break;
      await sleep(100);
    }
    if (!has) throw new Error('page did not initialise');

    const readyT0 = Date.now();
    try {
      await evalIn(B, sessionId, 'window.__bench.ready().then(()=>1)');
    } catch (e) {
      // surface page error text
      const errTxt = await evalIn(B, sessionId, 'String(window.__st && window.__st.error || "")', false).catch(() => '');
      throw new Error('ready failed: ' + e.message.slice(0, 300) + ' ' + errTxt);
    }
    const readyMs = Date.now() - readyT0;
    const vp = await evalIn(B, sessionId, 'JSON.stringify({w:innerWidth,h:innerHeight,dpr:devicePixelRatio})', false);

    await sleep(SETTLE_S * 1000);
    const cpu0 = await sumCpu(B);
    const m0 = await metrics(B, sessionId);
    const w0 = Date.now();
    await evalIn(B, sessionId, 'window.__bench.begin()', false);
    await sleep(MEASURE_S * 1000);
    const stats = await evalIn(B, sessionId, 'window.__bench.end()');
    const w1 = Date.now();
    const cpu1 = await sumCpu(B);
    const m1 = await metrics(B, sessionId);
    const wall = (w1 - w0) / 1000;
    stats.pageErrors = await evalIn(B, sessionId, 'window.__errs || []', false).catch(() => []);

    const dTask = m1.TaskDuration - m0.TaskDuration;
    const dScript = m1.ScriptDuration - m0.ScriptDuration;
    const dLayout = m1.LayoutDuration - m0.LayoutDuration;
    const res = {
      case: id,
      viewport: JSON.parse(vp),
      readyMs,
      wallS: +wall.toFixed(2),
      cpuCores: cpu0 != null ? +((cpu1 - cpu0) / wall).toFixed(3) : null,   // 1.0 = one full core
      taskPct: +(100 * dTask / wall).toFixed(2),                            // % of one core spent in renderer tasks
      scriptPct: +(100 * dScript / wall).toFixed(2),
      layoutPct: +(100 * dLayout / wall).toFixed(2),
      jsHeapMB: m1.JSHeapUsedSize ? +(m1.JSHeapUsedSize / 1e6).toFixed(1) : null,
      page: stats,
      err: stats.error || null,
    };
    await rpc(ws, pending, 'Browser.close', {}, undefined).catch(() => {});
    return res;
  } finally {
    try { ws && ws.close(); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    await sleep(150);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------- main ----------------
const ALL = ['blank', 'static', 'video_orig', 'video_noaudio', 'video_960_15', 'apng_960_15', 'animwebp_960_15', 'animwebp_640_15',
  'sprite_480_12', 'webcodecs_960_15', 'pack_1280_15', 'pack_960_15', 'pack_960_15_w_src', 'pack_960_15_main_vp', 'pack_960_15_main_src',
  'pack_960_15_ahead10', 'pack_960_12', 'pack_960_10', 'pack_960_30', 'pack_640_15', 'pack_640_10',
  'wcw_960_15', 'wcw_960_10', 'wcai_960_15'];
const REPS = parseInt(opt('rep', '1'));
const list = (filter || ALL).flatMap((c) => Array.from({ length: REPS }, () => c));
const existing = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { meta: {}, results: [] };
existing.meta = { host: os.cpus()[0].model, cores: os.cpus().length, measureS: MEASURE_S, settleS: SETTLE_S, chrome: 'see stderr', date: new Date().toISOString(), note: 'headless=new --disable-gpu (software raster/compositing)' };

for (const id of list) {
  process.stdout.write(`▶ ${id} ... `);
  try {
    const r = await runCase(id);
    existing.results = (REPS > 1 || args.includes('--append') ? existing.results : existing.results.filter((x) => x.case !== id)).concat(r);
    fs.writeFileSync(OUT, JSON.stringify(existing, null, 2));
    console.log(`cpu=${r.cpuCores}c task=${r.taskPct}% script=${r.scriptPct}% raf=${r.page.rafFps}fps p95=${r.page.rafP95}ms long50=${r.page.long50} drawn=${r.page.renderedFrames} missed=${r.page.missed} ${r.err ? 'ERR=' + r.err : ''} ${r.page.decodeMsAvg ? 'decode=' + r.page.decodeMsAvg + 'ms' : ''}`);
  } catch (e) {
    console.log('FAILED: ' + e.message.slice(0, 400));
    existing.results = existing.results.filter((x) => x.case !== id).concat({ case: id, fail: e.message.slice(0, 500) });
    fs.writeFileSync(OUT, JSON.stringify(existing, null, 2));
  }
}
server.close();
process.exit(0);
