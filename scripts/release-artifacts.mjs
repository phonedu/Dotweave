#!/usr/bin/env node
// Collect built desktop/mobile artifacts and write/verify SHA256SUMS.
//
// Usage:
//   node scripts/release-artifacts.mjs collect [--out dist]
//   node scripts/release-artifacts.mjs sums <dir>
//   node scripts/release-artifacts.mjs verify <dir>
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactPattern = /\.(exe|deb|AppImage|apk|dmg)$/;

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
  for (const name of present) {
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
  writeSums(out);
} else if (command === "sums") {
  const dir = path.resolve(root, args[1] ?? "dist");
  writeSums(dir);
} else if (command === "verify") {
  const dir = path.resolve(root, args[1] ?? "dist");
  verifySums(dir);
} else {
  console.error("Usage: release-artifacts.mjs collect [--out dist] | sums <dir> | verify <dir>");
  process.exit(1);
}
