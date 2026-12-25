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

for (const file of ["index.html", "features.html", "download.html", "alternatives.html", "en.html", "404.html", "robots.txt", "sitemap.xml", ".nojekyll", "app/index.html", "app/sw.js", "app/pkg/pixel_wasm.js", "app/pkg/pixel_wasm_bg.wasm"]) {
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

const htmlPages = ["index.html", "features.html", "download.html", "alternatives.html", "en.html", "404.html", "app/index.html"];
for (const rel of htmlPages) {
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
  for (const stale of ["点织 Dotweave", "点织 · Dotweave", "v0.1.9"]) {
    if (body.includes(stale)) fail(`${path.relative(OUT, file)}: stale brand/version ${stale}`);
  }
}
const BASE_URL = "https://phonedu.github.io/Pixweft/";
for (const rel of ["index.html", "features.html", "download.html", "alternatives.html", "en.html"]) {
  const html = readFileSync(path.join(OUT, rel), "utf8");
  if (!html.includes(`<link rel="canonical" href="${BASE_URL}${rel === "index.html" ? "" : rel}">`)) {
    fail(`${rel}: canonical URL is missing or wrong`);
  }
  if (!html.includes('name="keywords"')) fail(`${rel}: missing keywords meta`);
  if (!html.includes('"keywords"')) fail(`${rel}: JSON-LD is missing keywords`);
  for (const match of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      JSON.parse(match[1]);
    } catch (error) {
      fail(`${rel}: invalid JSON-LD (${error.message})`);
    }
  }
}
const sitemap = readFileSync(path.join(OUT, "sitemap.xml"), "utf8");
for (const match of sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)) {
  const url = match[1];
  if (!url.startsWith(BASE_URL)) {
    fail(`sitemap.xml: unexpected URL ${url}`);
    continue;
  }
  const rel = url.slice(BASE_URL.length) || "index.html";
  if (!existsSync(path.join(OUT, rel))) fail(`sitemap.xml: missing target ${rel}`);
}
const robots = readFileSync(path.join(OUT, "robots.txt"), "utf8");
if (!robots.includes(`Sitemap: ${BASE_URL}sitemap.xml`)) fail("robots.txt: missing sitemap URL");
const keys = readdirSync(OUT).filter((name) => /^[a-f0-9]{16,}\.txt$/.test(name));
for (const name of keys) {
  const key = name.slice(0, -4);
  if (readFileSync(path.join(OUT, name), "utf8").trim() !== key) fail(`${name}: content does not match IndexNow key`);
}
for (const rel of ["index.html", "features.html", "download.html", "alternatives.html", "en.html"]) {
  if (!readFileSync(path.join(OUT, rel), "utf8").includes('name="robots" content="index,follow')) fail(`${rel}: missing index robots meta`);
}
const home = readFileSync(path.join(OUT, "index.html"), "utf8");
if (!home.includes('href="./app/"')) fail("home page has no ./app/ editor entry");
if (!home.includes("data-zcode-design")) fail("home page is missing data-zcode-design");

if (errors.length) {
  for (const error of errors) console.error(`site: ${error}`);
  process.exit(1);
}
console.log("site ok (local links, WASM, offline assets, current brand)");
