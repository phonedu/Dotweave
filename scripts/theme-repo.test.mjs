import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  MAX_REPO_INDEX_BYTES,
  REPO_PREVIEW_HEIGHT,
  REPO_PREVIEW_WIDTH,
  THEME_REPO_INDEX_URL,
  compareVersions,
  fetchRepoIndex,
  fetchRepoPreview,
  fetchRepoTheme,
  isValidRepoThemeId,
  parseRepoIndex,
  pngInfo,
  repoPreviewUrl,
  repoThemeUrl,
} from "../src/web/theme-repo.js";

const COLORS = {
  "surface-desk": "#17171A",
  "surface-chrome": "#1C1C1E",
  "surface-panel": "#2C2C2E",
  "surface-menu": "#323236",
  "surface-status": "#1C1C1E",
  "text-primary": "#FFFFFF",
  "text-secondary": "#AEAEB2",
  "text-tertiary": "#9F9FA6",
  "text-disabled": "#8E8E93",
  "on-brand": "#FFFFFF",
  "line-hairline": "#FFFFFF1A",
  "line-soft": "#FFFFFF1F",
  focus: "#0A84FF",
  brand: "#0A84FF",
  "brand-fill": "#0071E3",
  "brand-text": "#7AB4FF",
  "status-success": "#30D158",
  "status-warning": "#FF9F0A",
  "status-danger": "#FF453A",
  "status-danger-fill": "#D70015",
  "status-danger-text": "#FF7A70",
  "status-info": "#7AB4FF",
  "state-hover": "#78788033",
  "state-active": "#7878804D",
  "state-selected": "#0A84FF29",
  "state-disabled": "#7878801F",
};

const repoTheme = (extra = {}) => ({
  schemaVersion: 1,
  id: "paper-ink",
  name: "纸墨",
  base: "dark",
  description: "测试主题",
  author: { name: "Dotweave", url: "https://github.com/phonedu" },
  license: "Apache-2.0",
  version: "1.0.0",
  updatedAt: "2026-12-15",
  colors: { ...COLORS },
  options: {},
  ...extra,
});

const indexEntry = (extra = {}) => ({
  id: "paper-ink",
  name: "纸墨",
  version: "1.0.0",
  base: "light",
  description: "暖白纸面",
  author: { name: "Dotweave", url: "https://github.com/phonedu" },
  license: "Apache-2.0",
  tags: ["paper", "warm"],
  path: "themes/paper-ink/theme.json",
  preview: "themes/paper-ink/preview.png",
  updatedAt: "2026-12-15",
  ...extra,
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function makePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(width * 3 + 1);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("repository ids and urls are restricted to safe slugs", () => {
  assert.equal(isValidRepoThemeId("paper-ink"), true);
  for (const id of ["system", "dark", "light", "hc", "custom-x", "Paper", "../x", "", "主题", "a".repeat(49)]) {
    assert.equal(isValidRepoThemeId(id), false, id);
  }
  assert.equal(repoThemeUrl("paper-ink"), "https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/themes/paper-ink/theme.json");
  assert.equal(repoPreviewUrl("paper-ink"), "https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/themes/paper-ink/preview.png");
  assert.throws(() => repoThemeUrl("dark"), /id/);
  assert.equal(THEME_REPO_INDEX_URL, "https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/index.json");
});

test("index parsing validates metadata and drops unsafe, duplicate or malformed rows", () => {
  const second = indexEntry({
    id: "paper-ink-two",
    name: "第二主题",
    license: undefined,
    tags: undefined,
    author: { name: "Dotweave" },
    path: "themes/paper-ink-two/theme.json",
    preview: null,
  });
  delete second.license;
  delete second.tags;
  const entries = parseRepoIndex({
    schemaVersion: 1,
    themes: [
      indexEntry(),
      second,
      indexEntry({ id: "paper-ink-two", name: "重复" }),
      indexEntry({ id: "system", name: "保留" }),
      indexEntry({ id: "bad-path", path: "../secret.json", name: "坏路径" }),
      indexEntry({ id: "bad-preview", preview: "https://evil.example/x.png", name: "坏预览" }),
      indexEntry({ id: "bad-author", author: { name: "x", url: "javascript:alert(1)" }, name: "坏作者" }),
      indexEntry({ id: "bad-version", version: "1.0", name: "坏版本" }),
      indexEntry({ id: "bad-date", updatedAt: "2026-99-99", name: "坏日期" }),
      indexEntry({ id: "bad-tags", tags: ["a", " a "], name: "重复标签" }),
      indexEntry({ id: "blank-desc", description: "   ", name: "空描述" }),
      indexEntry({ id: "bad-base", base: "neon", name: "坏基础" }),
      indexEntry({ id: "missing-author", author: undefined, name: "缺作者" }),
    ],
  });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].id, "paper-ink");
  assert.equal(entries[0].author.name, "Dotweave");
  assert.equal(entries[0].license, "Apache-2.0");
  assert.equal(entries[1].id, "paper-ink-two");
  assert.deepEqual(entries[1].author, { name: "Dotweave" });
  assert.equal(entries[1].license, "Apache-2.0");
  assert.equal(entries[1].preview, null);
  assert.throws(() => parseRepoIndex({ schemaVersion: 2, themes: [] }), /版本/);
  assert.throws(() => parseRepoIndex({ schemaVersion: 1 }), /themes/);
  assert.throws(() => parseRepoIndex({
    schemaVersion: 1,
    themes: Array.from({ length: 101 }, (_, index) => indexEntry({ id: `theme-${index}` })),
  }), /过大/);
});

test("version comparison follows semver including prereleases", () => {
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0", "1.1.0"), -1);
  assert.equal(compareVersions("1.2.0", "1.1.9"), 1);
  assert.equal(compareVersions("", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-beta", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
  assert.equal(compareVersions("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(compareVersions("1.0.0-rc.1", "1.0.0-beta.9"), 1);
});

test("index fetch uses official URL with safe options and surfaces errors", async () => {
  let requested = "";
  let fetchOptions = null;
  const entries = await fetchRepoIndex({
    fetchImpl: async (url, options) => {
      requested = url;
      fetchOptions = options;
      return new Response(JSON.stringify({ schemaVersion: 1, themes: [indexEntry()] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(requested, THEME_REPO_INDEX_URL);
  assert.equal(entries.length, 1);
  assert.equal(fetchOptions.redirect, "error");
  assert.equal(fetchOptions.credentials, "omit");
  assert.equal(fetchOptions.cache, "no-store");
  assert.ok(fetchOptions.signal instanceof AbortSignal);

  await assert.rejects(() => fetchRepoIndex({
    fetchImpl: async () => new Response("nope", { status: 500 }),
  }), /HTTP 500/);
  await assert.rejects(() => fetchRepoIndex({
    fetchImpl: async () => new Response(JSON.stringify({ schemaVersion: 1, themes: [] }), {
      status: 200,
      headers: { "content-length": String(MAX_REPO_INDEX_BYTES + 1) },
    }),
  }), /过大/);
  await assert.rejects(() => fetchRepoIndex({
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_REPO_INDEX_BYTES + 1));
        controller.close();
      },
    }), { status: 200 }),
  }), /过大/);
  await assert.rejects(() => fetchRepoIndex({
    timeoutMs: 20,
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    }),
  }), /超时/);
});

test("theme fetch validates schema, id, background and contrast", async () => {
  const fetchTheme = (theme) => fetchRepoTheme("paper-ink", {
    fetchImpl: async () => new Response(JSON.stringify(theme), { status: 200 }),
  });
  const valid = await fetchTheme(repoTheme());
  assert.equal(valid.id, "paper-ink");
  assert.equal(valid.name, "纸墨");
  assert.equal(valid.author.name, "Dotweave");

  await assert.rejects(() => fetchTheme(repoTheme({ id: "other" })), /id 与仓库不一致/);
  await assert.rejects(() => fetchTheme(repoTheme({ background: { assetId: "asset-1" } })), /背景图/);
  const missing = repoTheme();
  delete missing.colors["text-primary"];
  await assert.rejects(() => fetchTheme(missing), /text-primary/);
  const low = repoTheme();
  low.colors["text-primary"] = "#888888";
  low.colors["surface-desk"] = "#777777";
  low.colors["surface-panel"] = "#888888";
  await assert.rejects(() => fetchTheme(low), /对比度不足/);
  const badColor = repoTheme();
  badColor.colors["brand"] = "not-a-color";
  await assert.rejects(() => fetchTheme(badColor), /brand/);
});

test("preview fetch validates PNG signature, IHDR CRC and exact 512x320 size", async () => {
  const good = makePng(REPO_PREVIEW_WIDTH, REPO_PREVIEW_HEIGHT);
  assert.deepEqual(pngInfo(good), { width: 512, height: 320 });
  assert.throws(() => pngInfo(new Uint8Array([1, 2, 3])), /PNG/);
  assert.throws(() => pngInfo(makePng(513, 320)), /尺寸/);
  const tampered = Buffer.from(good);
  tampered[20] ^= 0xff;
  assert.throws(() => pngInfo(tampered), /IHDR|尺寸/);
  const blob = await fetchRepoPreview("paper-ink", {
    fetchImpl: async (url) => {
      assert.equal(url, repoPreviewUrl("paper-ink"));
      return new Response(good, { status: 200 });
    },
  });
  assert.equal(blob.type, "image/png");
  assert.equal(blob.size, good.length);
  await assert.rejects(() => fetchRepoPreview("paper-ink", {
    fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
  }), /PNG/);
});
