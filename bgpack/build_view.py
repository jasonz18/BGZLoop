#!/usr/bin/env python3
"""Build standalone bgpack pages:

  view.html                    唯一的统一 `.bgz` 帧包查看器：拖入任意 `.bgz`，按前 4 字节 magic 分流到
                               webp 帧包（<bg-loop>）或 h264 帧包（<bg-video> / WebCodecs）；
                               `.mp4/.webm` 原片走原生 <video> 仅作对照。
  view-video.html              旧链接兼容壳（约 0.7KB）：自动跳转到 view.html，不再重复打包查看器。
  probe.html                   终端能力自检（P0）：WebCodecs / H.264 / Worker，可拖入 `.bgz`（h264 帧包）实测解码。

All pages are single-file and can be double-clicked (file://).
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "view.html")
OUT_VIDEO = os.path.join(HERE, "view-video.html")  # 旧链接兼容：只写跳转壳
OUT_PROBE = os.path.join(HERE, "probe.html")

REDIRECT_HTML = '''<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>已合并到 view.html · BGZ 帧包查看器</title>
<meta http-equiv="refresh" content="0; url=view.html">
<script>location.replace("view.html" + location.search + location.hash);</script>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#04101f;color:#dfe9f5;font:15px/1.7 system-ui,sans-serif;text-align:center">
<div><p>查看器已合并为单页 <a href="view.html" style="color:#7cc4ff">view.html</a>（同一页面按文件头 magic 自动识别 webp / h264 帧包）。</p><p>正在跳转…</p></div>
</body>
</html>
'''


def inline_runtime(src_name, expose_as, names):
    """把 ESM bundle 内联进页面：去掉 `export ` 关键字并用 IIFE 包起来，让两套运行时同页共存不冲突。"""
    js = open(os.path.join(HERE, src_name), encoding="utf-8").read().replace("</script>", "<\\/script>")
    assert "import " not in js.split("\n", 1)[0], src_name + " must be self-contained"
    js = js.replace("export ", "")
    assert "export " not in js, src_name + " still has exports"
    return "(function(){\n" + js + "\nwindow." + expose_as + "={" + ",".join(names) + "};\n})();"


runtime_loop = inline_runtime("bg-loop.js", "__bgzLoop", ["BgLoop", "parseBgz", "sniffBgz"])
runtime_video = inline_runtime("bg-video.js", "__bgzVideo", ["BgVideo", "parseBgzH264", "sniffBgz"])

VIEWER_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BGZ 帧包查看器 · webp / h264</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#04101f;color:#eaf6ff;font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
  #stage{position:relative;width:100vw;height:100vh;overflow:hidden;background:#04101f}
  #cv,#vid{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .25s;pointer-events:none}
  #cv.on,#vid.on{opacity:1}
  #vid{background:#000}
  .veil{position:absolute;inset:0;background:radial-gradient(120% 90% at 50% 40%,rgba(2,10,24,.15),rgba(2,10,24,.72));pointer-events:none}
  .center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:2}
  .drop{max-width:560px;width:calc(100% - 40px);padding:34px 30px;border-radius:18px;border:1.5px dashed rgba(120,205,255,.45);
    background:rgba(4,20,40,.72);text-align:center;backdrop-filter:blur(8px);transition:.2s}
  .drop.hot{border-color:#5ee1ff;background:rgba(10,42,72,.85);transform:scale(1.01)}
  h1{margin:0 0 6px;font-size:22px;font-weight:600}
  p{margin:0 0 16px;color:rgba(214,236,255,.7)}
  p code{background:rgba(79,216,255,.14);border-radius:5px;padding:1px 5px}
  button,.filebtn{appearance:none;cursor:pointer;padding:9px 18px;border-radius:999px;border:1px solid rgba(120,205,255,.45);
    background:rgba(79,216,255,.14);color:#dff6ff;font:inherit;font-size:13.5px;display:inline-block}
  button:hover,.filebtn:hover{background:rgba(79,216,255,.26)}
  input[type=file]{display:none}
  .meta{position:absolute;top:16px;left:16px;z-index:3;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .chip{background:rgba(4,20,40,.72);border:1px solid rgba(120,205,255,.25);padding:5px 11px;border-radius:999px;
    font-size:12.5px;color:#cfeaff;backdrop-filter:blur(6px)}
  .tools{position:absolute;bottom:16px;left:16px;z-index:3;display:flex;flex-wrap:wrap;gap:8px}
  .tools button{background:rgba(4,20,40,.72);padding:6px 13px;font-size:12.5px}
  .tools button[aria-pressed="true"]{background:rgba(79,216,255,.22);border-color:rgba(79,216,255,.7)}
  .err{position:absolute;top:62px;left:16px;z-index:4;max-width:600px;display:none;padding:10px 14px;border-radius:10px;
    background:rgba(120,40,10,.65);border:1px solid rgba(255,150,90,.5);color:#ffdcc4;font-size:13px;white-space:pre-wrap}
</style>
</head>
<body>
<div id="stage">
  <canvas id="cv"></canvas>
  <video id="vid" muted loop playsinline preload="auto"></video>
  <div class="veil" id="veil"></div>
  <div class="center" id="center">
    <div class="drop" id="drop">
      <h1>BGZ 帧包查看器</h1>
      <p>把 <code>.bgz</code> 拖到这里即可循环播放：按文件头 magic 自动分流 —— <code>webp</code>（WebP 帧包，&lt;bg-loop&gt;）或 <code>h264</code>（H.264 帧包，WebCodecs &lt;bg-video&gt;）。<br>也接受 <code>.mp4</code> / <code>.webm</code> 等原片：改走浏览器原生 <code>&lt;video&gt;</code>，仅作画质对照。<br>纯本地打开，不需要起服务器、不需要联网。</p>
      <label class="filebtn">选择 .bgz / .mp4 文件<input id="file" type="file" accept=".bgz,.mp4,.m4v,.mov,.webm,.mkv,application/octet-stream,video/*"></label>
    </div>
  </div>
  <div class="meta" id="meta"></div>
  <div class="err" id="err"></div>
  <div class="tools" id="tools" style="display:none">
    <button id="b-pause" aria-pressed="false">暂停</button>
    <button id="b-back" aria-pressed="true">后备：视口像素</button>
    <button id="b-reopen" aria-pressed="false">换一个文件</button>
  </div>
</div>
<script>
/* === bg-loop.js (inlined, IIFE) — webp 帧包运行时 === */
__RUNTIME_LOOP__
/* === bg-video.js (inlined, IIFE) — h264 帧包运行时 === */
__RUNTIME_VIDEO__
/* === viewer（统一嗅探 magic → 选引擎） === */
(function(){
  const { BgLoop, sniffBgz } = window.__bgzLoop;
  const { BgVideo } = window.__bgzVideo;
  const $=id=>document.getElementById(id), stage=$('stage'), file=$('file'), vid=$('vid');
  let cv=$('cv');
  let player=null, lastBuf=null, statTimer=null, videoMode=false, vidUrl=null, pixelKind=null;
  function showErr(msg){ $('err').textContent=msg; $('err').style.display='block'; }
  function errMsg(d){ return (d && (d.message || d.code)) ? (d.code ? d.code+': ' : '')+(d.message || d) : String(d); }
  function freshCanvas(){
    const f=cv.cloneNode(false); f.className=''; cv.replaceWith(f); cv=f; return f;
  }
  function resetPauseBtn(){ $('b-pause').setAttribute('aria-pressed','false'); $('b-pause').textContent='暂停'; }
  function watch(p){
    if(statTimer){ clearInterval(statTimer); statTimer=null; }
    statTimer=setInterval(()=>{ const s=$('chip-stat'); if(s && !s.textContent.startsWith('解码错误')) s.textContent=`${p.stats.drawn} 帧 / 丢 ${p.stats.missed} / 重置 ${p.stats.resets}`; },400);
  }
  function onEvent(e, p){
    if(e.type==='error') showErr('播放错误: '+errMsg(e.detail || e));
    if(e.type==='decode-error') $('chip-stat') && ($('chip-stat').textContent='解码错误: '+errMsg(e.detail));
    if(e.type==='worker-fallback') showErr('Worker 不可用，已回退主线程: '+String(e.detail));
  }
  function stopVideo(){
    if(videoMode || vid.getAttribute('src') || vidUrl){
      vid.onloadeddata=null; vid.onerror=null;
      try{ vid.pause(); }catch(e){}
      vid.classList.remove('on');
      vid.removeAttribute('src'); try{ vid.load(); }catch(e){}
    }
    if(vidUrl){ try{ URL.revokeObjectURL(vidUrl); }catch(e){} vidUrl=null; }
    videoMode=false;
  }
  function magicOf(buf){
    const b=new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    let s=''; for(let i=0;i<b.length;i++) s+=String.fromCharCode(b[i]);
    return s;
  }
  function load(buf, label){
    const info=sniffBgz(buf);
    if(!info){
      showErr('无法识别：文件头 magic "'+magicOf(buf)+'" 不是已知的 .bgz 帧包（支持 webp / h264，也兼容旧版 BGZ1 / BGZ2）');
      return;
    }
    const kind=info.codec, legacy=info.legacy?'（旧版 magic）':'';
    try{
      if(player){ player.destroy(); player=null; }
      if(statTimer){ clearInterval(statTimer); statTimer=null; }
      stopVideo();
      $('err').style.display='none';
      $('b-back').style.display='';
      resetPauseBtn();
      lastBuf=buf; pixelKind=kind;
      freshCanvas();   // 每次加载都用全新的 canvas：已 transferControlToOffscreen 的 canvas 不能复用
      const opts={src:buf, canvas:cv, onEvent:e=>onEvent(e,p)};
      const p = kind==='webp' ? new BgLoop(opts) : new BgVideo(opts);
      player=p;
      p.ready.then(m=>{
        $('center').style.display='none';
        $('tools').style.display='flex';
        const codecChips = kind==='webp'
          ? `<span class="chip">webp · WebP 帧包${legacy}</span>`
          : `<span class="chip">${m.codec}</span><span class="chip">${m.allIntra?'All-Intra':'GOP '+m.gop}</span><span class="chip">h264 · H.264 帧包${legacy}</span>`;
        $('meta').innerHTML=`<span class="chip">${label||'bg.bgz'}</span>`+
          `<span class="chip">${(buf.byteLength/1e6).toFixed(2)} MB</span>`+
          `<span class="chip">${m.w}×${m.h}</span>`+
          `<span class="chip">${m.fps} fps</span>`+
          `<span class="chip">${m.n} 帧 · ${m.dur||(m.n/m.fps).toFixed(2)} s</span>`+
          codecChips+
          `<span class="chip" id="chip-mode">${p._mode}</span>`+
          `<span class="chip" id="chip-stat">0 帧</span>`;
        cv.classList.add('on');
        $('veil').style.display='none';
        p.start();
        watch(p);
      }).catch(e=>showErr('无法播放：'+errMsg(e)));
    }catch(e){ showErr('无法解析：'+errMsg(e)); }
  }
  // 非帧包的原片（.mp4/.webm/...）：用原生 <video> 循环播放，仅作画质对照
  function loadVideo(f, label){
    try{
      if(player){ player.destroy(); player=null; }
      if(statTimer){ clearInterval(statTimer); statTimer=null; }
      stopVideo();
      $('err').style.display='none';
      $('center').style.display='none';
      $('tools').style.display='flex';
      $('b-back').style.display='none';
      resetPauseBtn();
      cv.classList.remove('on');
      $('veil').style.display='none';
      videoMode=true; pixelKind=null;
      vidUrl=URL.createObjectURL(f);
      vid.onloadeddata=()=>{
        const d=vid.duration;
        $('meta').innerHTML=`<span class="chip">${label}</span>`+
          `<span class="chip">${(f.size/1e6).toFixed(2)} MB</span>`+
          `<span class="chip">${vid.videoWidth}×${vid.videoHeight}</span>`+
          `<span class="chip">${isFinite(d)?d.toFixed(2)+' s':'—'}</span>`+
          `<span class="chip" id="chip-mode">原生 &lt;video&gt; 对照（不走 WebCodecs）</span>`+
          `<span class="chip" id="chip-stat">原生播放</span>`;
        vid.classList.add('on');
        const pr=vid.play(); if(pr&&pr.catch) pr.catch(e=>showErr('自动播放被拦截：'+errMsg(e)+'（点「暂停/继续」重试）'));
      };
      vid.onerror=()=>showErr('原生 <video> 无法解码此文件'+(vid.error?('（MediaError code '+vid.error.code+'）'):''));
      vid.src=vidUrl;
    }catch(e){ showErr('无法打开：'+errMsg(e)); }
  }
  function loadFile(f){
    const name=(f.name||'').toLowerCase();
    if(/\.(mp4|m4v|mov|webm|mkv)$/.test(name) || /^video\//.test(f.type||'')) return loadVideo(f, f.name||'video');
    f.arrayBuffer().then(b=>{
      // 不看扩展名也嗅探一下：MP4/MOV 第 4~8 字节为 'ftyp'
      const h=b.byteLength>=8?String.fromCharCode.apply(null, new Uint8Array(b,4,4)):'';
      if(h==='ftyp') return loadVideo(f, f.name||'video.mp4');
      load(b, f.name);
    }).catch(e=>showErr('读取文件失败：'+errMsg(e)));
  }
  file.addEventListener('change',()=>{ const f=file.files[0]; file.value=''; if(f) loadFile(f); });
  const drop=$('drop');
  for(const ev of ['dragenter','dragover']){ stage.addEventListener(ev,e=>{e.preventDefault();drop.classList.add('hot');}); }
  for(const ev of ['dragleave','drop']){ stage.addEventListener(ev,e=>{e.preventDefault();drop.classList.remove('hot');}); }
  stage.addEventListener('drop',e=>{ const f=e.dataTransfer.files[0]; if(f) loadFile(f); });
  $('b-pause').addEventListener('click',e=>{
    const on=e.currentTarget.getAttribute('aria-pressed')!=='true';
    e.currentTarget.setAttribute('aria-pressed',String(on));
    e.currentTarget.textContent=on?'继续':'暂停';
    if(videoMode){ if(on) vid.pause(); else { const pr=vid.play(); if(pr&&pr.catch) pr.catch(x=>showErr('播放失败：'+errMsg(x))); } return; }
    if(player) on?player.pause():player.resume();
  });
  $('b-back').addEventListener('click',e=>{
    const on=e.currentTarget.getAttribute('aria-pressed')!=='true';
    e.currentTarget.setAttribute('aria-pressed',String(on));
    e.currentTarget.textContent=on?'后备：视口像素':'后备：素材分辨率';
    const backing=on?'viewport':'source';
    const p=player; if(!p) return;
    p.pause(); p.destroy();
    player=null;
    if(statTimer){ clearInterval(statTimer); statTimer=null; }
    $('err').style.display='none';
    const fresh=freshCanvas();
    const Ctor = pixelKind==='webp' ? BgLoop : BgVideo;
    const np=new Ctor({src:lastBuf,canvas:fresh,backing,onEvent:x=>onEvent(x,np)});
    player=np;
    np.ready.then(()=>{ cv.classList.add('on'); np.start(); watch(np); }).catch(e=>showErr('无法播放：'+errMsg(e)));
  });
  $('b-reopen').addEventListener('click',()=>{ if(player){player.destroy();player=null;} if(statTimer){clearInterval(statTimer);statTimer=null;} stopVideo(); resetPauseBtn(); $('b-back').style.display=''; $('center').style.display='flex';$('tools').style.display='none';$('meta').innerHTML='';$('err').style.display='none';cv.classList.remove('on');$('veil').style.display='';file.value=''; });
})();
</script>
</body>
</html>
"""

viewer = VIEWER_HTML.replace("__RUNTIME_LOOP__", runtime_loop).replace("__RUNTIME_VIDEO__", runtime_video)
open(OUT, "w", encoding="utf-8").write(viewer)
print("wrote", OUT, os.path.getsize(OUT), "bytes")
# 旧链接兼容：view-video.html 不再重复打包整份查看器，只留跳转壳
open(OUT_VIDEO, "w", encoding="utf-8").write(REDIRECT_HTML)
print("wrote", OUT_VIDEO, os.path.getsize(OUT_VIDEO), "bytes (redirect -> view.html)")

# ---------------------------------------------------------------------------
# probe.html：目标终端（Robot 等）能力自检页（P0 探测）：
#   1) API 存在性与 isConfigSupported（540p/1080p 两档）
#   2) 媒体栈 canPlayType（仅参考）
#   3) Worker / OffscreenCanvas / createImageBitmap（webp 帧包与 h264 帧包的公共前提）
#   4) 拖入 .bgz 实测解码：先识别 magic（webp 帧包无需 WebCodecs；h264 帧包走 Worker → 主线程），
#      给出最终结论（可用 h264 帧包 / 仅主线程 / 请用 webp 帧包）
# ---------------------------------------------------------------------------
PROBE_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BGZ 能力自检（WebCodecs / H.264 / Worker）</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;background:#071426;color:#eaf6ff;font:14px/1.65 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
  .wrap{max-width:880px;margin:0 auto;padding:28px 20px 60px}
  h1{font-size:22px;margin:0 0 4px}
  .sub{color:#9fc3e0;margin:0 0 18px;font-size:13px}
  .verdict{border-radius:14px;padding:16px 18px;margin:14px 0 18px;border:1px solid rgba(120,205,255,.35);background:rgba(79,216,255,.10)}
  .verdict.ok{border-color:#2fbf8f;background:rgba(20,160,110,.16)}
  .verdict.warn{border-color:#e8b23a;background:rgba(232,178,58,.14)}
  .verdict.bad{border-color:#e8593a;background:rgba(232,89,58,.14)}
  .verdict b{font-size:18px;display:block;margin-bottom:2px}
  table{border-collapse:collapse;width:100%;font-size:13px;margin:8px 0 16px}
  th,td{text-align:left;padding:7px 9px;border-bottom:1px solid rgba(120,205,255,.16);vertical-align:top}
  th{color:#8fb6d6;font-weight:600;font-size:12px;letter-spacing:.04em}
  td.k{width:36%;color:#cfe6fa}
  .pill{display:inline-block;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:600}
  .pill.ok{background:rgba(20,160,110,.28);color:#7ef0c4}
  .pill.bad{background:rgba(232,89,58,.26);color:#ffb8a3}
  .pill.mid{background:rgba(120,180,255,.22);color:#cfe2ff}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;background:#0c2238;padding:1px 5px;border-radius:5px}
  .drop{border:1.5px dashed rgba(120,205,255,.45);border-radius:14px;padding:18px;text-align:center;margin:10px 0 8px;background:rgba(4,20,40,.55)}
  .drop.hot{border-color:#5ee1ff;background:rgba(10,42,72,.8)}
  button,.filebtn{appearance:none;cursor:pointer;padding:8px 16px;border-radius:999px;border:1px solid rgba(120,205,255,.45);background:rgba(79,216,255,.14);color:#dff6ff;font:inherit;font-size:13px;display:inline-block}
  button:hover,.filebtn:hover{background:rgba(79,216,255,.26)}
  input[type=file]{display:none}
  pre{background:#04121f;border:1px solid rgba(120,205,255,.2);border-radius:10px;padding:12px 14px;overflow:auto;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#cfe6fa;max-height:260px}
  .muted{color:#8fb6d6;font-size:12.5px}
</style>
</head>
<body>
<div class="wrap">
  <h1>BGZ 能力自检（P0 探测）</h1>
  <p class="sub">在目标终端浏览器里打开本页（可离线双击），它会检查 WebCodecs / H.264 / Worker，并可拖入一个 <code>.bgz</code>（magic <code>h264</code> 的 H.264 帧包）做真实解码测试。结果可一键复制发给开发。</p>
  <div class="verdict" id="verdict"><b>检查中…</b><span id="vtext">正在检测 API 能力</span></div>
  <table id="api"><thead><tr><th>检查项</th><th>结果</th><th>说明</th></tr></thead><tbody></tbody></table>
  <div class="drop" id="drop">
    <div style="margin-bottom:8px">拖入 <code>.bgz</code>（h264 帧包）做真实解码测试（可选，但最准）</div>
    <label class="filebtn">选择 .bgz 文件<input id="file" type="file" accept=".bgz,application/octet-stream"></label>
    <div class="muted" id="decstat" style="margin-top:8px"></div>
  </div>
  <div style="display:flex;gap:8px;align-items:center;margin:10px 0 8px">
    <button id="copy">复制检测结果</button>
    <span class="muted" id="copied"></span>
  </div>
  <pre id="json"></pre>
</div>
<script>
/* === bg-video.js (inlined) === */
__RUNTIME__
/* === probe === */
(function(){
  const $=id=>document.getElementById(id);
  const R={ua:navigator.userAgent, when:new Date().toISOString(), checks:{}, decode:null, verdict:''};
  function row(k, ok, text, note, cls){
    const tr=document.createElement('tr');
    tr.innerHTML='<td class="k">'+k+'</td><td><span class="pill '+(cls||(ok?'ok':'bad'))+'">'+text+'</span></td><td class="muted">'+(note||'')+'</td>';
    $('api').querySelector('tbody').appendChild(tr);
  }
  function chromeVer(){
    const m=navigator.userAgent.match(/Chrom(?:e|ium)\/(\d+)/);
    return m?parseInt(m[1],10):0;
  }
  function setVerdict(kind,title,text){
    $('verdict').className='verdict '+kind;
    $('verdict').querySelector('b').textContent=title;
    $('vtext').textContent=text;
    R.verdict=title+' · '+text;
    $('json').textContent=JSON.stringify(R,null,1);
  }
  function magicText(buf){
    const b=new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
    let s=''; for(let i=0;i<b.length;i++) s+=String.fromCharCode(b[i]);
    return s;
  }
  async function run(){
    const cv=chromeVer();
    R.checks.chromium=cv;
    row('浏览器内核版本', cv>=94, cv?('Chromium '+cv):'未识别', cv>=94?'WebCodecs 需要 Chromium ≥ 94':'版本过老，无 WebCodecs', cv>=94?undefined:'bad');
    const hasVD = typeof VideoDecoder === 'function';
    R.checks.videoDecoder=hasVD;
    row('WebCodecs <code>VideoDecoder</code>', hasVD, hasVD?'存在':'不存在', hasVD?'':'缺 WebCodecs，h264 帧包不可用');
    const hasOC = typeof OffscreenCanvas === 'function';
    const canTransfer = hasOC && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function' && typeof Worker === 'function';
    const hasCIB = typeof createImageBitmap === 'function';
    R.checks.offscreenCanvas=hasOC; R.checks.workerCanvas=canTransfer; R.checks.createImageBitmap=hasCIB;
    row('Worker + OffscreenCanvas 转交', canTransfer, canTransfer?'可用':'不可用', canTransfer?'Worker 模式前提':'将回退主线程模式');
    row('<code>createImageBitmap</code>（webp 帧包前提）', hasCIB, hasCIB?'可用':'不可用', hasCIB?'WebP 帧包可用':'webp 帧包也不可用，只能静图');
    R.checks.configs={};
    let supp540=false, supp1080=false;
    if(hasVD){
      for(const [name,codec] of [['540p (avc1.4D401F)','avc1.4D401F'],['1080p (avc1.4D4028)','avc1.4D4028']]){
        let r={supported:false};
        try{ r=await VideoDecoder.isConfigSupported({codec, optimizeForLatency:true}); }catch(e){ r={supported:false,err:String(e)}; }
        R.checks.configs[codec]=!!r.supported;
        if(name.startsWith('540')) supp540=!!r.supported; else supp1080=!!r.supported;
        row('H.264 解码支持 <code>'+codec+'</code>', !!r.supported, r.supported?'支持':'不支持', r.supported?name:'该档位不可用'+(r.err?('（'+r.err+'）'):''));
      }
    }else{
      row('H.264 解码支持（isConfigSupported）', false, '无法检测', '缺 VideoDecoder');
    }
    let canPlay='';
    try{ const v=document.createElement('video'); canPlay=v.canPlayType('video/mp4; codecs="avc1.4D401F"'); }catch(e){}
    R.checks.canPlayType=canPlay;
    row('媒体栈 <code>&lt;video&gt;</code> canPlayType(mp4/H.264)', canPlay!=='', canPlay||'空', '仅作参考：h264 帧包不走 &lt;video&gt;；为空说明媒体栈也没有 H.264');
    R.checks.hardwareConcurrency=navigator.hardwareConcurrency||null;
    R.checks.deviceMemory=navigator.deviceMemory||null;

    window.__probeReady=true;
    if(hasVD && supp540){
      setVerdict('ok','✅ 可用 h264 帧包（<bg-video>）', 'VideoDecoder + H.264 540p 可用'+(supp1080?'，1080p 也可用':'，仅 540p；1080p 档请用 540p'));
    }else if(!hasVD || !canPlay){
      setVerdict('bad','❌ 不可用 h264 帧包 —— 请用 webp 帧包（<bg-loop>）或静图', hasVD?('无 H.264 解码支持（canPlayType='+(canPlay||'空')+'）'):'缺 WebCodecs VideoDecoder');
    }else{
      setVerdict('warn','⚠ H.264 支持但检测异常', '请用下方拖入 .bgz（h264 帧包）实测确认');
    }
    $('json').textContent=JSON.stringify(R,null,1);
  }
  /* 真实解码测试：先 worker，失败再主线程 */
  function testDecode(buf){
    return new Promise((resolve)=>{
      const out={bytes:buf.byteLength, worker:null, main:null};
      const tryMode=(mode)=>new Promise((res)=>{
        const c=document.createElement('canvas'); c.width=640; c.height=360; c.style.cssText='position:fixed;left:-9999px;top:0';
        document.body.appendChild(c);
        const events=[]; let done=false;
        const finish=(o)=>{ if(done) return; done=true; try{ v.destroy(); }catch(e){} c.remove(); res(o); };
        let v;
        try{
          v=new window.__bgzVideo.BgVideo({src:buf, canvas:c, worker:mode==='worker', onEvent:(e)=>events.push({t:e.type,code:e.code||null,msg:(e.detail&&e.detail.message)||null})});
        }catch(e){ return finish({ok:false,error:String(e&&e.message||e)}); }
        setTimeout(()=>finish({ok:false,error:'timeout(8s)',events}),8000);
        v.ready.then(()=>{ const pr=v.start(); if(pr&&pr.catch) pr.catch(()=>{}); setTimeout(()=>{ v.getStats().then(s=>finish({ok:true,mode:v._mode,events,stats:s})); }, 2500); })
          .catch(e=>finish({ok:false,mode:v._mode,error:String(e&&e.message||e),code:e&&e.code||null,events}));
      });
      (async()=>{
        out.worker=await tryMode('worker');
        if(out.worker.ok){ resolve(out); return; }
        if(out.worker.code==='no-webcodecs' || out.worker.code==='unsupported-codec'){ resolve(out); return; } // 主线程同解码器，不必重试
        out.main=await tryMode('main');
        resolve(out);
      })();
    });
  }
  async function onFile(f){
    if(!f || playerBusy) return;
    playerBusy=true;
    $('decstat').textContent='正在解码测试 '+f.name+' …';
    const buf=await f.arrayBuffer();
    const magic=magicText(buf);
    if(magic==='webp' || magic==='BGZ1'){
      playerBusy=false;
      R.decode={skipped:'webp pack', magic, bytes:buf.byteLength};
      setVerdict('ok','这是 webp 帧包（magic '+magic+'）—— 不依赖 WebCodecs', 'webp 帧包用 createImageBitmap 逐帧解码，任何 Chromium 都能播；本页只测 h264 帧包，请用 bgpack/view.html 播放它');
      $('decstat').textContent='已跳过：'+f.name+' 是 webp 帧包，无需 H.264 解码测试';
      $('json').textContent=JSON.stringify(R,null,1);
      return;
    }
    const r=await testDecode(buf);
    R.decode=r; playerBusy=false;
    const w=r.worker||{};
    if(w.ok && w.mode==='worker'){
      setVerdict('ok','✅ 可用 h264 帧包（<bg-video>，Worker 模式）', '实测首帧解码成功，2.5s 内 '+(w.stats?w.stats.drawn:0)+' 帧，'+(w.stats?w.stats.missed:0)+' 丢帧，'+(w.stats?w.stats.resets:0)+' 重置');
    }else if(r.main && r.main.ok){
      setVerdict('warn','⚠ 仅主线程可用 h264 帧包（Worker 不可用）', '原因：'+(w.code||w.error||'worker 初始化失败')+'；主线程模式可播但主线程占用高，建议 webp 帧包或排查 CSP/worker-src');
    }else{
      const code=(w.code||(r.main&&r.main.code)||w.error||'');
      if(/no-webcodecs|unsupported-codec/.test(code) || /not supported|unavailable/i.test(String(w.error||''))){
        setVerdict('bad','❌ 不可用 h264 帧包 —— 请用 webp 帧包（<bg-loop>）或静图', '实测解码失败：'+ (w.error||code));
      }else if(magic!=='h264' && magic!=='BGZ2'){
        setVerdict('warn','⚠ 这不是 h264 帧包，请人工确认', '文件头 magic "'+magic+'" 不是 h264 / BGZ2（也不是 webp / BGZ1）—— 可能拖错了文件');
      }else{
        setVerdict('warn','⚠ 实测解码失败，请人工确认', '错误：'+(w.error||code||'unknown'));
      }
    }
    $('decstat').textContent='已完成：'+f.name;
    $('json').textContent=JSON.stringify(R,null,1);
  }
  let playerBusy=false;
  $('file').addEventListener('change',()=>{ const f=$('file').files[0]; $('file').value=''; if(f) onFile(f); });
  const dz=$('drop');
  for(const ev of ['dragenter','dragover']) dz.addEventListener(ev,e=>{ e.preventDefault(); dz.classList.add('hot'); });
  for(const ev of ['dragleave','drop']) dz.addEventListener(ev,e=>{ e.preventDefault(); dz.classList.remove('hot'); });
  dz.addEventListener('drop',e=>{ const f=e.dataTransfer.files[0]; if(f) onFile(f); });
  $('copy').addEventListener('click',async()=>{
    const t=JSON.stringify(R,null,1);
    try{ await navigator.clipboard.writeText(t); $('copied').textContent='已复制到剪贴板'; }
    catch(e){ const rg=document.createRange(); rg.selectNodeContents($('json')); const s=getSelection(); s.removeAllRanges(); s.addRange(rg); $('copied').textContent='已选中下方 JSON，按 Ctrl/⌘+C 复制'; }
  });
  run();
})();
</script>
</body>
</html>
"""
# probe 页只需要 bg-video 运行时；用同样的 IIFE 方式暴露 window.__bgzVideo
probe_runtime = "(function(){\n" + open(os.path.join(HERE, "bg-video.js"), encoding="utf-8").read().replace("</script>", "<\\/script>").replace("export ", "") + "\nwindow.__bgzVideo={BgVideo,parseBgzH264,sniffBgz};\n})();"
open(OUT_PROBE, "w", encoding="utf-8").write(PROBE_HTML.replace("__RUNTIME__", probe_runtime))
print("wrote", OUT_PROBE, os.path.getsize(OUT_PROBE), "bytes")
