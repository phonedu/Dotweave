# 更新日志

本文件记录用户可见变化。项目在公开首版前处于持续整备期，格式与行为可能有明确记录的调整。

## 0.1.1 — 2026-12-15

### 修复

- Android 启动图标改用 Dotweave 品牌图标，不再显示默认 Tauri 图标。
- Android 首页顶栏按状态栏安全区避让，不再与系统信息栏重合。
- 新建工程面板预览缩小（手机 64px / 桌面最大 88px），手机端不再自动聚焦输入框弹出键盘。
- 手机端设置关闭按钮移到左侧，子页返回按钮在左侧；支持系统返回、浏览器返回与左右边缘内滑逐层返回设置子页/设置/对话框/编辑器首页。

## 0.1.0 — 首次公开发布准备版

### 包含

- 跨设备像素编辑器：Web/PWA、Windows/Linux 桌面壳与 Android APK 共用同一 Rust/WASM 核心；绘制、填充、形状、取色、对称、网格/参考图。
- 选区（矩形/椭圆/套索/魔棒）、移动/微移、翻转/旋转/缩放、裁剪到选区、应用内剪贴板。
- 图层与图层组、六种混合模式、颜色标签、解组/向下合并/整平、链接 Cel、缩略图。
- 多帧时间轴、逐帧时长、标签与播放方向、洋葱皮、多选批量操作、FPS 预览。
- 调色板编辑、`.gpl` 导入导出、颜色面板与最近色。
- `.pxproj` 无损工程往返、PNG 导入与导出、GIF/APNG/精灵表导出、全部工程 ZIP 备份；公开格式 `schemaVersion 10` 冻结为 0.1.0 基线（规范条目路径、确定性字节；旧开发版 v1–v9 明确拒绝）。
- 作者档案、导出署名/元数据与透明背景追踪 ID（带明确失效边界）。
- 四主题（跟随系统/深色/浅色/高对比）、自定义主题编辑器、工作区/首页背景、左手模式、响应式桌面/移动布局。
- 当前浏览器/桌面壳/Android 壳各自 IndexedDB 自动保存/快照/冲突副本；可选 Gitee 当前工程同步。
- Rust 核心（`pixel-core`/`pixel-render`/`pixel-io`/`pixel-tools`/`pixel-wasm`/`pixel-cli`）与 Web/PWA 壳分离。
- 桌面壳（Tauri v2 `pixel-desktop`）：加载现有 Web 与 WASM core，原生打开/保存对话框与原子写盘，桌面不注册 Service Worker，CSP 与 capability 最小化。
- Android 壳与自签 APK：复用同一 Web/WASM core，原生文件选择与保存通过 SAF content URI + 两个自定义 IPC 命令，arm64 自签侧载、可覆盖升级。
- 发布流水线：Windows NSIS、Linux deb/AppImage、Android APK 打包，SHA256SUMS 校验，三段 Release Notes 与 tag 触发的 GitHub Actions 工作流。

### 已知限制

见 [docs/LIMITS.md](docs/LIMITS.md)。`.pxproj` 公开格式冻结在 v10；未来升版必须提供迁移与旧工程打开测试，接口在 1.0 前仍可能调整。
