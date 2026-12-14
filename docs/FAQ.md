# FAQ

**为什么是 Apache-2.0？**
统一、宽松、适合个人与小团队使用与再分发；见 [LICENSE](../LICENSE) 与 [NOTICE](../NOTICE)。

**数据会上传吗？**
默认不上传、无账号、无遥测。只有你在设置里主动配置 Gitee 仓库与令牌后，才把**当前工程**上传到你自己的私有仓库。

**保存后换设备为什么看不到？**
“保存”写入当前浏览器 IndexedDB，只在本机。换设备请用「导出工程」得到 `.pxproj`，在另一台设备“从文件导入工程”；或配置可选的 Gitee 当前工程同步。

**为什么 PNG 导入后图层只剩一层？**
默认 PNG 导入是“替换当前画布”为单图层单帧像素文档；要把图片加到当前工程，用「导入 PNG 为图层」。

**为什么没有索引色/图层样式/瓦片地图？**
当前范围聚焦跨设备像素画与逐帧动画的完整闭环；其他能力见 [ROADMAP.md](../ROADMAP.md) 与 [LIMITS.md](LIMITS.md)。

**支持哪些平台？**
Windows/Android/iPad 上的现代浏览器；离线安装需要 HTTPS。当前未提供桌面安装包或应用商店包。

**如何继续开发？**
从 [ARCHITECTURE.md](ARCHITECTURE.md)、[EXTENDING.md](EXTENDING.md)、[FORMAT.md](FORMAT.md) 与 [TESTING.md](TESTING.md) 开始；环境与提交规则见 [CONTRIBUTING.md](../CONTRIBUTING.md)。
