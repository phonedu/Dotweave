#!/usr/bin/env node
// Generate and verify the self-contained `.pxproj` v10 fixture corpus used by
// format regression tests. Every sample is synthetic: no real artwork or
// third-party assets are included.
//
// Usage:
//   node scripts/make-pxproj-fixtures.mjs           # write fixtures + manifest + README
//   node scripts/make-pxproj-fixtures.mjs --verify  # verify committed files against manifest

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
const MANIFEST = path.join(OUT, "manifest.json");
const README = path.join(OUT, "README.md");

// ---- deterministic byte helpers -----------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function storedDeflate(data) {
  if (data.length === 0) {
    const empty = Buffer.alloc(5);
    empty[0] = 0x01;
    return empty;
  }
  const chunks = [];
  for (let offset = 0; offset < data.length; offset += 65535) {
    const part = data.subarray(offset, Math.min(offset + 65535, data.length));
    const header = Buffer.alloc(5);
    header[0] = offset + part.length >= data.length ? 0x01 : 0x00;
    header.writeUInt16LE(part.length, 1);
    header.writeUInt16LE((~part.length) & 0xffff, 3);
    chunks.push(header, part);
  }
  return Buffer.concat(chunks);
}

function zlibStored(data) {
  const deflate = storedDeflate(data);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(adler32(data), 0);
  return Buffer.concat([Buffer.from([0x78, 0x01]), deflate, tail]);
}

function pngChunk(kind, payload) {
  const type = Buffer.from(kind, "ascii");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(payload.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, payload])), 0);
  return Buffer.concat([head, type, payload, crc]);
}

function encodePng(width, height, rgba) {
  if (rgba.length !== width * height * 4) throw new Error("bad rgba length");
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0; // filter: None
    rgba.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibStored(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = (1 << 5) | 1; // 1980-01-01
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    const compressed = storedDeflate(dataBuf);
    const crc = crc32(dataBuf);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // Deflate (deterministic stored blocks)
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;
const hex = (bytes) => `#${bytes.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

// ---- synthetic images ---------------------------------------------------

function patternImage(width, height, seed) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      if (x === 0 && y === 0) {
        rgba.set([(seed * 31) & 0xff, (seed * 47) & 0xff, (seed * 61) & 0xff, 255], at);
      } else if ((x + y + seed) % 4 === 0) {
        rgba.set([0, 0, 0, 0], at);
      } else {
        rgba.set([
          (x * 37 + seed * 17) & 0xff,
          (y * 53 + seed * 29) & 0xff,
          ((x * 7 + y * 11 + seed * 3) % 256) & 0xff,
          255,
        ], at);
      }
    }
  }
  return { width, height, rgba };
}

function pixelHex(image, x = 0, y = 0) {
  const at = (y * image.width + x) * 4;
  return hex([...image.rgba.subarray(at, at + 4)]);
}

function paletteColors(count) {
  const colors = ["#00000000"];
  for (let i = 1; i < count; i += 1) {
    colors.push(hex([(i * 19 + 7) & 0xff, (i * 43 + 11) & 0xff, (i * 71 + 29) & 0xff, 255]));
  }
  return colors;
}

// ---- sample assembly ----------------------------------------------------

const validSamples = [];
const malformedSamples = [];

function buildValid(spec) {
  const frameIndex = new Map(spec.frames.map((frame, index) => [frame.id, index]));
  const imageByPath = new Map();
  const cels = spec.cels.map((cel) => {
    const entry = {
      id: cel.id,
      layer: cel.layer,
      frame: cel.frame,
      offset: cel.offset,
      image: cel.linkGroup ? `cels/links/${cel.linkGroup}.png` : `cels/${cel.layer}_${frameIndex.get(cel.frame)}.png`,
    };
    if (cel.linkGroup) entry.linkGroup = cel.linkGroup;
    if (cel.extra) Object.assign(entry, cel.extra);
    imageByPath.set(entry.image, cel.imageData);
    return entry;
  });
  const manifest = {
    schemaVersion: 10,
    name: spec.name,
    canvas: { width: spec.width, height: spec.height },
    backgroundColor: spec.backgroundColor ?? "#ffffffff",
    colorMode: "rgba8",
    layers: spec.layers,
    frames: spec.frames,
  };
  if (spec.tags?.length) manifest.tags = spec.tags;
  if (spec.author) manifest.author = spec.author;
  manifest.cels = cels;
  manifest.palette = "palette.json";
  if (spec.projectId) manifest.projectId = spec.projectId;
  if (spec.extraManifest) Object.assign(manifest, spec.extraManifest);

  const palette = { colors: spec.palette.colors };
  if (spec.palette.name !== undefined) palette.name = spec.palette.name;
  if (spec.palette.columns !== undefined) palette.columns = spec.palette.columns;
  if (spec.palette.extra) Object.assign(palette, spec.palette.extra);

  const entries = [
    { name: "manifest.json", data: jsonText(manifest) },
    { name: "palette.json", data: jsonText(palette) },
  ];
  for (const [name, image] of [...imageByPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    entries.push({ name, data: encodePng(image.width, image.height, image.rgba) });
  }
  for (const [name, data] of Object.entries(spec.unknownAssets || {}).sort(([a], [b]) => a.localeCompare(b))) {
    entries.push({ name, data });
  }
  const bytes = buildZip(entries);
  const expected = {
    name: spec.name,
    width: spec.width,
    height: spec.height,
    backgroundColor: manifest.backgroundColor,
    layers: spec.layers.length,
    groups: spec.layers.filter((layer) => layer.isGroup).length,
    frames: spec.frames.length,
    cels: cels.length,
    linkedCels: cels.filter((cel) => cel.linkGroup).length,
    tags: (spec.tags || []).length,
    paletteColors: palette.colors.length,
    paletteName: palette.name ?? null,
    paletteColumns: palette.columns ?? null,
    author: spec.author?.name ?? null,
    projectId: spec.projectId ?? null,
    blendModes: spec.layers.filter((layer) => layer.blend && layer.blend !== "normal").map((layer) => layer.blend),
    features: spec.features || [],
    probes: cels.map((cel) => ({
      id: cel.id,
      layer: cel.layer,
      frame: cel.frame,
      x: 0,
      y: 0,
      rgba: pixelHex(imageByPath.get(cel.image)),
    })),
  };
  validSamples.push({
    file: spec.file,
    kind: "valid",
    description: spec.description,
    sha256: sha256(bytes),
    bytes: bytes.length,
    expected,
    data: bytes,
  });
  return { manifest, palette, entries, bytes };
}

function buildMalformed({ file, description, entries, bytes, expectedKind, expectedContains }) {
  const data = bytes ?? buildZip(entries);
  malformedSamples.push({
    file,
    kind: "malformed",
    description,
    sha256: sha256(data),
    bytes: data.length,
    expected: { kind: expectedKind, contains: expectedContains },
    data,
  });
}

const frames2 = [
  { id: "F0", durationMs: 100 },
  { id: "F1", durationMs: 250 },
];

// 1. Minimal single layer/frame project.
buildValid({
  file: "minimal.pxproj",
  description: "4x4, one layer, one frame, one opaque/transparent patterned cel, palette metadata and projectId.",
  name: "Minimal",
  width: 4,
  height: 4,
  backgroundColor: "#ffffffff",
  layers: [{ id: "L1", name: "Base", visible: true, locked: false, opacity: 255 }],
  frames: [{ id: "F0", durationMs: 100 }],
  cels: [{ id: "C0", layer: "L1", frame: "F0", offset: [0, 0], imageData: patternImage(4, 4, 1) }],
  palette: { colors: ["#00000000", "#11223344", "#ff8800ff"], name: "Minimal", columns: 3 },
  projectId: "fixture-minimal",
  features: ["minimal", "single-frame", "palette-meta", "project-id"],
});

// 2. Nested groups, layer flags/color labels and all six blend modes.
buildValid({
  file: "layers_groups_blends.pxproj",
  description: "8x8, nested groups (G1 under G2), visible/locked/opacity/color labels and all six blend modes.",
  name: "Layers & Groups",
  width: 8,
  height: 8,
  backgroundColor: "#202428ff",
  layers: [
    { id: "L1", name: "Base", visible: true, locked: false, opacity: 255, color: 0 },
    { id: "L2", name: "Multiply", visible: true, locked: false, opacity: 200, color: 1, blend: "multiply" },
    { id: "L3", name: "Screen", visible: false, locked: true, opacity: 128, color: 2, blend: "screen" },
    { id: "L4", name: "Overlay", visible: true, locked: false, opacity: 255, group: "G1", color: 3, blend: "overlay" },
    { id: "L5", name: "Darken", visible: true, locked: false, opacity: 220, group: "G1", color: 4, blend: "darken" },
    { id: "G1", name: "Inner FX", visible: true, locked: false, opacity: 255, group: "G2", isGroup: true, color: 5 },
    { id: "L6", name: "Lighten", visible: true, locked: false, opacity: 255, group: "G2", color: 6, blend: "lighten" },
    { id: "G2", name: "Outer", visible: true, locked: false, opacity: 255, isGroup: true, color: 7 },
  ],
  frames: frames2,
  cels: [
    { id: "C0", layer: "L1", frame: "F0", offset: [0, 0], imageData: patternImage(8, 8, 2) },
    { id: "C1", layer: "L1", frame: "F1", offset: [0, 0], imageData: patternImage(8, 8, 3) },
    { id: "C2", layer: "L2", frame: "F0", offset: [0, 0], imageData: patternImage(8, 8, 4) },
    { id: "C3", layer: "L3", frame: "F0", offset: [0, 0], imageData: patternImage(8, 8, 5) },
    { id: "C4", layer: "L4", frame: "F0", offset: [0, 0], imageData: patternImage(8, 8, 6) },
    { id: "C5", layer: "L4", frame: "F1", offset: [0, 0], imageData: patternImage(8, 8, 7) },
    { id: "C6", layer: "L5", frame: "F0", offset: [0, 0], imageData: patternImage(8, 8, 8) },
    { id: "C7", layer: "L6", frame: "F1", offset: [1, 1], imageData: patternImage(8, 8, 9) },
  ],
  palette: { colors: ["#00000000", "#ff3b30ff", "#34c759ff", "#0a84ffff"] },
  features: ["groups", "nested-groups", "blend-modes", "layer-flags", "color-labels", "cel-offset"],
});

// 3. Multi-frame animation, tags/directions and an intentionally empty frame.
buildValid({
  file: "frames_tags_animation.pxproj",
  description: "6x4, four frames with varied durations, four tag directions, three cels (F3 intentionally empty).",
  name: "Frames & Tags",
  width: 6,
  height: 4,
  backgroundColor: "#00000000",
  layers: [{ id: "L1", name: "Anim", visible: true, locked: false, opacity: 255 }],
  frames: [
    { id: "F0", durationMs: 80 },
    { id: "F1", durationMs: 120 },
    { id: "F2", durationMs: 160 },
    { id: "F3", durationMs: 200 },
  ],
  tags: [
    { id: "T1", name: "walk", from: "F0", to: "F1", color: "#ffd60aff", direction: "forward" },
    { id: "T2", name: "back", from: "F1", to: "F2", color: "#ff453aff", direction: "reverse" },
    { id: "T3", name: "ping", from: "F0", to: "F3", color: "#30d158ff", direction: "ping_pong" },
    { id: "T4", name: "pingRev", from: "F2", to: "F3", color: "#bf5af2ff", direction: "ping_pong_reverse" },
  ],
  cels: [
    { id: "C0", layer: "L1", frame: "F0", offset: [0, 0], imageData: patternImage(6, 4, 11) },
    { id: "C1", layer: "L1", frame: "F1", offset: [0, 0], imageData: patternImage(6, 4, 12) },
    { id: "C2", layer: "L1", frame: "F2", offset: [0, 0], imageData: patternImage(6, 4, 13) },
  ],
  palette: { colors: ["#00000000", "#ffffffff"] },
  features: ["multi-frame", "frame-durations", "tags", "tag-directions", "empty-frame"],
});

// 4. Linked cels, negative offsets and cels larger than the canvas.
buildValid({
  file: "linked_cels_offsets.pxproj",
  description: "8x8, two linked cels sharing cels/links/pair.png with different offsets, plus negative and oversized cels.",
  name: "Linked Cels & Offsets",
  width: 8,
  height: 8,
  backgroundColor: "#00000000",
  layers: [
    { id: "L1", name: "Linked", visible: true, locked: false, opacity: 255 },
    { id: "L2", name: "Offset", visible: true, locked: false, opacity: 255 },
  ],
  frames: [
    { id: "F0", durationMs: 100 },
    { id: "F1", durationMs: 120 },
  ],
  cels: [
    { id: "C0", layer: "L1", frame: "F0", offset: [0, 0], linkGroup: "pair", imageData: patternImage(8, 8, 21) },
    { id: "C1", layer: "L1", frame: "F1", offset: [2, -2], linkGroup: "pair", imageData: patternImage(8, 8, 21) },
    { id: "C2", layer: "L2", frame: "F0", offset: [-3, -1], imageData: patternImage(10, 8, 22) },
    { id: "C3", layer: "L2", frame: "F1", offset: [5, 6], imageData: patternImage(2, 2, 23) },
  ],
  palette: { colors: ["#00000000", "#11223344"] },
  features: ["linked-cels", "negative-offset", "oversized-cel", "cel-outside-canvas"],
});

// 5. Author, alpha background, 32-color palette metadata, unknown JSON fields and ZIP assets.
buildValid({
  file: "extras_author_background.pxproj",
  description: "4x2, author fields, alpha background, 32-color palette metadata, unknown manifest/palette fields and unknown ZIP assets.",
  name: "Extras & Author",
  width: 4,
  height: 2,
  backgroundColor: "#12345678",
  layers: [{ id: "L1", name: "Base", visible: true, locked: false, opacity: 255, color: 7, futureLayer: { keep: true } }],
  frames: [
    { id: "F0", durationMs: 100 },
    { id: "F1", durationMs: 300 },
  ],
  tags: [
    { id: "T1", name: "walk", from: "F0", to: "F1", color: "#ffd60aff", direction: "forward", futureTag: 7 },
  ],
  author: {
    name: "Fixture Author",
    handle: "@fixture",
    homepage: "https://example.invalid/dotweave",
    license: "MPL-2.0",
    copyright: "Copyright 2026 Fixture",
  },
  cels: [
    { id: "C0", layer: "L1", frame: "F0", offset: [0, 0], extra: { futureCel: { x: 1 } }, imageData: patternImage(4, 2, 31) },
    { id: "C1", layer: "L1", frame: "F1", offset: [0, 0], imageData: patternImage(4, 2, 32) },
  ],
  palette: {
    colors: paletteColors(32),
    name: "Fixture Palette",
    columns: 8,
    extra: { futurePalette: { keep: "yes" } },
  },
  projectId: "fixture-extras",
  extraManifest: { futureManifest: { keep: true, n: 42 } },
  unknownAssets: {
    "meta/notes.txt": "synthetic unknown fixture asset\n",
    "custom/blob.bin": Buffer.from([0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]),
  },
  features: [
    "author",
    "background-alpha",
    "palette-32",
    "unknown-manifest-fields",
    "unknown-palette-fields",
    "unknown-zip-assets",
    "project-id",
  ],
});

// ---- malformed samples --------------------------------------------------

const minimal = validSamples[0];
const minimalName = minimal.file;
const minimalEntries = buildZipEntries(minimal.data);
const minimalManifest = JSON.parse(
  minimalEntries.find((entry) => entry.name === "manifest.json").data.toString("utf8"),
);
const minimalPalette = minimalEntries.find((entry) => entry.name === "palette.json").data;
const minimalCel = minimalEntries.find((entry) => entry.name === "cels/L1_0.png").data;
function baseEntries(manifestValue = minimalManifest, extra = []) {
  return [
    { name: "manifest.json", data: jsonText(manifestValue) },
    { name: "palette.json", data: minimalPalette },
    { name: "cels/L1_0.png", data: minimalCel },
    ...extra,
  ];
}

function zipEntryDataFromSource(buffer) {
  // Read stored-deflate ZIP entries written by buildZip above (only used to reuse
  // the tiny minimal palette/cel bytes for malformed variants).
  const result = [];
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8);
    const compSize = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = buffer.subarray(dataStart, dataStart + compSize);
    if (method !== 8) throw new Error(`unsupported fixture zip method ${method}`);
    const data = Buffer.concat(
      decodeStoredDeflate(compressed),
    );
    result.push({ name, data });
    offset = dataStart + compSize;
  }
  return result;
}

function decodeStoredDeflate(buffer) {
  const parts = [];
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const header = buffer[offset];
    const len = buffer.readUInt16LE(offset + 1);
    const nlen = buffer.readUInt16LE(offset + 3);
    if ((len ^ 0xffff) !== nlen) throw new Error("bad stored deflate block");
    parts.push(buffer.subarray(offset + 5, offset + 5 + len));
    offset += 5 + len;
    if (header & 1) break;
  }
  return parts;
}

// Name the ZIP decoder helper used above before sample definitions need it.
function buildZipEntries(buffer) {
  return zipEntryDataFromSource(buffer);
}

buildMalformed({
  file: "bad_schema_v9.pxproj",
  description: "Manifest declares older development schemaVersion 9; must be rejected without migration.",
  entries: baseEntries({ ...minimalManifest, schemaVersion: 9 }),
  expectedKind: "InvalidArgument",
  expectedContains: ["unsupported schemaVersion 9", "older development schema"],
});

buildMalformed({
  file: "bad_schema_v11.pxproj",
  description: "Manifest declares future schemaVersion 11; must be rejected as newer than this build.",
  entries: baseEntries({ ...minimalManifest, schemaVersion: 11 }),
  expectedKind: "InvalidArgument",
  expectedContains: ["unsupported schemaVersion 11", "newer than this build"],
});

buildMalformed({
  file: "duplicate_manifest_key.pxproj",
  description: "Manifest JSON repeats the name key; strict JSON parsing must reject duplicate keys.",
  entries: [
    {
      name: "manifest.json",
      data: jsonText(minimalManifest).replace('"name": "Minimal",', '"name": "Minimal",\n  "name": "Duplicate",'),
    },
    { name: "palette.json", data: minimalPalette },
    { name: "cels/L1_0.png", data: minimalCel },
  ],
  expectedKind: "InvalidArgument",
  expectedContains: ["duplicate field", "manifest JSON"],
});

buildMalformed({
  file: "missing_manifest.pxproj",
  description: "ZIP contains palette and cel but no manifest.json entry.",
  entries: [
    { name: "palette.json", data: minimalPalette },
    { name: "cels/L1_0.png", data: minimalCel },
  ],
  expectedKind: "IO",
  expectedContains: ["missing zip entry manifest.json"],
});

buildMalformed({
  file: "missing_palette.pxproj",
  description: "Manifest points at palette.json but the ZIP does not contain it.",
  entries: [
    { name: "manifest.json", data: jsonText(minimalManifest) },
    { name: "cels/L1_0.png", data: minimalCel },
  ],
  expectedKind: "InvalidArgument",
  expectedContains: ["palette entry palette.json missing"],
});

buildMalformed({
  file: "missing_cel_png.pxproj",
  description: "Manifest references cels/L1_0.png but the cel PNG is missing from the ZIP.",
  entries: [
    { name: "manifest.json", data: jsonText(minimalManifest) },
    { name: "palette.json", data: minimalPalette },
  ],
  expectedKind: "IO",
  expectedContains: ["missing zip entry cels/L1_0.png"],
});

buildMalformed({
  file: "unsafe_entry_path.pxproj",
  description: "Valid project plus an extra ZIP entry with a ../ path traversal segment.",
  entries: baseEntries(minimalManifest, [{ name: "../escape.txt", data: "escape" }]),
  expectedKind: "InvalidArgument",
  expectedContains: ["unsafe path segment"],
});

buildMalformed({
  file: "bad_color_mode.pxproj",
  description: "Manifest declares unsupported colorMode indexed instead of rgba8.",
  entries: baseEntries({ ...minimalManifest, colorMode: "indexed" }),
  expectedKind: "InvalidArgument",
  expectedContains: ["unsupported colorMode"],
});

const mismatchedManifest = {
  ...minimalManifest,
  cels: [{ ...minimalManifest.cels[0], image: "cels/evil.png" }],
};
buildMalformed({
  file: "cel_path_mismatch.pxproj",
  description: "Cel image path is not the frozen v10 canonical cels/<layerId>_<frameIndex>.png path.",
  entries: [
    { name: "manifest.json", data: jsonText(mismatchedManifest) },
    { name: "palette.json", data: minimalPalette },
    { name: "cels/evil.png", data: minimalCel },
  ],
  expectedKind: "InvalidArgument",
  expectedContains: ["must be cels/L1_0.png"],
});

buildMalformed({
  file: "duplicate_layer_id.pxproj",
  description: "Manifest lists the same layer id twice.",
  entries: baseEntries({
    ...minimalManifest,
    layers: [minimalManifest.layers[0], minimalManifest.layers[0]],
  }),
  expectedKind: "InvalidArgument",
  expectedContains: ["layer id L1 already exists"],
});

buildMalformed({
  file: "truncated.pxproj",
  description: "First half of minimal.pxproj bytes; ZIP container is truncated.",
  bytes: minimal.data.subarray(0, Math.floor(minimal.data.length / 2)),
  expectedKind: "IO",
  expectedContains: [],
});

// ---- manifest and README ------------------------------------------------

const manifest = {
  schemaVersion: 1,
  formatSchemaVersion: 10,
  note: "Self-generated .pxproj v10 fixtures for format regression tests. No real artwork or third-party assets are included.",
  generator: "scripts/make-pxproj-fixtures.mjs",
  samples: validSamples.map(({ data, ...rest }) => rest),
  malformed: malformedSamples.map(({ data, ...rest }) => rest),
};

function readmeText() {
  const validRows = validSamples.map((sample) => `| \`${sample.file}\` | ${sample.description} | ${sample.expected.features.join(", ")} |`).join("\n");
  const badRows = malformedSamples.map((sample) => `| \`${sample.file}\` | ${sample.description} | ${sample.expected.kind}: ${sample.expected.contains.join(" / ") || "(container error)"} |`).join("\n");
  return `# \`.pxproj\` v10 fixtures

Self-generated small \`.pxproj\` projects for format regression tests. They are
built from the public \`schemaVersion = 10\` contract and contain no real artwork
or third-party assets.

- \`manifest.json\` — fixture list with SHA-256, byte size and expected structure
  (\`samples\` valid projects; \`malformed\` inputs that must fail with a typed
  \`PxprojError\`).
- \`*.pxproj\` — binary fixtures.
- Generator/verifier: \`scripts/make-pxproj-fixtures.mjs\` at the repository root:

\`\`\`bash
node scripts/make-pxproj-fixtures.mjs           # regenerate fixtures + manifest + README
node scripts/make-pxproj-fixtures.mjs --verify  # verify committed files against manifest
\`\`\`

The fixtures are consumed by \`src/crates/pixel-io/tests/pxproj_fixtures.rs\`
(SHA-256 check, structure/probe assertions, semantic round-trip and resave
determinism for valid files; typed error checks for malformed files).

## Valid samples

| File | Coverage | Features |
|---|---|---|
${validRows}

## Malformed samples

| File | Coverage | Expected rejection |
|---|---|---|
${badRows}
`;
}

function writeAll() {
  mkdirSync(OUT, { recursive: true });
  for (const file of readdirSync(OUT)) {
    if (file.endsWith(".pxproj")) rmSync(path.join(OUT, file));
  }
  for (const sample of [...validSamples, ...malformedSamples]) {
    writeFileSync(path.join(OUT, sample.file), sample.data);
  }
  writeFileSync(MANIFEST, jsonText(manifest), "utf8");
  writeFileSync(README, readmeText(), "utf8");
  console.log(`wrote ${validSamples.length} valid + ${malformedSamples.length} malformed fixtures to ${path.relative(ROOT, OUT)}`);
}

function verifyAll() {
  if (!existsSync(MANIFEST)) {
    console.error(`pxproj fixtures: missing ${path.relative(ROOT, MANIFEST)}`);
    process.exit(1);
  }
  const listed = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const entries = [...(listed.samples || []), ...(listed.malformed || [])];
  let failed = 0;
  const expectedFiles = new Set(entries.map((entry) => entry.file));
  for (const entry of entries) {
    const file = path.join(OUT, entry.file);
    if (!existsSync(file)) {
      console.error(`pxproj fixtures: missing ${entry.file}`);
      failed += 1;
      continue;
    }
    const data = readFileSync(file);
    if (data.length !== entry.bytes) {
      console.error(`pxproj fixtures: size mismatch for ${entry.file}`);
      failed += 1;
    }
    if (sha256(data) !== entry.sha256) {
      console.error(`pxproj fixtures: sha256 mismatch for ${entry.file}`);
      failed += 1;
    }
  }
  for (const file of readdirSync(OUT)) {
    if (file.endsWith(".pxproj") && !expectedFiles.has(file)) {
      console.error(`pxproj fixtures: unlisted fixture file ${file}`);
      failed += 1;
    }
  }
  if (failed) process.exit(1);
  console.log(`pxproj fixtures: verified ${listed.samples.length} valid + ${listed.malformed.length} malformed files`);
}

const args = process.argv.slice(2);
if (args.includes("--verify")) verifyAll();
else writeAll();
