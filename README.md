<div align="center">

<img src="docs/assets/social-preview.png" alt="Pixweft：跨设备像素画与逐帧动画编辑器" width="100%">

# Pixweft

**免费开源的跨设备像素画编辑器与逐帧动画软件**

同一份 `.pxproj` 工程在 Windows、Linux、macOS 与 Android 软件间接着改；官网只保留一个简化在线测试入口（非正式产品形态，不提供 PWA 服务）。支持只读导入 `.aseprite`；本地优先、无账号、无后端、无遥测，MPL-2.0 开源免费。

[![License](https://img.shields.io/badge/license-MPL--2.0-3b82f6.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.1.13-56a8ff.svg)](https://github.com/phonedu/Pixweft/releases)
[![Platforms](https://img.shields.io/badge/platforms-Web%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android-555.svg)](https://github.com/phonedu/Pixweft/releases)
[![Rust + WASM](https://img.shields.io/badge/core-Rust%20%2B%20WASM-orange.svg)](https://www.rust-lang.org/)

<sub>Open-source pixel art and frame-by-frame animation editor for Windows, Linux, macOS and Android. Local-first, no account, no backend, no telemetry.</sub>

<sub>原名 Dotweave（点织）；项目于 2026 年 12 月更名为 Pixweft，当前版本、文档与下载统一使用 Pixweft。</sub>

[官网测试入口](https://phonedu.github.io/Pixweft/app/) · [官网](https://phonedu.github.io/Pixweft/) · [像素画软件对比](https://phonedu.github.io/Pixweft/alternatives.html) · [下载最新版](https://github.com/phonedu/Pixweft/releases/latest) · [English](README.en.md) · [上手指南](docs/USER-GUIDE.md) · [功能与概念](docs/FEATURES.md) · [FAQ](docs/FAQ.md) · [支持项目](#支持项目)

</div>

## 为什么选 Pixweft

- **跨设备接着画**：电脑上起稿，手机接着补两笔；同一份 `.pxproj` 可在 Windows、Linux、macOS（Apple Silicon）和 Android 软件上继续编辑；官网另提供简化测试入口（非正式形态）。
- **像素画 + 逐帧动画的完整闭环**：铅笔/橡皮/填充/形状/对称与参考图、选区与变换、图层组与 6 种混合模式、链接 Cel、时间轴/标签/洋葱皮，导出 PNG、GIF、APNG 与精灵表 PNG+JSON。
- **免费开源、本地优先**：MPL-2.0，无账号、无云后端、无遥测；自动保存、恢复快照与冲突副本都在本机，工程数据默认不离开设备。
- **接得住别人的工程**：只读导入 `.aseprite`（新工程 + 损失报告），`.pxproj` 为公开冻结格式（`schemaVersion = 10`）并无损往返。

## 预览

<p align="center">
  <img src="docs/assets/demo.gif" alt="Pixweft 绘制与逐帧动画演示" width="720">
</p>

| 桌面编辑器 | 移动端 |
|---|---|
| ![桌面编辑器](docs/assets/screenshots/editor-desktop.png) | <img src="docs/assets/screenshots/editor-mobile.png" width="260" alt="移动端编辑器"> |

| 导出与署名 | 主题与外观 |
|---|---|
| ![导出对话框](docs/assets/screenshots/export-dialog.png) | ![主题与外观](docs/assets/screenshots/theme-settings.png) |

| 首页与工程库 | 新建工程 |
|---|---|
| ![首页与工程库](docs/assets/screenshots/home.png) | ![新建工程](docs/assets/screenshots/new-project.png) |

以上均为真实界面截图；示例工程为「星点小鸟」。

## 2 分钟上手

1. **下载或试玩**：从下方「下载与安装」按平台取安装包；想先看界面可打开[官网测试入口](https://phonedu.github.io/Pixweft/app/)（仅浏览器本机测试，非正式产品形态，不提供 PWA 服务）。
2. **新建或导入**：启动进入首页 → 新建工程（预设尺寸或自定义宽高），或到「设置 → 导入与存储」导入已有 `.pxproj`、PNG 或 `.aseprite`。
3. **开始画**：`B` 铅笔、`E` 橡皮、`G` 填充、`I` 取色；`Ctrl/Cmd+Z` 撤销；「更多 → 显示时间轴」展开逐帧动画。
4. **保存与带走**：自动保存只写当前设备的本地库；要跨设备或换壳，用「导出工程」得到 `.pxproj`，在另一处导入即可。

完整操作、快捷键与数据说明见 [上手指南](docs/USER-GUIDE.md)、[数据与同步](docs/DATA-AND-SYNC.md)。

## 下载与安装

从 [GitHub Releases](https://github.com/phonedu/Pixweft/releases/latest) 获取对应平台的安装包、`SHA256SUMS` 与发布说明。下表是 `releases/latest/download/<文件名>` 固定直链（只发布稳定别名，不重复上传带版本号文件）：

| 平台 | 下载 | 类型 |
|---|---|---|
| Windows 10/11 x64 | [`Pixweft-windows-x64-setup.exe`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-windows-x64-setup.exe) | 未签名安装包 |
| macOS 11+ Apple Silicon | [`Pixweft-macos-arm64.dmg`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-macos-arm64.dmg) | 仅 Apple Silicon |
| Linux x64 | [`Pixweft-linux-x64.deb`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-linux-x64.deb) / [`Pixweft-linux-x64.AppImage`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-linux-x64.AppImage) | deb / AppImage，未签名 |
| Android 7.0+ arm64 | [`Pixweft-android-arm64.apk`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-android-arm64.apk) | arm64，自签侧载 |

> 官网 `/app/` 只是简化在线测试入口（非正式产品形态）：工程只存当前浏览器本机，不承诺 PWA 安装、离线、同步或长期数据；正式使用请安装上表对应平台软件。

- **Windows**：运行 `Pixweft-windows-x64-setup.exe`，按当前用户安装、无需管理员权限。安装包未签名，SmartScreen 可能提示「Windows 已保护你的电脑」，选「更多信息 → 仍要运行」；Windows 11 Smart App Control 可能拦截未签名应用，必要时临时关闭。缺少 WebView2 时安装包会运行微软 WebView2 bootstrapper（需要联网）；离线安装请先装 WebView2 Runtime。
- **Linux**：`.deb` 用 `sudo apt install ./Pixweft-linux-x64.deb`（需要 `libwebkit2gtk-4.1-0` 与 GTK3，Ubuntu 22.04/24.04 仓库提供）；`.AppImage` 先 `chmod +x` 再运行，同样需要系统 `libwebkit2gtk-4.1-0`，无 FUSE 时安装 `libfuse2` 或加 `--appimage-extract-and-run`。
- **macOS**：仅支持 Apple Silicon（M 系列，macOS 11+），不提供 Intel/x86_64 或 universal 包。下载 `Pixweft-macos-arm64.dmg` 后拖入 Applications；应用为 ad-hoc 签名、未做 Apple 公证，首次打开若被 Gatekeeper 拦截：macOS 15+ 在「系统设置 → 隐私与安全性」点「仍要打开」；旧版可右键应用选「打开」；仍被拦时可在终端执行 `xattr -dr com.apple.quarantine /Applications/Pixweft.app`（每用户通常一次，更新后可能再次提示）。不提供应用商店包与自动更新。
- **Android**：APK 为自签（v2）、仅 arm64，不上架应用商店、无自动更新，升级需同 key 签名；卸载或清除应用数据会删除该壳本机工程，重要工程先导出 `.pxproj`。Android 保存走系统文件选择器（SAF 截断写入，非 POSIX 原子替换），保存失败可能留下部分文件，请保留上一份导出备份；系统 WebView 需保持可用（编辑器可离线）。
- **iPad / iPhone**：目前不提供 iOS/iPadOS 应用；官网 `/app/` 只是桌面端简化测试入口，不作为 iPad/iPhone 的正式移动端方案。
- 桌面壳与 Android 壳不注册 Service Worker，前端资源随安装包内置，天然可离线；安装包签名与已知限制见 [docs/LIMITS.md](docs/LIMITS.md)。
- **数据提醒**：工程只存在当前设备（桌面 WebView / Android WebView / 官网测试入口浏览器的 IndexedDB）；卸载、清除站点/应用数据或换设备前先导出 `.pxproj` 或全部工程备份 ZIP。桌面壳、Android 壳与官网测试入口互不共享本机工程库、主题/偏好与同步凭据。
- 第一次使用可以看 [上手指南](docs/USER-GUIDE.md)；数据位置、备份与跨设备见 [数据与同步](docs/DATA-AND-SYNC.md)。

## 和其他像素编辑器怎么选

| 项目 | 许可 / 价格 | 平台 | 和 Pixweft 的主要区别 |
|---|---|---|---|
| **Pixweft** | MPL-2.0，免费开源 | Windows、Linux、macOS（Apple Silicon）、Android | 手机/电脑共用同一份 `.pxproj`，本地优先、无账号；官网仅简化测试入口；可只读导入 `.aseprite`；功能集比成熟竞品精简（无索引色、瓦片地图、脚本；无头 CLI 仅源码构建） |
| [Aseprite](https://www.aseprite.org/) | 专有，$19.99 买断（源码可读） | Windows、macOS、Linux（无官方移动端/Web） | 功能覆盖广、生态成熟：索引色、瓦片地图、Lua 脚本、切片与扩展等；Pixweft 不替代其高级工作流，但能只读导入 `.aseprite` 起步 |
| [Pixelorama](https://pixelorama.org/) | MIT，免费开源 | Windows、Linux、macOS、Web（实验性 Android） | 功能更丰富（3D 图层、瓦片地图、着色器效果、扩展 API、关键帧时间线），桌面优先；Pixweft 更轻量，强调移动触控与跨端同一份工程 |
| [Piskel](https://www.piskelapp.com/) | Apache-2.0，免费开源 | Web、Windows、macOS、Linux（无移动端 App） | 定位轻量、功能较基础的像素画与动画入门工具；Pixweft 提供图层组/混合模式、链接 Cel、自定义主题、`.aseprite` 只读导入与移动端 |
| [Resprite](https://resprite.fengeon.com/) | 专有，付费（订阅/买断，含免费试用） | iOS/iPadOS、Android、桌面版（Steam） | 移动端功能丰富（滤镜、字体、拼豆图纸等）；Pixweft 免费开源，桌面 + Android 用同一份工程，本地优先 |

> 以上为截至 2026-12 的公开信息整理，功能与价格以各项目官网为准；Pixweft 的完整能力与边界见 [功能与概念](docs/FEATURES.md) 与 [已知限制](docs/LIMITS.md)。

## 功能亮点

- **像素绘制**：铅笔、橡皮、填充、取色、空心直线/矩形/椭圆、对称绘制、像素网格与参考图。
- **选区与变换**：矩形/椭圆/套索/魔棒、移动/微移、翻转/旋转/缩放、裁剪、应用内剪贴板。
- **图层与动画**：图层组、六种混合模式、链接 Cel、多帧时间轴、逐帧时长、标签与播放方向、洋葱皮、FPS 预览。
- **颜色与主题**：HSV/RGB/HEX/Alpha、调色板与 `.gpl` 导入导出、固定三主题（跟随系统/深色/浅色）+ 可删除的高对比/自定义主题与应用内默认拉取安装的[主题仓库](https://github.com/phonedu/Pixweft-themes)、工作区背景。
- **导入与导出**：`.pxproj` 无损工程、PNG、GIF、APNG、精灵表 PNG+JSON、全部工程 ZIP 备份；设置中可只读导入 `.aseprite`（新工程 + loss report）。
- **多端交付**：Windows NSIS、Linux deb/AppImage、macOS Apple Silicon DMG、Android arm64 APK；官网另保留简化在线测试入口；各端共用同一 Rust/WASM 核心。
- **本地优先**：自动保存、恢复快照、冲突副本；可选 Gitee/GitHub 工程库同步（桌面/Android 壳；官网测试入口不承诺正式同步），桌面/Android 壳另可选 WebDAV；默认关闭。

不包含账号/云后端、实时协作、非像素绘画、索引色、图层样式、瓦片地图、PSD/Tiled 或 `.aseprite` 写回；完整边界见 [docs/LIMITS.md](docs/LIMITS.md)。

## 数据与格式

- **`.pxproj`**：ZIP 容器，公开格式冻结在 `schemaVersion = 10`；图层、帧、Cel、标签、调色板、背景、作者字段与未知资源无损往返。详见 [docs/FORMAT.md](docs/FORMAT.md)。
- **本机数据**：自动保存写入当前桌面/Android 壳或官网测试入口浏览器的本地 IndexedDB，数据目录互不共享；清除站点/应用数据或卸载会删除该处本机记录。详见 [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md)。
- **备份**：单文件、可直接导入继续编辑的完整备份是导出的 `.pxproj`；全部工程备份 ZIP 可一次导出所有工程的 `.pxproj` 与 `backup.json`（v0.1.11 需解压后逐个导入 `.pxproj`）；PNG/GIF/APNG/精灵表只用于交付，不能还原图层与帧结构。

## 文档

| 想了解 | 从这里开始 |
|---|---|
| 上手使用、功能概念与 FAQ | [上手指南](docs/USER-GUIDE.md) · [功能与概念](docs/FEATURES.md) · [FAQ](docs/FAQ.md) |
| 数据、备份、跨设备与恢复 | [数据与同步](docs/DATA-AND-SYNC.md) · [恢复与排障](docs/RECOVERY.md) · [已知限制](docs/LIMITS.md) |
| 架构、文件格式与界面系统 | [架构](docs/ARCHITECTURE.md) · [文件格式](docs/FORMAT.md) · [UI 系统](docs/UI-SYSTEM.md) |
| 无头 CLI、命令 Schema 与 QA 批处理 | [CLI 契约](docs/CLI.md)（源码构建，不随安装包分发） |
| 本地 MCP 与工具调用 | [MCP 契约](docs/MCP.md)（`pixel-ai` 源码构建、仅回环、不随安装包分发） |
| 主题仓库 | [Pixweft-themes](https://github.com/phonedu/Pixweft-themes)（打开设置外观页默认拉取安装；也可下载 `theme.json` 手动导入） |
| 开发、扩展、测试与发布 | [贡献指南](CONTRIBUTING.md) · [扩展指南](docs/EXTENDING.md) · [测试与性能](docs/TESTING.md) · [发布](docs/RELEASING.md) |
| 全部文档索引 | [docs/README.md](docs/README.md) |

## 开发与贡献

设计理念是「文档编辑一切皆命令」：GUI、快捷键、命令面板与未来的脚本/CLI/AI 共用一套命令面；当前文档编辑已落地命令总线，壳层动作与外部消费者仍在逐步接入。核心用 Rust 编写并编译为 WebAssembly，三端共用。

### 快速开始

要求：Node.js 22、Rust 1.99.1（见 `rust-toolchain.toml`）、`wasm-pack`。

```bash
npm ci
npm run build:web        # wasm-pack → src/web/pkg（生成产物，不入库）
npm run serve:web        # 本地 HTTPS 服务；--http 走 8123（无 Service Worker）
```

构建桌面/Android 安装包与运行门禁：

```bash
npm run check            # 静态/文档/隐私/公开面/UI/命令总线/同步/Rust 全部门禁
npm run test:ai          # 本地 MCP 30 条离线评测（先构建 pixel-ai）
npm run test:e2e         # 先 build:web，再跑无头浏览器验收
npm run check:full       # check + test:e2e
npm run check:desktop    # 桌面壳静态检查 + clippy + 单测
npm run build:desktop    # Windows NSIS / Linux deb+AppImage
npm run build:android    # Android arm64 自签 APK（需签名环境与 Android SDK/NDK）
```

不需要后端或数据库；任何能托管静态文件的 HTTPS 站点都能部署官网测试入口/开发用 Web 壳；正式产品为桌面/Android 安装包，详见 [docs/RELEASING.md](docs/RELEASING.md)。

### 项目结构

```text
.
├─ src/                    # Rust workspace + Web 壳
│  ├─ crates/
│  │  ├─ pixel-core        # 文档/命令总线/撤销/选区模型
│  │  ├─ pixel-ops         # 合成原语与组缓冲
│  │  ├─ pixel-render      # CPU 合成、PNG/GIF/APNG/精灵表编码
│  │  ├─ pixel-io          # .pxproj 容器、版本校验、限制、水印
│  │  ├─ pixel-desktop     # Tauri v2 桌面/Android 壳（原生对话框与 SAF）
│  │  ├─ pixel-tools       # 画笔/填充/选区工具算法
│  │  ├─ pixel-wasm        # 浏览器/壳 Session 门面
│  │  ├─ pixel-qa          # CLI/MCP 共享只读 QA 报告
│  │  ├─ pixel-ai          # 本地回环 MCP 服务
│  │  └─ pixel-cli         # CLI 测试/工具入口
│  └─ web/                 # 原生 ES module Web 壳（三端共用）
├─ scripts/                # 门禁、浏览器验收、本地服务与发布脚本
├─ docs/                   # 公开文档与截图资源
├─ .github/workflows/      # CI 与 Release 流水线
├─ package.json            # 脚本与门禁入口
└─ LICENSE / NOTICE        # MPL-2.0
```

### 参与贡献

欢迎 bug 修复、安全问题和有明确需求的功能 PR；Issue/PR 使用中文或英文均可。

- 开发环境、门禁与提交约定见 [CONTRIBUTING.md](CONTRIBUTING.md)，路线图见 [ROADMAP.md](ROADMAP.md)。
- 安全漏洞请通过 GitHub Security Advisories 私密报告，不要公开利用细节或真实作品，见 [SECURITY.md](SECURITY.md)。
- 提交使用 DCO（`git commit -s`），不要求 CLA。
- 不要用真实作品做测试样本；使用临时目录或生成的样本工程。

## 支持项目

Pixweft 由个人维护。如果这个项目对你有帮助，可以通过爱发电支持持续开发：

[![支持 Pixweft](https://img.shields.io/badge/%E7%88%B1%E5%8F%91%E7%94%B5-%E6%94%AF%E6%8C%81%20Pixweft-946ce6.svg)](https://afdian.com/a/pixweft)

<p align="center">
  <a href="https://afdian.com/a/pixweft">
    <img src="docs/assets/afdian-qr.png" width="160" alt="爱发电二维码：https://afdian.com/a/pixweft">
  </a>
</p>

<p align="center">
  扫码或打开 <a href="https://afdian.com/a/pixweft">https://afdian.com/a/pixweft</a>
</p>

- 赞助不改变本项目的 MPL-2.0 许可，也不购买功能排期或路线图控制权；感谢每一份支持。

## 许可

Mozilla Public License 2.0（MPL-2.0），见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。Copyright 2026 phonedu。第三方组件许可见 [THIRD_PARTY.md](THIRD_PARTY.md)，项目来源说明见 [PROVENANCE.md](PROVENANCE.md)。
