#!/usr/bin/env node
// Guard the UI token boundary.
//
// Values live in src/web/tokens.css. Component/screen CSS may only consume
// them: a raw border-radius or colour literal is how the old 14-radius pile
// came back. Transparent/currentColor and 0/50% are structural, not values.
// Motion declarations must also use the motion/ease tokens and stay on
// transform/opacity/colour properties (never layout or blur).
import { readFileSync } from 'node:fs';

const FILES = ['src/web/base.css', 'src/web/components.css', 'src/web/screens.css'];
const errors = [];
const ALLOWED_TRANSITION = new Set(['background', 'background-color', 'color', 'opacity', 'transform', 'border-color', 'fill', 'stroke']);
const FORBIDDEN_MOTION = /(?:^|[^a-z-])(width|height|top|left|right|bottom|margin|padding|filter|backdrop-filter|box-shadow|font-size)(?:$|[^a-z-])/;

for (const file of FILES) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const css = lines.join('\n');
  for (const block of css.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?)\}\s*\}/g)) {
    for (const decl of block[1].matchAll(/([a-z-]+)\s*:/g)) {
      if (!['opacity', 'transform'].includes(decl[1])) {
        errors.push(`${file}: @keyframes may only animate opacity/transform (found ${decl[1]})`);
      }
    }
  }
  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
    const transition = /(?:^|[;\s{])transition:\s*([^;]+);/.exec(line);
    if (transition) {
      const value = transition[1].trim().replace(/\s*!important$/, '');
      if (value !== 'none') {
        for (const part of value.split(',')) {
          const trimmed = part.trim();
          const property = trimmed.split(/\s+/)[0];
          if (!ALLOWED_TRANSITION.has(property)) {
            errors.push(`${where}: transition animates disallowed property (${property})`);
          }
          if (!/var\(--motion-[\w-]+\)/.test(trimmed) || !/var\(--ease-[\w-]+\)/.test(trimmed)) {
            errors.push(`${where}: transition must use motion/ease tokens (${trimmed})`);
          }
          if (FORBIDDEN_MOTION.test(trimmed)) {
            errors.push(`${where}: transition uses layout/blur property (${trimmed})`);
          }
        }
      }
    }
    const animation = /(?:^|[;\s{])animation:\s*([^;]+);/.exec(line);
    if (animation) {
      const value = animation[1].trim().replace(/\s*!important$/, '');
      if (value !== 'none' && (!/var\(--motion-[\w-]+\)/.test(value) || !/var\(--ease-[\w-]+\)/.test(value))) {
        errors.push(`${where}: animation must use motion/ease tokens (${value})`);
      }
    }
    if (/^\s*transition-(duration|delay):/.test(line) && !line.includes('.01ms') && !line.includes('0ms')) {
      errors.push(`${where}: transition duration/delay literal outside reduced-motion guard (${line.trim()})`);
    }
    const radius = /border-radius:\s*([^;]+)/.exec(line);
    if (radius) {
      const value = radius[1].trim().replace(/\s*!important$/, "");
      if (!/^var\(--radius-[\w-]+\)$/.test(value) && value !== "0" && value !== "50%") {
        errors.push(`${where}: raw border-radius (${value})`);
      }
    }
    const hex = /#[0-9a-fA-F]{3,8}\b/.exec(line);
    if (hex) errors.push(`${where}: raw colour (${hex[0]})`);
    const rgb = /\brgba?\(/.exec(line);
    if (rgb) errors.push(`${where}: raw colour (${rgb[0]})`);
  });
}

if (errors.length) {
  for (const error of errors) console.error(`ui-raw: ${error}`);
  process.exit(1);
}
console.log('ui-raw ok (radii/colours from tokens.css; motion uses tokens on transform/opacity/colour)');
