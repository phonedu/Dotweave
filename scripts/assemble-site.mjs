#!/usr/bin/env node
// Assemble the public website and the real Web/WASM shell for static hosting.
// The marketing site stays at /; the editor is copied to /app/ and keeps its
// relative module, manifest and service-worker URLs, so project subpaths work.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const OUT = path.resolve(ROOT, outIndex >= 0 ? args[outIndex + 1] : "dist/site");
const SITE = path.join(ROOT, "website");
const WEB = path.join(ROOT, "src", "web");

if (!OUT.startsWith(path.join(ROOT, "dist") + path.sep)) {
  console.error("site: --out must be a directory inside dist/ (for example dist/site)");
  process.exit(1);
}
for (const required of ["index.html", "assets/styles.css"]) {
  if (!existsSync(path.join(SITE, required))) {
    console.error(`site: missing website/${required}`);
    process.exit(1);
  }
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const file of ["index.html", "features.html", "download.html", "alternatives.html", "en.html", "404.html", "robots.txt", "sitemap.xml", ".nojekyll"]) {
  cpSync(path.join(SITE, file), path.join(OUT, file));
}
for (const name of readdirSync(SITE).filter((entry) => /^[a-f0-9]{16,}\.txt$/.test(entry))) {
  cpSync(path.join(SITE, name), path.join(OUT, name));
}
cpSync(path.join(SITE, "assets"), path.join(OUT, "assets"), { recursive: true });

// The service worker's asset list is the deployment allowlist: it contains
// every module, icon and WASM file needed for a cold offline load.
const sw = readFileSync(path.join(WEB, "sw.js"), "utf8");
const assetsBlock = /const ASSETS = \[([\s\S]*?)\];/.exec(sw)?.[1];
if (!assetsBlock) {
  console.error("site: could not read the service-worker ASSETS list");
  process.exit(1);
}
const assets = [...assetsBlock.matchAll(/'([^']+)'/g)].map((match) => match[1]);
for (const file of ["sw.js", ...assets]) {
  const rel = file === "./" ? "index.html" : file.replace(/^\.\//, "");
  const source = path.join(WEB, rel);
  if (!existsSync(source) || !statSync(source).isFile()) {
    console.error(`site: missing web asset src/web/${rel}; run npm run build:web first`);
    process.exit(1);
  }
  const target = path.join(OUT, "app", rel);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(source, target);
}

function countFiles(dir) {
  let count = 0;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) count += countFiles(full);
    else count += 1;
  }
  return count;
}

console.log(`site assembled: ${path.relative(ROOT, OUT)} (${countFiles(OUT)} files, editor at app/)`);
