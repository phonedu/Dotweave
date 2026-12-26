import { readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { deflateRawSync, deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import * as harness from "./harness.mjs";

const {
ROOT, WEB, DB_VERSION, MIME, serve, assert, passed, runStep, waitSession, PNG_CRC_TABLE, pngCrc32, makeTestPng, ASEPRITE_FIXTURES, asepriteFixture, openMore, openSettingsImport, closeSettings, newCanvas, drawStroke, saveNow, waitToast, frameIds, layerInfo, assertGroupBlock, frameDurations, setNumberField, samplePixel, pointForPixel, pngPixel, dragPixels, openPlaybackSettings, openTool, selectToolMode, clickCanvasPixel, rgbaAt, exportedPngBytes, setForegroundHex, readEditorDb, CRC_TABLE, crc32, buildZip, pngChunk, rgbaPng, readStoredZip, pngWithDeclaredSize, jpegWithDeclaredSize, webpWithDeclaredSize, hostileProject, importEvil,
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
        // Measure the settled dialog: the entry animation scales the panel in.
        await page.evaluate(() => Promise.all(
          document.getAnimations().map((a) => a.finished.catch(() => {}))
        ));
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
    await runStep("motion tokens drive transitions and reduced motion disables them", async () => {
      const tokens = await page.evaluate(() => {
        const cs = getComputedStyle(document.documentElement);
        const names = [
          "--motion-90", "--motion-120", "--motion-150", "--motion-200", "--motion-260", "--motion-320",
          "--ease-standard", "--ease-out", "--ease-in", "--ease-spring",
        ];
        return Object.fromEntries(names.map((name) => [name, cs.getPropertyValue(name).trim()]));
      });
      for (const [name, value] of Object.entries(tokens)) {
        assert(value, `motion token missing: ${name}`);
      }
      assert(tokens["--motion-320"] === "320ms", "motion-320 mismatch");
      assert(tokens["--ease-out"].startsWith("cubic-bezier"), "ease-out is not a curve");
      const normal = await page.evaluate(() => {
        const panels = getComputedStyle(document.querySelector("#panels"));
        return {
          duration: panels.transitionDuration,
          timing: panels.transitionTimingFunction,
          canvasDuration: getComputedStyle(document.querySelector("#view")).transitionDuration,
        };
      });
      assert(normal.duration.includes("0.2s"), `panels motion duration not token-driven: ${normal.duration}`);
      assert(normal.timing.includes("cubic-bezier(0.32, 0.72, 0, 1)"),
        `panels easing mismatch: ${normal.timing}`);
      assert(normal.canvasDuration === "0s", `canvas draw path must not transition: ${normal.canvasDuration}`);
      await page.emulateMedia({ reducedMotion: "reduce" });
      try {
        const reduced = await page.evaluate(() => {
          const panels = getComputedStyle(document.querySelector("#panels"));
          const button = getComputedStyle(document.querySelector("#btn-save"));
          return {
            panels: panels.transitionDuration,
            button: button.transitionDuration,
            delay: button.transitionDelay,
          };
        });
        assert(parseFloat(reduced.panels) <= 0.001, `reduced-motion panels duration: ${reduced.panels}`);
        assert(parseFloat(reduced.button) <= 0.001, `reduced-motion button duration: ${reduced.button}`);
        assert(parseFloat(reduced.delay) === 0, `reduced-motion button delay: ${reduced.delay}`);
      } finally {
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }
    });
    await runStep("control feedback uses motion tokens for press, tool, swatch and toast", async () => {
      const computed = await page.evaluate(() => {
        const button = getComputedStyle(document.querySelector("#btn-save"));
        const tool = document.querySelector("#tools .tool.active");
        const toolDot = tool ? getComputedStyle(tool, "::after") : null;
        const swatch = getComputedStyle(document.querySelector(".swatch"));
        const seg = document.querySelector("#settings-dialog .settings-seg button");
        const save = getComputedStyle(document.querySelector("#status-save"));
        return {
          buttonTransition: button.transitionProperty,
          buttonDuration: button.transitionDuration,
          toolDotOpacity: toolDot?.opacity,
          toolDotTransition: toolDot?.transitionProperty,
          swatchTransition: swatch.transitionProperty,
          segTransition: seg ? getComputedStyle(seg).transitionProperty : "",
          saveTransition: save.transitionProperty,
        };
      });
      assert(!computed.buttonTransition.includes("transform"),
        `buttons must not scale or transform on press: ${computed.buttonTransition}`);
      assert(computed.buttonDuration.includes("0.15s"),
        `button feedback duration mismatch: ${computed.buttonDuration}`);
      assert(computed.toolDotOpacity === "1", `active tool dot not visible: ${computed.toolDotOpacity}`);
      assert(computed.toolDotTransition.includes("opacity") && !computed.toolDotTransition.includes("transform"),
        `tool dot should fade only: ${computed.toolDotTransition}`);
      assert(computed.swatchTransition.includes("transform"),
        `swatch lacks hover transition: ${computed.swatchTransition}`);
      assert(computed.segTransition.includes("background") && !computed.segTransition.includes("transform"),
        `segmented buttons should only fade colour: ${computed.segTransition}`);
      assert(computed.saveTransition.includes("color") && computed.saveTransition.includes("background"),
        `save status lacks motion: ${computed.saveTransition}`);

      const saveButton = await page.locator("#btn-save").boundingBox();
      await page.mouse.move(saveButton.x + saveButton.width / 2, saveButton.y + saveButton.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(160);
      const pressed = await page.evaluate(() => getComputedStyle(document.querySelector("#btn-save")).transform);
      await page.mouse.up();
      assert(pressed === "none", `button pressed with transform: ${pressed}`);

      await page.evaluate(() => document.querySelector("#btn-save").click());
      await page.waitForFunction(() => /已保存/.test(document.querySelector("#toast").textContent));
      const toastEnter = await page.evaluate(() => {
        const el = document.querySelector("#toast");
        const cs = getComputedStyle(el);
        return {
          hidden: el.hidden,
          inClass: el.classList.contains("in"),
          name: cs.animationName,
          duration: cs.animationDuration,
        };
      });
      assert(!toastEnter.hidden && toastEnter.inClass,
        `toast did not enter with in class: ${JSON.stringify(toastEnter)}`);
      assert(toastEnter.name === "toast-in", `toast enter animation mismatch: ${toastEnter.name}`);
      assert(parseFloat(toastEnter.duration) <= 0.2, `toast enter too slow: ${toastEnter.duration}`);
      await page.waitForTimeout(80);
      const toastScale = await page.evaluate(() => {
        const transform = getComputedStyle(document.querySelector("#toast")).transform;
        if (transform === "none") return { a: 1, d: 1 };
        const nums = transform.slice(transform.indexOf("(") + 1, -1).split(",").map(Number);
        return { a: nums[0], d: nums[3] };
      });
      assert(Math.abs(toastScale.a - 1) < 0.01 && Math.abs(toastScale.d - 1) < 0.01,
        `toast must not scale: ${JSON.stringify(toastScale)}`);
      await page.waitForFunction(() => document.querySelector("#toast").classList.contains("out"),
        undefined, { timeout: 4000 });
      assert(
        (await page.evaluate(() => getComputedStyle(document.querySelector("#toast")).animationName)) === "toast-out",
        "toast exit animation mismatch"
      );
      await page.waitForFunction(() => document.querySelector("#toast").hidden, undefined, { timeout: 2000 });
    });
    await runStep("overlays animate in with motion tokens and close instantly", async () => {
      // Menus: entry animation exists only after the start-up paint.
      await page.locator("#btn-more").click();
      await page.waitForSelector("#more-menu:not([hidden])");
      const menu = await page.evaluate(() => {
        const el = document.querySelector("#more-menu");
        const cs = getComputedStyle(el);
        const gated = document.documentElement.dataset.motionReady === "1";
        document.documentElement.removeAttribute("data-motion-ready");
        const withoutGate = getComputedStyle(el).animationName;
        document.documentElement.dataset.motionReady = "1";
        return {
          gated,
          withoutGate,
          name: cs.animationName,
          duration: cs.animationDuration,
          timing: cs.animationTimingFunction,
        };
      });
      assert(menu.gated, "motion-ready gate missing after start-up");
      assert(menu.withoutGate === "none", `menu animated without the start-up gate: ${menu.withoutGate}`);
      assert(menu.name === "overlay-rise-in", `menu entry animation mismatch: ${menu.name}`);
      assert(menu.duration.includes("0.15s"), `menu entry duration mismatch: ${menu.duration}`);
      assert(menu.timing.includes("cubic-bezier(0.32, 0.72, 0, 1)"), `menu entry easing mismatch: ${menu.timing}`);
      // Closing stays instant: the outside press hides it in the same task.
      const menuClosed = await page.evaluate(() => {
        document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        return document.querySelector("#more-menu").hidden;
      });
      assert(menuClosed, "more menu did not close synchronously");

      // Every top-level dialog wraps an animated panel and keeps a motion
      // rule, so a new dialog cannot silently skip the shared entry.
      const dialogInventory = await page.evaluate(() => {
        const rules = [...document.styleSheets].flatMap((sheet) => {
          try { return [...sheet.cssRules].map((rule) => rule.cssText); } catch (e) { return []; }
        }).join("\n");
        return [...document.querySelectorAll('[id$="-dialog"], #command-palette')].map((el) => ({
          id: el.id,
          panel: Boolean(el.querySelector(".dialog, .cmd-panel")),
          animated: rules.includes(`#${el.id}:not([hidden])`),
        }));
      });
      assert(dialogInventory.length >= 10, `dialog inventory shrank: ${JSON.stringify(dialogInventory)}`);
      assert(dialogInventory.every((entry) => entry.panel && entry.animated),
        `dialog without entry motion: ${JSON.stringify(dialogInventory.filter((entry) => !entry.panel || !entry.animated))}`);

      // Dialogs: scrim + panel, and the desktop settings category crossfade.
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      const dialog = await page.evaluate(() => {
        const scrim = getComputedStyle(document.querySelector("#settings-dialog"));
        const panel = getComputedStyle(document.querySelector("#settings-dialog .dialog"));
        const content = document.querySelector("#settings-dialog .settings-panel.on");
        const contentCs = content ? getComputedStyle(content) : null;
        return {
          desktop: matchMedia("(min-width: 821px)").matches,
          scrim: { name: scrim.animationName, duration: scrim.animationDuration },
          panel: { name: panel.animationName, duration: panel.animationDuration },
          content: contentCs ? { name: contentCs.animationName, duration: contentCs.animationDuration } : null,
        };
      });
      assert(dialog.scrim.name === "overlay-scrim-in" && dialog.scrim.duration.includes("0.15s"),
        `dialog scrim entry mismatch: ${JSON.stringify(dialog.scrim)}`);
      assert(dialog.panel.name === "overlay-rise-in" && dialog.panel.duration.includes("0.2s"),
        `dialog panel entry mismatch: ${JSON.stringify(dialog.panel)}`);
      if (dialog.desktop) {
        assert(dialog.content?.name === "overlay-rise-in" && dialog.content.duration.includes("0.15s"),
          `settings category entry mismatch: ${JSON.stringify(dialog.content)}`);
      }
      await page.locator('#settings-dialog [data-settings-cat="editor"]').click();
      const switched = await page.evaluate(() => {
        const panel = document.querySelector("#settings-dialog .settings-panel.on");
        return { cat: panel?.dataset.settingsPanel, name: panel ? getComputedStyle(panel).animationName : "none" };
      });
      assert(switched.name === "overlay-rise-in",
        `switched settings category did not animate in: ${JSON.stringify(switched)}`);
      const closed = await page.evaluate(() => {
        document.querySelector("#settings-close").click();
        const el = document.querySelector("#settings-dialog");
        return { hidden: el.hidden, display: getComputedStyle(el).display };
      });
      assert(closed.hidden && closed.display === "none",
        `settings did not close instantly: ${JSON.stringify(closed)}`);
      // Focus goes back to the opener on the next frame (existing modal.js
      // behaviour), never on a timer.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const focusInside = await page.evaluate(() =>
        document.querySelector("#settings-dialog").contains(document.activeElement));
      assert(!focusInside, "focus stayed inside the closed settings dialog");

      // Reduced motion: every entry animation collapses to ~0.
      await page.emulateMedia({ reducedMotion: "reduce" });
      try {
        await page.evaluate(() => window.__openSettings("appearance"));
        await page.waitForSelector("#settings-dialog:not([hidden])");
        const reduced = await page.evaluate(() => ({
          scrim: parseFloat(getComputedStyle(document.querySelector("#settings-dialog")).animationDuration),
          panel: parseFloat(getComputedStyle(document.querySelector("#settings-dialog .dialog")).animationDuration),
        }));
        assert(reduced.scrim <= 0.001 && reduced.panel <= 0.001,
          `reduced-motion overlay durations: ${JSON.stringify(reduced)}`);
      } finally {
        await page.evaluate(() => document.querySelector("#settings-close").click());
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }

      // Home: the panel animates when it is opened again, never at start-up.
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-dialog:not([hidden])");
      const home = await page.evaluate(() => {
        const panel = getComputedStyle(document.querySelector("#projects-dialog .dialog"));
        const hero = document.querySelector(".home-hero");
        const heroCs = hero && !hero.hidden ? getComputedStyle(hero) : null;
        return {
          name: panel.animationName,
          duration: panel.animationDuration,
          hero: heroCs ? heroCs.animationName : null,
        };
      });
      assert(home.name === "overlay-rise-in" && home.duration.includes("0.2s"),
        `home panel entry mismatch: ${JSON.stringify(home)}`);
      assert(home.hero === null || home.hero === "overlay-rise-in",
        `home hero entry mismatch: ${home.hero}`);
      await page.keyboard.press("Escape");
      assert(await page.evaluate(() => document.querySelector("#projects-dialog").hidden),
        "home did not close instantly on Escape");
    });
    await runStep("home to editor page switch fades the editor in without delaying close", async () => {
      await page.evaluate(() => document.querySelector("#btn-home").click());
      await page.waitForSelector("#projects-dialog:not([hidden])");
      await page.evaluate(() => Promise.all(
        document.getAnimations().map((a) => a.finished.catch(() => {}))
      ));
      const card = page.locator("#projects-dialog .project-card").first();
      if (await card.count()) await card.click();
      else await page.locator("#projects-continue").click();
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector("#app")).animationName === "page-enter-in",
        undefined,
        { timeout: 2000 }
      );
      const entry = await page.evaluate(() => {
        const app = document.querySelector("#app");
        const cs = getComputedStyle(app);
        return {
          duration: cs.animationDuration,
          timing: cs.animationTimingFunction,
          homeHidden: document.querySelector("#projects-dialog").hidden,
        };
      });
      assert(entry.homeHidden, "home did not hide synchronously when opening a project");
      assert(entry.duration.includes("0.2s"), `page entry duration mismatch: ${entry.duration}`);
      assert(entry.timing.includes("cubic-bezier(0.2, 0, 0, 1)"),
        `page entry easing mismatch: ${entry.timing}`);
      await page.evaluate(() => Promise.all(
        document.getAnimations().map((a) => a.finished.catch(() => {}))
      ));
      const settled = await page.evaluate(() => ({
        enter: document.querySelector("#app").classList.contains("page-enter"),
        opacity: getComputedStyle(document.querySelector("#app")).opacity,
      }));
      assert(!settled.enter && settled.opacity === "1",
        `page entry did not settle: ${JSON.stringify(settled)}`);

      // Reduced motion collapses the page fade to ~0.
      await page.emulateMedia({ reducedMotion: "reduce" });
      try {
        const reduced = await page.evaluate(() => {
          const app = document.querySelector("#app");
          app.classList.remove("page-enter");
          void app.offsetWidth;
          app.classList.add("page-enter");
          const cs = getComputedStyle(app);
          const result = { name: cs.animationName, duration: parseFloat(cs.animationDuration) };
          app.classList.remove("page-enter");
          return result;
        });
        assert(reduced.name === "page-enter-in" && reduced.duration <= 0.001,
          `reduced-motion page entry: ${JSON.stringify(reduced)}`);
      } finally {
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }
    });
    await runStep("settings help buttons open an anchored floating popover", async () => {
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      const initial = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll("#settings-dialog .settings-help-btn")];
        return {
          count: buttons.length,
          expanded: buttons.filter((button) => button.getAttribute("aria-expanded") === "true").length,
          labelled: buttons.every((button) =>
            button.getAttribute("aria-controls") === "settings-help-popover" &&
            button.querySelector(".settings-help-mark")?.textContent === "?" &&
            button.getAttribute("aria-label")?.endsWith(" 说明")),
          popoverHidden: document.querySelector("#settings-help-popover").hidden,
        };
      });
      assert(initial.count >= 8, `expected settings help buttons, got ${initial.count}`);
      assert(initial.expanded === 0, `help buttons should start collapsed: ${initial.expanded} open`);
      assert(initial.labelled, "help button is missing its ? marker or accessible name");
      assert(initial.popoverHidden, "help popover starts visible");

      await page.locator('[data-settings-cat="storage"]').click();
      await page.waitForTimeout(120);
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
      const compact = await page.locator(".settings-panel.on .settings-note").first().textContent();
      assert(
        /工程只存本机/.test(compact) && /不覆盖已有工程/.test(compact) && /不改动或删除来源/.test(compact),
        `storage compact data-safety note missing: ${compact}`
      );
      const helpButton = page.locator(".settings-panel.on .settings-help-btn").first();
      const groupBefore = await page.locator(".settings-panel.on .settings-group").first().boundingBox();
      await helpButton.click();
      assert(await page.locator("#settings-help-popover").isVisible(), "help popover did not open");
      assert((await helpButton.getAttribute("aria-expanded")) === "true", "help button aria-expanded not set");
      const pop = await page.locator("#settings-help-popover").boundingBox();
      const btn = await helpButton.boundingBox();
      const viewport = page.viewportSize();
      assert(
        pop.x >= 0 && pop.x + pop.width <= viewport.width + 1 &&
          pop.y >= 0 && pop.y + pop.height <= viewport.height + 1,
        `help popover escapes the viewport: ${JSON.stringify(pop)}`
      );
      assert(
        pop.y >= btn.y + btn.height - 1 || pop.y + pop.height <= btn.y + 1,
        `help popover is not anchored to its button: ${JSON.stringify({ pop, btn })}`
      );
      const body = await page.locator("#settings-help-popover-text").textContent();
      assert(body.includes("备份 ZIP 逐个导入") && body.includes("导出只写入你选择的位置"),
        `storage help copy missing: ${body}`);
      const groupAfter = await page.locator(".settings-panel.on .settings-group").first().boundingBox();
      assert(Math.abs(groupAfter.y - groupBefore.y) <= 1, "help popover shifted the settings layout inline");

      await page.locator("#settings-title").click();
      assert(await page.locator("#settings-help-popover").isHidden(), "outside click did not close the help popover");
      assert((await helpButton.getAttribute("aria-expanded")) === "false",
        "aria-expanded stayed true after outside click");

      await helpButton.click();
      assert(await page.locator("#settings-help-popover").isVisible(), "help popover did not reopen");
      await page.keyboard.press("Escape");
      assert(await page.locator("#settings-help-popover").isHidden(), "Escape did not close the help popover");
      assert(await page.locator("#settings-dialog").isVisible(), "Escape also closed the settings dialog");

      await helpButton.focus();
      await page.keyboard.press("Enter");
      assert(await page.locator("#settings-help-popover").isVisible(), "keyboard Enter did not open help popover");
      await page.keyboard.press("Enter");
      assert(await page.locator("#settings-help-popover").isHidden(), "keyboard toggle did not close help popover");

      await page.evaluate(() => { document.querySelector("#settings-dialog").hidden = true; });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      await page.evaluate(() => window.__openSettings("storage"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      if (await page.locator('[data-settings-cat="storage"]').isVisible()) {
        await page.locator('[data-settings-cat="storage"]').click();
        await page.waitForTimeout(120);
      }
      const mobileButton = page.locator(".settings-panel.on .settings-help-btn").first();
      const mobileRect = await mobileButton.boundingBox();
      const contentInfo = await page.evaluate(() => {
        const content = document.querySelector("#settings-dialog .settings-content");
        const button = document.querySelector("#settings-dialog .settings-panel.on .settings-help-btn");
        return {
          overflow: content.scrollWidth - content.clientWidth,
          buttonRight: button.getBoundingClientRect().right,
          width: innerWidth,
        };
      });
      assert(mobileRect.height >= 44, `mobile help button touch height ${mobileRect.height}px`);
      assert(contentInfo.overflow <= 1, `settings content overflows 390 by ${contentInfo.overflow}px`);
      assert(contentInfo.buttonRight <= contentInfo.width + 1,
        `mobile help button overflows: ${contentInfo.buttonRight}/${contentInfo.width}`);
      await mobileButton.click();
      const mobilePop = await page.locator("#settings-help-popover").boundingBox();
      assert(
        mobilePop.x >= 0 && mobilePop.x + mobilePop.width <= 390 + 1 &&
          mobilePop.y >= 0 && mobilePop.y + mobilePop.height <= 844 + 1,
        `mobile help popover escapes the viewport: ${JSON.stringify(mobilePop)}`
      );
      await page.keyboard.press("Escape");
      assert(await page.locator("#settings-help-popover").isHidden(), "mobile Escape did not close help popover");
      await page.evaluate(() => {
        document.querySelector("#settings-dialog").hidden = true;
        document.querySelector("#settings-shell").classList.remove("cat-open");
      });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(100);
    });
    await runStep("material tokens cover dark/light/high-contrast and settings groups categories", async () => {
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      const groups = await page.evaluate(() =>
        [...document.querySelectorAll("#settings-nav-list .settings-nav-group")].map((group) =>
          [...group.querySelectorAll("[data-settings-cat]")].map((button) => button.dataset.settingsCat)));
      assert(
        groups.length === 3 &&
          groups[0].join(",") === "appearance,editor,author" &&
          groups[1].join(",") === "sync,storage" &&
          groups[2].join(",") === "about",
        `settings nav groups mismatch: ${JSON.stringify(groups)}`
      );
      const tokenNames = [
        "--material-float-bg", "--material-float-strong-bg", "--material-float-edge",
        "--shadow-float", "--shadow-menu", "--shadow-settings-card", "--shadow-settings-dialog",
      ];
      const readTokens = () => page.evaluate((names) => {
        const cs = getComputedStyle(document.documentElement);
        return Object.fromEntries(names.map((name) => [name, cs.getPropertyValue(name).trim()]));
      }, tokenNames);
      const previous = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
      const helpButton = page.locator(".settings-panel.on .settings-help-btn").first();
      await helpButton.click();
      const surfaces = {};
      for (const theme of ["dark", "light", "hc"]) {
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        await page.waitForTimeout(50);
        surfaces[theme] = await page.evaluate(() => {
          const card = getComputedStyle(document.querySelector(".settings-panel.on .settings-group")).backgroundColor;
          const pop = getComputedStyle(document.querySelector("#settings-help-popover"));
          return {
            card,
            pop: pop.backgroundColor,
            edge: pop.borderTopColor,
            blur: pop.backdropFilter || pop.webkitBackdropFilter,
            tokens: Object.fromEntries(
              [
                "--material-float-bg", "--material-float-strong-bg", "--material-float-edge",
                "--shadow-float", "--shadow-menu", "--shadow-settings-card", "--shadow-settings-dialog",
              ].map((name) => [
                name,
                getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
              ])
            ),
          };
        });
        const s = surfaces[theme];
        assert(s.card.startsWith("rgb("), `${theme}: settings cards must stay solid, got ${s.card}`);
        assert(s.pop.startsWith("rgba("), `${theme}: floating popover must use translucent material, got ${s.pop}`);
        assert(s.blur.includes("blur("), `${theme}: floating popover lost backdrop blur: ${s.blur}`);
        assert(s.edge !== "rgba(0, 0, 0, 0)" && s.edge !== "transparent", `${theme}: floating edge missing`);
        for (const [name, value] of Object.entries(s.tokens)) assert(value, `${theme}: token missing ${name}`);
        const layers = (value) => (value.match(/rgba?\(/g) || []).length;
        for (const name of ["--shadow-float", "--shadow-menu", "--shadow-settings-dialog"]) {
          assert(layers(s.tokens[name]) >= 4, `${theme}: ${name} must be a layered shadow: ${s.tokens[name]}`);
        }
        assert(layers(s.tokens["--shadow-settings-card"]) >= 3,
          `${theme}: card shadow must be layered: ${s.tokens["--shadow-settings-card"]}`);
        assert(/-\d+px/.test(s.tokens["--shadow-menu"]) && /-\d+px/.test(s.tokens["--shadow-settings-dialog"]),
          `${theme}: ambient shadow layers must use a negative spread to avoid side haze`);
      }
      assert(
        surfaces.dark.pop !== surfaces.light.pop && surfaces.dark.edge !== surfaces.light.edge,
        `floating material must adapt to light/dark: ${JSON.stringify({ dark: surfaces.dark.pop, light: surfaces.light.pop })}`
      );
      assert(
        surfaces.dark.tokens["--shadow-float"] !== surfaces.light.tokens["--shadow-float"]
          && surfaces.dark.tokens["--shadow-settings-card"] !== surfaces.light.tokens["--shadow-settings-card"]
          && surfaces.dark.tokens["--shadow-settings-dialog"] !== surfaces.light.tokens["--shadow-settings-dialog"],
        "light theme must not inherit dark shadows for floats, cards or the settings dialog"
      );
      assert(
        surfaces.hc.tokens["--material-float-strong-bg"] !== surfaces.dark.tokens["--material-float-strong-bg"]
          && surfaces.hc.tokens["--shadow-menu"] !== surfaces.dark.tokens["--shadow-menu"],
        "hc material and shadow tokens did not change"
      );
      await page.keyboard.press("Escape");
      await page.evaluate((theme) => {
        if (theme === null) document.documentElement.removeAttribute("data-theme");
        else document.documentElement.dataset.theme = theme;
      }, previous);
      await page.waitForTimeout(60);
      await page.evaluate(() => { document.querySelector("#settings-dialog").hidden = true; });
    });
    await runStep("mobile settings subpage switches fade and back keeps the outgoing page", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => window.__openSettings("appearance"));
      await page.waitForSelector("#settings-dialog:not([hidden])");
      // The narrow-screen back button is hidden (the capsule navigates), so the
      // handler is driven directly.
      await page.evaluate(() => document.querySelector("#settings-back").click());
      await page.waitForTimeout(360);
      const root = await page.evaluate(() => ({
        catOpen: document.querySelector("#settings-shell").classList.contains("cat-open"),
        navInert: document.querySelector(".settings-nav").inert,
      }));
      assert(!root.catOpen && !root.navInert, `settings root not restored: ${JSON.stringify(root)}`);

      // Root -> subpage keeps the 320ms push without stacking the panel fade.
      await page.locator('#settings-dialog [data-settings-cat="sync"]').click();
      const pushed = await page.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const panel = document.querySelector(".settings-panel.on");
        const content = document.querySelector(".settings-content");
        return {
          panel: panel?.dataset.settingsPanel,
          swap: shell.classList.contains("settings-swap"),
          name: panel ? getComputedStyle(panel).animationName : null,
          transition: getComputedStyle(content).transitionDuration,
        };
      });
      assert(pushed.panel === "sync" && !pushed.swap && pushed.name === "none",
        `root -> subpage should only push: ${JSON.stringify(pushed)}`);
      assert(pushed.transition.includes("0.32s"), `push transition missing: ${pushed.transition}`);
      await page.waitForTimeout(360);

      // Back keeps the source panel while it slides out, then focuses it.
      await page.evaluate(() => document.querySelector("#settings-back").click());
      const leaving = await page.evaluate(() => ({
        catOpen: document.querySelector("#settings-shell").classList.contains("cat-open"),
        panel: document.querySelector(".settings-panel.on")?.dataset.settingsPanel,
        swap: document.querySelector("#settings-shell").classList.contains("settings-swap"),
      }));
      assert(!leaving.catOpen && leaving.panel === "sync" && !leaving.swap,
        `back flashed another panel while sliding out: ${JSON.stringify(leaving)}`);
      await page.waitForTimeout(80);
      const focusCat = await page.evaluate(() =>
        document.activeElement?.dataset?.settingsCat || document.activeElement?.id);
      assert(focusCat === "sync", `back focus did not return to the source category: ${focusCat}`);
      await page.waitForTimeout(300);

      // Subpage -> subpage (appearance -> theme editor -> cancel) crossfades.
      await page.locator('#settings-dialog [data-settings-cat="appearance"]').click();
      await page.waitForTimeout(360);
      await page.locator("#theme-new").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="theme-editor"]')?.classList.contains("on"));
      const swapIn = await page.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const panel = document.querySelector(".settings-panel.on");
        const cs = panel ? getComputedStyle(panel) : null;
        return {
          panel: panel?.dataset.settingsPanel,
          swap: shell.classList.contains("settings-swap"),
          name: cs?.animationName,
          duration: cs?.animationDuration,
        };
      });
      assert(swapIn.panel === "theme-editor" && swapIn.swap && swapIn.name === "overlay-rise-in"
          && swapIn.duration.includes("0.15s"), `editor swap entry mismatch: ${JSON.stringify(swapIn)}`);
      await page.locator("#te-cancel").click();
      await page.waitForFunction(() => document.querySelector('[data-settings-panel="appearance"]')?.classList.contains("on"));
      const swapBack = await page.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        const panel = document.querySelector(".settings-panel.on");
        const cs = panel ? getComputedStyle(panel) : null;
        return {
          panel: panel?.dataset.settingsPanel,
          swap: shell.classList.contains("settings-swap"),
          name: cs?.animationName,
          duration: cs?.animationDuration,
        };
      });
      assert(swapBack.panel === "appearance" && swapBack.swap && swapBack.name === "overlay-rise-in"
          && swapBack.duration.includes("0.15s"), `editor cancel swap mismatch: ${JSON.stringify(swapBack)}`);

      await page.emulateMedia({ reducedMotion: "reduce" });
      try {
        const reduced = await page.evaluate(() => {
          const shell = document.querySelector("#settings-shell");
          shell.classList.remove("settings-swap");
          void shell.offsetWidth;
          shell.classList.add("settings-swap");
          const panel = document.querySelector(".settings-panel.on");
          const cs = getComputedStyle(panel);
          return { name: cs.animationName, duration: parseFloat(cs.animationDuration) };
        });
        assert(reduced.name === "overlay-rise-in" && reduced.duration <= 0.001,
          `reduced-motion settings swap: ${JSON.stringify(reduced)}`);
      } finally {
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }
      await page.evaluate(() => { document.querySelector("#settings-dialog").hidden = true; });
      await page.setViewportSize({ width: 1280, height: 800 });
    });
    await runStep("all settings categories render across themes and viewports", async () => {
      const cats = [
        ["appearance", "外观"], ["editor", "编辑"], ["author", "作者"],
        ["sync", "同步 · 私有仓库"], ["storage", "导入与存储"], ["about", "关于"],
      ];
      const previousTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
      for (const vp of [{ w: 1280, h: 800, mobile: false }, { w: 390, h: 844, mobile: true }]) {
        await page.setViewportSize({ width: vp.w, height: vp.h });
        for (const theme of ["dark", "light", "hc"]) {
          await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
          for (const [cat, label] of cats) {
            await page.evaluate((name) => window.__openSettings(name), cat);
            await page.waitForSelector("#settings-dialog:not([hidden])");
            await page.evaluate(() => Promise.all(
              document.getAnimations().map((a) => a.finished.catch(() => {}))
            ));
            const info = await page.evaluate(() => {
              const panel = document.querySelector(".settings-panel.on");
              const content = document.querySelector(".settings-content");
              const cs = getComputedStyle(document.documentElement);
              return {
                cat: panel?.dataset.settingsPanel,
                title: document.querySelector("#settings-title")?.textContent?.trim(),
                chars: (panel?.textContent || "").trim().length,
                overflow: content.scrollWidth - content.clientWidth,
                cardShadow: cs.getPropertyValue("--shadow-settings-card").trim(),
              };
            });
            assert(info.cat === cat, `${theme}/${vp.w}: opened ${cat}, panel ${info.cat}`);
            if (vp.mobile) assert(info.title === label, `${theme}/390: ${cat} title ${info.title}`);
            else assert(info.title === "设置", `${theme}/1280: ${cat} desktop title ${info.title}`);
            assert(info.chars > 0, `${theme}/${vp.w}: ${cat} panel empty`);
            assert(info.overflow <= 1, `${theme}/${vp.w}: ${cat} overflows by ${info.overflow}`);
            assert(info.cardShadow.includes("rgba("), `${theme}/${vp.w}: ${cat} card shadow missing`);
            await page.evaluate(() => { document.querySelector("#settings-dialog").hidden = true; });
          }
        }
      }
      await page.evaluate((value) => {
        if (value === null) document.documentElement.removeAttribute("data-theme");
        else document.documentElement.dataset.theme = value;
      }, previousTheme);
      await page.evaluate(() => {
        const shell = document.querySelector("#settings-shell");
        if (shell) shell.classList.remove("cat-open", "settings-swap");
        const dialog = document.querySelector("#settings-dialog");
        if (dialog) dialog.hidden = true;
      });
      await page.setViewportSize({ width: 1280, height: 800 });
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
    await runStep("a settings import ends on the settings page it started on", async () => {
      await newCanvas(page, 16, 16, "settings-import-source");
      await saveNow(page);
      const bytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      const file = path.join(os.tmpdir(), `px-settings-import-${process.pid}-${Date.now()}.pxproj`);
      writeFileSync(file, Buffer.from(bytes));
      const before = await page.evaluate(() => window.__pt.docs().length);
      try {
        await page.evaluate(() => window.__openSettings("storage"));
        await page.locator("#settings-import").click();
        await page.locator("#import-choose-file").click();
        await page.setInputFiles("#file-input", file);
        await page.waitForFunction(
          (count) => window.__pt.docs().length > count,
          before,
          { timeout: 15000 }
        );
        // The import must not drop the user into the editor.
        await page.waitForSelector("#settings-dialog:not([hidden])", { timeout: 10000 });
        const panel = await page.evaluate(
          () => document.querySelector("[data-settings-panel].on")?.dataset.settingsPanel
        );
        assert(panel === "storage", `the import ended on the ${panel} panel instead of the import page`);
        assert(
          (await page.evaluate(() => window.__pt.docs().length)) > before,
          "the imported project was not opened"
        );
      } finally {
        rmSync(file, { force: true });
        await closeSettings(page);
      }
    });
    await runStep("the library sync previews the first sync and uploads every project after confirming", async () => {
      await newCanvas(page, 16, 16, "library-sync-one");
      await saveNow(page);
      await newCanvas(page, 16, 16, "library-sync-two");
      await saveNow(page);
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      const requests = [];
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        requests.push({ method: request.method(), url: request.url() });
        const headers = { "access-control-allow-origin": "*" };
        if (request.method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers,
            body: JSON.stringify([]),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers,
          body: JSON.stringify({ sha: `lib-sha-${requests.length}` }),
        });
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#sync-all").click();
        await page.waitForSelector("#sync-preview:not([hidden])", { timeout: 15000 });
        const rows = await page.locator("#sync-preview-list li").count();
        assert(rows >= 2, `the first sync preview listed ${rows} rows`);
        assert(
          requests.filter((entry) => entry.method !== "GET").length === 0,
          "the first sync wrote to the remote before the user confirmed"
        );
        await page.locator("#sync-preview-confirm").click();
        await page.waitForFunction(
          () => document.querySelector("#sync-preview").hidden,
          undefined,
          { timeout: 20000 }
        );
        const uploads = requests.filter((entry) => entry.method !== "GET");
        assert(uploads.length >= 2, `the confirmed sync uploaded ${uploads.length} projects`);
        await page.waitForFunction(
          () => /已同步/.test(document.querySelector("#sync-library-status")?.textContent || ""),
          undefined,
          { timeout: 15000 }
        );
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
    await runStep("the library sync refreshes the visible project gallery", async () => {
      // A project that only exists on the remote: keep its bytes, drop the
      // local record, then let the sync import it again.
      await newCanvas(page, 16, 16, "gallery-remote-only");
      await saveNow(page);
      const remoteId = await page.evaluate(() => window.__pt.session().project_id());
      const remoteBytes = await page.evaluate(() => Array.from(window.__pt.session().to_bytes()));
      // Keep a live document, then drop the local record of the first one so
      // the sync can import it as a new project.
      await newCanvas(page, 16, 16, "gallery-keep-alive");
      await saveNow(page);
      await page.locator("#btn-home").click();
      await page.waitForSelector("#projects-list .project-item", { timeout: 10000 });
      const moreProjects = page.locator("#projects-more");
      if (await moreProjects.isVisible()) await moreProjects.click();
      const card = page.locator(`.project-item[data-id="${remoteId}"]`);
      await card.locator(".project-menu-btn").click();
      await card.locator(".project-action").filter({ hasText: "删除" }).click();
      await page.waitForSelector("#project-action-dialog:not([hidden])", { timeout: 10000 });
      await page.locator("#project-action-ok").click();
      await page.waitForFunction(
        (id) => ![...document.querySelectorAll(".project-item")].some((item) => item.dataset.id === id),
        remoteId,
        { timeout: 10000 }
      );
      // The gallery only shows the first four projects; an imported project
      // would land in the collapsed part and stay invisible. Expand it so
      // the refresh has something visible to prove.
      const expanded = await page.evaluate(
        () => document.querySelector("#projects-list")?.classList.contains("expanded")
      );
      if (!expanded) {
        const moreButton = page.locator("#projects-more");
        if (await moreButton.isVisible()) await moreButton.click();
      }
      // Phone layout: Home stays on screen behind the settings dialog.
      await page.setViewportSize({ width: 390, height: 844 });
      const remoteBase64 = Buffer.from(remoteBytes).toString("base64");
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const headers = { "access-control-allow-origin": "*" };
        const isDir = /\/contents\/projects(\?|$)/.test(request.url());
        if (request.method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers,
            body: JSON.stringify(
              isDir
                ? [{ type: "file", name: `${remoteId}.pxproj`, sha: "remote-sha-1", size: remoteBytes.length }]
                : { content: remoteBase64, sha: "remote-sha-1", size: remoteBytes.length }
            ),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers,
          body: JSON.stringify({ sha: "remote-sha-1" }),
        });
      });
      try {
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#sync-all").click();
        await page.waitForSelector("#sync-preview:not([hidden])", { timeout: 15000 });
        await page.locator("#sync-preview-confirm").click();
        await page.waitForFunction(
          () => document.querySelector("#sync-preview").hidden,
          undefined,
          { timeout: 20000 }
        );
        // The gallery behind the settings must show the imported project
        // without reopening Home.
        await page.waitForFunction(
          (id) => [...document.querySelectorAll("#projects-list .project-item")].some(
            (item) => item.dataset.id === id && item.getClientRects().length > 0
          ),
          remoteId,
          { timeout: 15000 }
        );
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
        await page.setViewportSize({ width: 1280, height: 800 });
      }
    });
    await runStep("a push that does not land tells the user the change stayed local", async () => {
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const headers = { "access-control-allow-origin": "*" };
        if (request.method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers,
            body: JSON.stringify([]),
          });
          return;
        }
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          headers,
          body: JSON.stringify({ message: "conflict" }),
        });
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await closeSettings(page);
        // Home may still be open behind the editor; close it so the canvas
        // is clickable again.
        await page.evaluate(() => {
          const dialog = document.querySelector("#projects-dialog");
          if (dialog) dialog.hidden = true;
        });
        await newCanvas(page, 16, 16, "push-notice");
        await saveNow(page);
        // The push is debounced and rate limited, so the notice can take
        // up to the minimum push interval to appear.
        await page.waitForFunction(
          () => /未上云/.test(document.querySelector("#toast")?.textContent || ""),
          undefined,
          { timeout: 45000 }
        );
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
    await runStep("the settings page can switch the sync backend to GitHub", async () => {
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      const requests = [];
      const routePattern = "**/api.github.com/repos/owner/repo/contents/**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        requests.push({ method: request.method(), url: request.url() });
        const headers = {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "*",
        };
        if (request.method() === "GET") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers,
            body: JSON.stringify([]),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers,
          body: JSON.stringify({ content: { sha: "gh-sha-1" } }),
        });
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-provider").selectOption("github");
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("gh-token");
        await page.locator("#sync-save").click();
        const backend = await page.evaluate(() => {
          const raw = JSON.parse(localStorage.getItem("pixeltool:sync:v2:state") || "{}");
          return raw.activeBackendId || null;
        });
        assert(backend === "github:owner/repo", `the active backend is ${backend}`);
        await page.locator("#sync-all").click();
        await page.waitForSelector("#sync-preview:not([hidden])", { timeout: 15000 });
        await page.locator("#sync-preview-confirm").click();
        await page.waitForFunction(
          () => document.querySelector("#sync-preview").hidden,
          undefined,
          { timeout: 20000 }
        );
        const writes = requests.filter((entry) => entry.method !== "GET");
        assert(writes.length >= 1, "the GitHub backend wrote no project");
        assert(
          writes.every((entry) => entry.url.includes("/contents/projects/")),
          "the GitHub write did not use the projects/ directory"
        );
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
    await runStep("closing a background tab with unsaved edits saves that tab first", async () => {
      const readRecord = (recordId) => page.evaluate((id) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("projects", "readonly");
          const get = tx.objectStore("projects").get(id);
          tx.oncomplete = () => {
            db.close();
            resolve(get.result ? { bytes: Array.from(get.result.bytes), updatedAt: get.result.updatedAt } : null);
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), recordId);
      await page.evaluate(() => localStorage.removeItem("pixeltool:sync:v2:secrets"));
      await newCanvas(page, 16, 16, "bg-close-unsaved");
      await openTool(page, "pencil");
      await saveNow(page);
      const before = await page.evaluate(() => ({
        projectId: window.__pt.session().project_id(),
        docId: window.__pt.activeDocId(),
      }));
      const beforeRec = await readRecord(before.projectId);
      // Paint one pixel and open a new tab in the same task: the autosave
      // timer (300 ms) has not fired yet, so the old tab stays dirty in the
      // background with an unsaved stroke.
      await page.evaluate(() => {
        const view = document.querySelector("#view");
        const r = window.__pt.canvasRect();
        const box = view.getBoundingClientRect();
        const zoom = window.__pt.ui.zoom;
        const px = box.left + r.x + (3 + 0.5) * zoom;
        const py = box.top + r.y + (3 + 0.5) * zoom;
        const send = (type) => view.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 31,
          pointerType: "pen",
          isPrimary: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: px,
          clientY: py,
        }));
        send("pointerdown");
        send("pointerup");
        document.querySelector("#doc-new-tab").click();
      });
      await page.waitForFunction(
        (id) => window.__pt.docs().length === 2 && window.__pt.activeDocId() !== id,
        before.docId,
        { timeout: 10000 }
      );
      const docs = await page.evaluate(() => window.__pt.docs());
      const dirtyBackground = docs.find((doc) => doc.id === before.docId);
      assert(dirtyBackground && dirtyBackground.dirty === true, `background tab was not left dirty: ${JSON.stringify(docs)}`);
      // Work and save in the new active tab so it becomes the last-opened project.
      await clickCanvasPixel(page, 4, 4);
      await saveNow(page);
      const projectB = await page.evaluate(() => ({
        projectId: window.__pt.session().project_id(),
        last: localStorage.getItem("pixeltool:last"),
      }));
      assert(projectB.projectId && projectB.projectId !== before.projectId, "new tab reused the background project id");
      assert(projectB.last === projectB.projectId, `last-opened project was ${projectB.last}, expected ${projectB.projectId}`);
      // Close the dirty background tab: it must save its own document first.
      await page.locator("#doc-tab-list .doc-tab").nth(0).locator(".doc-tab-close").click();
      await page.waitForFunction(() => window.__pt.docs().length === 1, undefined, { timeout: 10000 });
      const afterRec = await readRecord(before.projectId);
      assert(afterRec, "background project record disappeared");
      assert(afterRec.bytes.join(",") !== beforeRec.bytes.join(","), "closing the background tab dropped its unsaved stroke");
      assert(afterRec.updatedAt !== beforeRec.updatedAt, "background record timestamp did not change");
      const after = await page.evaluate(() => ({
        activeProjectId: window.__pt.session().project_id(),
        last: localStorage.getItem("pixeltool:last"),
      }));
      assert(after.activeProjectId === projectB.projectId, "closing a background tab switched the active document");
      assert(after.last === projectB.projectId, `background save moved the last-opened project to ${after.last}`);
    });
    await runStep("the library sync leaves a project open in a background tab untouched and reports it", async () => {
      const readRecord = (recordId) => page.evaluate((id) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("projects", "readonly");
          const get = tx.objectStore("projects").get(id);
          tx.oncomplete = () => {
            db.close();
            resolve(get.result ? { bytes: Array.from(get.result.bytes), updatedAt: get.result.updatedAt } : null);
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), recordId);
      const readBaseline = (id) => page.evaluate((projectId) => {
        const raw = JSON.parse(localStorage.getItem("pixeltool:sync:v2:state") || "{}");
        const backend = raw.backends?.[raw.activeBackendId];
        return backend?.baselines?.[projectId] || null;
      }, id);
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      await newCanvas(page, 16, 16, "bg-pull");
      await openTool(page, "pencil");
      await saveNow(page);
      const projectId = await page.evaluate(() => window.__pt.session().project_id());
      const docId = await page.evaluate(() => window.__pt.activeDocId());
      const v1 = await readRecord(projectId);
      await clickCanvasPixel(page, 2, 2);
      await saveNow(page);
      const v2 = await readRecord(projectId);
      assert(v2.bytes.join(",") !== v1.bytes.join(","), "the second save did not change the stored project");
      // Put the first version back into the local record, then reload so the
      // open document matches it; v2 is what the mocked cloud will serve.
      await page.evaluate(({ id, prev }) => new Promise((resolve, reject) => {
        const req = indexedDB.open("pixeltool");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("projects", "readwrite");
          const store = tx.objectStore("projects");
          const get = store.get(id);
          get.onsuccess = () => {
            const rec = get.result;
            rec.bytes = new Uint8Array(prev.bytes);
            rec.updatedAt = prev.updatedAt;
            store.put(rec);
          };
          tx.oncomplete = () => {
            db.close();
            resolve(true);
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      }), { id: projectId, prev: v1 });
      await page.reload();
      await waitSession(page);
      let shaSeq = 0;
      const cloud = new Map();
      const routePattern = "**/api/v5/repos/owner/repo/contents/projects**";
      await page.route(routePattern, async (route) => {
        const request = route.request();
        const headers = { "access-control-allow-origin": "*" };
        const url = new URL(request.url());
        const keyOf = () => decodeURIComponent(url.pathname.split("/").pop()).replace(/\.pxproj$/, "");
        if (request.method() === "GET") {
          if (/\/contents\/projects\/?$/.test(url.pathname)) {
            const listing = [...cloud.entries()].map(([key, file]) => ({
              type: "file",
              name: `${key}.pxproj`,
              sha: file.sha,
              size: file.size,
            }));
            await route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify(listing) });
            return;
          }
          const file = cloud.get(keyOf());
          if (!file) {
            await route.fulfill({ status: 404, contentType: "application/json", headers, body: JSON.stringify({ message: "not found" }) });
            return;
          }
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers,
            body: JSON.stringify({ content: file.content, sha: file.sha, size: file.size }),
          });
          return;
        }
        const payload = JSON.parse(request.postData() || "{}");
        const key = keyOf();
        const current = cloud.get(key);
        if (request.method() === "POST" && current) {
          await route.fulfill({ status: 409, contentType: "application/json", headers, body: JSON.stringify({ message: "exists" }) });
          return;
        }
        if (request.method() === "PUT" && (!current || (payload.sha && current.sha !== payload.sha))) {
          await route.fulfill({ status: 409, contentType: "application/json", headers, body: JSON.stringify({ message: "conflict" }) });
          return;
        }
        const bytes = Buffer.from(payload.content || "", "base64");
        const sha = `mock-sha-${(shaSeq += 1)}`;
        cloud.set(key, { content: payload.content || "", sha, size: bytes.length });
        await route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify({ sha }) });
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-repo").fill("owner/repo");
        await page.locator("#sync-token").fill("token");
        await page.locator("#sync-save").click();
        await page.locator("#sync-all").click();
        await page.waitForSelector("#sync-preview:not([hidden])", { timeout: 15000 });
        await page.locator("#sync-preview-confirm").click();
        await page.waitForFunction(
          () => document.querySelector("#sync-preview").hidden,
          undefined,
          { timeout: 30000 }
        );
        await page.waitForFunction(
          () => /已同步/.test(document.querySelector("#sync-library-status")?.textContent || ""),
          undefined,
          { timeout: 15000 }
        );
        await closeSettings(page);
        const baselineBefore = await readBaseline(projectId);
        assert(baselineBefore && baselineBefore.remoteSha, "first sync recorded no baseline for the project");
        assert(
          cloud.get(projectId) && cloud.get(projectId).sha === baselineBefore.remoteSha,
          "the mocked cloud does not match the recorded baseline"
        );
        // The cloud moves to v2 while the project is open in a background tab.
        cloud.set(projectId, {
          content: Buffer.from(v2.bytes).toString("base64"),
          sha: "mock-sha-remote-v2",
          size: v2.bytes.length,
        });
        await page.locator("#doc-new-tab").click();
        await page.waitForFunction(
          (id) => window.__pt.docs().length === 2 && window.__pt.activeDocId() !== id,
          docId,
          { timeout: 10000 }
        );
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-all").click();
        await page.waitForFunction(
          () => /在后台标签打开/.test(document.querySelector("#toast")?.textContent || ""),
          undefined,
          { timeout: 15000 }
        );
        const toastText = await page.locator("#toast").textContent();
        assert(/跳过 1/.test(toastText || ""), `background skip toast was ${toastText}`);
        const recordAfterSkip = await readRecord(projectId);
        assert(
          recordAfterSkip.bytes.join(",") === v1.bytes.join(","),
          "library sync overwrote the record of a project open in a background tab"
        );
        const baselineAfterSkip = await readBaseline(projectId);
        assert(
          baselineAfterSkip && baselineAfterSkip.remoteSha === baselineBefore.remoteSha,
          "baseline moved while the pull was only deferred"
        );
        await closeSettings(page);
        await page.locator("#doc-tab-list .doc-tab").filter({ hasText: "bg-pull" }).locator(".doc-tab-close").click();
        await page.waitForFunction(
          (id) => window.__pt.docs().length === 1 && window.__pt.activeDocId() !== id,
          docId,
          { timeout: 10000 }
        );
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-all").click();
        await page.waitForFunction(
          () => /拉取 1/.test(document.querySelector("#toast")?.textContent || ""),
          undefined,
          { timeout: 15000 }
        );
        const recordAfterPull = await readRecord(projectId);
        assert(
          recordAfterPull.bytes.join(",") === v2.bytes.join(","),
          "closing the background tab did not let the next sync pull the cloud version"
        );
        const baselineAfterPull = await readBaseline(projectId);
        assert(
          baselineAfterPull && baselineAfterPull.remoteSha === "mock-sha-remote-v2",
          `baseline after pull was ${baselineAfterPull && baselineAfterPull.remoteSha}`
        );
      } finally {
        await page.unroute(routePattern);
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
    await runStep("the sync settings never echo a saved token and reuse it when saved blank", async () => {
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        await page.locator("#sync-repo").fill("owner/token-echo");
        await page.locator("#sync-token").fill("e2e-saved-token-123");
        await page.locator("#sync-save").click();
        const afterSave = await page.evaluate(() => ({
          value: document.querySelector("#sync-token").value,
          placeholder: document.querySelector("#sync-token").placeholder,
          secrets: localStorage.getItem("pixeltool:sync:v2:secrets") || "",
        }));
        assert(afterSave.value === "", `token input still holds the saved secret: ${afterSave.value}`);
        assert(afterSave.placeholder.includes("已保存"), `placeholder after save was ${afterSave.placeholder}`);
        assert(afterSave.secrets.includes("e2e-saved-token-123"), "the saved secret was not stored");
        await closeSettings(page);

        await page.evaluate(() => window.__openSettings("sync"));
        const reopened = await page.evaluate(() => ({
          value: document.querySelector("#sync-token").value,
          placeholder: document.querySelector("#sync-token").placeholder,
          repo: document.querySelector("#sync-repo").value,
        }));
        assert(reopened.value === "", `reopening settings echoed the stored token: ${reopened.value}`);
        assert(reopened.placeholder.includes("已保存"), `reopened placeholder was ${reopened.placeholder}`);
        assert(reopened.repo === "owner/token-echo", `reopened repo was ${reopened.repo}`);

        // Saving blank keeps the stored token for the same backend.
        await page.locator("#sync-save").click();
        await page.waitForTimeout(150);
        const kept = await page.evaluate(() => ({
          secrets: localStorage.getItem("pixeltool:sync:v2:secrets") || "",
          state: localStorage.getItem("pixeltool:sync:v2:state") || "",
        }));
        assert(kept.secrets.includes("e2e-saved-token-123"), "saving blank dropped the stored token");
        assert(kept.state.includes("owner/token-echo"), "saving blank lost the backend config");

        // A different repo with a blank token must be rejected, not silently bind.
        await page.locator("#sync-repo").fill("owner/other-repo");
        await page.locator("#sync-save").click();
        await page.waitForTimeout(150);
        const rejected = await page.evaluate(() => localStorage.getItem("pixeltool:sync:v2:state") || "");
        assert(!rejected.includes("owner/other-repo"), "a new repo saved without a token");
      } finally {
        await page.evaluate(() => {
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
    await runStep("the sync settings expose WebDAV fields only in the shell and never echo saved credentials", async () => {
      await page.evaluate(() => {
        localStorage.removeItem("pixeltool:sync:v2:state");
        localStorage.removeItem("pixeltool:sync:v2:secrets");
      });
      try {
        await page.evaluate(() => window.__openSettings("sync"));
        const browserGate = await page.evaluate(() => {
          const option = document.querySelector('#sync-provider option[value="webdav"]');
          return { disabled: Boolean(option?.disabled), hidden: Boolean(option?.hidden) };
        });
        assert(browserGate.disabled && browserGate.hidden,
          "Web/PWA settings still offer the WebDAV provider");
        await closeSettings(page);
        // Simulate the Tauri shell capability so the desktop/Android-only
        // WebDAV path stays covered without changing the browser default.
        await page.evaluate(() => {
          window.__TAURI__ = { core: { invoke: async () => ({}) } };
          window.__openSettings("sync");
        });
        await page.locator("#sync-provider").selectOption("webdav");
        assert(await page.locator("#sync-username-row").isVisible(), "WebDAV username field is hidden");
        assert(await page.locator("#sync-password-row").isVisible(), "WebDAV password field is hidden");
        assert(!(await page.locator("#sync-token-row").isVisible()), "token field is still visible for WebDAV");
        const labels = await page.evaluate(() => ({
          repo: document.querySelector("#sync-repo-label").textContent,
          placeholder: document.querySelector("#sync-repo").placeholder,
        }));
        assert(labels.repo === "WebDAV 地址", `repo label was ${labels.repo}`);
        assert(labels.placeholder.startsWith("https://"), `repo placeholder was ${labels.placeholder}`);
        await page.locator("#sync-repo").fill("https://dav.example.com/files/alice/");
        await page.locator("#sync-username").fill("alice-e2e");
        await page.locator("#sync-password").fill("dav-secret-123");
        await page.locator("#sync-save").click();
        const afterSave = await page.evaluate(() => ({
          user: document.querySelector("#sync-username").value,
          userPlaceholder: document.querySelector("#sync-username").placeholder,
          pass: document.querySelector("#sync-password").value,
          passPlaceholder: document.querySelector("#sync-password").placeholder,
          secrets: localStorage.getItem("pixeltool:sync:v2:secrets") || "",
          state: localStorage.getItem("pixeltool:sync:v2:state") || "",
        }));
        assert(afterSave.user === "", `username input still holds the saved value: ${afterSave.user}`);
        assert(afterSave.pass === "", `password input still holds the saved secret: ${afterSave.pass}`);
        assert(afterSave.userPlaceholder.includes("已保存"), `username placeholder was ${afterSave.userPlaceholder}`);
        assert(afterSave.passPlaceholder.includes("已保存"), `password placeholder was ${afterSave.passPlaceholder}`);
        assert(afterSave.secrets.includes("alice-e2e") && afterSave.secrets.includes("dav-secret-123"),
          "WebDAV credentials were not stored");
        assert(afterSave.state.includes("webdav:https://dav.example.com/files/alice"), "WebDAV backend id was not normalized");
        assert(!afterSave.state.includes("dav-secret-123"), "the password leaked into sync state");

        await closeSettings(page);
        await page.evaluate(() => window.__openSettings("sync"));
        const reopened = await page.evaluate(() => ({
          provider: document.querySelector("#sync-provider").value,
          repo: document.querySelector("#sync-repo").value,
          user: document.querySelector("#sync-username").value,
          userPlaceholder: document.querySelector("#sync-username").placeholder,
          pass: document.querySelector("#sync-password").value,
          passPlaceholder: document.querySelector("#sync-password").placeholder,
        }));
        assert(reopened.provider === "webdav", `reopened provider was ${reopened.provider}`);
        assert(reopened.repo === "https://dav.example.com/files/alice", `reopened repo was ${reopened.repo}`);
        assert(reopened.user === "" && reopened.pass === "", "reopening settings echoed stored WebDAV credentials");
        assert(reopened.userPlaceholder.includes("已保存") && reopened.passPlaceholder.includes("已保存"),
          "reopened WebDAV placeholders did not report saved credentials");

        await page.locator("#sync-save").click();
        await page.waitForTimeout(150);
        const kept = await page.evaluate(() => localStorage.getItem("pixeltool:sync:v2:secrets") || "");
        assert(kept.includes("alice-e2e") && kept.includes("dav-secret-123"),
          "saving blank WebDAV fields dropped the stored credentials");
      } finally {
        await page.evaluate(() => {
          delete window.__TAURI__;
          localStorage.removeItem("pixeltool:sync:v2:state");
          localStorage.removeItem("pixeltool:sync:v2:secrets");
        });
        await closeSettings(page);
      }
    });
}
