#!/usr/bin/env node
// Static checks for the web shell. Fast, no browser.
//
// Catches the class of mistakes the Rust gate and e2e cannot: a JS syntax
// error that only fires on load, a manifest icon that points at a missing
// file, a service-worker asset list that forgot a new module, or an HTML
// reference to a file that was renamed.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = path.join(ROOT, "src/web");
const errors = [];

const read = (name) => readFileSync(path.join(WEB, name), "utf8");
const rel = (name) => name.replace(/^\.\//, "").replace(/^\//, "");
const exists = (name) => existsSync(path.join(WEB, rel(name)));

function fail(message) {
  errors.push(message);
}

// ---------- JS syntax ----------
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "pkg" || name === "node_modules") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".js") || name.endsWith(".css")) out.push(full);
  }
  return out;
}

const shellFiles = walk(WEB)
  .map((file) => path.relative(WEB, file).split(path.sep).join("/"))
  .filter((name) => name !== "sw.js");
for (const name of shellFiles.filter((file) => file.endsWith(".js"))) {
  const result = spawnSync(process.execPath, ["--check", path.join(WEB, name)], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    fail(`${name}: ${(result.stderr || result.stdout).trim().split("\n")[0]}`);
  }
}

// ---------- manifest ----------
let manifest = null;
try {
  manifest = JSON.parse(read("manifest.webmanifest"));
} catch (error) {
  fail(`manifest.webmanifest: ${error.message}`);
}

if (manifest) {
  for (const field of ["id", "name", "short_name", "start_url", "scope", "display"]) {
    if (!manifest[field]) fail(`manifest.webmanifest: missing ${field}`);
  }
  if (manifest.theme_color !== "#1c1c1e") {
    fail("manifest.webmanifest: theme_color drifted from the --chrome token");
  }
  if (manifest.background_color !== "#17171a") {
    fail("manifest.webmanifest: background_color drifted from the --desk token");
  }

  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  if (!icons.length) fail("manifest.webmanifest: icons is empty");
  for (const icon of icons) {
    if (!icon.src) {
      fail("manifest.webmanifest: an icon has no src");
      continue;
    }
    if (!exists(icon.src)) {
      fail(`manifest.webmanifest: icon missing on disk: ${icon.src}`);
      continue;
    }
    if (!icon.type) fail(`manifest.webmanifest: ${icon.src} has no type`);
    if (!icon.sizes) fail(`manifest.webmanifest: ${icon.src} has no sizes`);

    if (icon.type === "image/png") {
      const buf = readFileSync(path.join(WEB, rel(icon.src)));
      if (buf.length < 24 || buf.toString("ascii", 1, 4) !== "PNG") {
        fail(`manifest.webmanifest: ${icon.src} is not a PNG`);
        continue;
      }
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      const expected = icon.sizes;
      if (`${width}x${height}` !== expected) {
        fail(`manifest.webmanifest: ${icon.src} is ${width}x${height}, manifest says ${expected}`);
      }
    }
  }
  const sizes = new Set(icons.map((icon) => icon.sizes));
  for (const required of ["192x192", "512x512"]) {
    if (!sizes.has(required)) fail(`manifest.webmanifest: no ${required} icon`);
  }
  if (!icons.some((icon) => (icon.purpose || "").split(/\s+/).includes("maskable"))) {
    fail("manifest.webmanifest: no maskable icon");
  }
}

// ---------- service worker ----------
const sw = read("sw.js");
const cache = /const CACHE = '([^']+)'/.exec(sw)?.[1];
if (!cache) fail("sw.js: missing CACHE version");
const assetsBlock = /const ASSETS = \[([\s\S]*?)\];/.exec(sw)?.[1];
if (!assetsBlock) {
  fail("sw.js: missing ASSETS array");
} else {
  const assets = [...assetsBlock.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const asset of assets) {
    if (asset === "./") continue;
    if (!exists(asset)) fail(`sw.js: cached asset missing on disk: ${asset}`);
  }
  // Every shell module must be cached, or a cold offline load breaks. This is
  // also what stops a future split (or the optional sync/ module) from
  // shipping uncached files.
  for (const file of shellFiles) {
    if (!assets.includes(`./${file}`)) {
      fail(`sw.js: ${file} is not in ASSETS (offline load would fail)`);
    }
  }
}

// ---------- HTML references ----------
const html = read("index.html");
for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
  const ref = match[1];
  if (/^(https?:|data:|mailto:|#|\/\/)/.test(ref)) continue;
  if (!exists(ref)) fail(`index.html: missing local reference ${ref}`);
}
if (!/<link rel="apple-touch-icon"/.test(html)) {
  fail("index.html: missing apple-touch-icon link");
}
if (!/<link rel="icon"/.test(html)) fail("index.html: missing icon link");

// ---------- result ----------
if (errors.length) {
  for (const error of errors) console.error(`web: ${error}`);
  process.exit(1);
}
console.log("web ok");
