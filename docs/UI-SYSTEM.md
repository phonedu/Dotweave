# UI 系统与贡献规范

> Dotweave 的界面采用 Apple 深色方向、固定三主题 + 可删除主题与语义令牌体系。布局与组件规则是贡献者契约：令牌值唯一来源是 `src/web/tokens.css`，本页只登记名称与用法；`npm run check:ui-doc` 校验两边一致。

## 1. 设计原则

1. **画布优先**：画布占满舞台，chrome 以浮层退后，不为面板挤压画布。
2. **主题系统**：固定三项 跟随系统/深色/浅色 不可删除；高对比、自定义与主题仓库导入主题进可删除列表；组件不认主题名，只消费语义令牌。
3. **层级**：`desk < chrome < panel < overlay/menu`；层级靠表面明度与发丝边，浮层阴影不叠第三层。
4. **强调色分角色**：图形/描边/焦点、实心按钮、面板文字、选中底色各用语义令牌，不混用。
5. **直接操作**：hover/active 即时反馈，过渡 ≤200ms；reduced motion 关闭位移。
6. **像素完美**：画布只许最近邻；高倍缩放不模糊。
7. **命中区**：桌面图标钮 32px、工具钮 40px；窄屏工具 40×44；触控目标 ≥40×44，视觉不足用命中区扩展。
8. **可访问性**：正文对比度 ≥4.5:1（高对比正文 ≥7:1）；焦点 2px 可见环；图标按钮有 `aria-label`/title；状态不只靠颜色。
9. **导出不混淆**：工程 `.pxproj` 与图片导出入口/文案严格分开。
10. **四层依赖**：token → primitive → component → screen，依赖单向；新面板先组合现有原语。

## 2. Token list

> 值以 `src/web/tokens.css` 的 `:root` 与主题块为唯一来源；本节只列名称与用途，`check:ui-doc` 强制名单一致。

| 令牌 | 用途 |
|---|---|
| `--blue-50` / `--blue-100` / `--blue-200` / `--blue-300` / `--blue-400` / `--blue-500` / `--blue-600` / `--blue-700` / `--blue-800` / `--blue-900` / `--blue-950` | Pixel Blue 11 级原始色阶（500 品牌基准、600 实心按钮、300 文字） |
| `--gray-50` / `--gray-100` / `--gray-200` / `--gray-300` / `--gray-400` / `--gray-500` / `--gray-600` / `--gray-700` / `--gray-750` / `--gray-800` / `--gray-900` / `--gray-950` | 冷中性 12 级原始灰阶 |
| `--green-500` / `--orange-500` / `--red-300` / `--red-500` / `--cyan-400` / `--amber-400` | 状态与辅助原始色 |
| `--text-primary` / `--text-secondary` / `--text-tertiary` / `--text-disabled` | 一级/二级/三级/禁用文字 |
| `--on-brand` | 主色填充上的文字 |
| `--brand` / `--brand-fill` / `--brand-fill-hover` / `--brand-fill-active` | 品牌图形与描边 / 实心按钮三态 |
| `--brand-text` / `--focus` | 深色面板内文字链接 / 焦点环 |
| `--aux-cyan` / `--aux-amber` | 链接 Cel 与信息 / 标签默认色 |
| `--status-success` / `--status-warning` / `--status-danger` / `--status-danger-fill` / `--status-danger-text` / `--status-info` | 成功 / 警告 / 错误图形 / 错误按钮填充 / 错误文字 / 信息 |
| `--surface-desk` / `--surface-chrome` / `--surface-panel` / `--surface-panel-alpha` / `--surface-menu` / `--surface-status` | 画布底 / 顶栏与轨 / 面板实色 / 面板材质 / 菜单 / 状态胶囊 |
| `--line-hairline` / `--line-soft` / `--line-strong` | 0.5px 发丝边 / 弱描边 / 强描边 |
| `--state-hover` / `--state-active` / `--state-selected` / `--state-disabled` | 悬停 / 按下 / 选中 / 禁用 |
| `--field-focus-bg` | 输入聚焦底 |
| `--swatch-empty` | 透明/空色块底 |
| `--toast-bg` / `--scrim` / `--scrim-soft` | toast / 对话框遮罩 / 轻遮罩 |
| `--hud-bg` / `--hud-text` | 调试 HUD 底 / 文字 |
| `--mobile-save-bg` | 窄屏保存胶囊底 |
| `--shadow-dot` | 图层颜色点描边 |
| `--checker-a` / `--checker-b` | 棋盘格两色 |
| `--canvas-grid` / `--canvas-edge` | 像素网格 / 画布边缘 |
| `--select-ink` / `--select-ink-alt` | 选区蚂蚁线主色 / 备用色 |
| `--cursor-ink` | 笔刷光标 |
| `--onion-prev` / `--onion-next` | 洋葱皮前 / 后帧 |
| `--guide` | 对称/参考辅助线 |
| `--material-blur` / `--material-blur-thin` / `--material-blur-thick` / `--material-settings-head` | 面板 / 小菜单 / 大对话框 / 设置顶栏材质 |
| `--shadow-float` / `--shadow-menu` / `--shadow-settings-card` / `--shadow-settings-dialog` | 浮层 / 菜单 / 设置卡片 / 设置对话框阴影 |
| `--space-2` / `--space-4` / `--space-6` / `--space-8` | 间距 2 / 4 / 6 / 8 |
| `--space-12` / `--space-16` / `--space-20` / `--space-24` | 间距 12 / 16 / 20 / 24 |
| `--radius-4` / `--radius-6` / `--radius-8` | 圆角 4 / 6 / 8 |
| `--radius-12` / `--radius-14` / `--radius-16` / `--radius-18` / `--radius-22` / `--radius-pill` | 圆角 12 / 14 / 16 / 18 / 22 / 胶囊 |
| `--radius-tool` | 工具按钮派生圆角（面板 16 − 内边距 6） |
| `--control-24` / `--control-28` / `--control-32` | 控件高 24 / 28 / 32 |
| `--control-36` / `--control-40` / `--control-44` | 控件高 36 / 40 / 44 |
| `--icon-14` / `--icon-16` / `--icon-18` / `--icon-24` | 图标尺寸 14 / 16 / 18 / 24 |
| `--font-11` / `--font-12` / `--font-13` / `--font-14` / `--font-15` / `--font-16` / `--font-17` / `--font-34` | 字号 11 / 12 / 13 / 14 / 15 / 16 / 17 / 34 |
| `--motion-120` / `--motion-150` / `--motion-200` | 动效时长 |
| `--topbar-h` / `--topbar-h-mobile` | 桌面 / 窄屏顶栏总高 |
| `--status-h` | 状态胶囊高 |
| `--tools-w` / `--panels-w` | 工具条宽 / 面板宽 |
| `--menu-w` / `--dialog-w` | 菜单宽 / 对话框宽 |
| `--row-h` | 图层行高 |
| `--stage-inline-start` / `--stage-inline-end` | 舞台两侧让位（左手时交换） |

规则：

- 每个语义只有一个规范名；禁止别名/同义名/语义间重定向。唯一允许派生是语义名引用原始色阶；组件与 JS 不得直接消费原始色阶。
- 浅色/高对比/自定义主题只覆写语义块，不修改组件选择器、不新增变量名。
- `check:ui-raw` 禁止组件/屏幕 CSS 写颜色与圆角字面量（`0`/`50%` 例外）。

## 3. 布局与页面

- 两档布局：`>820px` 桌面 / `≤820px` 窄屏。
- 首页（工程库）：正常启动入口；继续上次、新建、设置、同步状态；最近工程网格与三点菜单；无工程空态提示；移动端按 `env(safe-area-inset-top/bottom)` 避让状态栏/手势条。
- 设置对话框：桌面居中 `min(980px, 100vw−24) × min(640px, 100vh−24)`，左列 260 + 右内容 ≤680；窄屏全屏列表→右推子页，根页关闭按钮在左侧，子页左侧为返回并隐藏关闭。支持系统返回/系统侧边返回手势/浏览器返回逐层返回（应用不额外拦截边缘触摸）。分类：外观/同步/导入与存储/编辑/作者/关于；外观含三行固定主题 + 可删除的「更多主题」列表（高对比/自定义/仓库导入）+ 主题编辑器；背景页支持工作区/首页两槽；左右手紧凑分段；「编辑」只放显示偏好（工具轨常驻项在「更多工具」齿轮编辑），「关于」直接显示版本、版权与许可，不另设对话框。
- 编辑器桌面：48px 单行顶栏（Home/文档标签/图层/保存状态/命令面板/更多/保存）；工具浮层；右侧图层面板；底部浮动时间轴与状态胶囊。
- 移动端：48px 顶栏、左侧竖向工具轨（宽 52，按钮 40×44，颜色图钉吸底）、右侧抽屉图层面板、底部时间轴面板（默认 320，min 240，可拖 70vh）；保存由自动保存负责。时间轴只有关闭/展开两态：关闭时完全隐藏，不渲染帧胶囊/最小化图标（横竖屏一致）。
- 短视口（高 ≤620 且宽 ≥821）：工具条两列、时间轴右移、图层面板下移。
- 对话框/浮层贴触发点，不遮挡关键操作；无可见滚动条；390px 内不横向溢出。

## 4. 组件与原语

| 原语 | 用途 |
|---|---|
| `surface` | 浮层/面板/对话框/菜单壳 |
| `row` | 列表行（前导/主体/尾部槽） |
| `icon-button` / `button-primary` | 图标按钮 / 主操作按钮（五态） |
| `menu` | 菜单壳 + 项 + 分隔线 |
| `field` / `segmented` / `swatch` / `pill` | 输入、分段选择、色块、状态胶囊/浮钮 |
| `divider` / `dialog` / `panel` | 分隔、对话框、面板壳 |

组件要点：

- 顶栏右固定动作：图层（开合 + `aria-expanded`）、保存状态、命令面板、更多、保存主按钮（最右）；手机隐藏保存状态/命令面板/保存。
- 工具浮窗：标签固定 84px 左列、控件同列；滑杆吃满剩余；四项选择独占行；与颜色浮窗互斥；无可见滚动条；选择/变换 3×3 图标+文字。
- 图层面板：可见/折叠/缩略图/名称/颜色点/锁定/更多；眼睛固定最左；组内缩进按父链；底部不透明度/父组/混合模式；组不能挂 Cel。
- 调色板：8 列网格；左键前景、右键背景；预设下拉显示当前色板名，编辑/撤销后回“自定义”；增删/左右移动作等宽一行。
- 时间轴：标签条、三段工具栏（左/中/右）、帧头与层行 Cel 格、当前 Cell 摘要、底栏；桌面/手机尺寸与滚动；多选 Shift/Ctrl/触摸；更多菜单锚定触发按钮。可见性单一状态：更多菜单项关闭时文案「显示时间轴」、展开时「关闭时间轴」，点击切换并收起菜单；面板 X 与菜单项同为完整关闭；关闭时停止播放、收起时间轴弹层并清空时间轴多选临时状态；默认关闭；设置 → 编辑「打开工程时显示」默认关闭，开启后桌面/手机下次打开工程展开；旋转屏幕保持当前开关状态与各自高度。
- 导出对话框：按格式显示相关项；背景/文件名常驻；“署名与溯源”含四预设、元数据、可见署名、追踪 ID；追踪预设拒绝 GIF/文档背景。
- 入口归属：主操作/文件动作/导入/编辑/面板/颜色/设置/画布设置/标签/命令面板各有固定位置；应用设置≠画布设置；设置入口在首页。

## 5. 输入、快捷键与触控

- 优先级：Alt+左键/右键临时取色 > 空格/中键平移 > 滚轮缩放 > 工具落笔；笔画开始后不受后续修饰键影响；文本控件聚焦时不进画布仲裁。
- 常用键位：`B/E/G/I/R/V` 工具；`Shift+R/Q/W` 椭圆/套索/魔棒；`L/U/O` 形状；`Ctrl/Cmd+A/D` 全选/取消；`Ctrl/Cmd+C/X/V` 剪贴板；`Ctrl/Cmd+Z`/`Ctrl/Cmd+Shift+Z`/`Ctrl+Y` 撤销/重做；`Ctrl/Cmd+S` 保存；`Ctrl/Cmd+Shift+P` 命令面板；`,`/`.` 帧切换；`Home`/`End` 首末帧；`[`/`]` 笔刷大小；`X`/`D` 交换/重置颜色；方向键微移选区；`Esc` 关闭弹层/取消选区。
- 触控：单指画、双指捏合缩放/拖动平移、笔优先忽略触摸、长按 500ms 取色；第二指针打断时提交已画部分；触控目标 ≥40×44；横竖屏保持时间轴状态。
- 命令面板与快捷键共用 `src/web/commands.js` 注册表，检测重复绑定；用户自定义键位尚未实现。

## 6. 主题与可访问性

- 固定主题 `system | dark | light` 始终存在且不可删除，不显示删除入口；`system` 按 `prefers-color-scheme` 解析深/浅，系统 `prefers-contrast: more` 时解析为 `hc`。
- 可删除主题：高对比 `hc`、本地自定义 `custom:<id>`、以后从主题仓库导入的主题统一进「更多主题」列表；删除当前主题回退 `dark` 并清理对应本地记录/资源。删除 `hc` 后把 `pixeltool:themeHcDeleted` 记为已删除，`system` 遇到系统高对比偏好时回退到 `light`/`dark`，不自动恢复已删除主题。
- 主题元数据：仓库主题在 `schemaVersion: 1` 的 `id/name/base/colors/options` 外补充 `description`（≤140 字且非空）、`author`（`{ name, url? }`，url 必须 https）、`license`（SPDX，缺省视为 Apache-2.0）、`version`（语义化版本）、可选 `tags`（≤8，单个 ≤24 字，非空且不重复）与 `updatedAt`（`YYYY-MM-DD`）。导入/读取时校验这些字段并保留原 `updatedAt` 与未知字段；列表卡片显示名称与 `base · 作者 · 版本`（本地主题缺失作者时回退显示「本地自定义」），悬停标题显示描述/标签/许可/更新时间。仓库主题使用稳定小写 slug id（保留 `system/dark/light/hc` 与 `custom-*` 前缀），重复导入同一 id 会原地更新；本地导出的 `custom-*` 主题始终作为新副本导入；另存副本会去掉原仓库元数据。公开主题仓库见 <https://github.com/phonedu/Dotweave-themes>（R1：下载 `theme.json` 后在设置中导入；应用内在线浏览/安装未实现）。
- 编辑器覆盖 26 核心色 + 10 画布色 + 材质/背景；实时预览与 8 组对比度；保存/导入/导出按 4.5:1（hc 正文 7:1）拒绝低对比。
- 首屏外部脚本 `theme-boot.js` 读 `pixeltool:theme`/缓存与 `pixeltool:themeHcDeleted` 防闪；`themechange` 失效画布缓存（棋盘/网格/选区/光标/洋葱/辅助线）。
- Android 壳的 edge-to-edge 系统状态栏/导航栏图标明暗跟随应用解析主题（通过 `MainActivity` 注入的 `dotweaveSystemBars.setDark(boolean)`，light→深色图标，dark/hc→浅色图标），不只看系统深浅模式；浏览器/PWA 不受影响。
- 工作区/首页背景只作用于画布外/首页；面板/时间轴/状态栏/顶栏保持实色；背景不进工程/导出/哈希。
- 无障碍：对比度门槛、键盘可达、焦点 2px 可见、图标按钮 aria-label/title、状态不只靠颜色、reduced motion 无位移、简体中文。
- 图标只用登记的 Lucide 内联 SVG（24×24/2px stroke）；字体只用系统栈；禁止像素字体/授权不明资源；新增资源登记 `THIRD_PARTY.md`。

## 7. 验收

- 1280×800、844×390、390×844 布局不重叠、无可见滚动条；浮层/菜单贴触发点；左手模式镜像正确。
- 主题对比度门槛通过；主题/背景切换不改工程/导出/哈希；首屏防闪；固定三项无删除入口、高对比/自定义/仓库主题可删且回退正确、删高对比后 system 回退正确；自定义主题增删改/导入导出/持久化通过；主题仓库 `validate.mjs` 与 CI 通过。
- 快捷键/命令面板/触控手势/长按取色/焦点管理/ARIA 检查通过；主要触控目标 ≥40×44。
- `npm run check`（含 `check:ui-doc`/`check:ui-raw`）与 `npm run test:e2e` 全绿。
