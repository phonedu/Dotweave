#!/usr/bin/env node
// Guard the UI token boundary.
//
// Values live in src/web/tokens.css. Component/screen CSS may only consume
// them: a raw border-radius or colour literal is how the old 14-radius pile
// came back. Transparent/currentColor and 0/50% are structural, not values.
import { readFileSync } from 'node:fs';

const FILES = ['src/web/base.css', 'src/web/components.css', 'src/web/screens.css'];
const errors = [];

for (const file of FILES) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const where = `${file}:${index + 1}`;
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
console.log('ui-raw ok (radii/colours come from tokens.css)');
