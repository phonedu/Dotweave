#!/usr/bin/env node
// Local preview server for the marketing site or an assembled Pages bundle.
//
// Usage:
//   node website/tools/serve-site.mjs                 # http://127.0.0.1:5173/
//   node website/tools/serve-site.mjs --port 8080
//   node website/tools/serve-site.mjs --host 0.0.0.0  # also reachable on the LAN
//   node website/tools/serve-site.mjs --root dist/site --base /Pixweft
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`serve-site: ${name} needs a value`);
    process.exit(1);
  }
  return value;
};
const port = Number(option("--port", "5173")) || 5173;
const hostIndex = argv.indexOf("--host");
const host = hostIndex < 0
  ? "127.0.0.1"
  : argv[hostIndex + 1] && !argv[hostIndex + 1].startsWith("--")
    ? argv[hostIndex + 1]
    : "0.0.0.0";
const SITE = argv.includes("--root") ? path.resolve(option("--root", ".")) : path.resolve(HERE, "..");
const rawBase = option("--base", "");
const BASE = rawBase && !rawBase.startsWith("/") ? `/${rawBase}` : rawBase.replace(/\/$/, "");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".apng": "image/apng",
  ".woff2": "font/woff2",
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end("bad request");
    return;
  }
  if (BASE) {
    if (pathname === "/" || pathname === BASE) {
      res.writeHead(302, { location: `${BASE}/` }).end();
      return;
    }
    if (pathname.startsWith(`${BASE}/`)) pathname = pathname.slice(BASE.length);
    else {
      res.writeHead(404).end("not found");
      return;
    }
  }
  if (pathname.endsWith("/")) pathname += "index.html";
  const file = path.resolve(SITE, `.${path.normalize(pathname)}`);
  if (!file.startsWith(SITE + path.sep)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  if (existsSync(file) && statSync(file).isDirectory()) {
    res.writeHead(302, { location: `${url.pathname.replace(/\/?$/, "/")}` }).end();
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    const fallback = path.join(SITE, "404.html");
    if (existsSync(fallback)) {
      res.writeHead(404, { "content-type": MIME[".html"] });
      res.end(readFileSync(fallback));
      return;
    }
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] || "application/octet-stream",
    "cache-control": "no-cache",
  });
  res.end(readFileSync(file));
});

server.listen(port, host, () => {
  const shown = host === "0.0.0.0" ? "localhost" : host;
  console.log(`site preview on http://${shown}:${port}${BASE || "/"}`);
});
