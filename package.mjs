import { cp, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('./', import.meta.url);
const output = new URL('build/package/', root);

async function copy(source, destination) {
  // Refuse links rather than following files outside the distributable tree.
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = new URL(entry.name + (entry.isDirectory() ? '/' : ''), source);
    const to = new URL(entry.name + (entry.isDirectory() ? '/' : ''), destination);
    if (entry.isSymbolicLink())
      throw new Error(`Package contains a symlink: ${fileURLToPath(from)}`);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copy(from, to);
    } else if (entry.isFile()) {
      await cp(from, to);
    } else {
      throw new Error(`Package contains a non-regular file: ${fileURLToPath(from)}`);
    }
  }
}

if (process.argv[2] === 'clean') {
  await rm(new URL('build/', root), { recursive: true, force: true });
  await rm(new URL('dist/', root), { recursive: true, force: true });
} else {
  await rm(output, { recursive: true, force: true });
  await mkdir(new URL('dist/', output), { recursive: true });
  await copy(new URL('dist/', root), new URL('dist/', output));
  for (const name of ['plugin.json', 'package.json', 'README.md', 'LICENSE', 'AUTHORS']) {
    if (!(await lstat(new URL(name, root))).isFile()) {
      throw new Error(`Package input must be a regular file: ${name}`);
    }
    await cp(new URL(name, root), new URL(name, output), { dereference: false });
  }
  console.log(`Packaged Codex plugin: ${fileURLToPath(output)}`);
}
