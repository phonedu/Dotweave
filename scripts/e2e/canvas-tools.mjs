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
      const measure = async () => {
        // Fit is asserted on the settled flyout: the entry rise shifts it by up to 4px.
        await page.evaluate(() => Promise.all(
          document.getAnimations().map((a) => a.finished.catch(() => {}))
        ));
        return page.evaluate(() => {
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
      };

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
}
