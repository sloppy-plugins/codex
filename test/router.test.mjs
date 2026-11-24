import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexRouter, jsonLines, requestKey, serverArguments } from '../dist/index.js';

const request = (id = '1', threadId = 'thread') => ({
  method: 'item/commandExecution/requestApproval',
  id,
  params: { threadId, turnId: 'turn', itemId: 'item', command: 'git status' },
});
const resolved = (id = '1', threadId = 'thread') => ({
  method: 'serverRequest/resolved',
  params: { threadId, requestId: id },
});
function setup() {
  const writes = [],
    requests = [],
    completions = [];
  const router = new CodexRouter(async (value) => {
    writes.push(value);
  });
  router.on('request', (...args) => requests.push(args));
  router.on('resolved', (value) => completions.push(value));
  return { router, writes, requests, completions };
}
test('observing a request abstains; an explicit bubble response waits for native completion', async () => {
  const { router, writes, completions } = setup(),
    r = request();
  router.fromServer(r);
  router.fromServer(r);
  assert.deepEqual(writes, []);
  assert.deepEqual(await router.invoke(r, { decision: 'accept' }), { success: true });
  assert.equal(completions.length, 0);
  router.fromServer(resolved());
  assert.equal(completions.length, 1);
  assert.deepEqual(completions[0].response, { id: '1', result: { decision: 'accept' } });
});
test('native terminal and bubble arbitrate atomically; the losing response never reaches Codex', async () => {
  for (const terminalFirst of [true, false]) {
    const { router, writes } = setup(),
      r = request();
    router.fromServer(r);
    const terminal = { id: '1', result: { decision: 'decline' } };
    if (terminalFirst) {
      await router.fromClient(terminal);
      assert.equal((await router.invoke(r, { decision: 'accept' })).success, false);
    } else {
      await router.invoke(r, { decision: 'accept' });
      await router.fromClient(terminal);
    }
    assert.equal(writes.length, 1);
    assert.equal(writes[0].result.decision, terminalFirst ? 'decline' : 'accept');
  }
});
test('directional ID spaces and numeric IDs remain separate and completions are thread-scoped', async () => {
  const { router, writes, completions } = setup(),
    one = request(1),
    string = request('1');
  assert.notEqual(requestKey(1), requestKey('1'));
  router.fromServer(one);
  router.fromServer(string);
  await router.fromClient({ id: 1, method: 'thread/read', params: { threadId: 'thread' } });
  assert.equal((await router.invoke(one, { decision: 'accept' })).success, true);
  router.fromServer(resolved(1, 'another-thread'));
  assert.equal(completions.length, 0);
  router.fromServer(resolved(1));
  assert.equal(completions.length, 1);
  assert.equal((await router.invoke(string, { decision: 'decline' })).success, true);
  assert.equal(writes.length, 3);
});
test('native cancellation closes pending mirrors and old request objects cannot target reused IDs', async () => {
  const { router, completions } = setup(),
    r = request();
  router.fromServer(r);
  router.fromServer({
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } },
  });
  assert.match(completions[0].reason, /turn ended/);
  const fresh = request();
  router.fromServer(fresh);
  assert.equal((await router.invoke(r, { decision: 'accept' })).success, false);
  router.close();
  assert.equal((await router.invoke(fresh, { decision: 'accept' })).success, false);
});
test('file-change metadata stays associated with the exact thread and item', () => {
  const { router, requests } = setup();
  router.fromServer({
    method: 'item/started',
    params: {
      threadId: 'thread',
      item: { id: 'item', type: 'fileChange', changes: [{ path: '/x' }] },
    },
  });
  router.fromServer(request());
  assert.deepEqual(requests[0][1].changes, [{ path: '/x' }]);
  router.fromServer(request('other', 'other-thread'));
  assert.equal(requests[1][1], undefined);
});
test('JSONL framing preserves multiple/fragmented messages and rejects malformed RPC', () => {
  const values = [],
    receive = jsonLines((value) => values.push(value));
  receive('{"method":"initialized"}\n{"id":');
  receive('1,"result":{}}\n');
  assert.equal(values.length, 2);
  assert.throws(() => receive('[]\n'), /Invalid/);
});
test('launcher forwards server config and explains unsupported native modes', () => {
  assert.deepEqual(
    serverArguments(['-c', 'x="y"', '--enable', 'hooks', '--sandbox', 'read-only', 'hello']),
    ['-c', 'x="y"', '--enable', 'hooks'],
  );
  assert.throws(() => serverArguments(['--remote', 'ws://other']), /manages/);
  assert.throws(() => serverArguments(['--config']), /needs a value/);
  assert.throws(() => serverArguments(['--profile=work']), /does not support named profiles/);
  assert.throws(
    () => serverArguments(['--model', 'model', 'exec', 'hello']),
    /Use codex exec directly/,
  );
  assert.deepEqual(serverArguments(['resume', '--last']), []);
  assert.deepEqual(serverArguments(['--', '--remote']), []);
});
