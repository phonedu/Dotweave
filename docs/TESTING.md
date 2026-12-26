# 测试与性能

## 门禁分层

`npm run check`（静态与单元门禁）：

- `check:docs`：公开文档存在性、相对链接与基本结构。
- `check:privacy`：扫描 git 追踪文件路径/内容与提交历史中的个人路径、设备/密钥等敏感模式；精确私密词表通过环境变量 `PIXWEFT_PRIVACY_EXTRA` 注入（JSON 数组 `[{re, why}]`）；无自豁免。
- `check:public-face`：禁止内部流程词、内部编号、私有文档路径、旧品牌/设备型号与代码注释中的过程日期。
- `check:web`：JS/CSS 语法、manifest/图标/主题色、Service Worker 资产清单、HTML 引用与新增模块登记。
- `check:desktop:static`：桌面壳配置/CSP/capability/文件命令桥接与目录选择/窗口标题静态检查（无编译）。
- `check:release`：打包目标（NSIS/deb/AppImage/APK）、许可/图标、`release.yml` 触发/权限/产物路径与 Android secrets、三段发布说明校验。
- `check:ui-doc`：`src/web/tokens.css` 的 `:root` 令牌与 `docs/UI-SYSTEM.md` 令牌清单一致，文档中出现的令牌都存在。
- `check:ui-raw`：组件/屏幕 CSS 不得直接写颜色/圆角字面量，只能引用 token（允许 `0`/`50%`）。
- `test:persistence`：自动保存协调器（节流、串行、代际守卫、快照、冲突副本、同步入队）、`.aseprite` 导入持久化与副本/文件夹导入持久化、无 DOM 导出策略与交付档案（预设、包名、README/LICENSE/manifest 字段与回退）、备份 ZIP 解析与文件夹导入过滤/帧解码单测（`scripts/save-coordinator.test.mjs`、`scripts/persistence.test.mjs`、`scripts/export-policy.test.mjs`、`scripts/delivery.test.mjs`、`scripts/backup.test.mjs`、`scripts/folder-import.test.mjs`、`scripts/project-copies.test.mjs`）。
- `test:release`：发布产物稳定别名规范化与重复防护单测（带版本名重命名为稳定别名、只允许稳定别名进入 `SHA256SUMS`、重复/未映射产物校验失败；`scripts/release-artifacts.test.mjs`）。
- `test:ai`：先构建 `pixel-ai`，再由 `scripts/pixel-ai-eval.mjs` 启动真实二进制通过 `POST /mcp` 跑 30 条离线评测（协议、25 个工具、diff/QA、事务原子性、撤销/重做哈希、首连/覆盖/批量确认）；通过率阈值 80%，当前 30/30。`cargo test -p pixel-ai` 另含 8 项真实二进制协议/安全/全流程集成测试。
- `test:sync`：同步核心、provider 与矩阵测试（三态决策/冲突 key/守卫、v2 多后端状态与旧单后端迁移、条件写冲突、后端切换保留基线与认领、旧 name-key 兼容；内存 provider/fake Gitee HTTP/fake GitHub Contents API/fake WebDAV 条件请求，以及首同步/双设备收敛与冲突/断网重试/删除守卫/切换后端去重矩阵；WebDAV provider 的 MKCOL、ETag 条件写、HEAD/GET、PROPFIND、DELETE 与凭据边界，WebDAV 仅桌面/Android 壳可用、网页/PWA 不可用的平台开关，以及原生传输 adapter 的请求白名单、URL/凭据校验、base64 编解码与 fake WebDAV 端到端）；`npm run check:desktop`/`cargo test -p pixel-desktop` 覆盖 Rust 传输命令的方法/URL/请求头/大小上限校验，以及本地 mock HTTP 的条件 PUT 往返与响应头/base64 映射。
- `test:themes`：主题规则单元测试（固定/可删除解析、元数据校验与展示、对比度门槛）。
- `test:theme-repo`：主题仓库客户端单元测试（id/url 白名单、索引解析、版本比较、拉取超时/大小/HTTP 错误、主题校验与对比度、预览 PNG 校验）。
- `check:commands`：web/wasm/cli 壳层不得绕过命令总线直接调用低层变更 API。
- `check:rust`：`cargo fmt --all -- --check`、`cargo clippy --workspace --exclude pixel-desktop --all-targets -- -D warnings`、`cargo build -p pixel-cli`、`cargo test --workspace --exclude pixel-desktop`、`cargo check -p pixel-wasm --target wasm32-unknown-unknown`。其中 `pixel-cli` 含单元测试与真实二进制 E2E（`inspect`/`export`/`qa`/`batch`/`schema`/`verify-watermark`、三预设精灵表与 padding/extrude/模板、47 条命令 schema 与单命令过滤、未知命令退出码、单 JSON、源文件只读、覆盖预检与退出码 `0/2/3/4/5/6`）。

`npm run check:desktop`（完整桌面门禁）：在静态检查之外运行 `cargo clippy -p pixel-desktop --all-targets -- -D warnings` 与 `cargo test -p pixel-desktop --lib`；需要 Windows WebView2 或 Linux webkit2gtk/GTK 开发库。

`npm run test:e2e`：先 `build:web`（wasm-pack → `src/web/pkg`），再由入口 `scripts/e2e.mjs` 用 Playwright 浏览器加载 `src/web` 按领域顺序运行端到端验收。共享静态服务/浏览器/路由 mock/夹具/页面 helper 与检查运行器在 `scripts/e2e/harness.mjs`，场景按领域拆在 `scripts/e2e/*.mjs`（编辑与导出、选择与工具、首页工程与同步、时间轴动画、图层、交互守卫、工具与设置、主题与背景、画布视图工具、元数据性能与移动端/离线）。当前包含 128 项检查（以脚本输出为准）。

`npm run check:full` = `check` + `test:e2e`。门禁红即停；未执行的门禁不得写成通过。

## 测试类型

| 层级 | 内容 | 位置 |
|---|---|---|
| 单元测试 | 文档模型、命令、撤销、选区、格式版本/上限、渲染、工具、同步（决策表/v2 状态迁移/冲突与守卫/fake provider；见 [SYNC.md](SYNC.md)）；`layer.merge_down`/`layer.flatten` 覆盖 wire id/版本钉住、直接 `Editor::dispatch` 合成与单步 undo/redo、失败不改哈希/revision，`pixel-wasm` 覆盖 Session 全语义与回滚 | `src/crates/*`、`scripts/*.test.mjs` |
| 回放测试 | 命令序列→文档哈希一致、撤销/重做一致性 | `pixel-core/tests/replay.rs` |
| 图像/Golden | 合成、混合模式、缩放、PNG/动画导出、精灵表（通用/Aseprite Hash/Array、padding/extrude、帧名模板与非法输入）、缩略图与局部脏区一致性 | `pixel-render`/`pixel-io`/`pixel-wasm` 测试 |
| 格式往返/畸形 | `.pxproj`/PNG 往返、未知字段/资源、截断/炸弹/路径穿越/超限拒绝 | `pixel-io`、`pixel-wasm`、e2e |
| CLI 批处理与 QA | `qa` 结构检查与逐帧透明统计、`batch` 单次导出 PNG 帧与精灵表（三预设/内边距/外扩/模板）、单个 JSON、输出 SHA-256、源文件不变、覆盖预检不落盘、错误码 `0/2/3/4/5/6` | `src/crates/pixel-cli/tests/cli.rs` |
| 命令 Schema | Draft 2020-12 覆盖 47 条命令与逐命令版本/必需参数/枚举/范围；合法/非法样例校验；`--command` 单命令过滤与 `$defs` 裁剪；未知命令退出 `3`；wasm 同源导出 | `pixel-core` schema 单测、`pixel-cli` 真实二进制 E2E、`cargo check -p pixel-wasm --target wasm32-unknown-unknown` |
| 本地 MCP | 回环启动与 25 工具列表；真实 `initialize`/`tools/list`/`tools/call`/`ping`/通知/错误路径；新建→画→读回→diff→撤销→导出全流程；事务原子性与 apply→undo 哈希一致；QA 与 CLI 同语义；token/Host/Origin/首连确认/请求体上限/覆盖与 9 命令批量二次确认；30 条离线评测 | `src/crates/pixel-ai/tests/mcp.rs`、`scripts/pixel-ai-eval.mjs` |
| 端到端 | 打开→画→保存→重开→导出→导入、双标签冲突、离线、主题/背景、导出、时间轴/图层/选区/画布/性能 | `scripts/e2e.mjs` + `scripts/e2e/harness.mjs` + `scripts/e2e/*.mjs` |
| 无 DOM 用例 | 保存协调器（节流、串行、代际守卫、快照、冲突副本、同步入队）、导出策略（文件名、帧/tag 范围、精灵表尺寸/内边距/预设默认与模板校验、追踪校验、四预设打包默认）、交付档案纯函数（包名、README/LICENSE/清单与缺失作者/许可回退）、`.aseprite` 导入持久化与副本导入 | `scripts/save-coordinator.test.mjs`、`scripts/export-policy.test.mjs`、`scripts/delivery.test.mjs`、`scripts/persistence.test.mjs`、`scripts/project-copies.test.mjs` |
| 性能 | 1024²×64 处理延迟/帧率/字节/内存 | e2e 性能步骤、`cargo test --release --test performance` |
| 发布产物 | NSIS/deb/AppImage/APK/DMG 打包、安装/卸载/启动、包元数据、签名与 SHA256SUMS、三段发布说明 | `npm run build:desktop`、`build:android`、macOS workflow（`workflow_dispatch` 产 arm64 DMG artifact）、`release:collect`、`release:notes`、`release:verify`、`check:release` |

- 精灵表引擎加载实测：Godot 4.7.2 用临时 GDScript 工程加载导出的 Aseprite JSON Hash + PNG，构造 `Texture2D`/`AtlasTexture`/`SpriteFrames` 并播放采样、核对内边距/外扩像素（实测脚本与截图不入库）；Godot 4.7.2 自带导入器不会自动把该 JSON 转为 `SpriteFrames`（只自动导入 PNG），未做 Godot 编辑器界面/插件导入验收；Unity 仅校验 Array JSON 字段与结构，未在 Unity 编辑器实测。
- `.pxproj` v10 标准样本库：`src/crates/pixel-io/tests/fixtures/pxproj/`（5 个有效样本覆盖最小工程、嵌套组/六混合模式/图层属性、多帧/标签方向/空帧、链接 Cel/负 offset/超画布 Cel、作者/背景/32 色调色板元数据/未知字段与 ZIP 资源；11 个畸形样本覆盖旧/新 schema、重复 JSON 键、缺失条目、路径穿越、非规范 Cel 路径、重复 layer id、截断容器）；`manifest.json` 记录 SHA-256/字节/期望结构/像素探针/错误断言，README 说明覆盖，生成/校验脚本 `node scripts/make-pxproj-fixtures.mjs [--verify]`，回归测试 `tests/pxproj_fixtures.rs`（结构/像素/语义往返/确定性重存/typed 错误）。
- `.aseprite` 只读导入夹具与验收：`src/crates/pixel-io/tests/fixtures/aseprite/`（自生成有效/畸形样本 + manifest）与 `real/`（11 个公开许可真实样本 + 许可文本 + 来源/SHA-256/结构 manifest，进公开 CI 兼容性回归）；`tests/aseprite_acceptance.rs` 逐样本核对结构/loss/像素探针/重复导入 hash 与 `.pxproj` 往返（28 自生成 + 11 公开真实）；设置 `PIXWEFT_ASEPRITE_PRIVATE_DIR` 可额外验收本地 30 个私有参考样本（不入公库、CI 不依赖）。验证命令 `node scripts/make-aseprite-fixtures.mjs --verify-real` / `--verify` 与 `cargo test -p pixel-io --test aseprite_acceptance`。**未与 Aseprite 应用做跨软件逐像素导出对照**；官方 Aseprite EULA 样本只在本地参考，不入公库。
- macOS 发布：`.github/workflows/macos-build.yml` 的 `workflow_dispatch` 在 `macos-15` 构建 `Pixweft_*_aarch64.dmg` artifact，校验 `.app` 为 arm64 且 ad-hoc `codesign` 通过、日志无 Apple 账号/证书/公证；`release.yml` 的 tag 流水线复用同一 job 并纳入 `SHA256SUMS`/Release。若 macOS runner 在约 15 分钟内拿不到而失败，Release job 仍会用 Windows/Linux/Android 产物发布，`release-notes.mjs --dist dist` 检测到缺少 DMG 时自动省略 macOS 安装段并标记「macOS 包本版本暂缓发布」。`check:release` 静态校验 `tauri.macos.conf.json`、workflow、无 Apple secrets 与下一版本发布说明的 macOS 提示。实体 Apple Silicon 首次启动/Gatekeeper 仍随每次发布人工验收（当前未做实体机验收）。
- 数据安全与导入导出的测试要求见 [DATA-SAFETY.md](DATA-SAFETY.md)「开发与测试要求」；至少覆盖：导入后删除/移动来源文件夹仍可打开、导入不覆盖已有工程、坏文件/超限/路径穿越不改变本机库、保存/导入落库失败有可见错误、备份 ZIP/文件夹导入的成功/跳过/失败清单、恢复前备份成功才继续、同步冲突副本/删除守卫/条件写/离线重试/双设备收敛，以及 `.pxproj` v10 往返与未知字段保留。同步矩阵测试基座见 [SYNC.md](SYNC.md)；新增数据安全能力必须先补失败测试，再改实现。
- 新功能/修复应附对应测试或 e2e 断言；改行为/格式/UI/数据安全同步文档。
- 写入协议、文件路径/格式、数据安全改动交付前让另一个 AI 或维护者只读复核（blocking / important / nit，最多两轮）。

## 1024²×64 性能预算

| 指标 | 预算 | 开发机实测范围 |
|---|---|---|
| 笔画每帧处理 p95（render_region + putImageData + draw） | ≤16 ms | Windows 2.7–3.7 ms；中端 Android Edge 6.4–6.5 ms；WSL Linux 2.9–4.4 ms |
| 滚轮/平移缩放每帧 p95 | ≤16 ms | Windows 0.6–0.7 ms；Android 4.7–5.3 ms；WSL Linux 1.6–1.8 ms |
| 连续交互帧率（rAF） | ≈60 fps | Windows 59.6–59.8；Android 60.4–60.8；Linux headless 59.9；WSLg GUI 软件合成约 33 fps（环境限制） |
| 单帧脏区传输 | ≤256 KiB | 80 B/帧 |
| 交互期渲染链路额外内存 | ≤8 MiB | Windows RSS +4 MB、JS heap +0.1 MB（不含工程像素本身） |
| 全帧合成（记录，不承诺 60 fps） | — | 0.4–1.1 s（仅首次/结构变化/切帧） |

测试文档为 1024×1024、64 层满画布填充；测量对象为 Web 显示链路：wasm 脏区回传 + 局部 `putImageData` + rAF 合并 + 全视图 draw。跨平台缺口见 [LIMITS.md](LIMITS.md)。

## 本地验证

```bash
npm run check
npm run test:e2e
cd src && cargo test -p pixel-core -p pixel-render --release --test performance -- --nocapture
```

性能数字随机器波动，文档按区间记录；e2e 阈值保持 p95 ≤16 ms 与传输/局部更新行为断言。
