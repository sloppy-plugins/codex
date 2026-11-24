import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { CodexRouter, startProxy } from '../dist/index.js';

test('authenticated picker connections keep independent RPC IDs and survive peer disconnects', async (t) => {
  const errors = [],
    received = [];
  const backend = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(backend, 'listening');
  t.after(() => {
    for (const ws of backend.clients) ws.terminate();
    backend.close();
  });
  let connections = 0,
    observersClosed = 0;
  backend.on('connection', (ws, request) => {
    assert.equal(request.headers.authorization, 'Bearer backend-secret');
    const owner = ++connections;
    ws.on('message', (data) => {
      const value = JSON.parse(data.toString());
      received.push(value);
      // Deliberate whitespace verifies native frames pass through unchanged.
      ws.send(`{ "id": ${JSON.stringify(value.id)}, "result": { "owner": ${owner} } }`);
    });
  });
  const proxy = await startProxy(
    `ws://127.0.0.1:${backend.address().port}`,
    'backend-secret',
    (write) => {
      const router = new CodexRouter(write);
      return {
        fromClient: (value) => router.fromClient(value),
        fromServer: (value) => router.fromServer(value),
        close() {
          observersClosed++;
          router.close();
        },
      };
    },
    (error) => errors.push(error),
  );
  t.after(() => proxy.close());
  for (const headers of [
    {},
    { authorization: 'Bearer wrong' },
    { authorization: `Bearer ${proxy.token}`, origin: 'https://example.test' },
  ]) {
    const ws = new WebSocket(proxy.endpoint, { headers });
    await assert.rejects(once(ws, 'open'), /403/);
  }
  async function connect() {
    const ws = new WebSocket(proxy.endpoint, {
      headers: { authorization: `Bearer ${proxy.token}` },
    });
    t.after(() => ws.terminate());
    await once(ws, 'open');
    return ws;
  }
  const main = await connect(),
    picker = await connect();
  const initialize = { id: 0, method: 'initialize', params: { clientInfo: { name: 'codex-tui' } } };
  async function request(ws, value) {
    const reply = once(ws, 'message');
    ws.send(JSON.stringify(value));
    return (await reply)[0].toString();
  }
  const replies = await Promise.all([request(main, initialize), request(picker, initialize)]);
  assert.deepEqual(replies, [
    '{ "id": 0, "result": { "owner": 1 } }',
    '{ "id": 0, "result": { "owner": 2 } }',
  ]);
  assert.deepEqual(received, [initialize, initialize]);
  picker.close();
  await once(picker, 'close');
  // A picker can be reopened, and its closure leaves the main stream intact.
  const nextPicker = await connect();
  assert.equal(JSON.parse(await request(nextPicker, initialize)).result.owner, 3);
  assert.equal(
    JSON.parse(await request(main, { id: 1, method: 'thread/resume', params: {} })).result.owner,
    1,
  );
  main.close();
  nextPicker.close();
  await Promise.all([once(main, 'close'), once(nextPicker, 'close')]);
  await proxy.close();
  assert.equal(observersClosed, 3);
  assert.deepEqual(errors, []);
});
