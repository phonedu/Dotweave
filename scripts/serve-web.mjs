#!/usr/bin/env node
// Local static server for device acceptance .
//
// Defaults to HTTPS with a self-signed certificate because Safari only
// registers a service worker (needed for PWA install/offline) in a secure
// context. `--http` serves plain HTTP for draw/save/export checks only.
//
// Usage:
//   npm run build:web && npm run serve:web          # https://<lan-ip>:8443/
//   npm run serve:web -- --http                     # http://<lan-ip>:8080/
//   npm run serve:web -- --port 9443
//
// The certificate is generated once into .scratch/tls (gitignored) and served
// at /cert.pem for installing/trusting it on the iPad.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = path.join(ROOT, "src/web");
const TLS_DIR = path.join(ROOT, ".scratch/tls");

const argv = process.argv.slice(2);
const httpOnly = argv.includes("--http");
const portIndex = argv.indexOf("--port");
const port = portIndex >= 0 ? Number(argv[portIndex + 1]) : httpOnly ? 8080 : 8443;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function lanAddresses() {
  const found = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal) found.push(item.address);
    }
  }
  return [...new Set(found)];
}

function ensureCertificate(addresses) {
  const keyPath = path.join(TLS_DIR, "key.pem");
  const certPath = path.join(TLS_DIR, "cert.pem");
  if (existsSync(keyPath) && existsSync(certPath)) return { keyPath, certPath };

  mkdirSync(TLS_DIR, { recursive: true });
  const san = ["DNS:localhost", "IP:127.0.0.1", ...addresses.map((ip) => `IP:${ip}`)].join(",");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "365",
      "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=Dotweave Local",
      "-addext", `subjectAltName=${san}`,
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,digitalSignature,keyCertSign",
      "-addext", "extendedKeyUsage=serverAuth",
    ],
    { stdio: ["ignore", "ignore", "inherit"] }
  );
  console.log(`generated self-signed certificate for ${addresses.join(", ") || "localhost"}`);
  return { keyPath, certPath };
}

function handler(req, res) {
  const url = new URL(req.url, "http://local");
  if (url.pathname === "/cert.pem") {
    const { certPath } = ensureCertificate(lanAddresses());
    res.writeHead(200, {
      "content-type": "application/x-x509-ca-cert",
      "content-disposition": 'attachment; filename="Dotweave-Local.pem"',
      "cache-control": "no-store",
    });
    res.end(readFileSync(certPath));
    return;
  }

  const rel = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = path.join(WEB, path.normalize(rel).replace(/^([/\\])+/, ""));
  if (!file.startsWith(WEB) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  // Revalidate the shell every load: a deploy must not be masked by caches.
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] || "application/octet-stream",
    "cache-control": "no-cache",
  });
  if (req.method === "HEAD") {
    res.end();
  } else {
    res.end(readFileSync(file));
  }
}

function printBanner(scheme) {
  const addresses = lanAddresses();
  const hosts = addresses.length ? addresses : ["127.0.0.1"];
  console.log("");
  console.log(`Dotweave web shell (${scheme})`);
  for (const host of hosts) console.log(`  ${scheme}://${host}:${port}/`);
  if (scheme === "https") {
    console.log(`  cert  ${scheme}://${hosts[0]}:${port}/cert.pem`);
    console.log("  iPad: open /cert.pem → install profile → Settings → General → About →");
    console.log("        Certificate Trust Settings → enable full trust for “Dotweave Local”.");
  } else {
    console.log("  http mode: no service worker, so no PWA install / offline test.");
  }
  console.log("");
}

if (httpOnly) {
  createHttpServer(handler).listen(port, "0.0.0.0", () => printBanner("http"));
} else {
  let tls;
  try {
    tls = ensureCertificate(lanAddresses());
  } catch (error) {
    console.error(`certificate generation failed (${error.message}); falling back to HTTP.`);
    createHttpServer(handler).listen(port, "0.0.0.0", () => printBanner("http"));
  }
  if (tls) {
    createHttpsServer(
      { key: readFileSync(tls.keyPath), cert: readFileSync(tls.certPath) },
      handler
    ).listen(port, "0.0.0.0", () => printBanner("https"));
  }
}
