#!/usr/bin/env node
// Static acceptance for the assembled website + /app/ editor bundle.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const OUT = path.resolve(ROOT, outIndex >= 0 ? args[outIndex + 1] : "dist/site");
const errors = [];
const fail = (message) => errors.push(message);

for (const file of ["index.html", "404.html", ".nojekyll", "app/index.html", "app/sw.js", "app/pkg/pixel_wasm.js", "app/pkg/pixel_wasm_bg.wasm"]) {
  if (!existsSync(path.join(OUT, file))) fail(`missing ${file}`);
}
if (errors.length) {
  for (const error of errors) console.error(`site: ${error}`);
  process.exit(1);
}

const wasm = readFileSync(path.join(OUT, "app/pkg/pixel_wasm_bg.wasm"));
if (wasm.length < 8 || wasm.toString("ascii", 1, 4) !== "asm") {
  fail("app/pkg/pixel_wasm_bg.wasm is not a WebAssembly binary");
}

for (const rel of ["index.html", "404.html", "app/index.html"]) {
  const file = path.join(OUT, rel);
  const html = readFileSync(file, "utf8");
  const refs = [];
  for (const match of html.matchAll(/(?:href|src|poster)="([^"]+)"/g)) refs.push(match[1]);
  for (const match of html.matchAll(/srcset="([^"]+)"/g)) {
    for (const item of match[1].split(",")) refs.push(item.trim().split(/\s+/)[0]);
  }
  for (const ref of refs) {
    if (/^(https?:|data:|mailto:|#|\/\/)/.test(ref)) continue;
    const clean = ref.split(/[?#]/)[0];
    if (!clean) continue;
    const target = path.resolve(path.dirname(file), clean);
    if ((target !== OUT && !target.startsWith(OUT + path.sep)) || !existsSync(target)) {
      fail(`${rel}: broken local reference ${ref}`);
    }
  }
}
for (const file of walk(OUT).filter((name) => name.endsWith(".css"))) {
  const css = readFileSync(file, "utf8");
  for (const match of css.matchAll(/url\((['"]?)([^)'"]+)\1\)/g)) {
    const ref = match[2].trim();
    if (/^(https?:|data:|#|\/\/)/.test(ref)) continue;
    const target = path.resolve(path.dirname(file), ref.split(/[?#]/)[0]);
    if ((target !== OUT && !target.startsWith(OUT + path.sep)) || !existsSync(target)) {
      fail(`${path.relative(OUT, file)}: broken local url() ${ref}`);
    }
  }
}

const sw = readFileSync(path.join(OUT, "app/sw.js"), "utf8");
const assetsBlock = /const ASSETS = \[([\s\S]*?)\];/.exec(sw)?.[1];
for (const match of assetsBlock?.matchAll(/'([^']+)'/g) ?? []) {
  const rel = match[1] === "./" ? "index.html" : match[1].replace(/^\.\//, "");
  if (!existsSync(path.join(OUT, "app", rel))) fail(`app/sw.js: missing cached asset ${rel}`);
}

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}
for (const file of walk(OUT)) {
  if (!/\.(?:html|css|js|json|webmanifest)$/.test(file)) continue;
  const body = readFileSync(file, "utf8");
  for (const stale of ["Dotweave", "dotweave", "点织", "v0.1.9"]) {
    if (body.includes(stale)) fail(`${path.relative(OUT, file)}: stale brand/version ${stale}`);
  }
}
const home = readFileSync(path.join(OUT, "index.html"), "utf8");
if (!home.includes('href="./app/"')) fail("home page has no ./app/ editor entry");
if (!home.includes("data-zcode-design")) fail("home page is missing data-zcode-design");

if (errors.length) {
  for (const error of errors) console.error(`site: ${error}`);
  process.exit(1);
}
console.log("site ok (local links, WASM, offline assets, current brand)");
