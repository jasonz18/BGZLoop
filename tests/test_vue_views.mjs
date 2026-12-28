// E2E for Vue 3 wrappers (`bgzloop/vue`: BgLoopView webp + BgVideoView h264) via dist/vue.mjs + browser Vue ESM build:
// ready manifests, canvas opacity / poster removal, playing, prop-driven pause/resume, ref API, error branch.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
// 确保 dist/vue.mjs 为最新构建（dist 不入库）
execFileSync(process.execPath, [path.join(ROOT, 'scripts/build.mjs')], { cwd: ROOT, stdio: 'ignore' });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.webp': 'image/webp', '.bgz': 'application/octet-stream',
};
const HARNESS = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>bgzloop vue views test</title>
<script type="importmap">{ "imports": { "vue": "/node_modules/vue/dist/vue.esm-browser.prod.js" } }</script>
<style>html,body{margin:0}#app{display:flex;width:1280px;height:360px}</style>
</head>
<body><div id="app"></div>
<script type="module">
import { createApp, h, ref } from 'vue';
import { BgLoopView, BgVideoView } from '/dist/vue.mjs';
window.__events = [];
const videoRef = ref(null);
const loopRef = ref(null);
const badRef = ref(null);
window.__videoPaused = ref(false);
window.__videoSpeed = ref(1);
const record = (e) => window.__events.push(e);
createApp({
  setup() {
    return () => h('div', { style: 'display:flex;width:1280px;height:360px' }, [
      h('div', { id: 'host-video', style: 'position:relative;width:480px;height:270px' }, [
        h(BgVideoView, {
          ref: videoRef,
          src: '/assets/h264/bg.bgz',
          poster: '/assets/h264/bg.poster.webp',
          paused: window.__videoPaused.value,
          speed: window.__videoSpeed.value,
          onReady: (m) => record({ kind: 'video-ready', w: m.w, h: m.h, fps: m.fps, n: m.n }),
          onError: (e) => record({ kind: 'video-error', msg: String(e && e.message || e) }),
          onDecodeError: (e) => record({ kind: 'video-decode-error', idx: e && e.idx }),
        }),
      ]),
      h('div', { id: 'host-loop', style: 'position:relative;width:480px;height:270px' }, [
        h(BgLoopView, {
          ref: loopRef,
          src: '/assets/webp/demo2.bgz',
          poster: '/assets/webp/demo2.poster.webp',
          onReady: (m) => record({ kind: 'loop-ready', w: m.w, h: m.h, fps: m.fps, n: m.n }),
          onError: (e) => record({ kind: 'loop-error', msg: String(e && e.message || e) }),
        }),
      ]),
      h('div', { id: 'host-bad', style: 'position:relative;width:320px;height:180px' }, [
        h(BgVideoView, {
          ref: badRef,
          src: '/assets/webp/demo2.bgz',
          onReady: () => record({ kind: 'bad-ready' }),
          onError: (e) => record({ kind: 'bad-error', msg: String(e && e.message || e) }),
        }),
      ]),
    ]);
  },
}).mount('#app');
window.__videoRef = videoRef;
window.__loopRef = loopRef;
window.__badRef = badRef;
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgzvue-'));
const port = 35000 + Math.floor(Math.random() * 2000);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,400', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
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
await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 400, deviceScaleFactor: 1, mobile: false }, sessionId);
await rpc('Page.navigate', { url: `http://127.0.0.1:${PORT}/__harness__.html` }, sessionId);
const ev = async (expression) => {
  const r = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

// 等待两个视图 ready + 错误分支事件
let events = [];
for (let i = 0; i < 60; i++) {
  events = await ev('window.__events || []');
  const kinds = new Set(events.map((e) => e.kind));
  if (kinds.has('video-ready') && kinds.has('loop-ready') && (kinds.has('bad-error') || kinds.has('bad-ready'))) break;
  await sleep(300);
}
const videoReady = events.find((e) => e.kind === 'video-ready');
const loopReady = events.find((e) => e.kind === 'loop-ready');
check('BgVideoView ready (h264 manifest)', !!videoReady && videoReady.w === 960 && videoReady.h === 540 && videoReady.fps === 15 && videoReady.n === 194, videoReady);
check('BgLoopView ready (webp manifest)', !!loopReady && loopReady.w === 960 && loopReady.h === 540 && loopReady.fps === 10 && loopReady.n === 200, loopReady);
await sleep(700);

const dom = await ev(`(() => {
  const info = (id) => {
    const host = document.querySelector('#' + id);
    const canvas = host && host.querySelector('canvas');
    return {
      hasRoot: !!(host && host.querySelector('.bgzloop-root')),
      hasCanvas: !!canvas,
      canvasOpacity: canvas ? canvas.style.opacity : null,
      canvasCssOpacity: canvas ? getComputedStyle(canvas).opacity : null,
      hasPoster: !!(host && host.querySelector('img')),
      canvasSize: canvas ? [canvas.clientWidth, canvas.clientHeight] : null,
    };
  };
  return {
    video: info('host-video'),
    loop: info('host-loop'),
    bad: info('host-bad'),
    videoReady: window.__videoRef.value.isReady,
    loopReady: window.__loopRef.value.isReady,
    badReady: window.__badRef.value.isReady,
    videoPlayer: !!window.__videoRef.value.player,
    loopPlayer: !!window.__loopRef.value.player,
    badPlayer: !!window.__badRef.value.player,
  };
})()`);
check('BgVideoView mounts canvas and becomes visible', dom.video.hasRoot && dom.video.hasCanvas && dom.video.canvasOpacity === '1' && !dom.video.hasPoster && dom.videoReady && dom.videoPlayer, dom.video);
check('BgLoopView mounts canvas and becomes visible', dom.loop.hasRoot && dom.loop.hasCanvas && dom.loop.canvasOpacity === '1' && !dom.loop.hasPoster && dom.loopReady && dom.loopPlayer, dom.loop);

// 播放推进（getStats.drawn 递增）
const statsA = await ev(`(async () => {
  const raf = () => new Promise((r) => setTimeout(r, 600));
  const v1 = await window.__videoRef.value.getStats(); const l1 = await window.__loopRef.value.getStats();
  await raf();
  const v2 = await window.__videoRef.value.getStats(); const l2 = await window.__loopRef.value.getStats();
  return { v1, v2, l1, l2 };
})()`);
check('BgVideoView playing (drawn advances)', !!statsA.v1 && !!statsA.v2 && statsA.v2.drawn > statsA.v1.drawn, { d1: statsA.v1?.drawn, d2: statsA.v2?.drawn });
check('BgLoopView playing (drawn advances)', !!statsA.l1 && !!statsA.l2 && statsA.l2.drawn > statsA.l1.drawn, { d1: statsA.l1?.drawn, d2: statsA.l2?.drawn });

// prop 驱动暂停 / 恢复
await ev('window.__videoPaused.value = true');
await sleep(350);
const pausedStats = await ev(`(async () => {
  const a = await window.__videoRef.value.getStats();
  await new Promise((r) => setTimeout(r, 600));
  const b = await window.__videoRef.value.getStats();
  return { a, b };
})()`);
check('BgVideoView prop paused freezes', pausedStats.a.drawn === pausedStats.b.drawn && pausedStats.a.drawn > 0, { a: pausedStats.a.drawn, b: pausedStats.b.drawn });
await ev('window.__videoPaused.value = false');
await sleep(350);
const resumedStats = await ev(`(async () => {
  const a = await window.__videoRef.value.getStats();
  await new Promise((r) => setTimeout(r, 600));
  const b = await window.__videoRef.value.getStats();
  return { a, b };
})()`);
check('BgVideoView prop resume advances', resumedStats.b.drawn > resumedStats.a.drawn, { a: resumedStats.a.drawn, b: resumedStats.b.drawn });

// ref API：pause / resume / setSpeed / resize / resetStats
const refApi = await ev(`(async () => {
  const v = window.__videoRef.value;
  v.pause(); await new Promise((r) => setTimeout(r, 300));
  const p1 = await v.getStats(); await new Promise((r) => setTimeout(r, 500)); const p2 = await v.getStats();
  v.resume(); v.setSpeed(2); v.resize(); await new Promise((r) => setTimeout(r, 500));
  const r2 = await v.getStats();
  v.resetStats(); await new Promise((r) => setTimeout(r, 60));
  const afterReset = await v.getStats();
  return { pausedEq: p1.drawn === p2.drawn, resumedAdvanced: r2.drawn > p2.drawn, afterReset: afterReset.drawn, p2: p2.drawn };
})()`);
check('BgVideoView ref pause/resume/setSpeed/resize/resetStats', refApi.pausedEq && refApi.resumedAdvanced && refApi.afterReset < refApi.p2, refApi);

// 错误分支：webp 帧包传给 BgVideoView 应报错且保持不可见
const badError = events.find((e) => e.kind === 'bad-error');
check('BgVideoView error event on non-h264 pack (no ready)', !!badError && !events.some((e) => e.kind === 'bad-ready') && dom.bad.canvasOpacity === '0' && !dom.badReady, badError || 'no bad-error event');
check('no page exceptions', excs.length === 0, excs.length ? excs : 'none');

proc.kill('SIGKILL');
server.close();
console.log(fails === 0 ? '\nALL PASS (vue views)' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
