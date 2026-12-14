# 安全策略

## 报告问题

- **安全漏洞/隐私问题**：请使用本仓库的 GitHub Security Advisories 私密报告；不要在公开 Issue 中粘贴利用细节、真实作品或令牌。
- 普通 bug：开 GitHub Issue，附版本（`BUILD`）、浏览器/系统、复现步骤与错误信息。
- 不要用真实作品做复现材料；尽量用临时构造的样本。

## 威胁模型与边界

Dotweave 是**本地优先**应用：无账号、无后端、无遥测；工程默认只存在当前浏览器 IndexedDB。跨设备通过手动导出 `.pxproj` 或用户主动配置自己的 Gitee 私有仓库完成。

### 数据在哪里

| 数据 | 位置 | 说明 |
|---|---|---|
| 工程记录/元数据投影 | IndexedDB `pixeltool` → `projects` / `projectMeta` | 本机；首页只读元数据投影 |
| 恢复快照 | IndexedDB `snapshots` | 最近 3 槽；>8 MiB 不存 |
| 退出草稿 | localStorage `pixeltool:draft` | 页面隐藏/关闭写入，≤1 MiB |
| 自定义主题/背景资源 | IndexedDB `themes` / `themeAssets` | 不进工程、不同步 |
| 偏好/作者档案/追踪台账 | localStorage | 只存本机；作者签名图只用于导出 |
| 同步凭据 | localStorage `pixeltool:sync:cred` | Gitee 仓库与私人令牌；**无加密**，只对目标仓库授权，可随时撤销/清除 |
| 同步远端 | 用户的 Gitee 私有仓库 `projects/<projectId>.pxproj` | 默认关闭；单工程 ≤2 MiB |
| 导出文件 | 浏览器下载目录 | `.pxproj` / `.pxproj.zip` / PNG/GIF/APNG/精灵表/ZIP |

清除站点数据会丢失本机工程、快照、主题与同步凭据；唯一完整的跨设备备份是导出的 `.pxproj`。

### 已有缓解

- **恶意 `.pxproj`**：拒绝 ZIP64、路径穿越/绝对路径/反斜杠/冒号/控制字符、重复 JSON 键与重复 ID；限制条目数、单条目大小、manifest/palette 大小、总解压/解码像素与容器大小（详见 [docs/FORMAT.md](docs/FORMAT.md)）。保存前同样执行读取预算检查。
- **恶意 PNG**：魔数识别；限制尺寸/像素/输入大小；16-bit 降为 8-bit；畸形输入拒绝且不改当前文档。
- **导出/署名/追踪 ID**：署名与元数据只作用于导出缓冲/文件，不改文档；追踪 ID 仅透明背景 PNG/APNG/精灵表，明确不承诺抵抗缩放/重编码/裁剪/调色板量化。
- **名称/文本**：工程名、图层名、标签名等通过 `textContent` 进入 DOM，不拼 `innerHTML`。
- **多标签/同步竞态**：后写方另存冲突副本，不静默覆盖；拉取遇绘制/保存/未保存改动会取消并提示。
- **无遥测、无崩溃上报、无第三方分析脚本**；Gitee 同步仅在用户配置后发生。
- **离线壳**：Service Worker 使用 network-first 与版本号；陈旧缓存排查见 [docs/RECOVERY.md](docs/RECOVERY.md)。

### 明确不承诺

- 不做静态加密、账号/权限、端到端加密或恶意文件病毒扫描；设备/浏览器扩展被攻破不在保护范围。
- 局域网 `serve:web` 仅用于开发/真机验收，**无认证**，用完应立即关闭。
- 第三方平台可能剥离导出文件的元数据；追踪 ID 对缩放、裁剪、有损重编码不保证可读。
- 当前不提供公开漏洞赏金或一对一支持；响应尽力而为。
