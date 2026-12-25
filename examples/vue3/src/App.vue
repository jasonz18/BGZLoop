<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { BgLoopView } from 'bgzloop/vue';

const sources = [
  { id: 'orb', label: '粒子光球', src: '/bgz/bg.bgz', poster: '/bgz/bg.poster.webp' },
  { id: 'wave', label: '渐变波纹', src: '/bgz/demo2.bgz', poster: '/bgz/demo2.poster.webp' },
];

const sourceId = ref('orb');
const current = computed(() => sources.find((s) => s.id === sourceId.value) || sources[0]);
const paused = ref(false);
const speed = ref(1);
const backing = ref('viewport');
const worker = ref(true);
const manifest = ref(null);
const stats = ref({ drawn: 0, missed: 0, resets: 0, decodeMs: 0, decodeCount: 0 });
const events = ref([]);
const loopRef = ref(null);
let timer = 0;

function log(type, detail = '') {
  events.value.unshift({ type, detail: String(detail).slice(0, 140), at: new Date().toLocaleTimeString() });
  if (events.value.length > 6) events.value.pop();
}

function onReady(m) {
  manifest.value = m;
  log('ready', `${m.w}×${m.h} · ${m.fps}fps · ${m.n}帧`);
}

function onError(e) {
  log('error', e?.message || e);
}

function onFallback(e) {
  log('worker-fallback', e?.message || e);
}

const avgDecode = computed(() =>
  stats.value.decodeCount ? (stats.value.decodeMs / stats.value.decodeCount).toFixed(1) : '—');

onMounted(() => {
  timer = setInterval(async () => {
    const s = await loopRef.value?.getStats();
    if (s) stats.value = s;
  }, 250);
});

onBeforeUnmount(() => clearInterval(timer));

function resetStats() {
  loopRef.value?.resetStats();
}
</script>

<template>
  <div class="page">
    <!-- 方式一：Vue 3 组件封装（推荐），按需传入 props，监听 ready / error 事件 -->
    <BgLoopView
      ref="loopRef"
      class="bg-layer"
      :src="current.src"
      :poster="current.poster"
      :paused="paused"
      :speed="speed"
      :backing="backing"
      :worker="worker"
      @ready="onReady"
      @error="onError"
      @worker-fallback="onFallback"
      @decode-error="log('decode-error', $event?.idx)"
    />
    <div class="shade"></div>

    <main>
      <div class="pill"><i></i>Vue 3 · npm 三方包接入示例</div>
      <h1>BGZLoop 低 CPU 循环背景
        <small>以 <code>bgzloop</code> 三方包方式安装，Worker + OffscreenCanvas 播放 webp 帧包（.bgz）</small>
      </h1>

      <pre class="snippet">import { createApp } from 'vue'
import { BgzLoop } from 'bgzloop'
import { BgLoopView } from 'bgzloop/vue'

createApp(App).use(BgzLoop).mount('#app')
// &lt;BgLoopView src="/bgz/bg.bgz" @ready="onReady" /&gt;</pre>

      <div class="panel">
        <section class="card">
          <h2>实时状态</h2>
          <div class="grid">
            <div><div class="k">素材</div><div class="v" id="s-source">{{ current.label }}</div></div>
            <div><div class="k">分辨率 / 帧率</div><div class="v">{{ manifest ? `${manifest.w}×${manifest.h} / ${manifest.fps}fps` : '加载中' }}</div></div>
            <div><div class="k">总帧数</div><div class="v">{{ manifest ? manifest.n : '—' }}</div></div>
            <div><div class="k">已绘制帧</div><div class="v" id="s-drawn">{{ stats.drawn }}</div></div>
            <div><div class="k">丢帧 / 重置</div><div class="v">{{ stats.missed }} / {{ stats.resets }}</div></div>
            <div><div class="k">平均解码</div><div class="v">{{ avgDecode }}<span>ms</span></div></div>
          </div>
          <div class="controls">
            <button v-for="s in sources" :key="s.id" :aria-pressed="sourceId === s.id" @click="sourceId = s.id">
              {{ s.label }}
            </button>
          </div>
          <div class="controls">
            <button id="b-pause" :aria-pressed="paused" @click="paused = !paused">{{ paused ? '继续' : '暂停' }}</button>
            <button v-for="v in [0.5, 1, 1.5, 2]" :key="v" :aria-pressed="speed === v" @click="speed = v">{{ v }}×</button>
            <button :aria-pressed="backing === 'viewport'" @click="backing = backing === 'viewport' ? 'source' : 'viewport'">
              backing: {{ backing }}
            </button>
            <button :aria-pressed="worker" @click="worker = !worker">worker: {{ worker ? 'on' : 'off' }}</button>
            <button @click="resetStats">重置统计</button>
          </div>
          <p class="hint">切换素材 / backing / worker 会销毁旧播放器并重建 canvas，组件内部自动处理 OffscreenCanvas 转移后的重建。</p>
        </section>

        <section class="card">
          <h2>方式二：&lt;bg-loop&gt; 原生自定义元素</h2>
          <div class="mini">
            <!-- 由 app.use(BgzLoop) 注册，vite.config.js 配置 isCustomElement -->
            <bg-loop src="/bgz/demo2.bgz"></bg-loop>
          </div>
          <p class="hint">同一包也导出 <code>BgLoop</code> 类、<code>parseBgz</code> 与 <code>defineBgLoopTag</code>，可在非 Vue 页面直接使用。</p>
          <h2 class="log-title">事件日志</h2>
          <ul class="log">
            <li v-for="(e, i) in events" :key="i"><span>{{ e.at }}</span> <b>{{ e.type }}</b> {{ e.detail }}</li>
            <li v-if="!events.length">等待播放器就绪…</li>
          </ul>
        </section>
      </div>

      <div class="foot">bgzloop · <code>examples/vue3</code> · 基于打包后的 dist 通过 npm 包名导入</div>
    </main>
  </div>
</template>
