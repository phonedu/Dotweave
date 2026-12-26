# 贡献指南

感谢你愿意改进 Pixweft。这是一个本地优先的跨设备像素编辑器；欢迎 bug 修复、安全问题和范围明确的功能改动。路线图见 [ROADMAP.md](ROADMAP.md)，不承诺排期。

## 开发环境

- Node.js 22（CI 使用同版本）
- Rust 1.99.1（`rust-toolchain.toml` 已固定）
- `wasm-pack`（构建 `pixel-wasm` 到 `src/web/pkg`）
- 浏览器验收使用 Playwright Chromium：`npx playwright install --with-deps chromium`
- 可选：`cargo-deny`、`gitleaks` 用于依赖/密钥审计

## 构建与验证

```bash
npm ci

npm run build:web     # 生成 src/web/pkg（gitignored，不入库）
npm run check         # 文档 / 隐私 / 公开面 / web / UI / 命令总线 / 同步 / Rust 全部门禁
npm run test:e2e      # 会先 build:web，再跑浏览器验收
npm run check:full    # check + test:e2e

cd src
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all -- --check
```

单独跑 Rust 门禁：`npm run check:rust`。只改文档时至少跑 `npm run check:docs`、`npm run check:privacy`、`npm run check:public-face`。

### 各门禁做什么

| 命令 | 作用 |
|---|---|
| `check:docs` | 公开文档存在性、相对链接与基本结构 |
| `check:privacy` | 扫描全部追踪文件路径与内容（以及 git 历史）中的个人路径、设备/密钥等敏感模式；精确词表可通过环境变量注入，无自豁免 |
| `check:public-face` | 禁止内部流程词、内部编号、私有文档路径、旧品牌/设备型号与代码注释中的过程日期 |
| `check:web` | JS 语法、manifest/图标/主题色、Service Worker 资产清单、HTML 引用 |
| `check:ui-doc` / `check:ui-raw` | 令牌名单与 `tokens.css` 一致；CSS 不得写裸颜色/圆角字面量 |
| `test:sync` | 同步核心/状态/provider 单测（三态决策、迁移、冲突与后端切换；见 [docs/SYNC.md](docs/SYNC.md)） |
| `check:commands` | 壳层（web/wasm/cli）不得绕过命令总线直接改文档 |
| `check:rust` | `cargo fmt/clippy/build/test` + WASM target check |

改过 `src/web` 壳文件后，记得同时递增 `src/web/state.js` 的 `BUILD`、`src/web/sw.js` 的 `CACHE` 与 `src/crates/pixel-desktop/tauri.conf.json` 的窗口标题，避免用户继续运行旧缓存壳。

## 目录与职责

- `src/crates/`：Rust core、渲染、格式、工具、wasm 门面与 `pixel-desktop`（Tauri v2 桌面壳）。详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
- `src/web/`：原生 ES module Web/PWA 壳。新增模块要加入 `sw.js` 的 `ASSETS`，并通过 `check:web`。
- `docs/`：公开用户与开发文档。文档分类与维护规则见 [docs/README.md](docs/README.md)；行为/格式/UI/门禁变化时同一提交更新对应文档。
- `scripts/`：门禁、验收与本地服务。不要引入依赖真实作品数据的 fixture。
- 生成物 `src/web/pkg/`、`target/`、`node_modules/`、`dist/` 不入库。

## 如何继续开发

- 使用 AI 编码代理时先读 [AGENTS.md](AGENTS.md)；它汇总了硬约束、门禁与公开仓库边界。
- 先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/EXTENDING.md](docs/EXTENDING.md)；数据/格式改动先读 [docs/FORMAT.md](docs/FORMAT.md)；同步改动先读 [docs/SYNC.md](docs/SYNC.md)。
- 新命令必须走 `Edit` 枚举与 `Editor::dispatch`，并在 `pixel-core` 加回放/撤销测试；壳层只发命令。
- 修改 `.pxproj` schema 时必须明确版本策略（当前公开基线只接受 `schemaVersion = 10`，非当前版本明确拒绝；格式冻结后升版必须写迁移与旧工程打开测试），并更新 `docs/FORMAT.md`。
- 新 UI 面板/组件先使用 `tokens.css` 中的 token 与已有原语，遵守 [docs/UI-SYSTEM.md](docs/UI-SYSTEM.md)。
- 改行为先改测试（或先写失败测试），再改实现；完成后跑 `npm run check:full`。

## 代码与注释约定

- 注释解释**为什么 / 约束是什么**，不写内部编号、内部文档路径、过程日期或私有人名/设备名。
- 不新增来源不明、需单独授权、非商用或未登记的依赖/字体/图标；新增资源先登记到 [THIRD_PARTY.md](THIRD_PARTY.md)。
- 不提交真实作品、令牌、`.scratch/`、`src/web/pkg/` 或构建产物。
- 前端无打包器：`src/web/*.js` 是原生 ES module；不要引入构建期框架，除非有公开设计讨论。
- 图标只用登记的 Lucide（ISC）内联 SVG；字体只用系统字体栈，不打包字体文件。

## 提交流程

1. Fork → 建分支 → 小而聚焦的提交；一次提交一个意图。
2. 修复类改动尽量附测试或浏览器验收步骤；新增行为补 `scripts/e2e.mjs` 断言或 Rust 测试。
3. 提交信息写清“改了什么、为什么”；每个提交使用 DCO 签名：`git commit -s`（`Signed-off-by: Name <email>`）。
4. 不要求 CLA；提交贡献即表示按仓库 MPL-2.0 许可授权。
5. 桌面壳/Android 打包改动跑 `npm run check:desktop`；Android 需要 `ANDROID_KEYSTORE_PATH`/`ANDROID_KEY_PASSWORD`/`ANDROID_KEY_ALIAS` 本地签名环境（keystore 不入库）；发布前按 [docs/RELEASING.md](docs/RELEASING.md) 生成并校验 `SHA256SUMS` 与三段发布说明。
6. 开 PR 前在本地跑 `npm run check:full`；评审会关注数据安全、格式兼容、UI 令牌边界与测试覆盖。

## 安全与问题报告

- 安全问题请按 [SECURITY.md](SECURITY.md) 私密报告，不要开公开 Issue。
- Bug/功能建议走 GitHub Issues；功能建议先读 [ROADMAP.md](ROADMAP.md) 的「不做」清单。
- 语言：中文优先，英文也可。
