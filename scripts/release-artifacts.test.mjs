import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'release-artifacts.mjs');
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const product = JSON.parse(
  readFileSync(path.join(root, 'src', 'crates', 'pixel-desktop', 'tauri.conf.json'), 'utf8')
).productName;
const versioned = [
  `_x64-setup.exe`,
  `_aarch64.dmg`,
  `_amd64.deb`,
  `_amd64.AppImage`,
  `_arm64.apk`,
];
const aliases = [
  `${product}-windows-x64-setup.exe`,
  `${product}-macos-arm64.dmg`,
  `${product}-linux-x64.deb`,
  `${product}-linux-x64.AppImage`,
  `${product}-android-arm64.apk`,
];

function tempDist() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dotweave-release-'));
  for (const [index, suffix] of versioned.entries()) {
    writeFileSync(path.join(dir, `${product}_${version}${suffix}`), `artifact-${index}`);
  }
  return dir;
}

const run = (args) => execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });

test('release alias normalization renames versioned builds and leaves only stable assets', () => {
  const dir = tempDist();
  try {
    run(['aliases', dir]);
    assert.deepEqual(readdirSync(dir).sort(), aliases.slice().sort());
    assert.equal(readdirSync(dir).some((name) => name.startsWith(`${product}_${version}_`)), false);
    run(['sums', dir]);
    const sums = readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/);
    assert.equal(sums.length, aliases.length);
    for (const line of sums) {
      const name = line.split('  ')[1];
      assert.ok(aliases.includes(name), `unexpected SHA256SUMS entry ${name}`);
      assert.equal(name.startsWith(`${product}_${version}_`), false);
    }
    run(['verify', dir]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release verification refuses versioned duplicate or unmapped artifacts', () => {
  const dir = tempDist();
  try {
    run(['aliases', dir]);
    run(['sums', dir]);
    writeFileSync(path.join(dir, `${product}_${version}_x64-setup.exe`), 'duplicate');
    const duplicate = spawnSync(process.execPath, [script, 'verify', dir], { cwd: root, encoding: 'utf8' });
    assert.notEqual(duplicate.status, 0, 'verify must reject an extra versioned duplicate');
    assert.match(duplicate.stderr, /stable alias names|not listed/);
    const sums = spawnSync(process.execPath, [script, 'sums', dir], { cwd: root, encoding: 'utf8' });
    assert.notEqual(sums.status, 0, 'sums must reject an unmapped artifact instead of publishing it');

    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [index, suffix] of versioned.entries()) {
      writeFileSync(path.join(dir, `${product}_${version}${suffix}`), `artifact-${index}`);
    }
    writeFileSync(path.join(dir, 'unexpected-tool.exe'), 'unknown');
    const aliasesRun = spawnSync(process.execPath, [script, 'aliases', dir], { cwd: root, encoding: 'utf8' });
    assert.notEqual(aliasesRun.status, 0, 'aliases must reject artifacts with no stable alias mapping');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
