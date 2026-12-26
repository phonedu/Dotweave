# FAQ

**Pixweft 和 Dotweave 是什么关系？**
是同一个项目。项目在 2026 年 12 月由 Dotweave（点织）更名为 Pixweft；旧版本（v0.1.10 及更早）的发布说明与安装包使用过 Dotweave 名称，当前版本、官网、下载包与文档统一使用 Pixweft。旧版本机工程请先导出 `.pxproj`，再导入新版。

**为什么是 MPL-2.0？**
采用 Mozilla Public License 2.0（MPL-2.0）：允许商用、集成与闭源分发，但修改 Pixweft 自身的源文件后，分发时仍需按 MPL-2.0 开放这些修改，并带有专利授权。见 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)。

**数据会上传吗？**
默认不上传、无账号、无遥测。只有你在设置里主动配置 Gitee/GitHub（网页/PWA 与桌面/Android 壳）或桌面/Android 壳的 WebDAV 目录（及凭据）后，才把已保存的工程（当前工程或整个工程库）上传到你自己的远端。

**保存后换设备/换应用为什么看不到？**
“保存”写入当前浏览器或桌面/Android 壳自己的本机 IndexedDB，只在本机；浏览器/PWA、桌面壳、Android 壳的数据目录互不共享。换设备或换壳请用「导出工程」得到 `.pxproj`，在另一处的设置 → 导入与存储 →「导入…」导入单个工程或备份 ZIP；或配置可选的私有仓库工程库同步。

**为什么 PNG 导入后图层只剩一层？**
默认 PNG 导入是“替换当前画布”为单图层单帧像素文档；要把图片加到当前工程，用「导入 PNG 为图层」。

**支持导入 Aseprite 文件吗？**
支持**只读导入**：设置 → 导入与存储 →「导入…」选择 `.aseprite` 文件。导入会产生新的工程与标签，不覆盖已有记录，并显示 loss report 或“无损失”；索引色/灰度转 RGBA8、调色板截断到 32 色、tilemap/参考图层丢弃并记 loss（若没有可用图层则拒绝），不支持写回 `.aseprite`。完整边界见 [LIMITS.md](LIMITS.md)。

**为什么没有索引色/图层样式/瓦片地图？**
当前范围聚焦跨设备像素画与逐帧动画的完整闭环；其他能力见 [ROADMAP.md](../ROADMAP.md) 与 [LIMITS.md](LIMITS.md)。

**支持哪些平台？**
正式产品是桌面与 Android 软件：Windows/Linux 可用桌面壳与安装包（未签名，见发布说明）；macOS 11+ 提供 Apple Silicon（M 系列）ad-hoc 未公证 DMG（首次启动需 Gatekeeper 放行，不提供 Intel/universal 包）；Android 可用自签 arm64 APK 侧载；不提供 iOS/iPadOS 应用。官网 `/app/` 只保留简化在线测试入口，不是正式产品形态，不承诺 PWA 安装、离线、同步或长期数据；桌面/Android 壳离线资源随安装包内置。应用商店包与自动更新不提供。

**如何继续开发？**
从 [ARCHITECTURE.md](ARCHITECTURE.md)、[EXTENDING.md](EXTENDING.md)、[FORMAT.md](FORMAT.md) 与 [TESTING.md](TESTING.md) 开始；环境与提交规则见 [CONTRIBUTING.md](../CONTRIBUTING.md)。
