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

    await runStep("tool flyout sets brush size, shape and opacity", async () => {
      await newCanvas(page, 32, 32, "brushbar");
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#tool-popover").isVisible(), "tool flyout did not open");
      assert(await page.locator("#brush-controls").isVisible(), "brush controls missing");
      const flyout = await page.locator("#tool-popover").boundingBox();
      const tools = await page.locator("#tools").boundingBox();
      const view = await page.locator("#view").boundingBox();
      assert(flyout.x >= tools.x + tools.width - 1, "tool flyout covers the tool rail");
      assert(flyout.x + flyout.width <= 1280 + 1, "tool flyout leaves the viewport");
      const opacityBox = await page.locator("#brush-opacity").boundingBox();
      assert(
        opacityBox.x >= flyout.x - 1 && opacityBox.x + opacityBox.width <= flyout.x + flyout.width + 1,
        "brush opacity control overflows the flyout"
      );

      // A click at the artboard centre must hit doc pixel (16,16); the stage
      // centre is offset by the tool rail/layer panel safe area.
      const artCentre = await page.evaluate(() => {
        const r = window.__pt.canvasRect();
        const box = document.querySelector("#view").getBoundingClientRect();
        return { x: box.left + r.x + r.w / 2, y: box.top + r.y + r.h / 2 };
      });
      await page.mouse.click(artCentre.x, artCentre.y);
      assert(await page.locator("#tool-popover").isHidden(), "canvas click kept the flyout");
      assert(
        (await samplePixel(page, 0, 16, 16)) !== 0,
        "centre click missed the document centre"
      );
      assert(
        (await samplePixel(page, 0, 16, 14)) === 0,
        "centre click landed on the wrong row"
      );
      await page.locator("#btn-undo").click();

      await page.locator('[data-tool="pencil"]').click();
      await page.locator("#brush-size").evaluate((el) => {
        el.value = "8";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.locator('[data-shape="circle"]').click();
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      assert(
        (await page.locator("#brush-size-value").textContent()) === "8",
        "brush size output did not update"
      );
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 16, 16);
      const center = await samplePixel(page, 0, 16, 16);
      assert(((center >> 24) & 0xff) === 128, `opacity not applied: ${center.toString(16)}`);
      assert((center & 0xff) === 255, "pencil color lost");
      const edge = await samplePixel(page, 0, 19, 16);
      assert(((edge >> 24) & 0xff) === 128, "circle brush is too small");
      assert(
        (await samplePixel(page, 0, 12, 12)) === 0,
        "circle brush painted a bounding-box corner"
      );

      await page.locator('[data-tool="pencil"]').click();
      await page.keyboard.press("]");
      assert(
        (await page.locator("#brush-size-value").textContent()) === "9",
        "] did not grow the brush"
      );
      await page.locator('[data-tool="eraser"]').click();
      await page.locator('[data-tool="eraser"]').click();
      assert(
        !(await page.locator("#brush-opacity").isDisabled()),
        "eraser strength should be editable"
      );
      assert(
        (await page.locator("#brush-opacity-field span").textContent()) === "强度",
        "eraser strength label missing"
      );
      await page.locator("#brush-opacity").evaluate((el) => {
        el.value = "128";
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await clickCanvasPixel(page, 16, 16);
      assert(
        (((await samplePixel(page, 0, 16, 16)) >>> 24) & 0xff) === 64,
        "eraser strength was not applied"
      );
      await page.locator("#btn-undo").click();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.querySelector("#tool-popover").hidden);
      await page.locator('[data-tool="eraser"]').click();
      const mobileFlyout = await page.locator("#tool-popover").boundingBox();
      const mobileTools = await page.locator("#tools").boundingBox();
      assert(
        mobileFlyout.x >= mobileTools.x + mobileTools.width - 1,
        "mobile tool flyout overlaps the tool rail"
      );
      assert(
        mobileFlyout.x >= 0 && mobileFlyout.x + mobileFlyout.width <= 390 + 1,
        "mobile tool flyout overflows the viewport"
      );
      await page.locator('[data-tool="fill"]').click();
      if (await page.locator("#tool-popover").isHidden()) {
        await page.locator('[data-tool="fill"]').click();
      }
      assert(await page.locator("#fill-controls").isVisible(), "fill controls missing");
      assert(await page.locator("#brush-controls").isHidden(), "fill kept brush controls");
      await page.locator('[data-tool="pencil"]').click();
      await page.locator('[data-tool="pencil"]').click();
      assert(await page.locator("#brush-controls").isVisible(), "brush controls missing");
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await runStep("tool flyouts share one gutter and label every control", async () => {
      await newCanvas(page, 64, 64, "tool-flyout-rows");
      for (const tool of ["pencil", "fill", "eyedropper", "select", "select-wand"]) {
        await openTool(page, tool);
        if (await page.locator("#tool-popover").isHidden()) {
          await page.locator(`[data-tool="${tool}"]`).click();
        }
        const layout = await page.evaluate(() => {
          const pop = document.querySelector("#tool-popover");
          const visible = (el) => el.offsetParent !== null;
          const rows = [...pop.querySelectorAll(".context-row")].filter(visible);
          const labelledSegs = [
            ...pop.querySelectorAll("[data-symmetry], [data-select-mode]"),
          ].filter(visible);
          return {
            rows: rows.length,
            labels: rows.map((row) => row.querySelector(".context-row-head > span")?.textContent?.trim()
              || row.querySelector(".context-action")?.textContent?.replace(/\s+/g, " ").trim() || ""),
            sliders: rows.map((row) => row.querySelector('input[type="range"]')?.getBoundingClientRect().width || 0),
            segs: labelledSegs.map((button) => ({
              text: button.textContent.trim(),
              icon: Boolean(button.querySelector("svg")),
            })),
            actions: [...pop.querySelectorAll(".icon-action")].filter(visible).map((button) => button.textContent.trim()),
            fit: pop.scrollWidth <= pop.clientWidth + 1,
          };
        });
        assert(layout.rows > 0, `${tool} has no option rows`);
        assert(layout.labels.every(Boolean), `${tool} has an unlabeled row`);
        assert(layout.sliders.every((width) => width === 0 || width >= 130),
          `${tool} slider is narrower than 130px: ${JSON.stringify(layout.sliders)}`);
        assert(layout.segs.every((seg) => seg.text && seg.icon),
          `${tool} segment lacks icon+text: ${JSON.stringify(layout.segs)}`);
        if (tool === "select" || tool === "select-wand") {
          assert(layout.actions.length === 9 && layout.actions.every(Boolean),
            `${tool} transform actions lack visible labels`);
        }
        assert(layout.fit, `${tool} flyout has horizontal overflow`);
        await page.keyboard.press("Escape");
      }
    });
    await runStep("narrow tool popovers fit and tags stay reachable", async () => {
      await newCanvas(page, 64, 64, "popover-fit");
      const openTool = async (tool) => {
        const button = page.locator(`[data-tool="${tool}"]`);
        await button.click();
        if (await page.locator("#tool-popover").isHidden()) await button.click();
      };
      const measurePopover = () => page.evaluate(() => {
        const pop = document.querySelector("#tool-popover");
        const box = pop.getBoundingClientRect();
        const overflow = [...pop.querySelectorAll("*")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return (r.width || r.height) && (r.right > box.right - 1 || r.left < box.left - 1);
          })
          .map((el) => `${el.tagName}.${el.className}:${(el.textContent || "").trim().slice(0, 12)}`);
        return {
          scroll: pop.scrollWidth,
          client: pop.clientWidth,
          overflow,
          icons: pop.querySelectorAll(".icon-action").length,
        };
      });

      await page.setViewportSize({ width: 390, height: 844 });
      for (const tool of ["pencil", "fill", "select"]) {
        await openTool(tool);
        const fit = await measurePopover();
        assert(fit.scroll <= fit.client + 1, `${tool} popover overflows at 390px`);
        assert(fit.overflow.length === 0, `${tool} popover clips ${fit.overflow.join(", ")}`);
        if (tool === "select") {
          assert(fit.icons === 9, `select transform icons = ${fit.icons}`);
        }
      }
      await page.keyboard.press("Escape");

      await page.evaluate(() => window.__setTimelineOpen(true));
      await page.locator("#tag-add").click();
      assert(await page.locator("#tag-dialog").isVisible(), "portrait tag add did not open the dialog");
      await page.locator("#tag-cancel").click();
      await page.evaluate(() => window.__setTimelineOpen(false));

      await page.setViewportSize({ width: 844, height: 390 });
      await openTool("select");
      const landscape = await measurePopover();
      assert(landscape.scroll <= landscape.client + 1, "select popover overflows at 844×390");
      assert(landscape.overflow.length === 0, `landscape select clips ${landscape.overflow.join(", ")}`);
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await runStep("touch long-press picks colour without committing a stroke", async () => {
      await newCanvas(page, 8, 8, "long-press");
      await page.locator('[data-tool="pencil"]').click();
      if (await page.locator("#tool-popover").isVisible()) await page.keyboard.press("Escape");
      await setForegroundHex(page, "#ff0000");
      await clickCanvasPixel(page, 2, 2);
      await setForegroundHex(page, "#000000");
      const before = await page.evaluate(() => window.__pt.session().content_hash());
      const point = await pointForPixel(page, 2, 2);
      await page.evaluate(({ x, y }) => {
        const view = document.querySelector("#view");
        view.dispatchEvent(new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 91,
          pointerType: "touch",
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }));
      }, point);
      await page.waitForTimeout(650);
      await page.evaluate(({ x, y }) => {
        document.querySelector("#view").dispatchEvent(new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 91,
          pointerType: "touch",
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }));
      }, point);
      const fg = await page.evaluate(() => window.__pt.ui.fg);
      assert(fg[0] === 255 && fg[1] === 0 && fg[2] === 0, `long-press picked ${fg}`);
      assert(
        (await page.evaluate(() => window.__pt.session().content_hash())) === before,
        "long-press left a stroke in the document"
      );
    });
    await runStep("keyboard and icon labels cover the shell", async () => {
      await page.keyboard.press("Control+Shift+p");
      assert(await page.locator("#command-palette").isVisible(), "keyboard did not open commands");
      await page.keyboard.press("Escape");
      assert(await page.locator("#command-palette").isHidden(), "Escape did not close commands");
      const unlabeled = await page.evaluate(() =>
        [...document.querySelectorAll("button")]
          .filter((button) => {
            if (button.getAttribute("aria-label")) return false;
            if (button.querySelector("img, svg") && !button.textContent.trim()) return true;
            return false;
          })
          .map((button) => button.id || button.className || button.outerHTML.slice(0, 40))
      );
      assert(unlabeled.length === 0, `icon buttons without labels: ${unlabeled.join(", ")}`);
      const focusable = await page.evaluate(() => {
        const elements = [...document.querySelectorAll("button, [tabindex='0'], input, select")];
        return elements.filter((el) => !el.disabled && el.getClientRects().length > 0).length;
      });
      assert(focusable > 20, `too few focusable controls: ${focusable}`);
    });
    await runStep("settings viewport is fixed and hand mode mirrors the shell", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const sizes = [];
      for (const cat of ["appearance", "sync", "storage", "editor", "about"]) {
        await page.evaluate((c) => window.__openSettings(c), cat);
        await page.waitForSelector("#settings-dialog:not([hidden])");
        await page.waitForTimeout(80);
        sizes.push(await page.locator("#settings-shell").boundingBox());
      }
      const first = sizes[0];
      assert(
        sizes.every((box) => Math.abs(box.width - first.width) < 1 && Math.abs(box.height - first.height) < 1),
        `settings resized between categories: ${sizes.map((b) => `${Math.round(b.width)}x${Math.round(b.height)}`).join(", ")}`
      );
      assert(
        Math.abs(first.width - 980) < 2 && Math.abs(first.height - 640) < 2,
        `settings viewport is ${Math.round(first.width)}x${Math.round(first.height)}, expected 980x640`
      );

      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      await page.locator('button[data-hand="left"]').click();
      await page.waitForTimeout(120);
      const hand = await page.evaluate(() => ({
        hand: document.documentElement.dataset.hand,
        rail: document.documentElement.dataset.rail,
        pressed: document.querySelector('button[data-hand="left"]').getAttribute("aria-pressed"),
      }));
      assert(hand.hand === "left" && hand.rail === "right" && hand.pressed === "true",
        `left-hand switch did not apply: ${JSON.stringify(hand)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(250);
      const mirrored = await page.evaluate(() => {
        const tools = document.querySelector("#tools").getBoundingClientRect();
        const panels = document.querySelector("#panels").getBoundingClientRect();
        return { toolsOnRight: tools.left > innerWidth / 2, panelsOnLeft: panels.left < innerWidth / 2 };
      });
      assert(mirrored.toolsOnRight && mirrored.panelsOnLeft,
        `left-hand did not mirror the shell: ${JSON.stringify(mirrored)}`);

      await page.locator('[data-tool="pencil"]').click();
      await page.waitForTimeout(120);
      const popover = await page.evaluate(() => {
        const el = document.querySelector("#tool-popover");
        if (!el || el.hidden) return null;
        const box = el.getBoundingClientRect();
        return { left: box.left, right: box.right, width: innerWidth };
      });
      assert(popover && popover.left >= 0 && popover.right <= popover.width,
        `left-hand tool popover overflows: ${JSON.stringify(popover)}`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(120);

      // Put the shell back so later checks run right-handed.
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.locator('button[data-hand="right"]').click();
      await page.locator("#settings-close").click();
      await page.waitForTimeout(200);
      assert((await page.evaluate(() => document.documentElement.dataset.rail)) === "left",
        "right hand did not restore the rail");
    });
    await runStep("canvas adjustment fits without a scrollbar and closes from the header", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await newCanvas(page, 32, 32, "canvas-dialog-fit");
      await openMore(page);
      await page.locator("#btn-canvas").click();
      await page.waitForSelector("#canvas-dialog:not([hidden])");
      const fit = await page.evaluate(() => {
        const shell = document.querySelector("#canvas-dialog .dialog.canvas-shell");
        const rect = shell.getBoundingClientRect();
        return {
          scroll: shell.scrollHeight - shell.clientHeight,
          bottom: rect.bottom,
          view: innerHeight,
          scrollbar: getComputedStyle(shell).scrollbarWidth,
          title: document.querySelector("#canvas-title").textContent,
        };
      });
      assert(fit.title === "画布调整", `canvas dialog title: ${fit.title}`);
      assert(fit.scroll <= 1, `canvas dialog scrolls at 390 by ${fit.scroll}px`);
      assert(fit.bottom <= fit.view, `canvas dialog bottom ${fit.bottom}/${fit.view}`);
      assert(fit.scrollbar === "none", `canvas dialog exposes a scrollbar: ${fit.scrollbar}`);
      await page.locator("#canvas-cancel").click();
      assert(await page.locator("#canvas-dialog").isHidden(), "header close did not exit the canvas dialog");
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await runStep("new documents show the checker and the background setting applies now", async () => {
      await newCanvas(page, 16, 16, "canvas-bg-setting");
      const bg = () => page.evaluate(() => window.__pt.session().background_color());
      assert((await bg()) === 0, "new document did not default to a transparent canvas");
      const display = () => page.evaluate(() => {
        const rect = window.__pt.canvasRect();
        const zoom = window.__pt.ui.zoom;
        const cell = Math.max(6, zoom * 4);
        const view = document.querySelector("#view");
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const y = Math.floor((rect.y + zoom * 0.5) * dpr);
        const at = (x) => [...ctx.getImageData(Math.floor(x * dpr), y, 1, 1).data];
        return { a: at(rect.x + zoom * 0.5), b: at(rect.x + cell * 1.5 + zoom * 0.5) };
      });
      const checker = await display();
      assert(checker.a.join(",") !== checker.b.join(","),
        `canvas did not paint the checker: ${JSON.stringify(checker)}`);

      await page.evaluate(() => window.__openSettings("editor"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      assert(await page.locator('[data-new-bg="transparent"]').getAttribute("aria-pressed") === "true",
        "settings did not reflect the transparent default");
      await page.locator('[data-new-bg="white"]').click();
      await page.waitForTimeout(250);
      assert((await bg()) === 0xffffffff, "white choice did not apply to the current canvas");
      const white = await display();
      assert(white.a.join(",") === white.b.join(",") && white.a[0] === 255,
        `white canvas still shows the checker: ${JSON.stringify(white)}`);
      await page.locator('[data-new-bg="transparent"]').click();
      await page.waitForTimeout(250);
      assert((await bg()) === 0, "transparent choice did not apply to the current canvas");
      const again = await display();
      assert(again.a.join(",") !== again.b.join(","),
        `checker did not return after choosing transparent: ${JSON.stringify(again)}`);
      await page.locator("#settings-close").click();
      await page.waitForTimeout(150);
    });
    await runStep("high zoom checkerboard stays aligned to canvas pixels across pan", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await newCanvas(page, 512, 512, "checker-zoom");
      const previousGrid = await page.evaluate(() => window.__pt.ui.grid);
      const previousZoom = await page.evaluate(() => window.__pt.ui.zoom);
      const probe = (originX, originY) => page.evaluate(({ originX, originY }) => {
        const session = window.__pt.session();
        const ui = window.__pt.ui;
        const view = document.querySelector("#view");
        ui.zoom = 5;
        ui.grid = false;
        const w = session.canvas_width() * ui.zoom;
        const h = session.canvas_height() * ui.zoom;
        ui.panX = originX - (view.clientWidth - w) / 2;
        ui.panY = originY - (view.clientHeight - h) / 2;
        window.__pt.refreshCanvas();
        const r = window.__pt.canvasRect();
        const ctx = view.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const cell = ui.zoom * 4;
        const sample = (dx, dy) => {
          const x = Math.floor((r.x + dx) * dpr);
          const y = Math.floor((r.y + dy) * dpr);
          return [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join(",");
        };
        const cellInk = (col, row) => {
          const x = Math.floor((r.x + col * cell + 2) * dpr);
          const y = Math.floor((r.y + row * cell + 2) * dpr);
          return [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3).join(",");
        };
        const edgeCross = (() => {
          // Walk one pixel row across the first vertical boundary; every
          // pixel must equal one of the two cell colors (no blended gradient).
          const y = Math.floor((r.y + 2) * dpr);
          const x0 = Math.floor((r.x + cell - 3) * dpr);
          const x1 = Math.ceil((r.x + cell + 3) * dpr);
          const row = [...ctx.getImageData(x0, y, Math.max(1, x1 - x0), 1).data];
          const a = cellInk(0, 0);
          const b = cellInk(1, 0);
          for (let i = 0; i < row.length; i += 4) {
            const px = [row[i], row[i + 1], row[i + 2]].join(",");
            if (px !== a && px !== b) return false;
          }
          return a !== b;
        })();
        return {
          bg: session.background_color(),
          a1: sample(2, 2),
          a2: sample(cell - 3, 2),
          b1: sample(cell + 2, 2),
          b2: sample(cell * 2 - 3, 2),
          rowB: sample(2, cell + 2),
          pairPx: sample(cell + 1, 2),
          edgeCross,
        };
      }, { originX, originY });
      const one = await probe(60, 20);
      assert(one.bg === 0, `checker regression canvas is not transparent: ${one.bg}`);
      assert(one.a1 === one.a2, `checker cell 0 is not uniform across 4 canvas px: ${JSON.stringify(one)}`);
      assert(one.b1 === one.b2, `checker cell 1 is not uniform across 4 canvas px: ${JSON.stringify(one)}`);
      assert(one.a1 !== one.b1, `checker cells did not alternate: ${JSON.stringify(one)}`);
      assert(one.rowB === one.b1, `checker rows did not alternate: ${JSON.stringify(one)}`);
      // Every pixel across the cell boundary must be one of the two cell
      // colors; a smoothed/scaled pattern blends them into a third color.
      assert(one.pairPx === one.b1 && one.edgeCross,
        `checker cell boundary is not a hard edge (smooth scaling): ${JSON.stringify(one)}`);
      const two = await probe(67, 23);
      assert(two.a1 === one.a1 && two.b1 === one.b1,
        `checker did not stay anchored to the canvas after pan: ${JSON.stringify([one, two])}`);
      assert(two.a1 === two.a2 && two.b1 === two.b2 && two.rowB === one.rowB,
        `checker lost 4 canvas-pixel alignment after pan: ${JSON.stringify(two)}`);
      await page.evaluate(({ grid, zoom }) => { window.__pt.ui.grid = grid; window.__pt.ui.zoom = zoom; window.__pt.refreshCanvas(); }, { grid: previousGrid, zoom: previousZoom });
    });
}
