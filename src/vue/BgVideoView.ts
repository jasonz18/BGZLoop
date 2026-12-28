import { defineComponent, h, onBeforeUnmount, onMounted, ref, watch, type PropType } from 'vue';
import { BgVideo, type BgVideoEvent, type BgVideoManifest, type BgVideoStats } from '../core/bg-video.js';

const NS = 'bgzloop';

export interface BgVideoViewProps {
  src: string;
  paused?: boolean;
  speed?: number;
  ahead?: number;
  backing?: 'viewport' | 'source';
  worker?: boolean;
  maxFps?: number;
  dprCap?: number;
  smooth?: boolean;
  fit?: 'cover' | 'fill';
  poster?: string;
  background?: string;
}

export interface BgVideoViewExpose {
  readonly player: BgVideo | null;
  readonly isReady: boolean;
  pause(): void;
  resume(): void;
  setSpeed(v: number): void;
  resize(): void;
  getStats(): Promise<BgVideoStats | null>;
  resetStats(): void;
}

/**
 * Vue 3 组件封装（h264 帧包）：<BgVideoView src="/bg.bgz" />
 * 与 BgLoopView 保持同一套 props / 事件 / 方法面，底层使用 BgVideo（WebCodecs VideoDecoder）；
 * 容器需有定位与尺寸，组件铺满父容器。
 * 每次重建（src / backing / worker / ahead / dprCap / maxFps / smooth 变化）都会换新 canvas，
 * 因为执行过 transferControlToOffscreen 的 canvas 无法二次 transfer 或 getContext。
 * 若浏览器无 WebCodecs 或 H.264 解码不支持，ready 会 reject 并 emit 'error'
 * （detail 为 Error，code 为 'no-webcodecs' / 'unsupported-codec'），调用方可改用 BgLoopView 或保留 poster。
 */
export const BgVideoView = defineComponent({
  name: 'BgVideoView',
  inheritAttrs: false,
  props: {
    src: { type: String, required: true },
    paused: { type: Boolean, default: false },
    speed: { type: Number, default: 1 },
    ahead: { type: Number, default: 6 },
    backing: {
      type: String as PropType<'viewport' | 'source'>,
      default: 'viewport',
      validator: (v: string) => v === 'viewport' || v === 'source',
    },
    worker: { type: Boolean, default: true },
    maxFps: { type: Number, default: Infinity },
    dprCap: { type: Number, default: 1.5 },
    smooth: { type: Boolean, default: true },
    fit: {
      type: String as PropType<'cover' | 'fill'>,
      default: 'cover',
      validator: (v: string) => v === 'cover' || v === 'fill',
    },
    poster: { type: String, default: '' },
    background: { type: String, default: '#04101f' },
  },
  emits: ['ready', 'error', 'decode-error', 'worker-fallback'],
  setup(props, { emit, expose, attrs }) {
    const root = ref<HTMLDivElement | null>(null);
    const ready = ref(false);
    let canvas: HTMLCanvasElement | null = null;
    let player: BgVideo | null = null;
    let ro: ResizeObserver | null = null;
    let token = 0;

    function fitValue(): 'cover' | 'fill' {
      return props.fit === 'fill' ? 'fill' : 'cover';
    }

    function teardown(): void {
      token++;
      if (ro) { ro.disconnect(); ro = null; }
      if (player) { player.destroy(); player = null; }
      ready.value = false;
      if (canvas) { canvas.remove(); canvas = null; }
    }

    function mount(): void {
      const el = root.value;
      if (!el || !props.src) return;
      const my = token;
      canvas = document.createElement('canvas');
      canvas.className = `${NS}-canvas`;
      canvas.setAttribute('part', 'canvas');
      canvas.style.cssText = `position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:${fitValue()};opacity:0;transition:opacity .25s linear;pointer-events:none`;
      el.appendChild(canvas);

      const p = new BgVideo({
        src: props.src,
        canvas,
        worker: props.worker,
        ahead: props.ahead,
        speed: props.speed,
        paused: props.paused,
        backing: props.backing,
        maxFps: props.maxFps,
        dprCap: props.dprCap,
        smooth: props.smooth,
        onEvent(ev: BgVideoEvent) {
          if (my !== token) return;
          if (ev.type === 'error' || ev.type === 'decode-error' || ev.type === 'worker-fallback') {
            emit(ev.type, ev.detail);
          }
        },
      });
      player = p;

      p.ready.then((manifest: BgVideoManifest) => {
        if (my !== token || player !== p) return;
        ready.value = true;
        if (canvas) canvas.style.opacity = '1';
        emit('ready', manifest);
        return p.start();
      }).catch((err: unknown) => {
        if (my === token) emit('error', err);
      });

      if (props.backing === 'viewport' && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => p.resize());
        ro.observe(el);
      }
    }

    onMounted(mount);
    onBeforeUnmount(teardown);

    watch(() => props.src, () => { teardown(); mount(); });
    watch(
      () => [props.backing, props.worker, props.ahead, props.dprCap, props.maxFps, props.smooth],
      () => { teardown(); mount(); },
    );
    watch(() => props.paused, (v: boolean) => { v ? player?.pause() : player?.resume(); });
    watch(() => props.speed, (v: number) => { player?.setSpeed(v); });
    watch(() => props.fit, () => { if (canvas) canvas.style.objectFit = fitValue(); });

    const exposed: BgVideoViewExpose = {
      get player() { return player; },
      get isReady() { return ready.value; },
      pause: () => player?.pause(),
      resume: () => player?.resume(),
      setSpeed: (v: number) => player?.setSpeed(v),
      resize: () => player?.resize(),
      getStats: () => (player ? player.getStats() : Promise.resolve(null)),
      resetStats: () => player?.resetStats(),
    };
    expose(exposed);

    return () => h('div', {
      ...attrs,
      ref: root,
      class: [`${NS}-root`, attrs.class],
      style: {
        position: 'absolute', inset: '0', overflow: 'hidden', contain: 'strict',
        background: props.background, ...(attrs.style as Record<string, unknown> | undefined),
      },
    }, [
      props.poster && !ready.value
        ? h('img', {
            src: props.poster,
            alt: '',
            style: {
              position: 'absolute', inset: '0', width: '100%', height: '100%',
              display: 'block', objectFit: fitValue(),
            },
          })
        : null,
    ]);
  },
});

export default BgVideoView;
