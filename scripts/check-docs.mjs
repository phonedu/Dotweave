#!/usr/bin/env node
// Public documentation gate: required files exist and all relative links resolve.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const errors = [];
const required = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "ROADMAP.md",
  "LICENSE",
  "NOTICE",
  "THIRD_PARTY.md",
  "PROVENANCE.md",
  "docs/README.md",
  "docs/USER-GUIDE.md",
  "docs/FEATURES.md",
  "docs/DATA-AND-SYNC.md",
  "docs/DATA-SAFETY.md",
  "docs/SYNC.md",
  "docs/RECOVERY.md",
  "docs/LIMITS.md",
  "docs/FAQ.md",
  "docs/ARCHITECTURE.md",
  "docs/FORMAT.md",
  "docs/UI-SYSTEM.md",
  "docs/TESTING.md",
  "docs/EXTENDING.md",
  "docs/RELEASING.md",
];
for (const file of required) {
  if (!existsSync(path.join(ROOT, file))) errors.push(`missing required doc: ${file}`);
}

const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === "target") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (name.endsWith(".md")) files.push(full);
  }
};
walk(ROOT);
for (const file of files) {
  const body = readFileSync(file, "utf8");
  for (const match of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    let target = match[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    target = target.split("#")[0];
    if (!target || !/\.(?:md|html?|png|jpe?g|webp|svg)$/i.test(target) && !target.endsWith("/")) continue;
    const resolved = path.resolve(path.dirname(file), target);
    if (!existsSync(resolved)) {
      errors.push(`${path.relative(ROOT, file)}: broken link ${match[1]}`);
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`docs: ${error}`);
  process.exit(1);
}
console.log(`docs ok (${files.length} markdown files)`);
