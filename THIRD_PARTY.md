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

禁止引入来源不明、非商用/需单独授权、GPL-only 的资源；禁止像素字体；新增资源前先在此登记。
