# 体积实测与 Electron / 安装器 / Tauri(WebView2) 方案评估

> 实测日期：2026-12-18（v1.2 → v1.3 增量未改变体积量级），Windows 11 x64，Node 24.14，Electron 45.8.1，打包脚本 `scripts/build.py`。
> 所有数字为本机实测，非估算的会单独标注「估算」；v1.3 的实测数字以交付目录 `SHA256SUMS.txt` / `result.md` 为准。

## 一、v1.2 体积实测

| 产物 | 文件数 | 字节数 | 显示体积（MiB） | 说明 |
| --- | ---: | ---: | ---: | --- |
| Electron 45.8.1 原始 `node_modules/electron/dist` | — | — | 358 MB（`du` 估算） | 未裁剪 |
| v1.0 便携版（对照） | — | — | 314.7 MB | 仅裁剪语言包，含运行时污染的 config/state 等 |
| **v1.2 个人完整版** `dist/muse-desktop-widget` | 52 | 304,551,014 | **290.4 MiB（304.5 MB）** | 含经典形象包 4.4 MB + 中性占位包 + 个人图标；新增 v1.2 源码文件 |
| **v1.2 公开示例版** `dist/muse-desktop-widget_公开示例版` | 46 | 299,642,643 | **285.8 MiB（299.6 MB）** | 仅中性占位海报 + 中性图标 + 隔离自检报告，无任何个人素材（文件数已剔除运行期 debug.log） |
| 便携包 zip（Deflate level 6，v1.1 公开版实测参考） | — | 136,441,308 | **130.1 MiB（136.4 MB）** | 压缩率约 45.5%；v1.2 公开版 zip 实测大小见交付目录 SHA256SUMS 同级的 zip 文件 |

**v1.2 与 v1.1 体积基本持平（个人版 +0.1 MiB，公开版 -0.1 MiB）；相对 330 MB 目标低约 40 MiB（-12%）。**
主要构成（个人版）：`electron.exe` 251,023,360 B（含图标/版本信息）≈ 239.4 MiB；`resources.pak` 12.6 MiB；`icudtl.dat` 10.3 MiB；`LICENSES.chromium.html` 5.5 MiB；`vk_swiftshader.dll` 5.2 MiB；`d3dcompiler_47.dll` 4.5 MiB；`ffmpeg.dll` 3.0 MiB；两张 pak 1.4 MiB；其余运行库与源码/素材 < 5 MiB。

### 已做的裁剪

| 项 | 节省 | 风险/验证 |
| --- | ---: | --- |
| 语言包只保留 `zh-CN.pak`、`en-US.pak`（原 55 个） | ~47 MB | 界面固定中文，无影响 |
| 移除 `resources/default_app.asar` | ~1 MB | 不打包默认示例应用 |
| 移除 `dxcompiler.dll`（WebGPU/Dawn 着色器编译器） | 25.0 MB | 本应用只用 `<video>` + CSS 合成，不启用 WebGPU；v1.2 的 72 项单元测试、129 项 e2e 与打包冒烟（含四状态 mp4 播放、换装切换、庆祝动画）全部通过 |
| 不放入 `node_modules`、测试脚本、`docs` 之外的开发文件 | ~40 MB（原本也未交付） | — |

**刻意保留**（兼容性优先，合计约 15 MB）：`ffmpeg.dll`（H.264 解码）、`d3dcompiler_47.dll`（ANGLE D3D11 着色器）、`vk_swiftshader.dll` + `vulkan-1.dll`（无独显/远程桌面时的软件渲染回退）、`LICENSES.chromium.html`（合规）。
`electron.exe` 占 82%，进一步压缩只能动它或换运行时，见下。

### 为什么没做 UPX

UPX 压缩 `electron.exe` 预计可省 100 MB 左右（估算），但：① 杀毒软件/SmartScreen 误报率明显升高；② 每次启动需内存解压，冷启动更慢；③ V8 代码完整性/签名校验可能受影响。对一个每天常驻的小工具不划算，不采用。

## 二、继续用 Electron 时的分发形态对比

| 形态 | 分发体积（实测/估算） | 安装后磁盘 | 优点 | 缺点 |
| --- | --- | --- | --- | --- |
| 便携文件夹（当前交付） | 290.4 MiB（个人版） | 290.4 MiB | 绿色免安装、可直接复制、无需管理员权限 | 压缩包大；首次运行可能 SmartScreen |
| 便携 zip（Deflate 估算/实测） | 约 130 MiB | 解压后 285.8 MiB | 传输/网盘分享方便，解压即用 | 每次更新需重新下载整包 |
| Electron 安装器（NSIS/Squirrel） | 约 110–140 MB（估算，压缩算法类似 zip） | 同便携版 + 快捷方式 | 开始菜单/卸载/自动更新（需签名） | 需要代码签名与构建工具链；安装后磁盘不省；个人自用收益低 |
| Electron + `asar` 打包 | 与文件夹几乎相同 | 同左 | 启动略快、文件不易误改 | 对体积无实质帮助（仅减少小文件数量） |

**建议**：v1.x 保留「便携文件夹」作为主交付，另出一个 zip 方便同步/分享；等要公开发布或自动更新时再上 NSIS 安装器 + 代码签名（见 `docs/CODE_SIGNING.md`）。

## 三、Tauri 2 / WebView2 方案评估（未实施）

| 维度 | Electron 45（现状） | Tauri 2 + WebView2（Windows） |
| --- | --- | --- |
| 分发体积 | 290 MiB（裁剪后） | 约 5–15 MB 自身二进制（估算）；Win11 自带 WebView2 Runtime；Win10 需 Evergreen 引导（~2 MB 在线安装）或固定运行时（~130–180 MB） |
| 安装后磁盘 | ~290 MiB | ~10–20 MB（依赖系统 WebView2） |
| 运行内存 | 约 100–150 MB 起（Chromium 多进程） | 约 40–80 MB 起（共享系统 WebView2 进程模型，估算） |
| 渲染一致性 | 自带 Chromium，视频/自动播放/动画行为在每台机器完全一致 | 依赖本机 Edge WebView2 版本；H.264/HEVC 解码、自动播放策略、透明窗口合成随 Edge 更新可能变化 |
| 开发工作量 | 已完成（v1.2 72 项单元 + 129 项 e2e + 24 项打包冒烟） | Rust 重写主进程与全部 IPC：透明无边框窗口/置顶/贴边动画/托盘/全局快捷键/开机自启/Windows 通知/文件监听，需引入 tauri 插件并适配；**约 2–3 周**（保守估算） |
| 打包/维护 | `npm run pack` 一条命令，Node/Electron 版本成熟 | 需要 Rust 工具链 + MSVC Build Tools；两套运行时（Rust + 前端）维护 |
| 安全模型 | contextIsolation + preload 白名单 + CSP `connect-src 'none'` | 同样可收紧，但 WebView2 需自行处理自定义协议/权限 |

**结论**：v1.2 继续沿用 Electron 裁剪 + zip 分发，体积约 290 MiB（zip 约 130 MiB），目标（显著小于 330 MB）达成；**不建议在 v1.x 中途重写**。若后续把「安装包 < 30 MB、常驻内存更低」列为硬指标，再单独立项做 Tauri 2（或仅 Windows 的 WinUI 3 + WebView2）v2.0 原型，用现有 e2e 场景清单作为验收基线。

## 四、复现方式

```bash
npm ci
npm run pack          # dist/muse-desktop-widget（个人版，需个人素材）
npm run pack:public   # dist/muse-desktop-widget_公开示例版（公开版）
node scripts/smoke_pkg.mjs   # 验证交付目录干净、默认包、公开版隔离与抽屉、视频/额度/待办/状态落盘
# zip 实测（公开版）：用资源管理器「发送到压缩文件夹」或任意 zip 工具，Deflate level 6
```
