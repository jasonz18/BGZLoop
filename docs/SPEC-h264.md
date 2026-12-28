# h264 帧包规范（v1，magic `h264`）

h264 帧包是 BGZLoop 项目定义的 **H.264 Annex-B 单文件帧包**（旧称 BGZ2）：把一个视频编码为 H.264 码流，按**访问单元（Access Unit, AU）**切片并顺序拼装进一个单文件 `.bgz`，附带偏移索引与播放清单。

> `.bgz` 是本项目自定义容器，**不是 MP4、不是 gzip/tar**，不能直接拖进播放器。运行时由 `parseBgzH264()`（WebCodecs `VideoDecoder`）消费；打包用 `tools/bgzpack/python/pack_h264.py`。
> 与 webp 帧包（`docs/SPEC-webp.md`）的关系：共用「`.bgz` 单文件 + 偏移表 + 零 demux」的容器骨架，magic 由 `webp` 换成 `h264`，负载由「逐帧 WebP」换成「H.264 Annex-B 访问单元」，**不写 `description`（avcC）**，由 `VideoDecoder` 直接按 Annex-B 解析。
>
> **兼容性**：v2.0 起写出的 magic 为 `h264`、`manifest.v = 1`；旧版 magic `BGZ2` + `manifest.v = 2` 仍被读取端（`parseBgzH264` / `parseBgz2` / `<bg-video>` / 统一查看器）接受，但不再写出。

## 1. 设计目标

- **脱离媒体管线**：不经过 `<video>`、无音轨、无媒体时钟；由 `VideoDecoder` 在 Worker 解码、按墙钟取帧、画到 `OffscreenCanvas`。
- **零 demux**：没有 mp4 容器解析，运行时只需 `fetch` + 偏移表切片。
- **可随机访问**：`allIntra=true` 时每 AU 都是 IDR；默认 GOP 模式下关键帧按 `gop` 等距分布。
- **体积**：与同规格 H.264 裸流等价（无封装开销）；960×540/15fps、crf23 实测约 3.9 MB / 12.93s。

## 2. 文件布局

所有多字节整数均为**小端序（little-endian）**。

```
偏移          长度            字段          说明
0             4              magic         ASCII "h264" = 0x68 0x32 0x36 0x34（旧版 "BGZ2" = 0x42 0x47 0x5A 0x32，只读兼容）
4             4              manifest_len  u32，manifest 的 UTF-8 字节长度 M
8             M              manifest      JSON 对象（见 §3）
8+M           4*n            offsets       u32[n]，第 i 个 AU 相对 payload 起点的偏移
8+M+4*n       payload_len    payload       n 个 Annex-B 访问单元顺序拼接
```

- `payload_len = file_size - (8 + M + 4*n)`，`base = 8 + M + 4*n`。
- 第 `i` 个 AU 区间：`[base + offsets[i], base + (i+1 < n ? offsets[i+1] : payload_len))`。
- `offsets[0] == 0`；`offsets` 严格递增；`offsets[n-1] < payload_len`。
- 与 webp 帧包仅 magic（及 manifest 字段 / payload 语义）不同；解析器按 magic 分流，`webp` 与 `h264` 互斥，旧 magic `BGZ1` 与 `BGZ2` 同样互斥。

## 3. manifest 字段

示例（GOP 模式，`assets/h264/bg.bgz` 真实头部）：

```json
{"v":1,"w":960,"h":540,"fps":15.0,"n":194,"codec":"avc1.4D401F","fmt":"annexb",
 "allIntra":false,"gop":15,"loop":true,"dur":12.933,"crf":23,
 "keyframes":[0,15,30,45,60,75,90,105,120,135,150,165,180]}
```

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `v` | integer | 是 | 本 codec 容器的规范版本：magic `h264` 固定 `1`（旧版 magic `BGZ2` 固定 `2`，只读兼容） |
| `w` `h` | integer | 是 | 像素尺寸；H.264 4:2:0 要求两者均为偶数 |
| `fps` | number | 是 | 恒定帧率（>0） |
| `n` | integer | 是 | 访问单元数，等于 `offsets` 数组长度 |
| `codec` | string | 是 | WebCodecs codec string：`avc1.PPCCLL`，由 SPS 的 `profile_idc`、`constraint_set_flags`、`level_idc` 三个字节大写十六进制拼成（见 §4.2） |
| `fmt` | string | 是 | 固定 `"annexb"`；不写 `description` |
| `allIntra` | boolean | 是 | `true`：每个 AU 都含 IDR slice（`-g 1`），可任意访问；`false`：GOP 模式 |
| `gop` | integer | 否（GOP 模式必需） | 关键帧间隔（帧）；关键帧位于 `i % gop == 0`，**允许末尾残 GOP**（不要求 `n % gop == 0`），但 `0` 号必须为 IDR；`allIntra=true` 时为 `1` |
| `keyframes` | integer[] | 否 | GOP 模式下由打包器写入：`0, gop, 2*gop, ... < n`；`allIntra=true` 时不写（全部 AU 视为关键帧） |
| `loop` | boolean | 是 | 固定 `true`（v1 只实现循环） |
| `dur` | number | 否 | 总时长（秒），元信息：`n / fps` |
| `crf` | integer | 否 | 编码 CRF，元信息 |

**前向兼容**：解析器忽略未知字段；`v` 与 magic 不匹配（`h264` 必须 `v == 1`，旧 `BGZ2` 必须 `v == 2`）时给出明确错误。

## 4. 访问单元数据

### 4.1 切片与边界

- payload 是 `ffmpeg -f h264` 产出的 Annex-B 字节流：`00 00 01`（3 字节）或 `00 00 00 01`（4 字节）起始码 + NAL 单元。
- **AU 起点 = AUD（NAL type 9）**。x264 `aud=1` 保证每个 AU 以 AUD 开头。
- 无 AUD 时（非本打包器产物），回退边界为「SPS(type 7) 起新 AU」或「VCL（type 1/5）且前一 NAL 非 VCL 时起新 AU」，避免把 IDR 前的 SPS/PPS/SEI 归入上一个 AU；打包器遇到无 AUD 码流会向 stderr 输出 warning。
- 每个 AU 必须自包含其需要的全部非 VCL 信息（GOP 模式下关键帧 AU 带 SPS/PPS，非关键帧 AU 通常只带 AUD + 非 IDR slice）。

### 4.2 codec string 推导

从**首个含 SPS（type 7）的 AU** 中取 SPS NAL：

```
start_code(3|4) | nal_header(1, 0x67) | profile_idc(1) | constraint_flags(1) | level_idc(1) | ...
```

必须**跳过 1 字节 NAL 头**，取随后 3 字节拼成 `avc1.%02X%02X%02X`。本仓库素材实测 `4D 40 1F` → `avc1.4D401F`（Main / Level 3.1）；若误把 NAL 头计入会得错误的 `avc1.674D40`。

### 4.3 关键帧判据

- `allIntra=true`：每个 AU 必须含 NAL type 5（IDR slice）；`keyframes` 字段不写。
- `allIntra=false`：含 type 5 的 AU 集合必须恰为 `{0, gop, 2*gop, ...} ∩ [0, n)`，且 `0 ∈ keys`；`n % gop != 0` 合法（末尾残 GOP）。
- `utils`/解析器判断 chunk 类型：`allIntra ? 'key' : (i % gop === 0)`（或查 `keyframes`）。

### 4.4 编码参数（参考实现）

共同参数：`-an -pix_fmt yuv420p -profile:v main -bf 0 -refs 1 -threads 4 -fflags +bitexact`（无 B 帧 ⇒ 解码输出顺序 = 送入顺序；`aud=1` 保证可切分）。像素尺寸取偶数，`scale` 用 `lanczos`。

- 默认 GOP：`-crf 23 -g 15 -keyint_min 15 -sc_threshold 0 -x264-params "aud=1:open-gop=0"`
- All-Intra：`-g 1 -keyint_min 1 -sc_threshold 0 -x264-params "aud=1:keyint=1:min-keyint=1:scenecut=0"`

实测（`assets/bg.mp4`，194 帧）：

| 档位 | 体积 | SSIM All | 说明 |
| --- | --- | --- | --- |
| GOP crf23 gop15 | 3.90 MB | 0.9798 | **默认档** |
| All-Intra crf23 | 7.70 MB | 0.9696 | 体积超 6 MB，不推荐 |
| All-Intra crf28 | 4.54 MB | 0.9385 | 画质明显下降，仅作随机访问备档 |

## 5. 播放与循环规则（运行时语义）

1. **解码器配置**：`VideoDecoder.configure({ codec: manifest.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' })`（Annex-B、无 `description`）。
2. **喂入游标**：`fed` 全局单调递增、不回绕；第 `k` 次喂入取 `i = fed % n`，`timestamp = round(fed * 1e6 / fps)`，`duration = round(1e6 / fps)`，`type = isKey(i) ? 'key' : 'delta'`。
3. **输出反算**：`output` 回调维护 `outSeq`，`idx = (outSeq++) % n`（**不要用 `frame.timestamp` 反算**，因为 timestamp 全局单调）。
4. **窗口与释放**：只保留 `[lastDrawnIdx, lastDrawnIdx + ahead + 2]`（环形）内的 `VideoFrame`；窗口外立即 `close()`；超出 `ahead + 2` 个时按环形距离最远的先 `close()`（`VideoFrame` 持有解码器输出槽位，不释放会令 `decode()` 挂起）。
5. **循环**：**无需 `flush()`、无需双解码器**。`fed` 进入下一轮时 `i = fed % n` 自然回到 0 号 IDR，IDR 重置参考帧；实测 Chrome 150 完整 194 帧后不 flush 直接接下一轮 10 帧，输出 204 帧、0 error。
6. **背压**：`decodeQueueSize < 6` 时才继续喂；`dequeue` 事件触发下一轮 pump。
7. **墙钟取帧**：`t = (now - t0) * speed + offset`；`idx = floor((t mod (n*1000/fps)) / (1000/fps))`；暂停/恢复按最后一拍的 `t` 定位，不追帧。
8. **丢帧策略**：目标帧不在 `frames` 中时保持上一帧并 `missed++`，绝不 `await`；环形距离 `> ahead + 2` 时清空窗口重建（`resets++`），两次重建至少间隔 500ms（`RESYNC_MIN_MS`，避免解码器还未出帧就被再次 `reset` 的活锁）。
9. **All-Intra 跳跃**：`allIntra=true` 时允许跳喂（只向前、timestamp 不倒退）；若需向后任意跳转，用 `decoder.reset()` 后从目标 key 帧重喂。
10. **销毁**：遍历 `frames` 全部 `close()`，再 `decoder.close()`。
11. **后台与挂起**：页面隐藏（`visibilitychange` → `document.hidden`）时组件自动停表——引擎 `pause`（取消 tick 定时器，`pausedAt` 锚定到最后一拍时刻），worker 完全空闲、不 `resync`、不解码；回到前台 `resume` 从原位置继续（实测后台 25s：`missed`/`resets` 均 +0）。用户手动 `pause` 与后台停表相互独立。兜底：若环境不派发 `visibilitychange`、系统休眠或主线程长阻塞导致单拍间隔 > 64ms，该空白不计入时间轴（只前进名义 16ms），定时器被节流时不会跨轮跳帧 → 不会触发 `resets` 风暴。

## 6. 校验清单

`tests/test_h264_spec.py` 覆盖（含旧 magic `BGZ2` + `v == 2` 的读取兼容用例）：

| 检查项 | 判据 |
| --- | --- |
| magic / 版本 | 前 4 字节 `h264`（旧版 `BGZ2`）；`manifest.v == 1`（旧版 `== 2`）；`fmt == "annexb"`；`loop is True` |
| 尺寸 | `w/h` 为正偶数 |
| codec | 匹配 `^avc1\.[0-9A-F]{6}$`；`assets/h264/bg.bgz` 为 `avc1.4D401F` |
| 偏移表 | `offsets[0] == 0`、严格递增、`offsets[n-1] < payload_len` |
| AU 边界 | 每个 AU 首个 NAL 为 AUD(type 9)；首 AU 含 SPS(type 7) |
| 关键帧布局 | GOP 模式：含 IDR 的 AU 恰为 `0, gop, 2*gop, ...`，`0` 为 IDR；All-Intra：全部含 IDR |
| poster | 同目录 `<stem>.poster.webp` 存在、为合法 WebP、字节数等于统计 JSON 的 `poster_bytes` |
| 确定性 | 同参数重复转换字节一致（`+bitexact` + 固定 `-threads`） |
| 参数校验 | 奇数尺寸被拒绝（`even`） |

## 7. 打包器 CLI

```bash
python3 tools/bgzpack/python/pack_h264.py input.mp4 -o out/bg.bgz --height 540 --fps 15
python3 tools/bgzpack/python/pack_h264.py input.mp4 -o out/bg.bgz --all-intra --crf 28
```

参数：`--width` `--height` `--fps` `--crf` `--gop` `--all-intra` `--preset` `--start` `--duration` `--threads` `--poster-quality` `--no-poster` `--keep-h264`。

产物：`<out>.bgz`（magic `h264`、`manifest.v = 1`）与同目录 `<stem>.poster.webp`（`<stem>` 为输出文件名去扩展名；webp 帧包与 h264 帧包分目录存放，poster 命名与 webp 帧包一致）。stdout 打印 JSON 统计（`bytes/kb/poster_bytes/w/h/fps/frames/avg_au_bytes/codec/allIntra/gop/keyframes/h264_bytes/crf/seconds`）。

## 8. 已知约束

- 只在带 H.264 软解的 Chrome 上验证（Chrome 150，`--disable-gpu`，`hardwareAcceleration: 'prefer-software'`）；开源 Chromium（无 H.264）需按 `no-webcodecs`/`unsupported-codec` 回退到 webp 帧包或 poster。
- `allIntra=false` 的关键帧间隔固定为等距 `gop`；打包器会校验并拒绝不等距码流。
- 单文件整包加载，不实现流式/分片。

## 9. 版本历史

| 版本 | 变更 |
| --- | --- |
| 2.0 | 原名 BGZ2（v2）更名为「h264 帧包（v1）」：magic 由 `BGZ2` 改为 `h264`、`manifest.v` 由 `2` 改为 `1`（旧 `BGZ2`+v2 只读兼容）；扩展名统一 `.bgz`；成品移入 `assets/h264/`，poster 统一 `<stem>.poster.webp`；API `parseBgz2` → `parseBgzH264`（`parseBgz2` 保留为别名） |
