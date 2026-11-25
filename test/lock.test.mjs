import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execute = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sloppy-lock-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await copyFile(new URL('../lock.mjs', import.meta.url), join(root, 'lock.mjs'));
  const pkg = { name: 'lock-test', version: '1.2.3' };
  const lock = { ...pkg, lockfileVersion: 3, packages: { '': pkg } };
  await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify(lock));
  await mkdir(join(root, 'node_modules'));
  await writeFile(join(root, 'node_modules/local-marker'), 'keep this checkout');
  return { root, lock, npm: join(root, 'fake-npm.mjs') };
}

test('lock refresh resolves outside existing node_modules and preserves locked versions', async (t) => {
  const { root, lock, npm } = await fixture(t);
  await writeFile(
    npm,
    `
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
assert.notEqual(process.cwd(), dirname(fileURLToPath(import.meta.url)));
assert.equal(existsSync('node_modules'), false);
assert.deepEqual(process.argv.slice(2), ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/']);
const data = JSON.parse(readFileSync('package-lock.json', 'utf8'));
assert.equal(data.version, '1.2.3');
data.packages['node_modules/platform-optional'] = { version: '4.5.6', optional: true };
writeFileSync('package-lock.json', JSON.stringify(data));
`,
  );
  await execute(process.execPath, ['lock.mjs', '--registry=https://registry.npmjs.org/'], {
    cwd: root,
    env: { ...process.env, npm_execpath: npm },
  });
  const result = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(result.version, lock.version);
  assert.equal(result.packages['node_modules/platform-optional'].version, '4.5.6');
  assert.equal(
    await readFile(join(root, 'node_modules/local-marker'), 'utf8'),
    'keep this checkout',
  );
});

test('a failed refresh leaves the existing lockfile untouched', async (t) => {
  const { root, npm } = await fixture(t);
  const before = await readFile(join(root, 'package-lock.json'), 'utf8');
  await writeFile(npm, 'process.exit(23);');
  await assert.rejects(
    execute(process.execPath, ['lock.mjs'], {
      cwd: root,
      env: { ...process.env, npm_execpath: npm },
    }),
  );
  assert.equal(await readFile(join(root, 'package-lock.json'), 'utf8'), before);
});
