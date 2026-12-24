#!/usr/bin/env node
// Media pipeline for the Pixweft marketing site.
//
// Drives the real Web/PWA shell in headless Chromium, paints a pixel bird
// through the Rust/WASM core, records the UI, and lets the core export the
// GIF / APNG / sprite sheet that the site embeds.
//
// Usage: node website/tools/capture-media.mjs
// Env:   PIXWEFT_WEB_ROOT (default <repo>/src/web)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, "..");
const WEB = process.env.PIXWEFT_WEB_ROOT || path.resolve(SITE, "..", "src", "web");
const MEDIA = path.join(SITE, "assets", "media");
const TMP = path.join(SITE, ".media-tmp");
mkdirSync(MEDIA, { recursive: true });
mkdirSync(TMP, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json",
};

const PALETTE = {
  A: [255, 204, 77, 255],
  B: [255, 255, 255, 255],
  C: [155, 212, 255, 255],
  D: [86, 168, 255, 255],
  E: [27, 27, 38, 255],
  F: [67, 214, 190, 255],
  G: [47, 111, 224, 255],
  H: [255, 122, 162, 255],
  I: [255, 138, 61, 255],
};

// Exact 32x32 "Starling" sample sprite from the real editor screenshot.
const STAR_BIRD = [
  "................................",
  "................................",
  "................................",
  "................................",
  ".....A....................B.....",
  ".....A...................BBB....",
  "...AAAAA..................B.....",
  ".....A..........................",
  ".....A..........................",
  ".................C..............",
  "...............DD...............",
  "...........EEEEDDEEEE...........",
  "..........EEDDDDDDDDEE..F.......",
  "........EEDDDDDDDDDDDDEEFF......",
  "........EDDDDDDDDDDDDDDEF.......",
  ".......EDDDEBBDDDDBBEDDDE.......",
  "......EEDGGBEEDDDDBEEGDDEE......",
  "....C.EDGGGBEEDDDDBEEGGDDE......",
  "...CCCEDGGCBBBCCCCBBBGGGDE......",
  "....C.EDGGGGGGCAACGGGGGGDE......",
  "......EDGGHGGGCAACGGGHGGDE......",
  "......EEGGGGGGCCICGGGGGGEE......",
  ".......EGGGGGGCCCCCGGGGDE.......",
  "........EGGGGCCCCCCCGGDE...H....",
  "........EECCCCCCCCCCDDEE..HHH...",
  "..........EECCCCCCDDEE.....H....",
  "........B..EEEEEEEEEE...........",
  ".......BBB......................",
  "........B...II....II............",
  "............II....II............",
  "................................",
  "................................",
];

// Body and feet bob; star sparkles stay fixed, matching the exported assets.
const birdCells = new Set();
const seenCells = new Set();
const components = [];
for (let r = 0; r < 32; r += 1) {
  for (let c = 0; c < 32; c += 1) {
    if (STAR_BIRD[r][c] === "." || seenCells.has(`${r},${c}`)) continue;
    const queue = [[r, c]];
    seenCells.add(`${r},${c}`);
    const cells = [];
    while (queue.length) {
      const [y, x] = queue.pop();
      cells.push([y, x]);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const ny = y + dy;
          const nx = x + dx;
          const key = `${ny},${nx}`;
          if (ny >= 0 && ny < 32 && nx >= 0 && nx < 32 && !seenCells.has(key) && STAR_BIRD[ny][nx] !== ".") {
            seenCells.add(key);
            queue.push([ny, nx]);
          }
        }
      }
    }
    components.push(cells);
  }
}
components.sort((a, b) => b.length - a.length);
for (const cell of components[0]) birdCells.add(cell.join(","));
for (const comp of components.slice(1)) {
  if (comp.every(([y, x]) => STAR_BIRD[y][x] === "I")) {
    for (const cell of comp) birdCells.add(cell.join(","));
  }
}

function starBirdFrame(dy) {
  const pixels = [];
  for (let r = 0; r < 32; r += 1) {
    for (let c = 0; c < 32; c += 1) {
      const color = STAR_BIRD[r][c];
      if (color === ".") continue;
      const y = r + (birdCells.has(`${r},${c}`) ? dy : 0);
      if (y >= 0 && y < 32) pixels.push([c, y, color]);
    }
  }
  return pixels;
}

const FRAMES = [0, 0, -1, -1, 0, 0].map(starBirdFrame);

function groupByColor(pixels) {
  const map = new Map();
  for (const [x, y, c] of pixels) {
    if (!map.has(c)) map.set(c, []);
    map.get(c).push([x, y]);
  }
  return Object.keys(PALETTE).filter((c) => map.has(c)).map((c) => [c, map.get(c)]);
}

function serve() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = path.join(WEB, path.normalize(rel).replace(/^([/\\])+/, ""));
    if (!file.startsWith(WEB) || !existsSync(file)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = await serve();
  const port = server.address().port;
  console.log("serving", WEB, "on", port);

  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: TMP, size: { width: 1280, height: 800 } },
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("PAGE ERROR:", e.message));
  await page.goto("http://127.0.0.1:" + port + "/?debug=1", { waitUntil: "domcontentloaded" });
  await page.addStyleTag({ content: "#hud{display:none!important}" });
  await page.waitForFunction(() => window.__pt && window.__pt.session() !== null, undefined, { timeout: 30000 });
  await page.evaluate((colors) => { window.__birdColors = colors; }, PALETTE);
  await wait(2600);

  // New 32x32 document through the real menu.
  await page.locator("#btn-more").click();
  await page.waitForSelector("#more-menu:not([hidden])");
  await wait(500);
  await page.locator("#btn-new").click();
  await wait(400);
  await page.locator("#new-width").fill("32");
  await page.locator("#new-height").fill("32");
  await wait(300);
  await page.locator("#new-create").click();
  await page.waitForFunction(() => window.__pt.session().canvas_width() === 32, undefined, { timeout: 15000 });
  await wait(900);

  // The timeline opens with a fresh document; only toggle it when closed.
  const timelineOpen = await page.evaluate(
    () => getComputedStyle(document.querySelector("#timeline")).display !== "none"
  );
  if (!timelineOpen) {
    await page.locator("#btn-more").click();
    await page.waitForSelector("#more-menu:not([hidden])");
    await wait(400);
    await page.locator("#btn-timeline-toggle").click();
  }
  await page.waitForSelector("#frame-add", { state: "visible", timeout: 10000 });
  await wait(800);

  const OFFSET = [0, 0];
  const groups = FRAMES.map((px) => groupByColor(px));

  // Paint frame 0 pixel by pixel so the recording shows the bird appearing.
  await page.evaluate(async ({ groups, offset }) => {
    const s = window.__pt.session();
    const pack = (c) => ((c[0] & 255) | ((c[1] & 255) << 8) | ((c[2] & 255) << 16) | ((c[3] & 255) << 24)) >>> 0;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const colors = window.__birdColors;
    const paint = async (frame, list, perPixel) => {
      for (const [color, pixels] of list) {
        const packed = pack(colors[color]);
        s.begin_stroke(0, frame, pixels[0][0] + offset[0], pixels[0][1] + offset[1], 1, packed);
        for (let i = 1; i < pixels.length; i += 1) {
          s.stroke_to(pixels[i][0] + offset[0], pixels[i][1] + offset[1]);
          if (perPixel && i % 3 === 0) {
            window.__pt.refreshCanvas();
            await sleep(4);
          }
        }
        s.end_stroke();
        window.__pt.refreshCanvas();
        await sleep(perPixel ? 120 : 40);
      }
    };
    await paint(0, groups[0], true);
  }, { groups: [groups[0]], offset: OFFSET });

  await wait(600);

  // Remaining frames: add an empty frame through the timeline, then paint it.
  for (let f = 1; f < FRAMES.length; f += 1) {
    await page.locator("#frame-add").click();
    await page.waitForFunction((n) => window.__pt.session().frames_json && JSON.parse(window.__pt.session().frames_json()).length === n, f + 1, { timeout: 10000 });
    await wait(250);
    await page.evaluate(async ({ list, offset }) => {
      const s = window.__pt.session();
      const pack = (c) => ((c[0] & 255) | ((c[1] & 255) << 8) | ((c[2] & 255) << 16) | ((c[3] & 255) << 24)) >>> 0;
      const colors = window.__birdColors;
      const frame = JSON.parse(s.frames_json()).length - 1;
      for (const [color, pixels] of list) {
        const packed = pack(colors[color]);
        s.begin_stroke(0, frame, pixels[0][0] + offset[0], pixels[0][1] + offset[1], 1, packed);
        for (let i = 1; i < pixels.length; i += 1) s.stroke_to(pixels[i][0] + offset[0], pixels[i][1] + offset[1]);
        s.end_stroke();
        window.__pt.refreshCanvas();
        await new Promise((r) => setTimeout(r, 30));
      }
    }, { list: groups[f], offset: OFFSET });
    await wait(350);
  }

  // Per-frame duration, then play the animation.
  for (let f = 0; f < FRAMES.length; f += 1) {
    await page.locator("#frame-duration").fill("140");
    await page.locator("#frame-duration").dispatchEvent("change");
    await wait(120);
  }
  await wait(500);
  await page.locator("#btn-play").click();
  await wait(3200);
  await page.locator("#btn-play").click();
  await wait(400);

  // Export dialog with GIF preselected.
  await page.locator("#btn-more").click();
  await page.waitForSelector("#more-menu:not([hidden])");
  await wait(400);
  await page.locator("#btn-export").click();
  await page.waitForSelector("#export-dialog:not([hidden])");
  await wait(500);
  await page.evaluate(() => {
    const set = (sel, value) => {
      const el = document.querySelector(sel);
      if (el) { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); }
    };
    set("#export-format", "gif");
    set("#export-scale", "8");
  });
  await wait(1600);

  // Let the core export the animation assets the site embeds.
  const exported = await page.evaluate((frames) => {
    const s = window.__pt.session();
    const toB64 = (bytes) => {
      let out = "";
      for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
      return btoa(out);
    };
    const anim = { frames, scale: 8, background: false, loop_play: true };
    const sheet = { frames, scale: 4, background: false, columns: frames.length, spacing: 0, margin: 0 };
    return {
      gif: toB64(s.export_animation_gif(JSON.stringify(anim))),
      apng: toB64(s.export_animation_apng(JSON.stringify(anim))),
      still: toB64(s.export_png(0, 4)),
      sheetPng: toB64(s.export_sprite_sheet_png(JSON.stringify(sheet))),
      sheetJson: String(s.export_sprite_sheet_json(JSON.stringify(sheet))),
    };
  }, FRAMES.map((_, index) => index));
  writeFileSync(path.join(MEDIA, "bird.gif"), Buffer.from(exported.gif, "base64"));
  writeFileSync(path.join(MEDIA, "bird.apng"), Buffer.from(exported.apng, "base64"));
  writeFileSync(path.join(MEDIA, "bird.png"), Buffer.from(exported.still, "base64"));
  writeFileSync(path.join(MEDIA, "sprite-strip.png"), Buffer.from(exported.sheetPng, "base64"));
  writeFileSync(path.join(MEDIA, "sprite-strip.json"), exported.sheetJson, "utf8");
  console.log("exported core assets");

  const video = page.video();
  await context.close();
  await browser.close();
  server.close();

  const raw = await video.path();
  console.log("raw video:", raw, existsSync(raw));
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", raw,
    "-vf", "fps=24,scale=960:-2:flags=lanczos", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-crf", "25", "-movflags", "+faststart", path.join(MEDIA, "hero.mp4")]);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", "7", "-i", raw,
    "-frames:v", "1", path.join(MEDIA, "hero-poster.webp")]);
  console.log("media:", readdirSync(MEDIA));
}

main().catch((e) => { console.error(e); process.exit(1); });
