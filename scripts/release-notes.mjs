#!/usr/bin/env node
// Validate the three-section release notes for the current package version.
//
// Usage: node scripts/release-notes.mjs [--out <file>] [--version <x.y.z>] [--dist <dir>] [--without-macos]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const versionIndex = args.indexOf("--version");
const outIndex = args.indexOf("--out");
const distIndex = args.indexOf("--dist");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const conf = JSON.parse(readFileSync(path.join(root, "src", "crates", "pixel-desktop", "tauri.conf.json"), "utf8"));
const product = String(conf.productName || pkg.name);
const version = (versionIndex >= 0 && args[versionIndex + 1]) || pkg.version;
const notesPath = path.join(root, "docs", "release-notes", `v${version}.md`);
const distDir = distIndex >= 0 && args[distIndex + 1] ? path.resolve(root, args[distIndex + 1]) : null;
const macosAlias = `${product}-macos-arm64.dmg`;
const withoutMacos =
  args.includes("--without-macos") || (distDir !== null && !existsSync(path.join(distDir, macosAlias)));

if (!existsSync(notesPath)) {
  console.error(`release-notes: missing docs/release-notes/v${version}.md`);
  process.exit(1);
}
const macInstallLine = `- macOS 11+ Apple Silicon：下载 \`${macosAlias}\` 拖入 Applications；仅 M 系列，ad-hoc 签名未公证，首次启动按 Gatekeeper 提示放行（系统设置 → 隐私与安全性 → 仍要打开，或执行 \`xattr -dr com.apple.quarantine /Applications/${product}.app\`）。`;
const macLimitLine = withoutMacos
  ? "- Windows/Linux 包未签名；Android 仅自签侧载 APK，无应用商店包；macOS 包本版本暂缓发布（GitHub 托管 macOS runner 排队超时）。"
  : "- Windows/Linux 包未签名；macOS 仅 Apple Silicon、ad-hoc 未公证；Android 仅自签侧载 APK，无应用商店包。";
let body = readFileSync(notesPath, "utf8").replaceAll("{{PRODUCT}}", product);
body = body.replace(/^.*\{\{MACOS_INSTALL\}\}.*\r?\n/m, withoutMacos ? "" : `${macInstallLine}\n`);
body = body.replace(/^.*\{\{MACOS_LIMIT\}\}.*\r?\n/m, `${macLimitLine}\n`);
const requiredSections = ["## 变更", "## 安装", "## 已知限制"];
const missing = requiredSections.filter((heading) => !new RegExp(`^${heading}\\s*$`, "m").test(body));
if (missing.length) {
  console.error(`release-notes: missing section(s): ${missing.join(", ")}`);
  process.exit(1);
}
if (body.includes("{{")) {
  console.error("release-notes: unresolved template placeholder");
  process.exit(1);
}
const changesMatch = /^## 变更\s*$/m.exec(body);
const top = changesMatch ? body.slice(0, changesMatch.index) : "";
function versionAtLeast(current, minimum) {
  const parse = (value) => String(value).split("-")[0].split(".").map((n) => Number(n) || 0);
  const a = parse(current);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return true;
}
// v0.1.11 introduced the app-id migration; every newer release must repeat
// the backup/export/import warning at the very top of the notes.
if (versionAtLeast(version, "0.1.11") && (!/备份/.test(top) || !/\.pxproj/.test(top) || !/导入/.test(top))) {
  console.error("release-notes: notes must open with a prominent backup/.pxproj/import warning before ## 变更");
  process.exit(1);
}
const requiredHints = [
  ["SmartScreen", "Windows SmartScreen guidance"],
  ["Smart App Control", "Windows 11 SAC guidance"],
  ["AppImage", "Linux AppImage instructions"],
  ["chmod", "AppImage executable permission hint"],
  ["libwebkit2gtk-4.1", "Linux WebKitGTK dependency"],
  [".pxproj", "backup/migration hint"],
  ["自动更新", "no auto-update note"],
  ["Android", "Android APK install section"],
  ["keystore", "self-signed Android signing note"],
  ["未知应用", "Android sideload permission hint"],
];
// v0.1.9 predates the macOS package; next releases normally include its guidance.
// If the macOS runner is unavailable, the release may explicitly defer macOS
// and must say so in the limitations instead of pointing at a missing DMG.
if (version !== "0.1.9") {
  if (withoutMacos) {
    requiredHints.push(["macOS 包本版本暂缓发布", "deferred macOS package note"]);
  } else {
    requiredHints.push(
      ["macOS", "macOS install section"],
      ["Apple Silicon", "Apple Silicon-only note"],
      ["macos-arm64.dmg", "macOS arm64 DMG artifact"],
      ["Gatekeeper", "Gatekeeper first-launch guidance"],
      ["xattr", "macOS quarantine removal hint"],
    );
  }
}
const missingHints = requiredHints.filter(([needle]) => !body.includes(needle));
if (missingHints.length) {
  console.error(`release-notes: missing required guidance: ${missingHints.map(([, why]) => why).join("; ")}`);
  process.exit(1);
}
if (outIndex >= 0 && args[outIndex + 1]) {
  const out = path.resolve(root, args[outIndex + 1]);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, body, "utf8");
  console.log(`wrote ${path.relative(root, out)} (${product} v${version})`);
} else {
  process.stdout.write(body);
}
