#!/usr/bin/env node
// Browser acceptance entry: starts the static app, wires one Playwright page and
// runs the domain scenario modules in order. Harness lives in scripts/e2e/.
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import * as harness from "./e2e/harness.mjs";
import * as coreEditor from "./e2e/core-editor.mjs";
import * as selectionTools from "./e2e/selection-tools.mjs";
import * as homeProjects from "./e2e/home-projects.mjs";
import * as timelineAnimation from "./e2e/timeline-animation.mjs";
import * as layers from "./e2e/layers.mjs";
import * as interactionGuards from "./e2e/interaction-guards.mjs";
import * as toolsSettings from "./e2e/tools-settings.mjs";
import * as themesBackgrounds from "./e2e/themes-backgrounds.mjs";
import * as canvasTools from "./e2e/canvas-tools.mjs";
import * as metadataPerformance from "./e2e/metadata-performance.mjs";

const { WEB, serve, assert, passed } = harness;

async function main() {
  if (!existsSync(path.join(WEB, "pkg/pixel_wasm.js"))) {
    throw new Error("web/pkg missing: run npm run build:web first");
  }
  const server = await serve();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  // E2E_CHANNEL=msedge runs the same checks in the installed Edge .
  const browser = await chromium.launch(
    process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {}
  );
  const context = await browser.newContext({
    acceptDownloads: true,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  const pageErrors = [];
  // Theme repository requests are mocked; default mode aborts quickly so other
  // steps never touch the real GitHub raw host.
  const repoMock = {
    mode: "fail",
    requests: [],
    index: null,
    themes: {},
    preview: null,
    delayMs: 0,
  };
  const externalRequests = [];
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith(base)) {
      await route.continue();
      return;
    }
    const prefix = "https://raw.githubusercontent.com/phonedu/Dotweave-themes/main/";
    if (!url.startsWith(prefix)) {
      externalRequests.push(url);
      await route.abort();
      return;
    }
    const path = url.slice(prefix.length);
    repoMock.requests.push(path);
    try {
      if (repoMock.delayMs) await new Promise((resolve) => setTimeout(resolve, repoMock.delayMs));
      if (repoMock.mode !== "ok") {
        await route.abort();
        return;
      }
      if (path === "index.json") {
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(repoMock.index) });
        return;
      }
      if (Object.prototype.hasOwnProperty.call(repoMock.themes, path)) {
        const entry = repoMock.themes[path];
        await route.fulfill({
          status: entry.status || 200,
          contentType: "application/json",
          body: typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body),
        });
        return;
      }
      if (path.endsWith("/preview.png")) {
        await route.fulfill({ status: 200, contentType: "image/png", body: repoMock.preview });
        return;
      }
      await route.abort();
    } catch {
      // The page may close while a background preview request is in flight.
    }
  });
  page.on("pageerror", (error) => {
    pageErrors.push(String(error));
    console.error("pageerror:", error.stack || String(error));
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error("console:", message.text());
  });

  const ctx = {
    page, browser, context, base, repoMock, externalRequests, pageErrors,
    projectPath: undefined, exportedHash: undefined, pngPath: undefined,
  };

  try {
    await coreEditor.run(ctx);
    await selectionTools.run(ctx);
    await homeProjects.run(ctx);
    await timelineAnimation.run(ctx);
    await layers.run(ctx);
    await interactionGuards.run(ctx);
    await toolsSettings.run(ctx);
    await themesBackgrounds.run(ctx);
    await canvasTools.run(ctx);
    await metadataPerformance.run(ctx);

    assert(externalRequests.length === 0, `unexpected external requests: ${externalRequests.join(" | ")}`);
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join(" | ")}`);
  } finally {
    await context.close();
    await browser.close();
    server.close();
  }

  console.log(`
${passed.length} browser checks passed`);
}

main().catch((error) => {
  console.error(`e2e failed: ${error.message}`);
  process.exit(1);
});
