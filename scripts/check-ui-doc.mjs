#!/usr/bin/env node
// Keep the token list in docs/UI-SYSTEM.md in sync with the :root block in tokens.css.
//
// Values live only in CSS (single truth); the docs list names + purposes.
// This gate catches a token added to code without a doc entry (or a doc entry
// left behind after a rename), which is how the previous "two truths" started.
import { readFileSync } from 'node:fs';

const css = readFileSync('src/web/tokens.css', 'utf8');
const root = /:root\s*\{([\s\S]*?)\}/.exec(css)?.[1];
if (!root) {
  console.error('ui-doc: tokens.css has no :root block');
  process.exit(1);
}
const cssTokens = new Set([...root.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));

const doc = readFileSync('docs/UI-SYSTEM.md', 'utf8');
const section = /##\s+2\.\s+Token list[^\n]*\n([\s\S]*?)\n##\s+3\./.exec(doc)?.[1];
if (!section) {
  console.error('ui-doc: docs/UI-SYSTEM.md is missing Token list section');
  process.exit(1);
}
const docTokens = new Set([...section.matchAll(/`(--[\w-]+)`/g)].map((m) => m[1]));

const missing = [...cssTokens].filter((token) => !docTokens.has(token));
const extra = [...docTokens].filter((token) => !cssTokens.has(token));
// Any token-shaped name anywhere in UI-SYSTEM.md must exist; this catches old aliases and
// conceptual names that never became tokens.
const referenced = new Set([...doc.matchAll(/`(--[a-z0-9][\w-]*)`/g)].map((m) => m[1]));
const phantom = [...referenced].filter((token) => !cssTokens.has(token));

if (missing.length || extra.length || phantom.length) {
  for (const token of missing) console.error(`ui-doc: ${token} is in tokens.css but missing from UI-SYSTEM.md`);
  for (const token of extra) console.error(`ui-doc: ${token} is in UI-SYSTEM.md but not in tokens.css`);
  for (const token of phantom) console.error(`ui-doc: ${token} is referenced in UI-SYSTEM.md but does not exist in tokens.css`);
  process.exit(1);
}
console.log(`ui-doc ok (${cssTokens.size} tokens; ${referenced.size} referenced)`);
