import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexRouter, startBackend, startProxy } from '../dist/index.js';
import { WebSocket } from 'ws';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test(
  'real Codex TUI switches conversations, handles a large catalog, and restores terminal modes',
  { skip: !process.env.CODEX_BINARY || process.platform === 'win32', timeout: 100_000 },
  async () => {
    const { stdout } = await promisify(execFile)(
      process.env.PYTHON ?? 'python3',
      [
        fileURLToPath(new URL('./tui_check.py', import.meta.url)),
        process.execPath,
        process.env.CODEX_BINARY,
      ],
      { timeout: 95_000, maxBuffer: 1024 * 1024 },
    );
    const results = JSON.parse(stdout);
    assert.equal(results.length, 4);
    assert.equal(results[3].renames, 2);
    assert.equal(new Set(results[2].resumed_ids).size, 2);
    for (const result of results) {
      assert.ok(result.catalog_bytes > 16 * 1024 * 1024);
      assert.equal(result.model_turns, 0);
      assert.equal(result.terminal_restored, true);
    }
  },
);

test(
  'real Codex app-server initializes through the adapter transport without inference',
  { skip: !process.env.CODEX_BINARY, timeout: 20_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'sloppy-codex-native-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = directory;
    const server = startBackend(process.env.CODEX_BINARY, []);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    const child = server.child;
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    });
    const proxy = await startProxy(
      await server.ready,
      server.token,
      (write) => {
        const router = new CodexRouter(write);
        return {
          fromClient: (value) => router.fromClient(value),
          fromServer: (value) => router.fromServer(value),
          close: () => router.close(),
        };
      },
      (error) => {
        throw error;
      },
    );
    t.after(() => proxy.close());
    const ws = new WebSocket(proxy.endpoint, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    t.after(() => ws.terminate());
    await once(ws, 'open');
    const results = new Map();
    ws.on('message', (data) => {
      const value = JSON.parse(data);
      if (value.id !== undefined) results.set(value.id, value);
    });
    const wait = async (id) => {
      for (let n = 0; n < 500; n++) {
        if (results.has(id)) return results.get(id);
        assert.equal(child.exitCode, null);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Codex response timed out');
    };
    ws.send(
      JSON.stringify({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'sloppy_codex_test', version: '0.1.0' }, capabilities: null },
      }),
    );
    const initialized = await wait(1);
    assert.ok(initialized.result, JSON.stringify(initialized));
    ws.send(JSON.stringify({ method: 'initialized' }));
    ws.send(JSON.stringify({ id: 2, method: 'thread/loaded/list', params: {} }));
    const listed = await wait(2);
    assert.ok(Array.isArray(listed.result?.data), JSON.stringify(listed));
  },
);
