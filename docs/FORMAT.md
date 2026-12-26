# 文件格式与交换契约

本页面向实现/维护格式的开发者与工具作者。当前工程格式 `schemaVersion = 10`，**0.1.0 起冻结为公开格式基线**：只接受 v10，旧开发版 v1–v9 永久拒绝；未来任何升版必须提供迁移与 v10 旧工程打开测试。

## 1. `.pxproj` 容器

一个 Deflate 压缩的 ZIP：

```text
manifest.json                    # 文档结构（主索引）
palette.json                     # 调色板颜色与可选元数据
cels/<layerId>_<frameIndex>.png  # 每个独立 Cel：画布尺寸 RGBA8 PNG
cels/links/<groupId>.png         # 链接 Cel 的共享图像（每组一份）
（其他未知安全条目）              # 原样保留，不解释
```

- `frameIndex` 是文档帧顺序下标；同组 Cel 共享 `cels/links/<groupId>.png`，各自 `offset` 独立。
- **规范条目路径**：冻结基线要求 `manifest.palette` 必须为 `palette.json`，独立 Cel 的 `image` 必须为 `cels/<layerId>_<frameIndex>.png`，链接 Cel 必须为 `cels/links/<groupId>.png`；其他路径即使安全也会被拒绝，避免下次保存时变成未知资源。
- 未知 ZIP 资源读入 `Document.unknown_assets`，保存时逐字节写回并参与文档哈希；与生成条目冲突或超限则拒绝保存。
- 写盘：完整 ZIP 在内存构造后，核心 `save`/桌面壳文件路径写临时文件并原子 rename/替换，失败不留半成品、旧文件完好；Android SAF content URI 由系统 provider 流式写入，不保证原子替换，失败可能留下部分文档（保留上一份导出备份）。保存前执行与读取相同预算检查。
- 读取拒绝 ZIP64；条目名必须为规范相对路径（≤256 字节、不得以 `/`/`\` 开头、不得含 `\`、`:`、控制字符；路径段不得为空、`.`、`..`；目录条目末尾 `/` 允许）。
- manifest/palette JSON 严格解析，禁止重复键。

## 2. `manifest.json`

camelCase 字段：

```json
{
  "schemaVersion": 10,
  "name": "工程名",
  "canvas": { "width": 64, "height": 64 },
  "backgroundColor": "#ffffffff",
  "colorMode": "rgba8",
  "layers": [
    { "id": "L1", "name": "Layer 1", "visible": true, "locked": false,
      "opacity": 255, "group": null, "isGroup": false, "color": 0, "blend": "normal" }
  ],
  "frames": [{ "id": "F1", "durationMs": 100 }],
  "tags": [
    { "id": "T1", "name": "walk", "from": "F1", "to": "F2", "color": "#ffd60aff", "direction": "forward" }
  ],
  "author": { "name": "…", "handle": "…", "homepage": "…", "license": "…", "copyright": "…" },
  "cels": [
    { "id": "C1", "layer": "L1", "frame": "F1", "offset": [0, 0], "image": "cels/L1_0.png", "linkGroup": null }
  ],
  "palette": "palette.json",
  "projectId": "p-…"
}
```

- `schemaVersion` 必填，当前公开基线 **10**；读取只接受 10，低于 10 的旧开发版或高于 10 的版本都明确拒绝，不做迁移。
- `colorMode` 仅 `rgba8`；`backgroundColor` 为 `#RRGGBBAA`（缺省按 `#ffffffff` 读取）。
- `layers` 自下而上；图层组是数组内 `isGroup: true` 节点，同组子树连续、组行在块顶部（数组最高索引）；组不挂 Cel；父链最多 8 层且禁环；`group` 为可选父 id；`blend` 省略为 `normal`（normal/multiply/screen/overlay/darken/lighten）；`color` 为 0..=7 可选标签。
- `frames` 顺序即时间轴；`durationMs` 1..=60000。
- `tags` 可选且空时省略；`from`/`to` 为稳定 FrameId（含端点）；颜色 `#RRGGBBAA`；方向 `forward`/`reverse`/`ping_pong`/`ping_pong_reverse`（读取兼容 `pingpong` 别名）；删除帧会移除引用标签。
- `author` 可选：`name`/`handle`/`homepage`/`license`/`copyright`；去首尾空白，空可选字段省略。**不参与文档哈希与撤销**；壳层保存时从本机作者档案写入。
- `cels` 的 `image` 指向容器内 PNG；`offset` 可为负/画布外（绝对值 ≤1,000,000）；`linkGroup` 可选；没有 Cel 的图层×帧视为透明，不写显式 Empty。
- `projectId` 可选，字符集 `[A-Za-z0-9_-]{1,64}`；同步/身份 key，不参与哈希、不进撤销；缺省不写。
- 未知字段：按对象/按 `id` 合并保留；已清空的已知可选字段不会从旧 extras 复活；新增/删除实体只带自己的未知字段。

## 3. `palette.json`

```json
{ "colors": ["#000000ff", "#ffffffff"], "name": "Pixweft", "columns": 8 }
```

- `colors` 为 `#RRGGBBAA` 数组，最多 32 色，顺序即色板顺序。
- `name`（≤128 字节）与 `columns`（1..=32）可选，来自 `.gpl` 元数据；缺省显示 Name=Pixweft、Columns=8；未知字段保留；类型异常按缺省处理并留在 extras。
- 元数据存在时参与文档哈希，不存在不追加字节；`.gpl` 导出写回。

## 4. schema 版本与兼容策略

- 公开基线是 **schema v10（0.1.0 冻结）**。读取只接受 `schemaVersion == 10`；低于 10（含 v1–v9 开发版）返回 `unsupported schemaVersion … older development schema`，高于 10 返回 `newer than this build`。两条路径都不迁移、不降级、不猜测字段语义。
- 当前版本内导出→导入必须无损且字节确定：同一文档重复保存、重开再保存必须得到相同 ZIP 字节；v1–v9 保持永久拒绝，不得误读。未来升到 v11+ 必须同时提供纯函数迁移与 v10 旧工程打开测试，并保留对旧文件的明确处理。
- 新版本文件在旧版中应明确拒绝而非静默降级。
- 已知字段与未知字段规则：同版本打开时未知字段原样保留；已清空的已知可选字段不从旧 extras 复活；未知 ZIP 资源原样保留。

## 5. 读取上限

| 项 | 上限 |
|---|---|
| ZIP 条目数 | 8192 |
| 单条目压缩/未压缩 | 8 MiB |
| 条目名 | 256 字节 |
| `manifest.json` | 1 MiB |
| `palette.json` | 64 KiB |
| 整个 `.pxproj` 输入 | 288 MiB |
| 全部条目解压总量 | 288 MiB |
| 全部 Cel 解码像素合计 | 288 MiB（可容纳 64 层×1024²=256 MiB） |
| PNG 解码 | ≤1024×1024 / ≤1,048,576 像素 / ≤8 MiB |
| 文档模型 | 画布 1..=1024 两边、≤64 层、≤64 帧、≤32 色、组父链 ≤8、Cel offset 绝对值 ≤1,000,000 |

超过上限返回可读错误，当前文档不变；畸形输入不崩溃、不挂起超过 5 秒。

## 6. PNG 交换

- 读取按 PNG 魔数，不看扩展名；≤1024×1024 / ≤1,048,576 像素 / 输入 ≤8 MiB；16-bit 降 8-bit；保留 alpha；不缩放。默认导入创建单图层单帧文档（替换当前画布）；“导入为图层”在当前帧/当前组上方新增一层，一步撤销。
- 导出当前帧，倍率 1/2/4/8（最近邻），背景可选文档背景色合成或保持透明（alpha=0）；可写作者元数据/可见署名/追踪 ID（见 §8）。
- 文本元数据写 PNG `tEXt`/`iTXt`；导出只读文档、不改哈希。

## 7. 动画与精灵表导出

通用请求参数：`frames`（帧下标序列）、`scale`（1/2/4/8）、`background`（是否合成文档背景）、`loop_play`、`columns`/`spacing`/`margin`（精灵表）。按各帧 `durationMs` 编码。

- **GIF**：1-bit 透明、256 色；半透明/多色会降级；不写追踪 ID；可写注释元数据。
- **APNG**：保留 8-bit alpha；按帧时长与循环；可写 PNG 文本元数据与追踪 ID。
- **精灵表**：PNG+JSON；额外参数 `preset`、`padding`、`extrude`、`name`、`image`、`template`。`padding` 为每帧四周透明留白，`extrude` 把帧边缘像素复制到内边距（必须 ≤ `padding`，否则拒绝）；`template` 支持 `{name}`、`{index}`（0 起）、`{index1}`（1 起），多帧时必须包含 `{index}` 或 `{index1}`。每格尺寸为 `frame×scale + 2×padding`，`columns=0` 表示单行最多 8 列；倍率/背景同样生效；可写 PNG 元数据与追踪 ID。
  - `preset: "generic"`（默认）：保持 `format: "pixweft-spritesheet"`、`size`、`frameSize`、`columns`、`spacing`、`margin`，附加 `padding`、`extrude` 与帧 `name`；帧含 `index/x/y/w/h/duration`，标签 `direction` 保持 `forward/reverse/ping_pong/ping_pong_reverse`。
  - `preset: "aseprite-hash"`（Godot / Aseprite JSON Hash）：`frames` 为对象，键为帧名；`preset: "aseprite-array"`（Unity / Aseprite JSON Array）：`frames` 为数组，每项多 `filename`。帧项含 `frame: {x,y,w,h}`、`rotated: false`、`trimmed: false`、`spriteSourceSize: {x:0,y:0,w,h}`、`sourceSize: {w,h}`、`duration`；`meta` 含 `app`、`version`、`image`（实际导出的 PNG 文件名）、`format: "RGBA8888"`、`size`、`scale: "1"`、`frameTags`（`direction` 映射为 `forward/reverse/pingpong/pingpong_reverse`）、空的 `layers`/`slices`。
  - 导出的 JSON 不写引擎侧过滤方式；Godot 4.7.2 自带导入器不会自动把 Aseprite JSON 转为 SpriteFrames（只自动导入 PNG），需自写脚本或支持该格式的插件读取；Godot/Unity 需自行设最近邻过滤、关闭 mipmap/压缩并避免预乘 alpha。
- 所有格式共用 CPU 参考合成；同文档同参数导出确定。

## 8. 作者元数据、可见署名与追踪 ID

- 导出元数据（PNG/APNG/精灵表文本块、GIF 注释）由作者档案与导出设置生成，不写文档像素/哈希；平台重编码可能剥离。
- 可见署名在导出缓冲上合成（签名图优先，保留文字兜底），只进导出图；不写工程/哈希。
- 追踪 ID：16 位 hex + `Export-ID` 元数据 + 本机台账；透明区 RGB LSB（alpha=0 时 RGB 不可见）与半透明像素 alpha LSB 重复嵌入 `PXW1`+ID 载荷（160 bit 重复；需足够透明槽位）。仅透明背景 PNG/APNG/精灵表；GIF/文档背景拒绝；缩放/重压缩/裁剪/调色板量化可破坏可读性。
- 台账只存本机 localStorage，可导出 JSON/清空；接收方信息不写进图片像素。
- 导出预设：发布=可见署名+作者元数据；交付=作者元数据（无可见署名）；追踪=透明背景+作者元数据+追踪 ID/本机台账；归档=作者元数据+默认打包交付档案（见 §9）。预设只修改对话框可调选项，可在导出前覆盖。

## 9. 交付档案 ZIP

勾选「打包为交付档案 ZIP」或选择「归档」预设时生成 `<name>-delivery.zip`，使用未压缩 stored ZIP（不支持 deflate/加密/ZIP64/分包），条目固定为：

- `<name>.pxproj`：当前内存文档序列化（含当前作者档案写入的 `author`，schema v10 不变）。
- 本次导出物：与不打包导出同字节；精灵表为 `<name>.png` + `<name>.json` 两个条目。
- `LICENSE.txt`：按作者档案生成；声明了 `license` 时写出许可，未声明时回退为保留所有权利。
- `README.md`：文件清单、`.pxproj` 可继续编辑而导出物不能还原工程、署名/许可与追踪说明。
- `manifest.json`：UTF-8 JSON，顶层含 `format: "pixweft-delivery"`、`version: 1`、`kind: "project"`、`exportedAt`（Unix 毫秒）、`project`（id/name/width/height/frameCount/file）、`author`（仅 name/handle/homepage/license/copyright）、`export`（format/preset/scale/background/frameCount/frames/range/metadata/watermark/trace/traceId 仅追踪时/loop/sheet 列与间距等）、`files`（除 `manifest.json` 外每个包内文件的 name/kind/bytes/sha256，SHA-256 为小写 hex）。

交付包不含签名图原件、同步凭据、本机路径或追踪接收方备注，不自动上传/同步，不改文档哈希。

## 10. 文档哈希与确定性

`Document::hash` 为 SHA-256，固定编码顺序：name、canvas、colorMode、backgroundColor、layers（id/name/visible/locked/opacity/color/blend/isGroup/group）、frames（id/durationMs）、tags（id/name/from/to/color/direction）、按 `(layer, frame)` 排序的 cels（id/offset/linkGroup/图像宽高与像素）、palette 颜色与存在的 name/columns、未知 ZIP 资源（按路径排序）。

不包含：revision、UI 状态、路径、`projectId`、`author`、未识别 JSON extras。相同命令序列回放两次哈希一致；显示/主题/背景图/选区/视图不进哈希。

## 11. `.aseprite` 只读导入

Pixweft 可从「设置 → 导入与存储 → 导入…」（选择文件）读取 `.aseprite`（Aseprite 公开文件格式，不依赖 Aseprite/外部 CLI），转换为 `Document`（RGBA8、schema v10 不变、背景透明），并作为**新工程/新标签**打开；不写回 `.aseprite`。

- **读取**：32-bit RGBA、16-bit 灰度（灰度+alpha → RGBA8）、8-bit 索引色（按调色板转 RGBA8，透明索引在非背景层 alpha=0）；normal 图层与图层组（child level 映射父组，组深 ≤8）；图层可见/锁定/不透明度/混合模式（Normal/Multiply/Screen/Overlay/Darken/Lighten 直接映射，其余映射 Normal 并记 loss）；raw / zlib Cel、Cel offset、跨帧链接 Cel；帧与帧时长（帧头 duration >0 覆盖 speed，0 回落 speed，仍为 0 用 100ms，>60000 clamp）；标签/方向/颜色；新旧与 legacy 调色板（最多保留前 32 色并记 loss）。
- **不支持并显式记录 loss 或拒绝**：tilemap 图层/Cel、参考图层、索引色编辑、颜色配置 ICC 转换、切片/蒙版/User Data/外部文件/Cel Extra/未知 chunk 语义、tag repeat、无法解析的链接、调色板色块名称等；没有任何可用图层时返回可读错误。不支持的语义进入 loss report（`sourceFormat: "aseprite"`，按 code 聚合的 items），不静默丢弃。
- **上限**：输入 ≤288 MiB、画布/单 Cel ≤1024×1024、≤64 帧、≤64 层、组深 ≤8、解码像素与解压总量 ≤288 MiB；超限整文件拒绝，不部分导入。导入后可用 `.pxproj` 无损保存。
- **残余限制与验收**：写回、tilemap/参考图层导入、索引色编辑不支持；自动验收覆盖 28 自生成 + 11 公开许可真实样本，未在 Aseprite 应用内做跨软件逐像素渲染对照。完整边界见 [LIMITS.md](LIMITS.md)。

## 12. 验证要求

- 标准回归样本库：`src/crates/pixel-io/tests/fixtures/pxproj/`（自生成 v10 有效/畸形小样本 + `manifest.json`/`README.md`；生成/校验 `node scripts/make-pxproj-fixtures.mjs [--verify]`，测试 `tests/pxproj_fixtures.rs`）。

- 保存→打开、导出→导入→再画→再导出→再导入：结构与像素哈希一致；同一文档重复保存及重开再保存字节一致；非规范 `palette`/Cel 路径被拒绝。
- 未知字段/未知 ZIP 资源/链接组/组块顺序/清空可选字段不复活。
- 畸形样本：截断 ZIP、超限条目/总量、路径穿越/绝对路径/重复 id、JSON 重复键、超大/截断 PNG、新版本拒绝、旧开发版 v1–v9 明确拒绝（不迁移）。
- 导出格式逐格式解码检查尺寸/帧数/时长/循环/alpha/元数据与追踪 ID 提取。
