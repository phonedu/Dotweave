#!/usr/bin/env node
// Enforce the command-bus rule at the shell boundary .
//
// The document model lives in `pixel-core`; UI/CLI/WASM/AI may create a
// document, but every *edit* must go through `Editor::dispatch`. Those shells
// therefore must never touch the low-level mutation helpers (most are
// `pub(crate)`; this scan is the belt to the compiler's braces and also catches
// future visibility changes).
//
// Document *construction* calls (Document::new, add_layer/frame/cel on a fresh
// document, set_palette during load/new) are allowed: they build the initial
// state, not an edit.
//
// Hardening: the scan strips comments *and string literals* first, then
// matches bare identifiers. Name-only matching catches aliases (`let f =
// document_mut`), qualified paths and macros (`apply_inverse!`), which a
// `name(` regex missed. Shell crate tests/examples are scanned too, because a
// test helper can leak into a shell path just as easily as production code.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const FORBIDDEN = [
  "document_mut",
  "cel_mut",
  "image_mut",
  "replace_image",
  "bump_revision",
  "set_loaded_background_color",
  "set_format_extras",
  "reserve_id",
  "apply_inverse",
];

// The model and the file layer are the only code allowed to build/mutate a
// document directly. Every other crate is a shell and is scanned.
const MODEL_CRATES = new Set(["pixel-core", "pixel-io"]);

// `src` holds the shell; tests/examples/benches are compiled with it and can
// call the same APIs, so they are part of the boundary.
const SHELL_DIRS = ["src", "tests", "examples", "benches"];

const EXTENSIONS = new Set([".js", ".rs"]);

function shellTargets() {
  const targets = [path.join(ROOT, "src/web")];
  const crates = path.join(ROOT, "src/crates");
  for (const name of readdirSync(crates)) {
    if (MODEL_CRATES.has(name)) continue;
    for (const dir of SHELL_DIRS) {
      const full = path.join(crates, name, dir);
      if (existsSync(full) && statSync(full).isDirectory()) targets.push(full);
    }
  }
  return targets;
}

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === "pkg" || name === "node_modules" || name === "target") continue;
      out.push(...walk(full));
    } else if (EXTENSIONS.has(path.extname(name))) {
      out.push(full);
    }
  }
  return out;
}

/** Index just past a quoted string starting at `start` (or the end of input). */
function skipQuoted(text, start, quote) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

/**
 * If a Rust raw string starts at `start` (`r"…"`, `r#"…"#`, `br#"…"#`),
 * return the index just past it; otherwise -1.
 */
function rustRawEnd(text, start) {
  let i = start;
  if (text[i] === "b") i += 1;
  if (text[i] !== "r") return -1;
  i += 1;
  let hashes = 0;
  while (text[i] === "#") {
    hashes += 1;
    i += 1;
  }
  if (text[i] !== '"') return -1;
  i += 1;
  const close = '"' + "#".repeat(hashes);
  const end = text.indexOf(close, i);
  return end < 0 ? text.length : end + close.length;
}

/**
 * If a Rust char literal starts at `start`, return the index just past it.
 * A lone `'` (lifetime / label) returns -1 so it stays as code.
 */
function rustCharEnd(text, start) {
  const limit = Math.min(text.length, start + 16);
  for (let i = start + 1; i < limit; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === "'") return i + 1;
    if (text[i] === "\n") return -1;
  }
  return -1;
}

/**
 * Index just past a JS regex literal starting at `start`, or -1 when the
 * slash is division (or the literal never closes on this line).
 */
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      i += 1;
      while (/[a-z]/i.test(text[i] || "")) i += 1;
      return i;
    } else if (c === "\n") {
      return -1;
    }
    i += 1;
  }
  return -1;
}

/**
 * A `/` starts a regex only where an expression can start: after an operator,
 * an opening bracket, or a keyword such as `return`. After a value
 * (`a / b`) it is division and must stay as code.
 */
function regexCanStart(code, index) {
  let i = index - 1;
  while (i >= 0 && /\s/.test(code[i])) i -= 1;
  if (i < 0) return true;
  if ("([{=,:;!&|?+-*%~^<>".includes(code[i])) return true;
  if (!/[A-Za-z0-9_$]/.test(code[i])) return false;
  let start = i;
  while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) start -= 1;
  const word = code.slice(start, i + 1).join("");
  return [
    "return",
    "typeof",
    "case",
    "in",
    "of",
    "void",
    "delete",
    "throw",
    "new",
    "instanceof",
    "yield",
    "await",
  ].includes(word);
}

/**
 * Blank out comments and string literals while keeping newlines and string
 * length, so reported line numbers still point at the original source.
 * Template literals keep their `${…}` expressions as code: a mutation hidden
 * inside an interpolation must still be caught. Braces inside an
 * interpolation are counted so an object literal cannot end it early.
 */
function stripCode(text, lang) {
  const out = text.split("");
  const blank = (from, to) => {
    for (let i = from; i < to && i < out.length; i += 1) {
      if (out[i] !== "\n") out[i] = " ";
    }
  };

  // One entry per open `${`; `depth` counts nested braces inside it.
  const stack = [];
  let inTemplate = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];

    if (inTemplate) {
      if (c === "\\") {
        blank(i, i + 2);
        i += 2;
      } else if (c === "`") {
        blank(i, i + 1);
        inTemplate = false;
        i += 1;
      } else if (c === "$" && next === "{") {
        blank(i, i + 2);
        stack.push({ depth: 0 });
        inTemplate = false;
        i += 2;
      } else {
        blank(i, i + 1);
        i += 1;
      }
      continue;
    }

    if (c === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }

    if (lang === "js") {
      if (c === '"' || c === "'") {
        const end = skipQuoted(text, i, c);
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "`") {
        blank(i, i + 1);
        inTemplate = true;
        i += 1;
        continue;
      }
      if (c === "/" && regexCanStart(out, i)) {
        const end = skipRegex(text, i);
        if (end > 0) {
          blank(i, end);
          i = end;
          continue;
        }
      }
    } else {
      const raw = rustRawEnd(text, i);
      if (raw >= 0) {
        blank(i, raw);
        i = raw;
        continue;
      }
      if (c === '"') {
        const end = skipQuoted(text, i, '"');
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "'") {
        const end = rustCharEnd(text, i);
        if (end >= 0) {
          blank(i, end);
          i = end;
          continue;
        }
      }
    }

    if (stack.length) {
      if (c === "{") {
        stack[stack.length - 1].depth += 1;
        i += 1;
        continue;
      }
      if (c === "}") {
        const top = stack[stack.length - 1];
        if (top.depth > 0) {
          top.depth -= 1;
          i += 1;
          continue;
        }
        stack.pop();
        blank(i, i + 1);
        inTemplate = true;
        i += 1;
        continue;
      }
    }

    i += 1;
  }
  return out.join("");
}

/** Forbidden identifiers in a source text, with 1-based lines. */
function scanText(text, lang) {
  const code = stripCode(text, lang);
  const hits = [];
  for (const name of FORBIDDEN) {
    const pattern = new RegExp(`\\b${name}\\b`);
    code.split(/\r?\n/).forEach((line, index) => {
      if (pattern.test(line)) hits.push({ name, line: index + 1 });
    });
  }
  return hits;
}

// Guard against a stripper/regex typo silently disabling a rule.
function selfTest() {
  const cases = [
    ["doc.cel_mut(0);", "js", true],
    ["/* image_mut(1) */", "js", false],
    ["// replace_image(x)", "js", false],
    ["let fine = add_layer(name);", "js", false],
    ['const s = "document_mut(0)";', "js", false],
    ["const t = `${cel_mut(1)}`;", "js", true],
    ["const t = `document_mut(0)`;", "js", false],
    ["const re = /document_mut/;", "js", false],
    ["const x = a / document_mut;", "js", true],
    ["const t = `${{a:1}.a} document_mut(0)`;", "js", false],
    ["const t = `${{a: document_mut(1)}}`;", "js", true],
    ["apply_inverse!(x);", "rust", true],
    ["let f = document_mut;", "rust", true],
    ['let s = r#"replace_image("#;"#;', "rust", false],
    ["let c = 'a'; bump_revision();", "rust", true],
  ];
  for (const [sample, lang, expected] of cases) {
    const matched = scanText(sample, lang).length > 0;
    if (matched !== expected) {
      console.error(`commands: self-test failed for ${JSON.stringify(sample)}`);
      process.exit(1);
    }
  }
}

selfTest();

const errors = [];
for (const target of shellTargets()) {
  for (const file of walk(target)) {
    const lang = path.extname(file) === ".js" ? "js" : "rust";
    for (const hit of scanText(readFileSync(file, "utf8"), lang)) {
      errors.push(
        `${path.relative(ROOT, file)}:${hit.line}: direct mutation "${hit.name}" bypasses Editor::dispatch`,
      );
    }
  }
}

if (errors.length) {
  for (const error of errors) console.error(`commands: ${error}`);
  process.exit(1);
}
console.log("commands ok");
