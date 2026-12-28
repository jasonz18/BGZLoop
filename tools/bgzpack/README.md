# bgzpack — BGZLoop 帧包转换器（Go 单文件 · CLI + 本地 UI）

把 `pack_h264.py` / `pack.py` 做成**一个可执行文件交付给客户**的跨平台工具：

- **CLI**：`bgzpack convert input.mp4 -o bg.bgz --height 540 --fps 15`
- **本地图形界面**：`bgzpack ui`（`bgzpack.exe` 双击即用）→ 浏览器打开 `http://127.0.0.1:17863/`，拖视频、选预设、看进度、**页内直接循环预览**、下载 `.bgz` 与 `poster.webp`
- 支持 `h264`（默认，体积最小）与 `webp`（兼容最广）两种帧包
- 纯 Go 标准库实现，**无第三方依赖、无 CGO**，可交叉编译到 macOS / Windows / Linux（amd64 + arm64）

## 为什么还要 ffmpeg？为什么这样分包？

- 纯 Go 没有成熟的 H.264 编码器（x264 只有 C 实现），WebP 编码同理。
- 因此 Go 负责：参数校验、调用 ffmpeg/ffprobe/cwebp、扫描 NAL、按 AUD 切访问单元、推导 `codec` 串、校验关键帧布局、写 `.bgz` 容器、生成 poster、进度上报、HTTP 服务、内嵌 UI。
- `bgzpack` 产物与 Python 版**逐字节一致**（同 ffmpeg/x264/cwebp 版本下），已有单测与脚本守护（见「验证」）。

## 目录

```
tools/bgzpack/
├── main.go                         # CLI：convert / inspect / unpack / doctor / ui / view / probe / version
├── view.html / view-video.html / probe.html  # 独立查看器、旧链接跳转壳与能力自检页（可双击）
├── python/                         # Python 参考实现：pack.py / pack_h264.py / pack_delta.py / unpack.py（逐字节对照基准）
├── internal/bgz/
│   ├── h264.go                     # 复刻 pack_h264.py（参数、切 AU、容器、poster）
│   ├── webp.go                     # 复刻 pack.py（ffmpeg 解帧 + 并行 cwebp）
│   ├── container.go                # .bgz 头/manifest/偏移表写出（字段顺序与数字写法对齐 Python）
│   ├── probe.go                    # ffprobe 探测
│   ├── inspect.go                  # 读取并校验任意 .bgz（h264/webp/旧 magic BGZ1·BGZ2）
│   ├── unpack.go                   # 复刻 unpack.py：导出逐帧 WebP + manifest.json（含 STORE zip 兼容）
│   └── *_test.go
├── internal/toolchain/
│   ├── toolchain.go                # 定位 ffmpeg/ffprobe/cwebp（环境变量 → 内嵌 → 同目录 → PATH）
│   └── bundle/                     # 可选：放内嵌二进制（见「方式 B」）
├── internal/server/
│   ├── server.go                   # 本地 HTTP API：上传、任务进度、下载、预览、/probe 自检、健康检查
│   ├── viewer.go                   # 独立查看器服务：/（查看器）、/probe（能力自检）、/file（自动加载）
│   └── web/                        # 内嵌 UI：index.html / view.html / probe.html / bg-video.js / bg-loop.js
└── scripts/
    ├── build_view.py               # 由 internal/server/web/{bg-loop.js,bg-video.js} 生成 view.html / probe.html / view-video.html
    ├── sync-web.sh                 # 把本目录的 view.html / probe.html 同步进 internal/server/web/（go:embed）
    ├── build-release.sh            # 交叉编译 6 平台 + 打 zip
    └── test.sh                     # go test + 与 Python 版逐字节对比 + 规范断言 + inspect
```

## 构建与运行

```bash
cd tools/bgzpack
go test ./...                                     # 单测
bash scripts/test.sh                              # 全量：单测 + 字节对比（h264×4 组 + webp）
go build -o bgzpack . && ./bgzpack doctor
bash scripts/build-release.sh                     # 产出 dist/ 下 6 平台 zip（约 3 MB/个）
```

```bash
# 与 python3 tools/bgzpack/python/pack_h264.py <input> -o <out> --height 540 --fps 15 完全等价
./bgzpack convert assets/src/bg.mp4 -o assets/h264/bg.bgz --height 540 --fps 15

./bgzpack convert input.mp4 -o out/bg.bgz --height 540 --fps 10 --codec webp --quality 70
./bgzpack inspect assets/h264/bg.bgz             # 校验结构，非 0 退出码表示有问题
./bgzpack unpack assets/webp/bg.bgz -o out/frames # 解出逐帧 WebP 与 manifest.json（--frame N 只取一帧）
./bgzpack doctor                                  # 检查三件套来源与版本（--json 可机读）
./bgzpack ui                                      # 本地界面；--port 0 随机端口、--no-open 不自动开浏览器
./bgzpack view assets/h264/bg.bgz                 # 独立查看器（默认 17864，可拖放任意 .bgz / 原片）
./bgzpack probe                                   # 终端能力自检（默认 17865，WebCodecs / H.264 / Worker）
```

### 独立查看器（`bgzpack view`）

与 `tools/bgzpack/view.html` **同源同功能**：页面已内嵌进二进制并同步为本目录的 `view.html`（双击也可直接打开，无需服务器），`probe.html` 为终端能力自检页。

- `bgzpack view [file.bgz|video.mp4] [--port 17864] [--no-open]`：仅监听 `127.0.0.1`，带文件参数时启动后自动加载；`/probe` 为能力自检页。
- 拖放任意 `.bgz` 按文件头 magic 自动分流 `webp`（`<bg-loop>`）或 `h264`（`<bg-video>` / WebCodecs），兼容旧 magic `BGZ1` / `BGZ2`；`.mp4/.webm` 等原片走浏览器原生 `<video>` 作画质对照。
- 支持暂停/继续、后备尺寸切换（视口像素 ↔ 素材分辨率）、换文件；帧包正文原样内联两份运行时，不依赖 npm 包或 Python。
- 来源：`scripts/build_view.py` 读取 `internal/server/web/{bg-loop.js,bg-video.js}`（由仓库根 `npm run build` 生成）生成 `view.html` / `probe.html`，并同时写入 `internal/server/web/` 供 `go:embed` 内嵌；修改查看器模板后重跑 `python3 tools/bgzpack/scripts/build_view.py`（即根目录 `npm run build:viewer`）再构建；`scripts/sync-web.sh` 作为发布前兜底同步。

### 终端能力自检（`bgzpack probe` / `/probe`）

与 `tools/bgzpack/probe.html` **同源同功能**：检测目标终端浏览器的 Chromium 版本、`VideoDecoder`、`Worker + OffscreenCanvas`、`createImageBitmap`、`isConfigSupported`（540p / 1080p H.264）、`<video>.canPlayType`，可拖入一个 `.bgz`（h264 帧包）做真实解码测试（先 Worker，失败再主线程），结果一键复制 JSON 给开发。

- `bgzpack probe [--port 17865] [--no-open]`：仅监听 `127.0.0.1`，直接打开 `http://127.0.0.1:17865/probe`；`bgzpack view` 的 `/probe`、`bgzpack ui` 的 `/probe` 以及 UI 顶部「终端能力自检 ↗」入口均指向同一内嵌页；也可双击本目录的 `probe.html` 离线使用。

参数与 `pack_h264.py` 一一对应：`--width --height --fps --crf --gop --all-intra --preset --start --duration --threads --poster-quality --no-poster --keep-h264`；`--codec webp` 时为 `pack.py` 的 `--quality --method --color-matrix --max-frames --keep-frames`。差异：`-o` 可省略（默认输出到输入同目录 `<stem>.bgz`），flag 与位置参数可任意顺序混写，进度显示在 stderr（TTY 才画），stdout 始终是 JSON 统计。

## 交付给客户的 3 种打包方式

工具按下列顺序找 `ffmpeg` / `ffprobe` / `cwebp`（命中即用）：

1. 环境变量 `BGZPACK_FFMPEG` / `BGZPACK_FFPROBE` / `BGZPACK_CWEBP`
2. **内嵌**（编译进 `bgzpack`，首次运行解包到系统缓存目录 `~/.cache/bgzpack/bin/…` 或 `~/Library/Caches/bgzpack/…`）
3. **同目录便携**：`<bgzpack 所在目录>/`、`bin/`、`tools/<os>_<arch>/` 下的同名程序
4. `PATH`

因此给客户有三种方案：

| 方案 | 做法 | 适合 |
| --- | --- | --- |
| **A. 便携 zip（推荐）** | 把目标平台的 `ffmpeg`、`ffprobe`（及可选 `cwebp`）放进 `tools/bgzpack/third_party/<os>_<arch>/`，再跑 `build-release.sh`；zip 里 `bgzpack` 与三件套平铺在一起，解压即用，不写系统目录 | 客户是普通用户，要求「下完就能用」；单包体积 = ffmpeg 体积 + 3 MB |
| **B. 单文件内嵌** | 把目标平台二进制放进 `internal/toolchain/bundle/<os>_<arch>/`（文件名必须是 `ffmpeg` / `ffprobe` / `cwebp`，Windows 加 `.exe`）再 `go build`；**每个平台构建前只放该平台的二进制**（`go:embed bundle/*` 会把当时存在的都编进去） | 要求一个文件发出去；首次启动稍慢（解包到缓存） |
| **C. 不随包** | 只发 3 MB 的 `bgzpack`，让客户自行 `brew install ffmpeg webp` / 装到 PATH | 客户已有环境 / 内部工具链 |

`third_party/` 与 `dist/` 已加 gitignore。Windows：`bgzpack.exe` 是控制台程序，双击会先起一个黑窗口（即本地服务，关掉窗口=退出工具），随后自动打开浏览器；若只想用 CLI 也直接带参数运行。macOS 对外分发建议 `codesign + notarytool`，Windows 建议签名或告知 SmartScreen「仍要运行」。

`cwebp` 缺失时：`--codec webp` 不可用、h264 的 poster 无法生成（`--no-poster` 可跳过；UI 在 cwebp 缺失时会自动按不生成 poster 处理）。

## UI 功能（`bgzpack ui`）

- 仅监听 `127.0.0.1`，端口默认 `17863`，被占用自动顺延；`Ctrl+C` 退出并清理临时目录
- 左侧：拖放/选择视频 →（自动探测源分辨率/帧率/时长）→ 预设（按源自适应，见下表）→ 负载（H.264 / WebP）→ 精细参数（高度、帧率、CRF 或质量、GOP、x264 preset、起始、时长、All-Intra、不要 poster）
- 预设规则（**永不放大画面**：输出高度 ≤ 源高度；帧率取档位上限与源帧率较小值）：

| 预设 | 输出高度 | 帧率 | H.264 CRF / WebP 质量 | 例：1920×1080·25fps | 例：640×360·30fps | 例：540×960·30fps |
| --- | --- | --- | --- | --- | --- | --- |
| 体积优先 | min(源高, 360) | ≤10 | 26 / 68 | 360p·10fps | 360p·10fps | 360p·10fps |
| 推荐 | min(源高, 540) | ≤15 | 23 / 72 | 540p·15fps | 360p·15fps | 540p·15fps |
| 画质优先 | min(源高, 1080) | ≤24 | 19 / 78 | 1080p·24fps | 360p·24fps | 960p·24fps |

  预设按钮上的小字与提示行会实时显示适配结果（如「已按源视频 640×360 · 30fps 适配」）；手动改过参数后切文件不会被覆盖，只更新按钮标签。探测失败（GIF / 损坏文件）按 1080p·30fps 源保守估算。
- 右侧：阶段进度条（探测 → 编码 → 封装 → 海报）、统计卡片（体积/分辨率/帧数/关键帧/编码串/耗时）、`.bgz` 与 `poster.webp` 下载、**内嵌 `<bg-video>` / `<bg-loop>` 实时循环预览**、**全屏预览**（结果区「⛶ 全屏预览」按钮 / 预览右上角「⛶ 全屏」/ 双击预览区进入；全屏铺满整屏并按 `cover` 裁切、`ResizeObserver` 自动 resize 继续播放，左下角显示文件名·分辨率·帧数·帧率，右上角「✕ 退出全屏」/ Esc / 双击退出；预览失败回退的 poster 同样可全屏看）
- 顶部工具链状态灯：ffmpeg / cwebp 版本或缺失，以及「终端能力自检 ↗」入口（打开 `/probe` 检测目标浏览器能力）
- 支持中文文件名（输出名安全化，如 `循环 背景.mp4` → `循环-背景.bgz`）

API（供自动化）：`GET /api/health`、`GET /probe`（终端能力自检页）、`POST /api/probe`（multipart `file` → `{width,height,fps,duration}`，临时文件用完即删）、`POST /api/convert`（multipart：`file` + 参数）、`GET /api/jobs/{id}`、`GET /api/jobs/{id}/download?kind=bgz|poster`、`GET /api/jobs/{id}/preview`。

## 为什么 UI 用「本地 HTTP + 浏览器」而不是 Wails / Fyne

| 方案 | 交叉编译 | 体积/依赖 | 备注 |
| --- | --- | --- | --- |
| **本地 HTTP + 内嵌 HTML（已采用）** | `CGO_ENABLED=0` 直接编 6 平台 | ~3 MB，零系统依赖 | 预览本来就必须是 Chrome（WebCodecs H.264），用浏览器打开正好同源；UI 直接复用项目自带播放器 |
| Wails | 需各平台 WebView 绑定，macOS 要 Xcode、Windows 要 WebView2 | 中等 | 需要真实图形环境，CI 构建复杂 |
| Fyne / Gio | CGO + 平台图形库，交叉编译要交叉工具链 | 大（10–30 MB） | 自绘控件，做视频预览还要自己嵌解码；无 WebCodecs |

## 验证（本机 macOS x86_64，ffmpeg 8.1.1 / cwebp 1.6.0）

- `scripts/test.sh` 全绿：h264 四组参数（默认 / `--all-intra` / 非整除尾 GOP `--gop 4` / 片段+`--preset medium --threads 2`）的 `.bgz` 与 poster 和 `pack_h264.py` **SHA-256 完全一致**；webp 组与 `pack.py` 也一致；`assets/h264/*.bgz`、`assets/webp/bg.bgz` 全部通过 `inspect` 与 `tests/test_h264_spec.py` 的 `assert_h264`。
- 默认档 `bg.mp4 --height 540 --fps 15`：`bytes=3904007, frames=194, codec=avc1.4D401F`，与仓库成品 `assets/h264/bg.bgz` 同哈希 `a0b97904…`。
- 便携模式：清空 `PATH` 只留 `/usr/bin:/bin`，仅靠同目录 ffmpeg/ffprobe/cwebp 可完成转换（`doctor` 显示来源 `local`）。
- 内嵌模式：内嵌桩程序被解包到 `~/Library/Caches/bgzpack/bin/darwin_amd64/` 并执行，`doctor` 显示来源 `bundled`。
- UI：Chrome headless 实测 h264 与 webp 两条链路（上传 → 进度 → 结果 → `<bg-video>` / `<bg-loop>` 预览出图 → 下载文件哈希与 CLI 一致），无 console 错误；预览运动性用对预览区隔 0.8s 连拍三帧哈希互不相同验证（h264 / webp 均 MOVING）；模拟 `bgvideo:error(unsupported-codec)` 时回退到 poster + 提示；`go test ./...` 通过。
- 全屏预览（Chrome headless，CDP 真实鼠标事件）：点「全屏预览」后 `document.fullscreenElement === #stage`，stage/preview 均 1440×1000 铺满视口（`maxHeight: none`）、全屏内隔 0.8s 两帧哈希不同（仍在播放）、退出按钮与信息条可见；点「退出全屏」/ 双击 / Esc 三种进出方式均生效，退出后恢复 640×340；无 console 错误。webp 帧包（`<bg-loop>`）同样验证通过（全屏 1440×1000、HOME 帧哈希差异 → 仍在播放、退出/双击/Esc 全部生效）。
- 预设自适应：实测 1920×1080·25fps（demo2）→ 360p·10 / 540p·15 / 1080p·24；640×360·30fps → 360p·10 / 360p·15 / 360p·24；540×960·30fps（竖屏）→ 360p·10 / 540p·15 / 960p·24；三组均无放大（输出高 ≤ 源高）、按钮标签与实际写入的 height/fps/CRF/GOP 一致；自定义高度切文件后保持 `custom` 且标签跟着新源更新；360p 源按画质档实际转出 `640×360 / 24fps / CRF 19`（36 帧 1.5s）。

## 已知差异 / 注意

- `--codec webp` 的 stdout 统计不含 `pack.py` 的 `loop_seam`（需要 PIL 计算首尾帧差）；其余字段一致。
- `unpack` 导出的逐帧 WebP 与 `manifest.json` 和 `tools/bgzpack/python/unpack.py` 逐字节一致（含 STORE zip 兼容），但不含 `--sheet` 缩略图拼图与 `mc_delta` 差分重建（这两项依赖 Pillow/numpy，仅源码侧 Python 版提供）。
- 字节一致性依赖**相同版本的 ffmpeg/x264/cwebp**；换版本后编码码流可能不同（规格仍兼容），这是 x264 本身的性质，Python 版同理。
- 服务端 `summary.output` 是任务临时目录下的绝对路径（仅元信息，UI 不展示）。
- 更新播放器脚本后运行 `scripts/sync-web.sh` 重新同步 `internal/server/web/` 再构建。
- **预览元素不能写 `paused` 属性**：`<bg-video>` / `<bg-loop>` 以 `hasAttribute('paused')` 判暂停，`paused="false"` 仍会被当作暂停、预览定格首帧（`TestPreviewDoesNotSetPausedAttribute` 守护）。预览失败（Safari / 开源 Chromium 无 H.264 解码）时 UI 监听 `bgvideo:error` / `bgloop:error`，改为显示首帧 poster 与原因提示。
