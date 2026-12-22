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
}
