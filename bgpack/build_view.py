#!/usr/bin/env python3
"""Build standalone bgpack/view.html (double-click to open, drag & drop any .bgz)."""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "bg-loop.js")
OUT = os.path.join(HERE, "view.html")

runtime = open(SRC, encoding="utf-8").read().replace("export ", "").replace("</script>", "<\\/script>")
assert "export " not in runtime

HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BGZ 帧包查看器</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:#04101f;color:#eaf6ff;font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",system-ui,sans-serif}
  #stage{position:relative;width:100vw;height:100vh;overflow:hidden;background:#04101f}
  #cv{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .25s;pointer-events:none}
  #cv.on{opacity:1}
  .veil{position:absolute;inset:0;background:radial-gradient(120% 90% at 50% 40%,rgba(2,10,24,.15),rgba(2,10,24,.72));pointer-events:none}
  .center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:2}
  .drop{max-width:520px;width:calc(100% - 40px);padding:34px 30px;border-radius:18px;border:1.5px dashed rgba(120,205,255,.45);
    background:rgba(4,20,40,.72);text-align:center;backdrop-filter:blur(8px);transition:.2s}
  .drop.hot{border-color:#5ee1ff;background:rgba(10,42,72,.85);transform:scale(1.01)}
  h1{margin:0 0 6px;font-size:22px;font-weight:600}
  p{margin:0 0 16px;color:rgba(214,236,255,.7)}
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
  .err{position:absolute;top:62px;left:16px;z-index:4;max-width:560px;display:none;padding:10px 14px;border-radius:10px;
    background:rgba(120,40,10,.65);border:1px solid rgba(255,150,90,.5);color:#ffdcc4;font-size:13px}
</style>
</head>
<body>
<div id="stage">
  <canvas id="cv"></canvas>
  <div class="veil" id="veil"></div>
  <div class="center" id="center">
    <div class="drop" id="drop">
      <h1>BGZ 帧包查看器</h1>
      <p>把 <code>bg.bgz</code> 拖到这里，或选择文件即可循环播放。<br>纯本地打开，不需要起服务器、不需要联网。</p>
      <label class="filebtn">选择 .bgz 文件<input id="file" type="file" accept=".bgz,.zip,application/octet-stream"></label>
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
/* === bg-loop.js (inlined) === */
__RUNTIME__
/* === viewer === */
(function(){
  const $=id=>document.getElementById(id), stage=$('stage'), file=$('file');
  let cv=$('cv');
  let player=null, lastBuf=null, statTimer=null;
  function showErr(msg){ $('err').textContent=msg; $('err').style.display='block'; }
  function freshCanvas(){
    const f=cv.cloneNode(false); f.className=''; cv.replaceWith(f); cv=f; return f;
  }
  function load(buf, label){
    try{
      if(player){ player.destroy(); player=null; }
      if(statTimer){ clearInterval(statTimer); statTimer=null; }
      $('err').style.display='none';
      lastBuf=buf;
      freshCanvas();   // 每次加载都用全新的 canvas：已 transferControlToOffscreen 的 canvas 不能复用
      const opts={src:buf,canvas:cv,onEvent:e=>{ if(e.type==='error') showErr('播放错误: '+JSON.stringify(e.detail)); }};
      const p=new BgLoop(opts);
      player=p;
      p.ready.then(m=>{
        $('center').style.display='none';
        $('tools').style.display='flex';
        $('meta').innerHTML=`<span class="chip">${label||'bg.bgz'}</span>`+
          `<span class="chip">${(buf.byteLength/1e6).toFixed(2)} MB</span>`+
          `<span class="chip">${m.w}×${m.h}</span>`+
          `<span class="chip">${m.fps} fps</span>`+
          `<span class="chip">${m.n} 帧 · ${m.dur||(m.n/m.fps).toFixed(2)} s</span>`+
          `<span class="chip" id="chip-mode">${p._mode}</span>`+
          `<span class="chip" id="chip-stat">0 帧</span>`;
        cv.classList.add('on');
        $('veil').style.display='none';   // 播放时移除拖放区遮罩，保证画面亮度与源视频一致
        p.start();
        statTimer=setInterval(()=>{ const s=$('chip-stat'); if(s) s.textContent=`${p.stats.drawn} 帧 / 丢 ${p.stats.missed}`; },400);
      }).catch(e=>showErr('无法解析：'+e.message));
    }catch(e){ showErr('无法解析：'+e.message); }
  }
  file.addEventListener('change',()=>{ const f=file.files[0]; file.value=''; if(f) f.arrayBuffer().then(b=>load(b,f.name)); });
  const drop=$('drop');
  for(const ev of ['dragenter','dragover']){ stage.addEventListener(ev,e=>{e.preventDefault();drop.classList.add('hot');}); }
  for(const ev of ['dragleave','drop']){ stage.addEventListener(ev,e=>{e.preventDefault();drop.classList.remove('hot');}); }
  stage.addEventListener('drop',e=>{ const f=e.dataTransfer.files[0]; if(f) f.arrayBuffer().then(b=>load(b,f.name)); });
  $('b-pause').addEventListener('click',e=>{
    const on=e.currentTarget.getAttribute('aria-pressed')!=='true';
    e.currentTarget.setAttribute('aria-pressed',String(on));
    e.currentTarget.textContent=on?'继续':'暂停';
    on?player.pause():player.resume();
  });
  $('b-back').addEventListener('click',e=>{
    const on=e.currentTarget.getAttribute('aria-pressed')!=='true';
    e.currentTarget.setAttribute('aria-pressed',String(on));
    e.currentTarget.textContent=on?'后备：视口像素':'后备：素材分辨率';
    const backing=on?'viewport':'source';
    // 重建 canvas / worker，切换后备尺寸
    const p=player; if(!p) return;
    p.pause(); p.destroy();
    player=null;
    if(statTimer){ clearInterval(statTimer); statTimer=null; }
    $('err').style.display='none';
    const fresh=freshCanvas();
    const np=new BgLoop({src:lastBuf,canvas:fresh,backing,onEvent:x=>{if(x.type==='error')showErr('播放错误: '+JSON.stringify(x.detail));}});
    player=np;
    np.ready.then(()=>{ cv.classList.add('on'); np.start(); }).catch(e=>showErr('无法解析：'+e.message));
  });
  $('b-reopen').addEventListener('click',()=>{ if(player){player.destroy();player=null;} if(statTimer){clearInterval(statTimer);statTimer=null;} $('center').style.display='flex';$('tools').style.display='none';$('meta').innerHTML='';$('err').style.display='none';cv.classList.remove('on');$('veil').style.display='';file.value=''; });
})();
</script>
</body>
</html>
"""

open(OUT, "w", encoding="utf-8").write(HTML.replace("__RUNTIME__", runtime))
print("wrote", OUT, os.path.getsize(OUT), "bytes")
