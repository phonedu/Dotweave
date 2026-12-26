# 无头 CLI（`pixel-cli`）

开发者与自动化使用的命令行工具，与 Web/桌面/Android 共用同一套 Rust 核心。**当前不随安装包分发**，从源码构建：

```bash
cd src
cargo build -p pixel-cli
./target/debug/pixel-cli --help
```

Windows 下可执行文件为 `src\target\debug\pixel-cli.exe`。

## 全局约定

- **输出**：除顶层 `--version`/`-V` 外，成功时 `stdout` 恰好输出一个 JSON 文档，`stderr` 只放诊断信息。`qa` 与 `batch` 在 QA 失败时也会向 `stdout` 输出一个完整 JSON 报告，并以退出码 `6` 结束；其它失败只在 `stderr` 输出原因。
- **源文件只读**：`inspect`、`export`、`qa`、`batch` 都不会修改输入 `.pxproj` 的字节或 mtime；`verify-watermark` 与 `schema` 不读取工程文件。
- **退出码**：

| 退出码 | 含义 |
|---|---|
| `0` | 成功 |
| `2` | 命令行用法/参数错误（clap） |
| `3` | 输入错误：工程缺失、损坏、无法读取，或 `schema --command` 指定了未知命令 ID |
| `4` | 输出错误：目标已存在且未加 `--overwrite`，或写入失败 |
| `5` | 渲染/导出错误：帧越界、非法渲染或精灵表参数等 |
| `6` | QA 检查失败（`qa` / `batch` 专用） |
| `70` | 内部错误（例如 JSON 序列化失败） |

## 命令

### `version`

输出 CLI 名称与版本 JSON：`name` 固定为 `pixel-cli`，`version` 与 `src/Cargo.toml` 的包版本一致。

### `inspect <file>`

输出工程摘要：`path`、`name`、`canvas`、`colorMode`、图层/帧/Cel/调色板计数，以及逐图层与逐帧信息。

### `export <file> --output <png>`

导出单帧 PNG。参数：`--frame <N>`（默认 `0`）、`--scale 1|2|4`（默认 `1`）、`--overwrite`。会按工程背景色合成背景；输出 JSON 含 `path`、`frame`、`scale`、`width`、`height` 与像素哈希 `hash`。

### `qa <file>`

只读校验工程并输出 QA JSON。顶层字段：

| 字段 | 含义 |
|---|---|
| `ok` | 所有结构检查通过且无错误 |
| `path` | 工程路径 |
| `documentHash` | 工程内容哈希 |
| `document` | 与 `inspect` 同结构的摘要 |
| `checks` | 检查列表，`id` 固定为 `canvas`、`layers`、`frames`、`cels`、`tags`、`render`，每项含 `ok` 与 `detail` |
| `frameStats` | 逐帧透明统计（1x、不合成工程背景）：`index`、`id`、`durationMs`、`width`、`height`、`nonTransparentPixels`、`opaquePixels`、`semiTransparentPixels`、`empty` |
| `warnings` | 不阻断的提示，例如整帧完全透明、所有图层均隐藏 |
| `errors` | 阻断错误列表；非空时 `ok=false` 且进程退出 `6` |

结构检查覆盖：画布非零、图层 ID 唯一与组父链合法、帧 ID 唯一且时长非零、Cel 唯一与图层/帧引用完整且图像尺寸匹配、标签 ID 唯一与首尾帧顺序正确、逐帧可渲染。标签首帧晚于末帧会被判为错误。实现位于共享 crate `pixel-qa`，本地 MCP 的 `document.qa` 复用同一报告语义（`path` 为 `mcp://session`）。

### `batch <file> --out-dir <dir>`

一次打开工程：先做 QA，通过后导出所选帧 PNG 与精灵表 PNG+JSON，并把 QA、导出摘要与文件校验和合并成单个 JSON 输出。QA 失败时不创建输出目录、不写任何文件，直出 `{"ok":false,...,"outputs":[]}` 并以 `6` 退出。

参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--png-frames <列表>` | `0` | 要导出的单帧 PNG 索引，逗号分隔；文件名 `frame_0000.png`（按原工程帧索引补零四位） |
| `--frames <列表>` | 全部帧 | 精灵表包含的帧索引，按给定顺序导出；重复索引会报错（退出 `5`） |
| `--scale <N>` | `1` | 最近邻缩放：`1`、`2`、`4`、`8` |
| `--background` | 关 | 把工程背景色合成进 PNG 与精灵表；默认保留透明 |
| `--overwrite` | 关 | 允许覆盖已存在的输出文件；未开启时所有目标先预检，任一存在则整批不写并退出 `4` |
| `--preset <预设>` | `generic` | 精灵表 JSON 预设：`generic`（Pixweft 通用）、`aseprite-hash`（Godot）、`aseprite-array`（Unity） |
| `--columns <N>` | `0` | 列数；`0` 表示自动取 `min(8, 帧数)`，编码器会把列数限制在 `1..=帧数` |
| `--spacing <N>` | `0` | 单元格之间的透明间距 |
| `--margin <N>` | `0` | 整张精灵表四周的透明边距 |
| `--padding <N>` | `0` | 每帧四周的透明内边距 |
| `--extrude <N>` | `0` | 向 padding 内重复边缘像素的宽度；必须 `≤ padding` |
| `--name <名称>` | `sprite` | 精灵表名称（JSON 元数据与默认图片文件名主干）；需为单层安全文件名，≤120 字符 |
| `--image <文件名>` | `<name>.png` | 精灵表 PNG 文件名；需为单层安全文件名且以 `.png` 结尾，≤120 字符 |
| `--template <模板>` | `{name}_{index}` | 帧命名模板，支持 `{name}`、`{index}`（从 0）、`{index1}`（从 1）；≤120 字符；多帧时必须含 `{index}` 或 `{index1}` |

约束与行为：

- 所有参数与渲染在写入前校验/编码；帧索引越界、重复索引、`extrude > padding`、模板不合法、名称含路径穿越/分隔符、输出路径互相冲突都会以退出码 `5` 拒绝，且不会创建输出目录。
- 精灵表 JSON 文件名与 `--image` 同名、扩展名改为 `.json`；`sheet.format` 是 `generic` / `aseprite-hash` / `aseprite-array`。
- `sheet.frameIndices` 记录传入的帧顺序；精灵表 JSON 的帧名按所选顺序编号（`{index}`/`{index1}`），标签仅在两端的帧都位于所选范围内时写入。
- 输出 JSON 结构：

```json
{
  "ok": true,
  "file": "路径",
  "qa": { "...": "与 qa 子命令相同" },
  "sheet": {
    "format": "generic",
    "name": "sprite",
    "image": "sprite.png",
    "json": "sprite.json",
    "columns": 2,
    "rows": 1,
    "width": 8,
    "height": 4,
    "frameIndices": [0, 1]
  },
  "outputs": [
    {
      "kind": "framePng",
      "path": "输出路径",
      "bytes": 123,
      "sha256": "小写十六进制",
      "frameIndex": 0
    }
  ]
}
```

`outputs[].kind` 为 `framePng`、`spriteSheetPng` 或 `spriteSheetJson`；`bytes` 与 `sha256` 对应实际写入文件的字节数与 SHA-256。`outputs` 中的 `frameIndex` 仅单帧 PNG 条目提供。

### `schema [--command <id>]`

输出由 `pixel-core` 从 `Edit` 与 `COMMAND_VERSIONS` 生成的命令信封 JSON Schema（Draft 2020-12），成功时 `stdout` 为单个 JSON。默认覆盖当前全部 47 条命令；`--command <id>` 只导出指定命令，并裁剪未被引用的 `$defs`。未知命令 ID 退出 `3`，`stdout` 为空。

Schema 根包含 `$schema`、`type`、`oneOf` 与 `$defs`：每条命令分支描述完整信封（必需 `id`、`version`、`params`，可选 `expected_revision`），其中 `version` 列出该命令接受的线格式版本，`params` 包含字段、必需项、枚举与数值范围（如画笔尺寸 `1..=64`、帧时长 `1..=60000`、图层色标 `0..=7`）。WASM 导出 `command_schema_json()` 与 `command_schema_for_json(id)` 复用同一生成函数，不维护第二份手写命令清单。

### `verify-watermark <file>`

检查 Pixweft 导出的 PNG/APNG 中是否带有不可见追踪 ID，返回 `found` 与 `exportId`；不可读 PNG 退出 `3`。

## 当前不做

- 不提供编辑/绘制命令、不修改工程、不写作者元数据/可见署名/追踪 ID，也不导出 GIF、APNG、交付档案 ZIP 或 `.aseprite`。
- 不把 CLI 打包进安装包或发布流水线；是否随版本分发单独评估。
- CLI 本身不提供脚本宿主或 MCP 接口；本地工具调用入口由独立的 `pixel-ai` 提供，见 [MCP.md](MCP.md)。