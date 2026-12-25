/*!
 * bgz-magic.ts — `.bgz` 帧包容器头的 codec magic 与统一嗅探。
 *
 * 所有帧包共用扩展名 `.bgz`，容器第 0~3 字节的 ASCII magic 直接标明负载 codec：
 *
 *   "webp"  WebP 帧包（逐帧 WebP 静帧，运行时 <bg-loop> / BgLoop / parseBgz）
 *   "h264"  H.264 帧包（H.264 Annex-B 访问单元，运行时 <bg-video> / BgVideo / parseBgzH264）
 *
 * 以后新增 codec（如 "av1" / "hevc"）只需在 BGZ_MAGIC 里追加一项并配一个运行时；
 * 嗅探方不需要解析 manifest 就能分流。
 *
 * 兼容：旧版 magic "BGZ1"（WebP）与 "BGZ2"（H.264）仍被读取端接受，但不再写出。
 */
export type BgzCodec = 'webp' | 'h264';

export interface BgzSniff {
  codec: BgzCodec;
  /** true = 旧版 magic（BGZ1 / BGZ2），仅为向后兼容 */
  legacy: boolean;
}

/** 现行 magic（ASCII 4 字节）：key 为 codec，值为 4 个字节 */
export const BGZ_MAGIC = {
  webp: [0x77, 0x65, 0x62, 0x70], // "webp"
  h264: [0x68, 0x32, 0x36, 0x34], // "h264"
} as const satisfies Record<BgzCodec, readonly [number, number, number, number]>;

/** 已废弃的旧版 magic（只读兼容，不再写出） */
export const BGZ_LEGACY_MAGIC = {
  webp: [0x42, 0x47, 0x5a, 0x31], // "BGZ1"
  h264: [0x42, 0x47, 0x5a, 0x32], // "BGZ2"
} as const satisfies Record<BgzCodec, readonly [number, number, number, number]>;

function matches(u8: Uint8Array, m: readonly [number, number, number, number]): boolean {
  return u8.length >= 4 && u8[0] === m[0] && u8[1] === m[1] && u8[2] === m[2] && u8[3] === m[3];
}

/**
 * 嗅探 `.bgz` 容器头（只看前 4 字节，不读 manifest）。
 * 返回 { codec, legacy }；无法识别返回 null。
 */
export function sniffBgz(buffer: ArrayBuffer | ArrayBufferView): BgzSniff | null {
  const u8 = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (u8.length < 4) return null;
  const codecs: BgzCodec[] = ['webp', 'h264'];
  for (const codec of codecs) {
    if (matches(u8, BGZ_MAGIC[codec])) return { codec, legacy: false };
  }
  for (const codec of codecs) {
    if (matches(u8, BGZ_LEGACY_MAGIC[codec])) return { codec, legacy: true };
  }
  return null;
}

/** 取前 4 字节的可读文本（错误信息用） */
export function magicText(buffer: ArrayBuffer | ArrayBufferView): string {
  const u8 = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let s = '';
  for (let i = 0; i < Math.min(4, u8.length); i++) {
    const c = u8[i] as number;
    s += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '\\x' + c.toString(16).padStart(2, '0');
  }
  return s;
}
