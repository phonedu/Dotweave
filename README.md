# 点织 Dotweave

**跨设备的像素画与逐帧动画编辑器**：手机、平板、电脑打开同一份可编辑工程，接着画、接着改。核心用 Rust 编写并编译为 WebAssembly，界面是零构建器的 Web/PWA。

Dotweave is a local-first, cross-device pixel art and frame-by-frame animation editor. It ships as a Progressive Web App, stores projects locally, and uses a self-contained `.pxproj` archive that round-trips losslessly.

## 适合谁 / 不适合谁

**适合：**

- 在 Windows 桌面作画、在 Android 手机/平板或 iPad 上随手改图的人。
- 需要图层、帧、Cel、标签、链接 Cel、调色板、洋葱皮与精灵表/GIF/APNG 导出的像素画和逐帧动画工作流。
- 想读源码、加工具、加导出格式、或把 Rust 核心嵌入自己壳层的开发者。

**不适合：**

- 团队协作、云资产管理、实时多人编辑。
- 非像素绘画（插画、照片、矢量、3D、视频）。
- 需要内置生成式模型、账号系统或云端后端的人。
- 当前不支持索引色、图层样式/剪贴蒙版、瓦片地图、PSD/Tiled 写回、`.aseprite` 写回。

## 功能一览

- **绘制**：铅笔、橡皮、填充（容差/连续/全图/合成取样）、空心直线/矩形/椭圆、取色、对称绘制、像素网格与参考图。
- **选区**：矩形/椭圆/套索/魔棒、加减交、全选/反选、移动/微移、翻转/旋转/手柄缩放、裁剪、应用内剪贴板。
- **画布与工程**：预设/自定义尺寸、9 宫格改尺寸、裁透明边、最近邻缩放、整文档翻转/旋转、复制工程、多文档标签、工程库首页。
- **图层**：图层组（最多 8 层）、可见/锁定/不透明度/重命名/颜色标签、六种混合模式、复制/解组/向下合并/整平、链接 Cel、图层缩略图。
- **动画**：最多 64 帧、时间轴图层×帧矩阵、逐帧时长、多选批量链接/断链/时长、标签与播放方向、洋葱皮、FPS 本地预览。
- **颜色**：HSV/RGB/HEX/Alpha、最近色、调色板增删改排、`.gpl` 导入导出、色板预设。
- **导出**：`.pxproj` 无损工程、PNG（1/2/4/8×）、GIF、APNG、精灵表 PNG+JSON、全部工程 ZIP 备份；可选作者档案、可见署名、元数据与透明背景追踪 ID。
- **外观**：跟随系统/深色/浅色/高对比主题、自定义主题、工作区/首页背景、右手/左手布局、移动端响应式。
- **存储与同步**：本机自动保存、恢复快照、冲突副本；可选 Gitee 当前工程同步。

## 快速开始

要求：Node.js 22、Rust 1.99.1（见 `rust-toolchain.toml`）、`wasm-pack`。

```bash
npm ci
npm run build:web   # wasm-pack → src/web/pkg（生成产物，不入库）
npm run serve:web   # https://<lan-ip>:8443/；--http 走 8123（无 Service Worker）

npm run check       # 静态/文档/隐私/UI/命令总线/同步/Rust 全部门禁
npm run test:e2e    # 会先 build:web，再跑无头浏览器验收
npm run check:full  # check + test:e2e
```

不需要后端或数据库；任何能托管静态文件的 HTTPS 站点都能部署（Service Worker 离线需要 HTTPS 或 localhost）。

## 目录

```text
.
├─ src/                    # Rust workspace + Web/PWA 壳
│  ├─ crates/
│  │  ├─ pixel-core        # 文档/命令总线/撤销/选区模型
│  │  ├─ pixel-ops         # 合成原语与组缓冲
│  │  ├─ pixel-render      # CPU 合成、PNG/GIF/APNG/精灵表编码
│  │  ├─ pixel-io          # .pxproj 容器、版本校验、限制、水印
│  │  ├─ pixel-tools       # 画笔/填充/选区工具算法
│  │  ├─ pixel-wasm        # 浏览器 Session 门面
│  │  └─ pixel-cli         # CLI 测试/工具入口
│  └─ web/                 # 原生 ES module Web/PWA 壳
├─ scripts/                # 门禁、浏览器验收、本地服务
├─ docs/                   # 公开文档（见 docs/README.md）
├─ .github/workflows/      # CI
├─ package.json            # 前端脚本与门禁入口
└─ LICENSE / NOTICE        # Apache-2.0
```

## 数据与备份

- 自动保存写入**当前浏览器的 IndexedDB**，换设备看不到；清除站点数据会删除本机记录。
- `.pxproj` 是唯一完整可继续编辑的跨设备备份；PNG/GIF/APNG/精灵表只用于交付，不能还原图层/帧结构。
- 可选 Gitee 同步只同步**当前工程**到用户自己的私有仓库，默认关闭；令牌存本机 localStorage、无加密。
- 详见 [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md) 与 [docs/RECOVERY.md](docs/RECOVERY.md)。

## 文档

- 用户：[上手指南](docs/USER-GUIDE.md) · [功能与概念](docs/FEATURES.md) · [数据与同步](docs/DATA-AND-SYNC.md) · [恢复与排障](docs/RECOVERY.md) · [已知限制](docs/LIMITS.md) · [FAQ](docs/FAQ.md)
- 开发者：[架构](docs/ARCHITECTURE.md) · [文件格式](docs/FORMAT.md) · [UI 系统](docs/UI-SYSTEM.md) · [测试与性能](docs/TESTING.md) · [扩展指南](docs/EXTENDING.md) · [发布](docs/RELEASING.md) · [贡献指南](CONTRIBUTING.md)
- 全部文档索引：[docs/README.md](docs/README.md)

## 维护状态

本仓库以**维护模式**开放：欢迎 bug 修复、安全问题和有明确需求的功能 PR；路线图见 [ROADMAP.md](ROADMAP.md)，不承诺排期。Issue/PR 使用中文或英文均可。

## 许可

Apache License 2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。Copyright 2026 phonedu。贡献通过 DCO（`git commit -s`），不要求 CLA，见 [CONTRIBUTING.md](CONTRIBUTING.md)。
