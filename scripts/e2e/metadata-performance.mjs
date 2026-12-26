import { readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { deflateRawSync, deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import * as harness from "./harness.mjs";

const {
ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
} = harness;

export async function run(ctx) {
  const { page, browser, context, base, repoMock, externalRequests, pageErrors } = ctx;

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
      await page.locator("#export-format").selectOption("png");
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
      await page.locator("#export-format").selectOption("png");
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
    await runStep("mobile settings uses the capsule navigation and hides its own close/back buttons", async () => {
      const mctx = await browser.newContext({
        viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1,
      });
      const mp = await mctx.newPage();
      mp.on("pageerror", (error) => pageErrors.push(String(error)));
      await mp.goto(`${base}/?debug=1`);
      await waitSession(mp);
      await mp.locator("#btn-home").click();
      await mp.waitForSelector("#projects-dialog:not([hidden])");
      await mp.locator('#home-nav [data-home-tab="new"]').click();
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
      await mp.locator('#home-nav [data-home-tab="settings"]').click();
      await mp.waitForSelector("#settings-dialog:not([hidden])");
      const root = await mp.evaluate(() => {
        const nav = document.querySelector("#home-nav");
        const rect = nav.getBoundingClientRect();
        const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return {
          closeDisplay: getComputedStyle(document.querySelector("#settings-close")).display,
          backDisplay: getComputedStyle(document.querySelector("#settings-back")).display,
          capsuleDisplay: getComputedStyle(nav).display,
          capsuleOnTop: Boolean(top && top.closest("#home-nav")),
          current: nav.querySelector('[aria-current="page"]')?.dataset.homeTab || null,
        };
      });
      assert(root.closeDisplay === "none" && root.backDisplay === "none",
        `mobile settings still shows close/back: ${JSON.stringify(root)}`);
      assert(root.capsuleDisplay === "grid" && root.capsuleOnTop,
        `capsule is not usable on top of the settings page: ${JSON.stringify(root)}`);
      assert(root.current === "settings",
        `capsule does not mark settings as the current tab: ${JSON.stringify(root)}`);
      await mp.locator('[data-settings-cat="storage"]').click();
      await mp.waitForTimeout(100);
      assert(await mp.locator("#settings-back").isHidden(), "mobile settings detail still shows the back button");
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
      await tp.locator('#home-nav [data-home-tab="new"]').click();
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
      const sheet = await tp.evaluate(() => {
        const cs = getComputedStyle(document.querySelector("#timeline-body"));
        return { name: cs.animationName, duration: cs.animationDuration, timing: cs.animationTimingFunction };
      });
      assert(sheet.name === "overlay-sheet-in", `timeline sheet entry animation mismatch: ${sheet.name}`);
      assert(sheet.duration.includes("0.26s"), `timeline sheet duration mismatch: ${sheet.duration}`);
      assert(sheet.timing.includes("cubic-bezier(0.32, 0.72, 0, 1)"), `timeline sheet easing mismatch: ${sheet.timing}`);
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
}
