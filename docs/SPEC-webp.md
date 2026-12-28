# webp 帧包规范（v1，magic `webp`）

webp 帧包是 BGZLoop 项目定义的**背景动画帧包**格式（旧称 BGZ1）：把一段视频按帧解码为独立的 WebP 静帧，顺序拼装进一个单文件 `.bgz`，附带帧偏移索引与播放清单。

> `.bgz` 是本项目自定义容器，**不是 gzip / bgzip / tar.gz**，不能用 gzip 或系统归档工具解压。解包请用 `tools/bgzpack/python/unpack.py`。
>
> **与 h264 帧包的关系**：所有帧包共用扩展名 `.bgz` 与同一套容器骨架，第 0~3 字节 magic 标明负载 codec —— `webp`（本规范，逐帧 WebP）或 `h264`（`docs/SPEC-h264.md`，H.264 Annex-B 访问单元）。运行时先看 magic 再选解析器，不需要读 manifest 就能分流；以后新增 codec 只需新增一个 magic 取值与对应运行时。
>
> **兼容性**：v2.0 起写出的 magic 为 `webp`；旧版 magic `BGZ1` 仍被所有读取端（`parseBgz` / `<bg-loop>` / `unpack.py` / 统一查看器）接受，但不再写出。

## 1. 设计目标

- **无音频、无媒体时钟**：播放节奏完全由宿主页面按墙钟计算，避免无头 CPU 渲染下的音画不同步。
- **随机访问单帧**：每帧都是独立关键帧（WebP 静帧），不需要解码前序帧；可流式预解码、可跳过、可丢弃。
- **零编解码器依赖**：只依赖 WebP 静帧解码（所有 Chromium 构建都支持，包括不含 H.264 的 Playwright Chromium）。
- **极简结构**：单端顺序读取，偏移表直接给出帧边界，解析器不足 40 行。

## 2. 文件布局

所有多字节整数均为**小端序（little-endian）**。

```
偏移          长度            字段          说明
0             4              magic         ASCII "webp" = 0x77 0x65 0x62 0x70（旧版 "BGZ1" = 0x42 0x47 0x5A 0x31，只读兼容）
4             4              manifest_len  u32，manifest 的 UTF-8 字节长度 M
8             M              manifest      JSON 对象（见 §3）
8+M           4*n            offsets       u32[n]，第 i 帧相对 payload 起点的偏移
8+M+4*n       payload_len    payload       n 张 WebP 静帧顺序拼接
```

- `payload_len = file_size - (8 + M + 4*n)`
- 第 `i` 帧字节区间：`[base + offsets[i], base + end)`，其中 `base = 8 + M + 4*n`，`end = (i+1 < n) ? offsets[i+1] : payload_len`。
- `offsets[0]` 必须为 `0`；`offsets` 严格递增；`offsets[n-1] < payload_len`。
- 无尾部校验和、无压缩层：每帧 WebP 自身已是压缩数据，额外 deflate 不划算且会破坏零拷贝切片。
- magic 是 4 个 ASCII 小写字母 `webp`，与 `h264` 帧包（`docs/SPEC-h264.md`）的容器骨架字节布局完全一致，仅 magic（以及 manifest 字段集合、payload 语义）不同。

## 3. manifest 字段

示例：

```json
{"v":1,"w":960,"h":540,"fps":10,"n":129,"codec":"webp","q":70,"loop":true,"dur":12.9}
```

| 字段 | 类型 | 必需 | 说明 |
| --- | --- | --- | --- |
| `v` | integer | 是 | 本 codec 容器的规范版本，固定 `1`（magic 已标明 codec，`v` 只表示该 codec 容器的布局版本） |
| `w` | integer | 是 | 单帧宽度（像素，>0） |
| `h` | integer | 是 | 单帧高度（像素，>0） |
| `fps` | number | 条件必需 | 恒定帧率（>0）；使用 `durations` 时可省略或仅作参考 |
| `n` | integer | 是 | 帧数，必须等于 `offsets` 数组长度 |
| `codec` | string | 是 | 当前仅 `"webp"`；解析器据此设置 Blob MIME |
| `q` | integer | 否 | 转换时 WebP 质量（0–100），仅元信息 |
| `loop` | boolean | 否 | 是否无限循环，默认 `true`；v1 运行时只实现循环播放 |
| `dur` | number | 否 | 总时长（秒），元信息 |
| `durations` | number[] | 否 | 变帧率：第 i 帧持续毫秒数，长度必须等于 `n`；存在时优先于 `fps` |
| `poster` | string | 否 | 首帧静图文件名（约定 `<stem>.poster.webp`），仅元信息 |

**前向兼容规则**：解析器必须忽略未知字段；主版本号 `v` 变化时允许新增段，v1 解析器应拒绝 `v != 1` 并给出明确错误。

## 4. 帧数据

- 每帧是**完整、独立可解码的 WebP 文件**：`RIFF` + u32(size) + `WEBP` + chunk(s)，且 `size + 8 == 帧长度`。
- 帧必须是**全关键帧**（帧间不依赖），不允许 WebP 动画的 delta/blending 特性。
- 帧尺寸应等于 `w × h`；解码结果应为 RGBA/RGB 位图。
- 帧内容允许有损压缩（推荐 q=70–72）；背景类素材 q70 与源帧 PSNR 通常 > 40 dB。

## 5. 播放与循环规则（运行时语义）

1. **时钟**：`t = (now - t0) * speed + offset`（毫秒）。页面隐藏（`visibilitychange` → `document.hidden`）时自动停表：暂停 `rAF/定时器`、冻结时间轴，回到前台从原位置接着播（不跳帧、不追帧）；用户手动 `pause()` 与后台停表相互独立。另外若单拍 tick 间隔超过 64ms（环境不派发 `visibilitychange`、系统休眠、主线程长阻塞），该空白不计入时间轴、只按一个名义 tick（16ms）推进，避免跨轮跳帧触发 `resetTo` 风暴。
2. **帧号**：
   - 恒定帧率：`idx = floor((t mod (n * 1000/fps)) / (1000/fps))`。
   - 变帧率：以 `durations` 前缀和 `starts` 计算 `tt = t mod starts[n]`，二分查找 `starts[idx] <= tt < starts[idx+1]`。
3. **不重复绘制**：`idx === lastDrawnIdx` 时跳过，无需新的合成提交。
4. **预解码窗口**：维护 `[idx, idx + ahead)` 的环形缓冲（默认 `ahead = 6`），异步调用 `createImageBitmap(frameBlob(i))`；滑出窗口的 `ImageBitmap` 必须立即 `close()`。
5. **丢帧策略**：目标帧未就绪时**保持上一帧**，记录 `missed++`，绝不在渲染回调里 `await`；若 `idx` 与 `lastDrawnIdx` 的循环距离大于 `ahead + 2`，判定时间跳变，清空缓冲并重建窗口（`resets++`）。
6. **循环**：`loop = true` 时按模自然回绕；回绕时窗口按环形距离计算，缓存帧可直接复用。
7. **坏帧容错**：首帧解码失败时顺延取下一帧作为起始；播放中个别帧解码失败记入 `_bad` 并跳过，不反复重试。

## 6. 校验清单

`tests/test_spec.py` 与 `tests/test_demo.mjs` 覆盖以下判据（含旧 magic `BGZ1` 的读取兼容用例）：

| 检查项 | 判据 |
| --- | --- |
| magic | 前 4 字节为 `webp`（读取端兼容旧版 `BGZ1`） |
| manifest | 合法 UTF-8 JSON，`v == 1`，必需字段齐全且取值合法 |
| 偏移表 | 长度 `n`，`offs[0] == 0`，严格递增，落在 payload 内 |
| 帧完整性 | 每帧 RIFF/WEBP 头合法且 RIFF 长度等于帧长 |
| manifest/负载一致 | `n == 帧数`，`w/h` 与实际解码尺寸一致 |
| poster 一致 | `*.poster.webp` 与第 0 帧字节完全相同 |
| 确定性 | 相同输入与参数重复转换得到完全相同的 `.bgz` 字节 |
| 循环接缝 | 首尾帧平均亮度差与相邻帧差之比（`pack.py` 输出诊断） |
| 运行时行为 | 循环播放、暂停/恢复、切换后备尺寸、坏帧跳过、无未捕获异常 |

## 7. 与 STORE zip 变体的关系

与 `.bgz` 等价的**标准 zip（STORE，无 deflate）**变体（兼容旧版 research 资产使用的 `frames/width/height` 命名）：

```
manifest.json      # 与 BGZ 等价的清单（旧版资产使用 frames/width/height 命名）
f0000.webp
f0001.webp
...
```

`tools/bgzpack/python/unpack.py` 同时支持 webp 帧包（含旧 magic `BGZ1`）与 STORE zip；它把旧版 `frames/width/height` 归一化为 `n/w/h`。zip 体积仅比 BGZ 多约 2 KB，优点是可用系统归档工具直接打开；BGZ 的优点是单文件、偏移表零拷贝切片、一次 `fetch` 完成。

## 8. 资源预算与示例

- 运行时内存（解码位图）：`(ahead + 2) × w × h × 4` 字节。960×540 / ahead=6 ≈ 16.6 MB；640×360 ≈ 7.4 MB。
- 网络/磁盘体积：约 `n × 每帧 WebP 大小`，与画面复杂度相关。同素材示例：
  - `assets/webp/bg.bgz`：960×540 / 10fps / 129 帧 / 5.08 MB（复杂粒子光球）
  - `assets/webp/demo2.bgz`：960×540 / 10fps / 200 帧 / 0.86 MB（平滑渐变波纹）
- 推荐帧率取整除 30 的值（15 或 10），以匹配 30fps 输出捕获节奏。

## 9. 版本历史

| 版本 | 变更 |
| --- | --- |
| 2.0 | magic 由 `BGZ1` 改为语义化的 `webp`（旧 magic 只读兼容）；扩展名统一 `.bgz`；成品移入 `assets/webp/`，poster 统一 `<stem>.poster.webp` |
| 1.0 | 初始规范：BGZ1 单文件容器、manifest、u32 偏移表、独立 WebP 静帧、可选 `durations` 变帧率 |
