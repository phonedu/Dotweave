// Shared browser-acceptance harness: static server, fixtures, DOM/page helpers
// and the ordered check runner. Scenario modules receive one mutable context.

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { deflateRawSync, deflateSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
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
  await page.locator("#import-choose-file").click();
  // A settings import now ends on the settings page. Steps that go on to
  // drive the editor close it here, before the file is even chosen.
  await closeSettings(page);
}

/** Close the settings page; the import that started there ends on it. */
async function closeSettings(page) {
  await page.evaluate(() => {
    const dialog = document.querySelector("#settings-dialog");
    if (dialog) dialog.hidden = true;
  });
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


export {
  ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, closeSettings, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
};
