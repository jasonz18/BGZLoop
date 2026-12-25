import { useEffect, useRef, useState } from 'react';
import { BgLoopView } from 'bgzloop/react';

const sources = [
  { id: 'orb', label: '粒子光球', src: '/bgz/bg.bgz', poster: '/bgz/bg.poster.webp' },
  { id: 'wave', label: '渐变波纹', src: '/bgz/demo2.bgz', poster: '/bgz/demo2.poster.webp' },
];

export default function App() {
  const [sourceId, setSourceId] = useState('orb');
  const [paused, setPaused] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [backing, setBacking] = useState('viewport');
  const [worker, setWorker] = useState(true);
  const [manifest, setManifest] = useState(null);
  const [stats, setStats] = useState({ drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 });
  const [events, setEvents] = useState([]);
  const loopRef = useRef(null);

  const current = sources.find((s) => s.id === sourceId) || sources[0];

  function log(type, detail = '') {
    const entry = { type, detail: String(detail).slice(0, 140), at: new Date().toLocaleTimeString() };
    setEvents((prev) => [entry, ...prev].slice(0, 6));
  }

  useEffect(() => {
    const timer = setInterval(async () => {
      const s = await loopRef.current?.getStats();
      if (s) setStats(s);
    }, 250);
    return () => clearInterval(timer);
  }, []);

  const avgDecode = stats.decodeCount ? (stats.decodeMs / stats.decodeCount).toFixed(1) : '—';

  return (
    <div className="page">
      {/* 方式一：React 组件封装（推荐），按需传入 props，监听 onReady / onError */}
      <BgLoopView
        ref={loopRef}
        className="bg-layer"
        src={current.src}
        poster={current.poster}
        paused={paused}
        speed={speed}
        backing={backing}
        worker={worker}
        onReady={(m) => {
          setManifest(m);
          log('ready', `${m.w}×${m.h} · ${m.fps}fps · ${m.n}帧`);
        }}
        onError={(e) => log('error', e?.message || e)}
        onWorkerFallback={(e) => log('worker-fallback', e?.message || e)}
        onDecodeError={(e) => log('decode-error', e?.idx)}
      />
      <div className="shade" />

      <main>
        <div className="pill"><i />React · npm 三方包接入示例</div>
        <h1>BGZLoop 低 CPU 循环背景
          <small>以 <code>bgzloop</code> 三方包方式安装，Worker + OffscreenCanvas 播放 webp 帧包（.bgz）</small>
        </h1>

        <pre className="snippet">{'import { BgLoopView } from \'bgzloop/react\'\n\n<BgLoopView src="/bgz/bg.bgz" onReady={(m) => console.log(m)} />'}</pre>

        <div className="panel">
          <section className="card">
            <h2>实时状态</h2>
            <div className="grid">
              <div><div className="k">素材</div><div className="v" id="s-source">{current.label}</div></div>
              <div><div className="k">分辨率 / 帧率</div><div className="v">{manifest ? `${manifest.w}×${manifest.h} / ${manifest.fps}fps` : '加载中'}</div></div>
              <div><div className="k">总帧数</div><div className="v">{manifest ? manifest.n : '—'}</div></div>
              <div><div className="k">已绘制帧</div><div className="v" id="s-drawn">{stats.drawn}</div></div>
              <div><div className="k">丢帧 / 重置</div><div className="v">{stats.missed} / {stats.resets}</div></div>
              <div><div className="k">平均解码</div><div className="v">{avgDecode}<span>ms</span></div></div>
            </div>
            <div className="controls">
              {sources.map((s) => (
                <button key={s.id} aria-pressed={sourceId === s.id} onClick={() => setSourceId(s.id)}>{s.label}</button>
              ))}
            </div>
            <div className="controls">
              <button id="b-pause" aria-pressed={paused} onClick={() => setPaused(!paused)}>{paused ? '继续' : '暂停'}</button>
              {[0.5, 1, 1.5, 2].map((v) => (
                <button key={v} aria-pressed={speed === v} onClick={() => setSpeed(v)}>{v}×</button>
              ))}
              <button aria-pressed={backing === 'viewport'} onClick={() => setBacking(backing === 'viewport' ? 'source' : 'viewport')}>
                backing: {backing}
              </button>
              <button aria-pressed={worker} onClick={() => setWorker(!worker)}>worker: {worker ? 'on' : 'off'}</button>
              <button onClick={() => loopRef.current?.resetStats()}>重置统计</button>
            </div>
            <p className="hint">切换素材 / backing / worker 会销毁旧播放器并重建 canvas，组件内部自动处理 OffscreenCanvas 转移后的重建。</p>
          </section>

          <section className="card">
            <h2>方式二：&lt;bg-loop&gt; 原生自定义元素</h2>
            <div className="mini">
              {/* 由 defineBgLoopTag() 注册；React 18/19 均支持自定义元素字符串属性 */}
              <bg-loop src="/bgz/demo2.bgz" />
            </div>
            <p className="hint">同一包也导出 <code>BgLoop</code> 类、<code>parseBgz</code> 与 <code>defineBgLoopTag</code>，可在非 React 页面直接使用。</p>
            <h2 className="log-title">事件日志</h2>
            <ul className="log">
              {events.length
                ? events.map((e, i) => <li key={i}><span>{e.at}</span> <b>{e.type}</b> {e.detail}</li>)
                : <li>等待播放器就绪…</li>}
            </ul>
          </section>
        </div>

        <div className="foot">bgzloop · <code>examples/react</code> · 基于打包后的 dist 通过 npm 包名导入</div>
      </main>
    </div>
  );
}
