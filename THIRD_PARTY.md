# 第三方来源与许可

本仓库以 **Apache-2.0** 发布；第三方依赖保留各自许可证。

## Rust 依赖

通过 `cargo metadata`（在 `src/` 下运行）可生成完整清单。当前依赖绝大多数为 `MIT` / `Apache-2.0` / `MIT OR Apache-2.0` / `Zlib` / `BSD`，未发现 GPL-only 依赖。发布前请运行 `cargo deny` / `cargo audit` 或等价的依赖与 advisory 检查，并重新生成本文件。

## 前端依赖

- `playwright`（开发/测试依赖，Apache-2.0）仅用于浏览器验收，不随 Web 壳发布。
- Web/PWA 壳无运行时第三方 JS 框架或打包依赖。

## 图标与字体

| 资源 | 用途 | 许可 | 备注 |
|---|---|---|---|
| Lucide | 工具/顶栏图标 | ISC | 已内联为 24×24 SVG path，无图标字体 |
| Tabler Icons | 缺失图标备选 | MIT | 暂未使用 |
| 系统字体栈 | 界面文字 | 随系统 | 不打包字体文件 |

## 测试样本（不随产品分发）

| 资源 | 用途 | 许可 | 备注 |
|---|---|---|---|
| `src/crates/pixel-io/tests/fixtures/aseprite/` | `.aseprite` 只读导入自生成有效/畸形样本 | 仓库自有（测试数据） | 按公开 Aseprite 文件规范自生成；脚本 `scripts/make-aseprite-fixtures.mjs` |
| `src/crates/pixel-io/tests/fixtures/aseprite/real/` | `.aseprite` 真实样本兼容性回归（11 个） | 各自许可（Apache-2.0 OR MIT / MIT / CC0-1.0） | 来源、commit、SHA-256、结构见 `real/manifest.json`；完整许可文本在 `real/licenses/`；来源仓库：MaulingMonkey/aseprite-test-data、TrigamDev/Aseprite-Parser、RPicster/Godot-SmartShape2D-Example、zhengying/aseprite-love2d |

官方 Aseprite `tests/sprites` 样本（Aseprite EULA）与其本地参考副本**不纳入公开仓库、不随应用分发**；本地参考仅用于手工格式核对。

禁止引入来源不明、非商用/需单独授权、GPL-only 的资源；禁止像素字体；新增资源前先在此登记。
