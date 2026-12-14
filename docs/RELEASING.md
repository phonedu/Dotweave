# 版本、构建与发布

## 版本标识

| 标识 | 位置 | 规则 |
|---|---|---|
| 包版本 | `package.json` `version` | 当前 `0.1.0`；发布时手动维护 |
| 构建号 | `src/web/state.js` `BUILD` | `日期.序号`，显示在标签页标题，用于识别陈旧缓存 |
| SW 缓存 | `src/web/sw.js` `CACHE` | 每次改壳文件必须递增；`activate` 清理旧缓存 |
| 图标/manifest | `src/web/icon*`、`manifest.webmanifest` | `npm run check:web` 校验存在性、尺寸、主题色一致 |
| CHANGELOG | `CHANGELOG.md` | 记录用户可见变化 |

## 构建与验证

```bash
npm ci
npm run build:web     # wasm-pack → src/web/pkg（gitignored）
npm run check         # 文档/隐私/公开面/UI/命令/同步/Rust 全部门禁
npm run test:e2e      # 会先 build:web，再跑无头浏览器验收
npm run check:full
```

`src/web/pkg` 由 wasm-pack 生成，不入库；静态托管即可运行，无服务端逻辑。

## 发布前检查单

1. `npm run check:full` 全绿。
2. 改过壳文件 → `BUILD` 与 `CACHE` 同时递增；`npm run check:web` 确认 manifest/图标/SW 资产一致。
3. 人工视口：1280×800、844×390、390×844；离线冷启动；保存→刷新恢复；导出→导入往返。
4. 改过格式 → 用当前版本文件做一次往返，确认旧开发版明确拒绝；并更新 `docs/FORMAT.md`。
5. 公开面检查：无个人路径/设备型号/令牌/内部流程词；`gitleaks` 或等价工具扫历史；依赖许可更新 `THIRD_PARTY.md`。
6. 更新 `CHANGELOG.md` 与版本/发布说明；提交与 tag 仅在维护者决定发布时创建。

## 托管要求

- Service Worker/离线需要 **HTTPS**（localhost 例外）；PWA 可安装。
- MIME：`.wasm` → `application/wasm`，`.webmanifest` → `application/manifest+json`，`.js` → `text/javascript`。
- `start_url`/`scope` 为相对路径（`./`），可部署在子路径；图标与模块同样相对引用。
- 不需要服务器重写规则：SW 仅对导航回退 `index.html`，其他资源缺失按失败处理。
- SW 使用 network-first；若平台强制缓存 HTML，按缓存排查处理。

## 陈旧缓存排查

1. 标签页标题的 `BUILD` 是否等于当前部署。
2. 关闭所有同源标签后重开。
3. DevTools → Application → Service Workers：Update / Unregister 后刷新。
4. 确认 `sw.js` 的 `CACHE` 已递增。
5. 仍不对：Clear site data（会清掉本机工程/快照/主题，先导出 `.pxproj`）。

## 格式兼容与回滚

- 工程格式带 `schemaVersion`；当前公开基线为 v10，读取只接受 v10，旧开发版 v1–v9 明确拒绝。格式冻结前旧开发版不做兼容；当前版本内导出→导入无损。
- 升级前先导出 `.pxproj`；回滚代码不会回滚浏览器数据，必要时用导出备份重建。
- 回滚发布：部署上一构建并递增 `CACHE`；跨 schema 回滚可能被旧构建拒绝新文件。
- 桌面壳/安装包目前未交付；未来打包需单独增加签名、产物与检查单，不改变本仓库的 Apache-2.0 许可与 DCO 约定。
