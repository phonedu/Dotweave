#!/usr/bin/env node
// Privacy gate: scan tracked file paths, contents, and git history.
// No self-exemption. Exact private terms come from PIXWEFT_PRIVACY_EXTRA
// (a JSON array of [{ re, why }]), never hard-coded here.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const errors = [];
const generic = [
  ["personal drive path", /[A-Z]:[\\/][^\s"'`)]*|(?:\/c|\/mnt\/c)\/Project/],
  ["personal home path", /\/(?:home|Users)\/[A-Za-z0-9._-]+\//],
  ["private key material", new RegExp("-----BEGIN " + "(?:RSA |EC |OPENSSH )?" + "PRIVATE KEY-----")],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9]{20,}/],
  ["hard-coded password", /\b(?:password|passwd|secret)\s*[:=]\s*["'][^"']{6,}["']/i],
];

let extra = [];
const rawExtra = process.env.PIXWEFT_PRIVACY_EXTRA || "";
if (rawExtra.trim()) {
  try {
    extra = JSON.parse(rawExtra).map((item) => [item.why || "extra privacy rule", new RegExp(item.re, "i")]);
  } catch (error) {
    console.error(`privacy: invalid PIXWEFT_PRIVACY_EXTRA: ${error.message}`);
    process.exit(1);
  }
}

const run = (args) => {
  try { return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); }
  catch { return ""; }
};
const tracked = run(["ls-files"]).split(/\r?\n/).filter(Boolean);
if (!tracked.length) {
  console.error("privacy: no git-tracked files (run inside a git repo)");
  process.exit(1);
}

function checkText(label, text) {
  for (const [why, re] of [...generic, ...extra]) {
    const match = re.exec(text);
    if (match) errors.push(`${label}: ${why} (${match[0].slice(0, 80)})`);
    re.lastIndex = 0;
  }
}

for (const file of tracked) {
  checkText(`path ${file}`, file);
  if (/\.(png|jpg|jpeg|gif|webp|ico|wasm|zip|pdf|mp4|webm|apng)$/i.test(file)) continue;
  if (file === "package-lock.json") continue;
  if (!existsSync(path.join(ROOT, file))) continue;
  const body = readFileSync(path.join(ROOT, file), "utf8");
  if (body.length > 2_000_000) continue;
  checkText(file, body);
}

// Scan full reachable history for secrets/personal paths (after a fresh public
// repo init this is only the public history; locally it also catches mistakes).
const history = run(["log", "-p", "--all", "--no-color"]);
if (history) {
  for (const [why, re] of [...generic, ...extra]) {
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    let count = 0;
    let found = "";
    for (const match of history.matchAll(global)) {
      count += 1;
      if (!found) found = match[0].slice(0, 80);
    }
    if (count) errors.push(`history: ${why} (${count} hit(s), e.g. ${found})`);
  }
}

if (errors.length) {
  for (const error of errors) console.error(`privacy: ${error}`);
  process.exit(1);
}
console.log(`privacy ok (${tracked.length} tracked files${extra.length ? `, ${extra.length} extra rules` : ""})`);
