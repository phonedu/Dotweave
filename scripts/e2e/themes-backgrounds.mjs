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

    await runStep("theme modes switch, persist and follow the system", async () => {
      // An empty document makes the checkerboard visible if the background is
      // transparent; the canvas edge also changes with the theme, so sample a
      // short strip across the border instead of a single background pixel.
      await newCanvas(page, 16, 16, "theme-canvas");
      const canvasEdge = () => page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const x = Math.max(0, Math.floor(rect.x * dpr) - 1);
        const y = Math.max(0, Math.min(view.height - 1, Math.floor((rect.y + rect.h / 2) * dpr)));
        const width = Math.max(2, Math.round(3 * dpr));
        return [...ctx.getImageData(x, y, width, 1).data];
      });
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.evaluate(() => {
        window.__systemBarCalls = [];
        window.pixweftSystemBars = { setDark: (dark) => window.__systemBarCalls.push(dark) };
      });
      const structure = await page.evaluate(() => ({
        fixed: [...document.querySelectorAll("#settings-dialog .settings-theme [data-theme-choice]")]
          .map((button) => button.dataset.themeChoice),
        fixedDeletes: document.querySelectorAll("#settings-dialog .settings-theme .custom-theme-icon").length,
        deletable: [...document.querySelectorAll("#custom-theme-list .custom-theme-row")]
          .map((row) => row.dataset.themeId),
        hcDelete: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger')),
      }));
      assert(JSON.stringify(structure.fixed) === JSON.stringify(["system", "dark", "light"]),
        `fixed themes must be system/dark/light: ${JSON.stringify(structure.fixed)}`);
      assert(structure.fixedDeletes === 0, "fixed themes must not expose a delete action");
      assert(structure.deletable.includes("hc") && structure.hcDelete,
        `high contrast is missing from the deletable list: ${JSON.stringify(structure)}`);
      const chooseTheme = async (mode) => {
        const fixed = page.locator(`[data-theme-choice="${mode}"]`);
        if (await fixed.count()) await fixed.click();
        else await page.locator(`.custom-theme-row[data-theme-id="${mode}"] .custom-theme-apply`).click();
      };
      const darkEdge = await canvasEdge();
      await page.evaluate(() => {
        window.__themeSwitchGuard = 0;
        new MutationObserver(() => {
          if (document.documentElement.dataset.themeSwitching !== undefined) window.__themeSwitchGuard += 1;
        }).observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme-switching"],
        });
      });
      let lightEdge = null;
      for (const mode of ["light", "hc", "dark"]) {
        await chooseTheme(mode);
        await page.waitForTimeout(120);
        if (mode === "light") lightEdge = await canvasEdge();
        const state = await page.evaluate(() => ({
          theme: document.documentElement.dataset.theme,
          saved: localStorage.getItem("pixeltool:theme"),
        }));
        assert(state.theme === mode && state.saved === mode, `theme ${mode} did not apply: ${JSON.stringify(state)}`);
      }
      assert(lightEdge && darkEdge.join(",") !== lightEdge.join(","),
        `canvas edge did not repaint on theme switch: ${darkEdge.join(",")} -> ${lightEdge?.join(",")}`);
      assert(await page.evaluate(() => window.__themeSwitchGuard > 0),
        "theme switch did not disable colour transitions");
      assert(await page.evaluate(() => document.documentElement.dataset.themeSwitching === undefined),
        "theme switch guard was left behind");
      const grid = await page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const y = Math.floor((rect.y + zoom * 0.5) * dpr);
        const at = (x) => [...ctx.getImageData(Math.floor(x * dpr), y, 1, 1).data];
        return { line: at(rect.x + zoom), cell: at(rect.x + zoom * 0.5) };
      });
      assert(Math.abs(grid.line[0] - grid.cell[0]) >= 12,
        `pixel grid is invisible on a white canvas in the dark theme: ${JSON.stringify(grid)}`);
      const after = await page.evaluate(() => window.__pt.session().content_hash());
      assert(before === after, "theme switch changed the document hash");
      assert((await page.locator("#settings-dialog").isVisible()), "settings closed during theme switch");

      await page.emulateMedia({ colorScheme: "light" });
      await page.locator('[data-theme-choice="system"]').click();
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "light",
        "system mode did not follow light scheme");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "dark",
        "system mode did not follow dark scheme");

      await page.emulateMedia({ contrast: "more" });
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "system mode did not follow high contrast");
      await page.emulateMedia({ contrast: "no-preference" });

      await page.locator('[data-theme-choice="dark"]').click();
      await page.waitForTimeout(150);
      const barCalls = await page.evaluate(() => window.__systemBarCalls);
      assert(barCalls[0] === false && barCalls.includes(true) && barCalls.at(-1) === true,
        `system bar bridge did not follow theme brightness: ${JSON.stringify(barCalls)}`);
      assert(barCalls.length === 8, `unexpected system bar sync count: ${JSON.stringify(barCalls)}`);

      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });
    await runStep("theme editor duplicates, validates, imports and deletes", async () => {
      const customRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
        id: row.dataset.themeId,
        name: row.querySelector("b")?.textContent,
        meta: row.querySelector("small")?.textContent,
        detail: row.querySelector(".theme-copy")?.title || "",
        on: row.classList.contains("on"),
      })));
      const builtinRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row.builtin-theme-row")]
        .map((row) => row.dataset.themeId));
      const idbThemes = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const setHex = async (token, value) => {
        await page.locator(`.te-row[data-token="${token}"] .te-hex`).fill(value);
        await page.waitForTimeout(70);
      };
      const openAppearance = async () => {
        await page.evaluate(() => window.__openSettings("appearance"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(180);
      };
      const docHash = () => page.evaluate(() => window.__pt.session().content_hash());

      const before = await docHash();
      await openAppearance();
      await page.locator('[data-theme-choice="dark"]').click();
      await page.waitForTimeout(100);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      const opened = await page.evaluate(() => ({
        title: document.querySelector("#settings-title")?.textContent,
        simple: document.querySelectorAll("#te-simple .te-row[data-token]").length,
        advanced: document.querySelectorAll("#te-advanced .te-row[data-token]").length,
        materials: document.querySelectorAll("#te-advanced .te-row[data-option]").length,
      }));
      assert(opened.title === "编辑主题", `editor title is ${opened.title}`);
      assert(opened.simple === 26 && opened.advanced === 10 && opened.materials === 3,
        `editor token counts ${JSON.stringify(opened)}`);

      // Mode tabs are settings pages too: each newly shown section crossfades
      // with the shared 150ms entry and fits the dialog.
      const readPane = (paneId) => page.evaluate((id) => {
        const pane = document.getElementById(id);
        const content = document.querySelector(".settings-content");
        const cs = getComputedStyle(pane);
        return {
          hidden: pane.hidden,
          name: cs.animationName,
          duration: cs.animationDuration,
          timing: cs.animationTimingFunction,
          overflow: content.scrollWidth - content.clientWidth,
        };
      }, paneId);
      await page.locator('[data-te-mode="advanced"]').click();
      const advPane = await readPane("te-advanced");
      assert(!advPane.hidden && advPane.name === "overlay-rise-in" && advPane.duration.includes("0.15s")
        && advPane.timing.includes("cubic-bezier(0.2, 0, 0, 1)") && advPane.overflow <= 1,
        `advanced tab entry mismatch: ${JSON.stringify(advPane)}`);
      await page.locator('[data-te-mode="background"]').click();
      const bgPane = await readPane("te-background");
      assert(!bgPane.hidden && bgPane.name === "overlay-rise-in" && bgPane.duration.includes("0.15s")
        && bgPane.overflow <= 1, `background tab entry mismatch: ${JSON.stringify(bgPane)}`);
      await page.locator('[data-te-mode="simple"]').click();
      const simplePane = await readPane("te-simple");
      assert(!simplePane.hidden && simplePane.name === "overlay-rise-in" && simplePane.duration.includes("0.15s")
        && simplePane.overflow <= 1, `simple tab entry mismatch: ${JSON.stringify(simplePane)}`);
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));

      await page.locator("#te-name").fill("E2E 主题");
      await setHex("surface-desk", "#101820");
      await setHex("surface-panel", "#202830");
      await setHex("brand-fill", "#0055AA");
      await setHex("brand-text", "#8CC8FF");
      await setHex("status-danger-text", "#FF9A90");
      await page.waitForTimeout(180);
      const edited = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
        bad: document.querySelectorAll("#te-contrast .te-ratio.bad").length,
        ratios: document.querySelectorAll("#te-contrast .te-ratio").length,
      }));
      assert(edited.mode === "custom:preview", `editor is not previewing: ${edited.mode}`);
      assert(edited.desk === "#101820", `preview desk is ${edited.desk}`);
      assert(edited.bad === 0 && edited.ratios === 8, `contrast rows: ${JSON.stringify(edited)}`);
      assert((await docHash()) === before, "theme editing changed the document hash");

      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const saved = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        id: document.documentElement.dataset.themeId,
        stored: localStorage.getItem("pixeltool:theme"),
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(saved.mode.startsWith("custom:") && saved.stored === saved.mode, `custom mode not persisted: ${JSON.stringify(saved)}`);
      assert(saved.theme === "dark" && saved.desk === "#101820", `custom theme not applied: ${JSON.stringify(saved)}`);
      const savedRows = await customRows();
      assert(savedRows.length === 1 && savedRows[0].name === "E2E 主题" && savedRows[0].on,
        `custom row missing: ${JSON.stringify(savedRows)}`);
      assert(savedRows[0].meta === "深色 · 本地自定义",
        `local theme metadata fallback wrong: ${savedRows[0].meta}`);
      const savedDb = (await idbThemes()).find((theme) => theme.name === "E2E 主题");
      assert(savedDb && Object.keys(savedDb.colors).length === 36 && savedDb.builtin === false,
        `IDB theme shape: ${JSON.stringify(savedDb && { colors: Object.keys(savedDb.colors).length, builtin: savedDb.builtin })}`);
      assert((await docHash()) === before, "saving a theme changed the document hash");

      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.name === "E2E 主题" && exported.base === "dark" && exported.builtin === false,
        `exported theme header: ${JSON.stringify({ name: exported.name, base: exported.base, builtin: exported.builtin })}`);
      assert(Object.keys(exported.colors).length === 36 && exported.schemaVersion === 1,
        `exported theme shape: ${JSON.stringify({ colors: Object.keys(exported.colors).length, schema: exported.schemaVersion })}`);

      // "另存" duplicates the open draft under a new id and keeps editing the
      // copy; the original stays in the list.
      await page.locator("#te-copy").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已另存为"));
      await page.waitForTimeout(250);
      const copied = await page.evaluate(() => ({
        name: document.querySelector("#te-name")?.value,
        mode: document.documentElement.dataset.themeMode,
        rows: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
          name: row.querySelector("b")?.textContent,
          on: row.classList.contains("on"),
        })),
      }));
      assert(copied.name === "E2E 主题 副本" && copied.rows.length === 2,
        `save-as did not create a copy: ${JSON.stringify(copied)}`);
      assert(copied.rows.some((row) => row.name === "E2E 主题 副本" && row.on),
        `save-as did not switch to the copy: ${JSON.stringify(copied.rows)}`);
      assert(copied.mode.startsWith("custom:"), `save-as did not apply the copy: ${copied.mode}`);

      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);
      // The copy is active; remove it from the list, then re-apply the original.
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(300);
      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-apply").first().click();
      await page.waitForTimeout(250);
      const afterCopy = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        rows: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
          name: row.querySelector("b")?.textContent,
          on: row.classList.contains("on"),
        })),
      }));
      assert(afterCopy.rows.length === 1 && afterCopy.rows[0].name === "E2E 主题" && afterCopy.rows[0].on,
        `copy cleanup/re-apply failed: ${JSON.stringify(afterCopy)}`);

      const importedTheme = {
        ...exported,
        id: "custom-imported-test",
        name: "导入副本",
        description: "导入副本的描述",
        author: { name: "Pixweft", url: "https://github.com/phonedu" },
        license: "MPL-2.0",
        version: "1.0.0",
        updatedAt: "2026-12-01",
        tags: ["e2e", "local"],
        "x-future": { keep: true },
        options: { ...exported.options, "x-option": 7 },
      };
      const importFile = async (name, data) => {
        await page.locator("#theme-file-input").setInputFiles({
          name,
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(data)),
        });
      };
      await importFile("imported-theme.json", importedTheme);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已导入"));
      const importedRows = await customRows();
      assert(importedRows.length === 2 && importedRows.some((row) => row.name === "导入副本" && row.on),
        `imported theme not applied: ${JSON.stringify(importedRows)}`);
      const importedRow = importedRows.find((row) => row.name === "导入副本");
      assert(importedRow.meta === "深色 · Pixweft · v1.0.0",
        `imported metadata not shown: ${JSON.stringify(importedRow)}`);
      assert(importedRow.detail.includes("导入副本的描述") && importedRow.detail.includes("标签：e2e、local")
        && importedRow.detail.includes("许可：MPL-2.0") && importedRow.detail.includes("更新：2026-12-01"),
        `imported detail metadata missing: ${importedRow.detail}`);
      const importedDb = (await idbThemes()).find((theme) => theme.name === "导入副本");
      assert(importedDb && importedDb["x-future"]?.keep === true && importedDb.options?.["x-option"] === 7,
        "import dropped unknown theme fields");
      assert(importedDb.author?.name === "Pixweft" && importedDb.version === "1.0.0"
        && importedDb.license === "MPL-2.0" && importedDb.updatedAt === "2026-12-01",
        "import dropped theme metadata");
      assert(importedDb.id.startsWith("custom-") && importedDb.id !== "custom-imported-test",
        `custom-* export should import as a new local copy: ${importedDb.id}`);

      const countBeforeInvalid = (await customRows()).length;
      const invalid = JSON.parse(JSON.stringify(importedTheme));
      invalid.name = "坏主题";
      delete invalid.colors["text-primary"];
      await importFile("invalid.json", invalid);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("缺少或非法的颜色"));
      assert((await customRows()).length === countBeforeInvalid, "invalid theme was imported");
      assert((await idbThemes()).every((theme) => theme.name !== "坏主题"), "invalid theme reached IDB");

      const low = JSON.parse(JSON.stringify(importedTheme));
      low.name = "低对比";
      for (const key of ["text-primary", "text-secondary", "text-tertiary", "brand-text", "status-danger-text"]) {
        low.colors[key] = "#888888";
      }
      low.colors["surface-desk"] = "#777777";
      low.colors["surface-panel"] = "#888888";
      low.colors["brand-fill"] = "#888888";
      low.colors["on-brand"] = "#999999";
      await importFile("low.json", low);
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("对比度不足"));
      assert((await customRows()).length === countBeforeInvalid, "low-contrast theme was imported");

      // A fresh tab must paint the custom theme from the inline cache before
      // the modules load .
      const head = await context.newPage();
      await head.goto(`${base}/?debug=1`, { waitUntil: "domcontentloaded" });
      const early = await head.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        id: document.documentElement.dataset.themeId,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      await head.close();
      assert(early.mode.startsWith("custom:") && early.theme === "dark" && early.desk === "#101820",
        `anti-flash cache missing: ${JSON.stringify(early)}`);

      await page.reload();
      await waitSession(page);
      const reloaded = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(reloaded.mode.startsWith("custom:") && reloaded.desk === "#101820",
        `custom theme did not survive reload: ${JSON.stringify(reloaded)}`);

      // Mobile editor: full-screen push page, no horizontal overflow, and a
      // rotation back to desktop keeps the editor visible.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      await openAppearance();
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.waitForTimeout(300);
      const mobile = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const preview = document.querySelector("#te-preview")?.getBoundingClientRect();
        const contrast = document.querySelector("#te-contrast")?.getBoundingClientRect();
        return {
          overflow: content.scrollWidth - content.clientWidth,
          stacked: preview && contrast ? contrast.top >= preview.bottom - 1 : null,
          back: !document.querySelector("#settings-back").hidden,
          title: document.querySelector("#settings-title")?.textContent,
        };
      });
      assert(mobile.overflow <= 0, `mobile editor overflows by ${mobile.overflow}`);
      assert(mobile.stacked === true && mobile.back && mobile.title === "编辑主题",
        `mobile editor layout: ${JSON.stringify(mobile)}`);

      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(300);
      const rotated = await page.evaluate(() => ({
        title: document.querySelector("#settings-title")?.textContent,
        editor: document.querySelector("#theme-editor")?.getBoundingClientRect().width || 0,
        panel: document.querySelector('[data-settings-panel="theme-editor"]')?.classList.contains("on"),
      }));
      assert(rotated.title === "编辑主题" && rotated.editor > 0 && rotated.panel,
        `editor lost after rotation: ${JSON.stringify(rotated)}`);

      await page.locator("#te-delete").click();
      await page.waitForTimeout(80);
      assert((await page.locator("#te-delete").textContent()) === "确认删除", "delete was not armed");
      await page.locator("#te-delete").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const afterDeleteActive = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
        desk: getComputedStyle(document.documentElement).getPropertyValue("--surface-desk").trim(),
      }));
      assert(afterDeleteActive.mode === "dark" && afterDeleteActive.stored === "dark" && afterDeleteActive.desk === "#17171A",
        `deleting the active theme did not fall back: ${JSON.stringify(afterDeleteActive)}`);

      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-icon.danger").first().click();
      await page.waitForTimeout(80);
      await page.locator("#custom-theme-list .custom-theme-row:not(.builtin-theme-row) .custom-theme-icon.danger").first().click();
      await page.waitForTimeout(300);
      const afterDeleteAll = await page.evaluate(() => ({
        rows: document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)").length,
        builtin: [...document.querySelectorAll("#custom-theme-list .custom-theme-row.builtin-theme-row")].map((row) => row.dataset.themeId),
        empty: Boolean(document.querySelector(".custom-theme-empty")),
        mode: document.documentElement.dataset.themeMode,
      }));
      assert(afterDeleteAll.rows === 0 && afterDeleteAll.mode === "dark"
        && JSON.stringify(afterDeleteAll.builtin) === JSON.stringify(["hc"]) && !afterDeleteAll.empty,
        `custom themes not cleaned up: ${JSON.stringify(afterDeleteAll)}`);
      assert((await docHash()) === before, "theme deletion changed the document hash");

      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });
    await runStep("deletable themes, repo metadata and high-contrast fallback", async () => {
      const importTheme = async (name, data) => {
        await page.locator("#theme-file-input").setInputFiles({
          name,
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(data)),
        });
      };
      const openAppearance = async () => {
        await page.evaluate(() => window.__openSettings("appearance"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(180);
      };
      const customRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => ({
        id: row.dataset.themeId,
        name: row.querySelector("b")?.textContent,
        meta: row.querySelector("small")?.textContent,
        on: row.classList.contains("on"),
      })));
      const idbThemeById = (id) => page.evaluate(({ version, id }) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve((all.result || []).filter((theme) => theme.id === id));
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), { version: DB_VERSION, id });

      await openAppearance();
      // A repository-style theme keeps its stable slug id and updates in place.
      const slugTheme = async (name, version) => {
        const raw = await page.evaluate(() => {
          const style = getComputedStyle(document.documentElement);
          const colors = {};
          for (const name of [
            "surface-desk", "surface-chrome", "surface-panel", "surface-menu", "surface-status",
            "text-primary", "text-secondary", "text-tertiary", "text-disabled", "on-brand",
            "line-hairline", "line-soft", "focus", "brand", "brand-fill", "brand-text",
            "status-success", "status-warning", "status-danger", "status-danger-fill",
            "status-danger-text", "status-info", "state-hover", "state-active", "state-selected",
            "state-disabled",
          ]) colors[name] = style.getPropertyValue(`--${name}`).trim();
          return colors;
        });
        return {
          schemaVersion: 1,
          id: "paper-ink",
          name,
          base: "dark",
          colors: raw,
          options: {},
          description: "纸墨测试主题",
          author: { name: "Pixweft" },
          license: "MPL-2.0",
          version,
          tags: ["paper"],
        };
      };
      await importTheme("paper-ink.json", await slugTheme("纸墨", "1.0.0"));
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已导入"));
      let rowsNow = await customRows();
      assert(rowsNow.length === 1 && rowsNow[0].id === "paper-ink" && rowsNow[0].on
        && rowsNow[0].meta === "深色 · Pixweft · v1.0.0",
        `repo theme import wrong: ${JSON.stringify(rowsNow)}`);
      assert((await page.evaluate(() => document.documentElement.dataset.themeMode)) === "custom:paper-ink",
        "repo theme did not apply");
      await importTheme("paper-ink.json", await slugTheme("纸墨 更新", "1.1.0"));
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已更新"));
      rowsNow = await customRows();
      assert(rowsNow.length === 1 && rowsNow[0].name === "纸墨 更新"
        && rowsNow[0].meta === "深色 · Pixweft · v1.1.0",
        `repo theme upgrade did not update in place: ${JSON.stringify(rowsNow)}`);
      const stored = await idbThemeById("paper-ink");
      assert(stored.length === 1 && stored[0].version === "1.1.0" && stored[0].author?.name === "Pixweft",
        `repo theme idb state wrong: ${JSON.stringify(stored)}`);

      // Deleting the active repo theme falls back to dark.
      await page.locator('.custom-theme-row[data-theme-id="paper-ink"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="paper-ink"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(300);
      const afterRepoDelete = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        custom: document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)").length,
      }));
      assert(afterRepoDelete.mode === "dark" && afterRepoDelete.theme === "dark"
        && afterRepoDelete.stored === "dark" && afterRepoDelete.custom === 0,
        `deleting the active repo theme did not fall back: ${JSON.stringify(afterRepoDelete)}`);

      // Deleting hc while active falls back to dark and removes its row.
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-apply').click();
      await page.waitForTimeout(120);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "high contrast could not be selected");
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(250);
      const afterHcDelete = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
        hcRow: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"]')),
        fixed: [...document.querySelectorAll("#settings-dialog .settings-theme [data-theme-choice]")]
          .map((button) => button.dataset.themeChoice),
      }));
      assert(afterHcDelete.mode === "dark" && afterHcDelete.theme === "dark"
        && afterHcDelete.stored === "dark" && afterHcDelete.hcDeleted === "true" && !afterHcDelete.hcRow,
        `deleting active hc did not fall back cleanly: ${JSON.stringify(afterHcDelete)}`);
      assert(JSON.stringify(afterHcDelete.fixed) === JSON.stringify(["system", "dark", "light"]),
        "fixed themes changed after deleting hc");

      // Restore the deleted flag only to exercise the system fallback path.
      await page.evaluate(() => localStorage.removeItem("pixeltool:themeHcDeleted"));
      await page.reload();
      await waitSession(page);
      await openAppearance();
      await page.emulateMedia({ colorScheme: "light", contrast: "more" });
      await page.locator('[data-theme-choice="system"]').click();
      await page.waitForTimeout(150);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "hc",
        "system mode did not resolve to hc before deletion");
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(80);
      await page.locator('.custom-theme-row[data-theme-id="hc"] .custom-theme-icon.danger').click();
      await page.waitForTimeout(250);
      const systemFallback = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        stored: localStorage.getItem("pixeltool:theme"),
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
        hcRow: Boolean(document.querySelector('.custom-theme-row[data-theme-id="hc"]')),
        empty: document.querySelector(".custom-theme-empty")?.textContent || "",
      }));
      assert(systemFallback.mode === "system" && systemFallback.theme === "light"
        && systemFallback.stored === "system" && systemFallback.hcDeleted === "true" && !systemFallback.hcRow,
        `system did not fall back to light after deleting hc: ${JSON.stringify(systemFallback)}`);
      assert(systemFallback.empty.includes("还没有可删除的主题"),
        `deletable list empty state missing: ${JSON.stringify(systemFallback.empty)}`);
      await page.emulateMedia({ colorScheme: "dark", contrast: "more" });
      await page.waitForTimeout(150);
      assert((await page.evaluate(() => document.documentElement.dataset.theme)) === "dark",
        "system did not fall back to dark after deleting hc");
      await page.emulateMedia({ colorScheme: "light", contrast: "more" });
      await page.reload();
      await waitSession(page);
      const persisted = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        theme: document.documentElement.dataset.theme,
        hcDeleted: localStorage.getItem("pixeltool:themeHcDeleted"),
      }));
      assert(persisted.mode === "system" && persisted.theme === "light" && persisted.hcDeleted === "true",
        `deleted hc state did not survive reload: ${JSON.stringify(persisted)}`);
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });

      // 390 layout: fixed rows + deletable list have no horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      await openAppearance();
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const list = document.querySelector("#custom-theme-list");
        const fixed = document.querySelector(".settings-theme");
        const overflow = (el) => el.scrollWidth - el.clientWidth;
        return {
          content: overflow(content),
          list: overflow(list),
          fixed: overflow(fixed),
          dialog: document.querySelector("#settings-dialog").scrollWidth - innerWidth,
        };
      });
      assert(phone.content <= 1 && phone.list <= 1 && phone.fixed <= 1 && phone.dialog <= 1,
        `390 appearance overflows horizontally: ${JSON.stringify(phone)}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);

      // Restore defaults so later background steps start from a clean theme.
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:themeHcDeleted");
        localStorage.removeItem("pixeltool:themeCache");
        localStorage.setItem("pixeltool:theme", "dark");
      });
      await page.reload();
      await waitSession(page);
    });
    await runStep("theme repository fetches by default and installs or updates themes", async () => {
      const PREVIEW_PNG = makeTestPng(512, 320);
      const XSS_DESCRIPTION = "<img src=x onerror=window.__xss=1>";
      const tokenNames = [
        "surface-desk", "surface-chrome", "surface-panel", "surface-menu", "surface-status",
        "text-primary", "text-secondary", "text-tertiary", "text-disabled", "on-brand",
        "line-hairline", "line-soft", "focus", "brand", "brand-fill", "brand-text",
        "status-success", "status-warning", "status-danger", "status-danger-fill",
        "status-danger-text", "status-info", "state-hover", "state-active", "state-selected",
        "state-disabled", "checker-a", "checker-b", "canvas-grid", "canvas-edge",
        "select-ink", "select-ink-alt", "cursor-ink", "onion-prev", "onion-next", "guide",
      ];
      const colors = await page.evaluate((names) => {
        const style = getComputedStyle(document.documentElement);
        const out = {};
        for (const name of names) out[name] = style.getPropertyValue(`--${name}`).trim();
        return out;
      }, tokenNames);
      const baseTheme = {
        schemaVersion: 1,
        id: "repo-a",
        name: "仓库主题 A",
        base: "dark",
        description: "仓库测试主题",
        author: { name: "Pixweft", url: "https://github.com/phonedu" },
        license: "MPL-2.0",
        version: "1.0.0",
        updatedAt: "2026-12-15",
        tags: ["test"],
        colors,
        options: {},
      };
      const badTheme = JSON.parse(JSON.stringify(baseTheme));
      badTheme.id = "repo-b";
      badTheme.name = "坏主题 B";
      delete badTheme.colors["text-primary"];
      const indexFor = (versionA = "1.0.0", nameA = "仓库主题 A") => ({
        schemaVersion: 1,
        themes: [
          {
            id: "repo-a",
            name: nameA,
            version: versionA,
            base: "dark",
            description: "仓库测试主题",
            author: { name: "Pixweft", url: "https://github.com/phonedu" },
            license: "MPL-2.0",
            tags: ["test"],
            path: "themes/repo-a/theme.json",
            preview: "themes/repo-a/preview.png",
            updatedAt: "2026-12-15",
          },
          {
            id: "repo-b",
            name: "坏主题 B",
            version: "1.0.0",
            base: "dark",
            description: XSS_DESCRIPTION,
            author: { name: "Pixweft" },
            license: "MPL-2.0",
            path: "themes/repo-b/theme.json",
            preview: null,
            updatedAt: "2026-12-15",
          },
        ],
      });
      const idbThemes = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("themes", "readonly");
          const all = tx.objectStore("themes").getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const localRows = () => page.evaluate(() => [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")]
        .map((row) => ({ id: row.dataset.themeId, name: row.querySelector("b")?.textContent, on: row.classList.contains("on") })));
      const repoButtons = () => page.evaluate(() => Object.fromEntries(
        [...document.querySelectorAll("#repo-theme-list .repo-theme-row")].map((row) => [
          row.dataset.repoTheme,
          { text: row.querySelector(".repo-theme-action")?.textContent, disabled: row.querySelector(".repo-theme-action")?.disabled },
        ])
      ));

      // Default fetch on opening appearance; failure is stated explicitly and
      // no separate "browse repository" button exists.
      repoMock.mode = "fail";
      repoMock.requests.length = 0;
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelector("#repo-theme-status")?.textContent.includes("主题仓库拉取失败"));
      assert(repoMock.requests.includes("index.json"), `appearance did not auto-fetch the repository: ${JSON.stringify(repoMock.requests)}`);
      const noBrowse = await page.evaluate(() => {
        const panel = document.querySelector('[data-settings-panel="appearance"]');
        return ![...panel.querySelectorAll("button")].some((button) => /浏览.*主题仓库|主题仓库.*浏览/.test(button.textContent));
      });
      assert(noBrowse, "appearance still exposes a browse-repository button");
      assert(await page.locator("#repo-theme-retry").isVisible(), "repository failure has no retry control");
      assert((await localRows()).length === 0, "repository failure disturbed the local theme list");

      repoMock.mode = "ok";
      repoMock.preview = PREVIEW_PNG;
      repoMock.index = indexFor();
      repoMock.themes = {
        "themes/repo-a/theme.json": { body: baseTheme },
        "themes/repo-b/theme.json": { body: badTheme },
      };
      await page.locator("#repo-theme-retry").click();
      await page.waitForFunction(() => document.querySelectorAll("#repo-theme-list .repo-theme-row").length === 2);
      const loaded = await page.evaluate(() => ({
        statusHidden: document.querySelector("#repo-theme-status").hidden,
        names: [...document.querySelectorAll("#repo-theme-list .repo-theme-copy b")].map((node) => node.textContent),
        metas: [...document.querySelectorAll("#repo-theme-list .repo-theme-copy small")].map((node) => node.textContent),
      }));
      assert(loaded.statusHidden && loaded.names[0] === "仓库主题 A" && loaded.names[1] === "坏主题 B",
        `repository list did not render: ${JSON.stringify(loaded)}`);
      assert(loaded.metas[0] === "深色 · Pixweft · v1.0.0", `repository metadata wrong: ${loaded.metas[0]}`);
      await page.waitForFunction(() => Boolean(document.querySelector('.repo-theme-row[data-repo-theme="repo-a"] .repo-theme-preview img')));
      assert((await repoButtons())["repo-a"].text === "安装", "install state wrong before install");
      // Remote metadata containing markup must stay literal in settings search.
      await page.locator("#settings-search").fill("onerror");
      await page.waitForFunction(() => document.querySelectorAll("#settings-search-results button").length > 0);
      const searchSafe = await page.evaluate((description) => ({
        imgs: document.querySelectorAll("#settings-search-results img").length,
        text: document.querySelector("#settings-search-results")?.textContent || "",
        xss: Boolean(window.__xss),
      }), XSS_DESCRIPTION);
      assert(searchSafe.imgs === 0 && !searchSafe.xss && searchSafe.text.includes(XSS_DESCRIPTION),
        `remote metadata was rendered as markup in settings search: ${JSON.stringify(searchSafe)}`);
      await page.locator("#settings-search").fill("");
      await page.waitForTimeout(100);

      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已安装并应用"));
      await page.waitForTimeout(150);
      const installed = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
      }));
      assert(installed.mode === "custom:repo-a" && installed.stored === "custom:repo-a",
        `repository theme not applied: ${JSON.stringify(installed)}`);
      const installedLocal = (await localRows()).find((row) => row.id === "repo-a");
      assert(installedLocal && installedLocal.name === "仓库主题 A" && installedLocal.on,
        `installed theme missing from local list: ${JSON.stringify(installedLocal)}`);
      const installedDb = (await idbThemes()).find((theme) => theme.id === "repo-a");
      assert(installedDb && installedDb.version === "1.0.0" && installedDb.author?.name === "Pixweft",
        `installed theme metadata wrong: ${JSON.stringify(installedDb && { id: installedDb.id, version: installedDb.version })}`);
      assert(JSON.stringify(await repoButtons()).includes('"text":"已安装"'),
        `repository button did not become installed: ${JSON.stringify(await repoButtons())}`);

      // A newer repository version updates the same slug in place.
      repoMock.index = indexFor("1.1.0", "仓库主题 A 更新");
      repoMock.themes["themes/repo-a/theme.json"] = {
        body: { ...baseTheme, name: "仓库主题 A 更新", version: "1.1.0", updatedAt: "2026-12-16" },
      };
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已更新并应用"));
      await page.waitForTimeout(150);
      const updatedRows = (await localRows()).filter((row) => row.id === "repo-a");
      assert(updatedRows.length === 1 && updatedRows[0].name === "仓库主题 A 更新",
        `repository update duplicated the theme: ${JSON.stringify(await localRows())}`);
      const updatedDb = (await idbThemes()).filter((theme) => theme.id === "repo-a");
      assert(updatedDb.length === 1 && updatedDb[0].version === "1.1.0",
        `repository update did not replace version: ${JSON.stringify(updatedDb.map((theme) => theme.version))}`);

      // A theme.json whose version disagrees with the index is refused.
      repoMock.index = indexFor("1.2.0", "仓库主题 A 未来");
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("版本与仓库索引不一致"));
      assert((await idbThemes()).filter((theme) => theme.id === "repo-a")[0]?.version === "1.1.0",
        "version-mismatched theme replaced the local theme");

      // Deleting the local theme while an update is in flight cancels the install
      // instead of resurrecting or overwriting it.
      repoMock.themes["themes/repo-a/theme.json"] = {
        body: { ...baseTheme, name: "仓库主题 A 未来", version: "1.2.0", updatedAt: "2026-12-17" },
      };
      // Keep the install fetch pending well past the delete confirmation so
      // the conflict toast cannot be overwritten before the next rAF poll.
      repoMock.delayMs = 1200;
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => {
        const row = document.querySelector('.repo-theme-row[data-repo-theme="repo-a"]');
        return row && row.querySelector(".repo-theme-action")?.textContent === "更新";
      });
      await page.locator('[data-repo-install="repo-a"]').click();
      await page.waitForTimeout(40);
      await page.locator(".custom-theme-row[data-theme-id='repo-a'] .custom-theme-icon.danger").click();
      await page.waitForTimeout(60);
      await page.locator(".custom-theme-row[data-theme-id='repo-a'] .custom-theme-icon.danger").click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("主题在本机已改动"), undefined, { timeout: 5000 });
      repoMock.delayMs = 0;
      const afterRace = await page.evaluate(() => ({
        mode: document.documentElement.dataset.themeMode,
        stored: localStorage.getItem("pixeltool:theme"),
        local: [...document.querySelectorAll("#custom-theme-list .custom-theme-row:not(.builtin-theme-row)")].map((row) => row.dataset.themeId),
      }));
      assert(afterRace.mode === "dark" && afterRace.stored === "dark" && !afterRace.local.includes("repo-a")
        && !(await idbThemes()).some((theme) => theme.id === "repo-a"),
      `in-flight install resurrected a deleted theme: ${JSON.stringify(afterRace)}`);

      // A theme that fails validation is refused without touching local themes.
      await page.locator('[data-repo-install="repo-b"]').click();
      await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("主题安装失败"));
      assert(!(await localRows()).some((row) => row.id === "repo-b"), "invalid repository theme was stored");
      assert(!(await idbThemes()).some((theme) => theme.id === "repo-b"), "invalid repository theme reached IDB");

      // Network failure after a successful load still reports failure and keeps
      // local themes usable.
      repoMock.mode = "fail";
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelector("#repo-theme-status")?.textContent.includes("主题仓库拉取失败"));
      assert((await localRows()).length === 0, "fetch failure changed the local theme list");

      // Mobile layout with repository rows has no horizontal overflow.
      repoMock.mode = "ok";
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForFunction(() => document.querySelectorAll("#repo-theme-list .repo-theme-row").length === 2);
      await page.waitForTimeout(200);
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const list = document.querySelector("#repo-theme-list");
        const row = document.querySelector("#repo-theme-list .repo-theme-row");
        const overflow = (el) => el.scrollWidth - el.clientWidth;
        return {
          content: overflow(content),
          list: overflow(list),
          row: row ? overflow(row) : 0,
          dialog: document.querySelector("#settings-dialog").scrollWidth - innerWidth,
        };
      });
      assert(phone.content <= 1 && phone.list <= 1 && phone.row <= 1 && phone.dialog <= 1,
        `390 theme repository overflows horizontally: ${JSON.stringify(phone)}`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(200);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);

      const allowedPath = (path) => path === "index.json"
        || /^themes\/[a-z0-9-]+\/(theme\.json|preview\.png)$/.test(path);
      assert(repoMock.requests.every(allowedPath),
        `theme repository client requested an unexpected path: ${JSON.stringify(repoMock.requests)}`);
      assert(externalRequests.length === 0,
        `e2e observed unexpected external requests: ${JSON.stringify(externalRequests)}`);
      repoMock.mode = "fail";
    });
    await runStep("workspace background validates, persists and cleans assets", async () => {
      const TINY_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      const assetRows = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["themes", "themeAssets"], "readonly");
          const themes = tx.objectStore("themes").getAll();
          const assets = tx.objectStore("themeAssets").getAll();
          tx.oncomplete = () => resolve({ themes: themes.result, assets: assets.result });
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const stageState = () => page.evaluate(() => {
        const stage = document.querySelector("#stage");
        return {
          on: document.documentElement.dataset.workspaceBg,
          image: stage.style.getPropertyValue("--workspace-bg-image"),
          size: stage.style.getPropertyValue("--workspace-bg-size"),
          repeat: stage.style.getPropertyValue("--workspace-bg-repeat"),
          opacity: stage.style.getPropertyValue("--workspace-bg-opacity"),
          blur: stage.style.getPropertyValue("--workspace-bg-blur"),
          dim: stage.style.getPropertyValue("--workspace-bg-dim"),
          pseudo: getComputedStyle(stage, "::before").backgroundImage,
          panelBackdrop: getComputedStyle(document.querySelector("#panels")).backdropFilter,
          panelBg: getComputedStyle(document.querySelector("#panels")).backgroundColor,
          timelineBackdrop: getComputedStyle(document.querySelector("#timeline")).backdropFilter,
          statusBackdrop: getComputedStyle(document.querySelector("#statusbar")).backdropFilter,
          previewBg: getComputedStyle(document.querySelector("#te-preview .te-pv-main"), "::before").backgroundImage,
        };
      });

      const before = await page.evaluate(() => window.__pt.session().content_hash());
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      await page.locator("#te-name").fill("背景测试");
      await page.locator('[data-te-mode="background"]').click();

      const clearToast = () => page.evaluate(() => {
        const toast = document.querySelector("#toast");
        if (!toast) return;
        toast.hidden = true;
        toast.textContent = "";
      });
      const badBackground = async (name, mimeType, buffer, expected) => {
        await clearToast();
        await page.locator("#theme-bg-input").setInputFiles({ name, mimeType, buffer });
        await page.waitForFunction(
          (text) => document.querySelector("#toast")?.textContent.includes(text),
          expected
        );
      };
      await badBackground("bad.svg", "image/svg+xml",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>'), "只支持 PNG");
      await badBackground("huge.png", "image/png", pngWithDeclaredSize(5000, 5000), "4096");
      await badBackground("bad.gif", "image/gif", Buffer.from("GIF89a\x01\x00\x01\x00", "binary"), "只支持 PNG");
      await badBackground("huge.jpg", "image/jpeg", jpegWithDeclaredSize(5000, 5000), "4096");
      await badBackground("huge.webp", "image/webp", webpWithDeclaredSize(5000, 5000), "4096");
      const tooLarge = Buffer.alloc(8 * 1024 * 1024 + 1);
      TINY_PNG.copy(tooLarge, 0, 0, 8);
      await badBackground("too-big.png", "image/png", tooLarge, "8 MiB");

      await clearToast();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "bg.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(250);
      const chosen = await stageState();
      assert(chosen.on === "on" && chosen.image.startsWith('url("blob:') && chosen.pseudo.includes("blob:")
        && chosen.previewBg.includes("blob:"),
        `workspace background not applied: ${JSON.stringify(chosen)}`);
      assert((await page.evaluate(() => document.activeElement?.id)) === "te-bg-replace",
        "choosing a background did not restore focus to the replace button");
      assert(chosen.panelBackdrop === "none" && !chosen.panelBg.startsWith("rgba(")
        && chosen.timelineBackdrop === "none" && chosen.statusBackdrop === "none",
        `panels are not solid over the background: ${JSON.stringify({
          panel: chosen.panelBackdrop, timeline: chosen.timelineBackdrop, status: chosen.statusBackdrop, bg: chosen.panelBg,
        })}`);

      await page.locator("#te-bg-opacity").evaluate((el) => {
        el.value = "60";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-bg-fit="contain"]').click();
      await page.locator("#te-bg-blur").evaluate((el) => {
        el.value = "8";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator("#te-bg-dim").evaluate((el) => {
        el.value = "20";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.waitForTimeout(150);
      const options = await stageState();
      assert(options.opacity === "0.6" && options.size === "contain" && options.repeat === "no-repeat"
        && options.blur === "8px" && options.dim === "rgba(0, 0, 0, 0.2)",
        `background options not applied: ${JSON.stringify(options)}`);
      await page.locator('[data-bg-fit="tile"]').click();
      await page.waitForTimeout(150);
      const tiled = await stageState();
      assert(tiled.size === "auto" && tiled.repeat === "repeat",
        `tile fit not applied: ${JSON.stringify({ size: tiled.size, repeat: tiled.repeat })}`);
      await page.locator('[data-bg-fit="contain"]').click();
      await page.waitForTimeout(150);

      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(250);
      const saved = await assetRows();
      const bgTheme = saved.themes.find((theme) => theme.name === "背景测试");
      assert(bgTheme?.background?.assetId && saved.assets.length === 1,
        `background asset not saved: ${JSON.stringify({ themes: saved.themes.length, assets: saved.assets.length })}`);
      assert(saved.assets[0].mime === "image/png" && saved.assets[0].width === 1 && saved.assets[0].height === 1,
        `background asset metadata: ${JSON.stringify(saved.assets[0])}`);

      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.background?.assetId === saved.assets[0].id && exported.background.fit === "contain",
        `theme JSON lost the local background reference: ${JSON.stringify(exported.background)}`);
      assert((await page.locator("#toast").textContent()).includes("背景图只带本机引用"),
        "export did not explain that the background is a local reference");
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "workspace background changed the document hash");
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(300);

      // Cross-device import: the exported JSON keeps only the local asset id,
      // so a clean profile cannot resolve it and must drop the background.
      const clean = await browser.newContext({
        serviceWorkers: "block",
        viewport: { width: 1280, height: 800 },
      });
      const cleanPage = await clean.newPage();
      try {
        await cleanPage.goto(`${base}/?debug=1`);
        await waitSession(cleanPage);
        await cleanPage.evaluate(() => window.__openSettings("appearance"));
        await cleanPage.waitForSelector("#settings-dialog:not([hidden])");
        await cleanPage.locator("#theme-file-input").setInputFiles({
          name: "cross-device.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(exported)),
        });
        await cleanPage.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("背景图不在本机"));
        const importedClean = await cleanPage.evaluate((version) => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool", version);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("themes", "readonly");
            const all = tx.objectStore("themes").getAll();
            all.onsuccess = () => resolve(all.result);
            all.onerror = () => reject(all.error);
          };
          req.onerror = () => reject(req.error);
        }), DB_VERSION);
        assert(importedClean.length === 1 && !importedClean[0].background,
          `cross-device import kept a missing background: ${JSON.stringify(importedClean.map((theme) => theme.background))}`);
      } finally {
        await clean.close();
      }

      // Replacing the image must keep one asset and collect the old Blob.
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "bg-replaced.png",
        mimeType: "image/png",
        buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(250);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);
      const replaced = await assetRows();
      const replacedTheme = replaced.themes.find((theme) => theme.name === "背景测试");
      assert(replaced.assets.length === 1 && replaced.assets[0].id !== saved.assets[0].id,
        `replace did not collect the old asset: ${JSON.stringify(replaced.assets.map((asset) => asset.id))}`);
      assert(replacedTheme?.background?.assetId === replaced.assets[0].id
        && replacedTheme.background.fit === "contain"
        && replacedTheme.background.blur === 8,
        `replace lost the background options: ${JSON.stringify(replacedTheme?.background)}`);

      // A fresh tab proves the background is persisted, without reloading the
      // main page (later geometry checks are sensitive to a restored layout).
      const checkPage = await context.newPage();
      await checkPage.goto(`${base}/?debug=1`);
      await waitSession(checkPage);
      await checkPage.waitForFunction(() => document.documentElement.dataset.workspaceBg === "on", undefined, { timeout: 10000 });
      const reloaded = await checkPage.evaluate(() => ({
        on: document.documentElement.dataset.workspaceBg,
        image: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
        pseudo: getComputedStyle(document.querySelector("#stage"), "::before").backgroundImage,
      }));
      await checkPage.close();
      assert(reloaded.image.startsWith('url("blob:') && reloaded.pseudo.includes("blob:") && reloaded.on === "on",
        `workspace background did not survive a fresh load: ${JSON.stringify(reloaded)}`);

      // The background page must fit the mobile editor at both phone widths.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForTimeout(200);
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.waitForTimeout(250);
      const phone = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        return content.scrollWidth - content.clientWidth;
      });
      assert(phone <= 0, `background editor overflows at 390 by ${phone}px`);
      await page.setViewportSize({ width: 320, height: 720 });
      await page.waitForTimeout(300);
      const narrow = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        return content.scrollWidth - content.clientWidth;
      });
      assert(narrow <= 0, `background editor overflows at 320 by ${narrow}px`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(300);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);

      // Removing the draft background restores focus to the empty-state button.
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#te-bg-remove").click();
      await page.waitForTimeout(250);
      const removeFocus = await page.evaluate(() => ({
        active: document.activeElement?.id,
        empty: !document.querySelector("#te-bg-empty").hidden,
      }));
      assert(removeFocus.active === "te-bg-choose" && removeFocus.empty,
        `remove did not restore focus/empty state: ${JSON.stringify(removeFocus)}`);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(300);

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(250);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(500);
      const cleaned = await assetRows();
      assert(cleaned.themes.length === 0 && cleaned.assets.length === 0,
        `deleting the theme left assets: ${JSON.stringify({ themes: cleaned.themes.length, assets: cleaned.assets.length })}`);
      const cleared = await page.evaluate(() => ({
        on: document.documentElement.dataset.workspaceBg,
        image: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
      }));
      assert(!cleared.on && !cleared.image, `workspace background not cleared: ${JSON.stringify(cleared)}`);
      assert((await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "workspace background changed the document hash");
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });
    await runStep("home background is an independent second slot", async () => {
      const TINY_PNG = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      const rows = () => page.evaluate((version) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool", version);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["themes", "themeAssets"], "readonly");
          const themes = tx.objectStore("themes").getAll();
          const assets = tx.objectStore("themeAssets").getAll();
          tx.oncomplete = () => resolve({ themes: themes.result, assets: assets.result });
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), DB_VERSION);
      const live = () => page.evaluate(() => ({
        workspace: document.documentElement.dataset.workspaceBg,
        home: document.documentElement.dataset.homeBg,
        workspaceImage: document.querySelector("#stage").style.getPropertyValue("--workspace-bg-image"),
        homeImage: document.querySelector("#projects-dialog").style.getPropertyValue("--home-bg-image"),
        homePseudo: getComputedStyle(document.querySelector("#projects-dialog"), "::before").backgroundImage,
      }));

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#theme-new").click();
      await page.waitForSelector("#theme-editor");
      await page.locator("#te-name").fill("双背景");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator("#theme-bg-input").setInputFiles({
        name: "workspace.png", mimeType: "image/png", buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.locator('[data-bg-target="home"]').click();
      assert((await page.locator("#te-bg-title").textContent()) === "首页背景",
        "home target did not switch the background section");
      assert(await page.locator("#te-bg-empty").isVisible(), "home slot inherited the workspace image");
      await page.locator("#theme-bg-input").setInputFiles({
        name: "home.png", mimeType: "image/png", buffer: TINY_PNG,
      });
      await page.waitForSelector("#te-bg-edit:not([hidden])");
      await page.waitForTimeout(200);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);

      const saved = await rows();
      const theme = saved.themes.find((entry) => entry.name === "双背景");
      assert(saved.assets.length === 2, `two backgrounds did not store two assets: ${saved.assets.length}`);
      assert(theme?.background?.assetId && theme?.homeBackground?.assetId
        && theme.background.assetId !== theme.homeBackground.assetId,
        `theme lost one of the two background references: ${JSON.stringify(theme)}`);
      const applied = await live();
      assert(applied.workspace === "on" && applied.home === "on"
        && applied.workspaceImage.startsWith('url("blob:')
        && applied.homeImage.startsWith('url("blob:'),
        `both backgrounds did not apply: ${JSON.stringify(applied)}`);

      // Export keeps both local references; a clean profile drops both.
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#te-export").click(),
      ]);
      const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
      assert(exported.background?.assetId === theme.background.assetId
        && exported.homeBackground?.assetId === theme.homeBackground.assetId,
        `export lost a background reference: ${JSON.stringify(exported)}`);
      await page.locator("#te-cancel").click();
      await page.waitForTimeout(250);
      const clean = await browser.newContext({ serviceWorkers: "block" });
      const cleanPage = await clean.newPage();
      try {
        await cleanPage.goto(`${base}/?debug=1`);
        await waitSession(cleanPage);
        await cleanPage.evaluate(() => window.__openSettings("appearance"));
        await cleanPage.waitForSelector("#settings-dialog:not([hidden])");
        await cleanPage.locator("#theme-file-input").setInputFiles({
          name: "two-backgrounds.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(exported)),
        });
        await cleanPage.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("背景图不在本机"));
        const imported = await cleanPage.evaluate((version) => new Promise((resolve, reject) => {
          const req = indexedDB.open("pixeltool", version);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("themes", "readonly");
            const all = tx.objectStore("themes").getAll();
            all.onsuccess = () => resolve(all.result);
            all.onerror = () => reject(all.error);
          };
          req.onerror = () => reject(req.error);
        }), DB_VERSION);
        assert(imported.length === 1 && !imported[0].background && !imported[0].homeBackground,
          `clean import kept a missing background: ${JSON.stringify(imported[0])}`);
      } finally {
        await clean.close();
      }

      // The home image is behind the library, not the editor; both slots are
      // visible at once and clearing one leaves the other alone.
      await page.locator("#settings-close").click();
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.waitForTimeout(300);
      const homeView = await live();
      assert(homeView.home === "on" && homeView.homePseudo.includes("blob:"),
        `home background did not reach the library: ${JSON.stringify(homeView)}`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.locator(".custom-theme-row.on .custom-theme-icon").first().click();
      await page.waitForSelector("#theme-editor");
      await page.locator('[data-te-mode="background"]').click();
      await page.locator('[data-bg-target="home"]').click();
      await page.locator("#te-bg-remove").click();
      await page.waitForTimeout(150);
      await page.locator("#te-save").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      await page.waitForTimeout(300);
      const one = await rows();
      const oneTheme = one.themes.find((entry) => entry.name === "双背景");
      assert(one.assets.length === 1 && oneTheme?.background?.assetId && !oneTheme?.homeBackground,
        `removing the home image disturbed the workspace slot: ${JSON.stringify(oneTheme)}`);
      const afterRemove = await live();
      assert(afterRemove.workspace === "on" && !afterRemove.home,
        `slot flags after removing home: ${JSON.stringify(afterRemove)}`);

      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(80);
      await page.locator(".custom-theme-row.on .custom-theme-icon.danger").click();
      await page.waitForTimeout(400);
      const gone = await rows();
      assert(gone.themes.length === 0 && gone.assets.length === 0,
        `deleting the theme left assets: ${JSON.stringify({ themes: gone.themes.length, assets: gone.assets.length })}`);
      const cleared = await live();
      assert(!cleared.workspace && !cleared.home && !cleared.homeImage,
        `both backgrounds were not cleared: ${JSON.stringify(cleared)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });
    await runStep("previous database versions upgrade without losing projects and themes", async () => {
      for (const oldVersion of [DB_VERSION - 2, DB_VERSION - 1].filter((version) => version >= 3)) {
        const legacy = await browser.newContext({ serviceWorkers: "block" });
        const legacyPage = await legacy.newPage();
        try {
          await legacyPage.goto(`${base}/icon.svg`);
          await legacyPage.evaluate((version) => new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool", version);
            req.onupgradeneeded = () => {
              const db = req.result;
              const stores = [["projects", "id"], ["projectMeta", "id"], ["snapshots", "slot"]];
              if (version >= 4) stores.push(["themes", "id"]);
              if (version >= 5) stores.push(["themeAssets", "id"]);
              for (const [name, keyPath] of stores) {
                if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
              }
            };
            req.onsuccess = () => {
              const db = req.result;
              const names = ["projects", "projectMeta"];
              if (db.objectStoreNames.contains("themes")) names.push("themes");
              const tx = db.transaction(names, "readwrite");
              tx.objectStore("projects").put({
                id: "legacy-project",
                name: "Legacy project",
                bytes: new Uint8Array([9, 8, 7]),
                updatedAt: 1,
                schemaVersion: 1,
              });
              tx.objectStore("projectMeta").put({
                id: "legacy-project",
                name: "Legacy project",
                updatedAt: 1,
                size: 3,
                thumbnail: null,
                schemaVersion: 1,
              });
              if (tx.objectStoreNames.contains("themes")) {
                tx.objectStore("themes").put({
                  id: "legacy-theme",
                  name: "Legacy theme",
                  base: "dark",
                  colors: {},
                  updatedAt: 1,
                });
              }
              tx.oncomplete = () => { db.close(); resolve(); };
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          }), oldVersion);
          await legacyPage.goto(`${base}/?debug=1`);
          await waitSession(legacyPage);
          // Boot alone does not touch IndexedDB in debug mode; force one save so
          // the app's own openDb runs the version upgrade.
          await legacyPage.evaluate(() => window.__pt.forceSaveForTest());
          await legacyPage.waitForTimeout(200);
          const migrated = await legacyPage.evaluate((version) => new Promise((resolve, reject) => {
            const req = indexedDB.open("pixeltool", version);
            req.onsuccess = () => {
              const db = req.result;
              const stores = [...db.objectStoreNames];
              const names = ["projects"];
              if (db.objectStoreNames.contains("themes")) names.push("themes");
              const tx = db.transaction(names, "readonly");
              const project = tx.objectStore("projects").get("legacy-project");
              let theme = null;
              if (db.objectStoreNames.contains("themes")) {
                const record = tx.objectStore("themes").get("legacy-theme");
                record.onsuccess = () => { theme = record.result; };
              }
              tx.oncomplete = () => resolve({ stores, record: project.result, theme });
              tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
          }), DB_VERSION);
          assert(migrated.stores.includes("themes") && migrated.stores.includes("themeAssets"),
            `v${oldVersion} upgrade did not create themes/themeAssets: ${migrated.stores.join(", ")}`);
          assert(migrated.record && migrated.record.name === "Legacy project" && migrated.record.bytes?.byteLength === 3,
            `v${oldVersion} project lost during upgrade: ${JSON.stringify(migrated.record && {
              name: migrated.record.name,
              bytes: migrated.record.bytes?.byteLength,
            })}`);
          if (oldVersion >= 4) {
            assert(migrated.theme && migrated.theme.name === "Legacy theme",
              `v${oldVersion} theme lost during upgrade: ${JSON.stringify(migrated.theme && migrated.theme.name)}`);
          }
        } finally {
          await legacy.close();
        }
      }
    });
}
