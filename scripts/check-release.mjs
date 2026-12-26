#!/usr/bin/env node
// Static checks for the release configuration, workflow and release notes.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const parse = (rel) => JSON.parse(read(rel));

const pkg = parse("package.json");
const conf = parse("src/crates/pixel-desktop/tauri.conf.json");
const win = parse("src/crates/pixel-desktop/tauri.windows.conf.json");
const linux = parse("src/crates/pixel-desktop/tauri.linux.conf.json");
const macos = parse("src/crates/pixel-desktop/tauri.macos.conf.json");

if (conf.version !== pkg.version) {
  errors.push(`tauri.conf.json version ${conf.version} != package.json version ${pkg.version}`);
}
if (conf.bundle?.active !== true) errors.push("bundle.active must be true");
if (conf.bundle?.publisher !== "phonedu") errors.push("bundle.publisher must be phonedu");
if (conf.bundle?.license !== "MPL-2.0") errors.push("bundle.license must be MPL-2.0");
if (!conf.bundle?.copyright) errors.push("bundle.copyright is required");
if (conf.bundle?.licenseFile && !existsSync(path.join(root, "src/crates/pixel-desktop", conf.bundle.licenseFile))) {
  errors.push(`licenseFile not found: ${conf.bundle.licenseFile}`);
}
for (const icon of conf.bundle?.icon ?? []) {
  if (!existsSync(path.join(root, "src/crates/pixel-desktop", icon))) {
    errors.push(`bundle icon missing: ${icon}`);
  }
}

const winBundle = win.bundle ?? {};
if (JSON.stringify(winBundle.targets) !== JSON.stringify(["nsis"])) {
  errors.push("tauri.windows.conf.json must target only nsis");
}
if (winBundle.windows?.webviewInstallMode?.type !== "embedBootstrapper") {
  errors.push("Windows installer must embed the WebView2 bootstrapper");
}
if (winBundle.windows?.allowDowngrades !== false) {
  errors.push("Windows installers must reject silent downgrades");
}
if (winBundle.windows?.nsis?.installMode !== "currentUser") {
  errors.push("NSIS installMode must be currentUser (no admin required)");
}

const linuxBundle = linux.bundle ?? {};
const linuxTargets = linuxBundle.targets ?? [];
if (!linuxTargets.includes("deb") || !linuxTargets.includes("appimage")) {
  errors.push("tauri.linux.conf.json must target deb and appimage");
}
const linuxDepends = linuxBundle.linux?.deb?.depends;
if (Array.isArray(linuxDepends) && !linuxDepends.includes("libwebkit2gtk-4.1-0")) {
  errors.push("explicit deb depends must include libwebkit2gtk-4.1-0");
}

const macBundle = macos.bundle ?? {};
if (JSON.stringify(macBundle.targets) !== JSON.stringify(["dmg"])) {
  errors.push("tauri.macos.conf.json must target only dmg");
}
if (macBundle.macOS?.minimumSystemVersion !== "11.0") {
  errors.push("macOS minimumSystemVersion must be 11.0");
}
if (macBundle.macOS?.signingIdentity !== "-") {
  errors.push('macOS signingIdentity must be "-" (ad-hoc)');
}

const macWorkflowPath = ".github/workflows/macos-build.yml";
if (!existsSync(path.join(root, macWorkflowPath))) {
  errors.push(`missing ${macWorkflowPath}`);
} else {
  const wf = read(macWorkflowPath);
  const needles = [
    ["workflow_call:", "reusable workflow_call trigger"],
    ["workflow_dispatch:", "manual workflow_dispatch trigger"],
    ["macos-15", "Apple Silicon macOS runner"],
    ["npm ci", "npm dependency install"],
    ["npm run build:web", "web/WASM build"],
    ["tauri.macos.conf.json", "macOS Tauri config"],
    ["--bundles dmg", "DMG bundle target"],
    ["actions/upload-artifact@v4", "DMG artifact upload"],
    ["name: build-macos", "build-macos artifact name"],
    ["src/target/release/bundle/dmg/*.dmg", "DMG artifact path"],
  ];
  for (const [needle, why] of needles) {
    if (!wf.includes(needle)) errors.push(`${macWorkflowPath}: missing ${why} (${needle})`);
  }
  for (const forbidden of ["APPLE_CERTIFICATE", "APPLE_ID", "APPLE_PASSWORD", "notarytool", "stapler", "Developer ID"]) {
    if (wf.includes(forbidden)) errors.push(`${macWorkflowPath}: forbidden Apple signing/notarization reference (${forbidden})`);
  }
}
const releaseArtifactsSource = read("scripts/release-artifacts.mjs");
if (!releaseArtifactsSource.includes("dmg")) {
  errors.push("release-artifacts.mjs must collect .dmg artifacts");
}
for (const suffix of [
  "-windows-x64-setup.exe",
  "-macos-arm64.dmg",
  "-linux-x64.deb",
  "-linux-x64.AppImage",
  "-android-arm64.apk",
]) {
  if (!releaseArtifactsSource.includes(suffix)) {
    errors.push(`release-artifacts.mjs must define stable alias suffix ${suffix}`);
  }
}
const releaseNotesSource = read("scripts/release-notes.mjs");
for (const [needle, why] of [
  ["Gatekeeper", "macOS Gatekeeper guidance"],
  ["xattr", "macOS quarantine removal hint"],
  ["Apple Silicon", "macOS architecture note"],
  ["macos-arm64.dmg", "macOS arm64 DMG artifact hint"],
]) {
  if (!releaseNotesSource.includes(needle)) errors.push(`release-notes.mjs: missing ${why} (${needle})`);
}

const workflowPath = ".github/workflows/release.yml";
if (!existsSync(path.join(root, workflowPath))) {
  errors.push(`missing ${workflowPath}`);
} else {
  const wf = read(workflowPath);
  const needles = [
    ['tags:', "tag trigger"],
    ['- "v*"', "v* tag pattern"],
    ["contents: read", "default read-only permission"],
    ["contents: write", "release write permission"],
    ["verify:", "tag gate job"],
    ["tag matches package version", "tag/version verification step"],
    ["npm run test:e2e", "tag gate browser acceptance"],
    ["build-windows:", "Windows build job"],
    ["build-linux:", "Linux build job"],
    ["build-android:", "Android build job"],
    ["build-macos:", "macOS build job"],
    ["uses: ./.github/workflows/macos-build.yml", "reusable macOS workflow call"],
    ["npm run build:desktop", "desktop build command"],
    ["npm run build:android", "Android build command"],
    ["src/target/release/bundle/nsis/*.exe", "NSIS artifact path"],
    ["src/target/release/bundle/deb/*.deb", "deb artifact path"],
    ["src/target/release/bundle/appimage/*.AppImage", "AppImage artifact path"],
    ["src/target/release/bundle/apk/*.apk", "Android artifact path"],
    ["secrets.ANDROID_KEY_BASE64", "Android keystore secret"],
    ["secrets.ANDROID_KEY_PASSWORD", "Android keystore password secret"],
    ["apksigner", "APK signature verification"],
    ["needs: [verify, build-windows, build-linux, build-android, build-macos]", "release needs all gates"],
    ["!cancelled()", "release job tolerates unavailable macOS runner"],
    ["needs.build-windows.result == 'success'", "release still requires core platform builds"],
    ["Flatten artifact layout", "artifact flatten step"],
    ["node scripts/release-artifacts.mjs aliases dist", "stable alias generation step"],
    ["node scripts/release-artifacts.mjs sums dist", "SHA256SUMS generation"],
    ["node scripts/release-artifacts.mjs verify dist", "SHA256SUMS verification"],
    ["node scripts/release-notes.mjs --out dist/RELEASE_NOTES.md", "release notes generation"],
    ["--dist dist", "release notes detect missing macOS artifact"],
    ["gh release create", "GitHub release creation"],
    ["gh release create \"$tag\" --draft", "draft-first GitHub release creation"],
    ["Upload and verify release assets", "asset upload/verification step"],
    ["--clobber", "retryable asset upload"],
    ["diff -u", "release asset list comparison"],
    ["--draft=false", "publish only after asset verification"],
    ["libwebkit2gtk-4.1-dev", "Linux build dependencies"],
    ["npm ci", "npm dependency install"],
  ];
  for (const [needle, why] of needles) {
    if (!wf.includes(needle)) errors.push(`${workflowPath}: missing ${why} (${needle})`);
  }
  for (const forbidden of ["APPLE_CERTIFICATE", "APPLE_ID", "APPLE_PASSWORD", "notarytool", "stapler", "Developer ID"]) {
    if (wf.includes(forbidden)) errors.push(`${workflowPath}: forbidden Apple signing/notarization reference (${forbidden})`);
  }
}

if (!existsSync(path.join(root, "scripts/release-artifacts.mjs"))) {
  errors.push("missing scripts/release-artifacts.mjs");
}
if (!existsSync(path.join(root, "scripts/release-notes.mjs"))) {
  errors.push("missing scripts/release-notes.mjs");
}
try {
  const notes = execFileSync(process.execPath, ["scripts/release-notes.mjs"], { cwd: root, encoding: "utf8" });
  if (!notes.trim()) errors.push("release notes script produced empty output");
  for (const alias of [
    `${conf.productName}-windows-x64-setup.exe`,
    `${conf.productName}-macos-arm64.dmg`,
    `${conf.productName}-linux-x64.deb`,
    `${conf.productName}-linux-x64.AppImage`,
    `${conf.productName}-android-arm64.apk`,
  ]) {
    if (!notes.includes(alias)) errors.push(`release notes must name stable alias ${alias}`);
  }
  if (notes.includes(`${conf.productName}_${pkg.version}_`)) {
    errors.push("release notes must not reference versioned duplicate artifact names; use stable aliases only");
  }
} catch (error) {
  errors.push(`release notes validation failed: ${String(error.stderr || error.message).trim()}`);
}

const androidGradlePath = "src/crates/pixel-desktop/gen/android/app/build.gradle.kts";
if (!existsSync(path.join(root, androidGradlePath))) {
  errors.push(`missing ${androidGradlePath}`);
} else {
  const gradle = read(androidGradlePath);
  const namespace = /namespace\s*=\s*"([^"]+)"/.exec(gradle)?.[1];
  const applicationId = /applicationId\s*=\s*"([^"]+)"/.exec(gradle)?.[1];
  if (namespace !== conf.identifier) errors.push(`Android namespace ${namespace} != ${conf.identifier}`);
  if (applicationId !== conf.identifier) errors.push(`Android applicationId ${applicationId} != ${conf.identifier}`);
  if (!/signingConfigs\s*\{/.test(gradle) || !gradle.includes("ANDROID_KEYSTORE_PATH")) {
    errors.push("Android Gradle release signing must read ANDROID_KEYSTORE_PATH");
  }
}
const stringsPath = "src/crates/pixel-desktop/gen/android/app/src/main/res/values/strings.xml";
if (!existsSync(path.join(root, stringsPath))) {
  errors.push(`missing ${stringsPath}`);
} else {
  const strings = read(stringsPath);
  if (!strings.includes(`>\"${conf.productName}\"<`)) {
    errors.push(`Android app_name must be ${conf.productName}`);
  }
}

const ciPath = ".github/workflows/ci.yml";
if (!existsSync(path.join(root, ciPath))) {
  errors.push(`missing ${ciPath}`);
} else {
  const ci = read(ciPath);
  if (!ci.includes("npm run check")) errors.push("ci.yml must run npm run check (includes release/desktop static checks)");
  if (!ci.includes("npm run test:e2e")) errors.push("ci.yml must run npm run test:e2e");
}

if (errors.length) {
  for (const error of errors) console.error(`release: ${error}`);
  process.exit(1);
}
console.log(`release static checks ok (v${pkg.version})`);
