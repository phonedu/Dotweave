#!/usr/bin/env node
// Static checks for the Tauri desktop shell wiring.
//
// This static half runs inside `npm run check`: it needs only Node and guards
// the configuration, capability, CSP and web bridge invariants on every
// platform. The cargo compile/clippy/test half needs WebView2 on Windows or
// webkit2gtk/GTK dev packages on Linux and lives in `npm run check:desktop`.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const required = [
  "src/crates/pixel-desktop/Cargo.toml",
  "src/crates/pixel-desktop/build.rs",
  "src/crates/pixel-desktop/tauri.conf.json",
  "src/crates/pixel-desktop/capabilities/default.json",
  "src/crates/pixel-desktop/src/main.rs",
  "src/crates/pixel-desktop/src/lib.rs",
  "src/web/desktop.js",
  "src/web/theme-boot.js",
];
for (const rel of required) {
  if (!existsSync(path.join(root, rel))) errors.push(`missing ${rel}`);
}

if (!errors.length) {
  const conf = JSON.parse(read("src/crates/pixel-desktop/tauri.conf.json"));
  const cratePath = path.join(root, "src/crates/pixel-desktop");
  const dist = path.resolve(cratePath, conf.build?.frontendDist ?? "");
  if (dist !== path.join(root, "src/web")) {
    errors.push(`frontendDist must resolve to src/web (got ${conf.build?.frontendDist})`);
  }
  if (conf.app?.withGlobalTauri !== true) errors.push("withGlobalTauri must be true");
  const csp = conf.app?.security?.csp ?? "";
  if (!csp.includes("'wasm-unsafe-eval'")) errors.push("CSP must allow 'wasm-unsafe-eval'");
  if (/script-src[^;]*'unsafe-inline'/.test(csp)) errors.push("CSP script-src must not allow 'unsafe-inline'");
  if (!/script-src[^;]*'self'/.test(csp)) errors.push("CSP script-src must allow 'self'");
  if (!/object-src 'none'/.test(csp)) errors.push("CSP must set object-src 'none'");
  if (!/connect-src[^;]*ipc:/.test(csp) || !/connect-src[^;]*http:\/\/ipc\.localhost/.test(csp)) {
    errors.push("CSP connect-src must allow Tauri IPC (ipc: http://ipc.localhost)");
  }
  if (!/connect-src[^;]*https:\/\/raw\.githubusercontent\.com(\s|;|$)/.test(csp)) {
    errors.push("CSP connect-src must allow the official theme repository (https://raw.githubusercontent.com)");
  }
  // WebDAV endpoints are user-configured arbitrary origins, so the shell
  // allows http/https scheme sources for sync only. The explicit hosts below
  // stay listed for the built-in GitHub/Gitee backends and theme repository.
  if (!/connect-src(?:\s|;|$)[^;]*\shttps:(\s|;)/.test(csp) || !/connect-src(?:\s|;|$)[^;]*\shttp:(\s|;)/.test(csp)) {
    errors.push("CSP connect-src must allow http:/https: for user-configured WebDAV endpoints");
  }
  const connectDirective = /connect-src([^;]*)/.exec(csp)?.[1] ?? "";
  const connectHosts = [...connectDirective.matchAll(/https?:\/\/[^\s;]+/g)].map((match) => match[0]);
  const allowedConnectHosts = new Set([
    "http://ipc.localhost",
    "https://gitee.com",
    "https://*.gitee.com",
    // The GitHub Contents API is a sync backend, like the theme repo.
    "https://api.github.com",
    "https://raw.githubusercontent.com",
  ]);
  const unexpectedConnectHosts = connectHosts.filter((host) => !allowedConnectHosts.has(host));
  if (unexpectedConnectHosts.length) {
    errors.push(`CSP connect-src has unexpected hosts: ${unexpectedConnectHosts.join(", ")}`);
  }
  const repoJs = read("src/web/theme-repo.js");
  const officialRepo = "https://raw.githubusercontent.com/phonedu/Pixweft-themes/main/";
  if (!repoJs.includes(`'${officialRepo}'`) && !repoJs.includes(`"${officialRepo}"`) && !repoJs.includes(`\`${officialRepo}\``)) {
    errors.push("theme-repo.js must target the official Pixweft-themes repository");
  }
  const repoUrls = [...repoJs.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((match) => match[0]);
  const unexpectedRepoUrls = [...new Set(repoUrls.filter((url) => url !== officialRepo))];
  if (unexpectedRepoUrls.length) {
    errors.push(`theme-repo.js must reference only ${officialRepo} (got ${unexpectedRepoUrls.join(", ")})`);
  }
  if (/['"`]\/\/[A-Za-z0-9]/.test(repoJs)) {
    errors.push("theme-repo.js must not use protocol-relative URLs");
  }
  if (/<script|eval\(|new Function/.test(repoJs)) {
    errors.push("theme-repo.js must not use remote scripts or eval");
  }
  if (conf.bundle?.active !== true) errors.push("bundle.active must be true");

  const caps = JSON.parse(read("src/crates/pixel-desktop/capabilities/default.json"));
  const perms = caps.permissions ?? [];
  for (const perm of perms) {
    if (typeof perm !== "string") continue;
    if (/^(fs|dialog):/.test(perm) || perm.includes("fs:")) {
      errors.push(`capability must not expose filesystem/dialog plugin paths: ${perm}`);
    }
  }
  if (!perms.includes("core:default")) errors.push("capability must include core:default");
  if (!perms.includes("core:window:allow-set-title")) errors.push("capability must allow title sync");
  if (!perms.includes("core:app:allow-exit")) errors.push("capability must allow graceful app exit");
  const label = conf.app?.windows?.[0]?.label;
  if (!label || !(caps.windows ?? []).includes(label)) {
    errors.push(`capability windows must include the configured window label (${label})`);
  }

  const cargo = read("src/crates/pixel-desktop/Cargo.toml");
  if (/tauri-plugin-fs/.test(cargo)) errors.push("desktop shell must not depend on tauri-plugin-fs");
  if (!/tauri-plugin-dialog/.test(cargo)) errors.push("desktop shell must use the native dialog plugin");

  const lib = read("src/crates/pixel-desktop/src/lib.rs");
  const commands = [...lib.matchAll(/#\[tauri::command\][\s\S]*?fn\s+(\w+)/g)].map((m) => m[1]);
  const expected = ["desktop_open_file", "desktop_open_folder", "desktop_save_file", "sync_http_request"];
  if (commands.join(",") !== expected.join(",")) {
    errors.push(`custom commands must be exactly ${expected.join(", ")} (got ${commands.join(", ") || "none"})`);
  }
  if (!lib.includes("blocking_pick_folder") || !lib.includes("MAX_FOLDER_FILES")) {
    errors.push("desktop folder command must use the native folder picker and bounded scan limits");
  }
  if (!lib.includes("pixel_io::write_atomic")) errors.push("desktop save command must use pixel_io::write_atomic");
  if (!lib.includes("MAX_ARCHIVE_BYTES")) errors.push("desktop open command must enforce the project size cap");
  if (!/dialog_filter_for_platform\s*\(\s*&kind\s*,\s*cfg!\(\s*target_os\s*=\s*"android"\s*\)\s*\)/.test(lib)) {
    errors.push("desktop open command must route dialog filters through the platform-aware seam");
  }
  if (!/dialog_filter_for_platform[\s\S]*matches!\(kind, "import" \| "project"\)/.test(lib)) {
    errors.push("Android generic project/import pickers must skip extension filters (no MIME filtering)");
  }

  const bridge = read("src/web/desktop.js");
  const invokes = [...new Set([...bridge.matchAll(/invoke\('([^']+)'/g)].map((m) => m[1]))].sort();
  if (invokes.join(",") !== "desktop_open_file,desktop_open_folder,desktop_save_file") {
    errors.push(`web bridge must invoke only the three desktop commands (got ${invokes.join(", ") || "none"})`);
  }
  for (const cmd of ["desktop_open_file", "desktop_open_folder", "desktop_save_file"]) {
    if (!bridge.includes(`'${cmd}'`)) errors.push(`web bridge missing ${cmd}`);
  }
  const transport = read("src/web/sync/transport.js");
  if (!transport.includes("'sync_http_request'")) errors.push("sync transport missing sync_http_request");

  const app = read("src/web/app.js");
  if (!app.includes("initDesktop()")) errors.push("app.js must call initDesktop()");
  if (!app.includes("!isDesktop() && 'serviceWorker' in navigator")) {
    errors.push("app.js must skip Service Worker registration in the desktop shell");
  }
  const index = read("src/web/index.html");
  if (!index.includes('<script src="./theme-boot.js"></script>')) {
    errors.push("index.html must load the external theme boot script");
  }
  if (/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(index)) {
    errors.push("index.html must not contain inline scripts under the desktop CSP");
  }
  const sw = read("src/web/sw.js");
  for (const asset of ["./desktop.js", "./theme-boot.js", "./sync/transport.js"]) {
    if (!sw.includes(`'${asset}'`)) errors.push(`sw.js ASSETS missing ${asset}`);
  }
  const mainActivity = read(
    "src/crates/pixel-desktop/gen/android/app/src/main/java/com/phonedu/pixweft/MainActivity.kt"
  );
  if (!mainActivity.includes("pixweftSystemBars") || !mainActivity.includes("onWebViewCreate")) {
    errors.push("Android MainActivity must expose the pixweftSystemBars bridge");
  }
  const themeJs = read("src/web/theme.js");
  if (!themeJs.includes("pixweftSystemBars")) {
    errors.push("theme.js must sync system bar icon brightness through pixweftSystemBars");
  }
  const state = read("src/web/state.js");
  const build = /export const BUILD = '([^']+)'/.exec(state)?.[1];
  const title = conf.app?.windows?.[0]?.title ?? "";
  if (!build || !title.includes(build)) errors.push(`window title must include BUILD ${build} (got ${title})`);
}

if (errors.length) {
  for (const error of errors) console.error(`desktop: ${error}`);
  process.exit(1);
}
console.log("desktop static checks ok");
