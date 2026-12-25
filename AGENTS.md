# AGENTS.md — AI 协作入口

本文件面向在本仓库工作的 AI 编码代理与自动化工具。面向人类的贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，公开文档地图见 [docs/README.md](docs/README.md)。

## 项目速览

- **Pixweft**：本地优先的跨设备像素画与逐帧动画编辑器；Rust core + WebAssembly + 原生 ES module Web 壳 + Tauri v2 桌面/Android 壳。
- 无账号、无云后端、无遥测；许可 MPL-2.0。
- 代码与公开文档只在本仓库维护；行为、格式、UI 或门禁变化时，同一提交同步对应 `docs/` 文档。

## 先读

1. [CONTRIBUTING.md](CONTRIBUTING.md) — 环境、构建、门禁与提交约定。
2. [docs/README.md](docs/README.md) — 文档分类、单一事实源与维护规则。
3. 按领域阅读：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)、[docs/FORMAT.md](docs/FORMAT.md)、[docs/TESTING.md](docs/TESTING.md)、[docs/UI-SYSTEM.md](docs/UI-SYSTEM.md)、[docs/EXTENDING.md](docs/EXTENDING.md)、[docs/DATA-SAFETY.md](docs/DATA-SAFETY.md)、[docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md)、[docs/SYNC.md](docs/SYNC.md)、[docs/RELEASING.md](docs/RELEASING.md)、[SECURITY.md](SECURITY.md)。

## 常用命令

```bash
npm ci
npm run build:web     # 生成 src/web/pkg（不入库）
npm run check         # 文档/隐私/公开面/Web/UI/命令总线/同步/Rust 全部门禁
npm run test:e2e      # 浏览器验收（含 118 项检查）
npm run check:full    # check + test:e2e
npm run check:desktop # 桌面壳静态检查 + clippy + 单测
```

只改文档至少运行 `npm run check:docs`、`npm run check:privacy`、`npm run check:public-face`。

## 硬约束

- **单一真相源**：所有文档编辑走命令总线（`Editor::dispatch` / 对应命令）；Web 壳层、CLI、自动化工具不得绕过命令总线直接修改像素或图层。
- **格式冻结**：`.pxproj` 公开基线只接受 `schemaVersion = 10`；未知字段、背景色、层级结构和未知 ZIP 资源必须无损保留。升版必须同时提供迁移与旧工程打开测试；不擅自加字段。
- **先测试再实现**：修 bug 先写会失败的测试，再改最低层；数据安全、路径校验、ZIP/PNG 资源上限、原子写盘优先于新功能。
- **测试数据**：不提交真实作品、令牌、个人路径或设备信息；只用临时目录或自生成样本。
- **零构建 Web 壳**：不引入打包器、前端框架或状态管理库；新 Web 模块必须登记到 `src/web/sw.js` 的 `ASSETS`。
- **壳层版本**：改 `src/web` 文件时，同时递增 `src/web/state.js` 的 `BUILD`、`src/web/sw.js` 的 `CACHE` 与 `src/crates/pixel-desktop/tauri.conf.json` 的窗口标题。
- **许可与资源**：只使用已登记的开源依赖、字体与图标（见 [THIRD_PARTY.md](THIRD_PARTY.md)）；禁止来源不明、非商用或需单独授权的资源。
- **发布边界**：不重写已发布 tag、不删除已发布资产；发布、签名、改 tag 或任何对外动作须维护者明确授权。
- **提交**：小而聚焦、一次一个意图、路径限定；使用 DCO 签名（`git commit -s`）；未执行的门禁不得写成“通过”。

## 工作方式

- 先读后改，只做当前明确要求的事；扩大范围先说明。
- 改完运行相关门禁：Web/UI 改动跑 `check:web` 与相关 e2e；Rust 改动跑 `check:rust`；桌面改动跑 `check:desktop`；提交前尽量跑 `npm run check:full`。
- 涉及格式、路径、协议或数据安全的改动，交付前请另一只读视角检查（blocking / important / nit）。
- 本仓库文档自包含：不复制仓库外的计划、台账、历史或原始资料；注释写“为什么/约束”，不写外部流程信息、个人路径或过程记录。
- 不确定需求或发现文档与实现冲突时，先说明差异再动手；破坏性或对外动作先确认。
