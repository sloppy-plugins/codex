import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexDiagnostics } from '../dist/index.js';

test('private diagnostics retain allowlisted codes without prompts, credentials, or raw errors', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-log-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'client-sessions', `${randomUUID()}.log`);
  const diagnostics = new CodexDiagnostics({ diagnosticFile: file });
  diagnostics.record(
    Object.assign(new Error('secret-prompt-token /private/file'), { code: 'EACCES' }),
  );
  diagnostics.record(Object.assign(new Error('Disconnected'), { code: 'service_unavailable' }));
  const text = await readFile(file, 'utf8'),
    records = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  assert.equal(records.length, 1);
  assert.equal(records[0].detail.code, 'EACCES');
  assert.doesNotMatch(text, /secret-prompt-token|\/private\/file|Disconnected/);
});
