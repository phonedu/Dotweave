import { readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateRawSync, deflateSync, inflateRawSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import * as harness from "./harness.mjs";

const {
ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
} = harness;

export async function run(ctx) {
  const { page, browser, context, base, repoMock, externalRequests, pageErrors } = ctx;

    await runStep("boot loads the wasm session", async () => {
      await page.goto(`${base}/?debug=1`);
      await waitSession(page);
      assert((await page.title()).includes("Pixweft"), "unexpected title");
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 64, "default canvas");
    });
    await runStep("Home is the first visible screen on a normal launch", async () => {
      const hctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const hp = await hctx.newPage();
      const errs = [];
      hp.on("pageerror", (error) => errs.push(String(error)));
      try {
        await hp.goto(`${base}/`, { waitUntil: "domcontentloaded" });
        const first = await hp.evaluate(() => {
          const dialog = document.querySelector("#projects-dialog");
          const app = document.querySelector("#app");
          const cs = getComputedStyle(dialog);
          const rect = dialog.getBoundingClientRect();
          return {
            visible: !dialog.hidden && cs.display !== "none",
            home: dialog.classList.contains("home"),
            covers: rect.left <= 0 && rect.top <= 0 && rect.width >= innerWidth && rect.height >= innerHeight,
            opaque: cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent",
            inert: app.inert,
          };
        });
        assert(first.visible && first.home && first.covers && first.opaque && first.inert,
          `Home was not the first opaque screen: ${JSON.stringify(first)}`);
        await hp.waitForFunction(
          () => /新建或导入第一个工程/.test(document.querySelector("#home-hero-name").textContent),
          undefined,
          { timeout: 10000 }
        );
        // The editor never plays its Home -> editor entry on start-up.
        await hp.waitForFunction(() => document.documentElement.dataset.motionReady === "1");
        const bootMotion = await hp.evaluate(() => ({
          enter: document.querySelector("#app").classList.contains("page-enter"),
          name: getComputedStyle(document.querySelector("#app")).animationName,
        }));
        assert(!bootMotion.enter && bootMotion.name === "none",
          `editor animated on start-up: ${JSON.stringify(bootMotion)}`);
        await hp.locator("#projects-new").click();
        assert(await hp.locator("#new-dialog").isVisible(), "Home New button did not work before the list filled");
        assert(errs.length === 0, `page errors on Home launch: ${errs.join("; ")}`);
      } finally {
        await hctx.close();
      }
    });
    await runStep("pencil stroke changes the hash and undo restores it", async () => {
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await page.mouse.move(cx - 20, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 20, cy + 15, { steps: 6 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "stroke did not change the document");
      await page.locator("#btn-undo").click();
      const undone = await page.evaluate(() => window.__pt.session().content_hash());
      assert(undone === before, "undo did not restore the pre-stroke hash");
    });
    await runStep("save reports success", async () => {
      await page.locator("#btn-save").click();
      await page.waitForFunction(
        () => /已保存/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
    });
    await runStep("failed local save stays dirty, shows an error and retries", async () => {
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const failing = await fresh.newPage();
        failing.on("pageerror", (error) => pageErrors.push(`save failure: ${String(error)}`));
        await failing.goto(`${base}/?debug=1`);
        await waitSession(failing);
        await failing.evaluate(() => {
          window.__failProjectSaves = true;
          if (!IDBDatabase.prototype.__originalTransaction) {
            const original = IDBDatabase.prototype.transaction;
            IDBDatabase.prototype.__originalTransaction = original;
            IDBDatabase.prototype.transaction = function (names, mode, options) {
              const list = Array.isArray(names) ? names : [names];
              if (window.__failProjectSaves && list.includes("projects") && mode === "readwrite") {
                throw new DOMException("模拟磁盘写入失败", "QuotaExceededError");
              }
              return original.call(this, names, mode, options);
            };
          }
        });
        const before = await failing.evaluate(() => window.__pt.session().content_hash());
        const box = await failing.locator("#view").boundingBox();
        await failing.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await failing.mouse.down();
        await failing.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 10, { steps: 3 });
        await failing.mouse.up();
        await failing.locator("#btn-save").click();
        await failing.waitForFunction(
          () =>
            document.querySelector("#status-save").classList.contains("error") &&
            /保存失败/.test(document.querySelector("#status-save").textContent) &&
            /模拟磁盘写入失败/.test(document.querySelector("#toast").textContent),
          undefined,
          { timeout: 10000 }
        );
        assert(await failing.evaluate(() => window.__pt.ui.dirty === true), "failed save cleared dirty");
        assert(
          (await readEditorDb(failing)).projects.length === 0,
          "failed save still wrote a project record"
        );
        assert(
          (await failing.evaluate(() => window.__pt.session().content_hash())) !== before,
          "failed save lost the edit"
        );
        await failing.evaluate(() => { window.__failProjectSaves = false; });
        await failing.locator("#btn-save").click();
        await failing.waitForFunction(
          () =>
            /已保存/.test(document.querySelector("#status-save").textContent) &&
            window.__pt.ui.dirty === false,
          undefined,
          { timeout: 10000 }
        );
        assert(
          (await readEditorDb(failing)).projects.length === 1,
          "retry did not persist the project"
        );
      } finally {
        await fresh.close();
      }
    });
    await runStep("rename during an in-flight save stays dirty and persists", async () => {
      const savedRevision = await page.evaluate(() => window.__pt.session().revision());
      await page.evaluate(() => window.__pt.holdNextSave(1000));
      await page.locator("#btn-save").click();
      await page.waitForFunction(
        () => /保存中/.test(document.querySelector("#status-save").textContent),
        undefined,
        { timeout: 10000 }
      );
      // The save already captured bytes/revision; this rename must bump the
      // revision so that write cannot clear the dirty flag. The reload below
      // fails on the old behavior (first save clears dirty, later autosave is
      // a no-op because !dirty).
      await page.locator("#doc-name").fill("race-after");
      await page.locator("#doc-name").dispatchEvent("change");
      assert(
        (await page.evaluate(() => window.__pt.session().revision())) === savedRevision + 1,
        "rename during an in-flight save did not bump the revision"
      );
      await page.waitForFunction(
        () => !window.__pt.docs()[0].dirty,
        undefined,
        { timeout: 10000 }
      );
      await page.reload();
      await waitSession(page);
      await page.waitForFunction(
        () => document.querySelector("#doc-name").value === "race-after",
        undefined,
        { timeout: 10000 }
      );
    });
    await runStep("export project downloads .pxproj", async () => {
      ctx.exportedHash = await page.evaluate(() => window.__pt.session().content_hash());
      await openMore(page);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#btn-export-project").click(),
      ]);
      const name = download.suggestedFilename();
      assert(name.endsWith(".pxproj"), `unexpected filename ${name}`);
      ctx.projectPath = await download.path();
      assert(readFileSync(ctx.projectPath).length > 0, "empty project download");
    });
    await runStep("imports a browser-renamed .pxproj.zip", async () => {
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "roundtrip.pxproj.zip",
        mimeType: "application/zip",
        buffer: readFileSync(ctx.projectPath),
      });
      await page.waitForFunction(
        () => document.querySelector("#doc-name").value === "roundtrip",
        undefined,
        { timeout: 10000 }
      );
      await waitSession(page);
      assert(
        (await page.evaluate(() => window.__pt.session().canvas_width())) === 64,
        "imported project size"
      );
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === ctx.exportedHash,
        "imported content differs from the exported project"
      );
      const names = await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readonly");
              const all = tx.objectStore("projects").getAll();
              all.onsuccess = () => resolve(all.result.map((rec) => rec.name));
              all.onerror = () => reject(all.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      assert(names.includes("roundtrip"), "imported project was not saved locally");
    });
    await runStep("export PNG honours scale through the export dialog", async () => {
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      assert(await page.locator("#export-format").inputValue() === "png", "default format is not PNG");
      assert(await page.locator("#export-range-row").isHidden(), "PNG kept the frame range");
      assert(await page.locator("#export-loop-field").isHidden(), "PNG kept the loop option");
      await page.locator("#export-scale").selectOption("2");
      assert(
        /当前帧 · \d+×\d+/.test(await page.locator("#export-info").textContent()),
        "export info did not update"
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      assert(download.suggestedFilename().endsWith("@2x.png"), "scale not in filename");
      ctx.pngPath = await download.path();
      const bytes = readFileSync(ctx.pngPath);
      assert(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "not a PNG");
    });
    await runStep("PNG export composites the document background", async () => {
      await newCanvas(page, 8, 8, "background-export");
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
      await saveNow(page);
      await page.reload();
      await page.waitForFunction(
        () => window.__pt && window.__pt.session()
          && window.__pt.session().background_color() === 0xff0000ff,
        undefined,
        { timeout: 20000 }
      );

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      const [redDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const redBytes = readFileSync(await redDownload.path());
      assert(JSON.stringify(await pngPixel(page, redBytes, 2, 2)) === "[255,0,0,255]",
        "PNG did not composite the red background");

      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.locator("#canvas-bg-transparent").click();
      await page.locator("#canvas-cancel").click();
      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-background").selectOption("transparent");
      const [clearDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const clearBytes = readFileSync(await clearDownload.path());
      assert((await pngPixel(page, clearBytes, 2, 2))[3] === 0,
        "transparent background did not stay transparent in PNG");
    });
    await runStep("animation export dialog writes GIF, APNG and sprite sheet", async () => {
      await newCanvas(page, 8, 8, "anim-export");
      await page.locator('[data-tool="pencil"]').click();
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 1, 1);
      await page.locator("#frame-add").click();
      await setForegroundHex(page, "#0000ff");
      await clickCanvasPixel(page, 2, 2);
      await page.evaluate(() => {
        const session = window.__pt.session();
        session.set_frame_duration(0, 100);
        session.set_frame_duration(1, 200);
        session.add_tag("walk", "F0", "F1", 0xffff00ff, "forward");
      });

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("gif");
      await page.locator("#export-range").selectOption("all");
      await page.locator("#export-scale").selectOption("2");
      const [gifDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const gif = readFileSync(await gifDownload.path());
      assert(gif.subarray(0, 6).toString() === "GIF89a", "GIF signature missing");
      assert(gif.includes(Buffer.from("NETSCAPE2.0")), "GIF loop extension missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("apng");
      await page.locator("#export-range").selectOption("all");
      const [apngDownload] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#export-run").click(),
      ]);
      const apng = readFileSync(await apngDownload.path());
      assert(apng.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), "APNG signature");
      assert(apng.includes(Buffer.from("acTL")) && apng.includes(Buffer.from("fcTL")), "APNG chunks missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      await page.locator("#export-format").selectOption("sheet");
      await page.locator("#export-range").selectOption("tag");
      await page.locator("#export-tag").selectOption({ index: 1 });
      await page.locator("#export-scale").selectOption("1");
      await page.locator("#export-columns").fill("2");
      const sheetDownloads = [];
      let resolveSheet;
      const twoDownloads = new Promise((resolve) => { resolveSheet = resolve; });
      const onSheetDownload = (download) => {
        sheetDownloads.push(download);
        if (sheetDownloads.length >= 2) resolveSheet();
      };
      page.on("download", onSheetDownload);
      await page.locator("#export-run").click();
      await twoDownloads;
      page.off("download", onSheetDownload);
      const names = sheetDownloads.map((download) => download.suggestedFilename());
      assert(names.some((name) => name.endsWith(".png")), "sprite sheet PNG missing");
      assert(names.some((name) => name.endsWith(".json")), "sprite sheet JSON missing");
      const jsonDownload = sheetDownloads.find((download) => download.suggestedFilename().endsWith(".json"));
      const meta = JSON.parse(readFileSync(await jsonDownload.path(), "utf8"));
      assert(meta.frames.length === 2, "sprite sheet frame count");
      assert(meta.frames[0].duration === 100 && meta.frames[1].duration === 200, "sprite durations");
      assert(meta.tags[0].name === "walk", "sprite tag metadata missing");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      assert((await page.locator("#export-format").inputValue()) === "sheet", "export format not remembered");
      assert((await page.locator("#export-range").inputValue()) === "tag", "export range not remembered");
      assert((await page.locator("#export-columns").inputValue()) === "2", "sprite columns not remembered");
      assert((await page.locator("#export-sheet-preset").inputValue()) === "generic", "sprite preset not remembered");
      assert((await page.locator("#export-padding").inputValue()) === "0", "generic padding default changed");
      assert((await page.locator("#export-extrude").inputValue()) === "0", "generic extrude default changed");
      assert((await page.locator("#export-template").inputValue()) === "{name}_{index}", "frame template default changed");

      await page.locator("#export-sheet-preset").selectOption("aseprite-hash");
      assert((await page.locator("#export-padding").inputValue()) === "2", "Godot preset padding default");
      assert((await page.locator("#export-extrude").inputValue()) === "1", "Godot preset extrude default");
      assert((await page.locator("#export-sheet-hint").textContent()).includes("Nearest"), "Godot hint missing nearest filter note");
      await page.locator("#export-name").fill("hero");
      const asepriteDownloads = [];
      let resolveAseprite;
      const twoAsepriteDownloads = new Promise((resolve) => { resolveAseprite = resolve; });
      const onAsepriteDownload = (download) => {
        asepriteDownloads.push(download);
        if (asepriteDownloads.length >= 2) resolveAseprite();
      };
      page.on("download", onAsepriteDownload);
      await page.locator("#export-run").click();
      await twoAsepriteDownloads;
      page.off("download", onAsepriteDownload);
      const asepriteNames = asepriteDownloads.map((download) => download.suggestedFilename());
      assert(asepriteNames.includes("hero.png") && asepriteNames.includes("hero.json"), "Aseprite sheet filenames");
      const asepritePng = readFileSync(await asepriteDownloads.find((d) => d.suggestedFilename() === "hero.png").path());
      assert(asepritePng.readUInt32BE(16) === 24 && asepritePng.readUInt32BE(20) === 12,
        "Aseprite sheet PNG dimensions should include padding");
      const asepriteJson = readFileSync(await asepriteDownloads.find((d) => d.suggestedFilename() === "hero.json").path(), "utf8");
      const asepriteMeta = JSON.parse(asepriteJson);
      assert(asepriteMeta.meta.image === "hero.png", "Aseprite meta.image must match saved PNG");
      assert(asepriteMeta.meta.size.w === 24 && asepriteMeta.meta.size.h === 12, "Aseprite meta.size");
      assert(asepriteMeta.meta.format === "RGBA8888", "Aseprite format");
      assert(asepriteMeta.frames.hero_0 && asepriteMeta.frames.hero_1, "Aseprite hash frame names");
      assert(asepriteMeta.frames.hero_0.frame.x === 2 && asepriteMeta.frames.hero_0.frame.y === 2,
        "padding not reflected in frame origin");
      assert(asepriteMeta.frames.hero_0.frame.w === 8 && asepriteMeta.frames.hero_0.frame.h === 8,
        "Aseprite source frame size");
      assert(asepriteMeta.frames.hero_0.duration === 100 && asepriteMeta.frames.hero_1.duration === 200,
        "Aseprite durations");
      assert(asepriteMeta.frames.hero_0.rotated === false && asepriteMeta.frames.hero_0.trimmed === false,
        "Aseprite frame flags");
      assert(asepriteMeta.meta.frameTags[0].name === "walk"
        && asepriteMeta.meta.frameTags[0].direction === "forward", "Aseprite tag metadata");
      assert(Array.isArray(asepriteMeta.meta.layers) && Array.isArray(asepriteMeta.meta.slices),
        "Aseprite empty layers/slices");

      await openMore(page);
      await page.locator("#btn-export").click();
      await page.waitForSelector("#export-dialog:not([hidden])");
      assert((await page.locator("#export-format").inputValue()) === "sheet", "export format not remembered");
      assert((await page.locator("#export-range").inputValue()) === "tag", "export range not remembered");
      assert((await page.locator("#export-columns").inputValue()) === "2", "sprite columns not remembered");
      assert((await page.locator("#export-sheet-preset").inputValue()) === "aseprite-hash",
        "Aseprite hash preset not remembered");
      assert((await page.locator("#export-padding").inputValue()) === "2", "sprite padding not remembered");
      assert((await page.locator("#export-extrude").inputValue()) === "1", "sprite extrude not remembered");
      await page.locator("#export-extrude").fill("3");
      assert((await page.locator("#export-info").textContent()).includes("外扩不能大于内边距"),
        "invalid extrude should be explained in the export info");
      await page.locator("#export-extrude").fill("1");
      await page.locator("#export-cancel").click();
    });
    await runStep("archive preset packages a delivery ZIP with project, exports, docs and hash manifest", async () => {
      const readDeflatedZip = (buffer) => {
        const out = [];
        let offset = 0;
        while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
          const method = buffer.readUInt16LE(offset + 8);
          const compressed = buffer.readUInt32LE(offset + 18);
          const nameLength = buffer.readUInt16LE(offset + 26);
          const extraLength = buffer.readUInt16LE(offset + 28);
          const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString("utf8");
          const start = offset + 30 + nameLength + extraLength;
          const raw = buffer.subarray(start, start + compressed);
          out.push({ name, data: method === 8 ? inflateRawSync(raw) : raw });
          offset = start + compressed;
        }
        return out;
      };
      const previousPrefs = await page.evaluate(() => localStorage.getItem("pixeltool:export"));
      const previousAuthor = await page.evaluate(() => localStorage.getItem("pixeltool:author"));
      const profile = {
        name: "沈城",
        handle: "@shencheng",
        homepage: "https://example.test/shen",
        license: "CC BY 4.0",
        copyright: "© 2026 沈城",
        signature: "",
      };
      await page.evaluate((value) => localStorage.setItem("pixeltool:author", JSON.stringify(value)), profile);
      try {
        const beforeHash = await page.evaluate(() => window.__pt.session().content_hash());
        await openMore(page);
        await page.locator("#btn-export").click();
        await page.waitForSelector("#export-dialog:not([hidden])");
        await page.locator("#export-format").selectOption("sheet");
        await page.locator("#export-sheet-preset").selectOption("aseprite-hash");
        await page.locator("#export-range").selectOption("tag");
        await page.locator("#export-tag").selectOption({ index: 1 });
        await page.locator("#export-scale").selectOption("1");
        await page.locator("#export-columns").fill("2");
        await page.locator("#export-name").fill("hero");
        await page.locator("#export-preset").selectOption("archive");
        assert(await page.locator("#export-package").isChecked(), "archive preset did not enable packaging");
        assert(!(await page.locator("#export-watermark").isChecked()), "archive preset should disable watermark");
        assert(await page.locator("#export-metadata").isChecked(), "archive preset should keep metadata");
        assert(!(await page.locator("#export-trace").isChecked()), "archive preset should not enable trace");
        const downloadPromise = page.waitForEvent("download")
          .then((download) => ({ download }))
          .catch(() => null);
        const failurePromise = page.waitForFunction(
          () => document.querySelector("#toast")?.textContent.includes("导出失败"),
          undefined,
          { timeout: 15000 }
        ).then(() => ({
          error: page.evaluate(() => document.querySelector("#toast")?.textContent || ""),
        })).catch(() => null);
        await page.locator("#export-run").click();
        const outcome = (await Promise.race([downloadPromise, failurePromise])) || {};
        const download = outcome.download;
        assert(download, `delivery export failed: ${await outcome.error || pageErrors.join("; ")}`);
        assert(download.suggestedFilename() === "hero-delivery.zip",
          `unexpected delivery filename: ${download.suggestedFilename()}`);
        const zipBytes = readFileSync(await download.path());
        const entries = readStoredZip(zipBytes);
        assert(entries.every((entry) => entry.method === 0), "delivery ZIP should use stored entries");
        assert(
          entries.map((entry) => entry.name).join(",")
            === "hero.pxproj,hero.png,hero.json,LICENSE.txt,README.md,manifest.json",
          `delivery entries: ${entries.map((entry) => entry.name).join(",")}`
        );
        const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
        const manifest = JSON.parse(byName.get("manifest.json").toString("utf8"));
        assert(manifest.format === "pixweft-delivery" && manifest.version === 1 && manifest.kind === "project",
          "delivery manifest identity mismatch");
        assert(manifest.project.file === "hero.pxproj" && manifest.project.width === 8
          && manifest.project.height === 8 && manifest.project.frameCount === 2,
          `delivery project metadata: ${JSON.stringify(manifest.project)}`);
        assert(manifest.export.format === "sheet" && manifest.export.preset === "archive"
          && manifest.export.scale === 1 && manifest.export.range === "tag"
          && manifest.export.frameCount === 2 && manifest.export.background === "transparent",
          `delivery export metadata: ${JSON.stringify(manifest.export)}`);
        assert(manifest.export.metadata === true && manifest.export.watermark === false
          && manifest.export.trace === false && !("traceId" in manifest.export),
          `delivery effective options: ${JSON.stringify(manifest.export)}`);
        assert(manifest.export.sheet && manifest.export.sheet.preset === "aseprite-hash"
          && manifest.export.sheet.columns === 2 && manifest.export.sheet.padding === 2
          && manifest.export.sheet.extrude === 1 && manifest.export.sheet.template === "{name}_{index}",
          `delivery sheet options: ${JSON.stringify(manifest.export.sheet)}`);
        assert(manifest.author.name === "沈城" && manifest.author.handle === "@shencheng"
          && manifest.author.homepage === "https://example.test/shen"
          && manifest.author.license === "CC BY 4.0" && manifest.author.copyright === "© 2026 沈城"
          && !("signature" in manifest.author),
          `delivery author: ${JSON.stringify(manifest.author)}`);
        assert(manifest.files.length === 5, "manifest should list project, exports, LICENSE and README only");
        for (const item of manifest.files) {
          const data = byName.get(item.name);
          assert(data, `manifest lists missing entry ${item.name}`);
          assert(item.bytes === data.length, `manifest size mismatch for ${item.name}`);
          assert(item.sha256 === createHash("sha256").update(data).digest("hex"),
            `manifest sha256 mismatch for ${item.name}`);
        }
        const readme = byName.get("README.md").toString("utf8");
        assert(readme.includes("hero.pxproj") && readme.includes("hero.json")
          && readme.includes("manifest.json") && readme.includes("预设：归档（archive）")
          && readme.includes("本次导出未嵌入追踪 ID"),
          "README should describe the package files and preset");
        const license = byName.get("LICENSE.txt").toString("utf8");
        assert(license.includes("沈城") && license.includes("CC BY 4.0")
          && !license.includes("data:image"), "LICENSE should state author and license");
        const projectEntries = readDeflatedZip(byName.get("hero.pxproj"));
        const projectManifestEntry = projectEntries.find((entry) => entry.name === "manifest.json");
        assert(projectManifestEntry, "packaged .pxproj missing manifest.json");
        const projectManifest = projectManifestEntry.data.toString("utf8");
        assert(projectManifest.includes("沈城") && projectManifest.includes("CC BY 4.0"),
          "packaged .pxproj lost author metadata");
        assert((await page.evaluate(() => window.__pt.session().content_hash())) === beforeHash,
          "delivery archive export changed the document hash");

        await openMore(page);
        await page.locator("#btn-export").click();
        await page.waitForSelector("#export-dialog:not([hidden])");
        assert((await page.locator("#export-preset").inputValue()) === "archive",
          "export preset not remembered");
        assert(await page.locator("#export-package").isChecked(),
          "archive preset packaging choice not remembered");
        await page.locator("#export-preset").selectOption("deliver");
        assert(!(await page.locator("#export-watermark").isChecked()), "deliver preset should disable watermark");
        assert(!(await page.locator("#export-package").isChecked()), "deliver preset should disable packaging");
        await page.locator("#export-preset").selectOption("publish");
        assert(await page.locator("#export-watermark").isChecked(), "publish preset should enable watermark");
        assert(!(await page.locator("#export-package").isChecked()), "publish preset should disable packaging");
        await page.locator("#export-cancel").click();
      } finally {
        await page.evaluate(([prefs, author]) => {
          if (prefs === null) localStorage.removeItem("pixeltool:export");
          else localStorage.setItem("pixeltool:export", prefs);
          if (author === null) localStorage.removeItem("pixeltool:author");
          else localStorage.setItem("pixeltool:author", author);
        }, [previousPrefs, previousAuthor]);
      }
    });
    await runStep("backup all projects downloads a ZIP with project entries", async () => {
      await saveNow(page);
      await page.evaluate(() => window.__openSettings("storage"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#settings-backup").click(),
      ]);
      const entries = readStoredZip(readFileSync(await download.path()));
      const manifestEntry = entries.find((entry) => entry.name === "backup.json");
      assert(manifestEntry, "backup manifest missing");
      assert(entries.every((entry) => entry.method === 0), "backup should use stored ZIP entries");
      const manifest = JSON.parse(manifestEntry.data.toString("utf8"));
      assert(manifest.projects.length > 0, "backup manifest has no projects");
      assert(
        entries.every((entry) => entry.name === "backup.json" || entry.name.endsWith(".pxproj")),
        "backup must only contain backup.json and .pxproj entries"
      );
      assert(
        manifest.format === "pixweft-backup" && manifest.kind === "projects" && manifest.version === 1,
        "backup manifest identity mismatch"
      );
      assert(
        Object.keys(manifest).sort().join(",") === "exportedAt,format,kind,projects,version",
        "backup manifest must not carry credentials or unrelated settings"
      );
      for (const project of manifest.projects) {
        assert(
          Object.keys(project).sort().join(",") === "file,id,name,updatedAt",
          "backup project entry carries unexpected fields"
        );
      }
      const projectEntries = entries.filter((entry) => entry.name.endsWith(".pxproj"));
      assert(projectEntries.length === manifest.projects.length, "backup project count mismatch");
      assert(
        projectEntries.every((entry) => entry.data.length > 0),
        "backup contains an empty project"
      );
    });
    await runStep("import PNG as a layer and undo", async () => {
      await newCanvas(page, 8, 8, "import-layer");
      const before = await layerInfo(page);
      await openMore(page);
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.locator("#btn-import-layer").click(),
      ]);
      const pixels = Buffer.alloc(2 * 2 * 4);
      for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = 255;
        pixels[i + 3] = 255;
      }
      await chooser.setFiles({
        name: "layer.png",
        mimeType: "image/png",
        buffer: rgbaPng(2, 2, pixels),
      });
      await page.waitForFunction(
        (count) => JSON.parse(window.__pt.session().layers_json()).length === count + 1,
        before.length,
        { timeout: 10000 }
      );
      const after = await layerInfo(page);
      assert(after.length === before.length + 1, "import as layer did not add one layer");
      const layerId = await page.evaluate(() => window.__pt.ui.layerId);
      assert(after.some((layer) => layer.id === layerId), "imported layer was not selected");
      assert((await samplePixel(page, 0, 0, 0)) !== 0, "imported PNG pixels missing");
      await page.locator("#btn-undo").click();
      assert((await layerInfo(page)).length === before.length, "import layer undo failed");
    });
    await runStep("project library renames, duplicates, deletes and keeps recents", async () => {
      await newCanvas(page, 8, 8, "manage-alpha");
      await saveNow(page);
      await newCanvas(page, 8, 8, "manage-beta");
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        /(B|KB|MB)$/.test((await page.locator(".project-item").first().locator(".project-meta").textContent()).trim()),
        "project size missing from card meta"
      );
      let beta = page.locator(".project-item").filter({ hasText: "manage-beta" });
      assert(await beta.count() === 1, "manage-beta card missing");
      const betaId = await beta.getAttribute("data-id");
      assert(!(await beta.locator(".project-action").filter({ hasText: "删除" }).isDisabled()),
        "open project should be deletable");
      await beta.locator(".project-menu-btn").click();
      await beta.locator(".project-action").filter({ hasText: "改名" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-name").fill("manage-beta renamed");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => [...document.querySelectorAll(".project-item")]
          .some((item) => item.dataset.id === id && item.textContent.includes("manage-beta renamed")),
        betaId,
        { timeout: 10000 }
      );
      const renamed = page.locator(".project-item").filter({ hasText: "manage-beta renamed" });
      assert((await renamed.getAttribute("data-id")) === betaId, "rename changed project id");

      await renamed.locator(".project-menu-btn").click();
      await renamed.locator(".project-action").filter({ hasText: "复制" }).click();
      await page.waitForFunction(
        () => [...document.querySelectorAll(".project-name")]
          .some((name) => name.textContent.includes("manage-beta renamed 副本")),
        undefined,
        { timeout: 10000 }
      );
      const copy = page.locator(".project-item").filter({ hasText: "manage-beta renamed 副本" });
      const copyId = await copy.getAttribute("data-id");
      assert(copyId && copyId !== betaId, "duplicate reused the project id");
      await copy.locator(".project-menu-btn").click();
      await copy.locator(".project-action").filter({ hasText: "删除" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])");
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => ![...document.querySelectorAll(".project-item")].some((item) => item.dataset.id === id),
        copyId,
        { timeout: 10000 }
      );

      await page.locator(".project-item").filter({ hasText: "manage-beta renamed" })
        .locator(".project-card").click();
      await waitSession(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        (await page.locator(".project-item .project-name").first().textContent()).includes("manage-beta renamed"),
        "recently opened project is not first"
      );
      const deleteOpen = page.locator(".project-item").filter({ hasText: "manage-beta renamed" })
        .locator(".project-action").filter({ hasText: "删除" });
      assert(!(await deleteOpen.isDisabled()), "active project should be deletable");
      await page.locator(".project-item").filter({ hasText: "manage-beta renamed" }).locator(".project-menu-btn").click();
      await deleteOpen.click();
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        () => ![...document.querySelectorAll(".project-item")]
          .some((item) => item.textContent.includes("manage-beta renamed")),
        undefined,
        { timeout: 10000 }
      );
      assert(await page.locator("#projects-dialog").isVisible(), "library closed after deleting open project");
      assert((await page.locator(".doc-tab").count()) === 1, "delete left no usable tab");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
    });
    await runStep("import PNG as a single-layer document", async () => {
      await openSettingsImport(page);
      // download.path has no extension: give the file a real name so the
      // shell routes it through the PNG branch.
      await page.setInputFiles("#file-input", {
        name: "import@2x.png",
        mimeType: "image/png",
        buffer: readFileSync(ctx.pngPath),
      });
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert(!(await page.locator("#loss-scale-row").isVisible()), "scale row leaked into import");
      await page.locator("#loss-ok").click();
      await page.waitForFunction(
        () => /已导入 PNG/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      const width = await page.evaluate(() => window.__pt.session().canvas_width());
      assert(width === 128, `2x PNG import should be 128 wide, got ${width}`);
    });
    await runStep("snapshot recovery after a missing project record", async () => {
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readwrite");
              tx.objectStore("projects").clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      await page.reload();
      await waitSession(page);
      await page.waitForSelector("#recovery:not([hidden])", { timeout: 10000 });
      await page.locator("#recovery-restore").click();
      await page.waitForFunction(
        () => /已恢复/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert((await page.evaluate(() => window.__pt.session().canvas_width())) === 128, "snapshot lost");
    });
    // Regression: a global newest-snapshot lookup restored another project's
    // snapshot. Both projects keep snapshots; boot points at the older one.
    await runStep("recovery picks the last project's snapshot, not a newer one", async () => {
      await newCanvas(page, 96, 96, "snap-b");
      await drawStroke(page);
      await saveNow(page);
      // Keep snap-c's timestamp strictly newer so a global newest-snapshot
      // lookup would be visible in the assertion below.
      await page.waitForTimeout(10);
      await newCanvas(page, 112, 112, "snap-c");
      await drawStroke(page);
      await saveNow(page);

      const db = await readEditorDb(page);
      const b = db.projects.find((rec) => rec.name === "snap-b");
      const c = db.projects.find((rec) => rec.name === "snap-c");
      assert(b && c, "snap-b/snap-c records missing");
      const snapB = db.snapshots.find((rec) => rec.projectId === b.id);
      const snapC = db.snapshots.find((rec) => rec.projectId === c.id);
      assert(snapB && snapC, "snap-b/snap-c snapshots missing");
      assert(snapC.savedAt > snapB.savedAt, "snap-c snapshot should be newer");

      // Keep both snapshots, drop both records, and point boot at snap-b.
      await page.evaluate((id) => localStorage.setItem("pixeltool:last", id), b.id);
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readwrite");
              tx.objectStore("projects").clear();
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      await page.reload();
      await waitSession(page);
      await page.waitForSelector("#recovery:not([hidden])", { timeout: 10000 });
      const text = await page.locator("#recovery-text").textContent();
      assert(text.includes("snap-b"), `recovery should name snap-b, got: ${text}`);
      await page.locator("#recovery-restore").click();
      await page.waitForFunction(
        () => /已恢复/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      assert(
        (await page.evaluate(() => window.__pt.session().canvas_width())) === 96,
        "recovered the wrong project's snapshot"
      );
      assert(
        (await page.locator("#doc-name").inputValue()) === "snap-b",
        "recovered the wrong project name"
      );
    });
    await runStep("second tab gets a conflict copy instead of overwriting", async () => {
      const other = await context.newPage();
      other.on("pageerror", (error) => pageErrors.push(String(error)));
      other.on("console", (message) => {
        if (message.type() === "error") console.error("other console:", message.text());
      });
      await other.goto(`${base}/?debug=1`);
      await waitSession(other);

      // First tab writes a newer record.
      await page.locator("#doc-name").fill("conflict-source");
      await page.locator("#doc-name").dispatchEvent("change");
      await page.locator("#btn-save").click();
      // Wait for this save to actually finish (dirty clears) before the other
      // tab writes, otherwise the write order is nondeterministic.
      await page.waitForFunction(
        () => window.__pt.ui.dirty === false,
        undefined,
        { timeout: 10000 }
      );

      // Second tab still holds the older revision and saves.
      await other.locator("#doc-name").fill("conflict-loser");
      await other.locator("#doc-name").dispatchEvent("change");
      await other.locator("#btn-save").click();
      await other.waitForFunction(
        () => /冲突副本/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );
      await other.waitForSelector("#save-notice:not([hidden])");
      assert(
        (await other.locator("#save-notice-text").textContent()).includes("冲突副本"),
        "conflict notice not shown"
      );
      const names = await other.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool");
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("projects", "readonly");
              const all = tx.objectStore("projects").getAll();
              all.onsuccess = () => resolve(all.result.map((rec) => rec.name));
              all.onerror = () => reject(all.error);
            };
            req.onerror = () => reject(req.error);
          })
      );
      assert(names.includes("conflict-source"), "the original record was overwritten");
      assert(
        names.some((name) => name.includes("冲突副本")),
        "conflict copy was not saved"
      );
      await other.close();
    });
    await runStep("offline state is visible", async () => {
      await context.setOffline(true);
      await page.waitForFunction(() => navigator.onLine === false);
      const offlineClass = await page.evaluate(() =>
        document.querySelector("#status-save").classList.contains("offline")
      );
      assert(offlineClass, "offline class missing");
      await context.setOffline(false);
    });
    await runStep("100 strokes undo and redo stay consistent", async () => {
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const after = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) {
          // A 10x10 grid, so every stroke touches a distinct pixel.
          s.begin_stroke(0, 0, i % 10, Math.floor(i / 10), 1, 0xff000000);
          s.end_stroke();
        }
        return s.content_hash();
      });
      assert(after !== before, "100 strokes did not change the hash");

      const undone = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) s.undo();
        return s.content_hash();
      });
      assert(undone === before, "100 undos did not restore the start");

      const redone = await page.evaluate(() => {
        const s = window.__pt.session();
        for (let i = 0; i < 100; i += 1) s.redo();
        return s.content_hash();
      });
      assert(redone === after, "100 redos did not reach the end");
    });
    await runStep("corrupt project import is rejected without breaking the editor", async () => {
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "broken.pxproj",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("this is not a zip archive"),
      });
      await page.waitForFunction(
        () => /打开失败/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 12, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "app stopped accepting edits after a rejected import");
    });
    await runStep("Aseprite import shows loss report, unique names and readable errors", async () => {
      await newCanvas(page, 16, 16, "aseprite-base");
      const baseId = await page.evaluate(() => window.__pt.session().project_id());
      const importAseprite = async (fileName, fixtureName) => {
        await openSettingsImport(page);
        await page.setInputFiles("#file-input", {
          name: fileName,
          mimeType: "application/octet-stream",
          buffer: asepriteFixture(fixtureName),
        });
      };
      const sessionSummary = () =>
        page.evaluate(() => {
          const session = window.__pt.session();
          return {
            id: session.project_id(),
            name: document.querySelector("#doc-name").value,
            width: session.canvas_width(),
            height: session.canvas_height(),
            frames: JSON.parse(session.frames_json()).length,
            layers: JSON.parse(session.layers_json()).length,
            hash: session.content_hash(),
            docs: window.__pt.docs().length,
          };
        });

      // Lossless import: no-loss dialog, new project/tab, base record intact.
      await importAseprite("hero.aseprite", "rgba_multiframe.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert(
        (await page.locator("#loss-title").textContent()) === "已导入 Aseprite 工程",
        "Aseprite report title missing"
      );
      const noLossHint = await page.locator("#loss-hint").textContent();
      assert(
        noLossHint.includes("hero") && noLossHint.includes("没有损失"),
        `no-loss hint wrong: ${noLossHint}`
      );
      const noLossItems = await page.locator("#loss-list li").allTextContents();
      assert(
        noLossItems.length === 1 && noLossItems[0].includes("无损失"),
        `no-loss report items wrong: ${JSON.stringify(noLossItems)}`
      );
      assert(!(await page.locator("#loss-cancel").isVisible()), "Aseprite report leaked cancel");
      assert(!(await page.locator("#loss-scale-row").isVisible()), "Aseprite report leaked scale");
      assert(!(await page.locator("#loss-skip-row").isVisible()), "Aseprite report leaked skip");
      assert((await page.locator("#loss-ok").textContent()) === "关闭", "Aseprite report ok label");
      // Escape/back also closes a report, through dialog._cancel.
      await page.keyboard.press("Escape");
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      await waitToast(page, "已导入 Aseprite 工程（新标签）");
      const first = await sessionSummary();
      assert(first.id !== baseId, "Aseprite import reused the source project id");
      assert(first.name === "hero", `Aseprite project name is ${first.name}`);
      assert(
        first.width === 8 && first.height === 8 && first.frames === 3 && first.layers === 1,
        `Aseprite structure wrong: ${JSON.stringify(first)}`
      );
      const recordsAfterFirst = (await readEditorDb(page)).projects;
      assert(
        recordsAfterFirst.some((rec) => rec.id === baseId && rec.name === "aseprite-base"),
        "Aseprite import overwrote the current project record"
      );
      assert(
        recordsAfterFirst.some((rec) => rec.id === first.id && rec.name === "hero"),
        "Aseprite import did not create a new local record"
      );

      // The shared loss dialog must restore the PNG pre-confirm UI after a report.
      const beforePng = await sessionSummary();
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "cancel-me.png",
        mimeType: "image/png",
        buffer: makeTestPng(4, 4),
      });
      await page.waitForSelector("#loss-dialog:not([hidden])");
      assert((await page.locator("#loss-title").textContent()) === "导入 PNG", "PNG pre-confirm title wrong");
      assert(await page.locator("#loss-cancel").isVisible(), "PNG pre-confirm lost its cancel button");
      assert((await page.locator("#loss-ok").textContent()) === "继续", "PNG pre-confirm lost its ok label");
      assert(!(await page.locator("#loss-hint").isVisible()), "PNG pre-confirm leaked the Aseprite hint");
      await page.locator("#loss-cancel").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const afterPngCancel = await sessionSummary();
      assert(
        afterPngCancel.id === beforePng.id && afterPngCancel.docs === beforePng.docs,
        "canceling the PNG pre-confirm changed the document"
      );

      // Re-importing the same name gets a unique suffix and fresh identity.
      await importAseprite("hero.aseprite", "rgba_multiframe.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      await page.locator("#loss-ok").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const second = await sessionSummary();
      assert(second.id !== first.id, "second Aseprite import reused the first id");
      assert(second.name === "hero 2", `duplicate Aseprite name is ${second.name}`);
      assert(
        second.frames === 3 && second.width === 8 && second.height === 8,
        `second Aseprite import structure wrong: ${JSON.stringify(second)}`
      );

      // Lossy import surfaces localized items with counts.
      await importAseprite("palette.aseprite", "indexed_large_palette.aseprite");
      await page.waitForSelector("#loss-dialog:not([hidden])");
      const lossyItems = await page.locator("#loss-list li").allTextContents();
      assert(lossyItems.length === 3, `expected 3 loss items, got ${JSON.stringify(lossyItems)}`);
      assert(
        lossyItems.some((text) => text.includes("提示：索引色像素已按文件调色板转换为 RGBA8")),
        `indexed loss item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        lossyItems.some((text) => text.includes("警告：调色板已截断为前 32 色")),
        `palette truncation item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        lossyItems.some((text) => text.includes("警告：不支持调色板色块名称")),
        `palette name item missing: ${JSON.stringify(lossyItems)}`
      );
      assert(
        (await page.locator("#loss-hint").textContent()).includes("palette"),
        "lossy report hint missing project name"
      );
      await page.locator("#loss-ok").click();
      await page.waitForSelector("#loss-dialog", { state: "hidden" });
      const lossy = await sessionSummary();
      assert(lossy.name === "palette" && lossy.id !== second.id, "lossy Aseprite import identity wrong");

      // Malformed and over-limit files give readable errors without side effects.
      const beforeBad = await sessionSummary();
      const beforeBadRecords = (await readEditorDb(page)).projects.length;
      await importAseprite("broken.aseprite", "bad_header_magic.aseprite");
      await waitToast(page, "无法导入 Aseprite：不是有效的 \\.aseprite 文件（invalid-magic）");
      const afterBad = await sessionSummary();
      assert(
        afterBad.id === beforeBad.id && afterBad.hash === beforeBad.hash && afterBad.docs === beforeBad.docs,
        "malformed Aseprite import changed the current document or tabs"
      );
      assert(
        (await readEditorDb(page)).projects.length === beforeBadRecords,
        "malformed Aseprite import created a record"
      );
      await importAseprite("huge.aseprite", "oversize_canvas.aseprite");
      await waitToast(page, "无法导入 Aseprite：画布超过 1024×1024 上限（canvas-too-large）");
      const afterOversize = await sessionSummary();
      assert(
        afterOversize.id === beforeBad.id && afterOversize.hash === beforeBad.hash
          && afterOversize.docs === beforeBad.docs,
        "over-limit Aseprite import changed the current document or tabs"
      );
      assert(
        (await readEditorDb(page)).projects.length === beforeBadRecords,
        "over-limit Aseprite import created a record"
      );
      await page.evaluate(() => window.__pt.closeOtherTabs());
    });
    await runStep("Home has no import entry and Aseprite loss report fits a 390px viewport", async () => {
      const hctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const hp = await hctx.newPage();
      const errs = [];
      hp.on("pageerror", (error) => errs.push(String(error)));
      try {
        await hp.goto(`${base}/`, { waitUntil: "domcontentloaded" });
        await hp.waitForSelector("#projects-dialog:not([hidden])");
        await hp.waitForFunction(
          () => /新建或导入第一个工程/.test(document.querySelector("#home-hero-name").textContent),
          undefined,
          { timeout: 10000 }
        );
        const homeFit = await hp.evaluate(() => {
          const shell = document.querySelector(".home-shell");
          const settings = document.querySelector("#gallery-settings").getBoundingClientRect();
          const create = document.querySelector("#projects-new").getBoundingClientRect();
          return {
            importExists: Boolean(document.querySelector("#home-import")),
            scroll: shell.scrollWidth,
            client: shell.clientWidth,
            settingsLeft: settings.left,
            settingsRight: settings.right,
            createLeft: create.left,
            createRight: create.right,
            width: innerWidth,
          };
        });
        assert(!homeFit.importExists, "Home still has an import button");
        assert(
          homeFit.scroll <= homeFit.client + 1,
          `Home overflows horizontally at 390: ${JSON.stringify(homeFit)}`
        );
        assert(
          homeFit.settingsLeft >= -1 && homeFit.settingsRight <= homeFit.width + 1
            && homeFit.createLeft >= -1 && homeFit.createRight <= homeFit.width + 1,
          `Home actions leave a 390px viewport: ${JSON.stringify(homeFit)}`
        );

        const longName = "A".repeat(60);
        await hp.goto(`${base}/?debug=1`);
        await waitSession(hp);
        await openSettingsImport(hp);
        await hp.setInputFiles("#file-input", {
          name: `${longName}.aseprite`,
          mimeType: "application/octet-stream",
          buffer: asepriteFixture("extra_chunks.aseprite"),
        });
        await hp.waitForSelector("#loss-dialog:not([hidden])");
        const report = await hp.evaluate(() => {
          const dialog = document.querySelector("#loss-dialog .dialog");
          const list = document.querySelector("#loss-list");
          const rect = dialog.getBoundingClientRect();
          const ok = document.querySelector("#loss-ok").getBoundingClientRect();
          return {
            title: document.querySelector("#loss-title").textContent,
            hint: document.querySelector("#loss-hint").textContent,
            items: [...document.querySelectorAll("#loss-list li")].map((li) => li.textContent),
            scroll: dialog.scrollWidth,
            client: dialog.clientWidth,
            listScroll: list.scrollWidth,
            listClient: list.clientWidth,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            okBottom: ok.bottom,
            width: innerWidth,
            height: innerHeight,
            homeHidden: document.querySelector("#projects-dialog").hidden,
            cancelVisible: !document.querySelector("#loss-cancel").hidden,
          };
        });
        assert(report.title === "已导入 Aseprite 工程", `390 report title wrong: ${report.title}`);
        assert(report.hint.includes(longName), "390 report hint lost the long project name");
        assert(report.items.length === 7, `expected 7 loss items, got ${JSON.stringify(report.items)}`);
        assert(
          report.items.some((text) => text.includes("已忽略未知数据块")),
          `390 report missing localized item: ${JSON.stringify(report.items)}`
        );
        assert(
          report.scroll <= report.client + 1 && report.listScroll <= report.listClient + 1,
          `Aseprite report overflows horizontally at 390: ${JSON.stringify(report)}`
        );
        assert(
          report.left >= -1 && report.right <= report.width + 1
            && report.top >= -1 && report.bottom <= report.height + 1,
          `Aseprite report leaves a 390px viewport: ${JSON.stringify(report)}`
        );
        assert(report.okBottom <= report.height + 1, "Aseprite report close button is unreachable");
        assert(!report.cancelVisible, "Aseprite report shows a cancel button");

        // A short viewport forces the report list to scroll while keeping the
        // close action reachable without horizontal overflow.
        await hp.setViewportSize({ width: 390, height: 360 });
        await hp.waitForTimeout(120);
        const tall = await hp.evaluate(() => {
          const dialog = document.querySelector("#loss-dialog .dialog");
          const list = document.querySelector("#loss-list");
          const rect = dialog.getBoundingClientRect();
          const ok = document.querySelector("#loss-ok").getBoundingClientRect();
          return {
            listScroll: list.scrollHeight,
            listClient: list.clientHeight,
            okBottom: ok.bottom,
            top: rect.top,
            bottom: rect.bottom,
            scroll: dialog.scrollWidth,
            client: dialog.clientWidth,
            height: innerHeight,
          };
        });
        assert(
          tall.listScroll > tall.listClient,
          `short viewport did not scroll the loss list: ${JSON.stringify(tall)}`
        );
        assert(
          tall.top >= -1 && tall.bottom <= tall.height + 1 && tall.okBottom <= tall.height + 1,
          `Aseprite report actions leave a 360px-tall viewport: ${JSON.stringify(tall)}`
        );
        assert(tall.scroll <= tall.client + 1, `short viewport report overflows horizontally: ${JSON.stringify(tall)}`);
        await hp.setViewportSize({ width: 390, height: 844 });
        await hp.waitForTimeout(120);

        await hp.locator("#loss-ok").click();
        await hp.waitForSelector("#loss-dialog", { state: "hidden" });
        await hp.waitForFunction(
          () => /已导入 Aseprite 工程/.test(document.querySelector("#toast").textContent),
          undefined,
          { timeout: 10000 }
        );
        const imported = await hp.evaluate(() => {
          const session = window.__pt.session();
          return {
            name: document.querySelector("#doc-name").value,
            tab: document.querySelector(".doc-tab.active .name")?.textContent?.trim() || "",
            width: session.canvas_width(),
            frames: JSON.parse(session.frames_json()).length,
          };
        });
        assert(
          imported.name === longName && imported.tab === longName
            && imported.width === 8 && imported.frames === 1,
          `Settings Aseprite import wrong: ${JSON.stringify(imported)}`
        );
        assert(errs.length === 0, `page errors during Aseprite import: ${errs.join("; ")}`);
      } finally {
        await hctx.close();
      }
    });
}
