import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { deflateRawSync, deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import * as harness from "./harness.mjs";
import { storeZip } from "../../src/web/zip.js";

const {
ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
} = harness;

function readProjectRecords(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open("pixeltool");
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(["projects"], "readonly");
      const all = tx.objectStore("projects").getAll();
      tx.oncomplete = () => resolve(all.result.map((rec) => ({
        id: rec.id,
        name: rec.name,
        bytes: Array.from(rec.bytes || []),
      })));
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  }));
}

function patchZipMethod(zip, method = 8) {
  const out = Buffer.from(zip);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let eocd = -1;
  for (let at = out.length - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  assert(eocd >= 0, "test ZIP has no EOCD");
  const cd = view.getUint32(eocd + 16, true);
  view.setUint16(cd + 10, method, true);
  return out;
}

async function openProjectCard(page, id) {
  await page.locator(`.project-item[data-id="${id}"] .project-card`).click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#projects-dialog").hidden &&
      window.__pt?.session()?.project_id() === expected,
    id,
    { timeout: 10000 }
  );
}

export async function run(ctx) {
  const { page, browser, context, base, repoMock, externalRequests, pageErrors } = ctx;

    await runStep("header is one 48px row with Home and inline tab rename", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 16, 16, "header");
      const desktop = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          stageTop: parseFloat(getComputedStyle(document.querySelector("#stage")).top),
          home: { w: home.width, h: home.height },
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          palette: getComputedStyle(document.querySelector("#btn-palette-top")).display,
        };
      });
      assert(desktop.height === 48, `header height is ${desktop.height}`);
      assert(desktop.stageTop === 48, `stage starts at ${desktop.stageTop}`);
      assert(desktop.home.w >= 32 && desktop.tabsInside, "Home or tabs are not in the header row");
      assert(desktop.saveState !== "none" && desktop.palette !== "none", "header status controls missing");

      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      assert(await page.locator("#projects-dialog").isVisible(), "Home button did not open the project library");
      const modalFocus = await page.evaluate(() => ({
        appInert: document.querySelector("#app").inert,
        inside: document.querySelector("#projects-dialog").contains(document.activeElement),
      }));
      assert(modalFocus.appInert && modalFocus.inside, "Home did not take focus or inert the editor");
      for (let i = 0; i < 20; i += 1) await page.keyboard.press("Tab");
      assert(await page.evaluate(() => document.querySelector("#projects-dialog").contains(document.activeElement)),
        "Tab escaped the Home dialog");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
      assert(!(await page.evaluate(() => document.querySelector("#app").inert)), "editor stayed inert after Home closed");

      const active = page.locator(".doc-tab.active .doc-tab-main");
      await active.dblclick();
      await page.locator(".doc-tab-input").fill("角色行走");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(120);
      assert((await page.locator(".doc-tab.active .name").textContent()) === "角色行走",
        "inline tab rename did not stick");

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const phone = await page.evaluate(() => {
        const bar = document.querySelector("#topbar").getBoundingClientRect();
        const home = document.querySelector("#btn-home").getBoundingClientRect();
        const tabs = document.querySelector("#doc-tabs").getBoundingClientRect();
        return {
          height: bar.height,
          home: home.height,
          tabsInside: tabs.top >= bar.top && tabs.bottom <= bar.bottom,
          saveState: getComputedStyle(document.querySelector("#topbar-save-state")).display,
          save: getComputedStyle(document.querySelector("#btn-save")).display,
        };
      });
      assert(phone.height === 48 && phone.home >= 40, "phone header is not a 48px row");
      assert(phone.tabsInside, "phone tabs fall outside the header row");
      assert(phone.saveState === "none" && phone.save === "none", "phone header keeps desktop-only controls");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });
    await runStep("project gallery renders saved thumbnails", async () => {
      await newCanvas(page, 16, 16, "thumb");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 4, 4);
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForFunction(() => !document.querySelector("#projects-dialog").hidden);
      await page.waitForFunction(() => document.querySelector(".project-thumb img"));
      const thumb = await page.evaluate(() => {
        const img = document.querySelector(".project-thumb img");
        return { src: img?.src.slice(0, 22), width: img?.getBoundingClientRect().width || 0 };
      });
      assert(thumb.src.startsWith("data:image/png"), `thumbnail src is ${thumb.src}`);
      assert(thumb.width > 0, "thumbnail has no rendered width");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.waitForFunction(() => document.querySelector("#projects-dialog").hidden);
    });
    await runStep("importing a .pxproj twice creates independent identities", async () => {
      await newCanvas(page, 16, 16, "identity-export");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);
      const sourceId = await page.evaluate(() => window.__pt.session().project_id());
      assert(sourceId, "saved document has no project id");
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const file = path.join(os.tmpdir(), `px-identity-${process.pid}.pxproj`);
      writeFileSync(file, Buffer.from(bytes));

      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.locator("#import-choose-file").click();
        await imported.setInputFiles("#file-input", file);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          sourceId,
          { timeout: 10000 }
        );
        const firstId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(firstId && firstId !== sourceId, "file import reused the source identity");

        await imported.locator("#file-input").setInputFiles(file);
        await imported.waitForFunction(
          (expected) => window.__pt.session().project_id() !== expected,
          firstId,
          { timeout: 10000 }
        );
        const secondId = await imported.evaluate(() => window.__pt.session().project_id());
        assert(secondId !== firstId, "second import reused the first import's identity");

        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert(
          (await imported.locator(".project-card").count()) >= 2,
          "imports did not produce two local records"
        );
      } finally {
        await fresh.close();
        rmSync(file, { force: true });
      }
      assert(
        (await page.evaluate(() => window.__pt.session().project_id())) === sourceId,
        "source document identity changed"
      );
    });
    await runStep("importing a backup ZIP restores every project as copies", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const two = readFileSync(path.join(fixtureDir, "frames_tags_animation.pxproj"));
      const encoder = new TextEncoder();
      const backup = Buffer.from(storeZip([
        {
          name: "backup.json",
          data: encoder.encode(JSON.stringify({
            format: "pixweft-backup",
            kind: "projects",
            version: 1,
            exportedAt: 1766534400000,
            projects: [
              { id: "old-1", name: "备份工程一", file: "one.pxproj", updatedAt: 1 },
              { id: "old-2", name: "备份工程二", file: "two.pxproj", updatedAt: 2 },
            ],
          })),
        },
        { name: "one.pxproj", data: one },
        { name: "two.pxproj", data: two },
      ]));
      const before = Buffer.from(backup);
      const zipPath = path.join(os.tmpdir(), `pixweft-backup-e2e-${process.pid}-${Date.now()}.zip`);
      writeFileSync(zipPath, backup);
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`backup import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.locator("#import-choose-file").click();
        await imported.setInputFiles("#file-input", zipPath);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "备份导入结果",
          "backup import report missing");
        assert((await imported.locator("#loss-list li").count()) === 2,
          "backup import report should list both projects");
        assert(/已从备份导入 2 个工程/.test(await imported.locator("#loss-hint").textContent()),
          "backup import hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        assert((await imported.locator(".doc-tab.active .name").textContent()) === "备份工程一",
          "first restored project was not opened");
        const backupTabs = await imported.locator(".doc-tab .name").allTextContents();
        assert(backupTabs.filter((name) => name.startsWith("备份工程")).length === 1,
          "backup import should open only the first project");
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert((await imported.locator(".project-card").count()) >= 2,
          "backup import did not add two local records");
        const restored = await readProjectRecords(imported);
        assert(restored.length === 2 && restored.every((rec) => rec.name.startsWith("备份工程")),
          "backup import records mismatch");
        assert(readFileSync(zipPath).equals(before), "backup import mutated the source ZIP");
        rmSync(zipPath, { force: true });
        assert(!existsSync(zipPath), "source ZIP should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredById = new Map(restored.map((rec) => [rec.id, rec]));
        assert(
          afterReload.length === 2 &&
            afterReload.every((rec) =>
              restoredById.get(rec.id)?.name === rec.name &&
              restoredById.get(rec.id)?.bytes.join(",") === rec.bytes.join(",")),
          "backup projects were lost or changed after deleting the source ZIP"
        );
        for (const rec of afterReload) {
          await openProjectCard(imported, rec.id);
          assert(
            (await imported.evaluate(() => window.__pt.session().project_id())) === rec.id,
            `restored project ${rec.name} did not open after reload`
          );
          await imported.locator("#btn-home").click();
          await imported.waitForSelector("#projects-dialog:not([hidden])");
        }
      } finally {
        rmSync(zipPath, { force: true });
        await fresh.close();
      }
      assert(backup.equals(before), "backup import mutated the source ZIP");
    });

    await runStep("importing a folder copies every .pxproj project", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const two = readFileSync(path.join(fixtureDir, "frames_tags_animation.pxproj"));
      const folder = mkdtempSync(path.join(os.tmpdir(), "pixweft-folder-e2e-"));
      writeFileSync(path.join(folder, "folder-one.pxproj"), one);
      mkdirSync(path.join(folder, "nested"));
      writeFileSync(path.join(folder, "nested", "folder-two.pxproj"), two);
      writeFileSync(path.join(folder, "notes.txt"), "ignore");
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`folder import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.waitForSelector("#import-dialog:not([hidden])");
        assert((await imported.locator("#import-choose-file").isVisible())
          && (await imported.locator("#import-choose-folder").isVisible()),
          "import chooser must offer file and folder sources");
        const [chooser] = await Promise.all([
          imported.waitForEvent("filechooser"),
          imported.locator("#import-choose-folder").click(),
        ]);
        await chooser.setFiles(folder);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "文件夹导入结果",
          "folder import report missing");
        assert((await imported.locator("#loss-list li").count()) === 2,
          "folder import report should list both projects");
        assert(/已从文件夹导入 2 个工程/.test(await imported.locator("#loss-hint").textContent()),
          "folder import hint mismatch");
        assert(/复制到本机工程库/.test(await imported.locator("#loss-hint").textContent()),
          "folder import hint must explain copy semantics");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        assert((await imported.locator(".doc-tab.active .name").textContent()) === "folder-one",
          "first folder project was not opened");
        const folderTabs = await imported.locator(".doc-tab .name").allTextContents();
        assert(folderTabs.filter((name) => name === "folder-one" || name === "folder-two").length === 1,
          "folder import should open only the first project");
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        assert((await imported.locator(".project-card").count()) >= 2,
          "folder import did not add two local records");
        const restored = await readProjectRecords(imported);
        assert(
          restored.length === 2 &&
            restored.map((rec) => rec.name).sort().join(",") === "folder-one,folder-two",
          "folder import records mismatch"
        );
        assert(
          readFileSync(path.join(folder, "folder-one.pxproj")).equals(one) &&
            readFileSync(path.join(folder, "nested", "folder-two.pxproj")).equals(two) &&
            readFileSync(path.join(folder, "notes.txt"), "utf8") === "ignore",
          "folder import modified source files"
        );
        rmSync(folder, { recursive: true, force: true });
        assert(!existsSync(folder), "source folder should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredById = new Map(restored.map((rec) => [rec.id, rec]));
        assert(
          afterReload.length === 2 &&
            afterReload.every((rec) =>
              restoredById.get(rec.id)?.name === rec.name &&
              restoredById.get(rec.id)?.bytes.join(",") === rec.bytes.join(",")),
          "folder projects were lost or changed after deleting the source folder"
        );
        for (const rec of afterReload) {
          await openProjectCard(imported, rec.id);
          assert(
            (await imported.evaluate(() => window.__pt.session().project_id())) === rec.id,
            `folder project ${rec.name} did not open after reload`
          );
          await imported.locator("#btn-home").click();
          await imported.waitForSelector("#projects-dialog:not([hidden])");
        }
      } finally {
        await fresh.close();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    await runStep("single project import survives deleting the source file", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const sourcePath = path.join(os.tmpdir(), `pixweft-single-e2e-${process.pid}-${Date.now()}.pxproj`);
      const sourceName = path.basename(sourcePath, ".pxproj");
      writeFileSync(sourcePath, one);
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`single import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await openSettingsImport(imported);
        await imported.setInputFiles("#file-input", sourcePath);
        await imported.waitForFunction(
          (name) => document.querySelector(".doc-tab.active .name")?.textContent === name,
          sourceName,
          { timeout: 10000 }
        );
        const restored = await readProjectRecords(imported);
        const record = restored.find((rec) => rec.name === sourceName);
        assert(record && record.bytes.length > 0, "single import did not create a local record");
        assert(readFileSync(sourcePath).equals(one), "single import mutated the source .pxproj");
        rmSync(sourcePath, { force: true });
        assert(!existsSync(sourcePath), "source .pxproj should be gone for the persistence check");
        await imported.reload();
        await waitSession(imported);
        await imported.locator("#btn-home").click();
        await imported.waitForSelector("#projects-dialog:not([hidden])");
        const afterReload = await readProjectRecords(imported);
        const restoredAfterReload = afterReload.find((rec) => rec.id === record.id);
        assert(
          restoredAfterReload &&
            restoredAfterReload.name === sourceName &&
            restoredAfterReload.bytes.join(",") === record.bytes.join(","),
          "single project was lost or changed after deleting the source file"
        );
        await openProjectCard(imported, record.id);
        assert(
          (await imported.evaluate(() => window.__pt.session().project_id())) === record.id,
          "single project did not open after deleting the source file"
        );
      } finally {
        rmSync(sourcePath, { force: true });
        await fresh.close();
      }
    });

    await runStep("corrupt backup and folder entries are reported without clearing the library", async () => {
      const fixtureDir = path.join(ROOT, "src/crates/pixel-io/tests/fixtures/pxproj");
      const one = readFileSync(path.join(fixtureDir, "minimal.pxproj"));
      const encoder = new TextEncoder();
      const folder = mkdtempSync(path.join(os.tmpdir(), "pixweft-corrupt-e2e-"));
      const fresh = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      try {
        const imported = await fresh.newPage();
        imported.on("pageerror", (error) => pageErrors.push(`corrupt import: ${String(error)}`));
        await imported.goto(`${base}/?debug=1`);
        await waitSession(imported);
        await newCanvas(imported, 16, 16, "keep-me");
        await clickCanvasPixel(imported, 2, 2);
        await saveNow(imported);
        const keptBefore = await readProjectRecords(imported);
        assert(keptBefore.length === 1 && keptBefore[0].name === "keep-me",
          "pre-existing project missing");

        const badBackupVariants = [
          ["path traversal", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "evil.pxproj", name: "evil" }],
              })),
            },
            { name: "evil.pxproj", data: one },
            { name: "../escape.pxproj", data: one },
          ]), /ZIP 无法读取/],
          ["compressed entries", patchZipMethod(storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "A.pxproj", name: "A" }],
              })),
            },
            { name: "A.pxproj", data: one },
          ])), /仅支持未压缩存储/],
          ["future version", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({ version: 2, projects: [] })),
            },
          ]), /不支持的备份版本/],
          ["full backup", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                format: "pixweft-backup",
                kind: "full",
                version: 1,
                projects: [],
              })),
            },
          ]), /全量应用备份/],
          ["unlisted file", storeZip([
            {
              name: "backup.json",
              data: encoder.encode(JSON.stringify({
                version: 1,
                projects: [{ file: "A.pxproj", name: "A" }],
              })),
            },
            { name: "A.pxproj", data: one },
            { name: "extra.txt", data: encoder.encode("extra") },
          ]), /未列出的文件/],
        ];
        for (const [label, buffer, pattern] of badBackupVariants) {
          await imported.evaluate(() => {
            const toast = document.querySelector("#toast");
            toast.hidden = true;
            toast.textContent = "";
          });
          await openSettingsImport(imported);
          await imported.setInputFiles("#file-input", {
            name: "bad-backup.zip",
            mimeType: "application/zip",
            buffer: Buffer.from(buffer),
          });
          await imported.waitForFunction(
            (source) => new RegExp(source).test(document.querySelector("#toast").textContent),
            pattern.source,
            { timeout: 10000 }
          );
          const after = await readProjectRecords(imported);
          assert(
            after.length === 1 &&
              after[0].id === keptBefore[0].id &&
              after[0].bytes.join(",") === keptBefore[0].bytes.join(","),
            `${label}: rejected backup changed the library`
          );
        }

        const partialBackup = Buffer.from(storeZip([
          {
            name: "backup.json",
            data: encoder.encode(JSON.stringify({
              format: "pixweft-backup",
              kind: "projects",
              version: 1,
              projects: [
                { file: "good.pxproj", name: "备份好工程" },
                { file: "bad.pxproj", name: "备份坏工程" },
              ],
            })),
          },
          { name: "good.pxproj", data: one },
          { name: "bad.pxproj", data: encoder.encode("not a project") },
        ]));
        await openSettingsImport(imported);
        await imported.setInputFiles("#file-input", {
          name: "pixweft-backup-partial.zip",
          mimeType: "application/zip",
          buffer: partialBackup,
        });
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "备份导入结果",
          "partial backup report missing");
        const partialLines = await imported.locator("#loss-list li").allTextContents();
        assert(partialLines.some((line) => /^已导入：备份好工程/.test(line)),
          "good backup entry was not imported");
        assert(partialLines.some((line) => /^失败：备份坏工程（/.test(line)),
          "corrupt backup entry was not reported");
        assert(/已从备份导入 1 个工程，1 个失败/.test(await imported.locator("#loss-hint").textContent()),
          "partial backup hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        const withGood = await readProjectRecords(imported);
        assert(withGood.length === 2, "partial backup did not add exactly one record");
        assert(
          withGood.some((rec) =>
            rec.id === keptBefore[0].id &&
            rec.name === "keep-me" &&
            rec.bytes.join(",") === keptBefore[0].bytes.join(",")),
          "partial backup overwrote the existing project"
        );
        assert(withGood.some((rec) => rec.name === "备份好工程"), "restored good project missing");

        writeFileSync(path.join(folder, "good-folder.pxproj"), one);
        writeFileSync(path.join(folder, "bad-folder.pxproj"), "not a project");
        writeFileSync(path.join(folder, "notes.txt"), "ignore");
        await imported.evaluate(() => window.__openSettings("storage"));
        await imported.locator("#settings-import").click();
        await imported.waitForSelector("#import-dialog:not([hidden])");
        const [chooser] = await Promise.all([
          imported.waitForEvent("filechooser"),
          imported.locator("#import-choose-folder").click(),
        ]);
        await chooser.setFiles(folder);
        await imported.waitForFunction(() => !document.querySelector("#loss-dialog").hidden, undefined, { timeout: 10000 });
        assert((await imported.locator("#loss-title").textContent()) === "文件夹导入结果",
          "partial folder report missing");
        const folderLines = await imported.locator("#loss-list li").allTextContents();
        assert(folderLines.some((line) => /^已导入：.*good-folder\.pxproj$/.test(line)),
          "good folder entry was not imported");
        assert(folderLines.some((line) => /^失败：.*bad-folder\.pxproj（/.test(line)),
          "corrupt folder entry was not reported");
        assert(/已从文件夹导入 1 个工程，1 个失败/.test(await imported.locator("#loss-hint").textContent()),
          "partial folder hint mismatch");
        await imported.locator("#loss-ok").click();
        await imported.waitForFunction(() => document.querySelector("#loss-dialog").hidden);
        const withFolder = await readProjectRecords(imported);
        assert(withFolder.length === 3, "partial folder import did not add exactly one record");
        assert(withFolder.some((rec) => rec.name === "good-folder"), "restored folder project missing");
        assert(
          withFolder.some((rec) =>
            rec.name === "keep-me" &&
            rec.id === keptBefore[0].id &&
            rec.bytes.join(",") === keptBefore[0].bytes.join(",")),
          "partial folder import changed the existing project"
        );
      } finally {
        await fresh.close();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    await runStep("project gallery lists, continues and creates projects", async () => {
      await newCanvas(page, 16, 16, "gallery");
      await page.locator('[data-tool="pencil"]').click();
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      assert(
        /工程库/.test(await page.locator("#projects-title").textContent()),
        "gallery title missing"
      );
      assert((await page.locator(".project-card").count()) >= 1, "gallery has no project cards");
      assert(!(await page.locator("#projects-continue").isHidden()), "continue button is hidden");
      const heroLayout = await page.evaluate(() => {
        const hero = document.querySelector("#home-hero").getBoundingClientRect();
        const name = document.querySelector("#home-hero-name").getBoundingClientRect();
        const button = document.querySelector("#projects-continue").getBoundingClientRect();
        const row = document.querySelector(".home-hero-title-row");
        return {
          height: hero.height,
          buttonRightOfName: button.left >= name.right - 1,
          sameRow: Math.abs((button.top + button.bottom) / 2 - (name.top + name.bottom) / 2) <= 12,
          fits: row.scrollWidth <= row.clientWidth + 1,
        };
      });
      assert(heroLayout.height <= 132, `home hero is ${heroLayout.height}px, expected compact <=132px`);
      assert(heroLayout.buttonRightOfName && heroLayout.sameRow,
        `continue button is not beside the project name: ${JSON.stringify(heroLayout)}`);
      assert(heroLayout.fits, `home hero title row overflows: ${JSON.stringify(heroLayout)}`);

      await page.locator("#projects-continue").click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "gallery did not close");

      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator("#projects-new").click();
      await page.locator("#new-width").fill("20");
      await page.locator("#new-height").fill("20");
      await page.locator("#new-create").click();
      await page.waitForFunction(() => window.__pt.session().canvas_width() === 20);
      assert(await page.locator("#projects-dialog").isHidden(), "new did not close the gallery");

      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.locator(".project-card").first().click();
      await waitSession(page);
      assert(await page.locator("#projects-dialog").isHidden(), "card did not close the gallery");

      // Phone: the gallery sheet stays on screen.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      const fit = await page.evaluate(() => {
        const sheet = document.querySelector("#projects-dialog .gallery").getBoundingClientRect();
        return { left: sheet.left, right: sheet.right, width: window.innerWidth };
      });
      assert(fit.left >= 0 && fit.right <= fit.width + 1, "gallery overflows a phone");
      await page.evaluate(() => document.querySelector("#projects-cancel").click());
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(120);
    });
    await runStep("cloud list imports a remote project and aligns sync state", async () => {
      // Build the remote project in a fresh context so its id is not local here.
      const source = await browser.newContext({ acceptDownloads: true, serviceWorkers: "block" });
      let bytes;
      let id;
      const remoteName = "云端样本";
      try {
        const src = await source.newPage();
        src.on("pageerror", (error) => pageErrors.push(`cloud-src: ${String(error)}`));
        await src.goto(`${base}/?debug=1`);
        await waitSession(src);
        await newCanvas(src, 16, 16, "cloud-source");
        await src.locator("#doc-name").fill(remoteName);
        await src.locator("#doc-name").evaluate((el) =>
          el.dispatchEvent(new Event("change", { bubbles: true }))
        );
        await src.locator('[data-tool="pencil"]').click();
        await clickCanvasPixel(src, 3, 4);
        await saveNow(src);
        id = await src.evaluate(() => window.__pt.session().project_id());
        assert(id, "source project has no id");
        bytes = await src.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      } finally {
        await source.close();
      }

      const base64 = Buffer.from(bytes).toString("base64");
      const requests = [];
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const url = request.url();
        const method = request.method();
        requests.push({ url, method });
        if (method === "GET" && url.endsWith("/contents/projects")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([
              { type: "file", name: "cloud-1.pxproj", sha: "s-cloud", size: bytes.length },
            ]),
          });
          return;
        }
        if (method === "GET" && url.endsWith("/cloud-1.pxproj")) {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ content: base64, sha: "s-cloud", size: bytes.length }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ sha: "s-cloud" }),
        });
      });

      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        assert(
          /未配置/.test(await page.locator("#cloud-list").textContent()),
          "unconfigured cloud list should say so"
        );
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        assert(
          /cloud-1/.test(await page.locator(".cloud-row .cloud-key").textContent()),
          "cloud list did not show the remote key"
        );

        const writesBefore = requests.filter((r) => r.method !== "GET").length;
        await page.locator(".cloud-row button").click();
        await page.waitForFunction(
          (expected) => window.__pt.session().project_id() === expected,
          id,
          { timeout: 15000 }
        );
        assert(
          (await page.evaluate(() => window.__pt.session().document_name())) === remoteName,
          "imported document name is wrong"
        );
        assert(
          /云端样本/.test(await page.locator("#doc-tab-list .doc-tab.active").textContent()),
          "imported tab name is wrong"
        );
        const state = await page.evaluate((projectId) => {
          const raw = JSON.parse(localStorage.getItem("pixeltool:sync:v2:state") || "{}");
          const backend = raw.backends?.[raw.activeBackendId];
          return backend?.baselines?.[projectId] || null;
        }, id);
        assert(state && state.remoteKey === "cloud-1", "import did not seed the sync state");
        assert(state.remoteSha === "s-cloud", "import did not record the remote sha");

        // Importing the same remote again activates the open tab, no duplicate.
        const docCount = await page.evaluate(() => window.__pt.docs().length);
        await page.evaluate(() => window.__openSettings("sync"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.locator("#cloud-refresh").click();
        await page.waitForSelector(".cloud-row");
        await page.locator(".cloud-row button").click();
        await waitToast(page, "已打开");
        assert(
          (await page.evaluate(() => window.__pt.docs().length)) === docCount,
          "duplicate import added a tab"
        );

        await page.waitForTimeout(3600);
        const writesAfter = requests.filter((r) => r.method !== "GET").length;
        assert(writesAfter === writesBefore, "import immediately pushed the same bytes back");
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:cred");
          localStorage.removeItem("pixeltool:sync:state");
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
      }
    });
    await runStep("corrupt PNG import is rejected without breaking the editor", async () => {
      // Skip the import loss dialog for this check.
      await page.evaluate(() => localStorage.setItem("lossAck:import-png", "1"));
      await openSettingsImport(page);
      await page.setInputFiles("#file-input", {
        name: "broken.png",
        mimeType: "image/png",
        buffer: Buffer.from("not a png at all"),
      });
      await page.waitForFunction(
        () => /无法导入 PNG/.test(document.querySelector("#toast").textContent),
        undefined,
        { timeout: 10000 }
      );

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const box = await page.locator("#view").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 10, box.y + box.height / 2 + 10, { steps: 3 });
      await page.mouse.up();
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(after !== before, "app stopped accepting edits after a rejected PNG");
    });
}
