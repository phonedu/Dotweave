#!/usr/bin/env node
// Collect built desktop/mobile artifacts and write/verify SHA256SUMS.
//
// Usage:
//   node scripts/release-artifacts.mjs collect [--out dist]
//   node scripts/release-artifacts.mjs aliases <dir>
//   node scripts/release-artifacts.mjs sums <dir>
//   node scripts/release-artifacts.mjs verify <dir>
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactPattern = /\.(exe|deb|AppImage|apk|dmg)$/;
const conf = JSON.parse(readFileSync(path.join(root, "src", "crates", "pixel-desktop", "tauri.conf.json"), "utf8"));
const product = String(conf.productName || "Dotweave");
// Release assets are published only under these stable names so
// releases/latest/download/<name> stays a fixed URL and no versioned duplicate
// is ever uploaded next to it.
const stableAliases = [
  { suffix: "_x64-setup.exe", alias: `${product}-windows-x64-setup.exe` },
  { suffix: "_aarch64.dmg", alias: `${product}-macos-arm64.dmg` },
  { suffix: "_amd64.deb", alias: `${product}-linux-x64.deb` },
  { suffix: "_amd64.AppImage", alias: `${product}-linux-x64.AppImage` },
  { suffix: "_arm64.apk", alias: `${product}-android-arm64.apk` },
];

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function bundleArtifacts(dir) {
  return walk(dir)
    .filter((file) => artifactPattern.test(path.basename(file)))
    .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

function flatArtifacts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && artifactPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function hashFile(file) {
  const hash = createHash("sha256");
  hash.update(readFileSync(file));
  return hash.digest("hex");
}

function stableAlias(name) {
  if (!name.startsWith(`${product}_`)) return null;
  for (const { suffix, alias } of stableAliases) {
    if (name.endsWith(suffix) && name.length > product.length + 1 + suffix.length) return alias;
  }
  return null;
}

function stableAliasNames() {
  return new Set(stableAliases.map((entry) => entry.alias));
}

function normalizeArtifacts(dir) {
  const names = flatArtifacts(dir);
  let renamed = 0;
  for (const name of names) {
    const alias = stableAlias(name);
    if (!alias) {
      if (!stableAliasNames().has(name)) {
        console.error(`release-artifacts: artifact ${name} has no stable alias mapping`);
        process.exit(1);
      }
      continue;
    }
    if (alias === name) continue;
    const source = path.join(dir, name);
    const target = path.join(dir, alias);
    if (existsSync(target)) {
      if (hashFile(target) !== hashFile(source)) {
        console.error(`release-artifacts: conflicting content for ${alias} and ${name}`);
        process.exit(1);
      }
      rmSync(source);
    } else {
      renameSync(source, target);
    }
    renamed += 1;
  }
  const aliases = stableAliasNames();
  for (const name of flatArtifacts(dir)) {
    if (!aliases.has(name)) {
      console.error(`release-artifacts: release assets must use stable alias names; unexpected ${name}`);
      process.exit(1);
    }
  }
  console.log(`release-artifacts: ${renamed ? `renamed ${renamed} artifact(s) to stable aliases` : "stable aliases already up to date"}`);
  return renamed;
}

function writeSums(dir) {
  const names = flatArtifacts(dir);
  if (!names.length) {
    console.error(`release-artifacts: no flat .exe/.deb/.AppImage/.apk/.dmg artifacts found in ${dir}`);
    process.exit(1);
  }
  const nested = walk(dir).filter((file) => path.dirname(file) !== dir && artifactPattern.test(path.basename(file)));
  if (nested.length) {
    console.error(`release-artifacts: nested artifacts must be flattened first: ${nested.map((f) => path.relative(dir, f)).join(", ")}`);
    process.exit(1);
  }
  const aliases = stableAliasNames();
  const unexpected = names.filter((name) => !aliases.has(name));
  if (unexpected.length) {
    console.error(`release-artifacts: SHA256SUMS only lists stable alias artifacts; unexpected ${unexpected.join(", ")}`);
    process.exit(1);
  }
  const lines = names.map((name) => `${hashFile(path.join(dir, name))}  ${name}`);
  const sumsPath = path.join(dir, "SHA256SUMS");
  writeFileSync(sumsPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`wrote ${path.relative(root, sumsPath)} (${lines.length} artifacts)`);
  for (const line of lines) console.log(line);
}

function verifySums(dir) {
  const sumsPath = path.join(dir, "SHA256SUMS");
  if (!existsSync(sumsPath)) {
    console.error(`release-artifacts: missing ${sumsPath}`);
    process.exit(1);
  }
  const lines = readFileSync(sumsPath, "utf8").split(/\r?\n/).filter(Boolean);
  if (!lines.length) {
    console.error("release-artifacts: SHA256SUMS is empty");
    process.exit(1);
  }
  let failed = 0;
  const listed = new Set();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([^/\\]+)$/.exec(line);
    if (!match) {
      console.error(`release-artifacts: malformed line (must be flat <sha256>  <name>): ${line}`);
      failed += 1;
      continue;
    }
    const [, expected, name] = match;
    if (listed.has(name)) {
      console.error(`release-artifacts: duplicate entry for ${name}`);
      failed += 1;
      continue;
    }
    listed.add(name);
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      console.error(`release-artifacts: missing ${name}`);
      failed += 1;
      continue;
    }
    const actual = hashFile(file);
    if (actual !== expected) {
      console.error(`release-artifacts: hash mismatch for ${name}`);
      failed += 1;
    }
  }
  const present = flatArtifacts(dir);
  const aliases = stableAliasNames();
  for (const name of present) {
    if (!aliases.has(name)) {
      console.error(`release-artifacts: release assets must use stable alias names; unexpected ${name}`);
      failed += 1;
    }
    if (!listed.has(name)) {
      console.error(`release-artifacts: artifact not listed in SHA256SUMS: ${name}`);
      failed += 1;
    }
  }
  if (failed) process.exit(1);
  console.log(`release-artifacts: verified ${lines.length} artifacts`);
}

const args = process.argv.slice(2);
const command = args[0];
if (command === "collect") {
  let out = path.join(root, "dist");
  const outIndex = args.indexOf("--out");
  if (outIndex >= 0 && args[outIndex + 1]) out = path.resolve(root, args[outIndex + 1]);
  const bundleDir = path.join(root, "src", "target", "release", "bundle");
  const files = bundleArtifacts(bundleDir);
  if (!files.length) {
    console.error(`release-artifacts: no artifacts in ${bundleDir}; build the desktop bundles first`);
    process.exit(1);
  }
  mkdirSync(out, { recursive: true });
  for (const name of flatArtifacts(out)) rmSync(path.join(out, name));
  rmSync(path.join(out, "SHA256SUMS"), { force: true });
  const names = new Set();
  for (const file of files) {
    const name = path.basename(file);
    if (names.has(name)) {
      console.error(`release-artifacts: duplicate artifact name ${name}`);
      process.exit(1);
    }
    names.add(name);
    if (!statSync(file).isFile()) continue;
    copyFileSync(file, path.join(out, name));
  }
  normalizeArtifacts(out);
  writeSums(out);
} else if (command === "aliases") {
  const dir = path.resolve(root, args[1] ?? "dist");
  if (!existsSync(dir)) {
    console.error(`release-artifacts: directory not found: ${dir}`);
    process.exit(1);
  }
  if (!flatArtifacts(dir).length) {
    console.error(`release-artifacts: no flat artifacts found in ${dir}`);
    process.exit(1);
  }
  normalizeArtifacts(dir);
} else if (command === "sums") {
  const dir = path.resolve(root, args[1] ?? "dist");
  writeSums(dir);
} else if (command === "verify") {
  const dir = path.resolve(root, args[1] ?? "dist");
  verifySums(dir);
} else {
  console.error("Usage: release-artifacts.mjs collect [--out dist] | aliases <dir> | sums <dir> | verify <dir>");
  process.exit(1);
}
