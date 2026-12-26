# 本地 MCP（`pixel-ai`）

`pixel-ai` 是 Pixweft 的只监听本机的 MCP 服务：通过 JSON-RPC 2.0 / Streamable HTTP `POST /mcp` 暴露一组最小工具，供本地脚本或 agent 精确读写、预览、撤销和校验当前内存中的工程。

- 只监听 `127.0.0.1`，没有外联请求、模型、账号、遥测或云端上传。
- 只在内存中编辑文档，**不写工程文件或导出文件**；退出进程即丢失未保存状态。
- 仅从源码构建，不随桌面/Android 安装包分发；不改 Web/桌面/Android UI。
- 与 `pixel-cli` 共用 `pixel-qa` 的报告语义和 `pixel-core::schema` 的命令 schema，不维护第二份手写契约。

## 构建与启动

```bash
cd src
cargo build -p pixel-ai
./target/debug/pixel-ai --port 0
```

Windows 下可执行文件为 `src\target\debug\pixel-ai.exe`。

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port <N>` | `0` | 监听端口；`0` 由系统分配空端口，仍绑定 `127.0.0.1` |
| `--token <值>` | 环境变量 `PIXWEFT_MCP_TOKEN` 或随机 64 位十六进制 | 请求鉴权 token，至少 16 字符，不含空白/控制字符 |
| `--pair-code <值>` | 环境变量 `PIXWEFT_MCP_PAIR_CODE` 或随机 16 位十六进制 | 首连确认码，至少 8 字符，不含空白/控制字符 |
| `--project <file>` | 无（默认 64×64 空白工程） | 启动时只读打开的 `.pxproj`；这是进程唯一的文件输入，工具不接受路径参数 |
| `--max-body <字节>` | `1048576`（1 MiB） | HTTP 请求体上限 |

启动后 `stdout` 只输出一行启动 JSON（随后只等待连接）：

```json
{
  "ok": true,
  "url": "http://127.0.0.1:43123/mcp",
  "host": "127.0.0.1",
  "port": 43123,
  "token": "…",
  "pairCode": "…",
  "protocols": ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"],
  "tools": 25
}
```

`token` 与 `pairCode` 只用于本机客户端首次连接；不会写入请求日志或 stderr。服务单线程按顺序处理连接，一次请求一条连接（`Connection: close`）。

## 传输与协议

- `POST /mcp`，`Content-Type: application/json`（允许带 `; charset=utf-8`），必须有 `Content-Length`；不接受 `Transfer-Encoding`，不支持 CORS，也不提供 `GET`/SSE 长连接。
- 请求头 `Host` 必须与监听地址一致：`127.0.0.1:<port>` 或 `localhost:<port>`。若带 `Origin`，只接受 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`。
- 鉴权二选一：`Authorization: Bearer <token>` 或 `X-Pixweft-Token: <token>`，使用常量时间比较。
- 首次连接必须在 `initialize` 请求上带 `X-Pixweft-Confirm: <pairCode>`。确认前的其他请求一律拒绝；确认成功后同一进程内不再要求该头。
- 通知（无 `id` 的 JSON-RPC 消息）返回 HTTP `202` 且响应体为空；已知/未知 `notifications/*` 都不产生 JSON-RPC 响应。
- 语义错误（未知方法、参数错误、未知工具、未确认版本等）用 HTTP `200` + JSON-RPC `error` 返回；传输/鉴权/来源错误使用对应 HTTP 状态码（`400/401/403/404/405/408/411/413/415/431`）+ 带 `error` 的 JSON。
- 响应固定带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Connection: close`。

### 方法

| 方法 | 行为 |
|---|---|
| `initialize` | 协商协议版本；返回 `protocolVersion`、`capabilities.tools.listChanged=false`、`serverInfo {name:"pixel-ai",version}`。`params.protocolVersion` 必须是 `2024-11-05`、`2025-03-26`、`2025-06-18`、`2025-11-25` 之一，否则 `-32602` |
| `notifications/initialized` 等通知 | HTTP `202`，空响应体 |
| `ping` | 返回 `{}` |
| `tools/list` | 返回固定顺序的 25 个工具定义（含 `inputSchema`） |
| `tools/call` | `params: {name, arguments}`；未知工具返回 JSON-RPC `-32602`；工具业务错误放在结果的 `isError: true` 中 |

错误码：`-32700` 解析失败（HTTP 400）、`-32600` 非法请求、`-32601` 方法不存在、`-32602` 参数或工具名非法；传输层使用 `-32001`（未首连确认/确认码错误，HTTP 403）、`-32002`（token 缺失或错误，HTTP 401）、`-32003`（Host 非法，403）、`-32004`（Origin 非法，403）、`-32005`（请求体超限，413）。

### 工具结果与错误

成功时 `tools/call` 返回 MCP 结果对象，文本块是一个 JSON 字符串：

```json
{ "content": [{ "type": "text", "text": "{\"ok\":true,…}" }], "isError": false }
```

- `document.render` 的 `content[0]` 是 `{"type":"image","mimeType":"image/png","data":"<base64>"}`，`content[1]` 是文本元数据。
- `document.qa` 的文本 JSON 就是 QA 报告本身（`path` 固定为 `mcp://session`，其余字段与 `pixel-cli qa` 完全一致，见 [CLI.md](CLI.md)）。
- 业务失败返回 `isError: true`，文本 JSON 形如 `{"ok":false,"error":{"code":"…","message":"…"}}`。常见 `code`：`invalid`、`not_found`、`conflict`、`unknown_command`、`unsupported_version`、`render_error`、`no_previous_revision`、`confirmation_required`、`confirmation_invalid`、`confirmation_expired`、`internal`。

## 安全与确认边界

1. **仅回环**：socket 只绑定 `127.0.0.1`，并在接受连接后再次检查对端地址为回环地址。
2. **token 必选**：缺失或错误 token 在读取请求体前拒绝。
3. **Host/Origin 白名单**：只允许当前本地端口的精确值，防止 DNS 重绑定与跨站请求。
4. **首连确认**：`initialize` 必须带正确 `X-Pixweft-Confirm`，且必须为有 `id` 的请求；错误版本不会把会话置为已确认。
5. **请求体上限**：默认 1 MiB，读取前根据 `Content-Length` 拒绝超限请求；请求头上限 16 KiB；读写超时 10 秒。
6. **工具不接受文件路径**：所有工具的 `arguments` 都按白名单字段校验；`document.export`/`document.render` 只返回 base64，不落盘；只有启动参数 `--project` 能读取一个工程文件。
7. **二次确认**：以下操作首次调用返回 `confirmation_required` 与一次性 `confirmationToken`（60 秒有效、单进程同时只保留一个待确认操作），必须用**完全相同的工具名和去掉 `confirm` 后的参数**重试并在参数中带 `confirm: "<token>"`；token 绑定参数指纹，消费后失效：
   - `document.create` 在当前文档有未保存改动时（当前内容哈希不等于创建/打开时的基线哈希）。
   - `transaction.apply` 的 `commands` 数量大于 8 时。
8. **无外联**：服务只做本地 socket 读写与内存计算，不发起任何 DNS/HTTP 请求，不加载模型，不读取环境变量之外的凭据。

## 工具集（25 个）

### 文档与历史

| 工具 | 参数 | 结果与说明 |
|---|---|---|
| `document.create` | `width?`、`height?`（1..1024，默认 64）、`name?`（1..200 字节，默认 `Untitled`）、`confirm?` | 新建空白工程：白色背景、1 个图层 `L1`、1 个帧 `F0`、1 个透明 Cel `C0`、默认调色板。成功更新基线为干净状态、清空历史与快照，返回 `revision`、`documentHash`、`dirty:false`、`history` 与 `document` 摘要 |
| `document.inspect` | 无 | 返回 `revision`、`documentHash`、`baselineHash`、`dirty`、`history {undo,redo,bytes}`、`snapshotRevisions`、`document`（与 CLI `inspect` 同结构）、`tags`、`palette.colors` |
| `document.render` | `frame?`（默认 0）、`scale?`（`1`/`2`/`4`，默认 1）、`background?`（默认 `false`） | 渲染一帧 PNG 图片块 + 文本元数据（`frame/scale/width/height/bytes/pixelHash/background/revision`）；`background:true` 时按工程背景色合成 |
| `document.export` | `frame?`、`scale?`、`background?`（默认 `true`，与 `pixel-cli export` 一致） | 不写文件，返回 `width/height/bytes/pixelHash/pngBase64/background/revision` |
| `document.qa` | 无 | 复用 `pixel-qa` 的只读结构/渲染检查，返回与 CLI QA 相同语义的报告 |
| `document.diff` | `fromRevision?`、`toRevision?` | 对保留的最近快照（最多 16 个，并受约 128 MiB 估算内存预算约束，至少保留最新两个）做结构与逐帧渲染像素对比。无参数时比较上一个快照与当前快照；只给 `fromRevision` 时至当前；只给 `toRevision` 时与其前一个保留快照比较。返回 `identical`、`fromRevision/toRevision/fromHash/toHash`、`name/canvas/background` 变化、`layers/frames/cels/tags/palette` 结构差异、`pixels {comparable,totalChangedPixels,bounds,changedFrames}`（像素对比只覆盖两快照共有的帧索引）。画布尺寸变化时 `comparable:false` 且不比较像素 |
| `transaction.apply` | `commands`（1..64 条命令信封）、`confirm?` | 每条按 `pixel-core::wire::decode` 校验后，在同一个 `Editor` 事务中原子执行，合并为一步撤销；任一命令失败则整体回滚并返回对应 wire 错误码。命令可带自己的 `expected_revision`。超过 8 条需二次确认 |
| `history.undo` | `steps?`（1..100，默认 1） | 撤销指定步数；可用步数不足时整次拒绝且不改状态；返回 `undone`、`revision`、`documentHash`、`dirty`、`history` |
| `history.redo` | `steps?`（1..100，默认 1） | 重做指定步数；规则同上，返回 `redone` 等 |
| `selection.mask` | `kind`（`rect` 或 `ellipse`）、`x`、`y`、`width`、`height`（1..1024） | 返回 `mask`（`SelectionMask` JSON：`bounds` 与可选的 1-bit `bits`）、`count`、`bounds`、`empty`；不修改文档 |

### 命令直通工具（15 个）

每个工具等价于一条 `pixel-core` 编辑命令，独立成为一步撤销。参数就是该命令 `params` 的字段（平铺在 `arguments` 中，不是嵌套 `params`），另可加 `expectedRevision`（≥1，映射到信封的 `expected_revision`）。工具 `inputSchema` 从 `pixel-core::schema::command_schema_for(id)` 的对应分支派生，并注入共享 `$defs`。

- 图层：`layer.add`、`layer.update`、`layer.remove`
- 帧：`frame.add`、`frame.remove`、`frame.set_duration`
- Cel/像素：`cel.set_pixels`、`cel.paint_pixels`、`cel.stroke`、`cel.fill_rect`、`cel.flood_fill`、`cel.clear_rect`、`cel.move_selection`
- 调色板：`palette.set`、`palette.replace`

命令直通成功返回 `{"ok":true,"revision","changed","layers","frames","documentHash","dirty","history"}`（`changed` 为受影响矩形或 `null`）。参数结构与版本以 `pixel-cli schema --command <id>` 为准；未知参数（包括任何 `path`/`file` 字段）直接以 `invalid` 拒绝。

## 离线评测

```bash
npm run test:ai
```

脚本 `scripts/pixel-ai-eval.mjs` 会启动真实 `pixel-ai` 二进制，通过 `POST /mcp` 执行 30 条离线用例（协议、25 个工具、diff/QA、事务原子性、撤销/重做哈希、首连/覆盖/批量确认），逐条输出 `PASS/FAIL` 与通过率。门禁阈值为 80%，当前用例目标为 30/30。

## 当前不做

- 不做 SSE/GET 流、多会话并发、`resources`/`prompts`/`sampling`/`roots` 能力、工具列表动态变更通知。
- 不把 `pixel-ai` 打进安装包，不提供常驻守护进程/托盘/自动启动；需要时手动运行。
- 不提供文件写入/导出落盘、工程持久化、云端同步、账号、内置模型或外联网络调用。
- 不改变 `.pxproj`、命令 wire 格式、命令版本表或既有 CLI/UI 语义。

测试与门禁位置见 [TESTING.md](TESTING.md)；命令和 CLI 契约见 [CLI.md](CLI.md)。