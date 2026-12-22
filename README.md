<div align="center">

<img src="docs/assets/social-preview.png" alt="点织 Dotweave：跨设备像素画与逐帧动画编辑器" width="100%">

# 点织 Dotweave

**跨设备的像素画与逐帧动画编辑器**

[![License](https://img.shields.io/badge/license-MPL--2.0-3b82f6.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.1.10-56a8ff.svg)](https://github.com/phonedu/Dotweave/releases)
[![Rust + WASM](https://img.shields.io/badge/Rust-WASM-orange.svg)](https://www.rust-lang.org/)
[![Platforms](https://img.shields.io/badge/platforms-Web%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android-555.svg)](https://github.com/phonedu/Dotweave/releases)

本地优先、无账号、无后端、无遥测。核心用 Rust 编写并编译为 WebAssembly，同一份 `.pxproj` 可编辑工程可在 Web/PWA、Windows/Linux 桌面与 Android 上继续编辑。

<sub>Local-first, cross-device pixel art and frame-by-frame animation editor for Web/PWA, desktop and Android.</sub>

[下载最新版](https://github.com/phonedu/Dotweave/releases/latest) · [English](README.en.md) · [上手指南](docs/USER-GUIDE.md) · [功能与概念](docs/FEATURES.md) · [FAQ](docs/FAQ.md) · [支持项目](#支持项目)

</div>

## 预览

<p align="center">
  <img src="docs/assets/demo.gif" alt="Dotweave 绘制与逐帧动画演示" width="720">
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

## 功能亮点

- **像素绘制**：铅笔、橡皮、填充、取色、空心直线/矩形/椭圆、对称绘制、像素网格与参考图。
- **选区与变换**：矩形/椭圆/套索/魔棒、移动/微移、翻转/旋转/缩放、裁剪、应用内剪贴板。
- **图层与动画**：图层组、六种混合模式、链接 Cel、多帧时间轴、逐帧时长、标签与播放方向、洋葱皮、FPS 预览。
- **颜色与主题**：HSV/RGB/HEX/Alpha、调色板与 `.gpl` 导入导出、固定三主题（跟随系统/深色/浅色）+ 可删除的高对比/自定义主题与应用内默认拉取安装的[主题仓库](https://github.com/phonedu/Dotweave-themes)、工作区背景。
- **导入与导出**：`.pxproj` 无损工程、PNG、GIF、APNG、精灵表 PNG+JSON、全部工程 ZIP 备份；设置中可只读导入 `.aseprite`（新工程 + loss report）。
- **多端交付**：Web/PWA、Windows NSIS、Linux deb/AppImage、Android arm64 APK；三端共用同一 Rust/WASM 核心。
- **本地优先**：自动保存、恢复快照、冲突副本；可选 Gitee 当前工程同步，默认关闭。

不包含账号/云后端、实时协作、非像素绘画、索引色、图层样式、瓦片地图、PSD/Tiled 或 `.aseprite` 写回；完整边界见 [docs/LIMITS.md](docs/LIMITS.md)。

## 下载与安装

从 [GitHub Releases](https://github.com/phonedu/Dotweave/releases/latest) 获取对应平台的安装包、`SHA256SUMS` 与三段发布说明。下表是 `releases/latest/download/<文件名>` 固定直链（每个 Release 同时保留带版本号文件）：

| 平台 | 下载 | 说明 |
|---|---|---|
| Windows 10/11 x64 | [`Dotweave-windows-x64-setup.exe`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-windows-x64-setup.exe) | 未签名，currentUser 安装，内嵌 WebView2 bootstrapper |
| macOS 11+ Apple Silicon | [`Dotweave-macos-arm64.dmg`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-macos-arm64.dmg) | 仅 Apple Silicon（M 系列）；ad-hoc 签名、未公证，首次启动需 Gatekeeper 放行 |
| Linux x64 | [`Dotweave-linux-x64.deb`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-linux-x64.deb) / [`Dotweave-linux-x64.AppImage`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-linux-x64.AppImage) | 未签名；需要 WebKitGTK 4.1 / GTK3 |
| Android 7.0+ arm64 | [`Dotweave-android-arm64.apk`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-android-arm64.apk) | 自签 APK（v2），侧载安装，无应用商店包 |
| Web/PWA | 自托管静态站点 | 见下方「开发与贡献」；离线需要 HTTPS 或 localhost |

- **Windows / Linux / Android**：在 Releases 里按平台下载即可；Android 需要允许安装未知来源应用。
- **macOS**：仅支持 Apple Silicon（M 系列，macOS 11+），不提供 Intel/x86_64 或 universal 包。下载 `Dotweave-macos-arm64.dmg` 后拖入 Applications；应用为 ad-hoc 签名、未做 Apple 公证，首次打开若被 Gatekeeper 拦截：macOS 15+ 在「系统设置 → 隐私与安全性」点「仍要打开」；旧版可右键应用选「打开」；仍被拦时可在终端执行 `xattr -dr com.apple.quarantine /Applications/Dotweave.app`（每用户通常一次，更新后可能再次提示）。不提供应用商店包与自动更新；itch.io 页面使用同一 DMG，并注明仅 Apple Silicon、ad-hoc 未公证与上述 Gatekeeper 放行步骤。
- **iPad / iPhone**：使用 Web/PWA（需要自托管静态站点）。
- 桌面壳与 Android 壳不注册 Service Worker，前端资源随安装包内置，天然可离线；安装包签名与已知限制见 [docs/LIMITS.md](docs/LIMITS.md)。
- 第一次使用可以看 [上手指南](docs/USER-GUIDE.md)；数据位置、备份与跨设备见 [数据与同步](docs/DATA-AND-SYNC.md)。

## 数据与格式

- **`.pxproj`**：ZIP 容器，公开格式冻结在 `schemaVersion = 10`；图层、帧、Cel、标签、调色板、背景、作者字段与未知资源无损往返。详见 [docs/FORMAT.md](docs/FORMAT.md)。
- **本机数据**：自动保存写入当前浏览器或桌面/Android 壳各自的本地 IndexedDB，三者数据目录互不共享；清除站点/应用数据或卸载会删除该壳的本机记录。详见 [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md)。
- **备份**：唯一完整、可跨设备/跨壳继续编辑的备份是导出的 `.pxproj`；PNG/GIF/APNG/精灵表只用于交付，不能还原图层与帧结构。

## 文档

| 想了解 | 从这里开始 |
|---|---|
| 上手使用、功能概念与 FAQ | [上手指南](docs/USER-GUIDE.md) · [功能与概念](docs/FEATURES.md) · [FAQ](docs/FAQ.md) |
| 数据、备份、跨设备与恢复 | [数据与同步](docs/DATA-AND-SYNC.md) · [恢复与排障](docs/RECOVERY.md) · [已知限制](docs/LIMITS.md) |
| 架构、文件格式与界面系统 | [架构](docs/ARCHITECTURE.md) · [文件格式](docs/FORMAT.md) · [UI 系统](docs/UI-SYSTEM.md) |
| 主题仓库 | [Dotweave-themes](https://github.com/phonedu/Dotweave-themes)（打开设置外观页默认拉取安装；也可下载 `theme.json` 手动导入） |
| 开发、扩展、测试与发布 | [贡献指南](CONTRIBUTING.md) · [扩展指南](docs/EXTENDING.md) · [测试与性能](docs/TESTING.md) · [发布](docs/RELEASING.md) |
| 全部文档索引 | [docs/README.md](docs/README.md) |

## 开发与贡献

设计理念是「文档编辑一切皆命令」：GUI、快捷键、命令面板与未来的脚本/CLI/AI 共用一套命令面；当前文档编辑已落地命令总线，壳层动作与外部消费者仍在逐步接入。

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
npm run test:e2e         # 先 build:web，再跑 104 项无头浏览器验收
npm run check:full       # check + test:e2e
npm run check:desktop    # 桌面壳静态检查 + clippy + 单测
npm run build:desktop    # Windows NSIS / Linux deb+AppImage
npm run build:android    # Android arm64 自签 APK（需签名环境与 Android SDK/NDK）
```

不需要后端或数据库；任何能托管静态文件的 HTTPS 站点都能部署 Web/PWA。桌面/Android 的构建与签名细节见 [docs/RELEASING.md](docs/RELEASING.md)。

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

Dotweave 由个人维护。如果这个项目对你有帮助，可以通过爱发电支持持续开发：

[![支持 Dotweave](https://img.shields.io/badge/%E7%88%B1%E5%8F%91%E7%94%B5-%E6%94%AF%E6%8C%81%20Dotweave-946ce6.svg)](https://afdian.com/a/dotweave)

<p align="center">
  <a href="https://afdian.com/a/dotweave">
    <img src="docs/assets/afdian-qr.png" width="160" alt="爱发电二维码：https://afdian.com/a/dotweave">
  </a>
</p>

<p align="center">
  扫码或打开 <a href="https://afdian.com/a/dotweave">https://afdian.com/a/dotweave</a>
</p>

- 赞助不改变本项目的 MPL-2.0 许可，也不购买功能排期或路线图控制权；感谢每一份支持。

## 许可

Mozilla Public License 2.0（MPL-2.0），见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。Copyright 2026 phonedu。第三方组件许可见 [THIRD_PARTY.md](THIRD_PARTY.md)，项目来源说明见 [PROVENANCE.md](PROVENANCE.md)。

历史版本：v0.1.0–v0.1.9 曾以 Apache License 2.0 发布，既有副本继续适用其原许可；自本次变更起的新版本与 `main` 使用 MPL-2.0。
