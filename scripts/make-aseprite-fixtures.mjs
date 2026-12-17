#!/usr/bin/env node
// Generate and verify the self-contained .aseprite fixture corpus used by the
// read-only importer tests. Top-level files are generated from the public
// Aseprite file format specification; `real/` holds small selected real
// samples from permissively licensed repositories (checked by --verify-real).
//
// Usage:
//   node scripts/make-aseprite-fixtures.mjs               # write self-generated fixtures + manifest
//   node scripts/make-aseprite-fixtures.mjs --verify      # verify self-generated fixtures
//   node scripts/make-aseprite-fixtures.mjs --verify-real # verify committed real samples + licenses

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/aseprite");
const REAL = path.join(OUT, "real");

const u8 = (value) => Buffer.from([value & 0xff]);
const u16 = (value) => {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value & 0xffff);
  return buf;
};
const i16 = (value) => {
  const buf = Buffer.alloc(2);
  buf.writeInt16LE(value);
  return buf;
};
const u32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0);
  return buf;
};
const i32 = (value) => {
  const buf = Buffer.alloc(4);
  buf.writeInt32LE(value);
  return buf;
};
const zeros = (count) => Buffer.alloc(count);
const text = (value) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([u16(bytes.length), bytes]);
};
const cat = (...parts) => Buffer.concat(parts.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))));

const CHUNK = {
  oldPalette: 0x0004,
  oldPalette6bit: 0x0011,
  layer: 0x2004,
  cel: 0x2005,
  celExtra: 0x2006,
  colorProfile: 0x2007,
  externalFiles: 0x2008,
  mask: 0x2016,
  tags: 0x2018,
  palette: 0x2019,
  userData: 0x2020,
  slice: 0x2022,
  tileset: 0x2023,
};

const chunk = (type, data = zeros(0)) => cat(u32(6 + data.length), u16(type), data);

function paletteValues(count, { alphaZero = false } = {}) {
  const colors = [];
  for (let index = 0; index < count; index += 1) {
    colors.push([
      (index * 37 + 11) & 0xff,
      (index * 73 + 29) & 0xff,
      (index * 19 + 53) & 0xff,
      alphaZero && index === 0 ? 0 : 255,
    ]);
  }
  return colors;
}

function layer({
  name,
  flags = 3,
  type = 0,
  childLevel = 0,
  blend = 0,
  opacity = 255,
  tilemapTileset = null,
  uuid = null,
}) {
  const body = cat(
    u16(flags),
    u16(type),
    u16(childLevel),
    u16(0),
    u16(0),
    u16(blend),
    u8(opacity),
    zeros(3),
    text(name),
    type === 2 && tilemapTileset != null ? u32(tilemapTileset) : zeros(0),
    uuid ? Buffer.from(uuid) : zeros(0)
  );
  return chunk(CHUNK.layer, body);
}

function rgbaPixels(width, height, fn) {
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fn(x, y);
      const offset = (y * width + x) * 4;
      out[offset] = r & 0xff;
      out[offset + 1] = g & 0xff;
      out[offset + 2] = b & 0xff;
      out[offset + 3] = a & 0xff;
    }
  }
  return out;
}

function grayPixels(width, height, fn) {
  const out = Buffer.alloc(width * height * 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [value, alpha] = fn(x, y);
      const offset = (y * width + x) * 2;
      out[offset] = value & 0xff;
      out[offset + 1] = alpha & 0xff;
    }
  }
  return out;
}

function indexedPixels(width, height, fn) {
  const out = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) out[y * width + x] = fn(x, y) & 0xff;
  }
  return out;
}

function celRaw(layerIndex, x, y, width, height, pixels, { opacity = 255, zIndex = 0 } = {}) {
  return chunk(
    CHUNK.cel,
    cat(
      u16(layerIndex),
      i16(x),
      i16(y),
      u8(opacity),
      u16(0),
      i16(zIndex),
      zeros(5),
      u16(width),
      u16(height),
      pixels
    )
  );
}

function celCompressed(layerIndex, x, y, width, height, pixels, { opacity = 255, zIndex = 0 } = {}) {
  return chunk(
    CHUNK.cel,
    cat(
      u16(layerIndex),
      i16(x),
      i16(y),
      u8(opacity),
      u16(2),
      i16(zIndex),
      zeros(5),
      u16(width),
      u16(height),
      deflateSync(pixels)
    )
  );
}

function celLinked(layerIndex, framePosition, { opacity = 255, zIndex = 0 } = {}) {
  return chunk(
    CHUNK.cel,
    cat(
      u16(layerIndex),
      i16(0),
      i16(0),
      u8(opacity),
      u16(1),
      i16(zIndex),
      zeros(5),
      u16(framePosition)
    )
  );
}

function celTilemap(layerIndex, x, y, widthTiles, heightTiles, tileData, { bits = 16, opacity = 255 } = {}) {
  const masks = cat(u32(0x1fffff), u32(0), u32(0), u32(0));
  return chunk(
    CHUNK.cel,
    cat(
      u16(layerIndex),
      i16(x),
      i16(y),
      u8(opacity),
      u16(3),
      i16(0),
      zeros(5),
      u16(widthTiles),
      u16(heightTiles),
      u16(bits),
      masks,
      zeros(10),
      deflateSync(tileData)
    )
  );
}

function paletteNew(colors, names = []) {
  const body = [
    u32(colors.length),
    u32(0),
    u32(Math.max(0, colors.length - 1)),
    zeros(8),
  ];
  colors.forEach(([r, g, b, a], index) => {
    const name = names[index] || "";
    body.push(u16(name ? 1 : 0), u8(r), u8(g), u8(b), u8(a));
    if (name) body.push(text(name));
  });
  return chunk(CHUNK.palette, cat(...body));
}

function paletteOld(colors, sixBit = false) {
  const countByte = colors.length === 256 ? 0 : colors.length;
  const bytes = colors.flatMap(([r, g, b]) => {
    if (sixBit) return [Math.round(r / 255 * 63), Math.round(g / 255 * 63), Math.round(b / 255 * 63)];
    return [r, g, b];
  });
  return chunk(sixBit ? CHUNK.oldPalette6bit : CHUNK.oldPalette, cat(u16(1), u8(0), u8(countByte), Buffer.from(bytes)));
}

function tagsChunk(tags) {
  const parts = [u16(tags.length), zeros(8)];
  for (const tag of tags) {
    const [r, g, b] = tag.color || [0xff, 0xd6, 0x0a];
    parts.push(
      u16(tag.from),
      u16(tag.to),
      u8(tag.direction || 0),
      u16(tag.repeat ?? 0),
      zeros(6),
      u8(r),
      u8(g),
      u8(b),
      u8(0),
      text(tag.name || "Tag")
    );
  }
  return chunk(CHUNK.tags, cat(...parts));
}

function userData({ textValue, color, property } = {}) {
  let flags = 0;
  const body = [];
  if (textValue != null) {
    flags |= 1;
    body.push(text(textValue));
  }
  if (color) {
    flags |= 2;
    body.push(Buffer.from(color));
  }
  if (property) {
    flags |= 4;
    const propertyBytes = cat(text(property.name), u16(property.type), property.value);
    const mapBytes = cat(u32(0), u32(1), propertyBytes);
    const mapSize = 4 + 4 + mapBytes.length;
    body.push(u32(mapSize), u32(1), mapBytes);
  }
  return chunk(CHUNK.userData, cat(u32(flags), ...body));
}

function sliceChunk() {
  return chunk(
    CHUNK.slice,
    cat(
      u32(1),
      u32(0),
      u32(0),
      text("hitbox"),
      u32(0),
      i32(1),
      i32(2),
      u32(6),
      u32(6)
    )
  );
}

function celExtraChunk() {
  const fixed = (value) => Buffer.from(new Int32Array([Math.round(value * 65536)]).buffer);
  return chunk(CHUNK.celExtra, cat(u32(1), fixed(1), fixed(2), fixed(3), fixed(4), zeros(16)));
}

function colorProfileChunk({ type = 1, icc = null } = {}) {
  const gamma = Buffer.alloc(4);
  gamma.writeInt32LE(type === 1 ? 0 : 65536);
  return chunk(
    CHUNK.colorProfile,
    cat(
      u16(type),
      u16(0),
      gamma,
      zeros(8),
      type === 2 && icc ? cat(u32(icc.length), icc) : zeros(0)
    )
  );
}

function externalFilesChunk() {
  return chunk(
    CHUNK.externalFiles,
    cat(u32(1), zeros(8), u32(7), u8(0), zeros(7), text("palette.gpl"))
  );
}

function maskChunk() {
  return chunk(
    CHUNK.mask,
    cat(i16(0), i16(0), u16(8), u16(4), zeros(8), text("mask"), Buffer.from([0xff]))
  );
}

function tilesetChunk() {
  const tilePixels = Buffer.alloc(8 * 8 * 4, 0x80);
  return chunk(
    CHUNK.tileset,
    cat(
      u32(0),
      u32(6),
      u32(1),
      u16(8),
      u16(8),
      i16(1),
      zeros(14),
      text("tileset"),
      u32(deflateSync(tilePixels).length),
      deflateSync(tilePixels)
    )
  );
}

function unknownChunk() {
  return chunk(0x1234, cat(u32(42), text("ignored")));
}

function frameHeader({ duration = 100, chunks, oldCount = null, newCount = 0 }) {
  const count = chunks.length;
  const body = cat(...chunks);
  const size = 16 + body.length;
  return cat(
    u32(size),
    u16(0xf1fa),
    u16(oldCount == null ? count : oldCount),
    u16(duration),
    zeros(2),
    u32(newCount),
    body
  );
}

function buildFile({
  width,
  height,
  depth,
  frames,
  flags = 3,
  speed = 100,
  transparentIndex = 0,
  colors = 0,
  pixelWidth = 1,
  pixelHeight = 1,
  grid = [0, 0, 16, 16],
}) {
  const frameBuffers = frames.map((entry) => frameHeader(entry));
  const frameBytes = frameBuffers.reduce((sum, buffer) => sum + buffer.length, 0);
  const header = Buffer.alloc(128);
  header.writeUInt32LE(128 + frameBytes, 0);
  header.writeUInt16LE(0xa5e0, 4);
  header.writeUInt16LE(frameBuffers.length, 6);
  header.writeUInt16LE(width, 8);
  header.writeUInt16LE(height, 10);
  header.writeUInt16LE(depth, 12);
  header.writeUInt32LE(flags, 14);
  header.writeUInt16LE(speed, 18);
  header.writeUInt32LE(0, 20);
  header.writeUInt32LE(0, 24);
  header[28] = transparentIndex & 0xff;
  header.writeUInt16LE(colors, 32);
  header[34] = pixelWidth;
  header[35] = pixelHeight;
  header.writeInt16LE(grid[0], 36);
  header.writeInt16LE(grid[1], 38);
  header.writeUInt16LE(grid[2], 40);
  header.writeUInt16LE(grid[3], 42);
  return cat(header, ...frameBuffers);
}

function solidPixels(width, height, fn, depth = 32) {
  if (depth === 32) return rgbaPixels(width, height, fn);
  if (depth === 16) return grayPixels(width, height, fn);
  return indexedPixels(width, height, fn);
}

const validSamples = [];
const malformedSamples = [];

function addValid(file, description, expected, data) {
  validSamples.push({ file, description, expected, data });
}

// 1. Single RGBA layer, raw cel.
{
  const pixels = rgbaPixels(16, 16, (x, y) => (x < 8 ? [255, 0, 0, 255] : [0, 0, 255, 128]));
  addValid(
    "rgba_single_layer.aseprite",
    "16x16 RGBA, one normal layer, one raw uncompressed cel.",
    {
      width: 16,
      height: 16,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "raw-cel", "single-frame"],
      lossCodes: [],
    },
    buildFile({
      width: 16,
      height: 16,
      depth: 32,
      frames: [{ duration: 100, chunks: [layer({ name: "Background" }), celRaw(0, 0, 0, 16, 16, pixels)] }],
    })
  );
}

// 2. Compressed RGBA cel.
{
  const pixels = rgbaPixels(16, 16, (x, y) => ((x + y) % 2 === 0 ? [20, 200, 120, 255] : [0, 0, 0, 0]));
  addValid(
    "rgba_compressed.aseprite",
    "16x16 RGBA with a zlib-compressed cel containing transparent pixels.",
    {
      width: 16,
      height: 16,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "compressed-cel"],
      lossCodes: [],
    },
    buildFile({
      width: 16,
      height: 16,
      depth: 32,
      frames: [{ duration: 100, chunks: [layer({ name: "Sprite" }), celCompressed(0, 0, 0, 16, 16, pixels)] }],
    })
  );
}

// 3. Multi-frame durations and header speed fallback.
{
  addValid(
    "rgba_multiframe.aseprite",
    "8x8 RGBA, 3 frames; frame duration overrides speed and 0 falls back to header speed.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 3,
      layers: 1,
      groups: 0,
      cels: 3,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "multi-frame", "frame-duration"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      speed: 150,
      frames: [0, 1, 2].map((index) => ({
        duration: [100, 250, 0][index],
        chunks: [
          layer({ name: "Animation" }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, (x, y) => [(x * 30 + index * 80) & 0xff, y * 30, 100, 255])),
        ],
      })),
    })
  );
}

// 4. Duration clamp and default.
{
  addValid(
    "rgba_duration_clamp.aseprite",
    "4x4 RGBA with 65000ms duration (clamped) and 0 speed/duration (defaulted).",
    {
      width: 4,
      height: 4,
      depth: 32,
      frames: 2,
      layers: 1,
      groups: 0,
      cels: 2,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "frame-duration", "loss"],
      lossCodes: ["frame-duration-clamped", "frame-duration-defaulted"],
    },
    buildFile({
      width: 4,
      height: 4,
      depth: 32,
      speed: 0,
      frames: [0, 1].map((index) => ({
        duration: index === 0 ? 65000 : 0,
        chunks: [
          layer({ name: "Layer" }),
          celRaw(0, 0, 0, 4, 4, rgbaPixels(4, 4, () => [index * 100, 50, 50, 255])),
        ],
      })),
    })
  );
}

// 5. New chunk count field when old count is 0xFFFF.
{
  addValid(
    "rgba_new_chunk_count.aseprite",
    "8x8 RGBA frame with old chunk count 0xFFFF and real count in new chunk count field.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "new-chunk-count"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        oldCount: 0xffff,
        newCount: 2,
        chunks: [layer({ name: "L" }), celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [10, 20, 30, 255]))],
      }],
    })
  );
}

// 6. Groups.
{
  addValid(
    "rgba_groups.aseprite",
    "16x8 RGBA with two top-level groups and children, group opacity/visibility.",
    {
      width: 16,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 5,
      groups: 2,
      cels: 2,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "groups"],
      lossCodes: [],
    },
    buildFile({
      width: 16,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Group A", type: 1, childLevel: 0 }),
          layer({ name: "Child 1", childLevel: 1 }),
          layer({ name: "Child 2", childLevel: 1, flags: 1 }),
          layer({ name: "Group B", type: 1, childLevel: 0, opacity: 200 }),
          layer({ name: "Nested Child", childLevel: 1 }),
          celRaw(1, 0, 0, 8, 8, rgbaPixels(8, 8, (x, y) => [x * 20, y * 20, 80, 255])),
          celRaw(4, 4, 0, 8, 8, rgbaPixels(8, 8, () => [200, 50, 20, 255])),
        ],
      }],
    })
  );
}

// 7. Nested groups depth 2.
{
  addValid(
    "rgba_nested_groups.aseprite",
    "8x8 RGBA with nested group depth 2.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 4,
      groups: 2,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "nested-groups"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Outer", type: 1, childLevel: 0 }),
          layer({ name: "Inner", type: 1, childLevel: 1 }),
          layer({ name: "Leaf", childLevel: 2 }),
          layer({ name: "Top", childLevel: 0 }),
          celRaw(2, 0, 0, 8, 8, rgbaPixels(8, 8, () => [1, 2, 3, 255])),
        ],
      }],
    })
  );
}

// 8. Blend modes including one unsupported.
{
  const chunks = [
    layer({ name: "Normal", blend: 0 }),
    layer({ name: "Multiply", blend: 1 }),
    layer({ name: "Screen", blend: 2 }),
    layer({ name: "Overlay", blend: 3 }),
    layer({ name: "Darken", blend: 4 }),
    layer({ name: "Lighten", blend: 5 }),
    layer({ name: "ColorDodge", blend: 6 }),
  ];
  chunks.push(celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [255, 255, 255, 255])));
  addValid(
    "rgba_blend_modes.aseprite",
    "8x8 RGBA with six supported blend modes and one unsupported Color Dodge layer.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 7,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "blend-modes", "loss"],
      lossCodes: ["blend-mode-mapped"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{ duration: 100, chunks }],
    })
  );
}

// 9. Layer flags: hidden, locked, background, reference.
{
  addValid(
    "rgba_layer_flags.aseprite",
    "8x8 RGBA with hidden, locked, background-flag and reference layers.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 4,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      droppedLayers: 1,
      features: ["rgba", "layer-flags", "loss"],
      lossCodes: ["layer-background-flag-ignored", "reference-layer-dropped"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Hidden", flags: 2 }),
          layer({ name: "Locked", flags: 1 | 2 | 4 }),
          layer({ name: "BackgroundFlag", flags: 3 | 8 }),
          layer({ name: "Reference", flags: 3 | 64 }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [50, 60, 70, 255])),
        ],
      }],
    })
  );
}

// 10. Linked cels.
{
  const pixels = rgbaPixels(8, 8, (x, y) => [x * 25, y * 25, 200, 255]);
  addValid(
    "rgba_linked_cels.aseprite",
    "8x8 RGBA, 2 frames; second frame's cel links to frame 0.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 2,
      layers: 1,
      groups: 0,
      cels: 2,
      tags: 0,
      paletteColors: null,
      linkedCels: 1,
      features: ["rgba", "linked-cel"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [
        { duration: 100, chunks: [layer({ name: "Shared" }), celRaw(0, 0, 0, 8, 8, pixels)] },
        { duration: 100, chunks: [celLinked(0, 0)] },
      ],
    })
  );
}

// 11. Cel offset.
{
  addValid(
    "rgba_cel_offset.aseprite",
    "16x16 RGBA with a cel at negative offset (-4, 3).",
    {
      width: 16,
      height: 16,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "cel-offset"],
      lossCodes: [],
    },
    buildFile({
      width: 16,
      height: 16,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Offset" }),
          celRaw(0, -4, 3, 8, 6, rgbaPixels(8, 6, (x, y) => [x * 20, y * 20, 120, 255])),
        ],
      }],
    })
  );
}

// 12. Cel opacity and z-index.
{
  addValid(
    "rgba_cel_opacity_zindex.aseprite",
    "8x8 RGBA with layer opacity 200, cel opacity 128 and nonzero cel z-index.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "cel-opacity", "cel-z-index", "loss"],
      lossCodes: ["cel-opacity-baked", "cel-z-index-ignored"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Semi", opacity: 200 }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [100, 150, 200, 255]), { opacity: 128, zIndex: 2 }),
        ],
      }],
    })
  );
}

// 13. Tags with directions and repeat.
{
  addValid(
    "rgba_tags.aseprite",
    "8x8 RGBA 4 frames with all four tag directions and one repeat count > 1.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 4,
      layers: 1,
      groups: 0,
      cels: 4,
      tags: 4,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "tags", "loss"],
      lossCodes: ["tag-repeat-ignored"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [0, 1, 2, 3].map((index) => ({
        duration: 80,
        chunks: [
          ...(index === 0
            ? [tagsChunk([
                { from: 0, to: 1, direction: 0, name: "forward", color: [255, 0, 0] },
                { from: 1, to: 2, direction: 1, name: "reverse", color: [0, 255, 0] },
                { from: 0, to: 3, direction: 2, repeat: 2, name: "pingpong", color: [0, 0, 255] },
                { from: 2, to: 3, direction: 3, name: "pingpong-reverse", color: [255, 255, 0] },
              ])]
            : []),
          layer({ name: "Walk" }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, (x) => [x * 20, index * 40, 100, 255])),
        ],
      })),
    })
  );
}

// 14. Grayscale raw.
{
  addValid(
    "grayscale_basic.aseprite",
    "8x8 16-bit grayscale (gray+alpha) raw cel.",
    {
      width: 8,
      height: 8,
      depth: 16,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["grayscale", "raw-cel", "loss"],
      lossCodes: ["grayscale-to-rgba"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 16,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Gray" }),
          celRaw(0, 0, 0, 8, 8, grayPixels(8, 8, (x, y) => [(x * 30) & 0xff, y < 4 ? 255 : 128])),
        ],
      }],
    })
  );
}

// 15. Grayscale compressed.
{
  addValid(
    "grayscale_compressed.aseprite",
    "4x4 16-bit grayscale compressed cel across 2 frames.",
    {
      width: 4,
      height: 4,
      depth: 16,
      frames: 2,
      layers: 1,
      groups: 0,
      cels: 2,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["grayscale", "compressed-cel", "loss"],
      lossCodes: ["grayscale-to-rgba"],
    },
    buildFile({
      width: 4,
      height: 4,
      depth: 16,
      frames: [0, 1].map((index) => ({
        duration: 100,
        chunks: [
          layer({ name: "GrayAnim" }),
          celCompressed(0, 0, 0, 4, 4, grayPixels(4, 4, () => [index ? 200 : 50, 255])),
        ],
      })),
    })
  );
}

// 16. Indexed new palette 16 colors.
{
  addValid(
    "indexed_new_palette.aseprite",
    "8x8 8-bit indexed with a 16-color new palette and transparent index 0.",
    {
      width: 8,
      height: 8,
      depth: 8,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: 16,
      linkedCels: 0,
      features: ["indexed", "new-palette", "raw-cel", "loss"],
      lossCodes: ["indexed-to-rgba"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 8,
      transparentIndex: 0,
      colors: 16,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Indexed" }),
          paletteNew(paletteValues(16, { alphaZero: true })),
          celRaw(0, 0, 0, 8, 8, indexedPixels(8, 8, (x, y) => ((x + y) % 16))),
        ],
      }],
    })
  );
}

// 17. Indexed 40 colors with palette names (truncated to 32).
{
  addValid(
    "indexed_large_palette.aseprite",
    "8x8 8-bit indexed with a 40-color palette (truncated to 32) and named entries.",
    {
      width: 8,
      height: 8,
      depth: 8,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: 32,
      linkedCels: 0,
      features: ["indexed", "new-palette", "compressed-cel", "loss"],
      lossCodes: ["indexed-to-rgba", "palette-truncated", "palette-entry-name-dropped"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 8,
      colors: 40,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "BigPalette" }),
          paletteNew(
            paletteValues(40, { alphaZero: true }),
            [0, 1, 39].map((index) => (index === 0 ? "" : `color-${index}`))
          ),
          celCompressed(0, 0, 0, 8, 8, indexedPixels(8, 8, (x, y) => (x + y) % 40)),
        ],
      }],
    })
  );
}

// 18. Indexed old palette.
{
  addValid(
    "indexed_old_palette.aseprite",
    "4x4 8-bit indexed with old 0x0004 palette (8 colors).",
    {
      width: 4,
      height: 4,
      depth: 8,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: 8,
      linkedCels: 0,
      features: ["indexed", "old-palette", "loss"],
      lossCodes: ["indexed-to-rgba"],
    },
    buildFile({
      width: 4,
      height: 4,
      depth: 8,
      colors: 8,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "OldPalette" }),
          paletteOld(paletteValues(8)),
          celRaw(0, 0, 0, 4, 4, indexedPixels(4, 4, (x, y) => (x + y) % 8)),
        ],
      }],
    })
  );
}

// 19. Indexed old 6-bit palette.
{
  addValid(
    "indexed_old_palette_6bit.aseprite",
    "4x4 8-bit indexed with old 0x0011 6-bit palette (8 colors).",
    {
      width: 4,
      height: 4,
      depth: 8,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: 8,
      linkedCels: 0,
      features: ["indexed", "old-palette-6bit", "loss"],
      lossCodes: ["indexed-to-rgba"],
    },
    buildFile({
      width: 4,
      height: 4,
      depth: 8,
      colors: 8,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Old6" }),
          paletteOld(paletteValues(8), true),
          celRaw(0, 0, 0, 4, 4, indexedPixels(4, 4, (x) => x % 8)),
        ],
      }],
    })
  );
}

// 20. Empty layers.
{
  addValid(
    "empty_layers.aseprite",
    "8x8 RGBA with 3 layers and no cels across 2 frames.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 2,
      layers: 3,
      groups: 0,
      cels: 0,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "empty-layers"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [0, 1].map(() => ({
        duration: 100,
        chunks: [layer({ name: "A" }), layer({ name: "B" }), layer({ name: "C" })],
      })),
    })
  );
}

// 21. Single pixel.
{
  addValid(
    "single_pixel.aseprite",
    "1x1 RGBA canvas with one pixel cel.",
    {
      width: 1,
      height: 1,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "boundary"],
      lossCodes: [],
    },
    buildFile({
      width: 1,
      height: 1,
      depth: 32,
      frames: [{ duration: 100, chunks: [layer({ name: "Dot" }), celRaw(0, 0, 0, 1, 1, Buffer.from([255, 255, 0, 255]))] }],
    })
  );
}

// 22. Max canvas compressed.
{
  const pixels = rgbaPixels(1024, 1024, (x, y) => ((x >> 4) + (y >> 4)) % 2 === 0 ? [40, 90, 160, 255] : [20, 30, 50, 255]);
  addValid(
    "max_canvas_compressed.aseprite",
    "1024x1024 RGBA compressed solid checker cel at the canvas limit.",
    {
      width: 1024,
      height: 1024,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "compressed-cel", "max-canvas"],
      lossCodes: [],
    },
    buildFile({
      width: 1024,
      height: 1024,
      depth: 32,
      frames: [{ duration: 100, chunks: [layer({ name: "Big" }), celCompressed(0, 0, 0, 1024, 1024, pixels)] }],
    })
  );
}

// 23. Unicode names.
{
  addValid(
    "unicode_names.aseprite",
    "8x8 RGBA with UTF-8 Chinese/emoji layer and tag names.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 2,
      layers: 1,
      groups: 0,
      cels: 2,
      tags: 1,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "unicode-names"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [0, 1].map((index) => ({
        duration: 120,
        chunks: [
          ...(index === 0 ? [tagsChunk([{ from: 0, to: 1, direction: 0, name: "循环 🌙", color: [64, 128, 255] }])] : []),
          layer({ name: "背景层 🌙" }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, (x, y) => [x * 10, y * 10, index * 100, 255])),
        ],
      })),
    })
  );
}

// 24. Layer UUIDs.
{
  const uuid = Array.from({ length: 16 }, (_, index) => index + 1);
  addValid(
    "uuid_layers.aseprite",
    "8x8 RGBA with header UUID flag and a 16-byte layer UUID.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "layer-uuid"],
      lossCodes: [],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      flags: 7,
      frames: [{ duration: 100, chunks: [layer({ name: "WithUuid", uuid }), celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [90, 90, 90, 255]))] }],
    })
  );
}

// 25. Extra chunks.
{
  addValid(
    "extra_chunks.aseprite",
    "8x8 RGBA with color profile, cel extra, external files, mask, slice, user data and unknown chunk.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "extra-chunks", "loss"],
      lossCodes: [
        "cel-extra-ignored",
        "color-profile-ignored",
        "external-files-ignored",
        "mask-ignored",
        "slice-ignored",
        "unknown-chunk-ignored",
        "user-data-ignored",
      ],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          colorProfileChunk({ type: 1 }),
          externalFilesChunk(),
          layer({ name: "Extras" }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [10, 10, 10, 255])),
          celExtraChunk(),
          maskChunk(),
          sliceChunk(),
          userData({ textValue: "note", color: [10, 20, 30, 128], property: { name: "flag", type: 1, value: u8(1) } }),
          unknownChunk(),
        ],
      }],
    })
  );
}

// 26. ICC color profile.
{
  addValid(
    "color_profile_icc.aseprite",
    "4x4 RGBA with an ICC color profile chunk.",
    {
      width: 4,
      height: 4,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "icc-profile", "loss"],
      lossCodes: ["color-profile-ignored"],
    },
    buildFile({
      width: 4,
      height: 4,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          colorProfileChunk({ type: 2, icc: Buffer.from("fake-icc-profile-bytes") }),
          layer({ name: "Icc" }),
          celRaw(0, 0, 0, 4, 4, rgbaPixels(4, 4, () => [200, 100, 50, 255])),
        ],
      }],
    })
  );
}

// 27. Tilemap layer unsupported.
{
  const tileData = Buffer.alloc(4 * 4 * 2, 0);
  addValid(
    "tilemap_unsupported.aseprite",
    "16x16 RGBA with one normal layer and one tilemap layer/cel plus tileset.",
    {
      width: 16,
      height: 16,
      depth: 32,
      frames: 1,
      layers: 2,
      groups: 0,
      cels: 2,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      droppedLayers: 1,
      droppedCels: 1,
      features: ["rgba", "tilemap", "loss"],
      lossCodes: ["tilemap-layer-dropped", "tileset-ignored"],
    },
    buildFile({
      width: 16,
      height: 16,
      depth: 32,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "Normal" }),
          tilesetChunk(),
          layer({ name: "Tiles", type: 2, tilemapTileset: 0 }),
          celRaw(0, 0, 0, 16, 16, rgbaPixels(16, 16, (x, y) => [x * 10, y * 10, 100, 255])),
          celTilemap(1, 0, 0, 4, 4, tileData),
        ],
      }],
    })
  );
}

// 28. Header flags without layer opacity (opacity ignored).
{
  addValid(
    "layer_opacity_flags_off.aseprite",
    "8x8 RGBA with header flags 0; layer opacity 128 is ignored and reported.",
    {
      width: 8,
      height: 8,
      depth: 32,
      frames: 1,
      layers: 1,
      groups: 0,
      cels: 1,
      tags: 0,
      paletteColors: null,
      linkedCels: 0,
      features: ["rgba", "flags", "loss"],
      lossCodes: ["layer-opacity-ignored"],
    },
    buildFile({
      width: 8,
      height: 8,
      depth: 32,
      flags: 0,
      frames: [{
        duration: 100,
        chunks: [
          layer({ name: "NoOpacityFlag", opacity: 128 }),
          celRaw(0, 0, 0, 8, 8, rgbaPixels(8, 8, () => [120, 130, 140, 255])),
        ],
      }],
    })
  );
}

// Malformed / limit fixtures.
function baseFile() {
  return buildFile({
    width: 4,
    height: 4,
    depth: 32,
    frames: [{
      duration: 100,
      chunks: [layer({ name: "L" }), celRaw(0, 0, 0, 4, 4, rgbaPixels(4, 4, () => [1, 2, 3, 255]))],
    }],
  });
}

malformedSamples.push({
  file: "truncated_header.aseprite",
  description: "File ends before the 128-byte header completes.",
  expectedError: "truncated-header",
  data: baseFile().subarray(0, 64),
});
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(0x1234, 4);
  malformedSamples.push({ file: "bad_header_magic.aseprite", description: "Header magic is not 0xA5E0.", expectedError: "invalid-magic", data: bytes });
}
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(0, 8);
  malformedSamples.push({ file: "zero_width.aseprite", description: "Canvas width is zero.", expectedError: "invalid-canvas", data: bytes });
}
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(24, 12);
  malformedSamples.push({ file: "unsupported_depth.aseprite", description: "Unsupported 24-bit color depth.", expectedError: "unsupported-depth", data: bytes });
}
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(0x0000, 128 + 4);
  malformedSamples.push({ file: "bad_frame_magic.aseprite", description: "Frame magic is not 0xF1FA.", expectedError: "invalid-frame-magic", data: bytes });
}
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(0, 6);
  malformedSamples.push({ file: "zero_frames.aseprite", description: "Header declares zero frames.", expectedError: "no-frames", data: bytes });
}
{
  const good = baseFile();
  const bytes = Buffer.from(good.subarray(0, 160));
  malformedSamples.push({ file: "truncated_frame.aseprite", description: "File truncates inside the first frame body.", expectedError: "truncated-frame", data: bytes });
}
{
  const bytes = Buffer.from(baseFile());
  const frameSize = bytes.readUInt32LE(128);
  bytes.writeUInt32LE(frameSize + 64, 128);
  malformedSamples.push({ file: "bad_frame_size.aseprite", description: "Frame size exceeds the remaining file bytes.", expectedError: "chunk-out-of-bounds", data: bytes });
}
{
  const bad = deflateSync(Buffer.from([1, 2, 3]));
  bad[bad.length - 1] ^= 0xff;
  const badCel = chunk(
    CHUNK.cel,
    cat(u16(0), i16(0), i16(0), u8(255), u16(2), i16(0), zeros(5), u16(4), u16(4), bad)
  );
  const layerChunk = layer({ name: "BadZlib" });
  const body = cat(layerChunk, badCel);
  const frameBytes = cat(
    u32(16 + body.length),
    u16(0xf1fa),
    u16(2),
    u16(100),
    zeros(2),
    u32(0),
    body
  );
  const header = Buffer.alloc(128);
  header.writeUInt32LE(128 + frameBytes.length, 0);
  header.writeUInt16LE(0xa5e0, 4);
  header.writeUInt16LE(1, 6);
  header.writeUInt16LE(4, 8);
  header.writeUInt16LE(4, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(3, 14);
  header.writeUInt16LE(100, 18);
  header[34] = 1;
  header[35] = 1;
  header.writeUInt16LE(16, 40);
  header.writeUInt16LE(16, 42);
  malformedSamples.push({ file: "bad_zlib.aseprite", description: "Compressed cel payload is not valid zlib data.", expectedError: "invalid-zlib", data: cat(header, frameBytes) });
}
{
  const bytes = Buffer.from(baseFile());
  bytes.writeUInt16LE(1025, 8);
  bytes.writeUInt16LE(1025, 10);
  malformedSamples.push({ file: "oversize_canvas.aseprite", description: "Canvas is 1025x1025, above the 1024 limit.", expectedError: "canvas-too-large", data: bytes });
}
{
  const layers = [];
  for (let index = 0; index < 65; index += 1) layers.push(layer({ name: `L${index}` }));
  malformedSamples.push({
    file: "too_many_layers.aseprite",
    description: "Header declares a 16x16 file with 65 layer chunks (>64 layers).",
    expectedError: "too-many-layers",
    data: buildFile({ width: 16, height: 16, depth: 32, frames: [{ duration: 100, chunks: layers }] }),
  });
}
{
  const badName = Buffer.from([0x01, 0x00, 0xff]);
  const badLayer = chunk(
    CHUNK.layer,
    cat(u16(3), u16(0), u16(0), u16(0), u16(0), u16(0), u8(255), zeros(3), badName)
  );
  malformedSamples.push({
    file: "invalid_utf8_name.aseprite",
    description: "Layer name contains an invalid UTF-8 byte.",
    expectedError: "invalid-string",
    data: buildFile({ width: 4, height: 4, depth: 32, frames: [{ duration: 100, chunks: [badLayer] }] }),
  });
}

function manifestEntryOf(sample) {
  return { file: sample.file, kind: "valid", description: sample.description, expected: sample.expected };
}

function verifyExisting() {
  const manifest = JSON.parse(readFileSync(path.join(OUT, "manifest.json"), "utf8"));
  const listed = new Set([...manifest.samples, ...manifest.malformed].map((entry) => entry.file));
  const onDisk = readdirSync(OUT).filter((name) => name.endsWith(".aseprite"));
  const errors = [];
  for (const name of onDisk) if (!listed.has(name)) errors.push(`unlisted fixture ${name}`);
  for (const entry of manifest.samples) {
    const file = path.join(OUT, entry.file);
    if (!existsSync(file)) {
      errors.push(`missing ${entry.file}`);
      continue;
    }
    const bytes = readFileSync(file);
    if (bytes.length < 128) {
      errors.push(`${entry.file}: shorter than header`);
      continue;
    }
    if (bytes.readUInt32LE(0) !== bytes.length) errors.push(`${entry.file}: header file size mismatch`);
    if (bytes.readUInt16LE(4) !== 0xa5e0) errors.push(`${entry.file}: bad header magic`);
    const frames = bytes.readUInt16LE(6);
    const width = bytes.readUInt16LE(8);
    const height = bytes.readUInt16LE(10);
    const depth = bytes.readUInt16LE(12);
    const expected = entry.expected;
    if (frames !== expected.frames) errors.push(`${entry.file}: frames ${frames} != ${expected.frames}`);
    if (width !== expected.width || height !== expected.height) errors.push(`${entry.file}: canvas mismatch`);
    if (depth !== expected.depth) errors.push(`${entry.file}: depth mismatch`);
    const flags = bytes.readUInt32LE(14);
    const bpp = depth / 8;
    let offset = 128;
    for (let frameIndex = 0; frameIndex < frames; frameIndex += 1) {
      if (offset + 16 > bytes.length) {
        errors.push(`${entry.file}: frame ${frameIndex} header truncated`);
        break;
      }
      const frameSize = bytes.readUInt32LE(offset);
      if (bytes.readUInt16LE(offset + 4) !== 0xf1fa) errors.push(`${entry.file}: bad frame magic`);
      if (offset + frameSize > bytes.length) {
        errors.push(`${entry.file}: frame ${frameIndex} out of bounds`);
        break;
      }
      const oldCount = bytes.readUInt16LE(offset + 6);
      const newCount = bytes.readUInt32LE(offset + 12);
      const count = oldCount === 0xffff ? newCount : (newCount || oldCount);
      let cursor = offset + 16;
      const frameEnd = offset + frameSize;
      for (let chunkIndex = 0; chunkIndex < count; chunkIndex += 1) {
        if (cursor + 6 > frameEnd) {
          errors.push(`${entry.file}: chunk ${chunkIndex} header out of bounds`);
          break;
        }
        const chunkSize = bytes.readUInt32LE(cursor);
        const type = bytes.readUInt16LE(cursor + 4);
        if (chunkSize < 6 || cursor + chunkSize > frameEnd) {
          errors.push(`${entry.file}: chunk ${chunkIndex} size out of bounds`);
          break;
        }
        const data = bytes.subarray(cursor + 6, cursor + chunkSize);
        if (type === CHUNK.cel && data.length >= 16) {
          const celType = data.readUInt16LE(7);
          const payload = data.subarray(16);
          if (celType === 0) {
            const w = payload.readUInt16LE(0);
            const h = payload.readUInt16LE(2);
            if (payload.length - 4 !== w * h * bpp) errors.push(`${entry.file}: raw cel length mismatch`);
          } else if (celType === 2) {
            const w = payload.readUInt16LE(0);
            const h = payload.readUInt16LE(2);
            try {
              const raw = inflateSync(payload.subarray(4));
              if (raw.length !== w * h * bpp) errors.push(`${entry.file}: compressed cel length mismatch`);
            } catch {
              errors.push(`${entry.file}: bad compressed cel zlib`);
            }
          } else if (celType === 1 && payload.length !== 2) {
            errors.push(`${entry.file}: linked cel payload length`);
          } else if (celType === 3) {
            try {
              inflateSync(payload.subarray(32));
            } catch {
              errors.push(`${entry.file}: bad tilemap cel zlib`);
            }
          }
        }
        cursor += chunkSize;
      }
      if (cursor !== frameEnd) errors.push(`${entry.file}: frame ${frameIndex} size mismatch`);
      offset = frameEnd;
    }
    if (offset !== bytes.length) errors.push(`${entry.file}: trailing bytes after frames`);
    void flags;
  }
  for (const entry of manifest.malformed) {
    if (!existsSync(path.join(OUT, entry.file))) errors.push(`missing malformed ${entry.file}`);
  }
  if (errors.length) {
    for (const error of errors) console.error(`aseprite-fixtures: ${error}`);
    process.exit(1);
  }
  console.log(`aseprite fixtures ok (${manifest.samples.length} valid, ${manifest.malformed.length} malformed)`);
}

function verifyReal() {
  const manifest = JSON.parse(readFileSync(path.join(REAL, "manifest.json"), "utf8"));
  const listed = new Set(manifest.samples.map((entry) => entry.file));
  const onDisk = readdirSync(REAL).filter((name) => name.endsWith(".aseprite"));
  const errors = [];
  for (const name of onDisk) if (!listed.has(name)) errors.push(`unlisted real fixture ${name}`);
  for (const entry of manifest.samples) {
    const file = path.join(REAL, entry.file);
    if (!existsSync(file)) {
      errors.push(`missing ${entry.file}`);
      continue;
    }
    const bytes = readFileSync(file);
    if (bytes.length !== entry.observed.bytes) errors.push(`${entry.file}: size mismatch`);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== entry.observed.sha256) errors.push(`${entry.file}: sha256 mismatch`);
    if (bytes.length < 128 || bytes.readUInt16LE(4) !== 0xa5e0) {
      errors.push(`${entry.file}: bad header`);
      continue;
    }
    const expected = entry.observed;
    if (bytes.readUInt16LE(6) !== expected.frames) errors.push(`${entry.file}: frame count mismatch`);
    if (bytes.readUInt16LE(8) !== expected.width || bytes.readUInt16LE(10) !== expected.height) {
      errors.push(`${entry.file}: canvas mismatch`);
    }
    if (bytes.readUInt16LE(12) !== expected.depth) errors.push(`${entry.file}: depth mismatch`);
    if (!entry.repository || !entry.commit || !entry.path || !entry.license) {
      errors.push(`${entry.file}: missing source/license metadata`);
    }
  }
  if (!existsSync(path.join(REAL, "licenses")) || readdirSync(path.join(REAL, "licenses")).length === 0) {
    errors.push("missing real/licenses license texts");
  }
  if (errors.length) {
    for (const error of errors) console.error(`aseprite-real-fixtures: ${error}`);
    process.exit(1);
  }
  console.log(`aseprite real fixtures ok (${manifest.samples.length} samples)`);
}

if (process.argv.includes("--verify")) {
  verifyExisting();
  process.exit(0);
}

if (process.argv.includes("--verify-real")) {
  verifyReal();
  process.exit(0);
}

mkdirSync(OUT, { recursive: true });
for (const name of readdirSync(OUT)) {
  if (name.endsWith(".aseprite")) writeFileSync(path.join(OUT, name), Buffer.alloc(0));
}
const manifest = {
  schemaVersion: 1,
  note: "Self-generated from the public Aseprite file format specification for read-only importer tests. No real artwork or third-party assets are included.",
  samples: validSamples.map(manifestEntryOf),
  malformed: malformedSamples.map(({ file, description, expectedError }) => ({ file, description, expectedError })),
};
for (const sample of validSamples) writeFileSync(path.join(OUT, sample.file), sample.data);
for (const sample of malformedSamples) writeFileSync(path.join(OUT, sample.file), sample.data);
writeFileSync(path.join(OUT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${validSamples.length} valid + ${malformedSamples.length} malformed .aseprite fixtures to ${path.relative(ROOT, OUT)}`);
