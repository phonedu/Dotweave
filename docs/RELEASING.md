# 版本、构建与发布

## 版本标识

| 标识 | 位置 | 规则 |
|---|---|---|
| 包版本 | `package.json` `version` | 当前 `0.1.13`；发布时手动维护 |
| 构建号 | `src/web/state.js` `BUILD` | `日期.序号`，显示在标签页标题，用于识别陈旧缓存 |
| SW 缓存 | `src/web/sw.js` `CACHE` | 每次改壳文件必须递增；`activate` 清理旧缓存 |
| 图标/manifest | `src/web/icon*`、`manifest.webmanifest` | `npm run check:web` 校验存在性、尺寸、主题色一致；SW/manifest 仅为官网测试入口测试用途，不再对外宣传 PWA |
| CHANGELOG | `CHANGELOG.md` | 记录用户可见变化 |

## 构建与验证

```bash
npm ci
npm run build:web     # wasm-pack → src/web/pkg（gitignored）
npm run check         # 文档/隐私/公开面/UI/命令/同步/Rust 全部门禁
npm run test:e2e      # 会先 build:web，再跑无头浏览器验收
npm run check:full

# 桌面壳与安装包（Windows 需 WebView2，Linux 需 webkit2gtk/GTK 开发库）
npm run check:desktop
npm run build:desktop
# macOS 11+ Apple Silicon（ad-hoc 未公证 DMG；在 macOS 上执行或由 GitHub Actions macos-15 运行）
npm run tauri build -- --config src/crates/pixel-desktop/tauri.macos.conf.json --bundles dmg
# Android 需 ANDROID_KEYSTORE_PATH/ANDROID_KEY_PASSWORD/ANDROID_KEY_ALIAS 与 Android SDK/NDK
npm run build:android
npm run release:collect
npm run release:notes
npm run release:verify
```

`src/web/pkg` 由 wasm-pack 生成，不入库；静态托管即可运行，无服务端逻辑。

- macOS 构建由 `.github/workflows/macos-build.yml` 提供：支持 `workflow_dispatch` 手动只产 `build-macos` artifact（不创建 Release），也由 `release.yml` 的 `build-macos` job 在 tag 时复用；runner 固定 `macos-15`（arm64），只产 `Pixweft_*_aarch64.dmg` 构建产物，不写 Apple 账号/证书/公证 secrets。发布前 `release-artifacts.mjs aliases` 会把带版本产物重命名为稳定别名；`release:collect`/`release:verify` 与 `SHA256SUMS` 已包含 `.dmg`。
- 发布说明 `docs/release-notes/v<version>.md`（v0.1.9 之后的版本）默认必须包含 macOS 安装段、仅 Apple Silicon、ad-hoc 未公证、Gatekeeper 放行（含 `xattr`）与 `aarch64.dmg` 产物名；模板可用 `{{MACOS_INSTALL}}` 与 `{{MACOS_LIMIT}}` 占位，`release-notes.mjs --dist dist` 会按 `dist` 是否含 `Pixweft-macos-arm64.dmg` 自动生成：缺 DMG 时省略 macOS 安装项并在已知限制中写明「macOS 包本版本暂缓发布」，不指向不存在的资产。
- 发布说明保持简洁：重点写用户可见变更、升级/迁移注意事项与安装/平台限制，避免把内部流程或重复说明写进发布页。

### macOS runner 排队失败时的补救（2026-12-26 更新）

- 症状：`release.yml` 调用的 reusable `build-macos` 在 GitHub 获取 `macos-15` runner 阶段超时被 `cancelled`；Windows/Linux/Android 构建仍可成功。job 详情里 `runner_name` 为空、`steps` 为 0、排队约 15 分钟（GitHub 托管 runner 获取超时）即可确认是 runner 容量问题，不是 DMG 构建或签名失败。2026-12-22 的 v0.1.10、12-23 的 v0.1.11、12-24 的 v0.1.12 连续三次都是这个原因；2026-11 起 GitHub 托管 macOS 容量长期紧张。
- 当前策略：tag 流水线仍会尝试 `build-macos`；若约 15 分钟拿不到 runner 被取消，`release` job 不再被卡住，会自动用 Windows/Linux/Android 产物完成校验、生成标记「macOS 包本版本暂缓发布」的发布说明并公开 4 平台 Release（不伪造、不包含 DMG）。此时不要把 Release 当成 5 平台完整发布。
- 等 `macos-15` 容量恢复后，再用 `gh workflow run macos-build.yml --ref vX.Y.Z`（**必须用 tag**，不要 `main`）单独构建 DMG；独立构建成功不会自动修改已发布 Release，需要按需下载 `build-macos` artifact、更新 `SHA256SUMS`/发布说明并补上传 DMG。
- 只有需要单独补一个平台产物、且 GitHub artifact 下载可用时才走手工组装：下载对应 artifact 到临时 `dist/`，扁平化后依次运行 `aliases`/`sums`/`verify`/`release-notes`；上传大资产重试 `gh release upload --clobber`，先核对资产与 `SHA256SUMS` 再 `gh release edit --draft=false`。下载中断时不要整包重试，可用 `gh api` 的 `Range` 分片续传并 `unzip -t` 校验。

## 发布前检查单

1. `npm run check:full` 全绿。
2. 改过壳文件 → `BUILD` 与 `CACHE` 同时递增；`npm run check:web` 确认 manifest/图标/SW 资产一致。
3. 人工视口：1280×800、844×390、390×844；离线冷启动；保存→刷新恢复；导出→导入往返。
4. 改过格式 → 用当前版本文件做一次往返，确认确定性字节与旧开发版明确拒绝；并更新 `docs/FORMAT.md`。
5. 公开面检查：无个人路径/设备型号/令牌/内部流程词；`gitleaks` 或等价工具扫历史；依赖许可更新 `THIRD_PARTY.md`。
6. 更新 `CHANGELOG.md` 与 `docs/release-notes/v<version>.md`（三段）；提交与 tag 仅在维护者决定发布时创建。
7. 发布构建：`npm run build:desktop` → `npm run release:collect` → `npm run release:notes` → `npm run release:verify`，确认安装/卸载与校验和；macOS 可先在 Actions 运行 `macOS build` 的 `workflow_dispatch` 确认 runner 可用，再打 tag 由 `release.yml` 自动构建并纳入 `SHA256SUMS`/Release；若 tag 流水线仍拿不到 macOS runner，则按上面的策略暂缓 macOS、先发布其余平台。

## 托管要求

- 官网测试入口仍用 HTTPS 托管；现有 Service Worker 仅保留测试用途，不再对外承诺离线安装或 PWA 能力。
- MIME：`.wasm` → `application/wasm`，`.webmanifest` → `application/manifest+json`，`.js` → `text/javascript`。
- `start_url`/`scope` 为相对路径（`./`），可部署在子路径；图标与模块同样相对引用。
- 不需要服务器重写规则：SW 仅对导航回退 `index.html`，其他资源缺失按失败处理。
- SW 使用 network-first；若平台强制缓存 HTML，按缓存排查处理。

## 官网与在线测试入口部署

- 公开地址：官网 `https://phonedu.github.io/Pixweft/`；在线测试入口 `https://phonedu.github.io/Pixweft/app/`（非正式产品形态，随 `main` 构建）。二者同域、同为静态文件，无账号、无服务端工程存储、无遥测；正式产品为桌面/Android 软件。
- `website/` 保存官网源码与媒体；`.github/workflows/site.yml` 在 `main` 的官网/编辑器/Rust 源码变化或手动触发时，安装 Node/Rust/wasm-pack，执行 `npm run build:web`，再运行 `node scripts/assemble-site.mjs --out dist/site` 与 `node scripts/check-site.mjs --out dist/site`，最后通过 GitHub Pages Actions 部署。生成的 WASM 与 `dist/site` 不入库。
- 本地验证：先 `npm run build:web`，再执行上述 assemble/check；用 `node website/tools/serve-site.mjs --root dist/site --base /Pixweft --port 5173` 模拟项目子路径，打开 `http://127.0.0.1:5173/Pixweft/` 与 `/Pixweft/app/`。
- 首次启用：仓库 Settings → Pages → Source 选择 **GitHub Actions**（也可用 Pages API 的 `build_type=workflow`）；部署后把仓库 Homepage 设为官网地址。
- 搜索与分发信号：站点由 `index.html`（短主页 + FAQ）、`features.html`（功能/界面/交付）、`download.html`（平台安装与数据安全）、`en.html`（英文落地页）组成，均有 canonical、hreflang、OG、JSON-LD 与 `robots` meta；`robots.txt` 与 `sitemap.xml` 列出页面；`scripts/check-site.mjs` 校验结构化数据与 IndexNow key 文件。
- 传统 SEO 需要一次性人工动作（代码不能代办）：在 GitHub 仓库 Settings → Social preview 上传 `docs/assets/social-preview.png`；在 Google Search Console、Bing Webmaster Tools（可同时提交 sitemap 或使用 IndexNow）与百度搜索资源平台验证站点并提交 `https://phonedu.github.io/Pixweft/sitemap.xml`；保持 GitHub Description/Topics、README 与官网版本/名称同步。旧名 `Dotweave` 只作为更名说明与历史发布注释出现，当前标题/品牌统一 Pixweft。
- 测试入口数据边界：工程写入当前浏览器 origin 的 IndexedDB；官网只提供静态文件，不上传工程，不承诺 PWA/离线/同步/长期数据。清除站点数据、隐私模式或换浏览器/域名会看不到本机工程，必须先导出 `.pxproj` 或备份 ZIP。外观页主动拉取官方主题仓库、用户主动配置同步属于既有网络出口。
- 回滚：在 `main` 还原官网/编辑器相关提交并推送，让同一工作流重新部署；也可对上一个已知良好的提交手动运行 **Website** 工作流。回滚代码不会删除浏览器本机工程；若涉及格式升级，仍按 `.pxproj` 迁移规则处理并递增 SW `CACHE`。
- 自定义域名：未来在 Pages 设置绑定并同步 canonical/OG/README 链接即可；**换域名会改变浏览器存储 origin**，发布迁移前必须提示用户先从旧域名导出 `.pxproj`，再导入新域名。

## 陈旧缓存排查

1. 标签页标题的 `BUILD` 是否等于当前部署。
2. 关闭所有同源标签后重开。
3. DevTools → Application → Service Workers：Update / Unregister 后刷新。
4. 确认 `sw.js` 的 `CACHE` 已递增。
5. 仍不对：Clear site data（会清掉本机工程/快照/主题，先导出 `.pxproj`）。

## 格式兼容与回滚

- 工程格式带 `schemaVersion`；当前公开基线 v10 已随 0.1.0 冻结，读取只接受 v10，旧开发版 v1–v9 永久拒绝。当前版本内导出→导入无损且字节确定；未来升版必须提供迁移与 v10 旧工程打开测试。
- 升级前先导出 `.pxproj`；回滚代码不会回滚本机应用数据（浏览器/桌面/Android 各自数据目录），必要时用导出备份重建。
- 回滚发布：部署上一构建并递增 `CACHE`；跨 schema 回滚可能被旧构建拒绝新文件。
- 桌面壳与安装包：Tauri v2 `pixel-desktop` 加载现有 Web 与 WASM core；Windows 出未签名 NSIS 安装包（currentUser，内嵌 WebView2 bootstrapper），Linux x64 出 `.deb` 与 `.AppImage`（需 WebKitGTK 4.1/GTK3，AppImage 需 `chmod +x`），Android 出 arm64 自签 APK（keystore/口令只放仓外与 CI secrets，不上架、无自动更新），macOS 11+ 出 Apple Silicon ad-hoc 未公证 DMG；未做 Windows/Linux 代码签名、Developer ID/公证/应用商店、自动更新、文件关联/托盘/多窗口与 iOS 安装包，macOS 不支持 Intel/universal。
- Android 签名：本地设置 `ANDROID_KEYSTORE_PATH`、`ANDROID_KEY_PASSWORD`、`ANDROID_KEY_ALIAS`（或 `gen/android/keystore.properties`，已 gitignore）；CI 使用 secrets `ANDROID_KEY_BASE64`、`ANDROID_KEY_PASSWORD`（secret 解码到 `$RUNNER_TEMP`）。丢失 keystore 将无法覆盖升级已安装应用。
- 发布流水线：`.github/workflows/release.yml` 在 `v*` tag 构建 Windows/Linux/Android 产物；`release-artifacts.mjs aliases` 把带版本构建产物重命名为稳定别名（`Pixweft-windows-x64-setup.exe`、`Pixweft-macos-arm64.dmg`、`Pixweft-linux-x64.deb`、`Pixweft-linux-x64.AppImage`、`Pixweft-android-arm64.apk`，供 `releases/latest/download/<name>` 固定直链使用），发现未映射/重复名直接失败；随后生成/校验只列稳定别名的 `SHA256SUMS`；`release-notes.mjs` 校验并输出 `docs/release-notes/v<version>.md`（固定三段：变更 / 安装 / 已知限制），随后先用 `gh release create --draft`/`gh release upload --clobber` 建草稿并重试上传，核对 `dist/` 与 GitHub 资产清单及 SHA256SUMS 全部一致后再 `gh release edit --draft=false` 公开；上传失败保留草稿可重跑。
