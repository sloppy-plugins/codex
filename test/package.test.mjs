import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execute = promisify(execFile);

test('standalone packaging excludes development dependencies and replaces stale output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-package-'));
  try {
    await copyFile(new URL('../package.mjs', import.meta.url), join(directory, 'package.mjs'));
    const files = ['plugin.json', 'package.json', 'README.md', 'LICENSE', 'AUTHORS'];
    for (const file of files) {
      await copyFile(new URL(`../${file}`, import.meta.url), join(directory, file));
    }
    await mkdir(join(directory, 'dist'));
    await writeFile(join(directory, 'dist/launch.mjs'), 'console.log("bundled adapter");');
    await mkdir(join(directory, 'node_modules'));
    if (process.platform !== 'win32') {
      await symlink(process.execPath, join(directory, 'node_modules/local-runtime'));
    }
    const output = join(directory, 'build/package');
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'stale.js'), 'stale build');
    await execute(process.execPath, ['package.mjs'], { cwd: directory });
    assert.deepEqual((await readdir(output)).sort(), [...files, 'dist'].sort());
    assert.equal(
      await readFile(join(output, 'dist/launch.mjs'), 'utf8'),
      'console.log("bundled adapter");',
    );
    assert.equal(
      (await readdir(join(directory, 'node_modules'))).length,
      process.platform === 'win32' ? 0 : 1,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  'make selects the checkout version when several plugin versions are installed',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sloppy-version-selector-'));
    try {
      for (const file of ['Makefile', 'plugin.json']) {
        await copyFile(new URL(`../${file}`, import.meta.url), join(directory, file));
      }
      const cli = join(directory, 'fake-sloppy');
      const log = join(directory, 'calls.jsonl');
      await writeFile(
        cli,
        `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CALL_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
      );
      await chmod(cli, 0o755);
      await execute(
        'make',
        ['enable', 'disable', 'run', `SLOPPY=${cli}`, 'ARGS=--example "some value"'],
        {
          cwd: directory,
          env: { ...process.env, CALL_LOG: log },
        },
      );
      const manifest = JSON.parse(await readFile(join(directory, 'plugin.json'), 'utf8'));
      const selector = `${manifest.plugin.id}@${manifest.plugin.version}`;
      const calls = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(calls, [
        ['plugins', 'enable', selector],
        ['plugins', 'disable', selector],
        [selector, '--example', 'some value'],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
