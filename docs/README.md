# 文档地图

Pixweft的公开文档分为用户文档与开发者文档；全部文档自包含，不引用内部流程文件。

## 用户文档

| 文档 | 内容 |
|---|---|
| [USER-GUIDE.md](USER-GUIDE.md) | 第一次使用、工具、图层/帧、选区、导入导出、主题、触控与快捷键 |
| [FEATURES.md](FEATURES.md) | 产品概念、能力清单、适用/不适用 |
| [DATA-SAFETY.md](DATA-SAFETY.md) | **数据安全总说明：导入=复制、删除/迁移边界、备份/恢复与同步约定** |
| [DATA-AND-SYNC.md](DATA-AND-SYNC.md) | 数据位置、备份、`.pxproj`、私有仓库同步与冲突副本 |
| [RECOVERY.md](RECOVERY.md) | 常见恢复、陈旧缓存、故障排查 |
| [LIMITS.md](LIMITS.md) | 当前已知限制与不做的事 |
| [FAQ.md](FAQ.md) | 常见问题 |

## 开发者文档

| 文档 | 内容 |
|---|---|
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | 环境、构建、门禁、提交/DCO、评审约定 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 分层、crate 与 Web 模块、数据模型、命令总线、渲染、存储、UI 架构 |
| [CLI.md](CLI.md) | 无头 `pixel-cli`：子命令、JSON 输出、QA 检查、批处理与精灵表参数、命令 JSON Schema、退出码 |
| [MCP.md](MCP.md) | 本地 `pixel-ai` MCP：回环传输、鉴权/首连/二次确认、25 个工具契约、diff/QA 语义与离线评测 |
| [SYNC.md](SYNC.md) | 同步模块的开发者说明：身份/指纹、v2 状态、provider 契约、三态决策/守卫与测试边界 |
| [FORMAT.md](FORMAT.md) | `.pxproj` 公开格式、schema 版本/上限、导出格式、哈希与追踪 ID |
| [UI-SYSTEM.md](UI-SYSTEM.md) | 设计令牌、原语、组件、布局、输入/触控规则与门禁 |
| [TESTING.md](TESTING.md) | 门禁分层、测试类型、e2e、性能预算 |
| [EXTENDING.md](EXTENDING.md) | 继续开发的菜谱：加命令、工具、导出、schema、主题、偏好、同步 |
| [RELEASING.md](RELEASING.md) | 版本/BUILD/CACHE、构建、发布检查、托管与缓存排障 |
| [../SECURITY.md](../SECURITY.md) | 安全模型、数据边界与报告渠道 |

发布说明：[v0.1.13](release-notes/v0.1.13.md)（全部版本见 `docs/release-notes/`）。

根目录：[README](../README.md) · [CHANGELOG](../CHANGELOG.md) · [ROADMAP](../ROADMAP.md) · [LICENSE](../LICENSE) · [NOTICE](../NOTICE) · [THIRD_PARTY](../THIRD_PARTY.md) · [PROVENANCE](../PROVENANCE.md) · [AGENTS](../AGENTS.md)

## 文档维护规则

1. **先找家再写**：优先扩展现有文档（行为说明、格式、UI、测试、同步），不复制第二份清单；新增文档先在 [文档地图](#文档地图) 登记并说明职责。
2. **同一提交同步**：行为/格式/UI/门禁/同步/数据安全实现变化时，在同一个提交更新对应文档；文档与实现冲突时以代码和测试为准并立即修正文档。
3. **自包含**：公开文档只面向用户与贡献者，不引用仓库外的计划、台账、历史或原始资料，不写外部流程信息、个人路径或设备信息。
4. **版本与事实**：命令、计数、BUILD/CACHE 版本、平台/格式边界以当前 `package.json`、代码和测试为准；不写未实现能力为已支持，不承诺排期。
5. **发布说明**：`docs/release-notes/` 每个已发布版本一份，发布后只做事实勘误；用户可见变化同时写入 [CHANGELOG](../CHANGELOG.md)。
6. **检查**：文档改动运行 `npm run check:docs`、`npm run check:privacy`、`npm run check:public-face`；所有相对链接必须可解析。
