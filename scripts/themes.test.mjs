import test from "node:test";
import assert from "node:assert/strict";
import {
  CORE_TOKENS,
  buildThemeVars,
  contrastFailures,
  contrastRows,
  resolveSystemTheme,
  themeDetailText,
  themeMetaText,
  validateTheme,
} from "../src/web/themes.js";

const COLORS = {
  "surface-desk": "#17171A",
  "surface-chrome": "#1C1C1E",
  "surface-panel": "#2C2C2E",
  "surface-menu": "#323236",
  "surface-status": "#1C1C1E",
  "text-primary": "#FFFFFF",
  "text-secondary": "#AEAEB2",
  "text-tertiary": "#9F9FA6",
  "text-disabled": "#8E8E93",
  "on-brand": "#FFFFFF",
  "line-hairline": "#FFFFFF1A",
  "line-soft": "#FFFFFF1F",
  focus: "#0A84FF",
  brand: "#0A84FF",
  "brand-fill": "#0071E3",
  "brand-text": "#7AB4FF",
  "status-success": "#30D158",
  "status-warning": "#FF9F0A",
  "status-danger": "#FF453A",
  "status-danger-fill": "#D70015",
  "status-danger-text": "#FF7A70",
  "status-info": "#7AB4FF",
  "state-hover": "#78788033",
  "state-active": "#7878804D",
  "state-selected": "#0A84FF29",
  "state-disabled": "#7878801F",
};

const theme = (extra = {}) => ({
  schemaVersion: 1,
  id: "test-theme",
  name: "测试主题",
  base: "dark",
  colors: { ...COLORS },
  options: {},
  ...extra,
});

test("system theme follows contrast/scheme and respects deleted hc", () => {
  assert.equal(resolveSystemTheme({ contrast: true, light: false, hcRemoved: false }), "hc");
  assert.equal(resolveSystemTheme({ contrast: true, light: true, hcRemoved: false }), "hc");
  assert.equal(resolveSystemTheme({ contrast: true, light: false, hcRemoved: true }), "dark");
  assert.equal(resolveSystemTheme({ contrast: true, light: true, hcRemoved: true }), "light");
  assert.equal(resolveSystemTheme({ contrast: false, light: true }), "light");
  assert.equal(resolveSystemTheme({ contrast: false, light: false }), "dark");
});

test("fixed theme mode list is system/dark/light", async () => {
  const { FIXED_THEME_MODES } = await import("../src/web/themes.js");
  assert.deepEqual(FIXED_THEME_MODES, ["system", "dark", "light"]);
});

test("contrast rows pass for a complete 26-token dark theme and fail on low contrast", () => {
  const valid = validateTheme(theme());
  assert.equal(Object.keys(valid.colors).length, CORE_TOKENS.length);
  assert.deepEqual(contrastFailures(valid), []);
  assert.equal(contrastRows(valid).length, 8);

  const low = theme();
  low.colors["surface-desk"] = "#777777";
  low.colors["surface-panel"] = "#888888";
  low.colors["text-primary"] = "#888888";
  const failed = contrastFailures(validateTheme(low));
  assert.ok(failed.some((row) => row.key === "primary"));

  const hc = theme({ base: "hc" });
  assert.equal(contrastRows(validateTheme(hc)).find((row) => row.key === "primary").min, 7);

  // Alpha foregrounds are composited over the button, matching the repo validator.
  const translucent = theme();
  translucent.colors["on-brand"] = "#FFFFFF80";
  assert.ok(contrastFailures(validateTheme(translucent)).some((row) => row.key === "button"));
});

test("metadata is validated and kept; missing metadata stays optional", () => {
  const local = validateTheme(theme());
  assert.equal(local.author, undefined);
  assert.equal(themeMetaText(local), "深色 · 本地自定义");

  const imported = validateTheme(theme({
    id: "retro-print",
    description: "复古印刷风格",
    author: { name: "Pixweft", url: "https://github.com/phonedu" },
    license: "MPL-2.0",
    version: "1.2.0",
    updatedAt: "2026-12-10",
    tags: ["retro", "warm"],
    "x-future": { keep: true },
  }));
  assert.equal(imported.author.name, "Pixweft");
  assert.equal(imported.license, "MPL-2.0");
  assert.equal(imported.version, "1.2.0");
  assert.equal(imported.updatedAt, "2026-12-10");
  assert.deepEqual(imported.tags, ["retro", "warm"]);
  assert.deepEqual(imported["x-future"], { keep: true });
  assert.equal(themeMetaText(imported), "深色 · Pixweft · v1.2.0");
  assert.match(themeDetailText(imported), /复古印刷风格/);
  assert.match(themeDetailText(imported), /标签：retro、warm/);
  assert.match(themeDetailText(imported), /许可：MPL-2.0/);
  assert.match(themeDetailText(imported), /更新：2026-12-10/);

  // Repository metadata without an explicit license defaults to MPL-2.0.
  const defaulted = validateTheme(theme({
    author: { name: "Pixweft" },
    version: "1.0.0",
    updatedAt: "2026-12-01",
  }));
  assert.equal(defaulted.license, "MPL-2.0");
});

test("invalid metadata, colors and schema are rejected", () => {
  assert.throws(() => validateTheme(theme({ description: "x".repeat(141) })), /140/);
  assert.throws(() => validateTheme(theme({ description: "   " })), /不能为空/);
  assert.throws(() => validateTheme(theme({ author: { url: "https://example.com" } })), /缺少名称/);
  assert.throws(() => validateTheme(theme({ author: { name: "A", url: "http://example.com" } })), /https/);
  assert.throws(() => validateTheme(theme({ author: { name: "A", url: 42 } })), /https/);
  assert.throws(() => validateTheme(theme({ author: { name: "A", url: "javascript:alert(1)" } })), /https/);
  assert.throws(() => validateTheme(theme({ version: "1.0" })), /语义化版本/);
  assert.throws(() => validateTheme(theme({ updatedAt: "2026-99-99" })), /更新时间/);
  assert.throws(() => validateTheme(theme({ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) })), /8/);
  assert.throws(() => validateTheme(theme({ tags: ["a", " a "] })), /重复/);
  assert.throws(() => validateTheme(theme({ tags: ["   "] })), /不能为空/);
  assert.throws(() => validateTheme(theme({ license: "" })), /SPDX/);
  assert.throws(() => validateTheme(theme({ schemaVersion: 2 })), /版本/);
  const missing = theme();
  delete missing.colors["text-primary"];
  assert.throws(() => validateTheme(missing), /text-primary/);
  const badColor = theme();
  badColor.colors["brand"] = "not-a-color";
  assert.throws(() => validateTheme(badColor), /brand/);
});

test("custom themes derive floating material tokens from semantic colours", () => {
  const vars = buildThemeVars({ base: "light", colors: COLORS, options: {} });
  assert.ok(vars["--material-float-bg"].startsWith("#") || vars["--material-float-bg"].startsWith("rgb"));
  assert.ok(vars["--material-float-strong-bg"].startsWith("#") || vars["--material-float-strong-bg"].startsWith("rgb"));
  assert.ok(vars["--material-float-edge"].startsWith("#") || vars["--material-float-edge"].startsWith("rgb"));
  assert.notEqual(vars["--material-float-bg"], vars["--material-float-strong-bg"]);
});

test("custom themes derive layered shadows for light/dark/hc and scale strength", () => {
  const layers = (value) => (value.match(/rgba?\(/g) || []).length;
  for (const base of ["light", "dark", "hc"]) {
    const soft = buildThemeVars({ base, colors: COLORS, options: { shadowStrength: 0.5 } });
    for (const name of ["--shadow-float", "--shadow-menu", "--shadow-settings-dialog"]) {
      assert.equal(layers(soft[name]), 4, `${base} ${name} must keep four layers`);
      assert.match(soft[name], /-\d+px/, `${base} ${name} needs a negative spread`);
    }
    assert.equal(layers(soft["--shadow-settings-card"]), 3, `${base} card shadow must keep three layers`);
    const strong = buildThemeVars({ base, colors: COLORS, options: { shadowStrength: 1 } });
    for (const name of ["--shadow-float", "--shadow-menu", "--shadow-settings-card", "--shadow-settings-dialog"]) {
      assert.equal(strong[name], undefined, `${base} ${name} at strength 1 uses the base theme token`);
    }
  }
  const light = buildThemeVars({ base: "light", colors: COLORS, options: { shadowStrength: 0.5 } });
  const dark = buildThemeVars({ base: "dark", colors: COLORS, options: { shadowStrength: 0.5 } });
  assert.notEqual(light["--shadow-settings-card"], dark["--shadow-settings-card"]);
  assert.notEqual(light["--shadow-settings-dialog"], dark["--shadow-settings-dialog"]);
});
