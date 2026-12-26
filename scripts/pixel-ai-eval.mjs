#!/usr/bin/env node
// Offline 30-case evaluation for the local Pixweft MCP server.
// Spawns the real pixel-ai binary and drives it over HTTP /mcp only.

import { spawn } from 'node:child_process';
import process from 'node:process';

const TOKEN = 'eval-token-0123456789abcdef';
const PAIR = 'evalpair1234';
const ROOT = new URL('..', import.meta.url);
const BIN =
  process.env.PIXWEFT_AI_BIN ||
  new URL(
    `src/target/debug/pixel-ai${process.platform === 'win32' ? '.exe' : ''}`,
    ROOT,
  ).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed');
}

function assertEqual(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message || 'values differ'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertRect(actual, expected, message) {
  assert(actual && typeof actual === 'object', `${message || 'rect'} missing`);
  for (const key of ['x', 'y', 'width', 'height']) {
    assertEqual(actual[key], expected[key], `${message || 'rect'}.${key}`);
  }
}

function assertColor(actual, expected, message) {
  assert(actual && typeof actual === 'object', `${message || 'color'} missing`);
  for (const key of ['r', 'g', 'b', 'a']) {
    assertEqual(actual[key], expected[key], `${message || 'color'}.${key}`);
  }
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      BIN,
      ['--port', '0', '--token', TOKEN, '--pair-code', PAIR],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`pixel-ai startup timed out; stderr: ${stderr}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const newline = stdout.indexOf('\n');
      if (newline >= 0 && !settled) {
        settled = true;
        clearTimeout(timer);
        try {
          const startup = JSON.parse(stdout.slice(0, newline).replace(/^\uFEFF/, ''));
          resolve({ child, startup });
        } catch (error) {
          child.kill();
          reject(new Error(`bad startup JSON: ${error.message}`));
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`pixel-ai exited early with code ${code}; stderr: ${stderr}`));
    });
  });
}

let nextId = 1;

function makeClient(startup) {
  const url = startup.url;
  async function post(body, extraHeaders = {}) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${startup.token}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: response.status, json, text };
  }
  async function rpc(method, params = {}) {
    const response = await post({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params,
    });
    assertEqual(response.status, 200, `HTTP status for ${method}`);
    assert(!response.json.error, `${method} JSON-RPC error: ${response.text}`);
    return response.json.result;
  }
  async function tool(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    const textItem = result.content.find((item) => item.type === 'text');
    assert(textItem, `${name} returned no text content`);
    let payload;
    try {
      payload = JSON.parse(textItem.text);
    } catch (error) {
      throw new Error(`${name} returned non-JSON text: ${error.message}`);
    }
    return { isError: result.isError === true, payload, raw: result };
  }
  return { post, rpc, tool };
}

async function main() {
  const { child, startup } = await startServer();
  let exitCode = 0;
  try {
    assertEqual(startup.host, '127.0.0.1', 'loopback host');
    assertEqual(startup.url, `http://127.0.0.1:${startup.port}/mcp`, 'startup url');
    assertEqual(startup.tools, 25, 'tool count');
    const client = makeClient(startup);
    const { post, rpc, tool } = client;

    const init = await post(
      {
        jsonrpc: '2.0',
        id: nextId++,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'pixel-ai-eval', version: '0.1.0' },
        },
      },
      { 'X-Pixweft-Confirm': PAIR },
    );
    assertEqual(init.status, 200, 'initialize status');
    assert(!init.json.error, `initialize error: ${init.text}`);
    assertEqual(init.json.result.protocolVersion, '2025-06-18', 'protocolVersion');
    await post({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    async function fresh(width = 24, height = 24, name = 'eval') {
      const args = { width, height, name };
      let result = await tool('document.create', args);
      if (result.isError) {
        const code = result.payload?.error?.code;
        if (code !== 'confirmation_required') {
          throw new Error(`fresh document.create failed: ${JSON.stringify(result.payload)}`);
        }
        const token = result.payload.error.confirmationToken;
        result = await tool('document.create', { ...args, confirm: token });
      }
      assert(!result.isError, `fresh document.create failed: ${JSON.stringify(result.payload)}`);
      assertEqual(result.payload.ok, true, 'fresh ok');
      return result.payload;
    }
    async function inspect() {
      const result = await tool('document.inspect', {});
      assert(!result.isError, `inspect failed: ${JSON.stringify(result.payload)}`);
      return result.payload;
    }
    async function diff(args = {}) {
      const result = await tool('document.diff', args);
      assert(!result.isError, `diff failed: ${JSON.stringify(result.payload)}`);
      return result.payload;
    }
    function pngSignature(base64) {
      const bytes = Buffer.from(base64, 'base64');
      return bytes.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n';
    }
    const PNG_B64_PREFIX = 'iVBORw0KGgo';

    const cases = [];
    const toolCase = (name, run) => cases.push([name, run]);

    toolCase('01 protocol.ping', async () => {
      assertEqual(await rpc('ping', {}), {}, 'ping result');
    });

    toolCase('02 tools.list exposes 25 tools', async () => {
        const listed = await rpc('tools/list', {});
        const tools = listed.tools;
        assertEqual(tools.length, 25, 'tools length');
        const names = new Set(tools.map((t) => t.name));
        for (const name of [
          'document.create', 'document.inspect', 'document.render', 'document.diff',
          'document.qa', 'document.export', 'transaction.apply', 'history.undo',
          'history.redo', 'selection.mask', 'layer.add', 'layer.update',
          'layer.remove', 'frame.add', 'frame.remove', 'frame.set_duration',
          'cel.set_pixels', 'cel.paint_pixels', 'cel.stroke', 'cel.fill_rect',
          'cel.flood_fill', 'cel.clear_rect', 'cel.move_selection',
          'palette.set', 'palette.replace',
        ]) {
          assert(names.has(name), `missing tool ${name}`);
        }
        assert(tools.every((t) => t.inputSchema?.type === 'object'), 'schema type');
    });

    cases.push([
      '03 document.create blank project',
      async () => {
        const created = await fresh(24, 20, 'eval-create');
        assertEqual(created.revision, 1, 'revision');
        assertEqual(created.dirty, false, 'dirty');
        assertEqual(created.document.canvas.width, 24, 'width');
        assertEqual(created.document.canvas.height, 20, 'height');
        assertEqual(created.document.name, 'eval-create', 'name');
      },
    ]);

    cases.push([
      '04 document.inspect reports document and history',
      async () => {
        await fresh();
        const info = await inspect();
        assertEqual(info.ok, true, 'ok');
        assertEqual(info.revision, 1, 'revision');
        assertEqual(info.dirty, false, 'dirty');
        assertEqual(info.document.layerCount, 1, 'layerCount');
        assertEqual(info.document.frameCount, 1, 'frameCount');
        assertEqual(info.document.celCount, 1, 'celCount');
        assertEqual(info.history.undo, 0, 'undo');
      },
    ]);

    cases.push([
      '05 document.qa matches CLI report shape',
      async () => {
        await fresh();
        const result = await tool('document.qa', {});
        assert(!result.isError, 'qa tool error');
        const qa = result.payload;
        assertEqual(qa.ok, true, 'qa ok');
        assertEqual(qa.path, 'mcp://session', 'qa path');
        assertEqual(
          qa.checks.map((c) => c.id),
          ['canvas', 'layers', 'frames', 'cels', 'tags', 'render'],
          'qa check ids',
        );
        assertEqual(qa.frameStats.length, 1, 'frameStats length');
        assertEqual(qa.frameStats[0].empty, true, 'blank frame empty');
      },
    ]);

    cases.push([
      '06 document.render returns PNG image content',
      async () => {
        await fresh();
        const painted = await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[4, 4]],
          color: { r: 255, g: 0, b: 0, a: 255 },
        });
        assert(!painted.isError, 'paint failed');
        const result = await tool('document.render', { frame: 0, scale: 1 });
        assert(!result.isError, 'render error');
        const image = result.raw.content.find((item) => item.type === 'image');
        assert(image && image.mimeType === 'image/png', 'image content');
        assert(Buffer.from(image.data, 'base64').subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n', 'png signature');
        assertEqual(result.payload.width, 24, 'render width');
        assertEqual(result.payload.height, 24, 'render height');
        assert(result.payload.bytes > 0, 'render bytes');
        assert(result.payload.pixelHash, 'pixelHash');
      },
    ]);

    cases.push([
      '07 document.export returns pngBase64 without writing files',
      async () => {
        await fresh();
        await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[2, 2]],
          color: { r: 0, g: 0, b: 255, a: 255 },
        });
        const result = await tool('document.export', { frame: 0, scale: 2 });
        assert(!result.isError, 'export error');
        assertEqual(result.payload.width, 48, 'export width');
        assertEqual(result.payload.height, 48, 'export height');
        assertEqual(result.payload.background, true, 'default background');
        assert(result.payload.pngBase64.startsWith(PNG_B64_PREFIX), 'png prefix');
        assert(pngSignature(result.payload.pngBase64), 'png signature');
      },
    ]);

    cases.push([
      '08 selection.mask rectangle',
      async () => {
        await fresh();
        const result = await tool('selection.mask', {
          kind: 'rect', x: 1, y: 2, width: 3, height: 2,
        });
        assert(!result.isError, 'selection error');
        assertEqual(result.payload.count, 6, 'rect count');
        assertEqual(result.payload.empty, false, 'rect empty');
        assertRect(result.payload.bounds, { x: 1, y: 2, width: 3, height: 2 }, 'bounds');
        assert(!('bits' in result.payload.mask), 'rect mask has no bits');
      },
    ]);

    cases.push([
      '09 selection.mask ellipse',
      async () => {
        await fresh();
        const result = await tool('selection.mask', {
          kind: 'ellipse', x: 0, y: 0, width: 5, height: 5,
        });
        assert(!result.isError, 'selection error');
        assert(result.payload.count > 0, 'ellipse count');
        assert(result.payload.mask.bits, 'ellipse bits');
      },
    ]);

    cases.push([
      '10 layer.add',
      async () => {
        await fresh();
        const result = await tool('layer.add', { id: 'L2', name: 'Ink', index: null });
        assert(!result.isError, `layer.add error: ${JSON.stringify(result.payload)}`);
        assertEqual(result.payload.ok, true, 'ok');
        const info = await inspect();
        assertEqual(info.document.layerCount, 2, 'layerCount');
        assertEqual(info.document.layers[1].id, 'L2', 'added layer id');
        assertEqual(info.document.layers[1].name, 'Ink', 'added layer name');
      },
    ]);

    cases.push([
      '11 layer.update',
      async () => {
        await fresh();
        await tool('layer.add', { id: 'L2', name: 'Ink', index: null });
        const result = await tool('layer.update', {
          id: 'L2', name: 'Ink2', visible: false, locked: true, opacity: 180,
        });
        assert(!result.isError, `layer.update error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        const layer = info.document.layers.find((item) => item.id === 'L2');
        assert(layer, 'L2 present');
        assertEqual(layer.name, 'Ink2', 'name');
        assertEqual(layer.visible, false, 'visible');
        assertEqual(layer.locked, true, 'locked');
        assertEqual(layer.opacity, 180, 'opacity');
      },
    ]);

    cases.push([
      '12 layer.remove',
      async () => {
        await fresh();
        await tool('layer.add', { id: 'L2', name: 'Ink', index: null });
        const result = await tool('layer.remove', { id: 'L2' });
        assert(!result.isError, `layer.remove error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertEqual(info.document.layerCount, 1, 'layerCount after remove');
        assertEqual(info.document.layers[0].id, 'L1', 'remaining layer');
      },
    ]);

    cases.push([
      '13 frame.add',
      async () => {
        await fresh();
        const result = await tool('frame.add', { id: 'F1', after: 'F0', duplicate: false });
        assert(!result.isError, `frame.add error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertEqual(info.document.frameCount, 2, 'frameCount');
        assertEqual(info.document.frames[1].id, 'F1', 'added frame');
        assertEqual(info.document.frames[1].durationMs, 100, 'default duration');
      },
    ]);

    cases.push([
      '14 frame.set_duration',
      async () => {
        await fresh();
        await tool('frame.add', { id: 'F1', after: 'F0', duplicate: false });
        const result = await tool('frame.set_duration', { id: 'F1', duration_ms: 250 });
        assert(!result.isError, `frame.set_duration error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertEqual(info.document.frames[1].durationMs, 250, 'duration');
      },
    ]);

    cases.push([
      '15 frame.remove',
      async () => {
        await fresh();
        await tool('frame.add', { id: 'F1', after: 'F0', duplicate: false });
        const result = await tool('frame.remove', { id: 'F1' });
        assert(!result.isError, `frame.remove error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertEqual(info.document.frameCount, 1, 'frameCount after remove');
      },
    ]);

    cases.push([
      '16 cel.set_pixels writes raw RGBA bytes',
      async () => {
        await fresh();
        const result = await tool('cel.set_pixels', {
          layer: 'L1', frame: 'F0',
          rect: { x: 2, y: 2, width: 2, height: 1 },
          pixels: [255, 0, 0, 255, 0, 255, 0, 255],
        });
        assert(!result.isError, `cel.set_pixels error: ${JSON.stringify(result.payload)}`);
        assertRect(result.payload.changed, { x: 2, y: 2, width: 2, height: 1 }, 'changed');
        assertEqual(result.payload.revision, 2, 'revision');
        const d = await diff();
        assertEqual(d.pixels.totalChangedPixels, 2, 'changed pixels');
      },
    ]);

    cases.push([
      '17 cel.paint_pixels and diff bounds',
      async () => {
        await fresh();
        const result = await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[5, 5]],
          color: { r: 255, g: 255, b: 0, a: 255 },
        });
        assert(!result.isError, `paint error: ${JSON.stringify(result.payload)}`);
        assertRect(result.payload.changed, { x: 5, y: 5, width: 1, height: 1 }, 'changed');
        const info = await inspect();
        assertEqual(info.dirty, true, 'dirty');
        assertEqual(info.history.undo, 1, 'undo steps');
        const d = await diff();
        assertEqual(d.pixels.comparable, true, 'comparable');
        assertEqual(d.pixels.totalChangedPixels, 1, 'changed pixels');
        assertRect(d.pixels.bounds, { x: 5, y: 5, width: 1, height: 1 }, 'diff bounds');
      },
    ]);

    cases.push([
      '18 cel.stroke brush expands footprint',
      async () => {
        await fresh();
        const result = await tool('cel.stroke', {
          layer: 'L1', frame: 'F0', points: [[4, 4]],
          color: { r: 0, g: 128, b: 255, a: 255 },
          brush: { size: 2, shape: 'square', opacity: 255, erase: false },
        });
        assert(!result.isError, `stroke error: ${JSON.stringify(result.payload)}`);
        assertRect(result.payload.changed, { x: 3, y: 3, width: 2, height: 2 }, 'stroke changed');
      },
    ]);

    cases.push([
      '19 cel.fill_rect fills canvas rectangle',
      async () => {
        await fresh();
        const result = await tool('cel.fill_rect', {
          layer: 'L1', frame: 'F0',
          rect: { x: 1, y: 1, width: 3, height: 2 },
          color: { r: 200, g: 10, b: 10, a: 255 },
        });
        assert(!result.isError, `fill_rect error: ${JSON.stringify(result.payload)}`);
        assertRect(result.payload.changed, { x: 1, y: 1, width: 3, height: 2 }, 'changed');
        const d = await diff();
        assertEqual(d.pixels.totalChangedPixels, 6, 'changed pixels');
      },
    ]);

    cases.push([
      '20 cel.flood_fill replaces contiguous region',
      async () => {
        await fresh();
        await tool('cel.fill_rect', {
          layer: 'L1', frame: 'F0',
          rect: { x: 1, y: 1, width: 3, height: 2 },
          color: { r: 200, g: 0, b: 0, a: 255 },
        });
        const result = await tool('cel.flood_fill', {
          layer: 'L1', frame: 'F0', x: 1, y: 1,
          color: { r: 0, g: 0, b: 200, a: 255 }, contiguous: true, tolerance: 0,
        });
        assert(!result.isError, `flood_fill error: ${JSON.stringify(result.payload)}`);
        const d = await diff();
        assertEqual(d.pixels.totalChangedPixels, 6, 'changed pixels');
        assertRect(d.pixels.bounds, { x: 1, y: 1, width: 3, height: 2 }, 'flood bounds');
      },
    ]);

    cases.push([
      '21 cel.clear_rect clears pixels',
      async () => {
        await fresh();
        await tool('cel.fill_rect', {
          layer: 'L1', frame: 'F0',
          rect: { x: 2, y: 2, width: 3, height: 2 },
          color: { r: 20, g: 200, b: 20, a: 255 },
        });
        const result = await tool('cel.clear_rect', {
          layer: 'L1', frame: 'F0',
          rect: { x: 2, y: 2, width: 3, height: 2 },
        });
        assert(!result.isError, `clear_rect error: ${JSON.stringify(result.payload)}`);
        const d = await diff();
        assertEqual(d.pixels.totalChangedPixels, 6, 'cleared pixels');
      },
    ]);

    cases.push([
      '22 cel.move_selection moves region',
      async () => {
        await fresh();
        await tool('cel.fill_rect', {
          layer: 'L1', frame: 'F0',
          rect: { x: 1, y: 1, width: 2, height: 2 },
          color: { r: 100, g: 100, b: 100, a: 255 },
        });
        const result = await tool('cel.move_selection', {
          layer: 'L1', frame: 'F0',
          rect: { x: 1, y: 1, width: 2, height: 2 }, dx: 2, dy: 1,
        });
        assert(!result.isError, `move_selection error: ${JSON.stringify(result.payload)}`);
        const d = await diff();
        assertEqual(d.pixels.totalChangedPixels, 8, 'moved pixels');
      },
    ]);

    cases.push([
      '23 palette.set updates one swatch',
      async () => {
        await fresh();
        const result = await tool('palette.set', {
          index: 0, color: { r: 10, g: 20, b: 30, a: 255 },
        });
        assert(!result.isError, `palette.set error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertColor(info.palette.colors[0], { r: 10, g: 20, b: 30, a: 255 }, 'palette color');
      },
    ]);

    cases.push([
      '24 palette.replace swaps palette',
      async () => {
        await fresh();
        const colors = [
          { r: 1, g: 2, b: 3, a: 255 },
          { r: 4, g: 5, b: 6, a: 255 },
        ];
        const result = await tool('palette.replace', { colors });
        assert(!result.isError, `palette.replace error: ${JSON.stringify(result.payload)}`);
        const info = await inspect();
        assertEqual(info.document.paletteColorCount, 2, 'palette count');
        assertEqual(info.palette.colors.length, 2, 'palette colors length');
        colors.forEach((expected, index) => {
          assertColor(info.palette.colors[index], expected, `palette colors[${index}]`);
        });
      },
    ]);

    cases.push([
      '25 transaction.apply batches atomically as one undo step',
      async () => {
        await fresh();
        const commands = [
          { id: 'layer.add', version: 1, params: { id: 'L2', name: 'Batch', index: null } },
          {
            id: 'cel.paint_pixels', version: 1,
            params: {
              layer: 'L2', frame: 'F0', points: [[0, 0]],
              color: { r: 255, g: 0, b: 255, a: 255 },
            },
          },
        ];
        const result = await tool('transaction.apply', { commands });
        assert(!result.isError, `apply error: ${JSON.stringify(result.payload)}`);
        assertEqual(result.payload.applied, 2, 'applied count');
        assertEqual(result.payload.revision, 2, 'revision');
        assertEqual(result.payload.history.undo, 1, 'one undo step');
        const info = await inspect();
        assertEqual(info.document.layerCount, 2, 'layerCount');
      },
    ]);

    cases.push([
      '26 history.undo restores exact created hash',
      async () => {
        const created = await fresh();
        await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[1, 1]],
          color: { r: 1, g: 2, b: 3, a: 255 },
        });
        const result = await tool('history.undo', {});
        assert(!result.isError, `undo error: ${JSON.stringify(result.payload)}`);
        assertEqual(result.payload.documentHash, created.documentHash, 'hash after undo');
        assertEqual(result.payload.dirty, false, 'dirty after undo');
        assertEqual(result.payload.history.undo, 0, 'undo empty');
      },
    ]);

    cases.push([
      '27 history.redo restores painted hash',
      async () => {
        await fresh();
        const painted = await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[6, 6]],
          color: { r: 9, g: 8, b: 7, a: 255 },
        });
        await tool('history.undo', {});
        const result = await tool('history.redo', {});
        assert(!result.isError, `redo error: ${JSON.stringify(result.payload)}`);
        assertEqual(result.payload.documentHash, painted.payload.documentHash, 'hash after redo');
        assertEqual(result.payload.dirty, true, 'dirty after redo');
      },
    ]);

    cases.push([
      '28 document.diff structural and pixel report',
      async () => {
        await fresh();
        await tool('layer.add', { id: 'L2', name: 'Diff', index: null });
        await tool('cel.paint_pixels', {
          layer: 'L2', frame: 'F0', points: [[7, 7]],
          color: { r: 50, g: 60, b: 70, a: 255 },
        });
        const d = await diff({ fromRevision: 2, toRevision: 3 });
        assertEqual(d.identical, false, 'identical');
        assertEqual(d.fromRevision, 2, 'fromRevision');
        assertEqual(d.toRevision, 3, 'toRevision');
        assertEqual(d.pixels.totalChangedPixels, 1, 'pixels changed');
        assertRect(d.pixels.bounds, { x: 7, y: 7, width: 1, height: 1 }, 'bounds');
        assertEqual(d.pixels.changedFrames[0].index, 0, 'frame index');
        assertEqual(d.layers.added.length, 0, 'no layer added between 2 and 3');
      },
    ]);

    cases.push([
      '29 document.qa after edits sees frames and pixels',
      async () => {
        await fresh();
        await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[0, 0]],
          color: { r: 255, g: 255, b: 255, a: 255 },
        });
        await tool('frame.add', { id: 'F1', after: 'F0', duplicate: false });
        const result = await tool('document.qa', {});
        assert(!result.isError, 'qa error');
        const qa = result.payload;
        assertEqual(qa.ok, true, 'qa ok');
        assertEqual(qa.frameStats.length, 2, 'frame stats');
        assertEqual(qa.frameStats[0].nonTransparentPixels, 1, 'frame0 pixels');
        assertEqual(qa.frameStats[1].empty, true, 'frame1 empty');
        assert(qa.warnings.some((w) => w.includes('frame 1')), 'empty frame warning');
      },
    ]);

    cases.push([
      '30 confirmation flow for overwrite and 9-command batch',
      async () => {
        await fresh();
        await tool('cel.paint_pixels', {
          layer: 'L1', frame: 'F0', points: [[0, 0]],
          color: { r: 1, g: 1, b: 1, a: 255 },
        });
        const replaceArgs = { width: 12, height: 12, name: 'replaced' };
        const first = await tool('document.create', replaceArgs);
        assert(first.isError, 'dirty create should require confirmation');
        assertEqual(first.payload.error.code, 'confirmation_required', 'confirm code');
        const token = first.payload.error.confirmationToken;
        assert(typeof token === 'string' && token.length >= 16, 'confirm token');
        const confirmed = await tool('document.create', { ...replaceArgs, confirm: token });
        assert(!confirmed.isError, `confirmed create failed: ${JSON.stringify(confirmed.payload)}`);
        assertEqual(confirmed.payload.dirty, false, 'clean after replace');
        assertEqual(confirmed.payload.document.canvas.width, 12, 'new width');

        const commands = Array.from({ length: 9 }, (_, index) => ({
          id: 'cel.paint_pixels',
          version: 1,
          params: {
            layer: 'L1', frame: 'F0', points: [[index, 0]],
            color: { r: 80, g: 90, b: 100, a: 255 },
          },
        }));
        const batchFirst = await tool('transaction.apply', { commands });
        assert(batchFirst.isError, '9-command batch should require confirmation');
        assertEqual(batchFirst.payload.error.code, 'confirmation_required', 'batch confirm');
        const batchToken = batchFirst.payload.error.confirmationToken;
        const batchConfirmed = await tool('transaction.apply', { commands, confirm: batchToken });
        assert(!batchConfirmed.isError, `batch confirm failed: ${JSON.stringify(batchConfirmed.payload)}`);
        assertEqual(batchConfirmed.payload.applied, 9, 'batch applied');
        assertEqual(batchConfirmed.payload.history.undo, 1, 'batch one undo');
      },
    ]);

    assertEqual(cases.length, 30, 'eval case count');
    let passed = 0;
    for (const [name, run] of cases) {
      try {
        await run();
        passed += 1;
        console.log(`PASS ${name}`);
      } catch (error) {
        console.log(`FAIL ${name}: ${error.message}`);
      }
    }
    const rate = passed / cases.length;
    console.log(`\npixel-ai eval: ${passed}/${cases.length} passed (${(rate * 100).toFixed(1)}%), threshold 80%`);
    if (rate < 0.8) {
      console.error('pixel-ai eval FAILED: pass rate below 80%');
      exitCode = 1;
    } else if (passed !== cases.length) {
      console.warn(`pixel-ai eval WARNING: ${cases.length - passed} case(s) failed; threshold met.`);
    }
  } catch (error) {
    console.error(`pixel-ai eval fatal: ${error.stack || error.message}`);
    exitCode = 1;
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(resolve, 1500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  process.exit(exitCode);
}

main();