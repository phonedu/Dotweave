# 架构一览

Pixweft = **Rust 核心（WASM） + 原生 ES module Web 壳**。正式产品由同一 Web 壳交付为 Tauri v2 桌面壳（Windows/Linux/macOS）与 Android APK；官网 `/app/` 仅保留简化在线测试入口（不再提供 PWA 正式服务）。核心与 UI 分离：UI 只发命令、读快照/事件；所有编辑经命令总线进入唯一文档模型。

**设计理念：文档编辑「一切皆命令」。** GUI、快捷键、命令面板与未来的脚本/CLI/AI 应共用同一套命令面，而不是为每个入口单独写修改路径；当前文档编辑命令总线已落地，壳层动作与外部消费者尚未全部收编，这一理念目前是部分实现。

```text
外壳层（Web/PWA；Tauri 桌面/Android 壳；CLI）
  只发命令、订阅事件、读合成帧
命令层（pixel-core Editor）
  注册表 · 校验 · 事务 · 撤销 · revision/冲突 · 预览
领域层（pixel-core）
  Document · Layer · Frame · Cel · Tag · Palette · SelectionMask · Image · History
渲染层（pixel-core::composite / pixel-tools / pixel-render）
  CPU 参考合成 · 区域合成 · 混合/组缓冲 · 工具算法 · 导出编码
IO/存储层（pixel-io + Web storage/sync）
  .pxproj(ZIP) · PNG/GIF/APNG/精灵表 · 文件路径原子写盘/Android SAF 流式写 · IndexedDB/私有仓库同步
```

依赖只向下：上层依赖下层，下层不知道上层存在。

## Rust crates（`src/crates`）

| crate | 职责 |
|---|---|
| `pixel-core` | 文档/图层/帧/Cel/标签/调色板/SelectionMask/Image；`Edit` 命令与 `Editor`/History；`schema` 命令 JSON Schema 生成；文档哈希与不变量；`composite` 纯合成原语（混合模式、组缓冲、预算） |
| `pixel-ops` | 兼容层：仅 re-export `pixel-core::composite`，保留既有渲染/导出调用路径 |
| `pixel-tools` | 画笔扩张、选区 mask、填充/Lasso 等算法 |
| `pixel-render` | CPU 合成、区域合成、洋葱预览、PNG/GIF/APNG/精灵表编码 |
| `pixel-io` | `.pxproj` manifest/容器/版本校验/上限、PNG 解码、作者元数据、可见署名与追踪 ID |
| `pixel-qa` | 只读工程摘要与 QA 报告（`inspect_document`/`build_qa`）；`pixel-cli` 与 `pixel-ai` 共用同一报告语义与字段 |
| `pixel-ai` | 仅回环的本地 MCP 服务（JSON-RPC 2.0 / Streamable HTTP `POST /mcp`）：25 个工具、内存事务/撤销、快照 diff、token/Host/Origin/首连/二次确认、离线评测 |
| `pixel-desktop` | Tauri v2 桌面/Android 壳：加载 `src/web`、原生文件对话框与原子保存、Android SAF content URI JNI 桥、CSP/capability 最小化；独立 `check:desktop` |
| `pixel-wasm` | `Session` 门面：渲染、编辑、导出、查询 API（浏览器与桌面/Android WebView 共用）；`command_schema_json` / `command_schema_for_json` 同源 schema 导出 |
| `pixel-cli` | CLI 工具/测试入口（与 core 同源）：`inspect`、`export`、`qa`、`batch`、`schema`、`verify-watermark`、`version` |

`pixel-cli` 的 `qa` 与 `batch` 只读打开工程，复用 `pixel-qa` 的报告、`pixel-core`/`pixel-render` 的合成与 `encode_sprite_sheet`，不经过编辑命令总线也不修改 `.pxproj`；`schema` 只读 `pixel-core::schema` 生成器；`stdout` 单 JSON、退出码 `0/2/3/4/5/6/70`（未知 `schema --command` 为 `3`），详细参数与 JSON 字段见 [CLI.md](CLI.md)。`pixel-ai` 只监听 `127.0.0.1`，工具只操作内存文档、不接受文件路径；QA 复用 `pixel-qa`，命令直通工具从 `pixel-core::schema` 派生输入 schema，详见 [MCP.md](MCP.md)。

## Web 壳模块（`src/web`）

无打包器：浏览器原生 ES module；`app.js` 是唯一装配点；新增模块必须加入 `sw.js` 的 `ASSETS` 并通过 `check:web`。

| 模块 | 职责 |
|---|---|
| `state.js` | 常量、`ui`、可变 `state`（session/docs/视图/手势/保存状态镜像）、`layerIndex()` |
| `dom.js` | 共享 DOM 句柄（stage/viewCanvas/offCanvas/ctx/toast） |
| `color.js` / `layout.js` / `prefs.js` | 颜色转换；桌面/窄屏与左右手布局；本地偏好统一入口 |
| `render.js` | 视图数学、棋盘/网格/选区/光标 overlay、脏区刷新、rAF 合并、HUD/统计 |
| `theme.js` / `themes.js` / `workspace-bg.js` | 固定三主题与可删除主题（高对比/自定义/仓库导入）、元数据校验与展示、对比度门槛、背景资源与首屏缓存 |
| `theme-repo.js` | 主题仓库客户端：仅官方 `raw.githubusercontent.com/phonedu/Pixweft-themes/main/` 的 index/theme/preview 拉取、超时/大小/PNG/URL 白名单校验、版本比较；主题仍走 `validateTheme` + 对比度门槛 |
| `chrome.js` / `timeline.js` / `layer-tree.js` / `bridge.js` / `glyphs.js` | 面板/图层/颜色/状态；时间轴矩阵/帧/标签/播放/洋葱；图层树；事件桥；图标 |
| `selection.js` | 选区建立/变换/移动/同步与 transform box |
| `input.js` | 指针/滚轮/键盘手势、平移缩放、笔/触控仲裁、快捷键 |
| `persistence.js` / `export-policy.js` / `delivery.js` / `storage.js` / `docs.js` / `zip.js` | 自动保存/导入导出/快照恢复/草稿的 IndexedDB 与 DOM 适配；无 DOM 导出策略（文件名/帧范围/精灵表尺寸与预设/模板校验/追踪校验/四预设）；无 DOM 交付档案（包名、README/LICENSE、manifest 清单）；IndexedDB；多标签文档；ZIP |
| `save-coordinator.js` | 无依赖保存协议：串行写入队列、300ms/1s 自动保存节流、revision 代际守卫、10s 快照节流、冲突副本、同步入队与可观察状态迁移；store/clock/serializer/identity/sync/UI 钩子全部注入 |
| `author.js` | 作者档案、可见署名、导出元数据与追踪 ID/台账；交付档案复用同一作者字段（不含签名图） |
| `desktop.js` | Tauri 壳桥接：拦截文件选择、原生打开/保存命令、Android base64 JSON 保存回退、窗口标题同步；浏览器保持下载 fallback |
| `commands.js` | 壳层命令注册表、快捷键绑定、命令面板 |
| `modal.js` | 对话框焦点/Esc 管理 |
| `sw.js` | Service Worker（仅浏览器/PWA）：预缓存壳资产、network-first、版本清理；桌面/Android 不注册 |

## 数据模型与不变量

```text
Document
├─ name, canvas{width,height}, color_mode(rgba8), background_color
├─ layers: Layer[]         # 扁平数组，自下而上；组节点内联
├─ frames: Frame[]         # id, durationMs
├─ tags: Tag[]             # id, name, from/to FrameId, color, direction
├─ cels: Cel[]             # (layer, frame) → image/offset/linkGroup
├─ palette: Palette        # colors + 可选 name/columns
├─ project_id / author     # 可选身份与元数据（不参与 hash/撤销）
├─ unknown_assets          # 未知 ZIP 资源（保留并参与 hash）
└─ revision                # 内容版本（不写文件/哈希）

Layer: id, name, group(Option), isGroup, visible, locked, opacity, color(0..7), blend
Frame: id, durationMs
Cel: id, layer, frame, offset(x,y), image, linkGroup(Option)
```

- 显式顺序：图层/帧顺序是数据；图层组子树在数组中连续、组行在块顶部；父链最多 8 层无环。
- 稀疏：无 Cel 即透明；链接 Cel 同组共享一份图像，成员 offset 独立。
- 坐标：编辑坐标为画布像素；Cel offset 绝对值 ≤1,000,000；帧时长 1–60000ms。
- 未知字段保留：同版本读取时未知 manifest/palette 字段与未知 ZIP 资源原样回写；已知可选字段清空后不从旧 extras 复活。
- 背景色是文档元数据：随工程保存/导出合成，改值增加内容版本但不进撤销。
- 选区、剪贴板、视图缩放/平移、当前层/帧、工具/笔刷、播放 FPS、洋葱皮、主题与偏好不是工程内容。

## 命令总线与撤销

- UI/CLI 只通过 `Editor::dispatch`（wasm `dispatch_json`）修改文档；壳层直接改像素/图层会被 `check:commands` 拦截。
- 命令是 `Edit` 枚举，序列化 id 为 `domain.action`（如 `cel.paint_pixels`、`cel.stroke`、`layer.add`、`layer.ungroup`、`layer.merge_down`、`layer.flatten`、`frame.reorder_after`、`tag.add`、`canvas.crop_to_selection`），带逐命令版本表 `COMMAND_VERSIONS` 与 `Edit::IDS` 清单。
- 信封：`{"version":<命令版本>,"id":"cel.paint_pixels","params":{…}}`，可选 `expected_revision`。未知信封/参数键忽略；缺参/错类型/未知命令/版本不符返回结构化错误 `{ok:false,error:{code,message}}`（`invalid / unknown_command / unsupported_version / conflict / not_found`）。
- 机器契约：`pixel-core::schema` 从 `Edit` 与 `COMMAND_VERSIONS` 生成 Draft 2020-12 JSON Schema（完整信封与全部命令的 id/接受版本/params 约束）；`pixel-cli schema [--command <id>]` 与 wasm `command_schema_json` / `command_schema_for_json` 共用同一生成函数，不维护第二份手写命令清单。
- 事务：单命令或 `begin/commit/rollback_transaction`；一个事务=一步撤销；批量操作（链接、时长、粘贴、形状等）在同一事务内；向下合并与整平图层本身是单条命令（`layer.merge_down` / `layer.flatten`），一次 `dispatch` 即一步撤销，合成复用 `pixel-core::composite`，失败时恢复整文档快照不留半合并状态。
- 预览：笔/形状/移动预览是会话状态，不写文档/历史；`Session::render` 只合成受影响区域。
- 撤销/重做：默认 100 事务 / 64 MB；失败原子（在副本上执行，成功才换回）；链接 Cel 使用共享图像 copy-on-write；历史不持久化。
- 选区进命令：`cel.stroke`/`cel.move_selection`/`cel.paste_pixels`/`cel.paint_pixels_masked` 可携带 `SelectionMask`（画布坐标）；core 负责裁剪。
- 笔画参数：`cel.stroke` 携带 `BrushSpec`（size 1–64、square/circle、opacity、erase）；`cel.flood_fill` 支持 tolerance/连续/全图；合成取样填充由 wasm 用 CPU 合成图算区域后回写当前层。
- 回放：命令序列可由调用方保存并用 `dispatch_json` 重放；格式规范见 [FORMAT.md](FORMAT.md)。

## 渲染管线

两条路径：

| 路径 | 用途 | 要求 |
|---|---|---|
| CPU 参考合成 | 导出、测试、CLI、取样、缩略图 | 确定性、无 GPU、唯一导出标准 |
| 显示合成 | 交互画布、缩放/平移/预览 | 低延迟，不参与导出 |

合成顺序：自下而上解析层序 → 取当前帧 Cel（缺失=透明）→ 图层 opacity/blend 合成；组先合成到缓冲再套组属性 → 洋葱皮/网格/参考图/选区/光标仅 UI 叠加 → 背景色在显示与导出统一合成。

像素纪律：只允许最近邻；棋盘格/网格/参考图/辅助线/选区不进导出/撤销/哈希；边界检查禁止越界写；sRGB 8-bit 非预乘 alpha；混合模式 normal/multiply/screen/overlay/darken/lighten 共用公式；同文档同参数导出确定。

显示链路：

- wasm `Session::render_region(frame)` 返回脏矩形 `[x,y,w,h]` + 区域 RGBA；缓存干净返回空，首次/结构变化返回整帧；`Session::render` 复用同一逻辑。
- Web 把区域写入常驻 `ImageData` 并局部 `putImageData(x,y,w,h)`；指针输入经 rAF 合并为每帧一次 render+draw；笔画预览只合成新增点，预览范围不随笔画长度增长。
- 当前帧缩略图在显示缓存干净时复用并逐像素合成背景，否则整帧合成；帧/图层缩略图更新按 120ms 合并。
- 性能预算与平台实测见 [TESTING.md](TESTING.md)。

## 存储、恢复与同步

- `.pxproj` 是 ZIP（`manifest.json` + `palette.json` + Cel PNG + 未知资源）；解析/写入在 `pixel-io`；文件路径（核心 `save`/桌面壳）用临时文件 + 原子替换 + 失败回滚；Android SAF content URI 流式截断写入，非原子（失败可能留下部分文件）。
- 每个浏览器 origin 或桌面/Android 壳 WebView 数据目录各自拥有 IndexedDB `pixeltool`（DB v5）：`projects`（工程字节）、`projectMeta`（首页元数据/缩略图投影，未知字段保留）、`snapshots`（3 槽恢复快照）、`themes`（自定义与主题仓库导入主题，含仓库元数据）、`themeAssets`（背景 Blob）；壳/浏览器/设备之间不共享。
- 本地偏好走 `prefs.js`/localStorage（每个壳/origin 独立）；同步凭据/状态、追踪台账、作者档案只存当前壳/浏览器本机；`pixeltool` 前缀是保持旧数据兼容的内部标识。
- 自动保存由无依赖的 `save-coordinator.js` 编排（约 1s 节流的串行写入队列、保存代际守卫防止旧写覆盖、10s 快照节流、冲突副本与同步入队）；`persistence.js` 只注入 IndexedDB 读写、序列化/作者元数据、身份、同步调度与 DOM/草稿/恢复刷新；无 DOM 单测见 `scripts/save-coordinator.test.mjs`；页面隐藏/关闭写草稿；切换/关闭标签前保存。
- 多标签最多 6 个 Session；同记录并发保存由 revision 检测并另存冲突副本。
- 同步在 `src/web/sync/`：`core.js` 为无副作用整文件三态决策/冲突 key/守卫；`state.js` 为 v2 每后端独立基线/上次结果与旧单后端迁移（令牌与状态分 key）；`backends.js` 生成确定性后端 ID 并按壳判定可用 provider（网页/PWA 无 WebDAV，桌面/Android 壳含 WebDAV）；`gitee.js` 为 Gitee Contents API provider、`github.js` 为 GitHub Contents API provider、`webdav.js` 为 WebDAV provider（同一 `projects/<projectId>.pxproj` 约定，单工程 2 MiB，WebDAV 用 MKCOL/ETag 条件写）；`transport.js` 把桌面/Android 壳的 WebDAV 请求桥接到 Rust `sync_http_request`（绕过 WebView CORS，方法/请求头白名单、Basic 认证头、大小上限、超时、不跟随重定向、保持 rustls 证书校验；桌面沿用系统信任库，Android 用内置 webpki roots）；`index.js` 提供控制器与旧接口兼容（自动推送/拉取、云端列表/导入、冲突副本、竞态取消）；详见 [SYNC.md](SYNC.md) 与 [DATA-AND-SYNC.md](DATA-AND-SYNC.md)。

## Web 壳交互架构

- 布局单一来源：`layout.js` 输出 `data-layout=desktop|narrow`、`data-rail=left|right`、`data-hand=right|left`；CSS 只负责落样式；切换派发 `layoutchange`。
- 浮层定位统一 `placeBeside`（左右翻转、topbar/视口 clamp）；左手模式翻转工具/颜色/更多浮层，不镜像文字与语义图标。
- 主题：`tokens.css` 是令牌值唯一来源；固定 `system/dark/light` 不可删，`hc` 与自定义/仓库导入主题存在本地（`themes` 或删除标记 `pixeltool:themeHcDeleted`）；打开设置外观页默认拉取公开主题仓库 `index.json`（失败显示「主题仓库拉取失败」+重试），安装/更新经 `validateTheme` 与对比度门槛后写入本机 `themes`，同 slug 原地更新；只请求 `raw.githubusercontent.com` 的纯数据文件，不执行远程代码/不改 CSP 之外的主机；`themechange` 失效画布缓存（棋盘/颜色）并重绘；首屏 `theme-boot.js` 读缓存与删除标记防闪；主题/背景不改工程/不进撤销/不影响导出。
- 输入：`input.js` 管理指针捕获、笔优先/手掌忽略、双指捏合/平移、长按取色、失焦复位；抬笔提交单独事务。
- UI 分层：token → primitive → component → screen，依赖单向；`check:ui-doc`/`check:ui-raw` 守门。详见 [UI-SYSTEM.md](UI-SYSTEM.md)。

## 桌面壳（Tauri v2）

- `pixel-desktop` 以 `frontendDist` 加载 `src/web`，仍通过 WASM 运行 core；不开放 `fs` 插件或任意路径能力，只暴露三个自定义命令：`desktop_open_file(kind)`（原生打开，`[u32 文件名长度][UTF-8 文件名][字节]` 原始帧，空响应=仅取消，读取上限 288 MiB 且仅普通文件）、`desktop_open_folder`（桌面原生目录选择，递归扫描 `.pxproj`、不跟随符号链接，最多 512 个/单文件 288 MiB/总 512 MiB，帧格式 `[u32 count]` + 每项 `[u32 path_len][path][u32 data_len][data]`）与 `desktop_save_file`（原始二进制 body + URL 编码 `x-filename` 头，原生保存对话框 + `pixel_io::write_atomic` 原子写盘，Rust 侧清洗文件名/补扩展名/防静默覆盖）。
- `src/web/desktop.js` 仅在 `window.__TAURI__` 存在时启用：拦截 `<input type=file>` 点击并用 `DataTransfer` 回填 `File`，所有保存/导出走 `saveBytes`；浏览器 fallback 保持下载。桌面不注册 Service Worker，`document.title` 经 `core:window:allow-set-title` 同步到原生标题（含 `BUILD`）。
- CSP：`script-src 'self' 'wasm-unsafe-eval'`（首屏主题脚本外置 `theme-boot.js`，无 `unsafe-inline`）、`object-src 'none'`、`connect-src` 允许 `ipc: http://ipc.localhost`、Gitee/GitHub（`https://api.github.com`）、官方主题仓库 `https://raw.githubusercontent.com`，并为用户自配置的 WebDAV 地址允许 `http:`/`https:` 连接源；capability 只含 `core:default` + 标题权限 + `core:app:allow-exit`（Android 系统返回在首页退出）。桌面 origin 与浏览器不同源，工程库/偏好/同步凭据不共享，迁移用 `.pxproj`。
- Android 走同一 crate：dialog 插件返回 `content://` URI，由 `src/android.rs` 通过 JNI 在独立线程用 Android ContentResolver 读写（16 KiB 分块、288 MiB 上限、清理 JNI 异常、传播 close/flush 错误）；Android IPC 无原始请求 body，`desktop_save_file` 兼容 `{ filename, data: base64 }` JSON，打开响应仍走原始帧并由 JS 兼容 ArrayBuffer/数组；content URI 仍只来自系统文件选择器。Android 壳启用 edge-to-edge，`MainActivity` 通过 `onWebViewCreate` 注入 `pixweftSystemBars`（`setDark(boolean)`）与 `pixweftFolder`（`pick(requestId)` 启动 SAF `ACTION_OPEN_DOCUMENT_TREE`，只读用户选定目录树内的 `.pxproj`，通过 `window.__pixweftFolderResult` 回传，同样受 512 项/288 MiB/512 MiB 限额）JS bridge；`theme.js`/`theme-boot.js` 在主题解析后同步系统状态栏/导航栏图标明暗（light 用深色图标，dark/hc 用浅色图标），不随系统深浅模式而与应用主题错位；浏览器/PWA 无此 bridge。
- **移动端返回实现（定位：`src/web/input.js` `wireBackNavigation` / `wireNativeBack` / `closeTopBackLayer` / `syncBackGuard`）**：
  - **Android 壳（Tauri）**：页面启动后在 `wireNativeBack()` 注册 `window.__TAURI__.app.onBackButtonPress(handler)`（等价于监听 `back-button` 事件），成功后置 `nativeBack = true`，不再用 WebView history 作为系统返回主路径。系统返回键或侧边手势触发 `handler`：若 `backActionAvailable()` 为真则调用 `closeTopBackLayer()`，否则调用 `window.__TAURI__.app.exit(0)`（需要 capability 中的 `core:app:allow-exit`，由 `check-desktop.mjs` 校验；缺少时命令会被 ACL 拒绝表现为首页不退出）。应用**不**注册应用层边缘触摸监听，避免与 Android 系统返回手势竞争导致 Activity 被结束。
  - **浏览器/PWA**：使用 history 哨兵：有可返回层时 `history.pushState({ pixweftBack: true }, '')`；用户返回触发 `popstate` 后 `closeTopBackLayer()`，若仍有层则重新压入哨兵；通过 UI 自行关闭最后一层时 `history.back()` 消费哨兵并用 `ignorePop` 计数忽略那次 `popstate`。
  - **统一层栈**：命令面板 → 损耗/导出/标签/新建/画布/工程操作对话框 → 设置（有 `#settings-back` 时点它返回设置根页，否则点 `#settings-close`）→ 工程库覆盖层（非 home 模式）→ 编辑器回首页；首页没有可返回层时才退出应用。设置根页的 X 与返回最终都调用同一个 `#settings-close` 点击路径。
- `check:desktop:static` 在默认 `check` 中校验配置/CSP/权限/桥接；`check:desktop` 另跑桌面 crate clippy 与单测（`check:rust` 排除 `pixel-desktop`，普通机器无需 WebKit/GTK 开发库）。`build:desktop` 产出桌面安装包，`build:android` 产物经 `package-android.mjs` 归入同一 release bundle；`release.yml` 用 secrets 中的 keystore 签名 Android APK。

## 架构禁区

- UI 直接改文档、出现两处事实源。
- 每步存整图做撤销、保存时拍平组/断链/丢未知字段。
- 显示路径参与导出；导出依赖非确定性渲染。
- 壳层绕过命令总线；新增功能不更新格式/测试/文档。
