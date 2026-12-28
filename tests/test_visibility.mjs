// Regression: a tab sent to the background for a while must not end up janky on return.
// Covers BgVideo (h264) and BgLoop (webp) in worker mode via the unified viewer:
//   A) synthetic visibilitychange (deterministic, no real throttling): clock freezes while hidden,
//      resumes seamlessly with no missed/reset burst.
//   B) real background tab (CDP activates another target -> document.hidden + timer throttling):
//      drawn/missed/resets frozen while hidden; after returning: playing again, 0 new missed/resets,
//      no >120ms rAF gap, playback rate sane.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VIEW = path.join(ROOT, 'tools/bgzpack/view.html');
const ASSETS = [
  ['h264', path.join(ROOT, 'assets/h264/bg.bgz')],
  ['webp', path.join(ROOT, 'assets/webp/bg.bgz')],
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vis-'));
const port = 34000 + Math.floor(Math.random() * 1500);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--window-size=1280,800', '--user-data-dir=' + dir, '--remote-debugging-port=' + port, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let buf = '';
await new Promise((res) => proc.stderr.on('data', (d) => { buf += d; if (buf.includes('DevTools listening')) res(); }));
const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pend = new Map(); const excs = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') excs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); }
};
const rpc = (method, params = {}, sessionId) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, info) => { if (ok) pass++; else fail++; console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`, info === undefined ? '' : JSON.stringify(info)); };

async function openTarget(url) {
  const { targetId } = await rpc('Target.createTarget', { url });
  const { sessionId } = await rpc('Target.attachToTarget', { targetId, flatten: true });
  await rpc('Runtime.enable', {}, sessionId);
  await rpc('DOM.enable', {}, sessionId);
  await rpc('Page.enable', {}, sessionId);
  return { targetId, sessionId };
}
const mkEv = (s) => async (expr) => (await rpc('Runtime.evaluate', { expression: expr, returnByValue: true }, s)).result.value;

for (const [name, asset] of ASSETS) {
  console.log(`[${name}] ${path.relative(ROOT, asset)}`);
  const A = await openTarget('file://' + VIEW);
  const ev = mkEv(A.sessionId);
  const parse = (t) => { const m = /(\d+) 帧 \/ 丢 (\d+) \/ 重置 (\d+)/.exec(t || ''); return m ? { drawn: +m[1], missed: +m[2], resets: +m[3] } : null; };
  const stat = async () => parse(await ev(`(document.getElementById('chip-stat')||{}).textContent || ''`));
  const setFile = async () => {
    const { root } = await rpc('DOM.getDocument', { depth: 2 }, A.sessionId);
    const { nodeId } = await rpc('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }, A.sessionId);
    await rpc('DOM.setFileInputFiles', { files: [asset], nodeId }, A.sessionId);
  };
  await sleep(700);
  await setFile();
  await sleep(2600);
  const s0 = await stat();
  check('loaded & playing (worker)', !!s0 && s0.drawn > 3, { s0, err: await ev(`document.getElementById('err').textContent`), mode: await ev(`(document.getElementById('chip-mode')||{}).textContent`) });

  // ---------- A) synthetic visibilitychange (no throttling) ----------
  await ev(`(() => { window.__vis='hidden'; Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.__vis==='hidden'}); document.dispatchEvent(new Event('visibilitychange')); })()`);
  await sleep(700);
  const sA1 = await stat();
  await sleep(1500);
  const sA2 = await stat();
  check('[A] hidden: timeline frozen (drawn/missed/resets unchanged)', sA2.drawn === sA1.drawn && sA2.missed === sA1.missed && sA2.resets === sA1.resets, { sA1, sA2 });
  await ev(`(() => { window.__vis='visible'; document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; })()`);
  await sleep(2000);
  const sA3 = await stat();
  check('[A] visible again: resumes playing, no missed/reset burst', sA3.drawn > sA2.drawn + 5 && sA3.missed === sA2.missed && sA3.resets === sA2.resets, { sA2, sA3 });

  // ---------- B) real background tab (throttled) ----------
  await ev(`(() => { const a=[]; window.__rafMon=a; let last=performance.now(); const loop=(t)=>{ a.push(t-last); last=t; if(a.length>3000) a.shift(); requestAnimationFrame(loop); }; requestAnimationFrame(loop); document.addEventListener('visibilitychange',()=>{ last=performance.now(); }); })()`);
  const B = await openTarget('about:blank');
  await rpc('Target.activateTarget', { targetId: B.targetId });
  await sleep(800);
  const visH = await ev(`document.visibilityState`);
  const sB1 = await stat();
  await sleep(6000);
  const sB2 = await stat();
  check('[B] hidden 6s: visibility=hidden, engine fully suspended', visH === 'hidden' && sB2.drawn === sB1.drawn && sB2.missed === sB1.missed && sB2.resets === sB1.resets, { visH, sB1, sB2 });

  await ev(`window.__rafMon.length = 0`);
  await rpc('Target.activateTarget', { targetId: A.targetId });
  await sleep(2600);
  const sB3 = await stat();
  const raf = JSON.parse(await ev(`(() => { const a=window.__rafMon||[]; if(!a.length) return '{"n":0}'; const s=[...a].sort((x,y)=>x-y); return JSON.stringify({n:a.length, max:+s[s.length-1].toFixed(1), over100:a.filter(x=>x>100).length}); })()`));
  const rate = (sB3.drawn - sB2.drawn) / 2.6;
  check('[B] returned: playing again, 0 new missed, 0 new resets', sB3.drawn > sB2.drawn + 8 && sB3.missed === sB2.missed && sB3.resets === sB2.resets, { sB2, sB3, rate: +rate.toFixed(1) });
  check('[B] returned: smooth (no >100ms rAF gap in first 2.6s)', raf.n > 100 && raf.over100 === 0, raf);
  await rpc('Target.closeTarget', { targetId: B.targetId }).catch(() => {});
  await rpc('Target.closeTarget', { targetId: A.targetId }).catch(() => {});
  await sleep(300);

  // ---------- C) engine-level gap compensation: worker keeps being throttled with NO visibility event ----------
  // (embedders/hosts that never deliver visibilitychange; OS sleep; long stalls). The engine must absorb the gap
  //  instead of jumping across the loop -> resync storm.
  const C = await openTarget('file://' + VIEW);
  const evC = mkEv(C.sessionId);
  const statC = async () => { const t = await evC(`(document.getElementById('chip-stat')||{}).textContent || ''`); return parse(t); };
  await sleep(600);
  // swallow visibilitychange registration so BgVideo/BgLoop do not auto-pause; only gap compensation protects us
  await evC(`(() => { const orig = document.addEventListener.bind(document); document.addEventListener = function(type, fn, opts){ if (type === 'visibilitychange') return; return orig(type, fn, opts); }; })()`);
  {
    const { root } = await rpc('DOM.getDocument', { depth: 2 }, C.sessionId);
    const { nodeId } = await rpc('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' }, C.sessionId);
    await rpc('DOM.setFileInputFiles', { files: [asset], nodeId }, C.sessionId);
  }
  await sleep(2600);
  const B2 = await openTarget('about:blank');
  await rpc('Target.activateTarget', { targetId: B2.targetId });
  await sleep(800);
  const sC1 = await statC();
  await sleep(6000);
  const sC2 = await statC();
  check('[C] hidden 6s without visibility event: throttled ticks absorbed (no resync storm)', !!sC1 && sC2.missed - sC1.missed <= 30 && sC2.resets - sC1.resets <= 2, { sC1, sC2 });
  await rpc('Target.activateTarget', { targetId: C.targetId });
  await sleep(2600);
  const sC3 = await statC();
  check('[C] returned: still playing, no resync storm on return', sC3.drawn > sC2.drawn + 8 && sC3.resets - sC2.resets <= 1, { sC2, sC3 });
  await rpc('Target.closeTarget', { targetId: B2.targetId }).catch(() => {});
  await rpc('Target.closeTarget', { targetId: C.targetId }).catch(() => {});
  await sleep(300);
}
console.log('exceptions', excs.length ? excs : 'none');
console.log(fail === 0 && excs.length === 0 ? 'VISIBILITY E2E ALL PASS' : 'VISIBILITY E2E FAILED');
await rpc('Browser.close').catch(() => {}); proc.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); process.exit(fail === 0 && excs.length === 0 ? 0 : 1);
