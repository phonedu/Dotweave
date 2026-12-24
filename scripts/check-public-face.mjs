#!/usr/bin/env node
// Public-face gate: keep internal workflow terms, task IDs, private doc paths,
// old internal brand names, and process dates out of the public repo.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .split(/\r?\n/).filter(Boolean);
const errors = [];

// Patterns are assembled from fragments so this script does not match itself.
const words = {
  task: "T" + "-\\d{3}",
  oldTool: "Pixel" + "Tool",
  oldApp: "Pixel" + "App",
  reviewTool: "open" + "code",
  device: "OXF" + "-AN10|PKT" + "0220512001548",
  refApp: "墨" + "契|Mo" + "qi",
  workflow: "用户" + "裁决|内部" + "复核|任务" + "编号|老" + "板|阶段" + "[0-9]",
  privateDrive: "C:" + "\\\\Project|/c/" + "Project|/mnt/" + "c/",
  internalStage: "\\bW\\d+(?:-\\d+)?\\b|\\bStage\\s*\\d+\\b",
};
const forbiddenGlobal = [
  ["internal task ID", new RegExp("\\b" + words.task + "\\b")],
  ["private doc path", new RegExp("docs/" + "(?:spec|plans|history|archive|reference)")],
  ["internal task/decision ledger", new RegExp("\\b(?:STATUS|TASKS|DECISIONS|DEATHS|PLANS)\\.md\\b")],
  ["old internal brand", new RegExp(words.oldTool)],
  ["old internal brand", new RegExp(words.oldApp, "i")],
  ["private AI review tool", new RegExp(words.reviewTool, "i")],
  ["internal workflow word", new RegExp(words.workflow)],
  ["real device/serial", new RegExp(words.device)],
  ["absolute private path", new RegExp(words.privateDrive)],
  ["internal reference sample name", new RegExp(words.refApp)],
  ["internal stage/worksheet label", new RegExp(words.internalStage)],
];
const commentExtensions = new Set([".rs", ".js", ".mjs", ".cjs", ".css", ".html", ".toml", ".yml", ".yaml"]);
const datePattern = /20\d\d-\d\d-\d\d/;

for (const file of tracked) {
  if (/\.(png|jpg|jpeg|gif|webp|ico|icns|jar|wasm|zip|pxproj|pdf|aseprite|mp4|webm|apng)$/i.test(file)) continue;
  if (file === "package-lock.json") continue;
  const body = readFileSync(path.join(ROOT, file), "utf8");
  for (const [why, re] of forbiddenGlobal) {
    const match = re.exec(body);
    if (match) errors.push(`${file}: ${why} (${match[0]})`);
  }
  if (commentExtensions.has(path.extname(file))) {
    const lines = body.split(/\r?\n/);
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      const isComment = trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")
        || trimmed.startsWith("<!--") || trimmed.startsWith("#") || /(^|\s)\/\/\s/.test(line);
      if (isComment && datePattern.test(line)) {
        errors.push(`${file}:${index + 1}: process date in comment (${line.match(datePattern)[0]})`);
      }
    });
  }
}

if (errors.length) {
  for (const error of errors) console.error(`public-face: ${error}`);
  process.exit(1);
}
console.log(`public-face ok (${tracked.length} tracked files)`);
