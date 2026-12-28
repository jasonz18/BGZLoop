import { defineComponent, h, onBeforeUnmount, onMounted, ref, watch, type PropType } from 'vue';
import { sniffBgz } from '../core/bgz-magic.js';
import type { BgzCodec } from '../core/bgz-magic.js';
import { BgLoopView, type BgLoopViewExpose } from './BgLoopView.js';
import { BgVideoView, type BgVideoViewExpose } from './BgVideoView.js';
import type { BgLoop, BgzManifest, BgLoopStats } from '../core/bg-loop.js';
import type { BgVideo, BgVideoManifest, BgVideoStats } from '../core/bg-video.js';

export interface BgzViewProps {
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

export interface BgzViewExpose {
  readonly player: BgLoop | BgVideo | null;
  readonly isReady: boolean;
  /** 嗅探得到的帧包 codec（未完成嗅探时为 null） */
  readonly codec: BgzCodec | null;
  pause(): void;
  resume(): void;
  setSpeed(v: number): void;
  resize(): void;
  getStats(): Promise<BgLoopStats | BgVideoStats | null>;
  resetStats(): void;
}

type InnerExpose = BgLoopViewExpose & BgVideoViewExpose;

/** 嗅探失败错误：带稳定 code，供调用方区分提示/回退 */
function sniffError(message: string, code: 'fetch-error' | 'invalid-pack'): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = code;
  return err;
}

/**
 * Vue 3 统一组件封装：<BgzView src="/bg.bgz" />，业务方无需关心 .bgz 负载 codec。
 * 挂载/换源时读取容器头（Range 取前 16 字节，magic 嗅探）：
 *  - "webp"（含旧 "BGZ1"）→ BgLoopView（WebP 帧包运行时）
 *  - "h264"（含旧 "BGZ2"）→ BgVideoView（H.264/WebCodecs 帧包运行时）
 * 嗅探完成前及嗅探失败时展示 poster 静图；嗅探失败通过 error 事件传出带 code 的 Error
 * （'fetch-error' | 'invalid-pack'）。其余 props / 事件 / ref 方法面与 BgLoopView、BgVideoView 一致。
 */
export const BgzView = defineComponent({
  name: 'BgzView',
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
    const codec = ref<BgzCodec | null>(null);
    const ready = ref(false);
    const inner = ref<InnerExpose | null>(null);
    let token = 0;

    function fitValue(): 'cover' | 'fill' {
      return props.fit === 'fill' ? 'fill' : 'cover';
    }

    async function sniff(src: string): Promise<BgzCodec> {
      const response = await fetch(src, { headers: { Range: 'bytes=0-15' } });
      if (!response.ok) {
        throw sniffError(`bgz-view: failed to read source (HTTP ${response.status})`, 'fetch-error');
      }
      const kind = sniffBgz(new Uint8Array(await response.arrayBuffer()));
      if (!kind) {
        throw sniffError('bgz-view: not a valid .bgz pack (unknown magic)', 'invalid-pack');
      }
      return kind.codec;
    }

    async function resolveCodec(): Promise<void> {
      const my = ++token;
      codec.value = null;
      ready.value = false;
      inner.value = null;
      if (!props.src) return;
      try {
        const next = await sniff(props.src);
        if (my !== token) return;
        codec.value = next;
      } catch (err) {
        if (my !== token) return;
        emit('error', err);
      }
    }

    function handleReady(manifest: BgzManifest | BgVideoManifest): void {
      ready.value = true;
      emit('ready', manifest);
    }

    function handleError(err: unknown): void {
      ready.value = false;
      emit('error', err);
    }

    onMounted(resolveCodec);
    onBeforeUnmount(() => { token++; });
    watch(() => props.src, () => { resolveCodec(); });

    const exposed: BgzViewExpose = {
      get player() { return inner.value?.player ?? null; },
      get isReady() { return ready.value; },
      get codec() { return codec.value; },
      pause: () => inner.value?.pause(),
      resume: () => inner.value?.resume(),
      setSpeed: (v: number) => inner.value?.setSpeed(v),
      resize: () => inner.value?.resize(),
      getStats: () => (inner.value ? inner.value.getStats() : Promise.resolve(null)),
      resetStats: () => inner.value?.resetStats(),
    };
    expose(exposed);

    function viewProps() {
      return {
        src: props.src,
        paused: props.paused,
        speed: props.speed,
        ahead: props.ahead,
        backing: props.backing,
        worker: props.worker,
        maxFps: props.maxFps,
        dprCap: props.dprCap,
        smooth: props.smooth,
        fit: props.fit,
        poster: props.poster,
        background: props.background,
        onReady: handleReady,
        onError: handleError,
        onDecodeError: (detail: unknown) => emit('decode-error', detail),
        onWorkerFallback: (detail: unknown) => emit('worker-fallback', detail),
        ref: (el: unknown) => { inner.value = (el as InnerExpose | null) ?? null; },
      };
    }

    return () => {
      // 统一 props 面同时可传给两个视图组件；VNode 重载签名用 any 收口
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const vp: any = viewProps();
      const innerVNode = codec.value === 'webp'
        ? h(BgLoopView, vp)
        : codec.value === 'h264'
          ? h(BgVideoView, vp)
          : null;
      return h('div', {
        ...attrs,
        ref: root,
        class: ['bgzview-root', attrs.class],
        style: {
          position: 'absolute', inset: '0', overflow: 'hidden', contain: 'strict',
          background: props.background, ...(attrs.style as Record<string, unknown> | undefined),
        },
      }, [
        !codec.value && props.poster
          ? h('img', {
              src: props.poster,
              alt: '',
              style: {
                position: 'absolute', inset: '0', width: '100%', height: '100%',
                display: 'block', objectFit: fitValue(),
              },
            })
          : null,
        innerVNode,
      ]);
    };
  },
});

export default BgzView;
