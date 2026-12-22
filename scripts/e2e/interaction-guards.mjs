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
        ["truncated project", "truncated.pxproj", readFileSync(ctx.projectPath).subarray(0, 200), /打开失败/],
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
}
