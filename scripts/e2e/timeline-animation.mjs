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
}
