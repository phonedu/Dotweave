#!/usr/bin/env node
// Browser acceptance smoke test for the Web/PWA shell .
//
// Serves `src/web` statically, drives headless Chromium with Playwright, and
// checks the flows from the original acceptance checklist that can run without a phone:
// draw/undo, save, both exports, PNG import, snapshot recovery, dual-tab
// conflict copy and the offline indicator.
//
// Usage: npm run test:e2e (rebuilds the wasm package first)
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import { deflateRawSync, deflateSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const WEB = path.join(ROOT, "src/web");
// Keep the browser test on the real schema version instead of a copied number.
const DB_VERSION = Number(
  /const DB_VERSION = (\d+)/.exec(readFileSync(path.join(WEB, "storage.js"), "utf8"))?.[1] || 4
);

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

function serve() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = path.join(WEB, path.normalize(rel).replace(/^([/\\])+/, ""));
    if (!file.startsWith(WEB) || !existsSync(file)) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const passed = [];

async function runStep(name, fn) {
  try {
    await fn();
  } catch (error) {
    console.error(`FAILED - ${name}`);
    throw error;
  }
  passed.push(name);
  console.log(`ok - ${name}`);
}

async function waitSession(page) {
  await page.waitForFunction(
    () => window.__pt && window.__pt.session() !== null,
    undefined,
    { timeout: 20000 }
  );
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function pngCrc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function makeTestPng(width, height) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(pngCrc32(body));
    return Buffer.concat([length, body, crc]);
  };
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

const ASEPRITE_FIXTURES = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/aseprite");
const asepriteFixture = (name) => readFileSync(path.join(ASEPRITE_FIXTURES, name));

// Create/open/export moved into the "more" menu ; save stays in the bar.
async function openMore(page) {
  await page.locator("#btn-more").click();
  await page.waitForSelector("#more-menu:not([hidden])");
  await page.waitForTimeout(60);
}

async function openSettingsImport(page) {
  await page.evaluate(() => window.__openSettings("storage"));
  await page.locator("#settings-import").click();
}

// New document + name + one stroke + a forced save. Used by the multi-project
// snapshot check below.
async function newCanvas(page, width, height, name) {
  // Most checks are single-document; close extra tabs so they stay isolated.
  await page.evaluate(() => window.__pt.closeOtherTabs());
  const previousId = await page.evaluate(() => window.__pt.session().project_id());
  await openMore(page);
  await page.locator("#btn-new").click();
  await page.locator("#new-width").fill(String(width));
  await page.locator("#new-height").fill(String(height));
  await page.locator("#new-create").click();
  await page.waitForFunction(
    ({ w, h, previousId }) => {
      const session = window.__pt.session();
      return (
        session.canvas_width() === w &&
        session.canvas_height() === h &&
        session.project_id() !== previousId &&
        JSON.parse(session.layers_json()).length === 1
      );
    },
    { w: width, h: height, previousId },
    { timeout: 10000 }
  );
  await page.locator("#doc-name").fill(name);
  await page.locator("#doc-name").dispatchEvent("change");
}

async function drawStroke(page) {
  const box = await page.locator("#view").boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx - 12, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 12, cy + 8, { steps: 5 });
  await page.mouse.up();
}

async function saveNow(page) {
  await page.locator("#btn-save").click();
  await page.waitForFunction(
    () => window.__pt.ui.dirty === false,
    undefined,
    { timeout: 10000 }
  );
}

async function waitToast(page, source, timeout = 10000) {
  try {
    await page.waitForFunction(
      (src) => new RegExp(src).test(document.querySelector("#toast").textContent),
      source,
      { timeout }
    );
  } catch (error) {
    const text = await page.evaluate(() => document.querySelector("#toast")?.textContent || "");
    throw new Error(`toast did not match /${source}/; got: ${text}`);
  }
}

function frameIds(page) {
  return page.evaluate(() =>
    JSON.parse(window.__pt.session().frames_json()).map((frame) => frame.id)
  );
}

function layerInfo(page) {
  return page.evaluate(() => JSON.parse(window.__pt.session().layers_json()));
}

// Group children must be a contiguous run directly below the group row
// (bottom-to-top array; the UI renders it reversed). .
function assertGroupBlock(layers, groupId, label) {
  const groupIndex = layers.findIndex((layer) => layer.id === groupId && layer.isGroup);
  if (groupIndex < 0) throw new Error(`${label}: group ${groupId} missing`);
  const children = layers
    .map((layer, index) => (layer.group === groupId ? index : -1))
    .filter((index) => index >= 0);
  if (!children.length) throw new Error(`${label}: group ${groupId} has no children`);
  if (children.at(-1) !== groupIndex - 1) {
    throw new Error(`${label}: group row is not directly above its children`);
  }
  if (children.at(-1) - children[0] + 1 !== children.length) {
    throw new Error(`${label}: group block is split`);
  }
}

function frameDurations(page) {
  return page.evaluate(() =>
    JSON.parse(window.__pt.session().frames_json()).map((frame) => frame.durationMs)
  );
}

async function setNumberField(page, selector, value) {
  await page.locator(selector).fill(String(value));
  await page.locator(selector).dispatchEvent("change");
}

function samplePixel(page, frame, x, y) {
  return page.evaluate(
    ({ frame, x, y }) => window.__pt.session().sample(frame, x, y),
    { frame, x, y }
  );
}

async function pointForPixel(page, x, y) {
  return page.evaluate(
    ({ x, y }) => {
      const r = window.__pt.canvasRect();
      const box = document.querySelector("#view").getBoundingClientRect();
      const zoom = window.__pt.ui.zoom;
      return { x: box.left + r.x + (x + 0.5) * zoom, y: box.top + r.y + (y + 0.5) * zoom };
    },
    { x, y }
  );
}

async function pngPixel(page, bytes, x, y) {
  const base64 = bytes.toString("base64");
  return page.evaluate(async ({ base64, x, y }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(x, y, 1, 1).data];
  }, { base64, x, y });
}

async function dragPixels(page, x0, y0, x1, y1, steps = 6) {
  const a = await pointForPixel(page, x0, y0);
  const b = await pointForPixel(page, x1, y1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps });
  await page.mouse.up();
}

async function openPlaybackSettings(page) {
  if (await page.locator("#playback-popover").isHidden()) {
    await page.locator("#btn-play-settings").click();
    await page.waitForSelector("#playback-popover:not([hidden])");
  }
}

async function openTool(page, tool) {
  const button = page.locator(`[data-tool="${tool}"]`);
  if (await button.isVisible().catch(() => false)) {
    await button.click();
    return;
  }
  await page.locator("#tools-more").click();
  await page.waitForSelector("#tools-more-pop:not([hidden])");
  await page.locator(`#tools-more-pop [data-more-tool="${tool}"]`).click();
}

/** Activate a selection tool and set its combine mode via the options flyout. */
async function selectToolMode(page, tool, mode) {
  await openTool(page, tool);
  if (await page.evaluate(() => document.querySelector("#tool-popover").hidden)) {
    await openTool(page, tool);
  }
  await page.locator(`[data-select-mode="${mode}"]`).click();
  await page.keyboard.press("Escape");
}

async function clickCanvasPixel(page, x, y) {
  const point = await page.evaluate(
    ({ x, y }) => {
      const r = window.__pt.canvasRect();
      const box = document.querySelector("#view").getBoundingClientRect();
      const zoom = window.__pt.ui.zoom;
      return { x: box.left + r.x + (x + 0.5) * zoom, y: box.top + r.y + (y + 0.5) * zoom };
    },
    { x, y }
  );
  await page.mouse.click(point.x, point.y);
}

function rgbaAt(page, x, y) {
  return page.evaluate(
    ({ x, y }) => {
      const session = window.__pt.session();
      const width = session.canvas_width();
      const rgba = session.rgba();
      const i = (y * width + x) * 4;
      return [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
    },
    { x, y }
  );
}

function exportedPngBytes(page, frame) {
  return page.evaluate((frame) => Array.from(window.__pt.session().export_png(frame, 1)), frame);
}

async function setForegroundHex(page, hex) {
  await page.locator("#fg-color").evaluate((el, value) => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, hex);
}

function readEditorDb(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["projects", "snapshots"], "readonly");
          const projects = tx.objectStore("projects").getAll();
          const snapshots = tx.objectStore("snapshots").getAll();
          tx.oncomplete = () =>
            resolve({
              projects: projects.result.map((rec) => ({ id: rec.id, name: rec.name })),
              snapshots: snapshots.result.map((rec) => ({
                projectId: rec.projectId,
                name: rec.name,
                savedAt: rec.savedAt,
              })),
            });
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      })
  );
}

// --- Malicious-file fixtures  -------------------------------------
// Minimal ZIP/PNG writers so the browser test can feed hostile archives
// without a production dependency.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const body = entry.store ? raw : deflateRawSync(raw);
    const method = entry.store ? 0 : 8;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    const localRecord = Buffer.concat([local, name, body]);
    locals.push(localRecord);
    centrals.push(Buffer.concat([central, name]));
    offset += localRecord.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

function pngChunk(type, data) {
  const kind = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
  return Buffer.concat([length, kind, data, crc]);
}

function rgbaPng(width, height, pixels) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    pixels.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Read a ZIP whose entries use the stored (method 0) format. */
function readStoredZip(buffer) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const size = buffer.readUInt32LE(offset + 18);
    const nameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
    const start = offset + 30 + nameLength + extraLength;
    entries.push({ name, method, data: buffer.subarray(start, start + size) });
    offset = start + size;
  }
  return entries;
}

/** A PNG that only declares a huge size (no usable pixel data). */
function pngWithDeclaredSize(width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", Buffer.alloc(0)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A JPEG with an oversized SOF declaration but no scan data. */
function jpegWithDeclaredSize(width, height) {
  const buf = Buffer.alloc(20);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf[4] = 0x00;
  buf[5] = 0x11; // segment length
  buf[6] = 0x08; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 0x03;
  return buf;
}

/** A WebP VP8X header with an oversized canvas declaration. */
function webpWithDeclaredSize(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

function hostileProject(cel, extras = [], manifest = null) {
  const manifestJson =
    manifest ??
    JSON.stringify({
      schemaVersion: 10,
      name: "evil",
      canvas: { width: 4, height: 4 },
      colorMode: "rgba8",
      layers: [{ id: "L1", name: "BG", visible: true, locked: false, opacity: 255 }],
      frames: [{ id: "F0", durationMs: 100 }],
      cels: [{ id: "C0", layer: "L1", frame: "F0", offset: [0, 0], image: "cels/L1_0.png" }],
      palette: "palette.json",
    });
  return buildZip([
    { name: "manifest.json", data: manifestJson },
    { name: "palette.json", data: JSON.stringify({ colors: ["#00000000", "#ff0000ff"] }) },
    { name: "cels/L1_0.png", data: cel },
    ...extras,
  ]);
}

async function importEvil(page, name, buffer) {
  await openSettingsImport(page);
  await page.setInputFiles("#file-input", {
    name,
    mimeType: name.endsWith(".png") ? "image/png" : "application/octet-stream",
    buffer,
  });
}

async function main() {
  if (!existsSync(path.join(WEB, "pkg/pixel_wasm.js"))) {
    throw new Error("web/pkg missing: run npm run build:web first");
  }
  const server = await serve();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  // E2E_CHANNEL=msedge runs the same checks in the installed Edge .
  const browser = await chromium.launch(
    process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {}
  );
  const context = await browser.newContext({
    acceptDownloads: true,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const pageErrors = [];
  // Theme repository requests are mocked; default mode aborts quickly so other
  // steps never touch the real GitHub raw host.
  const repoMock = {
    mode: "fail",
    requests: [],
    index: null,
    themes: {},
    preview: null,
    delayMs: 0,
  };
  const externalRequests = [];
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith(base)) {
      await route.continue();
      return;
    }
    const prefix = "https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/";
    if (!url.startsWith(prefix)) {
      externalRequests.push(url);
      await route.abort();
      return;
    }
    const path = url.slice(prefix.length);
    repoMock.requests.push(path);
    try {
      if (repoMock.delayMs) await new Promise((resolve) => setTimeout(resolve, repoMock.delayMs));
      if (repoMock.mode !== "ok") {
        await route.abort();
        return;
      }
      if (path === "index.json") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(repoMock.index) });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(repoMock.themes, path)) {
        const entry = repoMock.themes[path];
        await route.fulfill({
          status: entry.status || 200,
          contentType: "application/json",
          body: typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body),
        });
        return;
      }
      if (path.endsWith("/preview.png")) {
        await route.fulfill({ status: 200, contentType: "image/png", body: repoMock.preview });
        return;
      }
      await route.abort();
    } catch {
      // The page may close while a background preview request is in flight.
    }
  });
  page.on("pageerror", (error) => {
    pageErrors.push(String(error));
    console.error("pageerror:", error.stack || String(error));
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error("console:", message.text());
  });

  try {
    await runStep("boot loads the wasm session", async () => {
      await page.goto(`${base}/?debug=1`);
      await waitSession(page);
      assert((await page.title()).includes("Dotweave"), "unexpected title");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 64, "default canvas");
    });

    await runStep("Home is the first visible screen on a normal launch", async () => {
      const hctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const hp = await hctx.newPage();
      const errs = [];
      hp.on("pageerror", (error) => errs.push(String(error)));
      try {
        await hp.goto(`${base}/`, { waitUntil: "domcontentloaded" });
        const first = await hp.evaluate(() => {
          const dialog = document.querySelector("#projects-dialog");
          const app = document.querySelector("#app");
          const cs = getComputedStyle(dialog);
          const rect = dialog.getBoundingClientRect();
          return {
            visible: !dialog.hidden && cs.display !== "none",
            home: dialog.classList.contains("home"),
            covers: rect.left <= 0 && rect.top <= 0 && rect.width >= innerWidth && rect.height >= innerHeight,
            opaque: cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent",
            inert: app.inert,
          };
        });
        assert(first.visible && first.home && first.covers && first.opaque && first.inert,
          `Home was not the first opaque screen: ${JSON.stringify(first)}`);
        await hp.waitForFunction(
          () => /新建或导入第一个工程/.test(document.querySelector("#home-hero-name").textContent),
          undefined,
          { timeout: 10000 }
        );
        await hp.locator("#projects-new").click();
        assert(await hp.locator("#new-dialog").isVisible(), "Home New button did not work before the list filled");
        assert(errs.length === 0, `page errors on Home launch: ${errs.join("; ")}`);
      } finally {
        await hctx.close();
      }
    });

    await runStep("pencil stroke changes the hash and undo restores it", async () => {
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx - 20, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 20, cy + 15, { steps: 6 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "stroke did not change the document");
      await page.locator("#btn-undo").click();
      const undone = await page.evaluate(() => window.__pt.session().content_hash());
      assert(undone === before, "undo did not restore the pre-stroke hash");
    });

    await runStep("save reports success", async () => {
      await page.locator("#btn-save").click();
      await page.waitForFunction(
        () => /已保存/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
    });

    await runStep("rename during an in-flight save stays dirty and persists", async () => {
      const savedRevision = await page.evaluate(() => window.__pt.session().revision());
      await page.evaluate(() => window.__pt.holdNextSave(1000));
      await page.locator("#btn-save").click();
      await page.waitForFunction(
        () => /保存中/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
      // The save already captured bytes/revision; this rename must bump the
      // revision so that write cannot clear the dirty flag. The reload below
      // fails on the old behavior (first save clears dirty, later autosave is
      // a no-op because !dirty).
      await page.locator("#doc-name").fill("race-after");
      await page.locator("#doc-name").dispatchEvent("change");
      assert(
        (await page.evaluate(() => window.__pt.session().revision())) === savedRevision + 1,
        "rename during an in-flight save did not bump the revision"
      );
      await page.waitForFunction(
        () => !window.__pt.docs()[0].dirty,
        undefined,
        { timeout: 10000 }
      );
      await page.reload();
      await waitSession(page);
      await page.waitForFunction(
        () => document.querySelector("#doc-name").value === "race-after",
        undefined,
        { timeout: 10000 }
      );
    });

    let projectPath;
    let exportedHash;
    await runStep("export project downloads .pxproj", async () => {
      exportedHash = await page.evaluate(() => window.__pt.session().content_hash());
      await openMore(page);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#btn-export-project").click(),
      ]);
      const name = download.suggestedFilename();
      assert(name.endsWith(".pxproj"), `unexpected filename ${name}`);
      projectPath = await download.path();
      assert(readFileSync(projectPath).length > 0, "empty project download");
    });

    await runStep("imports a browser-renamed .pxproj.zip", async () => {
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "roundtrip.pxproj.zip",
        mimeType: "application/zip",
        buffer: readFileSync(projectPath),
      });
      await page.waitForFunction(
        () => document.querySelector("#doc-name").value === "roundtrip",
        undefined,
        { timeout: 10000 }
      );
      await waitSession(page);
      assert(
        (await page.evaluate(() => window.__pt.session().canvas_width())) === 64,
        "imported project size"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === exportedHash,
        "imported content differs from the exported project"
      );
      const names = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readonly");
              const all = tx.objectStore("projects").getAll();
              all.onsuccess = () => resolve(all.result.map((rec) => rec.name));
              all.onerror = () => reject(all.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      assert(names.includes("roundtrip"), "imported project was not saved locally");
    });

    let pngPath;
    await runStep("export PNG honours scale through the export dialog", async () => {
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      assert(await page.locator("#export-format").inputValue() === "png", "default format is not PNG");
      assert(await page.locator("#export-range-row").isHidden(), "PNG kept the frame range");
      assert(await page.locator("#export-loop-field").isHidden(), "PNG kept the loop option");
      await page.locator("#export-scale").selectOption("2");
      assert(
        /当前帧 · \d+×\d+/.test(await page.locator("#export-info").textContent()),
        "export info did not update"
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      assert(download.suggestedFilename().endsWith("@2x.png"), "scale not in filename");
      pngPath = await download.path();
      const bytes = readFileSync(pngPath);
      assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "not a PNG");
    });

    await runStep("PNG export composites the document background", async () => {
      await newCanvas(page, 8, 8, "background-export");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-bg-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-alpha").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-apply").click();
      await page.locator("#canvas-cancel").click();
      await saveNow(page);
      await page.reload();
      await page.waitForFunction(
        () => window.__pt && window.__pt.session()
          && window.__pt.session().background_color() === 0xff0000ff,
        undefined,
        { timeout: 20000 }
      );

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      const [redDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const redBytes = readFileSync(await redDownload.path());
      assert(JSON.stringify(await pngPixel(page, redBytes, 2, 2)) === "[255,0,0,255]",
        "PNG did not composite the red background");

      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-bg-transparent").click();
      await page.locator("#canvas-cancel").click();
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-background").selectOption("transparent");
      const [clearDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const clearBytes = readFileSync(await clearDownload.path());
      assert((await pngPixel(page, clearBytes, 2, 2))[3] === 0,
        "transparent background did not stay transparent in PNG");
    });

    await runStep("animation export dialog writes GIF, APNG and sprite sheet", async () => {
      await newCanvas(page, 8, 8, "anim-export");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 1, 1);
      await page.locator("#frame-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 2, 2);
      await page.evaluate(() => {
        const session = window.__pt.session();
        session.set_frame_duration(0, 100);
        session.set_frame_duration(1, 200);
        session.add_tag("walk", "F0", "F1", 0xffff00ff, "forward");
      });

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("gif");
      await page.locator("#export-range").selectOption("all");
      await page.locator("#export-scale").selectOption("2");
      const [gifDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const gif = readFileSync(await gifDownload.path());
      assert(gif.subarray(0, 6).toString() === "GIF89a", "GIF signature missing");
      assert(gif.includes(Buffer.from("NETSCAPE2.0")), "GIF loop extension missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("apng");
      await page.locator("#export-range").selectOption("all");
      const [apngDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const apng = readFileSync(await apngDownload.path());
      assert(apng.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "APNG signature");
      assert(apng.includes(Buffer.from("acTL")) && apng.includes(Buffer.from("fcTL")), "APNG chunks missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("sheet");
      await page.locator("#export-range").selectOption("tag");
      await page.locator("#export-tag").selectOption({ index: 1 });
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-columns").fill("2");
      const sheetDownloads = [];
      let resolveSheet;
      const twoDownloads = new Promise((resolve) => { resolveSheet = resolve; });
      const onSheetDownload = (download) => {
        sheetDownloads.push(download);
        if (sheetDownloads.length >= 2) resolveSheet();
      };
      page.on("download", onSheetDownload);
      await page.locator("#export-run").click();
      await twoDownloads;
      page.off("download", onSheetDownload);
      const names = sheetDownloads.map((download) => download.suggestedFilename());
      assert(names.some((name) => name.endsWith(".png")), "sprite sheet PNG missing");
      assert(names.some((name) => name.endsWith(".json")), "sprite sheet JSON missing");
      const jsonDownload = sheetDownloads.find((download) => download.suggestedFilename().endsWith(".json"));
      const meta = JSON.parse(readFileSync(await jsonDownload.path(), "utf8"));
      assert(meta.frames.length === 2, "sprite sheet frame count");
      assert(meta.frames[0].duration === 100 && meta.frames[1].duration === 200, "sprite durations");
      assert(meta.tags[0].name === "walk", "sprite tag metadata missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      assert((await page.locator("#export-format").inputValue()) === "sheet", "export format not remembered");
      assert((await page.locator("#export-range").inputValue()) === "tag", "export range not remembered");
      assert((await page.locator("#export-columns").inputValue()) === "2", "sprite columns not remembered");
      await page.locator("#export-cancel").click();
    });

    await runStep("backup all projects downloads a ZIP with project entries", async () => {
      await saveNow(page);
      await page.evaluate(() => window.__openSettings("storage"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#settings-backup").click(),
      ]);
      const entries = readStoredZip(readFileSync(await download.path()));
      const manifestEntry = entries.find((entry) => entry.name === "backup.json");
      assert(manifestEntry, "backup manifest missing");
      assert(entries.every((entry) => entry.method === 0), "backup should use stored ZIP entries");
      const manifest = JSON.parse(manifestEntry.data.toString("utf8"));
      assert(manifest.projects.length > 0, "backup manifest has no projects");
      const projectEntries = entries.filter((entry) => entry.name.endsWith(".pxproj"));
      assert(projectEntries.length === manifest.projects.length, "backup project count mismatch");
      assert(
        projectEntries.every((entry) => entry.data.length > 0),
        "backup contains an empty project"
      );
    });

    await runStep("import PNG as a layer and undo", async () => {
      await newCanvas(page, 8, 8, "import-layer");
      const before = await layerInfo(page);
      await openMore(page);
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator("#btn-import-layer").click(),
      ]);
      const pixels = Buffer.alloc(2 * 2 * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 255;
        pixels[i + 3] = 255;
      }
      await chooser.setFiles({
        name: "layer.png",
        mimeType: "image/png",
        buffer: rgbaPng(2, 2, pixels),
      });
      await page.waitForFunction(
        (count) => JSON.parse(window.__pt.session().layers_json()).length === count + 1,
        before.length,
        { timeout: 10000 }
      );
      const after = await layerInfo(page);
      assert(after.length === before.length + 1, "import as layer did not add one layer");
      const layerId = await page.evaluate(() => window.__pt.ui.layerId);
      assert(after.some((layer) => layer.id === layerId), "imported layer was not selected");
      assert((await samplePixel(page, 0, 0, 0)) !== 0, "imported PNG pixels missing");
      await page.locator("#btn-undo").click();
      assert((await layerInfo(page)).length === before.length, "import layer undo failed");
    });

    await runStep("project library renames, duplicates, deletes and keeps recents", async () => {
      await newCanvas(page, 8, 8, "manage-alpha");
      await saveNow(page);
      await newCanvas(page, 8, 8, "manage-beta");
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        /(B|KB|MB)$/.test((await page.locator(".project-item").first().locator(".project-meta").textContent()).trim()),
        "project size missing from card meta"
      );
      let beta = page.locator(".project-item").filter({ hasText: "manage-beta" });
      assert(await beta.count() === 1, "manage-beta card missing");
      const betaId = await beta.getAttribute("data-id");
      assert(!(await beta.locator(".project-action").filter({ hasText: "删除" }).isDisabled()),
        "open project should be deletable");
      await beta.locator(".project-menu-btn").click();
      await beta.locator(".project-action").filter({ hasText: "改名" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-name").fill("manage-beta renamed");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => [...document.querySelectorAll(".project-item")]
          .some((item) => item.dataset.id === id && item.textContent.includes("manage-beta renamed")),
        betaId,
        { timeout: 10000 }
      );
      const renamed = page.locator(".project-item").filter({ hasText: "manage-beta renamed" });
      assert((await renamed.getAttribute("data-id")) === betaId, "rename changed project id");

      await renamed.locator(".project-menu-btn").click();
      await renamed.locator(".project-action").filter({ hasText: "复制" }).click();
      await page.waitForFunction(
        () => [...document.querySelectorAll(".project-name")]
          .some((name) => name.textContent.includes("manage-beta renamed 副本")),
        undefined,
        { timeout: 10000 }
      );
      const copy = page.locator(".project-item").filter({ hasText: "manage-beta renamed 副本" });
      const copyId = await copy.getAttribute("data-id");
      assert(copyId && copyId !== betaId, "duplicate reused the project id");
      await copy.locator(".project-menu-btn").click();
      await copy.locator(".project-action").filter({ hasText: "删除" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => ![...document.querySelectorAll(".project-item")].some((item) => item.dataset.id === id),
        copyId,
        { timeout: 10000 }
      );

      await page.locator(".project-item").filter({ hasText: "manage-beta renamed" })
        .locator(".project-card").click();
      await waitSession(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        (await page.locator(".project-item .project-name").first().textContent()).includes("manage-beta renamed"),
        "recently opened project is not first"
      );
      const deleteOpen = page.locator(".project-item").filter({ hasText: "manage-beta renamed" })
        .locator(".project-action").filter({ hasText: "删除" });
      assert(!(await deleteOpen.isDisabled()), "active project should be deletable");
      await page.locator(".project-item").filter({ hasText: "manage-beta renamed" }).locator(".project-menu-btn").click();
      await deleteOpen.click();
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        () => ![...document.querySelectorAll(".project-item")]
          .some((item) => item.textContent.includes("manage-beta renamed")),
        undefined,
        { timeout: 10000 }
      );
      assert(await page.locator("#projects-dialog").isVisible(), "library closed after deleting open project");
      assert((await page.locator(".doc-tab").count()) === 1, "delete left no usable tab");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
    });

    await runStep("import PNG as a single-layer document", async () => {
      await openSettingsImport(page);
      // download.path has no extension: give the file a real name so the
      // shell routes it through the PNG branch.
      await page.setInputFiles("#file-input", {
        name: "import@2x.png",
        mimeType: "image/png",
        buffer: readFileSync(pngPath),
      });
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert(!(await page.locator("#loss-scale-row").isVisible()), "scale row leaked into import");
      await page.locator("#loss-ok").click();
      await page.waitForFunction(
        () => /已导入 PNG/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      const width = await page.evaluate(() => window.__pt.session().canvas_width());
      assert(width === 128, `2x PNG import should be 128 wide, got ${width}`);
    });

    await runStep("snapshot recovery after a missing project record", async () => {
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readwrite");
              tx.objectStore("projects").clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      await page.reload();
      await waitSession(page);
      await page.waitForSelector("#recovery:not([hidden])", { timeout: 10000 });
      await page.locator("#recovery-restore").click();
      await page.waitForFunction(
        () => /已恢复/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 128, "snapshot lost");
    });

    // Regression: a global newest-snapshot lookup restored another project's
    // snapshot. Both projects keep snapshots; boot points at the older one.
    await runStep("recovery picks the last project's snapshot, not a newer one", async () => {
      await newCanvas(page, 96, 96, "snap-b");
      await drawStroke(page);
      await saveNow(page);
      // Keep snap-c's timestamp strictly newer so a global newest-snapshot
      // lookup would be visible in the assertion below.
      await page.waitForTimeout(10);
      await newCanvas(page, 112, 112, "snap-c");
      await drawStroke(page);
      await saveNow(page);

      const db = await readEditorDb(page);
      const b = db.projects.find((rec) => rec.name === "snap-b");
      const c = db.projects.find((rec) => rec.name === "snap-c");
      assert(b && c, "snap-b/snap-c records missing");
      const snapB = db.snapshots.find((rec) => rec.projectId === b.id);
      const snapC = db.snapshots.find((rec) => rec.projectId === c.id);
      assert(snapB && snapC, "snap-b/snap-c snapshots missing");
      assert(snapC.savedAt > snapB.savedAt, "snap-c snapshot should be newer");

      // Keep both snapshots, drop both records, and point boot at snap-b.
      await page.evaluate((id) => localStorage.setItem("pixeltool:last", id), b.id);
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readwrite");
              tx.objectStore("projects").clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      await page.reload();
      await waitSession(page);
      await page.waitForSelector("#recovery:not([hidden])", { timeout: 10000 });
      const text = await page.locator("#recovery-text").textContent();
      assert(text.includes("snap-b"), `recovery should name snap-b, got: ${text}`);
      await page.locator("#recovery-restore").click();
      await page.waitForFunction(
        () => /已恢复/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert(
        (await page.evaluate(() => window.__pt.session().canvas_width())) === 96,
        "recovered the wrong project's snapshot"
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "snap-b",
        "recovered the wrong project name"
      );
    });

    await runStep("second tab gets a conflict copy instead of overwriting", async () => {
      const other = await context.newPage();
      other.on("pageerror", (error) => pageErrors.push(String(error)));
      other.on("console", (message) => {
        if (message.type() === "error") console.error("other console:", message.text());
      });
      await other.goto(`${base}/?debug=1`);
      await waitSession(other);

      // First tab writes a newer record.
      await page.locator("#doc-name").fill("conflict-source");
      await page.locator("#doc-name").dispatchEvent("change");
      await page.locator("#btn-save").click();
      // Wait for this save to actually finish (dirty clears) before the other
      // tab writes, otherwise the write order is nondeterministic.
      await page.waitForFunction(
        () => window.__pt.ui.dirty === false,
        undefined,
        { timeout: 10000 }
      );

      // Second tab still holds the older revision and saves.
      await other.locator("#doc-name").fill("conflict-loser");
      await other.locator("#doc-name").dispatchEvent("change");
      await other.locator("#btn-save").click();
      await other.waitForFunction(
        () => /冲突副本/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      await other.waitForSelector("#save-notice:not([hidden])");
      assert(
        (await other.locator("#save-notice-text").textContent()).includes("冲突副本"),
        "conflict notice not shown"
      );
      const names = await other.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readonly");
              const all = tx.objectStore("projects").getAll();
              all.onsuccess = () => resolve(all.result.map((rec) => rec.name));
              all.onerror = () => reject(all.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      assert(names.includes("conflict-source"), "the original record was overwritten");
      assert(
        names.some((name) => name.includes("冲突副本")),
        "conflict copy was not saved"
      );
      await other.close();
    });

    await runStep("offline state is visible", async () => {
      await context.setOffline(true);
      await page.waitForFunction(() => navigator.onLine === false);
      const offlineClass = await page.evaluate(() =>
        document.querySelector("#status-save").classList.contains("offline")
      );
      assert(offlineClass, "offline class missing");
      await context.setOffline(false);
    });

    await runStep("100 strokes undo and redo stay consistent", async () => {
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const after = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) {
          // A 10x10 grid, so every stroke touches a distinct pixel.
          s.begin_stroke(0, 0, i % 10, Math.floor(i / 10), 1, 0xff000000);
          s.end_stroke();
        }
        return s.content_hash();
      });
      assert(after !== before, "100 strokes did not change the hash");

      const undone = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) s.undo();
        return s.content_hash();
      });
      assert(undone === before, "100 undos did not restore the start");

      const redone = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) s.redo();
        return s.content_hash();
      });
      assert(redone === after, "100 redos did not reach the end");
    });

    await runStep("corrupt project import is rejected without breaking the editor", async () => {
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "broken.pxproj",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("this is not a zip archive"),
      });
      await page.waitForFunction(
        () => /打开失败/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "app stopped accepting edits after a rejected import");
    });

    await runStep("Aseprite import shows loss report, unique names and readable errors", async () => {
      await newCanvas(page, 16, 16, "aseprite-base");
      const baseId = await page.evaluate(() => window.__pt.session().project_id());
      const importAseprite = async (fileName, fixtureName) => {
        await openSettingsImport(page);
        await page.setInputFiles("#file-input", {
          name: fileName,
          mimeType: "application/octet-stream",
          buffer: asepriteFixture(fixtureName),
        });
      };
      const sessionSummary = () =>
        page.evaluate(() => {
          const session = window.__pt.session();
          return {
            id: session.project_id(),
            name: document.querySelector("#doc-name").value,
            width: session.canvas_width(),
            height: session.canvas_height(),
            frames: JSON.parse(session.frames_json()).length,
            layers: JSON.parse(session.layers_json()).length,
            hash: session.content_hash(),
            docs: window.__pt.docs().length,
          };
        });

      // Lossless import: no-loss dialog, new project/tab, base record intact.
      await importAseprite("hero.aseprite", "rgba_multiframe.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert(
        (await page.locator("#loss-title").textContent()) === "已导入 Aseprite 工程",
        "Aseprite report title missing"
      );
      const noLossHint = await page.locator("#loss-hint").textContent();
      assert(
        noLossHint.includes("hero") && noLossHint.includes("没有损失"),
        `no-loss hint wrong: ${noLossHint}`
      );
      const noLossItems = await page.locator("#loss-list li").allTextContents();
      assert(
        noLossItems.length === 1 && noLossItems[0].includes("无损失"),
        `no-loss report items wrong: ${JSON.stringify(noLossItems)}`
      );
      assert(!(await page.locator("#loss-cancel").isVisible()), "Aseprite report leaked cancel");
      assert(!(await page.locator("#loss-scale-row").isVisible()), "Aseprite report leaked scale");
      assert(!(await page.locator("#loss-skip-row").isVisible()), "Aseprite report leaked skip");
      assert((await page.locator("#loss-ok").textContent()) === "关闭", "Aseprite report ok label");
      // Escape/back also closes a report, through dialog._cancel.
      await page.keyboard.press("Escape");
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      await waitToast(page, "已导入 Aseprite 工程（新标签）");
      const first = await sessionSummary();
      assert(first.id !== baseId, "Aseprite import reused the source project id");
      assert(first.name === "hero", `Aseprite project name is ${first.name}`);
      assert(
        first.width === 8 && first.height === 8 && first.frames === 3 && first.layers === 1,
        `Aseprite structure wrong: ${JSON.stringify(first)}`
      );
      const recordsAfterFirst = (await readEditorDb(page)).projects;
      assert(
        recordsAfterFirst.some((rec) => rec.id === baseId && rec.name === "aseprite-base"),
        "Aseprite import overwrote the current project record"
      );
      assert(
        recordsAfterFirst.some((rec) => rec.id === first.id && rec.name === "hero"),
        "Aseprite import did not create a new local record"
      );

      // The shared loss dialog must restore the PNG pre-confirm UI after a report.
      const beforePng = await sessionSummary();
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "cancel-me.png",
        mimeType: "image/png",
        buffer: makeTestPng(4, 4),
      });
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert((await page.locator("#loss-title").textContent()) === "导入 PNG", "PNG pre-confirm title wrong");
      assert(await page.locator("#loss-cancel").isVisible(), "PNG pre-confirm lost its cancel button");
      assert((await page.locator("#loss-ok").textContent()) === "继续", "PNG pre-confirm lost its ok label");
      assert(!(await page.locator("#loss-hint").isVisible()), "PNG pre-confirm leaked the Aseprite hint");
      await page.locator("#loss-cancel").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const afterPngCancel = await sessionSummary();
      assert(
        afterPngCancel.id === beforePng.id && afterPngCancel.docs === beforePng.docs,
        "canceling the PNG pre-confirm changed the document"
      );

      // Re-importing the same name gets a unique suffix and fresh identity.
      await importAseprite("hero.aseprite", "rgba_multiframe.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      await page.locator("#loss-ok").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const second = await sessionSummary();
      assert(second.id !== first.id, "second Aseprite import reused the first id");
      assert(second.name === "hero 2", `duplicate Aseprite name is ${second.name}`);
      assert(
        second.frames === 3 && second.width === 8 && second.height === 8,
        `second Aseprite import structure wrong: ${JSON.stringify(second)}`
      );

      // Lossy import surfaces localized items with counts.
      await importAseprite("palette.aseprite", "indexed_large_palette.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      const lossyItems = await page.locator("#loss-list li").allTextContents();
      assert(lossyItems.length === 3, `expected 3 loss items, got ${JSON.stringify(lossyItems)}`);
      assert(
        lossyItems.some((text) => text.includes("提示：索引色像素已按文件调色板转换为 RGBA8")),
        `indexed loss item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        lossyItems.some((text) => text.includes("警告：调色板已截断为前 32 色")),
        `palette truncation item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        lossyItems.some((text) => text.includes("警告：不支持调色板色块名称")),
        `palette name item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        (await page.locator("#loss-hint").textContent()).includes("palette"),
        "lossy report hint missing project name"
      );
      await page.locator("#loss-ok").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const lossy = await sessionSummary();
      assert(lossy.name === "palette" && lossy.id !== second.id, "lossy Aseprite import identity wrong");

      // Malformed and over-limit files give readable errors without side effects.
      const beforeBad = await sessionSummary();
      const beforeBadRecords = (await readEditorDb(page)).projects.length;
      await importAseprite("broken.aseprite", "bad_header_magic.aseprite");
      await waitToast(page, "无法导入 Aseprite：不是有效的 \\.aseprite 文件（invalid-magic）");
      const afterBad = await sessionSummary();
      assert(
        afterBad.id === beforeBad.id && afterBad.hash === beforeBad.hash && afterBad.docs === beforeBad.docs,
        "malformed Aseprite import changed the current document or tabs"
      );
      assert(
        (await readEditorDb(page)).projects.length === beforeBadRecords,
        "malformed Aseprite import created a record"
      );
      await importAseprite("huge.aseprite", "oversize_canvas.aseprite");
      await waitToast(page, "无法导入 Aseprite：画布超过 1024×1024 上限（canvas-too-large）");
      const afterOversize = await sessionSummary();
      assert(
        afterOversize.id === beforeBad.id && afterOversize.hash === beforeBad.hash
          && afterOversize.docs === beforeBad.docs,
        "over-limit Aseprite import changed the current document or tabs"
      );
      assert(
        (await readEditorDb(page)).projects.length === beforeBadRecords,
        "over-limit Aseprite import created a record"
      );
      await page.evaluate(() => window.__pt.closeOtherTabs());
    });

    await runStep("Home has no import entry and Aseprite loss report fits a 390px viewport", async () => {
      const hctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const hp = await hctx.newPage();
      const errs = [];
      hp.on("pageerror", (error) => errs.push(String(error)));
      try {
        await hp.goto(`${base}/`, { waitUntil: "domcontentloaded" });
        await hp.waitForSelector("#projects-dialog:not([hidden])");
        await hp.waitForFunction(
          () => /新建或导入第一个工程/.test(document.querySelector("#home-hero-name").textContent),
          undefined,
          { timeout: 10000 }
        );
        const homeFit = await hp.evaluate(() => {
          const shell = document.querySelector(".home-shell");
          const settings = document.querySelector("#gallery-settings").getBoundingClientRect();
          const create = document.querySelector("#projects-new").getBoundingClientRect();
          return {
            importExists: Boolean(document.querySelector("#home-import")),
            scroll: shell.scrollWidth,
            client: shell.clientWidth,
            settingsLeft: settings.left,
            settingsRight: settings.right,
            createLeft: create.left,
            createRight: create.right,
            width: innerWidth,
          };
        });
        assert(!homeFit.importExists, "Home still has an import button");
        assert(
          homeFit.scroll <= homeFit.client + 1,
          `Home overflows horizontally at 390: ${JSON.stringify(homeFit)}`
        );
        assert(
          homeFit.settingsLeft >= -1 && homeFit.settingsRight <= homeFit.width + 1
            && homeFit.createLeft >= -1 && homeFit.createRight <= homeFit.width + 1,
          `Home actions leave a 390px viewport: ${JSON.stringify(homeFit)}`
        );

        const longName = "A".repeat(60);
        await hp.goto(`${base}/?debug=1`);
        await waitSession(hp);
        await openSettingsImport(hp);
        await hp.setInputFiles("#file-input", {
          name: `${longName}.aseprite`,
          mimeType: "application/octet-stream",
          buffer: asepriteFixture("extra_chunks.aseprite"),
        });
        await hp.waitForSelector("#loss-dialog:not([hidden])");
        const report = await hp.evaluate(() => {
          const dialog = document.querySelector("#loss-dialog .dialog");
          const list = document.querySelector("#loss-list");
          const rect = dialog.getBoundingClientRect();
          const ok = document.querySelector("#loss-ok").getBoundingClientRect();
          return {
            title: document.querySelector("#loss-title").textContent,
            hint: document.querySelector("#loss-hint").textContent,
            items: [...document.querySelectorAll("#loss-list li")].map((li) => li.textContent),
            scroll: dialog.scrollWidth,
            client: dialog.clientWidth,
            listScroll: list.scrollWidth,
            listClient: list.clientWidth,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            okBottom: ok.bottom,
            width: innerWidth,
            height: innerHeight,
            homeHidden: document.querySelector("#projects-dialog").hidden,
            cancelVisible: !document.querySelector("#loss-cancel").hidden,
          };
        });
        assert(report.title === "已导入 Aseprite 工程", `390 report title wrong: ${report.title}`);
        assert(report.hint.includes(longName), "390 report hint lost the long project name");
        assert(report.items.length === 7, `expected 7 loss items, got ${JSON.stringify(report.items)}`);
        assert(
          report.items.some((text) => text.includes("已忽略未知数据块")),
          `390 report missing localized item: ${JSON.stringify(report.items)}`
        );
        assert(
          report.scroll <= report.client + 1 && report.listScroll <= report.listClient + 1,
          `Aseprite report overflows horizontally at 390: ${JSON.stringify(report)}`
        );
        assert(
          report.left >= -1 && report.right <= report.width + 1
            && report.top >= -1 && report.bottom <= report.height + 1,
          `Aseprite report leaves a 390px viewport: ${JSON.stringify(report)}`
        );
        assert(report.okBottom <= report.height + 1, "Aseprite report close button is unreachable");
        assert(!report.cancelVisible, "Aseprite report shows a cancel button");

        // A short viewport forces the report list to scroll while keeping the
        // close action reachable without horizontal overflow.
        await hp.setViewportSize({ width: 390, height: 360 });
        await hp.waitForTimeout(120);
        const tall = await hp.evaluate(() => {
          const dialog = document.querySelector("#loss-dialog .dialog");
          const list = document.querySelector("#loss-list");
          const rect = dialog.getBoundingClientRect();
          const ok = document.querySelector("#loss-ok").getBoundingClientRect();
          return {
            listScroll: list.scrollHeight,
            listClient: list.clientHeight,
            okBottom: ok.bottom,
            top: rect.top,
            bottom: rect.bottom,
            scroll: dialog.scrollWidth,
            client: dialog.clientWidth,
            height: innerHeight,
          };
        });
        assert(
          tall.listScroll > tall.listClient,
          `short viewport did not scroll the loss list: ${JSON.stringify(tall)}`
        );
        assert(
          tall.top >= -1 && tall.bottom <= tall.height + 1 && tall.okBottom <= tall.height + 1,
          `Aseprite report actions leave a 360px-tall viewport: ${JSON.stringify(tall)}`
        );
        assert(tall.scroll <= tall.client + 1, `short viewport report overflows horizontally: ${JSON.stringify(tall)}`);
        await hp.setViewportSize({ width: 390, height: 844 });
        await hp.waitForTimeout(120);

        await hp.locator("#loss-ok").click();
        await hp.waitForSelector("#loss-dialog", { state: "hidden" });
        await hp.waitForFunction(
          () => /已导入 Aseprite 工程/.test(document.querySelector("#toast").textContent),
          undefined,
          { timeout: 10000 }
        );
        const imported = await hp.evaluate(() => {
          const session = window.__pt.session();
          return {
            name: document.querySelector("#doc-name").value,
            tab: document.querySelector(".doc-tab.active .name")?.textContent?.trim() || "",
            width: session.canvas_width(),
            frames: JSON.parse(session.frames_json()).length,
          };
        });
        assert(
          imported.name === longName && imported.tab === longName
            && imported.width === 8 && imported.frames === 1,
          `Settings Aseprite import wrong: ${JSON.stringify(imported)}`
        );
        assert(errs.length === 0, `page errors during Aseprite import: ${errs.join("; ")}`);
      } finally {
        await hctx.close();
      }
    });

    await runStep("selection clips painting outside the rectangle", async () => {
      await page.locator('[data-tool="select"]').click();
      const box = await page.locator("#view").boundingBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx - 24, cy - 24);
      await page.mouse.down();
      await page.mouse.move(cx + 24, cy + 24, { steps: 6 });
      await page.mouse.up();

      const selection = await page.evaluate(() => window.__pt.ui.selection);
      assert(selection && selection.w > 0 && selection.h > 0, "no selection rectangle");
      // Clear the selected pixels so the "inside paints" check cannot be
      // satisfied by a colour that was already there.
      await page.keyboard.press("Delete");
      await page.locator('[data-tool="pencil"]').click();

      const sampleAt = async (clientX, clientY) =>
        page.evaluate(({ x, y }) => {
          const p = window.__pt.toPixel(x, y);
          return p ? window.__pt.session().sample(0, p[0], p[1]) : null;
        }, { x: clientX, y: clientY });

      // Canvas pixel (1,1): inside the canvas, far outside the selection.
      const outside = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const box = document.querySelector("#view").getBoundingClientRect();
        return { x: box.left + r.x + 1.5 * window.__pt.ui.zoom, y: box.top + r.y + 1.5 * window.__pt.ui.zoom };
      });
      const outsideBefore = await sampleAt(outside.x, outside.y);
      await page.mouse.move(outside.x, outside.y);
      await page.mouse.down();
      await page.mouse.move(outside.x + 2, outside.y + 2, { steps: 2 });
      await page.mouse.up();
      const outsideAfter = await sampleAt(outside.x, outside.y);
      assert(outsideBefore === outsideAfter, "painted outside the selection");

      const inside = await page.evaluate((sel) => {
        const r = window.__pt.canvasRect();
        const box = document.querySelector("#view").getBoundingClientRect();
        const px = sel.x + (sel.w - 1) / 2;
        const py = sel.y + (sel.h - 1) / 2;
        return { x: box.left + r.x + (px + 0.5) * window.__pt.ui.zoom, y: box.top + r.y + (py + 0.5) * window.__pt.ui.zoom };
      }, selection);
      const insideBefore = await sampleAt(inside.x, inside.y);
      await page.mouse.move(inside.x, inside.y);
      await page.mouse.down();
      await page.mouse.move(inside.x + 2, inside.y + 2, { steps: 2 });
      await page.mouse.up();
      const insideAfter = await sampleAt(inside.x, inside.y);
      assert(insideAfter !== insideBefore, "could not paint inside the selection");

      await page.keyboard.press("Escape");
    });

    await runStep("selection tools combine, clip, nudge and match shapes", async () => {
      await newCanvas(page, 24, 24, "selection-tools");
      const red = 0xff0000ff;
      await page.evaluate(() => {
        const s = window.__pt.session();
        for (let y = 1; y <= 5; y += 1) {
          for (let x = 1; x <= 6; x += 1) {
            s.begin_stroke(0, 0, x, y, 1, 0xff0000ff);
            s.end_stroke();
          }
        }
      });

      await selectToolMode(page, "select-ellipse", "new");
      await dragPixels(page, 1, 1, 5, 5);
      const ellipse = await page.evaluate(() => window.__pt.ui.selection);
      assert(ellipse && ellipse.bits, "ellipse did not produce a bit mask");
      assert(ellipse.w === 5 && ellipse.h === 5, "ellipse bounds wrong");
      const status = await page.locator("#status-selection").textContent();
      assert(status.includes("5×5 @ 1,1"), `status missing size/position: ${status}`);

      // A non-rectangular selection clips drawing, not just Delete.
      await page.locator('[data-tool="pencil"]').click();
      const outsideBefore = await samplePixel(page, 0, 1, 1);
      await clickCanvasPixel(page, 1, 1);
      assert((await samplePixel(page, 0, 1, 1)) === outsideBefore,
        "pencil painted outside the ellipse mask");
      const insideBefore = await samplePixel(page, 0, 3, 3);
      await clickCanvasPixel(page, 3, 3);
      assert((await samplePixel(page, 0, 3, 3)) !== insideBefore,
        "pencil could not paint inside the ellipse mask");

      await page.keyboard.press("Delete");
      assert((await samplePixel(page, 0, 1, 1)) === red, "ellipse cleared an unselected corner");
      assert((await samplePixel(page, 0, 3, 3)) === 0, "ellipse did not clear its centre");
      await page.keyboard.press("Control+Z");
      await page.keyboard.press("Control+Z");
      assert((await samplePixel(page, 0, 3, 3)) === red, "pencil undo did not restore the red centre");

      // Add a rectangle to the ellipse; clearing must include both.
      await selectToolMode(page, "select-ellipse", "add");
      await dragPixels(page, 5, 1, 6, 2);
      await page.keyboard.press("Delete");
      assert((await samplePixel(page, 0, 6, 1)) === 0, "add mode did not extend the selection");
      assert((await samplePixel(page, 0, 3, 3)) === 0, "add mode lost the ellipse");
      assert((await samplePixel(page, 0, 1, 1)) === red, "add mode cleared outside both");
      await page.keyboard.press("Control+Z");

      // Subtract a corner from the whole canvas with the Alt modifier.
      await page.keyboard.press("Control+A");
      await selectToolMode(page, "select-ellipse", "new");
      await page.keyboard.down("Alt");
      await dragPixels(page, 0, 0, 3, 3);
      await page.keyboard.up("Alt");
      await page.keyboard.press("Delete");
      assert((await samplePixel(page, 0, 1, 1)) === red, "subtract kept a subtracted pixel");
      assert((await samplePixel(page, 0, 6, 1)) === 0, "subtract did not keep the rest");
      await page.keyboard.press("Control+Z");

      // Intersect the canvas with a rectangle.
      await page.keyboard.press("Control+A");
      await selectToolMode(page, "select-ellipse", "intersect");
      await dragPixels(page, 4, 0, 7, 7);
      await page.keyboard.press("Delete");
      assert((await samplePixel(page, 0, 6, 1)) === 0, "intersect did not keep the overlap");
      assert((await samplePixel(page, 0, 1, 1)) === red, "intersect cleared outside the overlap");
      await page.keyboard.press("Control+Z");

      // Invert via the command palette.
      await page.keyboard.press("Control+D");
      await selectToolMode(page, "select", "new");
      await dragPixels(page, 0, 0, 3, 3);
      await page.keyboard.press("Control+Shift+P");
      await page.locator("#command-input").fill("反选");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Delete");
      assert((await samplePixel(page, 0, 1, 1)) === red, "invert cleared the unselected inside");
      assert((await samplePixel(page, 0, 6, 1)) === 0, "invert did not clear outside");
      await page.keyboard.press("Control+Z");

      // Arrow-key nudge (1px / Shift 10px).
      await page.keyboard.press("Control+D");
      await selectToolMode(page, "select", "new");
      await dragPixels(page, 1, 1, 3, 3);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Shift+ArrowDown");
      const nudged = await page.evaluate(() => window.__pt.ui.selection);
      assert(nudged && nudged.x === 2 && nudged.y === 11, "selection nudge wrong");

      // Lasso and wand produce their own masks.
      await page.keyboard.press("Control+D");
      await selectToolMode(page, "select-lasso", "new");
      const path = [
        await pointForPixel(page, 2, 2),
        await pointForPixel(page, 8, 2),
        await pointForPixel(page, 5, 8),
        await pointForPixel(page, 2, 2),
      ];
      await page.mouse.move(path[0].x, path[0].y);
      await page.mouse.down();
      for (const p of path.slice(1)) await page.mouse.move(p.x, p.y, { steps: 5 });
      await page.mouse.up();
      const lasso = await page.evaluate(() => window.__pt.ui.selection);
      assert(lasso && lasso.bits && lasso.w > 2 && lasso.h > 2, "lasso mask wrong");

      await page.keyboard.press("Control+D");
      await openTool(page, "select-wand");
      await clickCanvasPixel(page, 3, 3);
      const wand = await page.evaluate(() => window.__pt.ui.selection);
      assert(wand && wand.x === 1 && wand.y === 1 && wand.w === 6 && wand.h === 5,
        "wand did not select the painted block");
      assert(wand.bits === null, "a full wand rectangle should stay rectangular");
      await page.keyboard.press("Control+D");

      // Tolerance 255 on the same pixel reaches the transparent canvas too.
      await openTool(page, "select-wand");
      await page.locator("#select-tolerance").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await clickCanvasPixel(page, 3, 3);
      const wide = await page.evaluate(() => window.__pt.ui.selection);
      assert(wide && wide.w === 24 && wide.h === 24, "wand tolerance did not widen the mask");
      await page.keyboard.press("Control+D");
      await openTool(page, "select-wand");
      await page.locator("#select-tolerance").evaluate((el) => {
        el.value = "0";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");

      // Two explicit cancel paths beyond Esc/Mod+D: the selection flyout and
      // the persistent status chip (which stays available on other tools).
      await openTool(page, "select-wand");
      await clickCanvasPixel(page, 3, 3);
      await openTool(page, "select-wand");
      assert(await page.locator("#select-clear").isEnabled(), "selection cancel stayed disabled");
      await page.locator("#select-clear").click();
      assert(!(await page.evaluate(() => window.__pt.ui.selection)), "flyout cancel left a selection");
      await clickCanvasPixel(page, 3, 3);
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#status-selection").isVisible(),
        "status selection chip hidden after switching tools");
      await page.locator("#status-selection").click();
      assert(!(await page.evaluate(() => window.__pt.ui.selection)), "status chip did not cancel the selection");
    });

    await runStep("masked selection move, cut and paste", async () => {
      await newCanvas(page, 32, 32, "selection-mask-edits");
      const red = 0xff0000ff;
      await page.evaluate(() => {
        const s = window.__pt.session();
        for (let y = 1; y <= 5; y += 1) {
          for (let x = 1; x <= 5; x += 1) {
            s.begin_stroke(0, 0, x, y, 1, 0xff0000ff);
            s.end_stroke();
          }
        }
      });

      await selectToolMode(page, "select-ellipse", "new");
      await dragPixels(page, 1, 1, 5, 5);
      await page.locator('[data-tool="move"]').click();
      await dragPixels(page, 3, 3, 8, 3);
      const moved = await page.evaluate(() => window.__pt.ui.selection);
      assert(moved && moved.bits && moved.x === 6 && moved.y === 1, "masked move did not move the mask");
      assert((await samplePixel(page, 0, 1, 1)) === red, "masked move took an unselected corner");
      assert((await samplePixel(page, 0, 3, 3)) === 0, "masked move left its source centre");
      assert((await samplePixel(page, 0, 8, 3)) === red, "masked move lost the destination");
      await page.keyboard.press("Control+Z");
      assert((await samplePixel(page, 0, 3, 3)) === red, "undo did not restore the masked move");

      // Cut clears only the ellipse; the corner stays.
      await page.keyboard.press("Control+D");
      await selectToolMode(page, "select-ellipse", "new");
      await dragPixels(page, 1, 1, 5, 5);
      await page.keyboard.press("Control+X");
      assert((await samplePixel(page, 0, 3, 3)) === 0, "cut did not clear the mask centre");
      assert((await samplePixel(page, 0, 1, 1)) === red, "cut cleared an unselected corner");
      await page.keyboard.press("Control+Z");

      // Copy/paste keeps the mask: the empty ellipse corner stays empty.
      await page.keyboard.press("Control+C");
      await page.locator("#frame-add").click();
      await page.keyboard.press("Control+V");
      assert((await samplePixel(page, 1, 3, 3)) === red, "masked paste lost the content");
      assert((await samplePixel(page, 1, 1, 1)) === 0, "masked paste wrote an unselected corner");
    });

    await runStep("transform selection, scale handles and crop", async () => {
      await newCanvas(page, 16, 16, "transform-selection");
      const red = 0xff0000ff;
      const blue = 0xffff0000;
      await page.evaluate(() => {
        const s = window.__pt.session();
        s.begin_stroke(0, 0, 1, 1, 1, 0xff0000ff);
        s.end_stroke();
        s.begin_stroke(0, 0, 2, 1, 1, 0xffff0000);
        s.end_stroke();
      });

      // Rotate 2×1 → 1×2: the mask box must follow on undo.
      await page.locator('[data-tool="select"]').click();
      await dragPixels(page, 1, 1, 2, 1);
      await page.keyboard.press("Control+Shift+P");
      await page.locator("#command-input").fill("选区顺时针");
      await page.keyboard.press("Enter");
      assert((await samplePixel(page, 0, 1, 0)) === red, "rotate lost the red pixel");
      assert((await samplePixel(page, 0, 1, 1)) === blue, "rotate lost the blue pixel");
      let sel = await page.evaluate(() => window.__pt.ui.selection);
      assert(sel && sel.x === 1 && sel.y === 0 && sel.w === 1 && sel.h === 2,
        "rotate did not swap the selection box");
      await page.keyboard.press("Control+Z");
      assert((await samplePixel(page, 0, 1, 1)) === red, "rotate undo lost the red pixel");
      sel = await page.evaluate(() => window.__pt.ui.selection);
      assert(sel && sel.x === 1 && sel.y === 1 && sel.w === 2 && sel.h === 1,
        "undo did not restore the selection box");

      // Flip through the selection flyout button.
      await page.locator('[data-tool="select"]').click();
      await page.locator('[data-transform="flip-h"]').click();
      assert((await samplePixel(page, 0, 1, 1)) === blue, "flip did not swap the pixels");
      assert((await samplePixel(page, 0, 2, 1)) === red, "flip lost the red pixel");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Control+Z");

      // Scale with the bottom-right handle: 2×1 → 4×2.
      await page.keyboard.press("t");
      const box = await page.locator("#view").boundingBox();
      const handle = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const view = document.querySelector("#view").getBoundingClientRect();
        const t = window.__pt.ui.transform.target;
        const zoom = window.__pt.ui.zoom;
        return {
          from: { x: view.left + r.x + (t.x + t.w) * zoom, y: view.top + r.y + (t.y + t.h) * zoom },
          to: {
            x: view.left + r.x + 4.5 * zoom,
            y: view.top + r.y + 2.5 * zoom,
          },
        };
      });
      assert(handle, `missing transform box in ${JSON.stringify(box)}`);
      await page.mouse.move(handle.from.x, handle.from.y);
      await page.mouse.down();
      await page.mouse.move(handle.to.x, handle.to.y, { steps: 8 });
      await page.mouse.up();
      await page.keyboard.press("Enter");
      sel = await page.evaluate(() => window.__pt.ui.selection);
      assert(sel && sel.x === 1 && sel.y === 1 && sel.w === 4 && sel.h === 2,
        "scale did not resize the selection box");
      assert((await samplePixel(page, 0, 1, 1)) === red, "scale lost the top-left pixel");
      assert((await samplePixel(page, 0, 2, 1)) === red, "scale did not duplicate the left pixel");
      assert((await samplePixel(page, 0, 3, 1)) === blue, "scale did not move the right pixel");
      assert((await samplePixel(page, 0, 4, 1)) === blue, "scale did not duplicate the right pixel");
      await page.keyboard.press("Control+Z");
      sel = await page.evaluate(() => window.__pt.ui.selection);
      assert(sel && sel.w === 2 && sel.h === 1, "scale undo did not restore the box");

      // Crop to the 2×1 selection, then undo the canvas size.
      await page.keyboard.press("Control+Shift+P");
      await page.locator("#command-input").fill("裁剪到选区");
      await page.keyboard.press("Enter");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 2,
        "crop did not change the canvas width");
      assert((await page.evaluate(() => window.__pt.session().canvas_height())) === 1,
        "crop did not change the canvas height");
      assert((await samplePixel(page, 0, 0, 0)) === red, "crop lost the red pixel");
      await page.keyboard.press("Control+Z");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 16,
        "crop undo did not restore the canvas");
      sel = await page.evaluate(() => window.__pt.ui.selection);
      assert(sel && sel.x === 1 && sel.y === 1 && sel.w === 2 && sel.h === 1,
        "crop undo did not restore the selection box");
    });

    await runStep("canvas resize, scale, trim, flip, rotate and duplicate", async () => {
      await newCanvas(page, 4, 4, "canvas-ops");
      const red = 0xff0000ff;
      await page.evaluate(() => {
        const s = window.__pt.session();
        s.begin_stroke(0, 0, 1, 1, 1, 0xff0000ff);
        s.end_stroke();
      });

      // The document background can be changed and made transparent.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-bg-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-alpha").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-apply").click();
      assert((await page.evaluate(() => window.__pt.session().background_color())) === 0xff0000ff,
        "background colour did not apply");
      const painted = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const dpr = window.devicePixelRatio || 1;
        const ctx = document.querySelector("#view").getContext("2d");
        const data = ctx.getImageData(
          Math.round((r.x + 0.5 * window.__pt.ui.zoom) * dpr),
          Math.round((r.y + 0.5 * window.__pt.ui.zoom) * dpr),
          1, 1
        ).data;
        return [...data];
      });
      assert(painted[0] === 255 && painted[1] === 0 && painted[2] === 0,
        `canvas did not paint the background: ${painted}`);
      await page.locator("#canvas-bg-transparent").click();
      assert(((await page.evaluate(() => window.__pt.session().background_color())) >>> 24) === 0,
        "transparent background did not apply");
      await page.locator("#canvas-cancel").click();

      // 4→8 with the default centre anchor.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-width").fill("8");
      await page.locator("#canvas-height").fill("8");
      assert((await page.locator("#canvas-resize-hint").textContent()).includes("扩展"),
        "centre extension incorrectly reported cropped pixels");
      await page.locator("#canvas-resize").click();
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 8,
        "resize did not widen the canvas");
      assert((await samplePixel(page, 0, 3, 3)) === red, "resize moved the content");
      await page.keyboard.press("Control+Z");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 4,
        "resize undo did not restore the canvas");
      assert((await samplePixel(page, 0, 1, 1)) === red, "resize undo moved the content");

      // NW anchor leaves the origin at (0,0); shrink preview warns and cancel is a no-op.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator('[data-anchor="nw"]').click();
      await page.locator("#canvas-width").fill("6");
      await page.locator("#canvas-height").fill("6");
      assert((await page.locator("#canvas-resize-hint").textContent()).includes("扩展"),
        "resize hint did not describe the extension");
      await page.locator("#canvas-resize").click();
      assert((await samplePixel(page, 0, 1, 1)) === red, "NW resize moved the content");
      await page.keyboard.press("Control+Z");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-width").fill("2");
      await page.locator("#canvas-height").fill("2");
      assert((await page.locator("#canvas-resize-hint").textContent()).includes("将裁掉画布外 12 像素"),
        "shrink hint did not count the cropped pixels");
      await page.locator("#canvas-cancel").click();
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 4,
        "cancelled resize changed the canvas");

      // 2× nearest-neighbour scale.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-scale-factor").selectOption("2/1");
      await page.locator("#canvas-scale").click();
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 8,
        "scale did not grow the canvas");
      assert((await samplePixel(page, 0, 2, 2)) === red, "scale lost the top-left pixel");
      assert((await samplePixel(page, 0, 3, 3)) === red, "scale lost the bottom-right pixel");
      await page.keyboard.press("Control+Z");

      // Trim transparent borders around the single red pixel.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-trim").click();
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 1,
        "trim did not shrink to the content");
      assert((await samplePixel(page, 0, 0, 0)) === red, "trim lost the content");
      await page.keyboard.press("Control+Z");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 4,
        "trim undo did not restore the canvas");

      // Flip and rotate the whole document.
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-flip-h").click();
      assert((await samplePixel(page, 0, 2, 1)) === red, "canvas flip lost the pixel");
      await page.keyboard.press("Control+Z");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-rotate-cw").click();
      assert((await samplePixel(page, 0, 2, 1)) === red, "canvas rotate lost the pixel");
      await page.keyboard.press("Control+Z");

      // Duplicate creates an independent tab with a fresh project id.
      const before = await page.evaluate(() => ({
        count: window.__pt.docs().length,
        id: window.__pt.session().project_id(),
      }));
      await openMore(page);
      await page.locator("#btn-duplicate").click();
      await page.waitForFunction(
        ({ count }) => window.__pt.docs().length === count + 1,
        { count: before.count },
        { timeout: 10000 }
      );
      const after = await page.evaluate(() => ({
        id: window.__pt.session().project_id(),
        name: document.querySelector("#doc-name").value,
      }));
      assert(after.id !== before.id, "duplicate kept the project id");
      assert(after.name.endsWith("副本"), "duplicate title missing 副本");
      assert((await page.evaluate(() => window.__pt.session().undo_depth())) === 0,
        "duplicate inherited the undo stack");
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator(".project-card", { hasText: "副本" }).first()
        .waitFor({ timeout: 10000 });
      assert((await page.locator(".project-card", { hasText: "副本" }).count()) >= 1,
        "duplicate did not create a local record");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());

      // The acceptance-size case: 64→128 with the centre anchor.
      await newCanvas(page, 64, 64, "canvas-64");
      await page.evaluate(() => {
        const s = window.__pt.session();
        s.begin_stroke(0, 0, 10, 10, 1, 0xff0000ff);
        s.end_stroke();
      });
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-width").fill("128");
      await page.locator("#canvas-height").fill("128");
      await page.locator("#canvas-resize").click();
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 128,
        "64→128 resize failed");
      assert((await samplePixel(page, 0, 42, 42)) === red, "64→128 resize moved the content");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-bg-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-alpha").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#canvas-bg-apply").click();
      await page.locator("#canvas-cancel").click();
      await page.keyboard.press("Control+Z");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 64,
        "64→128 undo failed");
      assert((await page.evaluate(() => window.__pt.session().background_color())) === 0xff0000ff,
        "canvas undo rolled back the background");
      const bgPixel = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const dpr = window.devicePixelRatio || 1;
        const ctx = document.querySelector("#view").getContext("2d");
        return [...ctx.getImageData(
          Math.round((r.x + 0.5 * window.__pt.ui.zoom) * dpr),
          Math.round((r.y + 0.5 * window.__pt.ui.zoom) * dpr),
          1, 1
        ).data];
      });
      assert(bgPixel[0] === 255 && bgPixel[1] === 0 && bgPixel[2] === 0,
        `canvas background was not restored after undo: ${bgPixel}`);
    });

    await runStep("shape tools preview, commit, cancel and undo", async () => {
      await newCanvas(page, 24, 24, "shape-tools");
      await openTool(page, "rect");
      const shapeMode = () => page.evaluate(() => ({
        tool: window.__pt.ui.tool,
        selection: window.__pt.ui.selection,
        draft: window.__pt.ui.selectionDraft,
      }));
      const rectMode = await shapeMode();
      assert(rectMode.tool === "rect" && !rectMode.selection && !rectMode.draft,
        `rect tool did not stay a shape tool: ${JSON.stringify(rectMode)}`);

      // Preview while the pointer is still down: the outline must already be
      // visible before release, and the interior stays hollow.
      const start = await pointForPixel(page, 4, 4);
      const end = await pointForPixel(page, 12, 10);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 6 });
      const preview = await page.evaluate(() => {
        const session = window.__pt.session();
        const rgba = session.rgba();
        let count = 0;
        for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 0) count += 1;
        const w = session.canvas_width();
        const interior = rgba[((7 * w) + 8) * 4 + 3];
        return { count, interior };
      });
      assert(preview.count > 0, "shape preview was not visible during the drag");
      assert(preview.interior === 0, "shape preview filled the interior (box/selection look)");
      await page.mouse.up();

      assert((await samplePixel(page, 0, 4, 4)) !== 0, "rect corner missing");
      assert((await samplePixel(page, 0, 8, 4)) !== 0, "rect edge missing");
      assert((await samplePixel(page, 0, 8, 7)) === 0, "rect interior should be hollow");
      await page.locator("#btn-undo").click();
      assert((await samplePixel(page, 0, 4, 4)) === 0, "undo did not remove the rect");

      // Line and ellipse commit too, and keep their tool state instead of
      // falling back to a marquee/transform gesture.
      await openTool(page, "line");
      const lineMode = await shapeMode();
      assert(lineMode.tool === "line" && !lineMode.selection && !lineMode.draft,
        `line tool did not stay a shape tool: ${JSON.stringify(lineMode)}`);
      await dragPixels(page, 1, 1, 9, 9);
      assert((await samplePixel(page, 0, 5, 5)) !== 0, "line did not paint its middle");
      await page.locator("#btn-undo").click();

      await openTool(page, "ellipse");
      const ellipseMode = await shapeMode();
      assert(ellipseMode.tool === "ellipse" && !ellipseMode.selection && !ellipseMode.draft,
        `ellipse tool did not stay a shape tool: ${JSON.stringify(ellipseMode)}`);
      await dragPixels(page, 3, 3, 13, 13);
      assert((await samplePixel(page, 0, 8, 3)) !== 0, "ellipse top edge missing");
      assert((await samplePixel(page, 0, 8, 8)) === 0, "ellipse interior should be hollow");
      await page.locator("#btn-undo").click();

      // Escape cancels an in-progress shape without adding a history step.
      const depth = await page.evaluate(() => window.__pt.session().undo_depth());
      const a = await pointForPixel(page, 2, 2);
      const b = await pointForPixel(page, 20, 20);
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(b.x, b.y, { steps: 3 });
      await page.keyboard.press("Escape");
      await page.mouse.up();
      assert((await page.evaluate(() => window.__pt.session().undo_depth())) === depth, "cancel left history");
      assert((await samplePixel(page, 0, 10, 2)) === 0, "cancelled shape still painted");
    });

    await runStep("clipboard copy, cross-frame paste, clip and undo", async () => {
      await newCanvas(page, 24, 24, "clipboard");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await clickCanvasPixel(page, 3, 3);

      await page.locator('[data-tool="select"]').click();
      await dragPixels(page, 2, 2, 4, 4);
      await openMore(page);
      assert(!(await page.locator("#btn-copy").isDisabled()), "copy stayed disabled with a selection");
      await page.locator("#btn-copy").click();
      await waitToast(page, "已复制");

      await page.locator("#frame-add").click();
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 1, "new frame not selected");
      await page.keyboard.press("Control+V");
      assert((await samplePixel(page, 1, 2, 2)) !== 0, "paste lost the copied pixel");
      const pasted = await page.evaluate(() => window.__pt.ui.selection);
      assert(pasted && pasted.x === 2 && pasted.y === 2, "paste target/selection wrong");
      await page.locator("#btn-undo").click();
      assert((await samplePixel(page, 1, 2, 2)) === 0, "undo did not remove the paste");

      // Paste at a selection near the edge: the 3x3 clipboard clips to 2x2.
      await page.locator('[data-tool="select"]').click();
      await dragPixels(page, 22, 8, 23, 9);
      await page.keyboard.press("Control+V");
      await waitToast(page, "裁掉");
      assert((await samplePixel(page, 1, 22, 8)) !== 0, "clipped paste lost its corner");
      assert((await samplePixel(page, 1, 23, 9)) !== 0, "clipped paste lost its edge");
      await page.locator("#btn-undo").click();

      // A new document clears the app clipboard: no cross-document paste.
      await newCanvas(page, 16, 16, "clipboard-cleared");
      await page.locator("#doc-name").evaluate((el) => el.blur());
      await page.keyboard.press("Control+V");
      await waitToast(page, "剪贴板为空");

      // A pasted pixel survives save → reopen like any other edit.
      await newCanvas(page, 16, 16, "clipboard-save");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await page.locator('[data-tool="select"]').click();
      await dragPixels(page, 2, 2, 3, 3);
      await page.keyboard.press("Control+C");
      await dragPixels(page, 5, 5, 6, 6);
      await page.keyboard.press("Control+V");
      await saveNow(page);
      await page.reload();
      await waitSession(page);
      assert((await samplePixel(page, 0, 5, 5)) !== 0, "paste lost after save/reopen");
      await page.locator('[data-tool="pencil"]').click();
    });

    await runStep("palette add, move, remove, undo and GPL import", async () => {
      await newCanvas(page, 16, 16, "palette");
      const len = () => page.evaluate(() => window.__pt.session().palette_len());
      const colors = () => page.evaluate(() => JSON.parse(window.__pt.session().palette_json()));
      assert((await len()) === 16, "default palette is not 16");
      // Keep the unrelated timeline out of this desktop click. The fixed,
      // backdrop-filtered panel confuses Playwright's hit test even when hidden.
      await page.evaluate(() => window.__setTimelineOpen(false));
      await page.locator("#color-pin").click({ force: true });
      assert(await page.locator("#color-popover").isVisible(), "colour flyout did not open");

      // Add the current foreground color at the end.
      await page.locator("#palette-add").click();
      assert((await len()) === 17, "add did not append");
      assert((await colors())[16] === "#000000ff", "added swatch is not the foreground color");

      // Select it and move left: the order must change.
      await page.locator("#swatches .swatch").nth(16).click();
      await page.locator("#palette-left").click();
      assert((await colors())[15] === "#000000ff", "move left did not reorder");

      // Undo the move, then the insert.
      await page.locator("#btn-undo").click();
      assert((await colors())[16] === "#000000ff", "undo did not restore order");
      await page.locator("#btn-undo").click();
      assert((await len()) === 16, "undo did not remove the added swatch");

      // Import a GIMP palette: replaces the palette as one undo step.
      const gpl =
        "GIMP Palette\nName: Demo\nColumns: 4\n#\n255 0 0 Red\n0 255 0 Green\n0 0 255 Blue\n";
      await page.setInputFiles("#gpl-input", {
        name: "demo.gpl",
        mimeType: "text/plain",
        buffer: Buffer.from(gpl),
      });
      await waitToast(page, "已导入");
      assert((await len()) === 3, "gpl import did not replace the palette");
      assert(
        (await colors()).join(",") === "#ff0000ff,#00ff00ff,#0000ffff",
        "gpl colors are wrong"
      );
      await page.locator("#btn-undo").click();
      assert((await len()) === 16, "gpl import was not one undo step");

      // Invalid file: rejected, palette and undo stack unchanged.
      const before = await colors();
      const depth = await page.evaluate(() => window.__pt.session().undo_depth());
      await page.setInputFiles("#gpl-input", {
        name: "bad.gpl",
        mimeType: "text/plain",
        buffer: Buffer.from("not a palette"),
      });
      await waitToast(page, "导入失败");
      assert((await colors()).join(",") === before.join(","), "rejected gpl changed the palette");
      assert(
        (await page.evaluate(() => window.__pt.session().undo_depth())) === depth,
        "rejected gpl pushed an undo entry"
      );

      // Import, save, reload: colors and order persist.
      await page.setInputFiles("#gpl-input", {
        name: "save.gpl",
        mimeType: "text/plain",
        buffer: Buffer.from(gpl),
      });
      await waitToast(page, "已导入");
      await saveNow(page);
      await page.reload();
      await waitSession(page);
      await page.evaluate(() => window.__setTimelineOpen(false));
      await page.locator("#color-pin").click({ force: true });
      assert((await len()) === 3, "palette length lost after reopen");
      assert(
        (await colors()).join(",") === "#ff0000ff,#00ff00ff,#0000ffff",
        "palette order lost after reopen"
      );
      await page.locator("#color-more").click();
      const metaDownload = page.waitForEvent("download");
      await page.locator("#palette-export").click();
      const metaText = readFileSync(await (await metaDownload).path(), "utf8");
      assert(metaText.includes("Name: Demo"), "gpl name did not survive save/reopen");
      assert(metaText.includes("Columns: 4"), "gpl columns did not survive save/reopen");

      // Phone: palette actions stay inside the colour flyout.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => document.querySelector("#color-popover").hidden = true);
      await page.locator("#color-pin").click();
      await page.waitForTimeout(150);
      await page.locator("#color-more").click();
      const fit = await page.evaluate(() => {
        const pop = document.querySelector("#color-popover").getBoundingClientRect();
        const more = document.querySelector("#color-more").getBoundingClientRect();
        const importBtn = document.querySelector("#palette-import").getBoundingClientRect();
        return {
          popLeft: pop.left,
          popRight: pop.right,
          popTop: pop.top,
          popBottom: pop.bottom,
          moreLeft: more.left,
          moreRight: more.right,
          importLeft: importBtn.left,
          importRight: importBtn.right,
        };
      });
      assert(
        fit.importLeft >= fit.popLeft - 1 && fit.importRight <= fit.popRight + 1,
        "gpl menu overflows the phone colour flyout"
      );
      assert(
        fit.moreLeft >= fit.popLeft - 1 && fit.moreRight <= fit.popRight + 1,
        "more button overflows the phone colour flyout"
      );
      assert(fit.popTop >= 0 && fit.popBottom <= 844 + 1, "colour flyout leaves the viewport");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
      await page.evaluate(() => window.__setTimelineOpen(true));
    });

    await runStep("command palette runs the same actions as shortcuts", async () => {
      await newCanvas(page, 16, 16, "commands");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      const painted = await page.evaluate(() => window.__pt.session().content_hash());

      // Shortcut undo, palette redo, palette undo: one registry, same result.
      await page.keyboard.press("Control+z");
      const undone = await page.evaluate(() => window.__pt.session().content_hash());
      assert(undone !== painted, "Ctrl+Z did not undo");

      await page.keyboard.press("Control+Shift+P");
      await page.waitForSelector("#command-palette:not([hidden])");
      await page.locator("#command-input").fill("重做");
      const redoItem = await page.locator("#command-list .cmd-item").first().textContent();
      assert(/重做/.test(redoItem), "palette did not list redo");
      assert(/Ctrl\+Shift\+Z|Ctrl\+Y/.test(redoItem), "palette did not show the redo binding");
      await page.keyboard.press("Enter");
      assert(await page.locator("#command-palette").isHidden(), "palette stayed open after running");
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === painted,
        "palette redo did not restore the stroke"
      );

      await page.keyboard.press("Control+Shift+P");
      await page.locator("#command-input").fill("撤销");
      await page.keyboard.press("Enter");
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === undone,
        "palette undo differs from Ctrl+Z"
      );

      assert(
        (await page.evaluate(() => window.__pt.commands.conflicts().length)) === 0,
        "shortcut registry has duplicate bindings"
      );

      // Escape closes; a phone viewport keeps the panel on screen.
      await page.keyboard.press("Control+Shift+P");
      await page.waitForSelector("#command-palette:not([hidden])");
      await page.keyboard.press("Escape");
      assert(await page.locator("#command-palette").isHidden(), "Escape did not close the palette");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(120);
      await page.evaluate(() => window.__pt.commands.open());
      await page.waitForSelector("#command-palette:not([hidden])");
      const fit = await page.evaluate(() => {
        const panel = document.querySelector(".cmd-panel").getBoundingClientRect();
        return { left: panel.left, right: panel.right, width: window.innerWidth };
      });
      assert(fit.left >= 0 && fit.right <= fit.width + 1, "palette overflows a 390px viewport");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });

    await runStep("documents keep separate content and undo stacks", async () => {
      await newCanvas(page, 16, 16, "doc-a");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      const a = await page.evaluate(() => ({
        id: window.__pt.activeDocId(),
        hash: window.__pt.session().content_hash(),
        undo: window.__pt.session().undo_depth(),
      }));
      assert(a.undo === 1, `tab A undo depth ${a.undo}`);

      await page.locator("#doc-new-tab").click();
      await page.waitForFunction(
        (id) => window.__pt.activeDocId() !== id && window.__pt.docs().length === 2,
        a.id
      );
      const b = await page.evaluate(() => ({
        id: window.__pt.activeDocId(),
        hash: window.__pt.session().content_hash(),
        undo: window.__pt.session().undo_depth(),
      }));
      assert(b.id !== a.id, "new tab did not activate");
      assert(b.undo === 0, "new tab inherited undo history");

      await clickCanvasPixel(page, 5, 5);
      const bPainted = await page.evaluate(() => window.__pt.session().content_hash());
      assert(bPainted !== b.hash, "drawing in tab B failed");

      await page.locator("#doc-tab-list .doc-tab-main").first().click();
      await page.waitForFunction((id) => window.__pt.activeDocId() === id, a.id);
      const backA = await page.evaluate(() => ({
        hash: window.__pt.session().content_hash(),
        undo: window.__pt.session().undo_depth(),
      }));
      assert(backA.hash === a.hash, "tab A content changed after switching");
      assert(backA.undo === a.undo, "tab A undo stack was lost");

      await page.locator("#btn-undo").click();
      assert(
        (await page.evaluate(() => window.__pt.session().undo_depth())) === a.undo - 1,
        "undo in tab A failed"
      );

      await page.locator("#doc-tab-list .doc-tab-main").nth(1).click();
      await page.waitForFunction((id) => window.__pt.activeDocId() === id, b.id);
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === bPainted,
        "tab B content changed after switching back"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().undo_depth())) === 1,
        "tab B undo stack changed"
      );

      await page.locator("#doc-name").fill("workspace-b");
      await page.locator("#doc-name").evaluate((el) =>
        el.dispatchEvent(new Event("change", { bubbles: true }))
      );
      assert(
        /workspace-b/.test(await page.locator("#doc-tab-list .doc-tab.active").textContent()),
        "rename did not reach the tab strip"
      );

      await page.locator("#doc-tab-list .doc-tab.active .doc-tab-close").click();
      await page.waitForFunction(
        (id) => window.__pt.activeDocId() === id && window.__pt.docs().length === 1,
        a.id
      );

      // Cap at six tabs.
      for (let count = 2; count <= 6; count += 1) {
        await page.locator("#doc-new-tab").click();
        await page.waitForFunction((n) => window.__pt.docs().length === n, count);
      }
      await page.locator("#doc-new-tab").click();
      await waitToast(page, "最多同时打开");
      assert((await page.evaluate(() => window.__pt.docs().length)) === 6, "tab cap not enforced");

      // Phone: the tab strip stays inside the top bar.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      const fit = await page.evaluate(() => {
        const strip = document.querySelector("#doc-tabs").getBoundingClientRect();
        const tab = document.querySelector(".doc-tab").getBoundingClientRect();
        return { top: strip.top, bottom: strip.bottom, tabTop: tab.top, tabBottom: tab.bottom };
      });
      assert(fit.tabTop >= fit.top - 1 && fit.tabBottom <= fit.bottom + 1, "tab strip overflows on a phone");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });

    await runStep("header is one 48px row with Home and inline tab rename", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 16, 16, "header");
      const desktop = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          stageTop: parseFloat(getComputedStyle(document.querySelector("#stage")).top),
          home: { w: home.width, h: home.height },
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          palette: getComputedStyle(document.querySelector("#btn-palette-top")).display,
        };
      });
      assert(desktop.height === 48, `header height is ${desktop.height}`);
      assert(desktop.stageTop === 48, `stage starts at ${desktop.stageTop}`);
      assert(desktop.home.w >= 32 && desktop.tabsInside, "Home or tabs are not in the header row");
      assert(desktop.saveState !== "none" && desktop.palette !== "none", "header status controls missing");

      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      assert(await page.locator("#projects-dialog").isVisible(), "Home button did not open the project library");
      const modalFocus = await page.evaluate(() => ({
        appInert: document.querySelector("#app").inert,
        inside: document.querySelector("#projects-dialog").contains(document.activeElement),
      }));
      assert(modalFocus.appInert && modalFocus.inside, "Home did not take focus or inert the editor");
      for (let i = 0; i < 20; i += 1) await page.keyboard.press("Tab");
      assert(await page.evaluate(() => document.querySelector("#projects-dialog").contains(document.activeElement)),
        "Tab escaped the Home dialog");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      assert(!(await page.evaluate(() => document.querySelector("#app").inert)), "editor stayed inert after Home closed");

      const active = page.locator(".doc-tab.active .doc-tab-main");
      await active.dblclick();
      await page.locator(".doc-tab-input").fill("角色行走");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(120);
      assert((await page.locator(".doc-tab.active .name").textContent()) === "角色行走",
        "inline tab rename did not stick");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const phone = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          home: home.height,
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          save: getComputedStyle(document.querySelector("#btn-save")).display,
        };
      });
      assert(phone.height === 48 && phone.home >= 40, "phone header is not a 48px row");
      assert(phone.tabsInside, "phone tabs fall outside the header row");
      assert(phone.saveState === "none" && phone.save === "none", "phone header keeps desktop-only controls");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });

    await runStep("project gallery renders saved thumbnails", async () => {
      await newCanvas(page, 16, 16, "thumb");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 4, 4);
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      await page.waitForFunction(() => document.querySelector(".project-thumb img"));
      const thumb = await page.evaluate(() => {
        const img = document.querySelector(".project-thumb img");
        return { src: img?.src.slice(0, 22), width: img?.getBoundingClientRect().width || 0 };
      });
      assert(thumb.src.startsWith("data:image/png"), `thumbnail src is ${thumb.src}`);
      assert(thumb.width > 0, "thumbnail has no rendered width");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
    });

    await runStep("importing a .pxproj twice creates independent identities", async () => {
      await newCanvas(page, 16, 16, "identity-export");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);
      const sourceId = await page.evaluate(() => window.__pt.session().project_id());
      assert(sourceId, "saved document has no project id");
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const file = path.join(os.tmpdir(), `px-identity-${process.pid}.pxproj`);
      writeFileSync(file, Buffer.from(bytes));

      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.setInputFiles("#file-input", file);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          sourceId,
          { timeout: 10000 }
        );
        const firstId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(firstId && firstId !== sourceId, "file import reused the source identity");

        await imported.locator("#file-input").setInputFiles(file);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          firstId,
          { timeout: 10000 }
        );
        const secondId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(secondId !== firstId, "second import reused the first import's identity");

        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert(
          (await imported.locator(".project-card").count()) >= 2,
          "imports did not produce two local records"
        );
      } finally {
        await fresh.close();
        rmSync(file, { force: true });
      }
      assert(
        (await page.evaluate(() => window.__pt.session().project_id())) === sourceId,
        "source document identity changed"
      );
    });

    await runStep("project gallery lists, continues and creates projects", async () => {
      await newCanvas(page, 16, 16, "gallery");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        /工程库/.test(await page.locator("#projects-title").textContent()),
        "gallery title missing"
      );
      assert((await page.locator(".project-card").count()) >= 1, "gallery has no project cards");
      assert(!(await page.locator("#projects-continue").isHidden()), "continue button is hidden");
      const heroLayout = await page.evaluate(() => {
        const hero = document.querySelector("#home-hero").getBoundingClientRect();
        const name = document.querySelector("#home-hero-name").getBoundingClientRect();
        const button = document.querySelector("#projects-continue").getBoundingClientRect();
        const row = document.querySelector(".home-hero-title-row");
        return {
          height: hero.height,
          buttonRightOfName: button.left >= name.right - 1,
          sameRow: Math.abs((button.top + button.bottom) / 2 - (name.top + name.bottom) / 2) <= 12,
          fits: row.scrollWidth <= row.clientWidth + 1,
        };
      });
      assert(heroLayout.height <= 132, `home hero is ${heroLayout.height}px, expected compact <=132px`);
      assert(heroLayout.buttonRightOfName && heroLayout.sameRow,
        `continue button is not beside the project name: ${JSON.stringify(heroLayout)}`);
      assert(heroLayout.fits, `home hero title row overflows: ${JSON.stringify(heroLayout)}`);

      await page.locator("#projects-continue").click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "gallery did not close");

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator("#projects-new").click();
      await page.locator("#new-width").fill("20");
      await page.locator("#new-height").fill("20");
      await page.locator("#new-create").click();
      await page.waitForFunction(() => window.__pt.session().canvas_width() === 20);
      assert(await page.locator("#projects-dialog").isHidden(), "new did not close the gallery");

      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator(".project-card").first().click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "card did not close the gallery");

      // Phone: the gallery sheet stays on screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      const fit = await page.evaluate(() => {
        const sheet = document.querySelector("#projects-dialog .gallery").getBoundingClientRect();
        return { left: sheet.left, right: sheet.right, width: window.innerWidth };
      });
      assert(fit.left >= 0 && fit.right <= fit.width + 1, "gallery overflows a phone");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });

    await runStep("cloud list imports a remote project and aligns sync state", async () => {
      // Build the remote project in a fresh context so its id is not local here.
      const source = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      let bytes;
      let id;
      const remoteName = "云端样本";
      try {
        const src = await source.newPage();
        src.on("pageerror", (error) => pageErrors.push(`cloud-src: ${String(error)}`));
        await src.goto(`${base}/?debug=1`);
        await waitSession(src);
        await newCanvas(src, 16, 16, "cloud-source");
        await src.locator("#doc-name").fill(remoteName);
        await src.locator("#doc-name").evaluate((el) =>
          el.dispatchEvent(new Event("change", { bubbles: true }))
        );
        await src.locator('[data-tool="pencil"]').click();
        await clickCanvasPixel(src, 3, 4);
        await saveNow(src);
        id = await src.evaluate(() => window.__pt.session().project_id());
        assert(id, "source project has no id");
        bytes = await src.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      } finally {
        await source.close();
      }

      const base64 = Buffer.from(bytes).toString("base64");
      const requests = [];
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const url = request.url();
        const method = request.method();
        requests.push({ url, method });
        if (method === "GET" && url.endsWith("/contents/projects")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([
              { type: "file", name: "cloud-1.pxproj", sha: "s-cloud", size: bytes.length },
            ]),
          });
          return;
        }
        if (method === "GET" && url.endsWith("/cloud-1.pxproj")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ content: base64, sha: "s-cloud", size: bytes.length }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ sha: "s-cloud" }),
        });
      });

      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        assert(
          /未配置/.test(await page.locator("#cloud-list").textContent()),
          "unconfigured cloud list should say so"
        );
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        assert(
          /cloud-1/.test(await page.locator(".cloud-row .cloud-key").textContent()),
          "cloud list did not show the remote key"
        );

        const writesBefore = requests.filter((r) => r.method !== "GET").length;
        await page.locator(".cloud-row button").click();
        await page.waitForFunction(
          (expected) => window.__pt.session().project_id() === expected,
          id,
          { timeout: 15000 }
        );
        assert(
          (await page.evaluate(() => window.__pt.session().document_name())) === remoteName,
          "imported document name is wrong"
        );
        assert(
          /云端样本/.test(await page.locator("#doc-tab-list .doc-tab.active").textContent()),
          "imported tab name is wrong"
        );
        const state = await page.evaluate((projectId) => {
          const raw = JSON.parse(localStorage.getItem("pixeltool:sync:v2:state") || "{}");
          const backend = raw.backends?.[raw.activeBackendId];
          return backend?.baselines?.[projectId] || null;
        }, id);
        assert(state && state.remoteKey === "cloud-1", "import did not seed the sync state");
        assert(state.remoteSha === "s-cloud", "import did not record the remote sha");

        // Importing the same remote again activates the open tab, no duplicate.
        const docCount = await page.evaluate(() => window.__pt.docs().length);
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        await page.locator(".cloud-row button").click();
        await waitToast(page, "已打开");
        assert(
          (await page.evaluate(() => window.__pt.docs().length)) === docCount,
          "duplicate import added a tab"
        );

        await page.waitForTimeout(3600);
        const writesAfter = requests.filter((r) => r.method !== "GET").length;
        assert(writesAfter === writesBefore, "import immediately pushed the same bytes back");
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:cred");
          localStorage.removeItem("pixeltool:sync:state");
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
      }
    });

    await runStep("corrupt PNG import is rejected without breaking the editor", async () => {
      // Skip the import loss dialog for this check.
      await page.evaluate(() => localStorage.setItem("lossAck:import-png", "1"));
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "broken.png",
        mimeType: "image/png",
        buffer: Buffer.from("not a png at all"),
      });
      await page.waitForFunction(
        () => /无法导入 PNG/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 10, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "app stopped accepting edits after a rejected PNG");
    });

    await runStep("frames add, duplicate, switch, reorder and delete survive save", async () => {
      await newCanvas(page, 32, 32, "frames");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      assert((await samplePixel(page, 0, 2, 2)) !== 0, "paint on F0 failed");
      assert((await frameIds(page)).length === 1, "expected one frame");

      await page.locator("#frame-add").click();
      assert((await frameIds(page)).length === 2, "add did not create a frame");
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 1, "new frame not selected");
      assert((await page.locator("#timeline-counter").textContent()) === "2 / 2", "counter wrong");
      assert((await samplePixel(page, 1, 2, 2)) === 0, "new frame is not empty");

      await clickCanvasPixel(page, 3, 3);
      assert((await samplePixel(page, 1, 3, 3)) !== 0, "paint on F1 failed");
      await page.locator('.frame-block[data-index="0"]').click();
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 0, "click did not switch");
      assert((await samplePixel(page, 0, 2, 2)) !== 0, "F0 lost after switching");
      await page.locator('.frame-block[data-index="1"]').click();
      assert((await samplePixel(page, 1, 3, 3)) !== 0, "F1 lost after switching");

      await page.locator("#frame-dup").click();
      assert((await frameIds(page)).length === 3, "duplicate did not add");
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 2, "copy not selected");
      assert((await samplePixel(page, 2, 3, 3)) !== 0, "copy lost the pixels");

      const before = await frameIds(page);
      await page.locator("#timeline-more-btn").click();
      await page.locator('#timeline-more [data-tl-action="left"]').click();
      const after = await frameIds(page);
      assert(
        after[1] === before[2] && after[2] === before[1],
        `left move order wrong: ${after.join(",")}`
      );
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 1, "moved frame not selected");

      await page.locator("#frame-del").click();
      assert((await frameIds(page)).length === 2, "delete did not remove");
      await page.locator("#btn-undo").click();
      assert((await frameIds(page)).length === 3, "undo did not restore the frame");

      await saveNow(page);
      const saved = await frameIds(page);
      await page.reload();
      await waitSession(page);
      await page.waitForFunction(
        () => JSON.parse(window.__pt.session().frames_json()).length === 3,
        undefined,
        { timeout: 10000 }
      );
      assert(JSON.stringify(await frameIds(page)) === JSON.stringify(saved), "frame order lost");
      assert((await samplePixel(page, 0, 2, 2)) !== 0, "F0 pixels lost");
      assert((await samplePixel(page, 2, 3, 3)) !== 0, "F1 pixels lost");
      assert((await page.locator("#timeline-counter").textContent()) === "1 / 3", "counter after reload");
    });

    await runStep("tags add, edit, play a range and undo delete", async () => {
      await newCanvas(page, 16, 16, "tags");
      await page.locator("#frame-add").click();
      await page.locator("#frame-add").click();
      assert((await frameIds(page)).length === 3, "tag frame setup failed");

      await page.locator("#tag-add").click();
      assert(await page.locator("#tag-dialog").isVisible(), "tag dialog did not open");
      await page.locator("#tag-name").fill("Walk");
      await page.locator("#tag-from").selectOption("F0");
      await page.locator("#tag-to").selectOption("F1");
      await page.locator("#tag-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#tag-direction").selectOption("forward");
      await page.locator("#tag-save").click();
      await page.waitForTimeout(150);
      const chip = page.locator("#tag-strip .tag-chip");
      assert((await chip.count()) === 1, "tag chip missing");
      assert((await chip.textContent()).includes("Walk"), "tag name missing");
      const tags = await page.evaluate(() => JSON.parse(window.__pt.session().tags_json()));
      assert(tags.length === 1 && tags[0].from === "F0" && tags[0].to === "F1", "tag range wrong");

      // Clicking a tag plays only its range (frames 0..1, never frame 2).
      await chip.click();
      await page.waitForTimeout(650);
      assert(
        await page.evaluate(() => window.__pt.ui.playTag !== null && window.__pt.ui.frame <= 1),
        "tag playback left its range"
      );
      await chip.click();
      await page.waitForTimeout(250);
      assert(await page.evaluate(() => !window.__pt.playback?.playing), "tag playback did not stop");

      await chip.dblclick();
      assert(await page.locator("#tag-dialog").isVisible(), "tag edit dialog did not open");
      await page.locator("#tag-name").fill("Run");
      await page.locator("#tag-direction").selectOption("ping_pong");
      await page.locator("#tag-save").click();
      await page.waitForTimeout(150);
      assert((await chip.textContent()).includes("Run"), "tag rename did not stick");

      // Slow playback down so the start frame is observable.
      await page.locator("#fps-input").evaluate((el) => {
        el.value = "2";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      // from > to still takes the document-order span; forward starts at F0.
      await chip.dblclick();
      await page.locator("#tag-from").selectOption("F1");
      await page.locator("#tag-to").selectOption("F0");
      await page.locator("#tag-direction").selectOption("forward");
      await page.locator("#tag-save").click();
      await page.waitForTimeout(150);
      await chip.click();
      await page.waitForTimeout(300);
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "0",
        "forward tag with from > to did not start at the document-first frame"
      );
      await chip.click();
      await page.waitForTimeout(250);

      // Reverse F0..F1 starts at F1.
      await chip.dblclick();
      await page.locator("#tag-from").selectOption("F0");
      await page.locator("#tag-to").selectOption("F1");
      await page.locator("#tag-direction").selectOption("reverse");
      await page.locator("#tag-save").click();
      await page.waitForTimeout(150);
      await chip.click();
      await page.waitForTimeout(300);
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "1",
        "reverse tag did not start at the tag end"
      );
      await chip.click();
      await page.waitForTimeout(250);

      await chip.dblclick();
      await page.locator("#tag-delete").click();
      await page.waitForTimeout(150);
      assert((await chip.count()) === 0, "tag delete did not remove the chip");
      await page.locator("#btn-undo").click();
      await page.waitForTimeout(150);
      assert((await page.locator("#tag-strip .tag-chip").count()) === 1, "tag delete undo failed");
    });

    await runStep("frame cap stops adding at 64", async () => {
      await newCanvas(page, 32, 32, "frames-cap");
      for (let i = 0; i < 63; i += 1) {
        await page.locator("#frame-add").click();
      }
      assert((await frameIds(page)).length === 64, "should reach 64 frames");
      assert(await page.locator("#frame-add").isDisabled(), "add should be disabled at 64");
      assert(await page.locator("#frame-dup").isDisabled(), "duplicate should be disabled at 64");
      const message = await page.evaluate(() => {
        try {
          window.__pt.session().add_frame(0, false);
          return "no error";
        } catch (error) {
          return String(error && error.message ? error.message : error);
        }
      });
      assert(/64/.test(message), `expected a 64-frame error, got: ${message}`);
      await newCanvas(page, 64, 64, "post-frames");
    });

    await runStep("timeline thumbnails, drag reorder and onion config", async () => {
      await newCanvas(page, 16, 16, "timeline106");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 2, 2);
      await page.locator("#frame-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 4, 4);
      assert((await frameIds(page)).length === 2, "frame setup failed");
      await page.waitForTimeout(250);

      const painted = await page.locator('.frame-block[data-index="0"] canvas.frame-thumb').evaluate((canvas) => {
        const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
        let count = 0;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count += 1;
        return count;
      });
      assert(painted > 0, "frame thumbnail is empty");

      await page.keyboard.press(",");
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "0",
        ", did not go to the previous frame"
      );
      await page.keyboard.press(".");
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "1",
        ". did not go to the next frame"
      );
      await page.keyboard.press("Home");
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "0",
        "Home did not go to the first frame"
      );
      await page.keyboard.press("End");
      assert(
        (await page.locator(".frame-block.active").getAttribute("data-index")) === "1",
        "End did not go to the last frame"
      );

      // Drag F0 after F1: [F1, F0], and the active frame follows.
      const dragFrom = await page.locator('.frame-block[data-index="0"]').boundingBox();
      const dragTo = await page.locator('.frame-block[data-index="1"]').boundingBox();
      await page.mouse.move(dragFrom.x + 24, dragFrom.y + 20);
      await page.mouse.down();
      await page.mouse.move(dragFrom.x + 34, dragFrom.y + 20, { steps: 2 });
      await page.mouse.move(dragTo.x + 40, dragTo.y + 20, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(250);
      assert(
        JSON.stringify(await frameIds(page)) === JSON.stringify(["F1", "F0"]),
        "frame drag did not reorder"
      );

      // Onion: current F1 (blue pixel), next F0 (red pixel) tinted red.
      await page.locator('.frame-block[data-index="0"]').click();
      await page.locator("#btn-onion").click({ button: "right" });
      assert(await page.locator("#onion-popover").isVisible(), "onion popover did not open");
      await page.locator("#onion-before").evaluate((el) => {
        el.value = "0";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#onion-after").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#onion-alpha").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#onion-next").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await page.locator("#btn-onion").click();
      await page.waitForTimeout(150);
      assert(
        JSON.stringify(await rgbaAt(page, 2, 2)) === JSON.stringify([255, 0, 0, 255]),
        "configured onion ghost missing"
      );
      assert(
        JSON.stringify(await rgbaAt(page, 4, 4)) === JSON.stringify([0, 0, 255, 255]),
        "current frame colour changed by onion"
      );

      // Restore the default onion preference for later tests.
      if (await page.locator("#onion-popover").isHidden()) {
        await page.locator("#btn-onion").click({ button: "right" });
      }
      for (const [id, value] of [["#onion-before", "1"], ["#onion-after", "1"], ["#onion-alpha", "96"]]) {
        await page.locator(id).evaluate((el, next) => {
          el.value = next;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }, value);
      }
      for (const [id, value] of [["#onion-prev", "#ff5050"], ["#onion-next", "#50a0ff"]]) {
        await page.locator(id).evaluate((el, next) => {
          el.value = next;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }, value);
      }
      for (const id of ["#onion-current-layer", "#onion-wrap"]) {
        await page.locator(id).evaluate((el) => {
          el.checked = false;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      await page.keyboard.press("Escape");
      await page.locator("#btn-onion").click();
    });

    await runStep("1024 canvas with 64 layers accepts edits", async () => {
      await newCanvas(page, 1024, 1024, "big");
      const layerCount = await page.evaluate(() => {
        for (let i = 2; i <= 64; i += 1) {
          window.__pt.session().add_layer(`L${i}`);
        }
        return JSON.parse(window.__pt.session().layers_json()).length;
      });
      assert(layerCount === 64, `expected 64 layers, got ${layerCount}`);

      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 500, 500);
      assert((await samplePixel(page, 0, 500, 500)) !== 0, "paint on 1024 canvas failed");
      await page.locator("#btn-undo").click();
      assert(
        (await samplePixel(page, 0, 500, 500)) === 0,
        "undo on 1024 canvas failed"
      );
      await saveNow(page);
      assert(
        (await page.evaluate(() => window.__pt.session().canvas_width())) === 1024,
        "saving changed the 1024 canvas"
      );
      await newCanvas(page, 64, 64, "post-big");
    });

    await runStep("timeline stays clear of tools, panels and status", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
      const desktop = await page.evaluate(() => {
        const rect = (id) => {
          const r = document.querySelector(id).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
          timeline: rect("#timeline"),
          tools: rect("#tools"),
          panels: rect("#panels"),
          status: rect("#statusbar"),
        };
      });
      assert(desktop.timeline.left >= desktop.tools.right - 1, "timeline overlaps tools");
      assert(desktop.timeline.right <= desktop.panels.left + 1, "timeline overlaps panels");
      assert(desktop.timeline.bottom <= desktop.status.top + 1, "timeline overlaps status");
      assert(
        (await page.evaluate(() => getComputedStyle(document.querySelector("#color-pin")).display)) !==
          "none",
        "colour pin is missing on desktop"
      );

      // Landscape phones use the short desktop layout: the tool dock is two
      // columns wide, so the timeline must start past it.
      for (const [width, height] of [[844, 390], [1024, 600]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(150);
        const landscape = await page.evaluate(() => {
          const rect = (sel) => {
            const r = document.querySelector(sel).getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          };
          return {
            timeline: rect("#timeline"),
            tools: rect("#tools"),
            panels: rect("#panels"),
            status: rect("#statusbar"),
            hasCapsule: Boolean(document.querySelector("#timeline-toggle")),
          };
        });
        assert(
          landscape.timeline.left >= landscape.tools.right - 1,
          `timeline overlaps tools at ${width}x${height}`
        );
        assert(
          landscape.timeline.right <= landscape.panels.left + 1,
          `timeline overlaps panels at ${width}x${height}`
        );
        assert(
          landscape.timeline.bottom <= landscape.status.top + 1,
          `timeline overlaps status at ${width}x${height}`
        );
        assert(!landscape.hasCapsule, `landscape ${width}x${height} still has a minimized timeline capsule`);
      }

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await page.evaluate(() => window.__setTimelineOpen(false));
      const mobile = await page.evaluate(() => {
        const rect = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
        };
        return {
          open: document.querySelector("#timeline").classList.contains("open"),
          bodyDisplay: getComputedStyle(document.querySelector("#timeline-body")).display,
          timelineDisplay: getComputedStyle(document.querySelector("#timeline")).display,
          hasCapsule: Boolean(document.querySelector("#timeline-toggle")),
          timeline: rect("#timeline"),
          tools: rect("#tools"),
          pin: rect("#color-pin"),
        };
      });
      assert(!mobile.open && mobile.bodyDisplay === "none", "phone timeline should start collapsed");
      assert(mobile.timelineDisplay === "none" && mobile.timeline.width === 0,
        "closed phone timeline still occupies space");
      assert(!mobile.hasCapsule, "phone timeline still has a minimized capsule");
      assert(mobile.tools.right <= 70, "phone tool rail is too wide");
      assert(mobile.pin.width >= 44, "color pin missing on phone");
      assert(
        mobile.pin.left >= mobile.tools.left - 1 &&
          mobile.pin.right <= mobile.tools.right + 1 &&
          mobile.pin.top >= mobile.tools.top &&
          mobile.pin.bottom <= mobile.tools.bottom + 1,
        "color pin is not at the bottom of the tool rail"
      );

      // The pinned colour chip opens the colour flyout and follows the foreground.
      await page.locator("#color-pin").click();
      await page.waitForFunction(() => !document.querySelector("#color-popover").hidden);
      const popoverWidth = await page
        .locator("#color-popover")
        .evaluate((el) => el.getBoundingClientRect().width);
      assert(popoverWidth <= 300, `phone colour flyout is too wide (${popoverWidth}px)`);
      await page.locator("#fg-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const pinFg = await page
        .locator("#color-pin .pin-fg")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert(pinFg.includes("255, 0, 0"), "color pin did not follow the foreground");
      await page.keyboard.press("Escape");

      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.waitForTimeout(150);
      const expanded = await page.evaluate(() => {
        const rect = (sel) => {
          const r = document.querySelector(sel).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
          display: getComputedStyle(document.querySelector("#timeline-body")).display,
          body: rect("#timeline-body"),
          tools: rect("#tools"),
          hasCapsule: Boolean(document.querySelector("#timeline-toggle")),
        };
      });
      assert(expanded.display === "flex", "expanded timeline body is hidden");
      assert(!expanded.hasCapsule, "expanded timeline should not render a capsule");
      assert(expanded.body.left <= 8 && expanded.body.right >= 382, "expanded timeline is not full width");
      assert(expanded.body.bottom <= 844, "expanded timeline is off the bottom edge");
      await page.evaluate(() => document.querySelector("#timeline-close").click());
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.waitForTimeout(120);
    });

    await runStep("timeline matrix shows layers × frames and selects cells", async () => {
      await newCanvas(page, 8, 8, "matrix");
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#layer-add").click();
      await page.locator("#frame-add").click();
      await page.waitForTimeout(200);
      const counts = await page.evaluate(() => {
        const layers = JSON.parse(window.__pt.session().layers_json());
        const frames = JSON.parse(window.__pt.session().frames_json());
        return {
          layers: layers.length,
          frames: frames.length,
          cells: document.querySelectorAll("#timeline-grid .tl-cell").length,
          rows: document.querySelectorAll("#timeline-grid .tl-layer").length,
        };
      });
      assert(counts.rows === counts.layers, `matrix rows ${counts.rows} != layers ${counts.layers}`);
      assert(
        counts.cells === counts.layers * counts.frames,
        `matrix cells ${counts.cells} != ${counts.layers}×${counts.frames}`
      );
      await page.locator('#timeline-grid .tl-cell[data-layer="0"][data-frame="0"]').click();
      const selected = await page.evaluate(() => {
        const layer = JSON.parse(window.__pt.session().layers_json())[0];
        return { frame: window.__pt.ui.frame, layerId: window.__pt.ui.layerId, layer: layer.id };
      });
      assert(selected.frame === 0, "matrix cell did not select the frame");
      assert(selected.layerId === selected.layer, "matrix cell did not select the layer");
    });

    await runStep("timeline resizes, inspects cells and controls layers", async () => {
      await newCanvas(page, 8, 8, "timeline-chrome");
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#layer-add").click();
      await page.locator("#frame-add").click();
      await page.waitForTimeout(150);

      const timelineHeight = () => page.evaluate(() =>
        Math.round(document.querySelector("#timeline").getBoundingClientRect().height));
      const initialHeight = await timelineHeight();
      assert(initialHeight >= 210, `default timeline height is ${initialHeight}`);

      const grip = await page.locator("#timeline-resize").boundingBox();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2, grip.y - 80, { steps: 8 });
      await page.mouse.up();
      const grownHeight = await timelineHeight();
      assert(grownHeight >= initialHeight + 60, `timeline did not grow: ${initialHeight} → ${grownHeight}`);
      assert(await page.evaluate(() => localStorage.getItem("pixeltool:timelineHeight")) === String(grownHeight),
        "timeline height was not persisted");

      await page.evaluate(() => window.__setTimelineOpen(false));
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.waitForTimeout(120);
      assert(await timelineHeight() === grownHeight, "timeline height did not survive close/open");

      assert((await page.locator("#timeline-counter").textContent()).trim() === "2 / 2",
        "timeline counter did not update");
      assert((await page.locator("#tl-foot-count").textContent()).includes("2 帧 · 2 层"),
        "timeline footer did not count frames and layers");

      await page.locator('#timeline-grid .tl-cell[data-layer="0"][data-frame="0"]').click();
      const meta = (await page.locator("#tl-ins-meta").textContent()).trim();
      assert(meta.includes("第 1 帧") && meta.includes("ms"),
        `inspector did not follow the cell: ${meta}`);

      const firstRow = '#timeline-grid .tl-layer-row[data-layer="0"]';
      await page.locator(`${firstRow} .tl-eye`).click();
      await page.waitForTimeout(100);
      assert(await page.evaluate(() => JSON.parse(window.__pt.session().layers_json())[0].visible === false),
        "timeline eye did not hide the layer");
      await page.locator(`${firstRow} .tl-eye`).click();
      await page.waitForTimeout(100);
      assert(await page.evaluate(() => JSON.parse(window.__pt.session().layers_json())[0].visible === true),
        "timeline eye did not restore the layer");
      await page.locator(`${firstRow} .tl-lock`).click();
      await page.waitForTimeout(100);
      assert(await page.evaluate(() => JSON.parse(window.__pt.session().layers_json())[0].locked === true),
        "timeline lock did not lock the layer");
      await page.locator(`${firstRow} .tl-lock`).click();
      await page.waitForTimeout(100);

      await page.locator("#frame-next").click();
      assert((await page.locator("#timeline-counter").textContent()).trim() === "2 / 2",
        "next-frame button did not advance");
      await page.locator("#frame-prev").click();
      assert((await page.locator("#timeline-counter").textContent()).trim() === "1 / 2",
        "previous-frame button did not go back");

      await page.locator("#timeline-more-btn").click();
      assert(await page.locator("#timeline-more").isVisible(), "timeline more menu did not open");
      await page.waitForTimeout(80);
      const menuAnchor = await page.evaluate(() => {
        const trigger = document.querySelector("#timeline-more-btn").getBoundingClientRect();
        const menu = document.querySelector("#timeline-more").getBoundingClientRect();
        return {
          dx: Math.abs(menu.left - trigger.left),
          gap: Math.min(Math.abs(trigger.top - menu.bottom), Math.abs(menu.top - trigger.bottom)),
        };
      });
      assert(menuAnchor.dx <= 12, `timeline menu is horizontally detached by ${menuAnchor.dx}px`);
      assert(menuAnchor.gap >= 0 && menuAnchor.gap <= 12,
        `timeline menu is vertically detached by ${menuAnchor.gap}px`);
      await page.locator('#timeline-more [data-tl-action="dup"]').click();
      await page.waitForTimeout(120);
      assert((await frameIds(page)).length === 3, "timeline more menu did not duplicate the frame");
      assert(await page.locator("#timeline-more").isHidden(), "timeline more menu stayed open");
      // Restore the default height so later canvas gestures are not covered.
      await page.locator("#timeline-resize").dblclick();
      await page.waitForTimeout(80);
      assert(await timelineHeight() === 220, "double-click did not reset the timeline height");
    });

    await runStep("timeline toolbar groups, playback summary and coloured tags", async () => {
      await newCanvas(page, 8, 8, "timeline-toolbar");
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#frame-add").click();
      await page.waitForTimeout(100);

      const order = await page.evaluate(() => {
        const ids = ["frame-prev", "btn-play", "frame-next", "timeline-counter",
          "frame-duration", "frame-add", "timeline-more-btn", "btn-onion",
          "btn-play-settings", "timeline-close"];
        return ids.map((id) => [id, document.getElementById(id)]);
      });
      assert(order.every(([, el]) => el), "timeline toolbar is missing a control");
      const ordered = await page.evaluate((ids) => {
        for (let i = 0; i < ids.length - 1; i += 1) {
          const a = document.getElementById(ids[i]);
          const b = document.getElementById(ids[i + 1]);
          if (!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        }
        return true;
      }, order.map(([id]) => id));
      assert(ordered, "timeline toolbar controls are out of prototype order");
      assert(await page.evaluate(() => document.querySelectorAll("#frame-left, #frame-right").length === 0),
        "duplicate frame move buttons are still in the toolbar");
      assert((await page.locator("#btn-onion").textContent()).includes("洋葱"),
        "onion toggle has no visible label");
      assert((await page.locator("#tl-play-summary").textContent()).includes("FPS"),
        "playback summary is missing");

      await page.locator("#btn-onion-settings").click();
      assert(await page.locator("#onion-popover").isVisible(), "onion settings did not open");
      await page.keyboard.press("Escape");

      await page.locator("#btn-play-settings").click();
      assert(await page.locator("#playback-popover").isVisible(), "playback popover did not open");
      assert((await page.locator("#play-range option").first().textContent()) === "全部",
        "playback range has no 全部 option");
      await page.keyboard.press("Escape");

      await page.locator("#tag-add").click();
      await page.locator("#tag-name").fill("Walk");
      await page.locator("#tag-save").click();
      await page.waitForTimeout(120);
      const tag = await page.evaluate(() => {
        const chip = document.querySelector(".tag-chip");
        const style = getComputedStyle(chip);
        return { text: chip.textContent, bg: style.backgroundColor, light: chip.classList.contains("light") };
      });
      assert(tag.text.includes("Walk"), "tag chip text missing");
      assert(tag.bg !== "rgba(0, 0, 0, 0)", `tag chip is not filled: ${tag.bg}`);
      assert(tag.light, "light tag did not switch to dark ink");

      await page.locator("#btn-play-settings").click();
      await page.locator("#play-range").selectOption({ label: "Walk" });
      assert((await page.locator("#tl-play-summary").textContent()).includes("Walk"),
        "playback summary did not follow the range");
      await page.locator('[data-play-mode="once"]').click();
      assert((await page.locator("#tl-play-summary").textContent()).startsWith("一次"),
        "playback summary did not follow the mode");
      await page.locator('[data-play-mode="loop"]').click();
      await page.locator("#play-range").selectOption({ label: "全部" });
      await page.keyboard.press("Escape");
    });

    await runStep("timeline multi-select batches link and duration", async () => {
      await newCanvas(page, 16, 16, "multi-cell");
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#layer-add").click();
      await page.locator("#frame-add").click();
      await page.waitForTimeout(150);
      const cell = (layer, frame) =>
        page.locator(`#timeline-grid .tl-cell[data-layer="${layer}"][data-frame="${frame}"]`);

      await cell(0, 0).click();
      await cell(1, 1).click({ modifiers: ["Shift"] });
      const selected = await page.evaluate(() => ({
        cells: document.querySelectorAll(".tl-cell.selected").length,
        title: document.querySelector("#tl-ins-title").textContent,
        layer: document.querySelector("#tl-ins-layer").textContent,
        footer: document.querySelector("#tl-foot-count").textContent,
      }));
      assert(selected.cells === 4, `shift selection selected ${selected.cells} cells`);
      assert(selected.title.includes("4"), "inspector did not show the multi count");
      assert(selected.layer === "2 层 × 2 帧", `multi span is ${selected.layer}`);
      assert(selected.footer.includes("已选 4"), "footer did not show the selection");

      await page.locator("#timeline-more-btn").click();
      assert(await page.locator('#timeline-more [data-tl-action="batch-link"]').isEnabled(),
        "batch link is disabled for a multi selection");
      await page.locator('#timeline-more [data-tl-action="batch-link"]').click();
      await page.waitForTimeout(150);
      assert(await page.evaluate(() => document.querySelectorAll(".tl-cell.selected").length === 0),
        "selection survived the batch action");
      const undoDepth = await page.evaluate(() => window.__pt.session().undo_depth());
      await page.locator("#btn-undo").click();

      await cell(0, 0).click();
      await cell(1, 1).click({ modifiers: ["Shift"] });
      await page.locator("#frame-duration").evaluate((el) => { el.value = "200"; });
      const beforeBatch = await page.evaluate(() => window.__pt.session().undo_depth());
      await page.locator("#timeline-more-btn").click();
      assert(await page.locator('#timeline-more [data-tl-action="batch-duration"]').isEnabled(),
        "batch duration is disabled for a multi-frame selection");
      await page.locator('#timeline-more [data-tl-action="batch-duration"]').click();
      await page.waitForTimeout(150);
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify([200, 200]),
        `batch duration wrote ${await frameDurations(page)}`
      );
      assert(
        (await page.evaluate(() => window.__pt.session().undo_depth())) === beforeBatch + 1,
        "batch duration was not one undo step"
      );
      await page.locator("#btn-undo").click();
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify([100, 100]),
        "batch duration undo failed"
      );

      // Touch users toggle multi mode from the same menu.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#timeline-more-btn").click();
      await page.locator('#timeline-more [data-tl-action="multi-mode"]').click();
      await cell(0, 0).click();
      await cell(1, 1).click();
      assert(
        (await page.evaluate(() => document.querySelectorAll(".tl-cell.selected").length)) === 2,
        "touch multi mode did not accumulate cells"
      );
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.evaluate(() => window.__setTimelineOpen(true));
    });

    await runStep("portrait timeline is a resizable sheet and keeps state on rotation", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await newCanvas(page, 8, 8, "portrait-sheet");
      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.waitForTimeout(200);
      const read = () => page.evaluate(() => {
        const el = document.querySelector("#timeline");
        const rect = el.getBoundingClientRect();
        return {
          open: el.classList.contains("open"),
          height: Math.round(rect.height),
          bottom: Math.round(rect.bottom),
        };
      });
      const initial = await read();
      assert(initial.open && initial.height >= 300 && initial.height <= 360,
        `portrait sheet height is ${initial.height}`);
      assert(initial.bottom === 844, "portrait sheet is not attached to the bottom");
      const closeBox = await page.locator("#timeline-close").boundingBox();
      assert(closeBox && closeBox.x >= 0 && closeBox.x + closeBox.width <= 390,
        `portrait close button is off-screen: ${JSON.stringify(closeBox)}`);
      const toolbarRow = await page.evaluate(() => {
        const bar = document.querySelector(".timeline-toolbar");
        return { height: bar.getBoundingClientRect().height, wrap: getComputedStyle(bar).flexWrap };
      });
      assert(toolbarRow.height === 32 && toolbarRow.wrap === "nowrap",
        `portrait toolbar is not one row: ${JSON.stringify(toolbarRow)}`);

      let grip = await page.locator("#timeline-resize").boundingBox();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2, grip.y - 100, { steps: 8 });
      await page.mouse.up();
      assert((await read()).height >= initial.height + 80, "portrait sheet did not grow");
      grip = await page.locator("#timeline-resize").boundingBox();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + 500, { steps: 8 });
      await page.mouse.up();
      assert((await read()).height === 240, "portrait sheet minimum is not 240");

      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(300);
      assert((await read()).open, "rotation closed the open timeline");
      const landscapeBar = await page.evaluate(() => {
        const bar = document.querySelector(".timeline-toolbar");
        return { client: bar.clientWidth, scroll: bar.scrollWidth, wrap: getComputedStyle(bar).flexWrap };
      });
      assert(
        landscapeBar.scroll <= landscapeBar.client && landscapeBar.wrap === "nowrap",
        `844 toolbar still scrolls: ${JSON.stringify(landscapeBar)}`
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      assert((await read()).open, "rotating back closed the timeline");

      await page.locator("#timeline-close").click();
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(300);
      assert(!(await read()).open, "rotation reopened a closed timeline");

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.evaluate(() => window.__setTimelineOpen(true));
    });

    await runStep("duration edits persist and FPS stays local", async () => {
      await newCanvas(page, 32, 32, "timing");
      await page.locator("#frame-add").click();
      await page.locator("#frame-add").click();
      assert((await frameIds(page)).length === 3, "expected three frames");

      await setNumberField(page, "#frame-duration", 250);
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify([100, 100, 250]),
        `duration edit failed: ${await frameDurations(page)}`
      );
      await saveNow(page);
      const depth = await page.evaluate(() => window.__pt.session().undo_depth());

      await openPlaybackSettings(page);
      await page.locator("#fps-input").fill("8");
      await page.locator("#fps-input").dispatchEvent("change");
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify([100, 100, 250]),
        `FPS rewrote durations: ${await frameDurations(page)}`
      );
      assert((await page.evaluate(() => window.__pt.ui.fps)) === 8, "FPS did not stick");
      assert(
        (await page.evaluate(() => window.__pt.session().undo_depth())) === depth,
        "FPS change entered undo history"
      );
      assert((await page.evaluate(() => window.__pt.ui.dirty)) === false, "FPS change dirtied the document");

      await page.keyboard.press("Escape");
      await page.reload();
      await waitSession(page);
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify([100, 100, 250]),
        "durations lost after reload"
      );
      assert((await page.locator("#frame-duration").inputValue()) === "100", "duration input");
      assert((await page.locator("#tl-play-summary").textContent()).includes("10 FPS"),
        "preview FPS did not reset to the session default");
    });

    await runStep("playback follows FPS, loop and can be stopped", async () => {
      // Frame 0 is current after reload; loop is on by default.
      await openPlaybackSettings(page);
      await setNumberField(page, "#fps-input", 2); // 500 ms per preview frame
      await page.keyboard.press("Escape");
      await page.locator("#btn-play").click();
      await page.waitForTimeout(250);
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 0,
        "preview advanced before the FPS interval");
      await page.waitForFunction(
        () => window.__pt.ui.frame !== 0,
        undefined,
        { timeout: 1500 }
      );
      await page.locator("#btn-play").click();
      await page.waitForFunction(
        () => !document.querySelector("#btn-play").classList.contains("playing"),
        undefined,
        { timeout: 2000 }
      );
      const stopped = await page.evaluate(() => window.__pt.ui.frame);
      await page.waitForTimeout(300);
      assert(
        (await page.evaluate(() => window.__pt.ui.frame)) === stopped,
        "playback kept running after stop"
      );

      // Loop off: playing from the last frame stops there.
      await openPlaybackSettings(page);
      await page.locator('[data-play-mode="once"]').click();
      assert(
        (await page.locator("#btn-loop").getAttribute("aria-pressed")) === "false",
        "loop did not turn off"
      );
      await page.locator('.frame-block[data-index="2"]').click();
      await page.locator("#btn-play").click();
      await page.waitForFunction(
        () => !document.querySelector("#btn-play").classList.contains("playing"),
        undefined,
        { timeout: 2000 }
      );
      assert(
        (await page.evaluate(() => window.__pt.ui.frame)) === 2,
        "loop-off did not stop on the last frame"
      );

      // Loop on: playing from the last frame wraps to the first.
      await openPlaybackSettings(page);
      await page.locator('[data-play-mode="loop"]').click();
      await page.locator('.frame-block[data-index="2"]').click();
      await page.locator("#btn-play").click();
      await page.waitForFunction(
        () => window.__pt.ui.frame === 0,
        undefined,
        { timeout: 2000 }
      );
      await page.locator("#btn-play").click();
      await openPlaybackSettings(page);
      await setNumberField(page, "#fps-input", 10);
      await page.keyboard.press("Escape");
    });

    await runStep("painting during playback lands on the frame it started on", async () => {
      await openPlaybackSettings(page);
      await setNumberField(page, "#fps-input", 2); // 500 ms per preview frame
      await page.keyboard.press("Escape");
      await page.locator('.frame-block[data-index="0"]').click();
      await page.locator("#btn-play").click();
      const frameAtPress = await page.evaluate(() => window.__pt.ui.frame);
      await clickCanvasPixel(page, 5, 5);
      assert(
        (await samplePixel(page, frameAtPress, 5, 5)) !== 0,
        "playback stroke did not land on the current frame"
      );
      await page.locator("#btn-play").click();
    });

    await runStep("onion skin tints neighbours and never reaches the export", async () => {
      await newCanvas(page, 16, 16, "onion");
      await page.locator('[data-tool="pencil"]').click();

      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 1, 1);
      await page.locator("#frame-add").click();
      await setForegroundHex(page, "#00ff00");
      await clickCanvasPixel(page, 2, 2);
      await page.locator("#frame-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 3, 3);

      // Sit on the middle frame so both neighbours exist.
      await page.locator('.frame-block[data-index="1"]').click();
      assert(
        JSON.stringify(await rgbaAt(page, 1, 1)) === JSON.stringify([0, 0, 0, 0]),
        "neighbour leaked before onion was enabled"
      );
      const exported = await exportedPngBytes(page, 1);

      await page.locator("#btn-onion").click();
      assert(
        (await page.locator("#btn-onion").getAttribute("aria-pressed")) === "true",
        "onion did not turn on"
      );
      const previous = await rgbaAt(page, 1, 1);
      assert(
        previous[0] > 200 && previous[1] < 120 && previous[3] > 0,
        `previous ghost not red: ${previous}`
      );
      const next = await rgbaAt(page, 3, 3);
      assert(
        next[2] > 200 && next[0] < 150 && next[3] > 0,
        `next ghost not blue: ${next}`
      );
      assert(
        JSON.stringify(await exportedPngBytes(page, 1)) === JSON.stringify(exported),
        "onion changed the PNG export"
      );

      await page.locator("#btn-onion").click();
      assert(
        (await page.locator("#btn-onion").getAttribute("aria-pressed")) === "false",
        "onion did not turn off"
      );
      assert(
        JSON.stringify(await rgbaAt(page, 1, 1)) === JSON.stringify([0, 0, 0, 0]),
        "ghost stayed after onion was disabled"
      );
    });

    await runStep("multi-frame project survives export and import", async () => {
      await newCanvas(page, 32, 32, "anim-export");
      await page.locator("#frame-add").click();
      await page.locator("#frame-add").click();
      assert(
        JSON.stringify(await frameIds(page)) === JSON.stringify(["F0", "F1", "F2"]),
        "frame setup failed"
      );

      const pixels = [[1, 1], [2, 2], [3, 3]];
      const durations = [100, 250, 500];
      for (let i = 0; i < 3; i += 1) {
        await page.locator(`.frame-block[data-index="${i}"]`).click();
        await clickCanvasPixel(page, pixels[i][0], pixels[i][1]);
        await setNumberField(page, "#frame-duration", durations[i]);
      }
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify(durations),
        "duration setup failed"
      );

      await openMore(page);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#btn-export-project").click(),
      ]);
      const exported = await download.path();

      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "anim-export.pxproj",
        mimeType: "application/octet-stream",
        buffer: readFileSync(exported),
      });
      await page.waitForFunction(
        () => document.querySelector("#doc-name").value === "anim-export",
        undefined,
        { timeout: 10000 }
      );
      await waitSession(page);

      assert(
        JSON.stringify(await frameIds(page)) === JSON.stringify(["F0", "F1", "F2"]),
        `frame order lost: ${await frameIds(page)}`
      );
      assert(
        JSON.stringify(await frameDurations(page)) === JSON.stringify(durations),
        `durations lost: ${await frameDurations(page)}`
      );
      for (let i = 0; i < 3; i += 1) {
        assert(
          (await samplePixel(page, i, pixels[i][0], pixels[i][1])) !== 0,
          `frame ${i} pixel lost`
        );
      }
      await page.waitForFunction(
        () => document.querySelector("#timeline-counter").textContent === "1 / 3",
        undefined,
        { timeout: 10000 }
      );
    });

    await runStep("layer groups nest, hide, fade and cascade through save", async () => {
      await newCanvas(page, 64, 64, "groups");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);
      assert((await samplePixel(page, 0, 4, 4)) !== 0, "paint before grouping failed");

      // A second, top-level layer keeps the document non-empty when the group
      // is deleted later.
      await page.locator("#layer-add").click();
      await page.locator("#layer-group-add").click();
      let layers = await layerInfo(page);
      assert(layers.length === 3, `expected 3 layers, got ${layers.length}`);
      assert(layers[2].isGroup && layers[2].group === null, "group row missing");

      // Move L1 under the group through the row's parent picker. The group
      // block is normalized to [L2, L1, G1], so find by parent, not index.
      await page.locator('.layer-row[data-index="0"] .name').click();
      await page.locator("#layer-parent").selectOption("G1");
      layers = await layerInfo(page);
      assert(layers.some((layer) => layer.group === "G1"), "layer was not re-parented");
      assertGroupBlock(layers, "G1", "after re-parenting");
      const child = layers.find((layer) => layer.group === "G1");
      const childRow = `.layer-row[data-id="${child.id}"]`;
      const eyeBoxes = await Promise.all(
        ['.layer-row[data-index="0"]', childRow, ".layer-row.group"].map((row) =>
          page.locator(`${row} .eye`).boundingBox()
        )
      );
      assert(
        eyeBoxes.every((box) => Math.abs(box.x - eyeBoxes[0].x) < 1),
        "eyes are not in a fixed left gutter"
      );
      const order = await page.locator(".layer-row.group").evaluate((el) =>
        [...el.children].map((child) => child.className)
      );
      assert(
        order[0].includes("eye") &&
          order[1].includes("layer-expand") &&
          order[2].includes("group-thumb"),
        `unexpected row order: ${order.join(" | ")}`
      );
      const folderBox = await page.locator(".layer-row.group .group-thumb").boundingBox();
      const folderIconBox = await page
        .locator(".layer-row.group .group-thumb svg path")
        .boundingBox();
      const arrowBox = await page.locator(".layer-row.group .layer-expand").boundingBox();
      const rootThumbBox = await page.locator('.layer-row[data-index="0"] canvas.thumb').boundingBox();
      assert(
        Math.abs(arrowBox.x - rootThumbBox.x) < 1,
        "plain layer thumbnail is not aligned with the group arrow"
      );
      const childThumbBox = await page.locator(`${childRow} canvas.thumb`).boundingBox();
      assert(
        Math.abs(childThumbBox.x - folderBox.x) < 1,
        "group child is not aligned with the folder tile edge"
      );
      assert(
        childThumbBox.x < folderIconBox.x,
        "group child still aligns with the folder glyph inset"
      );

      // The group's eye hides its descendants.
      await page.locator(".layer-row.group .eye").click();
      assert((await samplePixel(page, 0, 4, 4)) === 0, "hiding the group left pixels");
      await page.locator(".layer-row.group .eye").click();
      assert((await samplePixel(page, 0, 4, 4)) !== 0, "showing the group did not restore");

      // Selected group opacity applies to children.
      await page.locator(".layer-row.group .name").click();
      await page.locator("#layer-opacity").evaluate((el) => {
        el.value = "100";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const alpha = await page.evaluate(
        () => (window.__pt.session().sample(0, 4, 4) >>> 24) & 0xff
      );
      assert(alpha === 100, `group opacity not applied, alpha=${alpha}`);

      await saveNow(page);
      await page.reload();
      await waitSession(page);
      await page.waitForFunction(
        () => JSON.parse(window.__pt.session().layers_json()).length === 3,
        undefined,
        { timeout: 10000 }
      );
      layers = await layerInfo(page);
      assert(layers.some((layer) => layer.group === "G1"), "group link lost after reload");
      assertGroupBlock(layers, "G1", "after reload");
      const group = layers.find((layer) => layer.isGroup);
      assert(group, "group flag lost after reload");
      assert(group.opacity === 100, "group opacity lost after reload");
      const reloadedAlpha = await page.evaluate(
        () => (window.__pt.session().sample(0, 4, 4) >>> 24) & 0xff
      );
      assert(reloadedAlpha === 100, "grouped pixels lost after reload");

      // Collapsing hides the group's descendants but keeps the group row.
      const childRows = await page.locator(".layer-row").count();
      await page.locator(".layer-row.group .layer-expand").click();
      assert(
        (await page.locator(".layer-row").count()) === childRows - 1,
        "collapsing the group did not hide its child"
      );
      await page.locator(".layer-row.group .layer-expand").click();
      assert(
        (await page.locator(".layer-row").count()) === childRows,
        "expanding the group did not restore its child"
      );

      // With the group selected, "+" adds inside it in one undo step.
      await page.locator(".layer-row.group .name").click();
      await page.locator("#layer-add").click();
      layers = await layerInfo(page);
      assert(layers.length === 4, `group add left ${layers.length} layers`);
      assert(
        layers.filter((layer) => layer.group === "G1").length === 2,
        "new layer was not added inside the group"
      );
      await page.locator("#btn-undo").click();
      assert((await layerInfo(page)).length === 3, "group add was not one undo step");

      // Deleting the group removes its child; undo restores both.
      await page.locator(".layer-row.group .more").click();
      await page.locator(".layer-menu button.danger").click();
      layers = await layerInfo(page);
      assert(layers.length === 1, `group delete did not cascade, left ${layers.length}`);
      await page.locator("#btn-undo").click();
      layers = await layerInfo(page);
      assert(layers.length === 3, "undo did not restore the group");
      assert(layers.some((layer) => layer.group === "G1"), "undo lost the parent link");
      assertGroupBlock(layers, "G1", "after undo");
      assert((await samplePixel(page, 0, 4, 4)) !== 0, "undo lost the grouped pixel");
    });

    await runStep("empty group drops the arrow and keeps its hierarchy step", async () => {
      await newCanvas(page, 16, 16, "empty-group");
      const rootTile = await page.locator('.layer-row canvas.thumb').first().boundingBox();
      await page.locator("#layer-group-add").click();
      await page.waitForTimeout(150);
      const empty = await page.evaluate(() => {
        const layers = JSON.parse(window.__pt.session().layers_json());
        const group = layers.find((layer) => layer.isGroup && layer.group === null);
        const row = document.querySelector(`.layer-row[data-id="${group.id}"]`);
        const tile = row.querySelector(".group-thumb").getBoundingClientRect();
        const arrow = row.querySelector(".layer-expand");
        return { x: tile.x, arrow: getComputedStyle(arrow).display };
      });
      assert(empty.arrow === "none", "empty group still renders an arrow");
      assert(Math.abs(empty.x - rootTile.x) < 1, "empty root group is indented past a plain layer");

      await page.locator(".layer-row.group .name").click();
      await page.locator("#layer-group-add").click();
      await page.waitForTimeout(150);
      const nested = await page.evaluate(() => {
        const layers = JSON.parse(window.__pt.session().layers_json());
        const parent = layers.find((layer) => layer.isGroup && layer.group === null);
        const child = layers.find((layer) => layer.isGroup && layer.group === parent.id);
        const rect = (id) => document.querySelector(`.layer-row[data-id="${id}"] .group-thumb`).getBoundingClientRect();
        const arrowDisplay = getComputedStyle(document.querySelector(`.layer-row[data-id="${child.id}"] .layer-expand`)).display;
        return { parent: rect(parent.id).x, child: rect(child.id).x, arrowDisplay };
      });
      assert(nested.arrowDisplay === "none", "empty child group renders an arrow");
      assert(Math.abs(nested.child - nested.parent - 20) < 1,
        `empty child group step is ${nested.child - nested.parent}px`);
    });

    await runStep("coarse-pointer layer children keep the folder tile indent", async () => {
      const touchContext = await browser.newContext({
        acceptDownloads: true,
        serviceWorkers: "block",
        viewport: { width: 1024, height: 1366 },
        deviceScaleFactor: 2,
        hasTouch: true,
        isMobile: true,
      });
      const touchPage = await touchContext.newPage();
      touchPage.on("pageerror", (error) => pageErrors.push(String(error)));
      try {
        await touchPage.goto(`${base}/?debug=1`);
        await waitSession(touchPage);
        await newCanvas(touchPage, 64, 64, "coarse");
        await touchPage.locator("#layer-group-add").click();
        await touchPage.locator("#layer-add").click();
        await touchPage.locator(".layer-row.group .name").click();
        await touchPage.locator("#layer-group-add").click();
        await touchPage.locator("#layer-add").click();

        const metrics = await touchPage.evaluate(() => {
          const layers = JSON.parse(window.__pt.session().layers_json());
          const groups = layers.filter((layer) => layer.isGroup);
          const outer = groups.find((layer) => layer.group === null);
          const nested = groups.find((layer) => layer.group === outer.id);
          const outerChild = layers.find((layer) => layer.group === outer.id && !layer.isGroup);
          const nestedChild = layers.find((layer) => layer.group === nested.id && !layer.isGroup);
          const rect = (selector) => {
            const box = document.querySelector(selector).getBoundingClientRect();
            return { x: box.x, width: box.width };
          };
          const pair = (group, child) => ({
            slot: rect(`.layer-row[data-id="${group.id}"] .group-thumb`),
            glyph: rect(`.layer-row[data-id="${group.id}"] .group-thumb svg path`),
            thumb: rect(`.layer-row[data-id="${child.id}"] canvas.thumb`),
          });
          const toolBox = document.querySelector("#tools .tool").getBoundingClientRect();
          return {
            coarse: matchMedia("(pointer: coarse)").matches,
            tool: { width: toolBox.width, height: toolBox.height },
            arrow: rect(`.layer-row[data-id="${outer.id}"] .layer-expand`),
            outer: pair(outer, outerChild),
            nested: pair(nested, nestedChild),
          };
        });
        assert(metrics.coarse, "touch context did not match (pointer: coarse)");
        assert(
          metrics.tool.width === 40 && metrics.tool.height === 44,
          `coarse tool target is ${metrics.tool.width}x${metrics.tool.height}`
        );
        assert(metrics.arrow.width === 24, `coarse arrow is ${metrics.arrow.width}px`);
        for (const [label, pair] of Object.entries({ outer: metrics.outer, nested: metrics.nested })) {
          assert(pair.thumb.width === 32, `${label} thumb is ${pair.thumb.width}px`);
          assert(
            Math.abs(pair.thumb.x - pair.slot.x) < 1,
            `${label} child ${pair.thumb.x} vs folder tile ${pair.slot.x}`
          );
          assert(
            pair.thumb.x < pair.glyph.x,
            `${label} child still aligns with the folder glyph inset`
          );
        }
        assert(
          Math.abs(metrics.nested.slot.x - metrics.outer.slot.x - 24) < 1,
          `nested group step is ${metrics.nested.slot.x - metrics.outer.slot.x}px`
        );
        const targets = await touchPage.evaluate(() => {
          const rect = (selector) => {
            const box = document.querySelector(selector).getBoundingClientRect();
            return { w: box.width, h: box.height };
          };
          return {
            tool: rect('.tool[data-tool="pencil"]'),
            more: rect("#btn-more"),
            save: rect("#btn-save"),
          };
        });
        assert(
          targets.tool.w >= 40 && targets.tool.h >= 44,
          `tool target ${targets.tool.w}×${targets.tool.h}`
        );
        assert(
          targets.more.w >= 40 && targets.more.h >= 40,
          `more target ${targets.more.w}×${targets.more.h}`
        );
        assert(targets.save.h >= 40, `save target height ${targets.save.h}`);
      } finally {
        await touchContext.close();
      }
    });

    await runStep("layer ungroup dissolves the group and undoes", async () => {
      await newCanvas(page, 32, 32, "ungroup");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);

      await page.locator("#layer-add").click();
      await page.locator("#layer-group-add").click();
      let layers = await layerInfo(page);
      assert(layers.length === 3, `expected 3 layers, got ${layers.length}`);
      await page.locator('.layer-row[data-index="0"] .name').click();
      await page.locator("#layer-parent").selectOption("G1");
      layers = await layerInfo(page);
      const child = layers.find((layer) => layer.group === "G1");
      assert(child, "layer was not re-parented before ungroup");

      await page.locator(".layer-row.group .more").click();
      await page.locator(".layer-menu button").filter({ hasText: "解组" }).click();
      layers = await layerInfo(page);
      assert(layers.length === 2, `ungroup left ${layers.length} layers`);
      assert(!layers.some((layer) => layer.isGroup), "group row survived ungroup");
      assert(
        layers.every((layer) => layer.group === null),
        "ungroup left a dangling parent link"
      );
      assert(
        (await page.locator(`.layer-row[data-id="${child.id}"]`).count()) === 1,
        "ungroup lost the child layer"
      );
      assert((await samplePixel(page, 0, 4, 4)) !== 0, "ungroup lost the pixel");

      await page.locator("#btn-undo").click();
      layers = await layerInfo(page);
      assert(layers.length === 3, "undo did not restore the group row");
      assert(layers.some((layer) => layer.isGroup), "undo lost the group flag");
      assert(
        layers.some((layer) => layer.group === "G1"),
        "undo lost the parent link"
      );
      assertGroupBlock(layers, "G1", "after ungroup undo");
    });

    await runStep("layer merge down bakes pixels and undoes", async () => {
      await newCanvas(page, 32, 32, "merge");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);
      await page.locator("#layer-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 4, 4);
      const setup = await layerInfo(page);
      assert(setup.length === 2, "setup did not create two layers");
      const lowerName = setup[0].name;

      await page.locator('.layer-row[data-index="1"] .more').click();
      const mergeButton = page.locator(".layer-menu button").filter({ hasText: "向下合并" });
      assert(await mergeButton.isEnabled(), "merge down should be enabled");
      await mergeButton.click();
      let layers = await layerInfo(page);
      assert(layers.length === 1, `merge left ${layers.length} layers`);
      assert(layers[0].name === lowerName, "merge did not keep the lower layer");
      assert(
        (await samplePixel(page, 0, 4, 4)) === 0xffff0000,
        "merge did not bake the upper blue"
      );

      await page.locator("#btn-undo").click();
      layers = await layerInfo(page);
      assert(layers.length === 2, "undo did not restore the upper layer");
      await page.locator('.layer-row[data-index="1"] .eye').click();
      assert(
        (await samplePixel(page, 0, 4, 4)) !== 0,
        "undo did not restore the lower layer's pixels"
      );
      await page.locator('.layer-row[data-index="1"] .eye').click();
    });

    await runStep("layer flatten merges visible layers and undoes", async () => {
      await newCanvas(page, 32, 32, "flatten");
      await page.locator('.layer-row[data-index="0"] .more').click();
      assert(
        await page.locator(".layer-menu button").filter({ hasText: "整平图层" }).isDisabled(),
        "flatten should be disabled for a single layer"
      );
      await page.locator(".layer-menu-backdrop").click();
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);
      await page.locator("#layer-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 4, 4);

      await page.locator('.layer-row[data-index="1"] .more').click();
      const flattenButton = page.locator(".layer-menu button").filter({ hasText: "整平图层" });
      assert(await flattenButton.isEnabled(), "flatten should be enabled");
      await flattenButton.click();
      let layers = await layerInfo(page);
      assert(layers.length === 1, `flatten left ${layers.length} layers`);
      assert(layers[0].name === "拼合图层", "flatten did not create the merged layer");
      assert(
        (await samplePixel(page, 0, 4, 4)) === 0xffff0000,
        "flatten did not bake the visible result"
      );

      await page.locator("#btn-undo").click();
      layers = await layerInfo(page);
      assert(layers.length === 2, "undo did not restore the flattened layers");
      assert(
        (await samplePixel(page, 0, 4, 4)) === 0xffff0000,
        "undo lost the upper layer's blue"
      );
      await page.locator('.layer-row[data-index="1"] .eye').click();
      assert(
        (await samplePixel(page, 0, 4, 4)) !== 0,
        "undo did not restore the lower layer's pixels"
      );
      await page.locator('.layer-row[data-index="1"] .eye').click();
    });

    await runStep("layer blend mode changes the composited pixel and undoes", async () => {
      await newCanvas(page, 32, 32, "blend");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);
      await page.locator("#layer-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 4, 4);

      await page.locator("#layer-blend").selectOption("multiply");
      assert(
        (await samplePixel(page, 0, 4, 4)) === 0xff000000,
        "multiply blend did not produce black over red/blue"
      );
      await page.locator("#btn-undo").click();
      const blue = await samplePixel(page, 0, 4, 4);
      assert(
        blue === 0xffff0000,
        `undo did not restore normal blue (${blue.toString(16)})`
      );
    });

    await runStep("layer panel renames, colors, locks, duplicates, drags and fades", async () => {
      await newCanvas(page, 32, 32, "panel");
      let layers = await layerInfo(page);
      assert(layers.length === 1, `expected one layer, got ${layers.length}`);

      // The same "more" button closes its menu; the backdrop must not let the
      // click reopen it on the way through.
      const more = page.locator(".layer-row .more");
      await more.click();
      assert(await page.locator(".layer-menu").isVisible(), "layer menu did not open");
      const moreBox = await more.boundingBox();
      await page.mouse.click(moreBox.x + moreBox.width / 2, moreBox.y + moreBox.height / 2);
      assert(
        (await page.locator(".layer-menu").count()) === 0,
        "second click on the same more button did not close the menu"
      );

      await page.locator(".layer-row .name").dblclick();
      await page.locator(".layer-rename").fill("BG");
      await page.locator(".layer-rename").press("Enter");
      layers = await layerInfo(page);
      assert(layers[0].name === "BG", "inline rename did not stick");

      await page.locator(".layer-row .more").click();
      await page.locator(".layer-menu-color").nth(1).click();
      layers = await layerInfo(page);
      assert(layers[0].color === 0, "color label did not stick");

      await page.locator(".layer-row .lock").click();
      layers = await layerInfo(page);
      assert(layers[0].locked === true, "lock did not stick");
      await page.locator(".layer-row .lock").click();

      await page.locator(".layer-row .more").click();
      await page.locator(".layer-menu button").filter({ hasText: "复制图层" }).click();
      layers = await layerInfo(page);
      assert(layers.length === 2, `duplicate left ${layers.length} layers`);
      assert(
        layers.some((layer) => layer.name === "BG 副本"),
        "duplicate name missing"
      );
      assert(
        (await page.locator(".layer-row canvas.thumb").count()) === 2,
        "layer thumbnails missing"
      );

      await page.locator("#layer-opacity").evaluate((el) => {
        el.value = "100";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      layers = await layerInfo(page);
      const activeId = await page.evaluate(() => window.__pt.ui.layerId);
      assert(
        layers.find((layer) => layer.id === activeId)?.opacity === 100,
        "row opacity did not stick to the selected layer"
      );

      const before = (await layerInfo(page)).map((layer) => layer.id);
      await page.locator(".layer-row").nth(1).dragTo(page.locator(".layer-row").nth(0));
      await page.waitForTimeout(200);
      const after = (await layerInfo(page)).map((layer) => layer.id);
      assert(
        after[0] === before[1] && after[1] === before[0],
        `drag reorder failed: ${before.join(",")} -> ${after.join(",")}`
      );
    });

    await runStep("linked cels share pixels across frames and survive reload", async () => {
      await newCanvas(page, 64, 64, "links");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 4, 4);
      assert((await samplePixel(page, 0, 4, 4)) !== 0, "paint on F0 failed");

      await page.locator("#frame-add").click();
      assert((await page.evaluate(() => window.__pt.ui.frame)) === 1, "new frame not active");
      assert(await page.locator("#frame-link").isEnabled(), "link button disabled");
      await page.locator("#frame-link").click();

      let links = await page.evaluate(() =>
        JSON.parse(window.__pt.session().cel_links_json(0))
      );
      assert(links[1].linkGroup, "frame 1 did not join a link group");
      assert(links[0].linkGroup === links[1].linkGroup, "frames are in different groups");
      assert(
        (await samplePixel(page, 1, 4, 4)) !== 0,
        "linked frame did not show the shared pixel"
      );
      assert(await page.locator('.frame-block[data-index="1"] .frame-link-dot').count(), "link dot missing");
      assert((await page.locator("#frame-link").getAttribute("aria-pressed")) === "true", "link button not pressed");

      // Painting on the linked frame updates the source frame.
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 5, 5);
      assert((await samplePixel(page, 0, 5, 5)) !== 0, "shared paint did not reach F0");

      // Unlink: the copy becomes independent.
      await page.locator("#frame-link").click();
      links = await page.evaluate(() => JSON.parse(window.__pt.session().cel_links_json(0)));
      assert(links[1].linkGroup === null, "unlink kept the group");
      await setForegroundHex(page, "#00ff00");
      await clickCanvasPixel(page, 6, 6);
      assert((await samplePixel(page, 1, 6, 6)) !== 0, "paint after unlink failed");
      assert((await samplePixel(page, 0, 6, 6)) === 0, "unlinked paint leaked to F0");

      // Undo paint, then undo unlink: sharing comes back.
      await page.locator("#btn-undo").click();
      await page.locator("#btn-undo").click();
      await setForegroundHex(page, "#ffff00");
      await clickCanvasPixel(page, 7, 7);
      assert((await samplePixel(page, 0, 7, 7)) !== 0, "undo unlink did not restore sharing");

      await saveNow(page);
      await page.reload();
      await waitSession(page);
      await page.waitForFunction(
        () => JSON.parse(window.__pt.session().frames_json()).length === 2,
        undefined,
        { timeout: 10000 }
      );
      links = await page.evaluate(() => JSON.parse(window.__pt.session().cel_links_json(0)));
      assert(links[0].linkGroup && links[0].linkGroup === links[1].linkGroup, "link lost after reload");
      assert(
        (await page.locator('.frame-block[data-index="1"] .frame-link-dot').count()) === 1,
        "link dot lost after reload"
      );
      for (const [x, y] of [[4, 4], [5, 5], [7, 7]]) {
        assert(
          (await samplePixel(page, 0, x, y)) !== 0 && (await samplePixel(page, 1, x, y)) !== 0,
          `shared pixel ${x},${y} lost after reload`
        );
      }
    });

    await runStep("pen owns its gesture and blur resets pen mode", async () => {
      await newCanvas(page, 32, 32, "pointer");
      await saveNow(page);
      const box = await page.locator("#view").boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const before = await page.evaluate(() => window.__pt.session().undo_depth());
      const result = await page.evaluate(({ cx, cy }) => {
        const view = document.querySelector("#view");
        const send = (type, id, kind, px, py) =>
          view.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              pointerId: id,
              pointerType: kind,
              isPrimary: id === 1,
              button: 0,
              buttons: type === "pointerup" ? 0 : 1,
              clientX: px,
              clientY: py,
            })
          );
        const palm = [cx + 24, cy + 24];
        const palmPixel = window.__pt.toPixel(palm[0], palm[1]);
        send("pointerdown", 1, "pen", cx, cy);
        const afterPen = window.__pt.gesture()?.pointerId ?? null;
        send("pointerdown", 2, "touch", palm[0], palm[1]);
        send("pointermove", 2, "touch", palm[0], palm[1]);
        send("pointerup", 2, "touch", palm[0], palm[1]);
        const afterPalm = window.__pt.gesture()?.pointerId ?? null;
        send("pointermove", 1, "pen", cx + 8, cy + 8);
        send("pointerup", 1, "pen", cx + 8, cy + 8);
        const afterUp = window.__pt.gesture();
        const undoAfterPen = window.__pt.session().undo_depth();
        send("pointerdown", 3, "pen", cx, cy);
        const beforeBlur = window.__pt.gesture()?.pointerId ?? null;
        window.dispatchEvent(new Event("blur"));
        const afterBlur = window.__pt.gesture();
        send("pointerdown", 4, "touch", cx, cy);
        const touchAfterBlur = window.__pt.gesture()?.pointerId ?? null;
        send("pointerup", 4, "touch", cx, cy);
        return {
          afterPen,
          afterPalm,
          afterUp,
          beforeBlur,
          afterBlur,
          touchAfterBlur,
          undoAfterPen,
          palmPixel,
        };
      }, { cx: x, cy: y });
      assert(result.afterPen === 1, "pen did not start a gesture");
      assert(result.afterPalm === 1, "palm stole the pen gesture");
      assert(result.afterUp === null, "pen gesture did not end on pen up");
      assert(result.undoAfterPen > before, "pen gesture did not commit");
      assert(result.beforeBlur === 3, "second pen did not start a gesture");
      assert(result.afterBlur === null, "blur did not end the gesture");
      assert(result.touchAfterBlur === 4, "blur did not reset pen mode");
      assert(result.palmPixel, "palm test point is outside the canvas");
      const palmAlpha = await page.evaluate(
        ([px, py]) => (window.__pt.session().sample(0, px, py) >>> 24) & 0xff,
        result.palmPixel
      );
      assert(palmAlpha === 0, "palm move painted on the canvas");
    });

    await runStep("replacing a document waits for gesture, save and dirty state", async () => {
      await newCanvas(page, 32, 32, "replace-guard");
      await saveNow(page);
      const id = await page.evaluate(() => window.__pt.session().project_id());
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const box = await page.locator("#view").boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;

      await page.mouse.move(x, y);
      await page.mouse.down();
      assert(
        (await page.evaluate(
          async (data) => window.__pt.replaceForTest(new Uint8Array(data), 30),
          bytes
        )) === false,
        "replace succeeded during a gesture"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().project_id())) === id,
        "blocked gesture replace changed the session"
      );
      await page.mouse.up();

      const hash = await page.evaluate(() => window.__pt.session().content_hash());
      assert(
        (await page.evaluate(
          async (data) => window.__pt.replaceForTest(new Uint8Array(data)),
          bytes
        )) === false,
        "replace succeeded with unsaved edits"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === hash,
        "blocked dirty replace changed the content"
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "replace-guard",
        "blocked dirty replace renamed the document"
      );

      // Force a clean document to save: dirty is already false, so only the
      // save-status guard can reject the replacement.
      await saveNow(page);
      await page.evaluate(() => window.__pt.holdNextSave(800));
      await page.evaluate(() => {
        window.__pt.forceSaveForTest();
      });
      await page.waitForFunction(
        () => /保存中/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert(
        await page.evaluate(() => window.__pt.docs()[0].dirty === false),
        "saving guard test is not clean"
      );
      assert(
        (await page.evaluate(
          async (data) => window.__pt.replaceForTest(new Uint8Array(data)),
          bytes
        )) === false,
        "replace succeeded during a save"
      );
      await page.waitForFunction(
        () => /已保存/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "replace-guard",
        "blocked save replace renamed the document"
      );
    });

    await runStep("pull started before an edit is rejected after autosave", async () => {
      await newCanvas(page, 32, 32, "pull-race");
      await saveNow(page);
      const revision = await page.evaluate(() => window.__pt.session().revision());
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(
        ({ data, rev }) => window.__pt.applyRemoteForTest(new Uint8Array(data), 2500, rev),
        { data: bytes, rev: revision }
      );
      await drawStroke(page);
      // Let autosave finish: dirty is false again before the pull returns.
      await page.waitForFunction(
        () => window.__pt.docs()[0].dirty === false,
        undefined,
        { timeout: 10000 }
      );
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "test stroke did not change the document");
      assert(
        (await page.evaluate(() => window.__pt.pullResultForTest())) === false,
        "pull replaced a document edited after it started"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === after,
        "rejected pull lost the stroke"
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "pull-race",
        "rejected pull changed the document"
      );
    });

    await runStep("pull does not land in a different document with the same revision", async () => {
      await newCanvas(page, 32, 32, "pull-identity");
      await saveNow(page);
      const revision = await page.evaluate(() => window.__pt.session().revision());
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      await page.evaluate(
        ({ data, rev }) => window.__pt.applyRemoteForTest(new Uint8Array(data), 4000, rev),
        { data: bytes, rev: revision }
      );
      // The new document also has revision 2 (initial + rename), so a
      // revision-only guard would pass and overwrite it.
      await newCanvas(page, 24, 24, "other-doc");
      const otherId = await page.evaluate(() => window.__pt.session().project_id());
      const otherHash = await page.evaluate(() => window.__pt.session().content_hash());
      assert(
        (await page.evaluate(() => window.__pt.pullResultForTest())) === false,
        "pull replaced a different document"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().project_id())) === otherId &&
          (await page.evaluate(() => window.__pt.session().content_hash())) === otherHash,
        "rejected pull changed the other document"
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "other-doc",
        "rejected pull renamed the other document"
      );
    });

    await runStep("hostile files are rejected quickly and leave the editor usable", async () => {
      // The corrupt-PNG step already acknowledged the import loss dialog.
      const pixelPng = rgbaPng(4, 4, Buffer.alloc(64));
      const manyEntries = Array.from({ length: 8200 }, (_, i) => ({
        name: `x/${i}.txt`,
        data: "",
      }));
      const traversalManifest = JSON.stringify({
        schemaVersion: 10,
        name: "evil",
        canvas: { width: 4, height: 4 },
        colorMode: "rgba8",
        layers: [{ id: "L1", name: "BG", visible: true, locked: false, opacity: 255 }],
        frames: [{ id: "F0", durationMs: 100 }],
        cels: [{ id: "C0", layer: "L1", frame: "F0", offset: [0, 0], image: "../../escape.png" }],
        palette: "palette.json",
      });
      const traversalZip = buildZip([
        { name: "manifest.json", data: traversalManifest },
        { name: "palette.json", data: JSON.stringify({ colors: ["#00000000", "#ff0000ff"] }) },
        { name: "../../escape.png", data: pixelPng },
      ]);
      const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const cases = [
        ["ZIP bomb", "zip-bomb.pxproj", hostileProject(Buffer.alloc(16 * 1024 * 1024)), /打开失败/],
        ["too many entries", "many-entries.pxproj", hostileProject(pixelPng, manyEntries), /打开失败/],
        [
          "oversized manifest",
          "huge-manifest.pxproj",
          hostileProject(pixelPng, [], "{" + " ".repeat(1200 * 1024) + "}"),
          /打开失败/,
        ],
        ["path traversal", "traversal.pxproj", traversalZip, /打开失败/],
        ["oversized PNG", "huge.png", pngWithDeclaredSize(100000, 100000), /无法导入 PNG/],
        [
          "PNG over 8 MiB",
          "big.png",
          Buffer.concat([pngSignature, Buffer.alloc(9 * 1024 * 1024)]),
          /PNG 过大/,
        ],
        ["truncated project", "truncated.pxproj", readFileSync(projectPath).subarray(0, 200), /打开失败/],
      ];

      for (const [label, name, buffer, expected] of cases) {
        const hashBefore = await page.evaluate(() => window.__pt.session().content_hash());
        const recordsBefore = (await readEditorDb(page)).projects.length;
        const errorsBefore = pageErrors.length;
        await page.evaluate(() => {
          const toast = document.querySelector("#toast");
          toast.hidden = true;
          toast.textContent = "";
        });
        const started = Date.now();
        await importEvil(page, name, buffer);
        await page.waitForFunction(
          (source) => new RegExp(source).test(document.querySelector("#toast").textContent),
          expected.source,
          { timeout: 5000 }
        );
        const elapsed = Date.now() - started;
        assert(elapsed < 5000, `${label}: rejected after ${elapsed}ms`);
        assert(
          (await page.evaluate(() => window.__pt.session().content_hash())) === hashBefore,
          `${label}: replaced the canvas`
        );
        assert(
          (await readEditorDb(page)).projects.length === recordsBefore,
          `${label}: created a local record`
        );
        assert(pageErrors.length === errorsBefore, `${label}: page error`);
      }

      // Paint in a fresh colour: the centre may already hold the previous
      // stroke's black pixels, and repainting the same colour would not change
      // the hash.
      await page.locator("#fg-color").evaluate((el) => {
        el.value = "#ff0000";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "editor stopped accepting edits after hostile imports");
    });

    await runStep("tool flyout sets brush size, shape and opacity", async () => {
      await newCanvas(page, 32, 32, "brushbar");
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#tool-popover").isVisible(), "tool flyout did not open");
      assert(await page.locator("#brush-controls").isVisible(), "brush controls missing");
      const flyout = await page.locator("#tool-popover").boundingBox();
      const tools = await page.locator("#tools").boundingBox();
      const view = await page.locator("#view").boundingBox();
      assert(flyout.x >= tools.x + tools.width - 1, "tool flyout covers the tool rail");
      assert(flyout.x + flyout.width <= 1280 + 1, "tool flyout leaves the viewport");
      const opacityBox = await page.locator("#brush-opacity").boundingBox();
      assert(
        opacityBox.x >= flyout.x - 1 && opacityBox.x + opacityBox.width <= flyout.x + flyout.width + 1,
        "brush opacity control overflows the flyout"
      );

      // A click at the artboard centre must hit doc pixel (16,16); the stage
      // centre is offset by the tool rail/layer panel safe area.
      const artCentre = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const box = document.querySelector("#view").getBoundingClientRect();
        return { x: box.left + r.x + r.w / 2, y: box.top + r.y + r.h / 2 };
      });
      await page.mouse.click(artCentre.x, artCentre.y);
      assert(await page.locator("#tool-popover").isHidden(), "canvas click kept the flyout");
      assert(
        (await samplePixel(page, 0, 16, 16)) !== 0,
        "centre click missed the document centre"
      );
      assert(
        (await samplePixel(page, 0, 16, 14)) === 0,
        "centre click landed on the wrong row"
      );
      await page.locator("#btn-undo").click();

      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "8";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="circle"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert(
        (await page.locator("#brush-size-value").textContent()) === "8",
        "brush size output did not update"
      );
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 16, 16);
      const center = await samplePixel(page, 0, 16, 16);
      assert(((center >> 24) & 0xff) === 128, `opacity not applied: ${center.toString(16)}`);
      assert((center & 0xff) === 255, "pencil color lost");
      const edge = await samplePixel(page, 0, 19, 16);
      assert(((edge >> 24) & 0xff) === 128, "circle brush is too small");
      assert(
        (await samplePixel(page, 0, 12, 12)) === 0,
        "circle brush painted a bounding-box corner"
      );

      await page.locator('[data-tool="pencil"]').click();
      await page.keyboard.press("]");
      assert(
        (await page.locator("#brush-size-value").textContent()) === "9",
        "] did not grow the brush"
      );
      await page.locator('[data-tool="eraser"]').click();
      await page.locator('[data-tool="eraser"]').click();
      assert(
        !(await page.locator("#brush-opacity").isDisabled()),
        "eraser strength should be editable"
      );
      assert(
        (await page.locator("#brush-opacity-field span").textContent()) === "强度",
        "eraser strength label missing"
      );
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickCanvasPixel(page, 16, 16);
      assert(
        (((await samplePixel(page, 0, 16, 16)) >>> 24) & 0xff) === 64,
        "eraser strength was not applied"
      );
      await page.locator("#btn-undo").click();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.querySelector("#tool-popover").hidden);
      await page.locator('[data-tool="eraser"]').click();
      const mobileFlyout = await page.locator("#tool-popover").boundingBox();
      const mobileTools = await page.locator("#tools").boundingBox();
      assert(
        mobileFlyout.x >= mobileTools.x + mobileTools.width - 1,
        "mobile tool flyout overlaps the tool rail"
      );
      assert(
        mobileFlyout.x >= 0 && mobileFlyout.x + mobileFlyout.width <= 390 + 1,
        "mobile tool flyout overflows the viewport"
      );
      await page.locator('[data-tool="fill"]').click();
      if (await page.locator("#tool-popover").isHidden()) {
        await page.locator('[data-tool="fill"]').click();
      }
      assert(await page.locator("#fill-controls").isVisible(), "fill controls missing");
      assert(await page.locator("#brush-controls").isHidden(), "fill kept brush controls");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#brush-controls").isVisible(), "brush controls missing");
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("tool flyouts share one gutter and label every control", async () => {
      await newCanvas(page, 64, 64, "tool-flyout-rows");
      for (const tool of ["pencil", "fill", "eyedropper", "select", "select-wand"]) {
        await openTool(page, tool);
        if (await page.locator("#tool-popover").isHidden()) {
          await page.locator(`[data-tool="${tool}"]`).click();
        }
        const layout = await page.evaluate(() => {
          const pop = document.querySelector("#tool-popover");
          const visible = (el) => el.offsetParent !== null;
          const rows = [...pop.querySelectorAll(".context-row")].filter(visible);
          const labelledSegs = [
            ...pop.querySelectorAll("[data-symmetry], [data-select-mode]"),
          ].filter(visible);
          return {
            rows: rows.length,
            labels: rows.map((row) => row.querySelector(".context-row-head > span")?.textContent?.trim()
              || row.querySelector(".context-action")?.textContent?.replace(/\s+/g, " ").trim() || ""),
            sliders: rows.map((row) => row.querySelector('input[type="range"]')?.getBoundingClientRect().width || 0),
            segs: labelledSegs.map((button) => ({
              text: button.textContent.trim(),
              icon: Boolean(button.querySelector("svg")),
            })),
            actions: [...pop.querySelectorAll(".icon-action")].filter(visible).map((button) => button.textContent.trim()),
            fit: pop.scrollWidth <= pop.clientWidth + 1,
          };
        });
        assert(layout.rows > 0, `${tool} has no option rows`);
        assert(layout.labels.every(Boolean), `${tool} has an unlabeled row`);
        assert(layout.sliders.every((width) => width === 0 || width >= 130),
          `${tool} slider is narrower than 130px: ${JSON.stringify(layout.sliders)}`);
        assert(layout.segs.every((seg) => seg.text && seg.icon),
          `${tool} segment lacks icon+text: ${JSON.stringify(layout.segs)}`);
        if (tool === "select" || tool === "select-wand") {
          assert(layout.actions.length === 9 && layout.actions.every(Boolean),
            `${tool} transform actions lack visible labels`);
        }
        assert(layout.fit, `${tool} flyout has horizontal overflow`);
        await page.keyboard.press("Escape");
      }
    });

    await runStep("narrow tool popovers fit and tags stay reachable", async () => {
      await newCanvas(page, 64, 64, "popover-fit");
      const openTool = async (tool) => {
        const button = page.locator(`[data-tool="${tool}"]`);
        await button.click();
        if (await page.locator("#tool-popover").isHidden()) await button.click();
      };
      const measurePopover = () => page.evaluate(() => {
        const pop = document.querySelector("#tool-popover");
        const box = pop.getBoundingClientRect();
        const overflow = [...pop.querySelectorAll("*")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return (r.width || r.height) && (r.right > box.right - 1 || r.left < box.left - 1);
          })
          .map((el) => `${el.tagName}.${el.className}:${(el.textContent || "").trim().slice(0, 12)}`);
        return {
          scroll: pop.scrollWidth,
          client: pop.clientWidth,
          overflow,
          icons: pop.querySelectorAll(".icon-action").length,
        };
      });

      await page.setViewportSize({ width: 390, height: 844 });
      for (const tool of ["pencil", "fill", "select"]) {
        await openTool(tool);
        const fit = await measurePopover();
        assert(fit.scroll <= fit.client + 1, `${tool} popover overflows at 390px`);
        assert(fit.overflow.length === 0, `${tool} popover clips ${fit.overflow.join(", ")}`);
        if (tool === "select") {
          assert(fit.icons === 9, `select transform icons = ${fit.icons}`);
        }
      }
      await page.keyboard.press("Escape");

      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#tag-add").click();
      assert(await page.locator("#tag-dialog").isVisible(), "portrait tag add did not open the dialog");
      await page.locator("#tag-cancel").click();
      await page.evaluate(() => window.__setTimelineOpen(false));

      await page.setViewportSize({ width: 844, height: 390 });
      await openTool("select");
      const landscape = await measurePopover();
      assert(landscape.scroll <= landscape.client + 1, "select popover overflows at 844×390");
      assert(landscape.overflow.length === 0, `landscape select clips ${landscape.overflow.join(", ")}`);
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("touch long-press picks colour without committing a stroke", async () => {
      await newCanvas(page, 8, 8, "long-press");
      await page.locator('[data-tool="pencil"]').click();
      if (await page.locator("#tool-popover").isVisible()) await page.keyboard.press("Escape");
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 2, 2);
      await setForegroundHex(page, "#000000");
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const point = await pointForPixel(page, 2, 2);
      await page.evaluate(({ x, y }) => {
        const view = document.querySelector("#view");
        view.dispatchEvent(new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 91,
          pointerType: "touch",
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }));
      }, point);
      await page.waitForTimeout(650);
      await page.evaluate(({ x, y }) => {
        document.querySelector("#view").dispatchEvent(new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 91,
          pointerType: "touch",
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }));
      }, point);
      const fg = await page.evaluate(() => window.__pt.ui.fg);
      assert(fg[0] === 255 && fg[1] === 0 && fg[2] === 0, `long-press picked ${fg}`);
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "long-press left a stroke in the document"
      );
    });

    await runStep("keyboard and icon labels cover the shell", async () => {
      await page.keyboard.press("Control+Shift+p");
      assert(await page.locator("#command-palette").isVisible(), "keyboard did not open commands");
      await page.keyboard.press("Escape");
      assert(await page.locator("#command-palette").isHidden(), "Escape did not close commands");
      const unlabeled = await page.evaluate(() =>
        [...document.querySelectorAll("button")]
          .filter((button) => {
            if (button.getAttribute("aria-label")) return false;
            if (button.querySelector("img, svg") && !button.textContent.trim()) return true;
            return false;
          })
          .map((button) => button.id || button.className || button.outerHTML.slice(0, 40))
      );
      assert(unlabeled.length === 0, `icon buttons without labels: ${unlabeled.join(", ")}`);
      const focusable = await page.evaluate(() => {
        const elements = [...document.querySelectorAll("button, [tabindex='0'], input, select")];
        return elements.filter((el) => !el.disabled && el.getClientRects().length > 0).length;
      });
      assert(focusable > 20, `too few focusable controls: ${focusable}`);
    });

    await runStep("settings viewport is fixed and hand mode mirrors the shell", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const sizes = [];
      for (const cat of ["appearance", "sync", "storage", "editor", "about"]) {
        await page.evaluate((c) => window.__openSettings(c), cat);
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(80);
        sizes.push(await page.locator("#settings-shell").boundingBox());
      }
      const first = sizes[0];
      assert(
        sizes.every((box) => Math.abs(box.width - first.width) < 1 && Math.abs(box.height - first.height) < 1),
        `settings resized between categories: ${sizes.map((b) => `${Math.round(b.width)}x${Math.round(b.height)}`).join(", ")}`
      );
      assert(
        Math.abs(first.width - 980) < 2 && Math.abs(first.height - 640) < 2,
        `settings viewport is ${Math.round(first.width)}x${Math.round(first.height)}, expected 980x640`
      );

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.locator('button[data-hand="left"]').click();
      await page.waitForTimeout(120);
      const hand = await page.evaluate(() => ({
        hand: document.documentElement.dataset.hand,
        rail: document.documentElement.dataset.rail,
        pressed: document.querySelector('button[data-hand="left"]').getAttribute("aria-pressed"),
      }));
      assert(hand.hand === "left" && hand.rail === "right" && hand.pressed === "true",
        `left-hand switch did not apply: ${JSON.stringify(hand)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(250);
      const mirrored = await page.evaluate(() => {
        const tools = document.querySelector("#tools").getBoundingClientRect();
        const panels = document.querySelector("#panels").getBoundingClientRect();
        return { toolsOnRight: tools.left > innerWidth / 2, panelsOnLeft: panels.left < innerWidth / 2 };
      });
      assert(mirrored.toolsOnRight && mirrored.panelsOnLeft,
        `left-hand did not mirror the shell: ${JSON.stringify(mirrored)}`);

      await page.locator('[data-tool="pencil"]').click();
      await page.waitForTimeout(120);
      const popover = await page.evaluate(() => {
        const el = document.querySelector("#tool-popover");
        if (!el || el.hidden) return null;
        const box = el.getBoundingClientRect();
        return { left: box.left, right: box.right, width: innerWidth };
      });
      assert(popover && popover.left >= 0 && popover.right <= popover.width,
        `left-hand tool popover overflows: ${JSON.stringify(popover)}`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(120);

      // Put the shell back so later checks run right-handed.
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.locator('button[data-hand="right"]').click();
      await page.locator("#settings-close").click();
      await page.waitForTimeout(200);
      assert((await page.evaluate(() => document.documentElement.dataset.rail)) === "left",
        "right hand did not restore the rail");
    });

    await runStep("canvas adjustment fits without a scrollbar and closes from the header", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await newCanvas(page, 32, 32, "canvas-dialog-fit");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.waitForSelector("#canvas-dialog:not([hidden])");
      const fit = await page.evaluate(() => {
        const shell = document.querySelector("#canvas-dialog .dialog.canvas-shell");
        const rect = shell.getBoundingClientRect();
        return {
          scroll: shell.scrollHeight - shell.clientHeight,
          bottom: rect.bottom,
          view: innerHeight,
          scrollbar: getComputedStyle(shell).scrollbarWidth,
          title: document.querySelector("#canvas-title").textContent,
        };
      });
      assert(fit.title === "画布调整", `canvas dialog title: ${fit.title}`);
      assert(fit.scroll <= 1, `canvas dialog scrolls at 390 by ${fit.scroll}px`);
      assert(fit.bottom <= fit.view, `canvas dialog bottom ${fit.bottom}/${fit.view}`);
      assert(fit.scrollbar === "none", `canvas dialog exposes a scrollbar: ${fit.scrollbar}`);
      await page.locator("#canvas-cancel").click();
      assert(await page.locator("#canvas-dialog").isHidden(), "header close did not exit the canvas dialog");
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("new documents show the checker and the background setting applies now", async () => {
      await newCanvas(page, 16, 16, "canvas-bg-setting");
      const bg = () => page.evaluate(() => window.__pt.session().background_color());
      assert((await bg()) === 0, "new document did not default to a transparent canvas");
      const display = () => page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const cell = Math.max(6, zoom * 4);
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const y = Math.floor((rect.y + zoom * 0.5) * dpr);
        const at = (x) => [...ctx.getImageData(Math.floor(x * dpr), y, 1, 1).data];
        return { a: at(rect.x + zoom * 0.5), b: at(rect.x + cell * 1.5 + zoom * 0.5) };
      });
      const checker = await display();
      assert(checker.a.join(",") !== checker.b.join(","),
        `canvas did not paint the checker: ${JSON.stringify(checker)}`);

      await page.evaluate(() => window.__openSettings("editor"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      assert(await page.locator('[data-new-bg="transparent"]').getAttribute("aria-pressed") === "true",
        "settings did not reflect the transparent default");
      await page.locator('[data-new-bg="white"]').click();
      await page.waitForTimeout(250);
      assert((await bg()) === 0xffffffff, "white choice did not apply to the current canvas");
      const white = await display();
      assert(white.a.join(",") === white.b.join(",") && white.a[0] === 255,
        `white canvas still shows the checker: ${JSON.stringify(white)}`);
      await page.locator('[data-new-bg="transparent"]').click();
      await page.waitForTimeout(250);
      assert((await bg()) === 0, "transparent choice did not apply to the current canvas");
      const again = await display();
      assert(again.a.join(",") !== again.b.join(","),
        `checker did not return after choosing transparent: ${JSON.stringify(again)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });

    await runStep("high zoom checkerboard stays aligned to canvas pixels across pan", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 512, 512, "checker-zoom");
      const previousGrid = await page.evaluate(() => window.__pt.ui.grid);
      const previousZoom = await page.evaluate(() => window.__pt.ui.zoom);
      const probe = (originX, originY) => page.evaluate(({ originX, originY }) => {
        const session = window.__pt.session();
        const ui = window.__pt.ui;
        const view = document.querySelector("#view");
        ui.zoom = 5;
        ui.grid = false;
        const w = session.canvas_width() * ui.zoom;
        const h = session.canvas_height() * ui.zoom;
        ui.panX = originX - (view.clientWidth - w) / 2;
        ui.panY = originY - (view.clientHeight - h) / 2;
        window.__pt.refreshCanvas();
        const r = window.__pt.canvasRect();
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const cell = ui.zoom * 4;
        const sample = (dx, dy) => {
          const x = Math.floor((r.x + dx) * dpr);
          const y = Math.floor((r.y + dy) * dpr);
          return [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join(",");
        };
        const cellInk = (col, row) => {
          const x = Math.floor((r.x + col * cell + 2) * dpr);
          const y = Math.floor((r.y + row * cell + 2) * dpr);
          return [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join(",");
        };
        const edgeCross = (() => {
          // Walk one pixel row across the first vertical boundary; every
          // pixel must equal one of the two cell colors (no blended gradient).
          const y = Math.floor((r.y + 2) * dpr);
          const x0 = Math.floor((r.x + cell - 3) * dpr);
          const x1 = Math.ceil((r.x + cell + 3) * dpr);
          const row = [...ctx.getImageData(x0, y, Math.max(1, x1 - x0), 1).data];
          const a = cellInk(0, 0);
          const b = cellInk(1, 0);
          for (let i = 0; i < row.length; i += 4) {
            const px = [row[i], row[i + 1], row[i + 2]].join(",");
            if (px !== a && px !== b) return false;
          }
          return a !== b;
        })();
        return {
          bg: session.background_color(),
          a1: sample(2, 2),
          a2: sample(cell - 3, 2),
          b1: sample(cell + 2, 2),
          b2: sample(cell * 2 - 3, 2),
          rowB: sample(2, cell + 2),
          pairPx: sample(cell + 1, 2),
          edgeCross,
        };
      }, { originX, originY });
      const one = await probe(60, 20);
      assert(one.bg === 0, `checker regression canvas is not transparent: ${one.bg}`);
      assert(one.a1 === one.a2, `checker cell 0 is not uniform across 4 canvas px: ${JSON.stringify(one)}`);
      assert(one.b1 === one.b2, `checker cell 1 is not uniform across 4 canvas px: ${JSON.stringify(one)}`);
      assert(one.a1 !== one.b1, `checker cells did not alternate: ${JSON.stringify(one)}`);
      assert(one.rowB === one.b1, `checker rows did not alternate: ${JSON.stringify(one)}`);
      // Every pixel across the cell boundary must be one of the two cell
      // colors; a smoothed/scaled pattern blends them into a third color.
      assert(one.pairPx === one.b1 && one.edgeCross,
        `checker cell boundary is not a hard edge (smooth scaling): ${JSON.stringify(one)}`);
      const two = await probe(67, 23);
      assert(two.a1 === one.a1 && two.b1 === one.b1,
        `checker did not stay anchored to the canvas after pan: ${JSON.stringify([one, two])}`);
      assert(two.a1 === two.a2 && two.b1 === two.b2 && two.rowB === one.rowB,
        `checker lost 4 canvas-pixel alignment after pan: ${JSON.stringify(two)}`);
      await page.evaluate(({ grid, zoom }) => { window.__pt.ui.grid = grid; window.__pt.ui.zoom = zoom; window.__pt.refreshCanvas(); }, { grid: previousGrid, zoom: previousZoom });
    });

    await runStep("theme modes switch, persist and follow the system", async () => {
      // An empty document makes the checkerboard visible if the background is
      // transparent; the canvas edge also changes with the theme, so sample a
      // short strip across the border instead of a single background pixel.
      await newCanvas(page, 16, 16, "theme-canvas");
      const canvasEdge = () => page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const x = Math.max(0, Math.floor(rect.x * dpr) - 1);
        const y = Math.max(0, Math.min(view.height - 1, Math.floor((rect.y + rect.h / 2) * dpr)));
        const width = Math.max(2, Math.round(3 * dpr));
        return [...ctx.getImageData(x, y, width, 1).data];
      });
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.evaluate(() => {
        window.__systemBarCalls = [];
        window.dotweaveSystemBars = { setDark: (dark) => window.__systemBarCalls.push(dark) };
      });
      const structure = await page.evaluate(() => ({
        fixed: [...document.querySelectorAll("#settings-dialog .settings-theme [data-theme-choice]")]
          .map((button) => button.dataset.themeChoice),
        fixedDeletes: document.querySelectorAll("#settings-dialog .settings-theme .custom-theme-icon").length,
        deletable: [...document.querySelectorAll("#custom-theme-list .custom-theme-row")]
          .map((row) => row.dataset.themeId),
        hcDelete: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger')),
      }));
      assert(JSON.stringify(structure.fixed) === JSON.stringify(["system", "dark", "light"]),
        `fixed themes must be system/dark/light: ${JSON.stringify(structure.fixed)}`);
      assert(structure.fixedDeletes === 0, "fixed themes must not expose a delete action");
      assert(structure.deletable.includes("hc") && structure.hcDelete,
        `high contrast is missing from the deletable list: ${JSON.stringify(structure)}`);
      const chooseTheme = async (mode) => {
        const fixed = page.locator(`[data-theme-choice="${mode}"]`);
        if (await fixed.count()) await fixed.click();
        else await page.locator(`.custom-theme-row[data-theme-id="${mode}"] .custom-theme-apply`).click();
      };
      const darkEdge = await canvasEdge();
      await page.evaluate(() => {
        window.__themeSwitchGuard = 0;
        new MutationObserver(() => {
          if (document.documentElement.dataset.themeSwitching !== undefined) window.__themeSwitchGuard += 1;
        }).observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme-switching"],
        });
      });
      let lightEdge = null;
      for (const mode of ["light", "hc", "dark"]) {
        await chooseTheme(mode);
        await page.waitForTimeout(120);
        if (mode === "light") lightEdge = await canvasEdge();
        const state = await page.evaluate(() => ({
          theme: document.documentElement.dataset.theme,
          saved: localStorage.getItem("pixeltool:theme"),
        }));
        assert(state.theme === mode && state.saved === mode, `theme ${mode} did not apply: ${JSON.stringify(state)}`);
      }
      assert(lightEdge && darkEdge.join(",") !== lightEdge.join(","),
        `canvas edge did not repaint on theme switch: ${darkEdge.join(",")} -> ${lightEdge?.join(",")}`);
      assert(await page.evaluate(() => window.__themeSwitchGuard > 0),
        "theme switch did not disable colour transitions");
      assert(await page.evaluate(() => document.documentElement.dataset.themeSwitching === undefined),
        "theme switch guard was left behind");
      const grid = await page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const y = Math.floor((rect.y + zoom * 0.5) * dpr);
        const at = (x) => [...ctx.getImageData(Math.floor(x * dpr), y, 1, 1).data];
        return { line: at(rect.x + zoom), cell: at(rect.x + zoom * 0.5) };
      });
      assert(Math.abs(grid.line[0] - grid.cell[0]) >= 12,
        `pixel grid is invisible on a white canvas in the dark theme: ${JSON.stringify(grid)}`);
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(before === after, "theme switch changed the document hash");
      assert((await page.locator("#settings-dialog").isVisible()), "settings closed during theme switch");

      await page.emulateMedia({ colorScheme: "light" });
      await page.locator('[data-theme-choice="system"]').click();
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "light",
        "system mode did not follow light scheme");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "dark",
        "system mode did not follow dark scheme");

      await page.emulateMedia({ contrast: "more" });
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "system mode did not follow high contrast");
      await page.emulateMedia({ contrast: "no-preference" });

      await page.locator('[data-theme-choice="dark"]').click();
      await page.waitForTimeout(150);
      const barCalls = await page.evaluate(() => window.__systemBarCalls);
      assert(barCalls[0] === false && barCalls.includes(true) && barCalls.at(-1) === true,
        `system bar bridge did not follow theme brightness: ${JSON.stringify(barCalls)}`);
      assert(barCalls.length === 8, `unexpected system bar sync count: ${JSON.stringify(barCalls)}`);

      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });

    await runStep("theme editor duplicates, validates, imports and deletes", async () => {
      const customRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
        id: row.dataset.themeId,
        name: row.querySelector("b")?.textContent,
        meta: row.querySelector("small")?.textContent,
        detail: row.querySelector(".theme-copy")?.title || "",
        on: row.classList.contains("on"),
      })));
      const builtinRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row.builtin-theme-row")]
        .map((row) => row.dataset.themeId));
      const idbThemes = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const setHex = async (token, value) => {
        await page.locator(`.te-row[data-token="${token}"] .te-hex`).fill(value);
        await page.waitForTimeout(70);
      };
      const openAppearance = async () => {
        await page.evaluate(() => window.__openSettings("appearance"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(180);
      };
      const docHash = () => page.evaluate(() => window.__pt.session().content_hash());

      const before = await docHash();
      await openAppearance();
      await page.locator('[data-theme-choice="dark"]').click();
      await page.waitForTimeout(100);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      const opened = await page.evaluate(() => ({
        title: document.querySelector("#settings-title")?.textContent,
        simple: document.querySelectorAll("#te-simple .te-row[data-token]").length,
        advanced: document.querySelectorAll("#te-advanced .te-row[data-token]").length,
        materials: document.querySelectorAll("#te-advanced .te-row[data-option]").length,
      }));
      assert(opened.title === "编辑主题", `editor title is ${opened.title}`);
      assert(opened.simple === 26 && opened.advanced === 10 && opened.materials === 3,
        `editor token counts ${JSON.stringify(opened)}`);

      await page.locator("#te-name").fill("E2E 主题");
      await setHex("surface-desk", "#101820");
      await setHex("surface-panel", "#202830");
      await setHex("brand-fill", "#0055AA");
      await setHex("brand-text", "#8CC8FF");
      await setHex("status-danger-text", "#FF9A90");
      await page.waitForTimeout(180);
      const edited = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
        bad: document.querySelectorAll("#te-contrast .te-ratio.bad").length,
        ratios: document.querySelectorAll("#te-contrast .te-ratio").length,
      }));
      assert(edited.mode === "custom:preview", `editor is not previewing: ${edited.mode}`);
      assert(edited.desk === "#101820", `preview desk is ${edited.desk}`);
      assert(edited.bad === 0 && edited.ratios === 8, `contrast rows: ${JSON.stringify(edited)}`);
      assert((await docHash()) === before, "theme editing changed the document hash");

      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const saved = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        id: document.documentElement.dataset.themeId,
        stored: localStorage.getItem("pixeltool:theme"),
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(saved.mode.startsWith("custom:") && saved.stored === saved.mode, `custom mode not persisted: ${JSON.stringify(saved)}`);
      assert(saved.theme === "dark" && saved.desk === "#101820", `custom theme not applied: ${JSON.stringify(saved)}`);
      const savedRows = await customRows();
      assert(savedRows.length === 1 && savedRows[0].name === "E2E 主题" && savedRows[0].on,
        `custom row missing: ${JSON.stringify(savedRows)}`);
      assert(savedRows[0].meta === "深色 · 本地自定义",
        `local theme metadata fallback wrong: ${savedRows[0].meta}`);
      const savedDb = (await idbThemes()).find((theme) => theme.name === "E2E 主题");
      assert(savedDb && Object.keys(savedDb.colors).length === 36 && savedDb.builtin === false,
        `IDB theme shape: ${JSON.stringify(savedDb && { colors: Object.keys(savedDb.colors).length, builtin: savedDb.builtin })}`);
      assert((await docHash()) === before, "saving a theme changed the document hash");

      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.name === "E2E 主题" && exported.base === "dark" && exported.builtin === false,
        `exported theme header: ${JSON.stringify({ name: exported.name, base: exported.base, builtin: exported.builtin })}`);
      assert(Object.keys(exported.colors).length === 36 && exported.schemaVersion === 1,
        `exported theme shape: ${JSON.stringify({ colors: Object.keys(exported.colors).length, schema: exported.schemaVersion })}`);

      // "另存" duplicates the open draft under a new id and keeps editing the
      // copy; the original stays in the list.
      await page.locator("#te-copy").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已另存为"));
      await page.waitForTimeout(250);
      const copied = await page.evaluate(() => ({
        name: document.querySelector("#te-name")?.value,
        mode: document.documentElement.dataset.themeMode,
        rows: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
          name: row.querySelector("b")?.textContent,
          on: row.classList.contains("on"),
        })),
      }));
      assert(copied.name === "E2E 主题 副本" && copied.rows.length === 2,
        `save-as did not create a copy: ${JSON.stringify(copied)}`);
      assert(copied.rows.some((row) => row.name === "E2E 主题 副本" && row.on),
        `save-as did not switch to the copy: ${JSON.stringify(copied.rows)}`);
      assert(copied.mode.startsWith("custom:"), `save-as did not apply the copy: ${copied.mode}`);

      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);
      // The copy is active; remove it from the list, then re-apply the original.
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(300);
      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-apply").first().click();
      await page.waitForTimeout(250);
      const afterCopy = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        rows: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
          name: row.querySelector("b")?.textContent,
          on: row.classList.contains("on"),
        })),
      }));
      assert(afterCopy.rows.length === 1 && afterCopy.rows[0].name === "E2E 主题" && afterCopy.rows[0].on,
        `copy cleanup/re-apply failed: ${JSON.stringify(afterCopy)}`);

      const importedTheme = {
        ...exported,
        id: "custom-imported-test",
        name: "导入副本",
        description: "导入副本的描述",
        author: { name: "Dotweave", url: "https://github.com/phonedu" },
        license: "MPL-2.0",
        version: "1.0.0",
        updatedAt: "2026-12-01",
        tags: ["e2e", "local"],
        "x-future": { keep: true },
        options: { ...exported.options, "x-option": 7 },
      };
      const importFile = async (name, data) => {
        await page.locator("#theme-file-input").setInputFiles({
          name,
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(data)),
        });
      };
      await importFile("imported-theme.json", importedTheme);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已导入"));
      const importedRows = await customRows();
      assert(importedRows.length === 2 && importedRows.some((row) => row.name === "导入副本" && row.on),
        `imported theme not applied: ${JSON.stringify(importedRows)}`);
      const importedRow = importedRows.find((row) => row.name === "导入副本");
      assert(importedRow.meta === "深色 · Dotweave · v1.0.0",
        `imported metadata not shown: ${JSON.stringify(importedRow)}`);
      assert(importedRow.detail.includes("导入副本的描述") && importedRow.detail.includes("标签：e2e、local")
        && importedRow.detail.includes("许可：MPL-2.0") && importedRow.detail.includes("更新：2026-12-01"),
        `imported detail metadata missing: ${importedRow.detail}`);
      const importedDb = (await idbThemes()).find((theme) => theme.name === "导入副本");
      assert(importedDb && importedDb["x-future"]?.keep === true && importedDb.options?.["x-option"] === 7,
        "import dropped unknown theme fields");
      assert(importedDb.author?.name === "Dotweave" && importedDb.version === "1.0.0"
        && importedDb.license === "MPL-2.0" && importedDb.updatedAt === "2026-12-01",
        "import dropped theme metadata");
      assert(importedDb.id.startsWith("custom-") && importedDb.id !== "custom-imported-test",
        `custom-* export should import as a new local copy: ${importedDb.id}`);

      const countBeforeInvalid = (await customRows()).length;
      const invalid = JSON.parse(JSON.stringify(importedTheme));
      invalid.name = "坏主题";
      delete invalid.colors["text-primary"];
      await importFile("invalid.json", invalid);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("缺少或非法的颜色"));
      assert((await customRows()).length === countBeforeInvalid, "invalid theme was imported");
      assert((await idbThemes()).every((theme) => theme.name !== "坏主题"), "invalid theme reached IDB");

      const low = JSON.parse(JSON.stringify(importedTheme));
      low.name = "低对比";
      for (const key of ["text-primary", "text-secondary", "text-tertiary", "brand-text", "status-danger-text"]) {
        low.colors[key] = "#888888";
      }
      low.colors["surface-desk"] = "#777777";
      low.colors["surface-panel"] = "#888888";
      low.colors["brand-fill"] = "#888888";
      low.colors["on-brand"] = "#999999";
      await importFile("low.json", low);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("对比度不足"));
      assert((await customRows()).length === countBeforeInvalid, "low-contrast theme was imported");

      // A fresh tab must paint the custom theme from the inline cache before
      // the modules load .
      const head = await context.newPage();
      await head.goto(`${base}/?debug=1`, { waitUntil: "domcontentloaded" });
      const early = await head.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        id: document.documentElement.dataset.themeId,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      await head.close();
      assert(early.mode.startsWith("custom:") && early.theme === "dark" && early.desk === "#101820",
        `anti-flash cache missing: ${JSON.stringify(early)}`);

      await page.reload();
      await waitSession(page);
      const reloaded = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(reloaded.mode.startsWith("custom:") && reloaded.desk === "#101820",
        `custom theme did not survive reload: ${JSON.stringify(reloaded)}`);

      // Mobile editor: full-screen push page, no horizontal overflow, and a
      // rotation back to desktop keeps the editor visible.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      await openAppearance();
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.waitForTimeout(300);
      const mobile = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const preview = document.querySelector("#te-preview")?.getBoundingClientRect();
        const contrast = document.querySelector("#te-contrast")?.getBoundingClientRect();
        return {
          overflow: content.scrollWidth - content.clientWidth,
          stacked: preview && contrast ? contrast.top >= preview.bottom - 1 : null,
          back: !document.querySelector("#settings-back").hidden,
          title: document.querySelector("#settings-title")?.textContent,
        };
      });
      assert(mobile.overflow <= 0, `mobile editor overflows by ${mobile.overflow}`);
      assert(mobile.stacked === true && mobile.back && mobile.title === "编辑主题",
        `mobile editor layout: ${JSON.stringify(mobile)}`);

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(300);
      const rotated = await page.evaluate(() => ({
        title: document.querySelector("#settings-title")?.textContent,
        editor: document.querySelector("#theme-editor")?.getBoundingClientRect().width || 0,
        panel: document.querySelector('[data-settings-panel="theme-editor"]')?.classList.contains("on"),
      }));
      assert(rotated.title === "编辑主题" && rotated.editor > 0 && rotated.panel,
        `editor lost after rotation: ${JSON.stringify(rotated)}`);

      await page.locator("#te-delete").click();
      await page.waitForTimeout(80);
      assert((await page.locator("#te-delete").textContent()) === "确认删除", "delete was not armed");
      await page.locator("#te-delete").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const afterDeleteActive = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(afterDeleteActive.mode === "dark" && afterDeleteActive.stored === "dark" && afterDeleteActive.desk === "#17171A",
        `deleting the active theme did not fall back: ${JSON.stringify(afterDeleteActive)}`);

      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-icon.danger").first().click();
      await page.waitForTimeout(80);
      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-icon.danger").first().click();
      await page.waitForTimeout(300);
      const afterDeleteAll = await page.evaluate(() => ({
        rows: document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)").length,
        builtin: [...document.querySelectorAll("#custom-theme-list .custom-theme-row.builtin-theme-row")].map((row) => row.dataset.themeId),
        empty: Boolean(document.querySelector(".custom-theme-empty")),
        mode: document.documentElement.dataset.themeMode,
      }));
      assert(afterDeleteAll.rows === 0 && afterDeleteAll.mode === "dark"
        && JSON.stringify(afterDeleteAll.builtin) === JSON.stringify(["hc"]) && !afterDeleteAll.empty,
        `custom themes not cleaned up: ${JSON.stringify(afterDeleteAll)}`);
      assert((await docHash()) === before, "theme deletion changed the document hash");

      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });

    await runStep("deletable themes, repo metadata and high-contrast fallback", async () => {
      const importTheme = async (name, data) => {
        await page.locator("#theme-file-input").setInputFiles({
          name,
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(data)),
        });
      };
      const openAppearance = async () => {
        await page.evaluate(() => window.__openSettings("appearance"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(180);
      };
      const customRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
        id: row.dataset.themeId,
        name: row.querySelector("b")?.textContent,
        meta: row.querySelector("small")?.textContent,
        on: row.classList.contains("on"),
      })));
      const idbThemeById = (id) => page.evaluate(({ version, id }) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve((all.result || []).filter((theme) => theme.id === id));
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), { version: DB_VERSION, id });

      await openAppearance();
      // A repository-style theme keeps its stable slug id and updates in place.
      const slugTheme = async (name, version) => {
        const raw = await page.evaluate(() => {
          const style = getComputedStyle(document.documentElement);
          const colors = {};
          for (const name of [
            "surface-desk", "surface-chrome", "surface-panel", "surface-menu", "surface-status",
            "text-primary", "text-secondary", "text-tertiary", "text-disabled", "on-brand",
            "line-hairline", "line-soft", "focus", "brand", "brand-fill", "brand-text",
            "status-success", "status-warning", "status-danger", "status-danger-fill",
            "status-danger-text", "status-info", "state-hover", "state-active", "state-selected",
            "state-disabled",
          ]) colors[name] = style.getPropertyValue(`--${name}`).trim();
          return colors;
        });
        return {
          schemaVersion: 1,
          id: "paper-ink",
          name,
          base: "dark",
          colors: raw,
          options: {},
          description: "纸墨测试主题",
          author: { name: "Dotweave" },
          license: "MPL-2.0",
          version,
          tags: ["paper"],
        };
      };
      await importTheme("paper-ink.json", await slugTheme("纸墨", "1.0.0"));
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已导入"));
      let rowsNow = await customRows();
      assert(rowsNow.length === 1 && rowsNow[0].id === "paper-ink" && rowsNow[0].on
        && rowsNow[0].meta === "深色 · Dotweave · v1.0.0",
        `repo theme import wrong: ${JSON.stringify(rowsNow)}`);
      assert((await page.evaluate(() => document.documentElement.dataset.themeMode)) === "custom:paper-ink",
        "repo theme did not apply");
      await importTheme("paper-ink.json", await slugTheme("纸墨 更新", "1.1.0"));
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已更新"));
      rowsNow = await customRows();
      assert(rowsNow.length === 1 && rowsNow[0].name === "纸墨 更新"
        && rowsNow[0].meta === "深色 · Dotweave · v1.1.0",
        `repo theme upgrade did not update in place: ${JSON.stringify(rowsNow)}`);
      const stored = await idbThemeById("paper-ink");
      assert(stored.length === 1 && stored[0].version === "1.1.0" && stored[0].author?.name === "Dotweave",
        `repo theme idb state wrong: ${JSON.stringify(stored)}`);

      // Deleting the active repo theme falls back to dark.
      await page.locator('.custom-theme-row[data-theme-id="paper-ink"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="paper-ink"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(300);
      const afterRepoDelete = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        custom: document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)").length,
      }));
      assert(afterRepoDelete.mode === "dark" && afterRepoDelete.theme === "dark"
        && afterRepoDelete.stored === "dark" && afterRepoDelete.custom === 0,
        `deleting the active repo theme did not fall back: ${JSON.stringify(afterRepoDelete)}`);

      // Deleting hc while active falls back to dark and removes its row.
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-apply').click();
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "high contrast could not be selected");
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(250);
      const afterHcDelete = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
        hcRow: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"]')),
        fixed: [...document.querySelectorAll("#settings-dialog .settings-theme [data-theme-choice]")]
          .map((button) => button.dataset.themeChoice),
      }));
      assert(afterHcDelete.mode === "dark" && afterHcDelete.theme === "dark"
        && afterHcDelete.stored === "dark" && afterHcDelete.hcDeleted === "true" && !afterHcDelete.hcRow,
        `deleting active hc did not fall back cleanly: ${JSON.stringify(afterHcDelete)}`);
      assert(JSON.stringify(afterHcDelete.fixed) === JSON.stringify(["system", "dark", "light"]),
        "fixed themes changed after deleting hc");

      // Restore the deleted flag only to exercise the system fallback path.
      await page.evaluate(() => localStorage.removeItem("pixeltool:themeHcDeleted"));
      await page.reload();
      await waitSession(page);
      await openAppearance();
      await page.emulateMedia({ colorScheme: "light", contrast: "more" });
      await page.locator('[data-theme-choice="system"]').click();
      await page.waitForTimeout(150);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "system mode did not resolve to hc before deletion");
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(250);
      const systemFallback = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
        hcRow: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"]')),
        empty: document.querySelector(".custom-theme-empty")?.textContent || "",
      }));
      assert(systemFallback.mode === "system" && systemFallback.theme === "light"
        && systemFallback.stored === "system" && systemFallback.hcDeleted === "true" && !systemFallback.hcRow,
        `system did not fall back to light after deleting hc: ${JSON.stringify(systemFallback)}`);
      assert(systemFallback.empty.includes("还没有可删除的主题"),
        `deletable list empty state missing: ${JSON.stringify(systemFallback.empty)}`);
      await page.emulateMedia({ colorScheme: "dark", contrast: "more" });
      await page.waitForTimeout(150);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "dark",
        "system did not fall back to dark after deleting hc");
      await page.emulateMedia({ colorScheme: "light", contrast: "more" });
      await page.reload();
      await waitSession(page);
      const persisted = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
      }));
      assert(persisted.mode === "system" && persisted.theme === "light" && persisted.hcDeleted === "true",
        `deleted hc state did not survive reload: ${JSON.stringify(persisted)}`);
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });

      // 390 layout: fixed rows + deletable list have no horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await openAppearance();
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const list = document.querySelector("#custom-theme-list");
        const fixed = document.querySelector(".settings-theme");
        const overflow = (el) => el.scrollWidth - el.clientWidth;
        return {
          content: overflow(content),
          list: overflow(list),
          fixed: overflow(fixed),
          dialog: document.querySelector("#settings-dialog").scrollWidth - innerWidth,
        };
      });
      assert(phone.content <= 1 && phone.list <= 1 && phone.fixed <= 1 && phone.dialog <= 1,
        `390 appearance overflows horizontally: ${JSON.stringify(phone)}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);

      // Restore defaults so later background steps start from a clean theme.
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:themeHcDeleted");
        localStorage.removeItem("pixeltool:themeCache");
        localStorage.setItem("pixeltool:theme", "dark");
      });
      await page.reload();
      await waitSession(page);
    });

    await runStep("theme repository fetches by default and installs or updates themes", async () => {
      const PREVIEW_PNG = makeTestPng(512, 320);
      const XSS_DESCRIPTION = "<img src=x onerror=window.__xss=1>";
      const tokenNames = [
        "surface-desk", "surface-chrome", "surface-panel", "surface-menu", "surface-status",
        "text-primary", "text-secondary", "text-tertiary", "text-disabled", "on-brand",
        "line-hairline", "line-soft", "focus", "brand", "brand-fill", "brand-text",
        "status-success", "status-warning", "status-danger", "status-danger-fill",
        "status-danger-text", "status-info", "state-hover", "state-active", "state-selected",
        "state-disabled", "checker-a", "checker-b", "canvas-grid", "canvas-edge",
        "select-ink", "select-ink-alt", "cursor-ink", "onion-prev", "onion-next", "guide",
      ];
      const colors = await page.evaluate((names) => {
        const style = getComputedStyle(document.documentElement);
        const out = {};
        for (const name of names) out[name] = style.getPropertyValue(`--${name}`).trim();
        return out;
      }, tokenNames);
      const baseTheme = {
        schemaVersion: 1,
        id: "repo-a",
        name: "仓库主题 A",
        base: "dark",
        description: "仓库测试主题",
        author: { name: "Dotweave", url: "https://github.com/phonedu" },
        license: "MPL-2.0",
        version: "1.0.0",
        updatedAt: "2026-12-15",
        tags: ["test"],
        colors,
        options: {},
      };
      const badTheme = JSON.parse(JSON.stringify(baseTheme));
      badTheme.id = "repo-b";
      badTheme.name = "坏主题 B";
      delete badTheme.colors["text-primary"];
      const indexFor = (versionA = "1.0.0", nameA = "仓库主题 A") => ({
        schemaVersion: 1,
        themes: [
          {
            id: "repo-a",
            name: nameA,
            version: versionA,
            base: "dark",
            description: "仓库测试主题",
            author: { name: "Dotweave", url: "https://github.com/phonedu" },
            license: "MPL-2.0",
            tags: ["test"],
            path: "themes/repo-a/theme.json",
            preview: "themes/repo-a/preview.png",
            updatedAt: "2026-12-15",
          },
          {
            id: "repo-b",
            name: "坏主题 B",
            version: "1.0.0",
            base: "dark",
            description: XSS_DESCRIPTION,
            author: { name: "Dotweave" },
            license: "MPL-2.0",
            path: "themes/repo-b/theme.json",
            preview: null,
            updatedAt: "2026-12-15",
          },
        ],
      });
      const idbThemes = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const localRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")]
        .map((row) => ({ id: row.dataset.themeId, name: row.querySelector("b")?.textContent, on: row.classList.contains("on") })));
      const repoButtons = () => page.evaluate(() => Object.fromEntries(
        [...document.querySelectorAll("#repo-theme-list .repo-theme-row")].map((row) => [
          row.dataset.repoTheme,
          { text: row.querySelector(".repo-theme-action")?.textContent, disabled: row.querySelector(".repo-theme-action")?.disabled },
        ])
      ));

      // Default fetch on opening appearance; failure is stated explicitly and
      // no separate "browse repository" button exists.
      repoMock.mode = "fail";
      repoMock.requests.length = 0;
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelector("#repo-theme-status")?.textContent.includes("主题仓库拉取失败"));
      assert(repoMock.requests.includes("index.json"), `appearance did not auto-fetch the repository: ${JSON.stringify(repoMock.requests)}`);
      const noBrowse = await page.evaluate(() => {
        const panel = document.querySelector('[data-settings-panel="appearance"]');
        return ![...panel.querySelectorAll("button")].some((button) => /浏览.*主题仓库|主题仓库.*浏览/.test(button.textContent));
      });
      assert(noBrowse, "appearance still exposes a browse-repository button");
      assert(await page.locator("#repo-theme-retry").isVisible(), "repository failure has no retry control");
      assert((await localRows()).length === 0, "repository failure disturbed the local theme list");

      repoMock.mode = "ok";
      repoMock.preview = PREVIEW_PNG;
      repoMock.index = indexFor();
      repoMock.themes = {
        "themes/repo-a/theme.json": { body: baseTheme },
        "themes/repo-b/theme.json": { body: badTheme },
      };
      await page.locator("#repo-theme-retry").click();
      await page.waitForFunction(() => document.querySelectorAll("#repo-theme-list .repo-theme-row").length === 2);
      const loaded = await page.evaluate(() => ({
        statusHidden: document.querySelector("#repo-theme-status").hidden,
        names: [...document.querySelectorAll("#repo-theme-list .repo-theme-copy b")].map((node) => node.textContent),
        metas: [...document.querySelectorAll("#repo-theme-list .repo-theme-copy small")].map((node) => node.textContent),
      }));
      assert(loaded.statusHidden && loaded.names[0] === "仓库主题 A" && loaded.names[1] === "坏主题 B",
        `repository list did not render: ${JSON.stringify(loaded)}`);
      assert(loaded.metas[0] === "深色 · Dotweave · v1.0.0", `repository metadata wrong: ${loaded.metas[0]}`);
      await page.waitForFunction(() => Boolean(document.querySelector('.repo-theme-row[data-repo-theme="repo-a"] .repo-theme-preview img')));
      assert((await repoButtons())["repo-a"].text === "安装", "install state wrong before install");
      // Remote metadata containing markup must stay literal in settings search.
      await page.locator("#settings-search").fill("onerror");
      await page.waitForFunction(() => document.querySelectorAll("#settings-search-results button").length > 0);
      const searchSafe = await page.evaluate((description) => ({
        imgs: document.querySelectorAll("#settings-search-results img").length,
        text: document.querySelector("#settings-search-results")?.textContent || "",
        xss: Boolean(window.__xss),
      }), XSS_DESCRIPTION);
      assert(searchSafe.imgs === 0 && !searchSafe.xss && searchSafe.text.includes(XSS_DESCRIPTION),
        `remote metadata was rendered as markup in settings search: ${JSON.stringify(searchSafe)}`);
      await page.locator("#settings-search").fill("");
      await page.waitForTimeout(100);

      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已安装并应用"));
      await page.waitForTimeout(150);
      const installed = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
      }));
      assert(installed.mode === "custom:repo-a" && installed.stored === "custom:repo-a",
        `repository theme not applied: ${JSON.stringify(installed)}`);
      const installedLocal = (await localRows()).find((row) => row.id === "repo-a");
      assert(installedLocal && installedLocal.name === "仓库主题 A" && installedLocal.on,
        `installed theme missing from local list: ${JSON.stringify(installedLocal)}`);
      const installedDb = (await idbThemes()).find((theme) => theme.id === "repo-a");
      assert(installedDb && installedDb.version === "1.0.0" && installedDb.author?.name === "Dotweave",
        `installed theme metadata wrong: ${JSON.stringify(installedDb && { id: installedDb.id, version: installedDb.version })}`);
      assert(JSON.stringify(await repoButtons()).includes('"text":"已安装"'),
        `repository button did not become installed: ${JSON.stringify(await repoButtons())}`);

      // A newer repository version updates the same slug in place.
      repoMock.index = indexFor("1.1.0", "仓库主题 A 更新");
      repoMock.themes["themes/repo-a/theme.json"] = {
        body: { ...baseTheme, name: "仓库主题 A 更新", version: "1.1.0", updatedAt: "2026-12-16" },
      };
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已更新并应用"));
      await page.waitForTimeout(150);
      const updatedRows = (await localRows()).filter((row) => row.id === "repo-a");
      assert(updatedRows.length === 1 && updatedRows[0].name === "仓库主题 A 更新",
        `repository update duplicated the theme: ${JSON.stringify(await localRows())}`);
      const updatedDb = (await idbThemes()).filter((theme) => theme.id === "repo-a");
      assert(updatedDb.length === 1 && updatedDb[0].version === "1.1.0",
        `repository update did not replace version: ${JSON.stringify(updatedDb.map((theme) => theme.version))}`);

      // A theme.json whose version disagrees with the index is refused.
      repoMock.index = indexFor("1.2.0", "仓库主题 A 未来");
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("版本与仓库索引不一致"));
      assert((await idbThemes()).filter((theme) => theme.id === "repo-a")[0]?.version === "1.1.0",
        "version-mismatched theme replaced the local theme");

      // Deleting the local theme while an update is in flight cancels the install
      // instead of resurrecting or overwriting it.
      repoMock.themes["themes/repo-a/theme.json"] = {
        body: { ...baseTheme, name: "仓库主题 A 未来", version: "1.2.0", updatedAt: "2026-12-17" },
      };
      repoMock.delayMs = 350;
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForTimeout(40);
      await page.locator(".custom-theme-row[data-theme-id='repo-a'] .custom-theme-icon.danger").click();
      await page.waitForTimeout(60);
      await page.locator(".custom-theme-row[data-theme-id='repo-a'] .custom-theme-icon.danger").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("主题在本机已改动"), undefined, { timeout: 5000 });
      repoMock.delayMs = 0;
      const afterRace = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
        local: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => row.dataset.themeId),
      }));
      assert(afterRace.mode === "dark" && afterRace.stored === "dark" && !afterRace.local.includes("repo-a")
        && !(await idbThemes()).some((theme) => theme.id === "repo-a"),
      `in-flight install resurrected a deleted theme: ${JSON.stringify(afterRace)}`);

      // A theme that fails validation is refused without touching local themes.
      await page.locator('[data-repo-install="repo-b"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("主题安装失败"));
      assert(!(await localRows()).some((row) => row.id === "repo-b"), "invalid repository theme was stored");
      assert(!(await idbThemes()).some((theme) => theme.id === "repo-b"), "invalid repository theme reached IDB");

      // Network failure after a successful load still reports failure and keeps
      // local themes usable.
      repoMock.mode = "fail";
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelector("#repo-theme-status")?.textContent.includes("主题仓库拉取失败"));
      assert((await localRows()).length === 0, "fetch failure changed the local theme list");

      // Mobile layout with repository rows has no horizontal overflow.
      repoMock.mode = "ok";
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelectorAll("#repo-theme-list .repo-theme-row").length === 2);
      await page.waitForTimeout(200);
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const list = document.querySelector("#repo-theme-list");
        const row = document.querySelector("#repo-theme-list .repo-theme-row");
        const overflow = (el) => el.scrollWidth - el.clientWidth;
        return {
          content: overflow(content),
          list: overflow(list),
          row: row ? overflow(row) : 0,
          dialog: document.querySelector("#settings-dialog").scrollWidth - innerWidth,
        };
      });
      assert(phone.content <= 1 && phone.list <= 1 && phone.row <= 1 && phone.dialog <= 1,
        `390 theme repository overflows horizontally: ${JSON.stringify(phone)}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);

      const allowedPath = (path) => path === "index.json"
        || /^themes\/[a-z0-9-]+\/(theme\.json|preview\.png)$/.test(path);
      assert(repoMock.requests.every(allowedPath),
        `theme repository client requested an unexpected path: ${JSON.stringify(repoMock.requests)}`);
      assert(externalRequests.length === 0,
        `e2e observed unexpected external requests: ${JSON.stringify(externalRequests)}`);
      repoMock.mode = "fail";
    });

    await runStep("workspace background validates, persists and cleans assets", async () => {
      const TINY_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      const assetRows = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["themes", "themeAssets"], "readonly");
          const themes = tx.objectStore("themes").getAll();
          const assets = tx.objectStore("themeAssets").getAll();
          tx.oncomplete = () => resolve({ themes: themes.result, assets: assets.result });
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const stageState = () => page.evaluate(() => {
        const stage = document.querySelector("#stage");
        return {
          on: document.documentElement.dataset.workspaceBg,
          image: stage.style.getPropertyValue("--workspace-bg-image"),
          size: stage.style.getPropertyValue("--workspace-bg-size"),
          repeat: stage.style.getPropertyValue("--workspace-bg-repeat"),
          opacity: stage.style.getPropertyValue("--workspace-bg-opacity"),
          blur: stage.style.getPropertyValue("--workspace-bg-blur"),
          dim: stage.style.getPropertyValue("--workspace-bg-dim"),
          pseudo: getComputedStyle(stage, "::before").backgroundImage,
          panelBackdrop: getComputedStyle(document.querySelector("#panels")).backdropFilter,
          panelBg: getComputedStyle(document.querySelector("#panels")).backgroundColor,
          timelineBackdrop: getComputedStyle(document.querySelector("#timeline")).backdropFilter,
          statusBackdrop: getComputedStyle(document.querySelector("#statusbar")).backdropFilter,
          previewBg: getComputedStyle(document.querySelector("#te-preview .te-pv-main"), "::before").backgroundImage,
        };
      });

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      await page.locator("#te-name").fill("背景测试");
      await page.locator('[data-te-mode="background"]').click();

      const clearToast = () => page.evaluate(() => {
        const toast = document.querySelector("#toast");
        if (!toast) return;
        toast.hidden = true;
        toast.textContent = "";
      });
      const badBackground = async (name, mimeType, buffer, expected) => {
        await clearToast();
        await page.locator("#theme-bg-input").setInputFiles({ name, mimeType, buffer });
        await page.waitForFunction(
          (text) => document.querySelector("#toast")?.textContent.includes(text),
          expected
        );
      };
      await badBackground("bad.svg", "image/svg+xml",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>'), "只支持 PNG");
      await badBackground("huge.png", "image/png", pngWithDeclaredSize(5000, 5000), "4096");
      await badBackground("bad.gif", "image/gif", Buffer.from("GIF89a\x01\x00\x01\x00", "binary"), "只支持 PNG");
      await badBackground("huge.jpg", "image/jpeg", jpegWithDeclaredSize(5000, 5000), "4096");
      await badBackground("huge.webp", "image/webp", webpWithDeclaredSize(5000, 5000), "4096");
      const tooLarge = Buffer.alloc(8 * 1024 * 1024 + 1);
      TINY_PNG.copy(tooLarge, 0, 0, 8);
      await badBackground("too-big.png", "image/png", tooLarge, "8 MiB");

      await clearToast();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "bg.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(250);
      const chosen = await stageState();
      assert(chosen.on === "on" && chosen.image.startsWith('url("blob:') && chosen.pseudo.includes("blob:")
        && chosen.previewBg.includes("blob:"),
        `workspace background not applied: ${JSON.stringify(chosen)}`);
      assert((await page.evaluate(() => document.activeElement?.id)) === "te-bg-replace",
        "choosing a background did not restore focus to the replace button");
      assert(chosen.panelBackdrop === "none" && !chosen.panelBg.startsWith("rgba(")
        && chosen.timelineBackdrop === "none" && chosen.statusBackdrop === "none",
        `panels are not solid over the background: ${JSON.stringify({
          panel: chosen.panelBackdrop, timeline: chosen.timelineBackdrop, status: chosen.statusBackdrop, bg: chosen.panelBg,
        })}`);

      await page.locator("#te-bg-opacity").evaluate((el) => {
        el.value = "60";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-bg-fit="contain"]').click();
      await page.locator("#te-bg-blur").evaluate((el) => {
        el.value = "8";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#te-bg-dim").evaluate((el) => {
        el.value = "20";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(150);
      const options = await stageState();
      assert(options.opacity === "0.6" && options.size === "contain" && options.repeat === "no-repeat"
        && options.blur === "8px" && options.dim === "rgba(0, 0, 0, 0.2)",
        `background options not applied: ${JSON.stringify(options)}`);
      await page.locator('[data-bg-fit="tile"]').click();
      await page.waitForTimeout(150);
      const tiled = await stageState();
      assert(tiled.size === "auto" && tiled.repeat === "repeat",
        `tile fit not applied: ${JSON.stringify({ size: tiled.size, repeat: tiled.repeat })}`);
      await page.locator('[data-bg-fit="contain"]').click();
      await page.waitForTimeout(150);

      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const saved = await assetRows();
      const bgTheme = saved.themes.find((theme) => theme.name === "背景测试");
      assert(bgTheme?.background?.assetId && saved.assets.length === 1,
        `background asset not saved: ${JSON.stringify({ themes: saved.themes.length, assets: saved.assets.length })}`);
      assert(saved.assets[0].mime === "image/png" && saved.assets[0].width === 1 && saved.assets[0].height === 1,
        `background asset metadata: ${JSON.stringify(saved.assets[0])}`);

      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.background?.assetId === saved.assets[0].id && exported.background.fit === "contain",
        `theme JSON lost the local background reference: ${JSON.stringify(exported.background)}`);
      assert((await page.locator("#toast").textContent()).includes("背景图只带本机引用"),
        "export did not explain that the background is a local reference");
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "workspace background changed the document hash");
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(300);

      // Cross-device import: the exported JSON keeps only the local asset id,
      // so a clean profile cannot resolve it and must drop the background.
      const clean = await browser.newContext({
        serviceWorkers: "block",
        viewport: { width: 1280, height: 800 },
      });
      const cleanPage = await clean.newPage();
      try {
        await cleanPage.goto(`${base}/?debug=1`);
        await waitSession(cleanPage);
        await cleanPage.evaluate(() => window.__openSettings("appearance"));
        await cleanPage.waitForSelector("#settings-dialog:not([hidden])");
        await cleanPage.locator("#theme-file-input").setInputFiles({
          name: "cross-device.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(exported)),
        });
        await cleanPage.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("背景图不在本机"));
        const importedClean = await cleanPage.evaluate((version) => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool", version);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("themes", "readonly");
            const all = tx.objectStore("themes").getAll();
            all.onsuccess = () => resolve(all.result);
            all.onerror = () => reject(all.error);
          };
          req.onerror = () => reject(req.error);
        }), DB_VERSION);
        assert(importedClean.length === 1 && !importedClean[0].background,
          `cross-device import kept a missing background: ${JSON.stringify(importedClean.map((theme) => theme.background))}`);
      } finally {
        await clean.close();
      }

      // Replacing the image must keep one asset and collect the old Blob.
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "bg-replaced.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(250);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);
      const replaced = await assetRows();
      const replacedTheme = replaced.themes.find((theme) => theme.name === "背景测试");
      assert(replaced.assets.length === 1 && replaced.assets[0].id !== saved.assets[0].id,
        `replace did not collect the old asset: ${JSON.stringify(replaced.assets.map((asset) => asset.id))}`);
      assert(replacedTheme?.background?.assetId === replaced.assets[0].id
        && replacedTheme.background.fit === "contain"
        && replacedTheme.background.blur === 8,
        `replace lost the background options: ${JSON.stringify(replacedTheme?.background)}`);

      // A fresh tab proves the background is persisted, without reloading the
      // main page (later geometry checks are sensitive to a restored layout).
      const checkPage = await context.newPage();
      await checkPage.goto(`${base}/?debug=1`);
      await waitSession(checkPage);
      await checkPage.waitForFunction(() => document.documentElement.dataset.workspaceBg === "on", undefined, { timeout: 10000 });
      const reloaded = await checkPage.evaluate(() => ({
        on: document.documentElement.dataset.workspaceBg,
        image: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
        pseudo: getComputedStyle(document.querySelector("#stage"), "::before").backgroundImage,
      }));
      await checkPage.close();
      assert(reloaded.image.startsWith('url("blob:') && reloaded.pseudo.includes("blob:") && reloaded.on === "on",
        `workspace background did not survive a fresh load: ${JSON.stringify(reloaded)}`);

      // The background page must fit the mobile editor at both phone widths.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForTimeout(200);
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.waitForTimeout(250);
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        return content.scrollWidth - content.clientWidth;
      });
      assert(phone <= 0, `background editor overflows at 390 by ${phone}px`);
      await page.setViewportSize({ width: 320, height: 720 });
      await page.waitForTimeout(300);
      const narrow = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        return content.scrollWidth - content.clientWidth;
      });
      assert(narrow <= 0, `background editor overflows at 320 by ${narrow}px`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(300);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);

      // Removing the draft background restores focus to the empty-state button.
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#te-bg-remove").click();
      await page.waitForTimeout(250);
      const removeFocus = await page.evaluate(() => ({
        active: document.activeElement?.id,
        empty: !document.querySelector("#te-bg-empty").hidden,
      }));
      assert(removeFocus.active === "te-bg-choose" && removeFocus.empty,
        `remove did not restore focus/empty state: ${JSON.stringify(removeFocus)}`);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(300);

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(250);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(500);
      const cleaned = await assetRows();
      assert(cleaned.themes.length === 0 && cleaned.assets.length === 0,
        `deleting the theme left assets: ${JSON.stringify({ themes: cleaned.themes.length, assets: cleaned.assets.length })}`);
      const cleared = await page.evaluate(() => ({
        on: document.documentElement.dataset.workspaceBg,
        image: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
      }));
      assert(!cleared.on && !cleared.image, `workspace background not cleared: ${JSON.stringify(cleared)}`);
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "workspace background changed the document hash");
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });

    await runStep("home background is an independent second slot", async () => {
      const TINY_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      const rows = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["themes", "themeAssets"], "readonly");
          const themes = tx.objectStore("themes").getAll();
          const assets = tx.objectStore("themeAssets").getAll();
          tx.oncomplete = () => resolve({ themes: themes.result, assets: assets.result });
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const live = () => page.evaluate(() => ({
        workspace: document.documentElement.dataset.workspaceBg,
        home: document.documentElement.dataset.homeBg,
        workspaceImage: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
        homeImage: document.querySelector("#projects-dialog").style.getPropertyValue("--home-bg-image"),
        homePseudo: getComputedStyle(document.querySelector("#projects-dialog"), "::before").backgroundImage,
      }));

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      await page.locator("#te-name").fill("双背景");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "workspace.png", mimeType: "image/png", buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.locator('[data-bg-target="home"]').click();
      assert((await page.locator("#te-bg-title").textContent()) === "首页背景",
        "home target did not switch the background section");
      assert(await page.locator("#te-bg-empty").isVisible(), "home slot inherited the workspace image");
      await page.locator("#theme-bg-input").setInputFiles({
        name: "home.png", mimeType: "image/png", buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);

      const saved = await rows();
      const theme = saved.themes.find((entry) => entry.name === "双背景");
      assert(saved.assets.length === 2, `two backgrounds did not store two assets: ${saved.assets.length}`);
      assert(theme?.background?.assetId && theme?.homeBackground?.assetId
        && theme.background.assetId !== theme.homeBackground.assetId,
        `theme lost one of the two background references: ${JSON.stringify(theme)}`);
      const applied = await live();
      assert(applied.workspace === "on" && applied.home === "on"
        && applied.workspaceImage.startsWith('url("blob:')
        && applied.homeImage.startsWith('url("blob:'),
        `both backgrounds did not apply: ${JSON.stringify(applied)}`);

      // Export keeps both local references; a clean profile drops both.
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.background?.assetId === theme.background.assetId
        && exported.homeBackground?.assetId === theme.homeBackground.assetId,
        `export lost a background reference: ${JSON.stringify(exported)}`);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);
      const clean = await browser.newContext({ serviceWorkers: "block" });
      const cleanPage = await clean.newPage();
      try {
        await cleanPage.goto(`${base}/?debug=1`);
        await waitSession(cleanPage);
        await cleanPage.evaluate(() => window.__openSettings("appearance"));
        await cleanPage.waitForSelector("#settings-dialog:not([hidden])");
        await cleanPage.locator("#theme-file-input").setInputFiles({
          name: "two-backgrounds.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(exported)),
        });
        await cleanPage.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("背景图不在本机"));
        const imported = await cleanPage.evaluate((version) => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool", version);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("themes", "readonly");
            const all = tx.objectStore("themes").getAll();
            all.onsuccess = () => resolve(all.result);
            all.onerror = () => reject(all.error);
          };
          req.onerror = () => reject(req.error);
        }), DB_VERSION);
        assert(imported.length === 1 && !imported[0].background && !imported[0].homeBackground,
          `clean import kept a missing background: ${JSON.stringify(imported[0])}`);
      } finally {
        await clean.close();
      }

      // The home image is behind the library, not the editor; both slots are
      // visible at once and clearing one leaves the other alone.
      await page.locator("#settings-close").click();
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.waitForTimeout(300);
      const homeView = await live();
      assert(homeView.home === "on" && homeView.homePseudo.includes("blob:"),
        `home background did not reach the library: ${JSON.stringify(homeView)}`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator('[data-bg-target="home"]').click();
      await page.locator("#te-bg-remove").click();
      await page.waitForTimeout(150);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);
      const one = await rows();
      const oneTheme = one.themes.find((entry) => entry.name === "双背景");
      assert(one.assets.length === 1 && oneTheme?.background?.assetId && !oneTheme?.homeBackground,
        `removing the home image disturbed the workspace slot: ${JSON.stringify(oneTheme)}`);
      const afterRemove = await live();
      assert(afterRemove.workspace === "on" && !afterRemove.home,
        `slot flags after removing home: ${JSON.stringify(afterRemove)}`);

      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(400);
      const gone = await rows();
      assert(gone.themes.length === 0 && gone.assets.length === 0,
        `deleting the theme left assets: ${JSON.stringify({ themes: gone.themes.length, assets: gone.assets.length })}`);
      const cleared = await live();
      assert(!cleared.workspace && !cleared.home && !cleared.homeImage,
        `both backgrounds were not cleared: ${JSON.stringify(cleared)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });

    await runStep("previous database versions upgrade without losing projects and themes", async () => {
      for (const oldVersion of [DB_VERSION - 2, DB_VERSION - 1].filter((version) => version >= 3)) {
        const legacy = await browser.newContext({ serviceWorkers: "block" });
        const legacyPage = await legacy.newPage();
        try {
          await legacyPage.goto(`${base}/icon.svg`);
          await legacyPage.evaluate((version) => new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool", version);
            req.onupgradeneeded = () => {
              const db = req.result;
              const stores = [["projects", "id"], ["projectMeta", "id"], ["snapshots", "slot"]];
              if (version >= 4) stores.push(["themes", "id"]);
              if (version >= 5) stores.push(["themeAssets", "id"]);
              for (const [name, keyPath] of stores) {
                if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
              }
            };
            req.onsuccess = () => {
              const db = req.result;
              const names = ["projects", "projectMeta"];
              if (db.objectStoreNames.contains("themes")) names.push("themes");
              const tx = db.transaction(names, "readwrite");
              tx.objectStore("projects").put({
                id: "legacy-project",
                name: "Legacy project",
                bytes: new Uint8Array([9, 8, 7]),
                updatedAt: 1,
                schemaVersion: 1,
              });
              tx.objectStore("projectMeta").put({
                id: "legacy-project",
                name: "Legacy project",
                updatedAt: 1,
                size: 3,
                thumbnail: null,
                schemaVersion: 1,
              });
              if (tx.objectStoreNames.contains("themes")) {
                tx.objectStore("themes").put({
                  id: "legacy-theme",
                  name: "Legacy theme",
                  base: "dark",
                  colors: {},
                  updatedAt: 1,
                });
              }
              tx.oncomplete = () => { db.close(); resolve(); };
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          }), oldVersion);
          await legacyPage.goto(`${base}/?debug=1`);
          await waitSession(legacyPage);
          // Boot alone does not touch IndexedDB in debug mode; force one save so
          // the app's own openDb runs the version upgrade.
          await legacyPage.evaluate(() => window.__pt.forceSaveForTest());
          await legacyPage.waitForTimeout(200);
          const migrated = await legacyPage.evaluate((version) => new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool", version);
            req.onsuccess = () => {
              const db = req.result;
              const stores = [...db.objectStoreNames];
              const names = ["projects"];
              if (db.objectStoreNames.contains("themes")) names.push("themes");
              const tx = db.transaction(names, "readonly");
              const project = tx.objectStore("projects").get("legacy-project");
              let theme = null;
              if (db.objectStoreNames.contains("themes")) {
                const record = tx.objectStore("themes").get("legacy-theme");
                record.onsuccess = () => { theme = record.result; };
              }
              tx.oncomplete = () => resolve({ stores, record: project.result, theme });
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          }), DB_VERSION);
          assert(migrated.stores.includes("themes") && migrated.stores.includes("themeAssets"),
            `v${oldVersion} upgrade did not create themes/themeAssets: ${migrated.stores.join(", ")}`);
          assert(migrated.record && migrated.record.name === "Legacy project" && migrated.record.bytes?.byteLength === 3,
            `v${oldVersion} project lost during upgrade: ${JSON.stringify(migrated.record && {
              name: migrated.record.name,
              bytes: migrated.record.bytes?.byteLength,
            })}`);
          if (oldVersion >= 4) {
            assert(migrated.theme && migrated.theme.name === "Legacy theme",
              `v${oldVersion} theme lost during upgrade: ${JSON.stringify(migrated.theme && migrated.theme.name)}`);
          }
        } finally {
          await legacy.close();
        }
      }
    });

    await runStep("symmetry mirrors four quadrants and undoes once", async () => {
      await newCanvas(page, 16, 16, "symmetry");
      await openTool(page, "line");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#symmetry-controls").isVisible(), "symmetry controls missing");
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="square"]').click();
      await page.locator('[data-symmetry="both"]').click();
      assert(
        (await page.evaluate(() => window.__pt.ui.symmetry)) === "both",
        "symmetry mode did not update"
      );
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 1, 2);
      for (const [x, y] of [[1, 2], [14, 2], [1, 13], [14, 13]]) {
        assert(
          (await samplePixel(page, 0, x, y)) !== 0,
          `symmetry missed ${x},${y}`
        );
      }
      await page.locator("#btn-undo").click();
      for (const [x, y] of [[1, 2], [14, 2], [1, 13], [14, 13]]) {
        assert(
          (await samplePixel(page, 0, x, y)) === 0,
          `one undo did not clear ${x},${y}`
        );
      }
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-symmetry="none"]').click();
      assert(
        (await page.evaluate(() => window.__pt.ui.symmetry)) === "none",
        "symmetry did not reset"
      );
      await page.keyboard.press("Escape");
    });

    await runStep("pixel grid and reference overlay stay out of the document", async () => {
      await newCanvas(page, 32, 32, "view-aids");
      const before = await page.evaluate(() => {
        const session = window.__pt.session();
        return {
          hash: session.content_hash(),
          png: Array.from(session.export_png(0, 1)),
        };
      });
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator(".canvas-reference summary").click();
      const grid = page.locator("#canvas-grid");
      assert(await grid.isChecked(), "pixel grid should default on");
      await grid.uncheck();
      assert(!(await page.evaluate(() => window.__pt.ui.grid)), "grid checkbox did not turn off");
      await grid.check();
      assert(await page.evaluate(() => window.__pt.ui.grid), "grid checkbox did not turn on");

      const pixels = Buffer.alloc(2 * 2 * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 255;
        pixels[i + 3] = 255;
      }
      await page.setInputFiles("#reference-file", {
        name: "reference.png",
        mimeType: "image/png",
        buffer: rgbaPng(2, 2, pixels),
      });
      await page.waitForFunction(
        () => window.__pt.ui.reference?.image?.naturalWidth === 2,
        undefined,
        { timeout: 10000 }
      );
      assert(
        /reference\.png/.test(await page.locator("#reference-hint").textContent()),
        "reference hint did not name the image"
      );
      await page.locator("#reference-opacity").evaluate((el) => {
        el.value = "40";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert(
        (await page.evaluate(() => window.__pt.ui.reference.opacity)) === 40,
        "reference opacity did not update"
      );
      const refDocId = await page.evaluate(() => window.__pt.activeDocId());
      const refProjectId = await page.evaluate(() => window.__pt.session().project_id());
      await page.locator("#canvas-cancel").click();
      await page.locator("#doc-new-tab").click();
      await page.waitForFunction((id) => window.__pt.activeDocId() !== id && window.__pt.docs().length === 2, refDocId);
      assert(
        (await page.evaluate(() => window.__pt.ui.reference)) === null,
        "reference image leaked into a new project"
      );
      await page.locator("#doc-tab-list .doc-tab-main").first().click();
      await page.waitForFunction((id) => window.__pt.activeDocId() === id, refDocId);
      const keptReference = await page.evaluate(() => ({
        projectId: window.__pt.session().project_id(),
        opacity: window.__pt.ui.reference?.opacity,
        name: window.__pt.ui.reference?.name,
      }));
      assert(
        keptReference.projectId === refProjectId
          && keptReference.opacity === 40
          && keptReference.name === "reference.png",
        `reference image was not kept per project: ${JSON.stringify(keptReference)}`
      );
      await page.locator("#doc-tab-list .doc-tab").nth(1).locator(".doc-tab-close").click();
      await page.waitForFunction((id) => window.__pt.activeDocId() === id && window.__pt.docs().length === 1, refDocId);
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#reference-visible").uncheck();
      assert(
        !(await page.evaluate(() => window.__pt.ui.reference.visible)),
        "reference visibility did not update"
      );
      await page.locator("#reference-remove").click();
      assert(
        (await page.evaluate(() => window.__pt.ui.reference)) === null,
        "reference image was not removed"
      );
      const after = await page.evaluate(() => {
        const session = window.__pt.session();
        return {
          hash: session.content_hash(),
          png: Array.from(session.export_png(0, 1)),
        };
      });
      assert(before.hash === after.hash, "view aids changed the document hash");
      assert(
        JSON.stringify(before.png) === JSON.stringify(after.png),
        "view aids changed the PNG export"
      );

      await page.setViewportSize({ width: 390, height: 844 });
      const dialog = await page.locator("#canvas-dialog .dialog").boundingBox();
      assert(
        dialog.x >= 0 && dialog.x + dialog.width <= 390 + 1
          && dialog.y >= 0 && dialog.y + dialog.height <= 844 + 1,
        `canvas dialog overflows 390×844: ${JSON.stringify(dialog)}`
      );
      await page.locator("#canvas-cancel").click();
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("view zoom presets, fit, hand pan and status fit", async () => {
      await newCanvas(page, 64, 64, "view-nav");
      await page.locator("#status-zoom").click();
      assert(await page.locator("#zoom-menu").isVisible(), "zoom menu did not open");
      await page.locator('[data-zoom="0.25"]').click();
      assert((await page.evaluate(() => window.__pt.ui.zoom)) === 0.25, "25% preset failed");
      assert(
        (await page.locator("#status-zoom").textContent()) === "25%",
        "status zoom did not show 25%"
      );
      await page.locator("#status-zoom").click();
      await page.locator('[data-zoom="1"]').click();
      assert((await page.evaluate(() => window.__pt.ui.zoom)) === 1, "100% preset failed");
      await page.locator("#status-zoom").click();
      await page.locator('[data-zoom="8"]').click();
      assert((await page.evaluate(() => window.__pt.ui.zoom)) === 8, "800% preset failed");
      await page.locator("#status-zoom").dblclick();
      assert((await page.evaluate(() => window.__pt.ui.zoom)) === 1, "double-click did not set 100%");
      assert(await page.locator("#zoom-menu").isHidden(), "zoom menu stayed open after double-click");
      await page.keyboard.press("Control+1");
      assert((await page.evaluate(() => window.__pt.ui.zoom)) === 1, "Ctrl+1 did not set 100%");
      await page.keyboard.press("Control+0");
      const fitted = await page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const view = document.querySelector("#view").getBoundingClientRect();
        return rect.w <= view.width + 1 && rect.h <= view.height + 1;
      });
      assert(fitted, "Ctrl+0 did not fit the canvas");

      // Wheel zoom stays anchored on the document pixel under the cursor.
      const anchor = await page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const view = document.querySelector("#view").getBoundingClientRect();
        const x = view.left + rect.x + rect.w / 2;
        const y = view.top + rect.y + rect.h / 2;
        return { x, y, before: window.__pt.toPixel(x, y) };
      });
      await page.mouse.move(anchor.x, anchor.y);
      await page.mouse.wheel(0, -120);
      const after = await page.evaluate(
        ({ x, y }) => window.__pt.toPixel(x, y),
        anchor
      );
      const anchorStable = after && anchor.before
        && Math.abs(after[0] - anchor.before[0]) <= 1
        && Math.abs(after[1] - anchor.before[1]) <= 1;
      assert(
        anchorStable,
        `wheel zoom moved the anchor pixel: ${anchor.before} -> ${after}`
      );
      assert(await page.locator("#brush-hud").isVisible(), "zoom HUD did not appear");
      assert(/%$/.test(await page.locator("#brush-hud").textContent()), "zoom HUD is not a percent");

      // The hand tool pans with one pointer and keeps the canvas untouched.
      await page.keyboard.press("h");
      assert((await page.evaluate(() => window.__pt.ui.tool)) === "hand", "H did not select the hand");
      assert(
        await page.locator("#view").evaluate((el) => el.classList.contains("hand")),
        "hand cursor class is missing"
      );
      const panBefore = await page.evaluate(() => ({
        x: window.__pt.ui.panX,
        y: window.__pt.ui.panY,
        hash: window.__pt.session().content_hash(),
      }));
      const view = await page.locator("#view").boundingBox();
      await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
      await page.mouse.down();
      await page.mouse.move(view.x + view.width / 2 + 30, view.y + view.height / 2 + 20, { steps: 4 });
      await page.mouse.up();
      const panAfter = await page.evaluate(() => ({
        x: window.__pt.ui.panX,
        y: window.__pt.ui.panY,
        hash: window.__pt.session().content_hash(),
      }));
      assert(
        Math.abs(panAfter.x - panBefore.x - 30) < 1
          && Math.abs(panAfter.y - panBefore.y - 20) < 1,
        `hand pan moved ${panAfter.x - panBefore.x},${panAfter.y - panBefore.y}`
      );
      assert(panAfter.hash === panBefore.hash, "hand pan changed the document");

      for (const [width, height] of [[1280, 800], [390, 844], [844, 390]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(100);
        const status = await page.evaluate(() => {
          const el = document.querySelector("#statusbar");
          const box = el.getBoundingClientRect();
          return {
            scroll: el.scrollWidth,
            client: el.clientWidth,
            left: box.left,
            right: box.right,
          };
        });
        assert(status.scroll <= status.client + 1, `status overflows at ${width}x${height}`);
        assert(
          status.left >= 0 && status.right <= width + 1,
          `status leaves the viewport at ${width}x${height}`
        );
        if (width === 390) {
          assert(await page.locator("#status-zoom").isVisible(), "mobile status zoom is hidden");
          await page.locator("#status-zoom").click();
          const menu = await page.locator("#zoom-menu").boundingBox();
          assert(
            menu.x >= 0 && menu.x + menu.width <= 390 + 1
              && menu.y >= 0 && menu.y + menu.height <= 844 + 1,
            `mobile zoom menu leaves the viewport: ${JSON.stringify(menu)}`
          );
          await page.keyboard.press("Escape");
        }
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.keyboard.press("b");
    });

    await runStep("pixel-perfect, brush HUD, reset and eraser strength", async () => {
      await newCanvas(page, 32, 32, "brush127");
      const openPencil = async () => {
        await page.locator('[data-tool="pencil"]').click();
        if (await page.locator("#tool-popover").isHidden()) {
          await page.locator('[data-tool="pencil"]').click();
        }
      };
      await openPencil();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="square"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#brush-pixel-perfect").evaluate((el) => {
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await setForegroundHex(page, "#ff0000");

      const strokePixels = async (points) => {
        const p0 = await pointForPixel(page, points[0][0], points[0][1]);
        await page.mouse.move(p0.x, p0.y);
        await page.mouse.down();
        for (const [x, y] of points.slice(1)) {
          const pt = await pointForPixel(page, x, y);
          await page.mouse.move(pt.x, pt.y, { steps: 1 });
          await page.waitForTimeout(20);
        }
        await page.mouse.up();
      };

      // L path: (10,10) -> (11,10) -> (11,11); the corner (11,10) is dropped.
      await strokePixels([[10, 10], [11, 10], [11, 11]]);
      assert((await samplePixel(page, 0, 10, 10)) !== 0, "pixel-perfect lost the start");
      assert((await samplePixel(page, 0, 11, 11)) !== 0, "pixel-perfect lost the end");
      assert((await samplePixel(page, 0, 11, 10)) === 0, "pixel-perfect kept the L corner");
      await page.locator("#btn-undo").click();

      // Turning it off keeps both orthogonal neighbours.
      await openPencil();
      await page.locator("#brush-pixel-perfect").evaluate((el) => {
        el.checked = false;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await strokePixels([[14, 10], [15, 10], [15, 11]]);
      assert((await samplePixel(page, 0, 15, 10)) !== 0, "pixel-perfect off dropped the corner");
      await page.locator("#btn-undo").click();

      // ] grows the brush and shows the size HUD, then it fades.
      await page.keyboard.press("]");
      assert(await page.locator("#brush-hud").isVisible(), "brush HUD did not show");
      assert(
        (await page.locator("#brush-hud").textContent()).includes("2 px"),
        "brush HUD text did not update"
      );
      await page.waitForTimeout(1000);
      assert(await page.locator("#brush-hud").isHidden(), "brush HUD did not fade");

      await page.locator('[data-tool="pencil"]').dblclick();
      assert(
        (await page.locator("#brush-size-value").textContent()) === "1",
        "double-click did not reset the brush size"
      );
      assert(
        (await page.locator("#brush-pixel-perfect").isChecked()),
        "double-click did not restore pixel-perfect"
      );

      // Paint an 8×8 block, then erase it with 128 strength and Shift-line.
      await openPencil();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "8";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="square"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await clickCanvasPixel(page, 10, 10);
      assert(((await samplePixel(page, 0, 10, 10)) >>> 24) === 255, "paint block missing");

      await page.locator('[data-tool="eraser"]').click();
      await page.locator('[data-tool="eraser"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await clickCanvasPixel(page, 10, 10);
      assert(
        (((await samplePixel(page, 0, 10, 10)) >>> 24) & 0xff) === 127,
        "eraser strength did not reduce alpha"
      );
      await page.locator("#btn-undo").click();

      // Shift straight-line erase uses the same strength.
      const lineStart = await pointForPixel(page, 7, 10);
      const lineEnd = await pointForPixel(page, 13, 10);
      await page.keyboard.down("Shift");
      await page.mouse.move(lineStart.x, lineStart.y);
      await page.mouse.down();
      await page.mouse.move(lineEnd.x, lineEnd.y, { steps: 4 });
      await page.mouse.up();
      await page.keyboard.up("Shift");
      assert(
        (((await samplePixel(page, 0, 10, 10)) >>> 24) & 0xff) === 127,
        "shift eraser ignored strength"
      );
      await page.locator("#btn-undo").click();

      await page.locator('[data-tool="eraser"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.keyboard.press("Escape");
      await clickCanvasPixel(page, 10, 10);
      assert(
        ((await samplePixel(page, 0, 10, 10)) >>> 24) === 0,
        "eraser 255 did not clear alpha"
      );
      await page.locator("#btn-undo").click();

      // Leave the next flyout test with pencil active and the flyout closed.
      await page.locator('[data-tool="pencil"]').click();
      if (await page.locator("#tool-popover").isVisible()) {
        await page.keyboard.press("Escape");
      }
    });

    await runStep("tool and colour flyouts are mutually exclusive", async () => {
      await newCanvas(page, 16, 16, "flyouts");
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#tool-popover").isVisible(), "tool flyout missing");
      await page.locator("#color-pin").click();
      assert(await page.locator("#color-popover").isVisible(), "colour flyout missing");
      assert(await page.locator("#tool-popover").isHidden(), "colour flyout kept the tool flyout");
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#tool-popover").isVisible(), "tool flyout did not come back");
      assert(await page.locator("#color-popover").isHidden(), "tool flyout kept colours");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#tool-popover").isVisible(), "tool flyout missing before shortcut");
      await page.keyboard.press("r");
      assert(await page.locator("#tool-popover").isHidden(), "keyboard tool switch kept the flyout");
      assert(
        (await page.locator('[data-tool="select"]').getAttribute("aria-expanded")) === "false",
        "tool switch left aria-expanded stale"
      );
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-tool="pencil"]').click();
      await page.keyboard.press("Escape");
      assert(await page.locator("#tool-popover").isHidden(), "Escape did not close the flyout");
    });

    await runStep("fill tolerance/global and eyedropper source options", async () => {
      await newCanvas(page, 32, 32, "fillopts");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="square"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await setForegroundHex(page, "#646464");
      await clickCanvasPixel(page, 4, 4);
      await setForegroundHex(page, "#6e6e6e");
      await clickCanvasPixel(page, 5, 4);

      await page.locator('[data-tool="fill"]').click();
      await page.locator('[data-tool="fill"]').click();
      await page.locator('[data-fill-mode="contiguous"]').click();
      await page.locator("#fill-tolerance").evaluate((el) => {
        el.value = "40";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert(
        (await page.locator("#fill-tolerance-value").textContent()) === "40",
        "fill tolerance output did not update"
      );
      await setForegroundHex(page, "#00ff00");
      await clickCanvasPixel(page, 4, 4);
      assert(
        (await samplePixel(page, 0, 5, 4)) === 0xff00ff00,
        "tolerant contiguous fill missed the near color"
      );
      assert(
        (await samplePixel(page, 0, 31, 31)) === 0,
        "contiguous fill crossed the empty canvas"
      );
      await page.locator("#btn-undo").click();
      const nearAfterUndo = await samplePixel(page, 0, 5, 4);
      assert(
        nearAfterUndo === 0xff6e6e6e,
        `undo did not restore the near color (${nearAfterUndo.toString(16)})`
      );

      await page.locator("#fill-tolerance").evaluate((el) => {
        el.value = "0";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-tool="fill"]').click();
      await page.locator('[data-fill-mode="global"]').click();
      assert(
        (await page.locator('[data-fill-mode="global"]').getAttribute("aria-pressed")) === "true",
        "global fill mode did not stick"
      );
      await clickCanvasPixel(page, 20, 20);
      assert(
        (await samplePixel(page, 0, 31, 31)) === 0xff00ff00,
        "global fill did not reach the far corner"
      );
      await page.locator("#btn-undo").click();
      assert((await samplePixel(page, 0, 31, 31)) === 0, "undo did not clear the global fill");

      // Eyedropper "current layer" differs from composite: red under blue.
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 2, 2);
      await page.locator("#layer-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 2, 2);
      await page.locator('.layer-row[data-index="0"] .name').click();
      await page.locator('[data-tool="eyedropper"]').click();
      await page.locator('[data-tool="eyedropper"]').click();
      assert(await page.locator("#sample-controls").isVisible(), "sample controls missing");
      await page.locator('[data-sample="layer"]').click();
      assert(
        (await page.locator('[data-sample="layer"]').getAttribute("aria-pressed")) === "true",
        "current-layer sampling did not stick"
      );
      await clickCanvasPixel(page, 2, 2);
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 8, 8);
      assert(
        (await samplePixel(page, 0, 8, 8)) === 0xff0000ff,
        "current-layer eyedropper did not pick the lower red"
      );
    });

    await runStep("fill samples the composite or the current layer", async () => {
      await newCanvas(page, 16, 16, "fillsample");
      await openTool(page, "line");
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await setForegroundHex(page, "#ff0000");
      // A continuous red barrier on the bottom layer, then a transparent top.
      await dragPixels(page, 8, 0, 8, 15, 8);
      assert((await samplePixel(page, 0, 8, 5)) === 0xff0000ff, "barrier missing");
      await page.locator("#layer-add").click();

      await page.locator('[data-tool="fill"]').click();
      if (await page.locator("#tool-popover").isHidden()) {
        await page.locator('[data-tool="fill"]').click();
      }
      assert(await page.locator("#fill-controls").isVisible(), "fill controls missing");
      await page.locator('[data-fill-mode="contiguous"]').click();
      await page.locator('[data-fill-sample="composite"]').click();
      await setForegroundHex(page, "#00ff00");
      await clickCanvasPixel(page, 2, 2);
      assert(
        (await samplePixel(page, 0, 2, 2)) === 0xff00ff00,
        "composite fill did not paint the left side"
      );
      assert(
        (await samplePixel(page, 0, 12, 2)) === 0,
        "composite fill crossed the lower-layer barrier"
      );
      await page.locator("#btn-undo").click();
      if (await page.locator("#tool-popover").isHidden()) {
        await page.locator('[data-tool="fill"]').click();
      }
      await page.locator('[data-fill-sample="layer"]').click();
      await clickCanvasPixel(page, 2, 2);
      assert(
        (await samplePixel(page, 0, 12, 2)) === 0xff00ff00,
        "current-layer fill should ignore the lower-layer barrier"
      );
      // Leave the next test with pencil active and no flyout open.
      await page.locator('[data-tool="pencil"]').click();
      if (await page.locator("#tool-popover").isVisible()) {
        await page.keyboard.press("Escape");
      }
    });

    await runStep("color panel edits HSV/RGB/HEX and exports a palette", async () => {
      await newCanvas(page, 32, 32, "colors");
      await page.evaluate(() => window.__setTimelineOpen(false));
      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="square"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "255";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#color-pin").click();
      assert(await page.locator("#color-popover").isVisible(), "colour flyout did not open");
      assert(await page.locator("#color-hex").isVisible(), "color editor is not in the flyout");
      const colorGeo = await page.evaluate(() => {
        const pin = document.querySelector("#color-pin").getBoundingClientRect();
        const pop = document.querySelector("#color-popover").getBoundingClientRect();
        const top = document.querySelector("#topbar").getBoundingClientRect();
        return { pinRight: pin.right, left: pop.left, right: pop.right, top: pop.top, topbar: top.bottom, w: innerWidth };
      });
      assert(colorGeo.left >= colorGeo.pinRight - 1, "colour flyout is not beside the pin");
      assert(colorGeo.right <= colorGeo.w + 1, "colour flyout leaves the viewport");
      assert(colorGeo.top >= colorGeo.topbar - 1, "colour flyout covers the topbar");

      await page.locator("#color-hex").evaluate((el) => {
        el.value = "#3366cc";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await clickCanvasPixel(page, 24, 24);
      assert(
        (await samplePixel(page, 0, 24, 24)) === 0xffcc6633,
        "HEX edit did not reach the canvas"
      );

      await page.locator("#color-pin").click();
      await page.locator("#color-h").evaluate((el) => {
        el.value = "0";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const svBox = await page.locator("#color-sv").boundingBox();
      await page.mouse.click(svBox.x + svBox.width - 2, svBox.y + 2);
      await clickCanvasPixel(page, 26, 26);
      const hsvPixel = await samplePixel(page, 0, 26, 26);
      assert(
        (hsvPixel & 0xff) > 240 && ((hsvPixel >> 8) & 0xff) < 8 && ((hsvPixel >> 16) & 0xff) < 8,
        `SV edit did not reach red (${hsvPixel.toString(16)})`
      );

      // Keyboard-accessible S/V ranges preserve hue when value drops to zero.
      await page.locator("#color-h").evaluate((el) => {
        el.value = "200";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      for (const [id, value] of [["#color-s-range", "100"], ["#color-v-range", "0"]]) {
        await page.locator(id).evaluate((el, next) => {
          el.value = next;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }, value);
      }
      await page.locator("#color-v-range").evaluate((el) => {
        el.value = "100";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const preservedHex = await page.locator("#color-hex").inputValue();
      assert(
        parseInt(preservedHex.slice(5, 7), 16) > 200,
        `hue 200 did not survive to blue (${preservedHex})`
      );
      await page.locator("#color-pin").click();
      await page.locator("#color-sv").focus();
      await page.keyboard.press("ArrowLeft");
      const keyboardHex = await page.locator("#color-hex").inputValue();
      const active = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
      assert(
        keyboardHex !== preservedHex,
        `SV canvas is not keyboard operable (${preservedHex} -> ${keyboardHex}, focus ${active})`
      );

      await page.locator("#color-a").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickCanvasPixel(page, 18, 18);
      const translucent = await samplePixel(page, 0, 18, 18);
      assert(((translucent >> 24) & 0xff) === 128, "alpha edit did not reach the stroke");

      for (const [id, value] of [["#color-r", "10"], ["#color-g", "20"], ["#color-b", "30"]]) {
        await page.locator(id).evaluate((el, next) => {
          el.value = next;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, value);
      }
      await clickCanvasPixel(page, 22, 22);
      const rgbPixel = await samplePixel(page, 0, 22, 22);
      assert(
        rgbPixel === 0x801e140a,
        `RGB inputs did not reach the canvas (${rgbPixel.toString(16)})`
      );

      // Out-of-range RGB is clamped instead of poisoning the colour state.
      await page.locator("#color-r").evaluate((el) => {
        el.value = "999";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.blur();
      });
      assert((await page.locator("#color-r").inputValue()) === "255", "RGB was not clamped");
      await page.locator("#color-g").evaluate((el) => {
        el.value = "-5";
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.blur();
      });
      assert((await page.locator("#color-g").inputValue()) === "0", "negative RGB was not clamped");

      await page.locator("#color-pin").click();
      await page.locator("#color-swap").click();
      assert(
        (await page.locator("#color-hex").inputValue()).toLowerCase() === "#ffffff",
        "swap did not move the background to foreground"
      );
      await page.locator("#bg-chip").click();
      assert(
        (await page.locator("#bg-chip").getAttribute("aria-pressed")) === "true" &&
          (await page.locator("#fg-chip").getAttribute("aria-pressed")) === "false",
        "chip aria-pressed did not follow the active colour"
      );
      await page.locator("#color-reset").click();
      assert(
        (await page.locator("#color-hex").inputValue()).toLowerCase() === "#ffffff",
        "reset did not restore white background"
      );
      await page.locator("#fg-chip").click();
      assert(
        (await page.locator("#color-hex").inputValue()).toLowerCase() === "#000000",
        "reset did not restore black foreground"
      );
      assert(
        (await page.locator("#recent-colors .recent-swatch").count()) > 0,
        "recent colours are empty"
      );
      const recentStored = await page.evaluate(() =>
        JSON.parse(localStorage.getItem("pixeltool:recent-colors") || "[]")
      );
      assert(recentStored.length > 0, "recent colours were not persisted");

      const beforePreset = await page.evaluate(() =>
        JSON.parse(window.__pt.session().palette_json())
      );
      await page.locator("#palette-preset").selectOption("pico8");
      await waitToast(page, "已替换");
      const pico = await page.evaluate(() => JSON.parse(window.__pt.session().palette_json()));
      assert(pico.length === 16 && pico[0] === "#000000ff", "PICO-8 preset not applied");
      assert((await page.locator("#palette-preset").inputValue()) === "pico8",
        "preset select did not keep the applied palette name");
      await page.locator("#btn-undo").click();
      assert((await page.locator("#palette-preset").inputValue()) !== "pico8",
        "preset select still claims PICO-8 after undo");
      assert(
        JSON.stringify(await page.evaluate(() => JSON.parse(window.__pt.session().palette_json()))) ===
          JSON.stringify(beforePreset),
        "preset replacement was not one undo step"
      );

      await page.locator("#color-pin").click();
      await page.locator("#fg-chip").click();
      await page.locator("#color-hex").evaluate((el) => {
        el.value = "#112233";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await page.keyboard.press("x");
      assert(
        (await page.locator("#color-hex").inputValue()).toLowerCase() === "#ffffff",
        "X did not swap foreground/background"
      );
      await page.keyboard.press("d");
      assert(
        (await page.locator("#color-hex").inputValue()).toLowerCase() === "#000000",
        "D did not reset black/white"
      );

      await page.locator("#color-more").click();
      assert(
        (await page.evaluate(() => document.activeElement?.id)) === "palette-import",
        "more menu did not focus its first item"
      );
      await page.keyboard.press("ArrowDown");
      assert(
        (await page.evaluate(() => document.activeElement?.id)) === "palette-export",
        "menu arrow navigation failed"
      );
      await page.keyboard.press("Escape");
      assert(await page.locator("#color-more-menu").isHidden(), "Escape did not close the menu");
      assert(await page.locator("#color-popover").isVisible(), "Escape closed the whole flyout");
      assert(
        (await page.evaluate(() => document.activeElement?.id)) === "color-more",
        "Escape did not return focus to the trigger"
      );
      await page.locator("#color-more").click();
      const downloadPromise = page.waitForEvent("download");
      await page.locator("#palette-export").click();
      const download = await downloadPromise;
      assert(
        download.suggestedFilename().endsWith(".gpl"),
        "palette export did not produce a .gpl file"
      );
      const gplText = readFileSync(await download.path(), "utf8");
      assert(gplText.startsWith("GIMP Palette\n"), "export is not a GIMP palette");
      assert(gplText.split("\n").length >= 20, "export lost palette entries");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.querySelector("#color-popover").hidden);
      await page.locator("#color-pin").click();
      assert(await page.locator("#color-popover").isVisible(), "colour pin did not open the flyout");
      assert(await page.locator("#color-hex").isVisible(), "colour editor missing on mobile");

      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForFunction(() => document.querySelector("#color-popover").hidden);
      await page.locator("#color-pin").click();
      const landscape = await page.evaluate(() => {
        const tools = document.querySelector("#tools").getBoundingClientRect();
        const pop = document.querySelector("#color-popover").getBoundingClientRect();
        return { toolsRight: tools.right, popLeft: pop.left, popRight: pop.right, width: innerWidth };
      });
      assert(
        landscape.popLeft >= landscape.toolsRight + 8,
        `landscape colour flyout touches the tool rail: ${JSON.stringify(landscape)}`
      );
      assert(landscape.popRight <= landscape.width + 1, "landscape colour flyout leaves the viewport");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("colour flyout fits and scrolls with a full palette", async () => {
      await newCanvas(page, 16, 16, "colorfit");
      const measure = () => page.evaluate(() => {
        const pop = document.querySelector("#color-popover");
        const rect = pop.getBoundingClientRect();
        const actions = ["#palette-add", "#palette-remove", "#palette-left", "#palette-right"]
          .map((id) => document.querySelector(id));
        const preset = document.querySelector("#palette-preset");
        return {
          bottom: rect.bottom,
          top: rect.top,
          viewH: innerHeight,
          scrollH: pop.scrollHeight,
          clientH: pop.clientHeight,
          overflow: getComputedStyle(pop).overflowY,
          actionTops: actions.map((el) => Math.round(el.getBoundingClientRect().top)),
          actionWidths: actions.map((el) => Math.round(el.getBoundingClientRect().width)),
          presetTop: Math.round(preset.getBoundingClientRect().top),
          presetWidth: Math.round(preset.getBoundingClientRect().width),
          popWidth: Math.round(rect.width),
        };
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator("#color-pin").click();
      for (let i = 0; i < 16; i += 1) await page.locator("#palette-add").click();
      let box = await measure();
      assert(box.bottom <= box.viewH - 15, `phone colour flyout bottom ${box.bottom}/${box.viewH}`);
      assert(new Set(box.actionTops).size === 1, `phone palette actions wrapped: ${box.actionTops}`);
      assert(box.presetTop < Math.min(...box.actionTops), "phone palette preset is not on its own row");
      assert(box.presetWidth >= box.popWidth - 28, `phone palette preset is too narrow: ${box.presetWidth}/${box.popWidth}`);
      assert(Math.min(...box.actionWidths) >= 48, `phone palette actions are too narrow: ${box.actionWidths}`);
      await page.keyboard.press("Escape");

      await page.setViewportSize({ width: 844, height: 390 });
      await page.locator("#color-pin").click();
      box = await measure();
      assert(box.bottom <= box.viewH - 15, `landscape colour flyout bottom ${box.bottom}/${box.viewH}`);
      assert(box.overflow === "auto" && box.scrollH > box.clientH, "landscape colour flyout is not scrollable");
      assert(new Set(box.actionTops).size === 1, `landscape palette actions wrapped: ${box.actionTops}`);
      assert(box.presetTop < Math.min(...box.actionTops), "landscape palette preset is not on its own row");
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("portrait selection status stays clear of the tool rail", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await newCanvas(page, 32, 32, "statuswrap");
      await page.locator('[data-tool="select"]').click();
      const view = await page.locator("#view").boundingBox();
      await page.mouse.move(view.x + view.width / 2 - 40, view.y + view.height / 2 - 40);
      await page.mouse.down();
      await page.mouse.move(view.x + view.width / 2 + 40, view.y + view.height / 2 + 40, { steps: 6 });
      await page.mouse.up();
      assert(await page.locator("#status-selection").isVisible(), "selection status is hidden");

      const layout = await page.evaluate(() => {
        const rect = (selector) => {
          const box = document.querySelector(selector).getBoundingClientRect();
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
        };
        return {
          tools: rect("#tools"),
          bar: rect("#statusbar"),
          selection: rect("#status-selection"),
          width: innerWidth,
          height: innerHeight,
        };
      });
      assert(
        layout.bar.left >= layout.tools.right + 6,
        `status bar overlaps the tool rail: ${JSON.stringify(layout)}`
      );
      assert(
        layout.selection.left >= layout.tools.right + 6,
        `selection status overlaps the tool rail: ${JSON.stringify(layout)}`
      );
      assert(
        layout.selection.right <= layout.width + 1 && layout.selection.bottom < layout.height,
        `selection status leaves the viewport: ${JSON.stringify(layout)}`
      );
      await page.setViewportSize({ width: 1280, height: 800 });
    });

    await runStep("recent colours survive a reload", async () => {
      await page.reload();
      await waitSession(page);
      await page.locator("#color-pin").click();
      assert(
        (await page.locator("#recent-colors .recent-swatch").count()) > 0,
        "recent colours did not survive reload"
      );
      await page.keyboard.press("Escape");
    });

    await runStep("tool rail keeps common tools and promotes hidden tools", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(() => localStorage.removeItem("pixeltool:tools:visible"));
      await page.reload();
      await waitSession(page);
      await page.waitForTimeout(200);
      assert(await page.locator("#tools-more").isVisible(), "more tools button is missing");
      assert(
        !(await page.locator('[data-tool="select-wand"]').isVisible()),
        "wand should start in 更多"
      );
      await page.locator("#tools-more").click();
      await page.waitForSelector("#tools-more-pop:not([hidden])");
      await page.locator('#tools-more-pop [data-more-tool="select-wand"]').click();
      assert(
        await page.evaluate(() => document.querySelector('[data-tool="select-wand"]').classList.contains("active")),
        "hidden tool did not become active"
      );
      await page.keyboard.press("Escape");
      await page.locator("#tools-more").click();
      await page.locator("#tools-more-edit").click();
      await page.locator('#tools-more-pop [data-more-tool="select-wand"]').click();
      assert(await page.locator('[data-tool="select-wand"]').isVisible(), "wand not promoted");
      await page.locator("#tools-more-edit").click();
      await page.keyboard.press("Escape");
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:tools:visible") || "[]"));
      assert(stored.includes("select-wand"), "promotion not stored");
      await page.reload();
      await waitSession(page);
      await page.waitForTimeout(200);
      assert(await page.locator('[data-tool="select-wand"]').isVisible(), "promotion did not survive reload");
      await page.evaluate(() => localStorage.removeItem("pixeltool:tools:visible"));
      await page.reload();
      await waitSession(page);
      await page.waitForTimeout(200);
      assert(!(await page.locator('[data-tool="select-wand"]').isVisible()), "wand did not return to 更多");
    });

    await runStep("author profile adds signature and metadata to exports", async () => {
      await newCanvas(page, 16, 16, "author-export");
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(() => window.__openSettings("author"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.locator("#author-name").fill("Ada");
      await page.locator("#author-handle").fill("@ada");
      await page.locator("#author-license").fill("CC0");
      const signature = Buffer.alloc(2 * 2 * 4);
      for (let i = 0; i < signature.length; i += 4) {
        signature[i] = 255;
        signature[i + 3] = 255;
      }
      await page.setInputFiles("#author-signature-file", {
        name: "sign.png",
        mimeType: "image/png",
        buffer: rgbaPng(2, 2, signature),
      });
      await page.waitForFunction(() => !document.querySelector("#author-signature-preview").hidden);
      await page.locator("#author-save").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("作者档案已保存"));
      await page.locator("#settings-close").click();
      await page.waitForTimeout(200);

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-background").selectOption("transparent");
      assert(await page.locator("#export-watermark").isChecked(), "publish preset did not enable the watermark");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const bytes = readFileSync(await download.path());
      assert(bytes.includes(Buffer.from("Author")) && bytes.includes(Buffer.from("Ada"))
        && bytes.includes(Buffer.from("CC0")), "PNG did not carry author metadata");
      const red = await pngPixel(page, bytes, 12, 12);
      assert(red[0] === 255 && red[1] === 0 && red[2] === 0,
        `signature image did not win over text: ${JSON.stringify(red)}`);
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "author watermark changed the document hash");
      // Text fallback still renders when the signature is removed.
      await page.evaluate(() => {
        const profile = JSON.parse(localStorage.getItem("pixeltool:author"));
        profile.signature = "";
        localStorage.setItem("pixeltool:author", JSON.stringify(profile));
      });
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-background").selectOption("transparent");
      const [textDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const textBytes = readFileSync(await textDownload.path());
      assert(textBytes.length > 100, "text fallback produced no PNG");
      // The project manifest carries the author profile as metadata.
      await page.evaluate(() => window.__pt.forceSaveForTest());
      const authored = await context.newPage();
      try {
        await authored.goto(`${base}/?debug=1`);
        await waitSession(authored);
        const storedAuthor = await authored.evaluate(() => window.__pt.session().project_author_json());
        assert(storedAuthor.includes("Ada") && storedAuthor.includes("CC0"),
          `project manifest lost the author: ${storedAuthor}`);
      } finally {
        await authored.close();
      }
      await page.evaluate(() => localStorage.removeItem("pixeltool:author"));
    });

    await runStep("trace preset embeds an invisible id and records a local ledger", async () => {
      await newCanvas(page, 16, 16, "trace-export");
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-preset").selectOption("trace");
      assert(await page.locator("#export-trace").isChecked(), "trace preset did not enable the invisible id");
      assert((await page.locator("#export-background").inputValue()) === "transparent",
        "trace preset did not switch to a transparent background");
      const id = (await page.locator("#export-trace-id").textContent()).trim();
      assert(/^[0-9a-f]{16}$/.test(id), `invalid trace id: ${id}`);
      await page.locator("#export-trace-recipient").fill("client-A");
      await page.locator("#export-scale").selectOption("1");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const bytes = readFileSync(await download.path());
      assert(bytes.includes(Buffer.from("Export-ID")) && bytes.includes(Buffer.from(id)),
        "PNG did not carry the Export-ID metadata");
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "trace export changed the document hash");
      const ledger = await page.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:trace-ledger") || "[]"));
      assert(ledger.length === 1 && ledger[0].id === id && ledger[0].recipient === "client-A"
        && ledger[0].file.endsWith(".png"), `trace ledger missing entry: ${JSON.stringify(ledger)}`);

      // GIF and opaque backgrounds must be refused before any download.
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-preset").selectOption("trace");
      await page.locator("#export-format").selectOption("gif");
      await page.locator("#export-run").click();
      await waitToast(page, "GIF 不支持追踪 ID");
      assert(await page.locator("#export-dialog").isVisible(), "GIF refusal closed the export dialog");
      await page.locator("#export-format").selectOption("png");
      await page.locator("#export-background").selectOption("document");
      await page.locator("#export-run").click();
      await waitToast(page, "追踪 ID 需要透明背景");
      await page.locator("#export-cancel").click();

      await page.evaluate(() => window.__openSettings("author"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      assert((await page.locator("#author-trace-count").textContent()).includes("1"),
        "author settings did not show the ledger count");
      await page.locator("#author-trace-clear").click();
      await page.locator("#author-trace-clear").click();
      await page.waitForTimeout(150);
      assert((await page.evaluate(() => JSON.parse(localStorage.getItem("pixeltool:trace-ledger") || "[]"))).length === 0,
        "trace ledger was not cleared");
      await page.locator("#settings-close").click();
    });

    await runStep("display renders dirty regions and coalesces pointer frames", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 64, 64, "perf-region");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "1";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const result = await page.evaluate(async () => {
        const session = window.__pt.session();
        const proto = Object.getPrototypeOf(session);
        let calls = 0;
        const orig = proto.render_region;
        proto.render_region = function (...args) {
          calls += 1;
          return orig.apply(this, args);
        };
        const view = document.querySelector("#view");
        const box = view.getBoundingClientRect();
        const r = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const at = (px, py) => ({
          clientX: box.left + r.x + (px + 0.5) * zoom,
          clientY: box.top + r.y + (py + 0.5) * zoom,
        });
        const fire = (type, px, py, extra) => view.dispatchEvent(new PointerEvent(type, {
          ...at(px, py),
          pointerId: 99,
          pointerType: "mouse",
          isPrimary: true,
          bubbles: true,
          cancelable: true,
          ...extra,
        }));
        fire("pointerdown", 10, 10, { button: 0, buttons: 1 });
        const startCalls = calls;
        const before = window.__pt.renderStats();
        for (let i = 1; i <= 8; i += 1) fire("pointermove", 10 + i, 10, { buttons: 1 });
        const syncMoves = calls - startCalls;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const frameCalls = calls - startCalls;
        const during = window.__pt.renderStats();
        fire("pointerup", 18, 10, { button: 0, buttons: 0 });
        proto.render_region = orig;
        const after = window.__pt.renderStats();
        const sample = session.sample(0, 14, 10);
        return { syncMoves, frameCalls, before, during, after, sample };
      });
      assert(result.syncMoves === 0, `pointermove rendered synchronously ${result.syncMoves} times`);
      assert(result.frameCalls === 1, `expected 1 coalesced render, got ${result.frameCalls}`);
      assert(
        result.during.partial === result.before.partial + 1,
        "pointermove render did not use a partial dirty region"
      );
      assert(
        result.during.lastRect
          && result.during.lastRect[2] < 32
          && result.during.lastRect[3] < 32,
        `dirty rect is not a small region: ${JSON.stringify(result.during.lastRect)}`
      );
      assert((result.sample >>> 24) !== 0, "synthetic stroke did not commit");
      assert(
        result.during.bytes - result.before.bytes < 4096,
        `stroke transferred ${result.during.bytes - result.before.bytes} bytes, expected a small region`
      );
      const viewPixel = await page.evaluate(({ x, y }) => {
        const view = document.querySelector("#view");
        const rect = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const dpr = window.devicePixelRatio || 1;
        const ctx = view.getContext("2d");
        const sx = Math.floor((rect.x + (x + 0.5) * zoom) * dpr);
        const sy = Math.floor((rect.y + (y + 0.5) * zoom) * dpr);
        return [...ctx.getImageData(sx, sy, 1, 1).data];
      }, { x: 14, y: 10 });
      assert(
        viewPixel[0] < 80 && viewPixel[1] < 80 && viewPixel[2] < 80,
        `view canvas did not show the stroke: ${viewPixel}`
      );
    });

    await runStep("thumbnail refresh coalesces rapid edits", async () => {
      await newCanvas(page, 64, 64, "perf-thumbs");
      if (!(await page.locator("#timeline").evaluate((el) => el.classList.contains("open")))) {
        await page.evaluate(() => window.__setTimelineOpen(true));
      }
      await page.waitForSelector('.frame-block[data-index="0"] canvas.frame-thumb');
      await page.waitForTimeout(80);
      const calls = await page.evaluate(async () => {
        const session = window.__pt.session();
        const proto = Object.getPrototypeOf(session);
        const counts = { frame: 0, layer: 0 };
        const origFrame = proto.frame_thumbnail;
        const origLayer = proto.layer_thumbnail;
        proto.frame_thumbnail = function (...args) {
          counts.frame += 1;
          return origFrame.apply(this, args);
        };
        proto.layer_thumbnail = function (...args) {
          counts.layer += 1;
          return origLayer.apply(this, args);
        };
        const view = document.querySelector("#view");
        const box = view.getBoundingClientRect();
        const r = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const fire = (type, px, py, extra) => {
          const clientX = box.left + r.x + (px + 0.5) * zoom;
          const clientY = box.top + r.y + (py + 0.5) * zoom;
          view.dispatchEvent(new PointerEvent(type, {
            clientX,
            clientY,
            pointerId: 98,
            pointerType: "mouse",
            isPrimary: true,
            bubbles: true,
            cancelable: true,
            ...extra,
          }));
        };
        for (let i = 0; i < 4; i += 1) {
          fire("pointerdown", 4 + i * 2, 4, { button: 0, buttons: 1 });
          fire("pointerup", 4 + i * 2, 4, { button: 0, buttons: 0 });
        }
        await new Promise((resolve) => setTimeout(resolve, 320));
        proto.frame_thumbnail = origFrame;
        proto.layer_thumbnail = origLayer;
        return counts;
      });
      assert(calls.layer === 1, `layer thumbnail repainted ${calls.layer} times, expected 1`);
      assert(calls.frame === 1, `frame thumbnail repainted ${calls.frame} times, expected 1`);
    });

    await runStep("1024x64 editing fits the interactive frame budget", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 1024, 1024, "perf-1024");
      const setup = await page.evaluate(() => {
        const session = window.__pt.session();
        for (let i = 2; i <= 64; i += 1) session.add_layer(`L${i}`);
        const started = performance.now();
        for (let i = 0; i < 64; i += 1) {
          const packed = (0xff000000
            | (((i * 7) & 255) << 16)
            | (((i * 13) & 255) << 8)
            | ((i * 29) & 255)) >>> 0;
          session.flood_fill_ex(i, 0, 0, 0, packed, false, 0, false);
        }
        const fillsMs = performance.now() - started;
        const fullStarted = performance.now();
        window.__pt.refreshCanvas();
        const fullMs = performance.now() - fullStarted;
        return {
          layers: JSON.parse(session.layers_json()).length,
          fillsMs,
          fullMs,
          fullStats: window.__pt.renderStats(),
        };
      });
      assert(setup.layers === 64, `expected 64 layers, got ${setup.layers}`);
      assert(
        setup.fullStats.lastRect && setup.fullStats.lastRect[2] === 1024,
        `first render was not a full frame: ${JSON.stringify(setup.fullStats.lastRect)}`
      );

      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "4";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const perf = await page.evaluate(async () => {
        const view = document.querySelector("#view");
        const box = view.getBoundingClientRect();
        const r = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const at = (px, py) => ({
          clientX: box.left + r.x + (px + 0.5) * zoom,
          clientY: box.top + r.y + (py + 0.5) * zoom,
        });
        const fire = (type, px, py, extra) => view.dispatchEvent(new PointerEvent(type, {
          ...at(px, py),
          pointerId: 97,
          pointerType: "mouse",
          isPrimary: true,
          bubbles: true,
          cancelable: true,
          ...extra,
        }));
        const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const frames = [];
        const frameGaps = [];
        fire("pointerdown", 100, 100, { button: 0, buttons: 1 });
        await raf();
        await raf();
        let prev = window.__pt.renderStats();
        let lastTime = performance.now();
        for (let i = 1; i <= 90; i += 1) {
          fire("pointermove", 100 + i * 4, 100 + ((i % 20) - 10) * 2, { buttons: 1 });
          await raf();
          const now = performance.now();
          frameGaps.push(now - lastTime);
          lastTime = now;
          const stats = window.__pt.renderStats();
          frames.push({
            total: stats.renderMs - prev.renderMs + stats.drawMs - prev.drawMs,
            bytes: stats.bytes - prev.bytes,
          });
          prev = stats;
        }
        fire("pointerup", 460, 100, { button: 0, buttons: 0 });
        await raf();
        const wheelFrames = [];
        for (let i = 0; i < 30; i += 1) {
          const c = at(500, 500);
          view.dispatchEvent(new WheelEvent("wheel", {
            ...c,
            deltaY: i % 2 ? 120 : -120,
            bubbles: true,
            cancelable: true,
          }));
          await raf();
          const stats = window.__pt.renderStats();
          wheelFrames.push(stats.renderMs - prev.renderMs + stats.drawMs - prev.drawMs);
          prev = stats;
        }
        const pct = (values, p) => {
          const sorted = [...values].sort((a, b) => a - b);
          return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
        };
        const totals = frames.map((f) => f.total);
        const bytes = frames.map((f) => f.bytes);
        return {
          p50: pct(totals, 0.5),
          p95: pct(totals, 0.95),
          max: Math.max(...totals),
          wheelP95: pct(wheelFrames, 0.95),
          avgBytes: bytes.reduce((a, b) => a + b, 0) / bytes.length,
          maxBytes: Math.max(...bytes),
          frameP95: pct(frameGaps, 0.95),
          fps: 1000 / (frameGaps.reduce((a, b) => a + b, 0) / frameGaps.length),
        };
      });
      console.log(
        `perf 1024²×64: full=${setup.fullMs.toFixed(1)}ms fills=${setup.fillsMs.toFixed(0)}ms`
          + ` stroke p50=${perf.p50.toFixed(2)}ms p95=${perf.p95.toFixed(2)}ms max=${perf.max.toFixed(2)}ms`
          + ` avgBytes=${perf.avgBytes.toFixed(0)} maxBytes=${perf.maxBytes}`
          + ` wheelP95=${perf.wheelP95.toFixed(2)}ms fps=${perf.fps.toFixed(1)} frameP95=${perf.frameP95.toFixed(1)}ms`
      );
      assert(perf.p95 <= 16, `stroke frame p95 ${perf.p95.toFixed(2)}ms exceeds 16ms`);
      assert(perf.wheelP95 <= 16, `wheel/zoom frame p95 ${perf.wheelP95.toFixed(2)}ms exceeds 16ms`);
      assert(perf.maxBytes < 256 * 1024, `dirty region transfer ${perf.maxBytes} bytes exceeds 256 KiB`);
      assert(perf.avgBytes < 128 * 1024, `average transfer ${perf.avgBytes} bytes is not a dirty region`);
    });

    await runStep("mobile settings keep close/back on the left and back closes layers", async () => {
      const mctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
      });
      const mp = await mctx.newPage();
      mp.on("pageerror", (error) => pageErrors.push(String(error)));
      await mp.goto(`${base}/?debug=1`);
      await waitSession(mp);
      await mp.locator("#btn-home").click();
      await mp.waitForSelector("#projects-dialog:not([hidden])");
      await mp.locator("#projects-new").click();
      await mp.waitForSelector("#new-dialog:not([hidden])");
      const preview = await mp.evaluate(() => {
        const dialog = document.querySelector("#new-dialog .dialog").getBoundingClientRect();
        const box = document.querySelector("#new-preview-box").getBoundingClientRect();
        return { box: box.width, bottom: dialog.bottom, view: innerHeight, focus: document.activeElement?.id };
      });
      assert(preview.box <= 66, `mobile new-project preview is ${preview.box}px, expected <=66px`);
      assert(preview.bottom <= preview.view, `mobile new-project dialog overflows: ${preview.bottom}/${preview.view}`);
      assert(preview.focus !== "new-width", "mobile new-project dialog auto-focused an input");
      await mp.locator("#new-cancel").click();
      await mp.waitForTimeout(150);
      await mp.locator("#gallery-settings").click();
      await mp.waitForSelector("#settings-dialog:not([hidden])");
      const root = await mp.evaluate(() => {
        const close = document.querySelector("#settings-close").getBoundingClientRect();
        return { closeLeft: close.left, backHidden: document.querySelector("#settings-back").hidden };
      });
      assert(root.closeLeft < 24 && root.backHidden, `mobile settings header wrong: ${JSON.stringify(root)}`);
      await mp.locator('[data-settings-cat="storage"]').click();
      await mp.waitForTimeout(100);
      assert(await mp.locator("#settings-back").isVisible(), "mobile settings detail back button not visible");
      assert(await mp.locator("#settings-close").isHidden(), "mobile settings detail still shows the close button");
      await mp.goBack();
      await mp.waitForTimeout(150);
      assert(
        await mp.evaluate(() => !document.querySelector("#settings-shell").classList.contains("cat-open")
          && !document.querySelector("#settings-dialog").hidden),
        "back did not return to settings categories"
      );
      await mp.goBack();
      await mp.waitForTimeout(150);
      assert(await mp.locator("#settings-dialog").isHidden(), "second back did not close settings");
      await mctx.close();
    });

    await runStep("timeline stays fully closed by default and more menu toggles it", async () => {
      const tctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
      });
      const tp = await tctx.newPage();
      tp.on("pageerror", (error) => pageErrors.push(String(error)));
      await tp.goto(`${base}/`);
      await tp.waitForSelector("#projects-dialog:not([hidden])");
      await tp.locator("#projects-new").click();
      await tp.waitForSelector("#new-dialog:not([hidden])");
      await tp.locator("#new-create").click();
      await tp.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      await tp.waitForFunction(() => !document.querySelector("#timeline").classList.contains("open")
        && getComputedStyle(document.querySelector("#timeline")).display === "none");
      const initial = await tp.evaluate(() => ({
        capsule: Boolean(document.querySelector("#timeline-toggle")),
        label: document.querySelector("#btn-timeline-toggle span")?.textContent,
      }));
      assert(!initial.capsule, "fresh project still renders a minimized timeline capsule");
      assert(initial.label === "显示时间轴", `more menu label should start 显示时间轴, got ${initial.label}`);

      await tp.locator("#btn-more").click();
      await tp.waitForSelector("#more-menu:not([hidden])");
      await tp.locator("#btn-timeline-toggle").click();
      await tp.waitForFunction(() => document.querySelector("#timeline").classList.contains("open"));
      const opened = await tp.evaluate(() => ({
        label: document.querySelector("#btn-timeline-toggle span")?.textContent,
        title: document.querySelector("#btn-timeline-toggle")?.title,
        menuHidden: document.querySelector("#more-menu").hidden,
        closeTitle: document.querySelector("#timeline-close")?.title,
      }));
      assert(opened.label === "关闭时间轴" && opened.title === "关闭时间轴",
        `open timeline label wrong: ${JSON.stringify(opened)}`);
      assert(opened.menuHidden, "more menu stayed open after showing timeline");
      assert(opened.closeTitle === "关闭时间轴", `timeline close title wrong: ${opened.closeTitle}`);

      await tp.locator("#frame-add").click();
      await tp.locator("#btn-play").click();
      assert(await tp.evaluate(() => document.querySelector("#btn-play").classList.contains("playing")),
        "playback did not start");
      await tp.locator("#timeline-close").click();
      await tp.waitForFunction(() => !document.querySelector("#timeline").classList.contains("open"));
      const closed = await tp.evaluate(() => ({
        label: document.querySelector("#btn-timeline-toggle span")?.textContent,
        playing: document.querySelector("#btn-play").classList.contains("playing"),
        display: getComputedStyle(document.querySelector("#timeline")).display,
        capsule: Boolean(document.querySelector("#timeline-toggle")),
      }));
      assert(closed.label === "显示时间轴", `closed timeline label wrong: ${closed.label}`);
      assert(!closed.playing, "closing the timeline did not stop playback");
      assert(closed.display === "none" && !closed.capsule, "closed timeline still shows a minimized capsule");

      await tp.setViewportSize({ width: 844, height: 390 });
      await tp.waitForTimeout(120);
      assert(!(await tp.evaluate(() => Boolean(document.querySelector("#timeline-toggle")))),
        "landscape still renders a minimized timeline capsule");
      await tctx.close();
    });

    await runStep("service worker serves the app offline", async () => {
      const offlineContext = await browser.newContext({ acceptDownloads: true });
      const offlinePage = await offlineContext.newPage();
      offlinePage.on("pageerror", (error) => pageErrors.push(String(error)));
      await offlinePage.goto(`${base}/?debug=1`);
      await waitSession(offlinePage);
      await offlinePage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      // First load registers the worker; a reload makes it control the page.
      await offlinePage.reload();
      await waitSession(offlinePage);
      await offlinePage.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, {
        timeout: 10000,
      });

      await offlineContext.setOffline(true);
      await offlinePage.reload();
      await waitSession(offlinePage);
      assert(
        (await offlinePage.evaluate(() => window.__pt.session().canvas_width())) === 64,
        "offline cold start lost the shell"
      );

      const box = await offlinePage.locator("#view").boundingBox();
      await offlinePage.mouse.move(box.x + box.width / 2 - 12, box.y + box.height / 2);
      await offlinePage.mouse.down();
      await offlinePage.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 4 });
      await offlinePage.mouse.up();
      await offlinePage.waitForFunction(
        () => /已保存/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
      const offlineClass = await offlinePage.evaluate(() =>
        document.querySelector("#status-save").classList.contains("offline")
      );
      assert(offlineClass, "offline save state missing");
      await offlineContext.setOffline(false);
      await offlineContext.close();
    });

    assert(externalRequests.length === 0, `unexpected external requests: ${externalRequests.join(" | ")}`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(" | ")}`);
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }

  console.log(`\n${passed.length} browser checks passed`);
}

main().catch((error) => {
  console.error(`e2e failed: ${error.message}`);
  process.exit(1);
});
