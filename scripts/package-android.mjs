#!/usr/bin/env node
// Copy the signed Android release APK into the common bundle output so
// release:collect can checksum all platform artifacts together.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const conf = JSON.parse(
  readFileSync(path.join(root, "src", "crates", "pixel-desktop", "tauri.conf.json"), "utf8")
);
const androidDir = path.join(root, "src", "crates", "pixel-desktop", "gen", "android");
const candidates = [
  path.join(androidDir, "app", "build", "outputs", "apk", "universal", "release", "app-universal-release.apk"),
  path.join(androidDir, "app", "build", "outputs", "apk", "aarch64", "release", "app-aarch64-release.apk"),
];
const source = candidates.find((candidate) => existsSync(candidate));
if (!source) {
  console.error(`package-android: no signed release APK under ${androidDir}`);
  process.exit(1);
}
const product = String(conf.productName || "app").replace(/\s+/g, "");
const outDir = path.join(root, "src", "target", "release", "bundle", "apk");
mkdirSync(outDir, { recursive: true });
const target = path.join(outDir, `${product}_${pkg.version}_arm64.apk`);
copyFileSync(source, target);
console.log(`packaged ${path.relative(root, target)}`);
