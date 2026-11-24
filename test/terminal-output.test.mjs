import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { TerminalOutput } from '../dist/index.js';

async function filter(parts) {
  const output = new TerminalOutput('ws://127.0.0.1:4567/');
  let text = '';
  output.on('data', (part) => {
    text += part.toString();
  });
  for (const part of parts) output.write(part);
  output.end();
  await once(output, 'end');
  return text;
}
test('native exit footer becomes a usable Sloppy resume hint, across split escapes and UTF-8', async () => {
  const thread = '01a19999-f9cb-7091-91e7-5ff707056ca4';
  const input =
    '\x1b[?1049h\x1b[2JNative TUI ✓\r\n\x1b[?1049l\x1b[?25h' +
    'Disconnected from this task. Any running work continues.\r\n' +
    'To reconnect, run:\r\n' +
    `  codex --remote ws://127.0.0.1:4567/ --remote-auth-token-env SLOPPY_CODEX_PROXY_TOKEN resume ${thread}\r\n` +
    `Stop the current turn: run codex --remote ws://127.0.0.1:4567/ --remote-auth-token-env SLOPPY_CODEX_PROXY_TOKEN agents, select this task, and press x.\r\n` +
    'Token usage so far: total=5 087 087 input=4 084 863\r\n';
  const bytes = Buffer.from(input);
  const result = await filter([...bytes].map((byte) => Buffer.from([byte])));
  assert.equal(
    result,
    `\x1b[?1049h\x1b[2JNative TUI ✓\r\n\x1b[?1049l\x1b[?25hResume with: sloppy codex resume ${thread}\n`,
  );
});
test('drawing is immediate and native errors, unknown output and inline-mode messages are preserved', async () => {
  const output = new TerminalOutput('ws://127.0.0.1:4567/');
  let text = '';
  output.on('data', (part) => {
    text += part.toString();
  });
  output.write('\x1b[?1049h\x1b[2Jprompt without newline');
  assert.equal(text, '\x1b[?1049h\x1b[2Jprompt without newline');
  output.end();
  await once(output, 'end');
  const error = '\x1b[?1049lError: could not save the conversation\n';
  assert.equal(await filter([error]), error);
  const inline = 'Token usage: assistant quoting this text\n';
  assert.equal(await filter([inline]), inline);
  const large = '\x1b[?1049l' + 'x'.repeat(20000) + '\n';
  assert.equal(await filter([large]), large);
});
