#!/usr/bin/env node
// Validate the three-section release notes for the current package version.
//
// Usage: node scripts/release-notes.mjs [--out <file>] [--version <x.y.z>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const versionIndex = args.indexOf("--version");
const outIndex = args.indexOf("--out");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const conf = JSON.parse(readFileSync(path.join(root, "src", "crates", "pixel-desktop", "tauri.conf.json"), "utf8"));
const product = String(conf.productName || pkg.name);
const version = (versionIndex >= 0 && args[versionIndex + 1]) || pkg.version;
const notesPath = path.join(root, "docs", "release-notes", `v${version}.md`);

if (!existsSync(notesPath)) {
  console.error(`release-notes: missing docs/release-notes/v${version}.md`);
  process.exit(1);
}
const body = readFileSync(notesPath, "utf8").replaceAll("{{PRODUCT}}", product);
const requiredSections = ["## 变更", "## 安装", "## 已知限制"];
const missing = requiredSections.filter((heading) => !new RegExp(`^${heading}\\s*$`, "m").test(body));
if (missing.length) {
  console.error(`release-notes: missing section(s): ${missing.join(", ")}`);
  process.exit(1);
}
if (body.includes("{{PRODUCT}}")) {
  console.error("release-notes: unresolved {{PRODUCT}} placeholder");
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
// v0.1.9 predates the macOS package; next releases must include its guidance.
if (version !== "0.1.9") {
  requiredHints.push(
    ["macOS", "macOS install section"],
    ["Apple Silicon", "Apple Silicon-only note"],
    ["macos-arm64.dmg", "macOS arm64 DMG artifact"],
    ["Gatekeeper", "Gatekeeper first-launch guidance"],
    ["xattr", "macOS quarantine removal hint"],
  );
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
