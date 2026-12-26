# 扩展指南：继续开发 Pixweft

本页给出常见改动的落地路径与必做检查。架构背景见 [ARCHITECTURE.md](ARCHITECTURE.md)，格式见 [FORMAT.md](FORMAT.md)，门禁见 [TESTING.md](TESTING.md)。

## 1. 新增/修改一条编辑命令

位置：`src/crates/pixel-core/src/edit.rs`（`Edit` 枚举、序列化 id、版本表）与 `command.rs`/`editor.rs`（校验/apply/revert）。

1. 在 `Edit` 加变体，确定 `domain.action` id 与参数结构（serde）。
2. 在 `Edit::IDS`、`COMMAND_VERSIONS` 登记 id 与版本；已有 id 的语义变化必须升版本，旧版本请求按兼容路径处理或返回 `unsupported_version`。
3. 实现校验、正向 apply 与反向 revert；失败/无变化不得改文档、不得产生空撤销步。复合命令可返回 `Inverse::DocumentReplaced` 做整文档快照撤销，并在任一步失败时 `restore_snapshot` 回滚；需要合成像素时复用 `pixel_core::composite`（`compose_layers`/`compose_frame`），不要复制混合算法或调用 `pixel-ops` 造成循环依赖。
4. 用 `Editor::dispatch` 执行，支持事务/回滚；事务内失败整体回滚。
5. 在 `pixel-core/tests/command_bus.rs` / `wire.rs` 加单测：成功、失败原子、undo/redo、哈希回放、wire id/version。
6. 若需要脚本/CLI/未来智能体调用，确保 `pixel-wasm` 的 `dispatch_json` 能到达（默认走 `Editor::dispatch`），更新类型/版本黄金清单。
7. 更新 [ARCHITECTURE.md](ARCHITECTURE.md) / [FORMAT.md](FORMAT.md)（如涉及持久化）与 [USER-GUIDE.md](USER-GUIDE.md)（如用户可见行为）。

## 2. 新增一个绘制工具或工具选项

1. 工具算法放 `pixel-tools` 或 `pixel-core`（纯函数/可测试），不要放 UI 层。
2. 如果引入新的笔刷/选区语义，优先扩展现有 `BrushSpec`/`SelectionMask`/命令参数，而不是让 UI 直接改像素。
3. UI 在 `src/web/input.js` 的指针状态机与 `src/web/chrome.js` 的工具浮窗接线；工具注册表/快捷键在 `commands.js` 或 `state.js` 的 `TOOL_KEYS`。
4. 在 `src/web/commands.js`/`app.js` 添加菜单/命令面板入口时遵守入口归属规则（见 [UI-SYSTEM.md](UI-SYSTEM.md)）。
5. 测试：核心单测（几何/裁剪/选区/撤销）+ e2e 交互步骤（`scripts/e2e.mjs`）。
6. 如工具只影响显示（网格/对称/洋葱等），不要写工程、不要进导出/哈希；设置进本地偏好。

## 3. 新增导出格式或导出选项

1. 编码器放 `pixel-render/src/animation.rs` 或 `pixel-render/lib.rs`，纯函数、确定性、仅 CPU。
2. 浏览器 API 在 `pixel-wasm/src/lib.rs` 暴露；参数 JSON 校验失败返回可读错误。
3. 导出对话框在 `src/web/index.html`/`persistence.js`/`app.js`：只显示当前格式相关项，必要时更新损失提示与设置记忆（`prefs.js`）。
4. 作者元数据/署名/追踪 ID 只能在导出缓冲或文件元数据上生效，不得改文档/哈希。
5. 测试：编码器单测（尺寸/帧数/时长/循环/alpha/标签/元数据提取）、e2e 下载与像素/JSON 断言、更新 [FORMAT.md](FORMAT.md)。

## 4. 升级 `.pxproj` schema

1. 当前公开基线 `SCHEMA_VERSION = 10` 已随 0.1.0 冻结，只接受 v10；v1–v9 保持永久拒绝。任何升版先在 `pixel-io/src/manifest.rs` 定义新字段/默认值并递增版本。
2. 升版必须在 `pixel-io/src/manifest.rs` 补 vN→vN+1 纯函数迁移；迁移前捕获未知字段、迁移后捕获 extras，确保清空可选字段不复活，并补 v10 旧工程打开测试与规范条目路径兼容。
3. 更新 `pixel-io/src/project.rs` 的读写、预算与未知资源保留逻辑。
4. 测试：最新版本往返、确定性字节（重复保存/重开再保存）、旧版本拒绝或逐级迁移与旧工程打开、非规范条目路径拒绝、未知字段/未知 ZIP 资源、畸形输入与上限拒绝；`pixel-wasm` 若暴露 API 同步更新。
5. 更新 [FORMAT.md](FORMAT.md)（字段、示例、版本策略），并保留旧文件拒绝或迁移测试。
6. 同步递增 `src/web/sw.js` 的 `CACHE` 与 `BUILD`，避免设备继续跑旧壳。

## 5. 新增 UI 面板、组件或主题 token

1. 先查 [UI-SYSTEM.md](UI-SYSTEM.md) 的 token/原语/组件规则；新样式只消费 `tokens.css` 变量。
2. 新 token 同时加入 `src/web/tokens.css`、`docs/UI-SYSTEM.md` 令牌清单（`check:ui-doc` 会校验），并在主题块（light/hc/自定义派生）中给出值。
3. 新面板入口按入口归属表放置（顶栏/更多/设置/画布内）；设置是对话框不是面板。
4. `src/web` 新模块必须加入 `index.html` 引用（如需）与 `sw.js` 的 `ASSETS`；通过 `check:web`/`check:ui-raw`。
5. 修改壳文件后同时递增 `src/web/state.js` 的 `BUILD`、`src/web/sw.js` 的 `CACHE` 与桌面壳 `src/crates/pixel-desktop/tauri.conf.json` 的窗口标题。
6. e2e：视口 1280×800 / 844×390 / 390×844 不重叠、无可见滚动条、浮层贴触发点、键盘/触控可达；视觉改动附 1280/390 截图。

## 6. 新增本地偏好或应用设置

- 键名与读写统一走 `src/web/prefs.js`（`PREF_KEYS` + `getJSON/setJSON/getString/setString`），不要散落写 localStorage。
- 偏好不写工程、不同步、不进撤销；默认值在读取时回退，注意迁移旧值。
- 设置项归属：应用级进首页 → 设置；文档/画布级进画布调整或面板上下文。

## 7. 修改同步 provider

- 接口与实现位于 `src/web/sync/`（`core.js` 三态决策/冲突 key/守卫、`state.js` 每后端基线、`backends.js` 后端 ID、`provider.js` 契约、`gitee.js`/`github.js`/`webdav.js` provider、`config.js` 配置、`library.js` 库级规划/跳过原因、`index.js` 推送队列与控制器）；新增 provider 需保持：
  - 默认关闭、用户显式配置；凭据只存本机；不写日志/仓库。
  - 单工程大小上限与错误提示；离线不推送；恢复联网后补推。
  - 拉取前检查绘制/保存/未保存改动，取消并提示，不覆盖当前编辑；还在后台标签打开的工程不覆盖本机记录、不推进基线。
  - 冲突上传副本、当前载入远端版本，不静默覆盖；关闭有未保存改动的后台标签前先保存。
  - 云端文件按稳定 `projectId` 命名；改名不改 key。
- 单测跨 `scripts/sync-*.test.mjs`（含 `sync-provider`/`sync-core`/`sync-matrix`/`sync-library`/`sync-github`，新增到 `package.json` 的 `test:sync`）；更新 [DATA-AND-SYNC.md](DATA-AND-SYNC.md)、[SYNC.md](SYNC.md) 与 [SECURITY.md](../SECURITY.md)。

## 8. 改完必跑

```bash
npm run build:web   # 改了 Rust/WASM 或 web 壳后
npm run check
npm run test:e2e
npm run check:desktop   # 改了桌面/Android 壳、Tauri 配置或文件桥接后
```

不要提交：真实作品、令牌、`.scratch/`、`src/web/pkg/`、`target/`。若改了协议/文件格式/数据安全/插件接口，提交前做一次只读复核。
