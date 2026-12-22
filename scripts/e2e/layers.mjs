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
}
