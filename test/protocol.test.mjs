import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonLines } from '../dist/index.js';

test('a complete 24 MiB catalog survives fragmented JSONL without changing its native frame', () => {
  const raw = JSON.stringify({
    id: 5,
    result: { marketplaces: [{ plugins: [{ description: 'x'.repeat(24 * 1024 * 1024) }] }] },
  });
  let calls = 0;
  const receive = jsonLines((value, frame) => {
    calls++;
    assert.equal(frame, raw);
    assert.equal(value.result.marketplaces[0].plugins[0].description.length, 24 * 1024 * 1024);
  });
  for (let offset = 0; offset < raw.length; offset += 64 * 1024)
    receive(raw.slice(offset, offset + 64 * 1024));
  receive('\n');
  assert.equal(calls, 1);
});
test('many complete frames in one chunk are bounded per frame, not by combined chunk size', () => {
  const messages = [];
  const receive = jsonLines((value) => messages.push(value), 64);
  receive(
    Array.from({ length: 100 }, (_, id) => JSON.stringify({ id, result: { text: 'small' } })).join(
      '\n',
    ) + '\n',
  );
  assert.equal(messages.length, 100);
});
test('unterminated and complete oversized frames are rejected; UTF-8 bytes count toward the budget', () => {
  const partial = jsonLines(() => {}, 32);
  partial('{"result":"');
  assert.throws(() => partial('é'.repeat(16)), /transport limit/);
  const complete = jsonLines(() => {}, 32);
  assert.throws(
    () => complete(JSON.stringify({ result: 'é'.repeat(16) }) + '\n'),
    /transport limit/,
  );
});
