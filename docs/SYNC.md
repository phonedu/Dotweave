# 同步模块（开发者说明）

本页给维护者/贡献者说明 `src/web/sync/` 的模型、状态与测试边界；用户可见行为与边界见 [DATA-AND-SYNC.md](DATA-AND-SYNC.md) 与 [LIMITS.md](LIMITS.md)。

## 当前范围

- 同步功能面向桌面/Android 壳；同步后端按运行环境提供：桌面/Android 壳提供 **Gitee Contents API**、**GitHub Contents API** 与 **WebDAV**（设置页选项；WebDAV 请求走壳层 Rust 原生命令 `sync_http_request`，绕过 WebView CORS，保持 TLS 校验、不跟随重定向；真实坚果云已在桌面壳与 Android 真机壳内完成端到端验证）；官网 `/app/` 测试入口不作为同步服务承诺（现有浏览器代码仍保留 Gitee/GitHub 测试入口，不新增功能、不提供 WebDAV）。不可用的后端由 `backends.js` 的 `availableProviders(isShell)` / `isProviderAvailable(provider, isShell)` 判定。一次同步可以覆盖**整个本机工程库**（`projects/<projectId>.pxproj`，单文件上限 2 MiB）。
- 「同步全部工程」处理工程库里全部记录；「立即同步当前工程」只处理当前标签，用于刚改完就想对齐的场景。
- 同步核心已按 v2 多后端状态设计：每个后端独立保存基线和上次结果，切换后端不丢旧基线；新增后端（如 S3）复用同一核心与 provider 契约。
- 同步是**整文件、非实时、不自动合并**：冲突保留副本；删除不自动传播；首同步不静默覆盖；只在应用打开时运行。
- 只同步已保存的 `.pxproj` 工程记录；不同步主题、界面偏好、本地作者档案、缩略图、撤销历史或草稿。

## 身份与远端布局

- **工程身份**：`.pxproj` manifest 内的 `projectId`（1–64 位 ASCII 字母/数字/`_`/`-`）；改名不改远端 key、不新建远端文件。
- **内容指纹**：整份 `.pxproj` 字节的 SHA-256 十六进制；任何字节变化（包括作者字段）视为同一工程的内容更新。
- **远端修订**：provider 返回的 `sha`/ETag（Gitee/GitHub 为 Contents API 文件 sha，WebDAV 为服务端原始 ETag token，保留引号与否）；用于条件写，不以时间判断冲突。
- **远端路径**：`projects/<projectId>.pxproj`；旧版按工程名命名的文件仅在字节相同时被认领，不静默覆盖。
- **冲突副本**：`projects/<projectId>-conflict-<本地内容 hash 前 8 位>.pxproj`；冲突 key 不参与普通 `projectId` 认领与全量扫描，避免循环同步。

## 本地状态

| localStorage key | 内容 |
|---|---|
| `pixeltool:sync:v2:state` | `{ version: 2, activeBackendId, backends }`；每后端 `config`、`baselines`（按 `projectId`）与 `lastRun`，**不含令牌** |
| `pixeltool:sync:v2:secrets` | 每后端凭据对象：只保留 `token`/`username`/`password`/`accessKey`/`secretKey`/`passphrase` 等非空字符串字段（其它字段与嵌套对象丢弃）；当前仍为 localStorage 明文，壳/浏览器之间不共享；系统安全存储评估结论见 [SECURITY.md](../SECURITY.md)，尚未接入钥匙串 |
| `pixeltool:sync:device` | 本机随机设备短 ID，仅写基线元数据 |

- `backendId` 由 provider + 连接身份确定性生成（当前为 `gitee:<owner/repo>`、`github:<owner/repo>` 或 `webdav:<规范化URL>`；非默认 base/remoteDir 会附加到 ID），不含令牌；换令牌/同后端密码保持同一后端，换仓库/地址/目录得到新后端并保留旧基线。
- 旧版 `pixeltool:sync:cred` / `pixeltool:sync:state` 首次读取时迁移为一个后端；新状态持久化成功后才清理旧键，迁移失败保留旧键。格式错误的旧凭据不会阻断启动或清除流程。
- 基线字段：`projectId`、`remoteKey`、`remoteSha`、`contentHash`、`name`、`syncedAt`、`deviceId`；时间只用于展示/诊断，不参与冲突判断。
- 凭据边界：`saveCredentials` 允许同一后端留空沿用已存凭据（Gitee/GitHub 为 token，WebDAV 为用户名与密码；新后端留空拒绝）；设置页只回填 provider/repo 且秘密输入框置空并显示「已保存（留空保持不变）」，保存后清空输入；`clearBackendCredentials(backendId)` 只清除该后端凭据、保留配置/基线与其它后端；`redactSecrets`/`redactErrorMessage` 从错误文本移除已存秘密、URL 凭据与查询参数秘密，状态与日志只用脱敏后的文本。

## 模块拆分

| 文件 | 职责 |
|---|---|
| `config.js` | 常量、旧/新 localStorage key、默认限制 |
| `provider.js` | 错误码（`auth`/`too-large`/`conflict`/`not-found`/`network`/`remote`/`invalid`/`storage`）、`SyncError`、凭据字段白名单 `sanitizeSecret` 与文本脱敏 `redactSecrets` |
| `gitee.js` | Gitee Contents API provider：`list/get/put(key, bytes, sha)/remove/probe/capabilities` |
| `github.js` | GitHub Contents API provider：同一契约；`Bearer` 鉴权、blob sha 条件写、>1 MiB 走 blob API、首次写入用占位文件建目录 |
| `webdav.js` | WebDAV provider：同一契约；`PROPFIND Depth:1` 列目录、`HEAD`+`GET` 读取、逐级 `MKCOL` 建目录、`PUT` 新建 `If-None-Match: *` / 更新 `If-Match: ETag`、`DELETE` 条件删除、HTTP Basic 鉴权；兼容 `PUT`/`HEAD` 无 ETag 时回退 `PROPFIND` 且 ETag 原样保留；浏览器 CORS 与自签 TLS 边界见下 |
| `backends.js` | 后端配置校验与确定性 `backendId` |
| `state.js` | v2 状态/凭据读写（凭据字段白名单归一与畸形容错）、旧单后端迁移、按后端基线与 `lastRun`、秘密值收集用于脱敏 |
| `core.js` | 无副作用整文件决策、冲突 key、守卫与后端级规划（支持按工程指定远端 key，用于旧版按名文件的认领） |
| `library.js` | 工程库级纯逻辑：计划分类、计数、首同步预览文案、按工程标脏（`markDirtyProjects`）与标记后台标签占用（`markOpenProjects` / `deferBackgroundDownloads`） |
| `index.js` | 控制器门面：组合 provider + state + core，保留旧导出以兼容设置页/自动保存/拉取；自动推送按工程排队 |

`core.js` 不访问 DOM、`fetch` 或 storage；provider 只移动字节，不解释业务；控制器负责把计划落到条件写与基线。

## WebDAV 后端边界

- **协议**：地址必须是 `http(s)://` 且不含账号密码、查询参数或锚点（账号密码放独立凭据栏）。远端目录默认 `projects`，首次写入按层级 `MKCOL` 创建；创建用 `If-None-Match: *`，更新/删除用 `If-Match: <ETag>`，服务端返回 412 时映射为条件写冲突由同步核心按既有冲突流程处理；ETag 原样保留（标准带引号或部分服务端的裸 token 均可，不擅自改写），`PUT`/`HEAD` 未返回 ETag 时回退 `PROPFIND` 列表取最新 ETag，仍取不到时失败关闭，避免无保护覆盖。
- **列目录/读取**：`PROPFIND Depth: 1` 只接受 `.pxproj` 且返回有效 ETag 的普通文件；读取先 `HEAD` 检查存在与大小上限，再 `GET` 读取字节并取 ETag；401/403 映射为认证失败，404 映射为不存在，超 2 MiB 在请求前/响应后失败关闭，非法 key 拒绝。
- **鉴权**：HTTP Basic（用户名 + 密码/应用密码）；`Authorization` 只放请求头，不写入 URL、状态、错误文本或日志；设置页不回显已存用户名/密码。
- **浏览器/PWA 边界**：网页/PWA 设置页不提供 WebDAV 选项（选项禁用并隐藏，保存入口也会拒绝），改用 Gitee/GitHub 等支持浏览器跨域的后端；`isProviderAvailable('webdav', false)` 为假。跨源 WebDAV 本身必须由服务端响应 CORS 预检，并允许 `PROPFIND`、`MKCOL`、`PUT`、`DELETE`、`GET`、`HEAD` 方法与 `Authorization`/`Depth`/`If-Match`/`If-None-Match` 请求头；服务端不允许 CORS 时浏览器会直接拦截，本模块不绕过。坚果云实测未返回任何 CORS 响应头，因此网页端/PWA 当前不能直连坚果云，应改用 GitHub/Gitee 等支持跨域的后端；桌面/Android 壳保留 WebDAV 设置选项，并在壳层改用 Rust 原生命令发送请求（`src/web/sync/transport.js` → `sync_http_request`），不再受浏览器 CORS 限制。
- **自签 TLS 边界**：浏览器/WebView 会拒绝不受信任或自签的 HTTPS 证书，本模块不关闭 TLS 校验；桌面/Android 壳的原生传输同样保持 rustls 证书与主机名校验、不跟随重定向。桌面壳沿用系统信任库，需使用受系统信任的证书或可信反向代理；Android 壳的原生传输使用内置 Mozilla webpki 根证书（`webpki-roots`）校验，不读取系统额外安装的 CA，自签证书同样不会被绕过。桌面/Android 壳 CSP 为 WebDAV 允许 `http:`/`https:` 连接源。

## 工程库同步（全部本地工程）

- **一次覆盖全库**：`syncLibrary({ projects, confirm })` 由壳层列出本机全部记录（含内容 hash 与字节），控制器读远端清单后逐个规划；只写远端、拉取与冲突判定都在这里，本机记录由壳层写。
- **首同步预览**：某个后端还没有任何基线时，第一次同步只返回预览（将上传/将导入/将冲突的项目清单），**不写远端**；用户确认后带 `confirm: true` 重跑才落盘。
- **删除不传播**：本机删掉的工程不会删远端文件，只在状态里记「本地已删除，未传播到云端」；远端缺文件也不自动重建，记「云端缺失，未自动重建」。
- **冲突不覆盖**：双方都改过时，本机内容上传成确定命名的冲突副本；已打开的工程载入远端版本，未打开的工程保留本机内容并在状态里报冲突，不静默覆盖本机记录。
- **云端导入只新建**：远端独有工程按文件内 `projectId` 复制进本机库作为新记录；本机已有同 id 记录则跳过，不覆盖。
- **脏文档跳过**：**按工程**判定——任一打开的标签（前台或后台）还有未保存改动，这个工程本次既不上传也不拉回，状态记「有未保存改动，本次跳过」；写入尚未落盘的标签仍是未保存状态，同样按未保存处理，避免把上一版字节当成当前内容上传或被远端覆盖。
- **后台标签占用不覆盖**：工程还在后台标签打开时，云端更新（`download`）在规划阶段被延后为 `deferred`（原因 `open-in-background`），壳层不覆盖本机记录、不推进基线，状态记「在后台标签打开，未覆盖；关闭该标签后再同步」，同步完成提示里说明有几个在后台标签打开；关闭该标签后再同步即正常拉取，干净的后台工程本机改动仍照常上传。壳层在落库前再查一次后台标签（防止同步等待期间切换标签），命中则不写记录、不推进基线并计入跳过的数量。同一个工程同时在活动与后台标签时也不覆盖。
- **状态可见**：设置页「工程库同步」显示本机工程数、已同步数、待上传/待拉取/待导入/冲突/跳过计数与上次同步时间；首页同步角标带已同步数量。

## 自动推送队列

- 保存成功后按**工程**排队推送：每个工程有自己的待推送槽位、自己的去抖（约 3 秒）和自己的最小间隔（约 30 秒）。一个工程的保存不会顶掉另一个工程待推送的内容，各自的限速也互不影响。
- 同一工程连续保存只推最新字节；推送按顺序执行（一次一个），避免并发写基线，因此单个慢速推送（有请求超时上限）会推迟排在它后面的工程。
- 队列只在本机应用打开时有效；壳层不做后台自动保存，后台标签的改动在**切换离开**该标签并保存成功之后才入队上传。关闭有未保存改动的后台标签前先保存该标签：走同一保存队列、同一冲突检测，用该标签自己的会话生成字节与缩略图，保存失败则取消关闭并提示；后台保存不会清掉活动文档的退出草稿、不会把「上次打开」指向后台工程，也不改变活动文档的未保存状态；保存成功后同样按工程排队推送。

## 真实仓库与真机验收

- **环境**：PC 端用同一份 Web 壳当设备 A，设备 B 是 Android arm64 真机；远端是真实 GitHub 私有仓库（Contents API）。验收覆盖：首同步只出预览、确认后才写远端；`.keep` 占位先建 `projects/` 目录；云端独有工程只新建本机记录；两端同改同一工程时检出条件写冲突并生成确定命名的冲突副本，随后收敛到同一远端修订；本机删除不传播；1.6 MB 工程经 `git/blobs` 回读且 SHA-256 一致；陈旧 sha 条件写报冲突、正确 sha 写入成功；超过 2 MiB 本地失败关闭。
- **Gitee**仍只有 fake server 模拟测试；**WebDAV** 已用真实坚果云（`https://dav.jianguoyun.com/dav/`）通过原生 Node `fetch` 完成协议层探测：逐级 MKCOL、`PROPFIND` 列目录、`PUT If-None-Match: *` 新建、`PUT If-Match` 条件更新、过期 ETag 返回 412、`DELETE If-Match` 清理均通过；该服务端不返回 CORS 头且 ETag 为无引号 token，网页/PWA 已不提供 WebDAV 设置项；桌面壳与 Android 真机壳内均已完成真实坚果云端到端验证（首同步预览确认后上传并导入云端独有工程、编辑后自动推送、刷新云端列表、退出重开凭据保留、再次同步不重复上传且状态收敛）；Android 原生传输使用内置 Mozilla webpki 根证书校验（修复未初始化平台 verifier 导致请求不返回的问题）。浏览器/PWA 端到端仍未验收（见 [LIMITS.md](LIMITS.md)）。
- 验收暴露并已修复两处：同步落库后首页工程列表不刷新；单工程自动推送丢掉条件写时界面无提示。

## 决策与守卫

| 本地 | 远端 | 基线 | 动作 |
|---|---|---|---|
| 有，与远端同 hash | 有 | 任意 | `equal`（首次接触则认领基线，不写远端） |
| 有，仅本地变 | 有，sha 与基线一致 | 有 | `upload`（条件写带旧 sha） |
| 有，仅远端变 | 有，sha 与基线不同 | 有 | `download`（本地无未保存改动时） |
| 有，仅远端变，工程在后台标签打开 | 有 | 有 | `deferred`（`open-in-background`）：不覆盖本机记录，关闭该标签后再同步 |
| 有，双方都变且不同 | 有 | 有 | `conflict`（先上传确定命名的冲突副本，再拉取远端版本） |
| 有 | 无 | 有 | `remote-missing` 守卫：不自动重建、不删除本地 |
| 有 | 无 | 无 | `create`（首次上传） |
| 无 | 有 | 有 | `local-deleted` 守卫：不自动删除远端、不自动复活 |
| 无 | 有 | 无 | 首次接触：远端优先，预览/确认后导入为新本地记录 |
| 有，与远端不同 | 有 | 无 | 首次接触冲突：保留双方，不静默覆盖 |
| 本地有未保存改动 | 任意 | 任意 | `deferred`：不覆盖编辑中的文档 |

- **删除**：核心不调用 provider `remove` 自动删除远端；本地删除工程不会删除远端文件。
- **条件写冲突**：`put` 返回冲突（如 Gitee 400/409、GitHub 409/422、WebDAV 412）时重新读远端再分类；只有读回确认成功才推进基线。
- **并发**：同步等待期间切换后端或保存其他工程不会用旧快照覆盖状态；基线/上次结果按发起同步的 `backendId` 写回，即使期间切换了 active 后端。

## 测试

- `npm run test:sync`（当前 100 项）运行 `scripts/sync-provider.test.mjs`、`scripts/sync-core.test.mjs`、`scripts/sync-matrix.test.mjs`、`scripts/sync-library.test.mjs`、`scripts/sync-github.test.mjs`、`scripts/sync-security.test.mjs` 与 `scripts/sync-webdav.test.mjs`，覆盖：
  - Gitee provider 请求/条件写/错误映射/大小上限/路径安全；自动推送按工程排队（先后保存的两个工程都被推送，不互相顶掉）；
  - `core.js` 三态决策表、首次接触、冲突 hash key、冲突副本不认领、远端缺失/本地删除/脏文档守卫、后端规划；
  - `scripts/sync-library.test.mjs`：全库首同步只给预览不写远端、确认后上传全部本机工程、云端独有工程走导入不改本机、远端改动拉回、双方都改生成冲突副本且本机不被覆盖、本机删除不删远端、远端缺失不自动重建、脏工程跳过（含后台标签有未保存改动的工程）、按工程标脏、后台标签打开的工程不拉取覆盖且基线不变、关闭后再同步可拉回、干净的后台工程仍可上传、`markOpenProjects`、工程库状态计数；
  - `scripts/save-coordinator.test.mjs`：后台文档单独保存只写自己的字节、不动活动文档的未保存状态；
  - e2e：关闭有未保存改动的后台标签前保存该标签且不改「上次打开」；工程库同步遇到后台标签打开的工程不覆盖本机记录、toast 报告跳过，关闭该标签后再同步可拉回；
  - `scripts/sync-github.test.mjs`：GitHub provider 契约、首写建目录、blob sha 条件写与陈旧 sha 冲突、目录列举与 base64 解码、>1 MiB 走 blob API、超限与 401 映射、非法 key 拒绝、令牌只出现在鉴权头、Gitee/GitHub 切换后各自基线独立、GitHub 全库上传；
  - v2 状态读写、旧单后端迁移（含畸形旧凭据与写入失败保留旧键）、后端切换保留基线、换 token 保留后端、移除后端回退；
  - 切换后端同内容认领不重复上传、条件写冲突后的重读/基线推进、并发切换后端时基线写回原后端、`deferred`、云导入/拉取的 `backendId` 透传；
  - `scripts/sync-webdav.test.mjs`：WebDAV 仅在桌面/Android 壳可用而网页/PWA 不可用；WebDAV 地址/后端 ID 规范化与非法地址拒绝；fake WebDAV 上 MKCOL 逐级建目录、`If-None-Match: *` 新建与重复创建冲突、`If-Match` 更新/陈旧 ETag 412、HEAD+GET 读取与 ETag、PROPFIND 只列 `.pxproj`、DELETE 条件删除、401/403 认证映射、超限与非法 key、Basic 凭据只放请求头、WebDAV 凭据按后端隔离/不回显/留空沿用、库同步上传与无变化跳过；
  - 测试矩阵（`scripts/sync-test-support.mjs` 提供内存 storage/provider、fake Gitee HTTP 与 fake WebDAV 条件服务器）：provider 能力契约（条件写/缺失/超限/断网/返回副本）、WebDAV `MKCOL`/`PUT`/`If-Match`/`If-None-Match`/ETag/`PROPFIND`、首同步只创建一次与预览、双设备拉取后编辑收敛、双设备冲突副本确定 key、陈旧 sha 条件写不推进基线、删除守卫不发远端删除、断网失败基线不变可重试、切换后端同内容认领并保留两边基线。
- `scripts/sync-security.test.mjs`：secrets 按后端隔离且不混入 state、按后端清除只删该后端凭据并保留基线与其它后端、留空 token 仅对同一后端沿用/新仓库留空拒绝、`credentialInfo` 不含 token、畸形 secrets 容错与字段白名单、`redactSecrets`/`redactErrorMessage` 脱敏；
  - e2e：设置页保存 token 后输入框清空、重开设置不回显已存 token（只显示「已保存」占位），留空保存沿用已存 token，换新仓库留空被拒绝；网页/PWA 下 WebDAV 选项被禁用隐藏，模拟桌面壳能力后 WebDAV 表单显示用户名/密码栏、保存后不回显、重开设置保留地址且秘密输入框为空；
  - 测试全部使用内存 storage 与 fake `fetch`/fake provider，不触碰真实工程或真实令牌；`scripts/e2e.mjs` 覆盖 Gitee 设置与云列表导入、GitHub 后端切换、WebDAV 设置表单（仅模拟桌面壳）、全库首同步预览确认、同步后刷新首页工程列表，以及「推送没上云时给出提示」。
- 新增 provider 时应先补 provider 契约测试，再复用 `sync-test-support.mjs` 的内存/fake HTTP/WebDAV 基座与矩阵测试；涉及数据安全/协议变更时交付前做只读检查。
