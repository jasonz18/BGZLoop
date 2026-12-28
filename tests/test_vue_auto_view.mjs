// E2E for unified Vue wrapper BgzView (auto codec sniff: webp -> BgLoopView, h264 -> BgVideoView):
// ready manifests, DOM/codec/player exposure, poster during sniff/error, playing, ref control API, invalid-pack error code.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.mjs')], { cwd: ROOT, stdio: 'ignore' });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.webp': 'image/webp', '.bgz': 'application/octet-stream',
};
const HARNESS = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>bgzloop BgzView test</title>
<script type="importmap">{ "imports": { "vue": "/node_modules/vue/dist/vue.esm-browser.prod.js" } }</script>
<style>html,body{margin:0}#app{display:flex;width:1280px;height:300px}</style>
</head>
<body><div id="app"></div>
<script type="module">
import { createApp, h, ref } from 'vue';
import { BgzView } from '/dist/vue.mjs';
window.__events = [];
const refs = { h264: ref(null), webp: ref(null), bad: ref(null) };
window.__refs = refs;
const record = (e) => window.__events.push(e);
const onReady = (kind) => (m) => record({ kind: kind + '-ready', w: m.w, h: m.h, fps: m.fps, n: m.n });
const onError = (kind) => (e) => record({ kind: kind + '-error', msg: String(e && e.message || e), code: e && e.code || '' });
createApp({
  setup() {
    return () => h('div', { style: 'display:flex;width:1280px;height:300px' }, [
      h('div', { id: 'host-h264', style: 'position:relative;width:420px;height:240px' }, [
        h(BgzView, {
          ref: refs.h264, src: '/assets/h264/bg.bgz', poster: '/assets/h264/bg.poster.webp',
          onReady: onReady('h264'), onError: onError('h264'),
        }),
      ]),
      h('div', { id: 'host-webp', style: 'position:relative;width:420px;height:240px' }, [
        h(BgzView, {
          ref: refs.webp, src: '/assets/webp/demo2.bgz', poster: '/assets/webp/demo2.poster.webp',
          onReady: onReady('webp'), onError: onError('webp'),
        }),
      ]),
      h('div', { id: 'host-bad', style: 'position:relative;width:320px;height:180px' }, [
        h(BgzView, {
          ref: refs.bad, src: '/assets/h264/bg.poster.webp', poster: '/assets/webp/demo2.poster.webp',
          onReady: onReady('bad'), onError: onError('bad'),
        }),
      ]),
    ]);
  },
}).mount('#app');
</script>
</body></html>`;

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgzauto-'));
const port = 35500 + Math.floor(Math.random() * 2000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,340', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let boot = '';
await new Promise((res) => proc.stderr.on('data', (d) => { boot += d; if (boot.includes('DevTools listening')) res(); }));
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(); const excs = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); return; }
  if (m.method === 'Runtime.exceptionThrown' && m.params?.exceptionDetails) {
    excs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
};
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
let fails = 0;
const check = (name, ok, info) => {
  if (!ok) fails++;
  console.log((ok ? '  PASS ' : '  FAIL ') + name + (info !== undefined ? '  ' + (typeof info === 'string' ? info : JSON.stringify(info)) : ''));
};

const { targetId } = await rpc('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
await rpc('Runtime.enable', {}, sessionId);
await rpc('Page.enable', {}, sessionId);
await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 340, deviceScaleFactor: 1, mobile: false }, sessionId);
await rpc('Page.navigate', { url: `http://127.0.0.1:${PORT}/__harness__.html` }, sessionId);
const ev = async (expression) => {
  const r = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

let events = [];
for (let i = 0; i < 60; i++) {
  events = await ev('window.__events || []');
  const kinds = new Set(events.map((e) => e.kind));
  if (kinds.has('h264-ready') && kinds.has('webp-ready') && kinds.has('bad-error')) break;
  await sleep(300);
}
const h264Ready = events.find((e) => e.kind === 'h264-ready');
const webpReady = events.find((e) => e.kind === 'webp-ready');
const badError = events.find((e) => e.kind === 'bad-error');
check('auto h264: ready manifest', !!h264Ready && h264Ready.w === 960 && h264Ready.h === 540 && h264Ready.fps === 15 && h264Ready.n === 194, h264Ready);
check('auto webp: ready manifest', !!webpReady && webpReady.w === 960 && webpReady.h === 540 && webpReady.fps === 10 && webpReady.n === 200, webpReady);
check('invalid pack: error with code invalid-pack', !!badError && badError.code === 'invalid-pack', badError || 'no bad-error');
await sleep(500);

const dom = await ev(`(() => {
  const info = (id) => {
    const host = document.querySelector('#' + id);
    const root = host && host.querySelector('.bgzview-root');
    const canvas = root && root.querySelector('canvas.bgzloop-canvas');
    const imgs = root ? Array.from(root.querySelectorAll('img')) : [];
    return {
      hasRoot: !!root,
      hasCanvas: !!canvas,
      canvasOpacity: canvas ? canvas.style.opacity : null,
      imgCount: imgs.length,
      posterSrc: imgs[0] ? imgs[0].getAttribute('src') : null,
    };
  };
  const r = window.__refs;
  return {
    h264: info('host-h264'),
    webp: info('host-webp'),
    bad: info('host-bad'),
    codecH264: r.h264.value.codec,
    codecWebp: r.webp.value.codec,
    codecBad: r.bad.value.codec,
    readyH264: r.h264.value.isReady,
    readyWebp: r.webp.value.isReady,
    readyBad: r.bad.value.isReady,
    playerH264: !!r.h264.value.player,
    playerWebp: !!r.webp.value.player,
    playerBad: !!r.bad.value.player,
  };
})()`);
check('auto h264: codec/player/canvas visible (poster removed)', dom.codecH264 === 'h264' && dom.readyH264 && dom.playerH264 && dom.h264.hasCanvas && dom.h264.canvasOpacity === '1' && dom.h264.imgCount === 0, dom);
check('auto webp: codec/player/canvas visible (poster removed)', dom.codecWebp === 'webp' && dom.readyWebp && dom.playerWebp && dom.webp.hasCanvas && dom.webp.canvasOpacity === '1' && dom.webp.imgCount === 0, dom);
check('auto invalid: codec null, no canvas, poster kept', dom.codecBad === null && !dom.readyBad && !dom.playerBad && !dom.bad.hasCanvas && dom.bad.imgCount === 1 && /demo2\.poster\.webp/.test(dom.bad.posterSrc || ''), dom);

const statsA = await ev(`(async () => {
  const r = window.__refs;
  const h1 = await r.h264.value.getStats(); const w1 = await r.webp.value.getStats();
  await new Promise((res) => setTimeout(res, 600));
  const h2 = await r.h264.value.getStats(); const w2 = await r.webp.value.getStats();
  return { h1, h2, w1, w2 };
})()`);
check('auto h264 playing (drawn advances)', statsA.h2.drawn > statsA.h1.drawn, { d1: statsA.h1?.drawn, d2: statsA.h2?.drawn });
check('auto webp playing (drawn advances)', statsA.w2.drawn > statsA.w1.drawn, { d1: statsA.w1?.drawn, d2: statsA.w2?.drawn });

const ctrl = await ev(`(async () => {
  const v = window.__refs.h264.value;
  v.pause(); await new Promise((res) => setTimeout(res, 300));
  const p1 = await v.getStats(); await new Promise((res) => setTimeout(res, 500)); const p2 = await v.getStats();
  v.resume(); v.setSpeed(2); v.resize(); await new Promise((res) => setTimeout(res, 500));
  const r2 = await v.getStats();
  v.resetStats(); await new Promise((res) => setTimeout(res, 60));
  const reset = await v.getStats();
  return { pausedEq: p1.drawn === p2.drawn, resumedAdvanced: r2.drawn > p2.drawn, resetDrawn: reset.drawn, p2: p2.drawn };
})()`);
check('auto view ref API: pause/resume/setSpeed/resize/resetStats', ctrl.pausedEq && ctrl.resumedAdvanced && ctrl.resetDrawn < ctrl.p2, ctrl);
check('no page exceptions', excs.length === 0, excs.length ? excs : 'none');

proc.kill('SIGKILL');
server.close();
console.log(fails === 0 ? '\nALL PASS (BgzView)' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
