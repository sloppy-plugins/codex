import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run make lock or npm run lock to refresh dependencies.');
const temporary = await mkdtemp(join(tmpdir(), 'sloppy-plugin-lock-'));
try {
  await copyFile(join(root, 'package.json'), join(temporary, 'package.json'));
  try {
    await copyFile(join(root, 'package-lock.json'), join(temporary, 'package-lock.json'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Existing node_modules can cause npm to omit optional packages for other platforms.
  execFileSync(
    process.execPath,
    [
      npm,
      'install',
      '--package-lock-only',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      ...process.argv.slice(2),
    ],
    { cwd: temporary, stdio: 'inherit' },
  );
  await copyFile(join(temporary, 'package-lock.json'), join(root, 'package-lock.json'));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
