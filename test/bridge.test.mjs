import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { CodexBridge, CodexRouter } from '../dist/index.js';

const tick = () => new Promise(setImmediate);
const request = (id = 'r1') => ({
  id,
  method: 'item/commandExecution/requestApproval',
  params: { threadId: 'thread', turnId: 'turn', itemId: 'item', command: 'git status' },
});
const resolved = (id = 'r1') => ({
  method: 'serverRequest/resolved',
  params: { threadId: 'thread', requestId: id },
});
class Session extends EventEmitter {
  online = true;
  items = new Map();
  acknowledgements = [];
  send(content) {
    const id = `bubble-${this.items.size + 1}`,
      item = { id, ...content, state: 'pending' };
    this.items.set(id, item);
    return Object.assign(new Promise(() => {}), { id, created: Promise.resolve(item) });
  }
  async acknowledge(id, status, message) {
    this.acknowledgements.push({ id, status, message });
    if (status === 'rejected') this.items.get(id).state = 'pending';
    return this.items.get(id);
  }
  async get(id) {
    return this.items.get(id);
  }
  async resolve(id, answer) {
    Object.assign(this.items.get(id), { state: 'resolved', resolution: { answer } });
  }
  async dismiss(id, reason) {
    Object.assign(this.items.get(id), { state: 'cancelled', cancellation: { reason } });
  }
  close() {
    this.online = false;
  }
  submit(answer, id = 'bubble-1') {
    const item = this.items.get(id);
    Object.assign(item, { state: 'submitted', resolution: { answer } });
    this.emit('notification', item);
  }
}
function attach(bridge, threadId = 'thread', turns = [{ id: 'turn', status: 'inProgress' }]) {
  const id = `resume-${threadId}`;
  bridge.observeClient({ id, method: 'thread/resume', params: { threadId } });
  bridge.notification({ id, result: { thread: { id: threadId, source: 'cli', turns } } });
}
function started(bridge, threadId, turnId, extra = {}) {
  bridge.observeClient({
    id: `start-${threadId}-${turnId}`,
    method: 'turn/start',
    params: { threadId },
  });
  broadcastStarted(bridge, threadId, turnId, extra);
}
function broadcastStarted(bridge, threadId, turnId, extra = {}) {
  bridge.notification({
    method: 'turn/started',
    params: { threadId, turn: { id: turnId, status: 'inProgress', ...extra } },
  });
}
function final(bridge, threadId, turnId, message = 'Finished') {
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: { type: 'agentMessage', phase: 'final_answer', text: message },
    },
  });
}
function completed(bridge, threadId, turnId, extra = {}) {
  bridge.notification({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', ...extra } },
  });
}
function setup(write, now = Date.now) {
  const calls = [],
    logs = [],
    session = new Session();
  const router = new CodexRouter(async (value) => {
    calls.push(value);
    await write?.(value);
  });
  const bridge = new CodexBridge(router, session, (error) => logs.push(error), now);
  attach(bridge);
  return { calls, logs, session, router, bridge };
}
test('only explicit submission invokes Codex; transport acceptance is not native completion', async () => {
  const { calls, session, router } = setup();
  router.fromServer(request());
  assert.equal(session.items.size, 1);
  assert.deepEqual(calls, []);
  session.submit({ selected_choice_ids: ['accept'] });
  await tick();
  assert.deepEqual(calls, [{ id: 'r1', result: { decision: 'accept' } }]);
  assert.equal(session.acknowledgements[0].status, 'accepted');
  assert.equal(session.items.get('bubble-1').state, 'submitted');
  router.fromServer(resolved());
  await tick();
  assert.equal(session.items.get('bubble-1').state, 'resolved');
});
test('terminal answers authoritatively resolve the mirror and a cleared request is cancelled', async () => {
  const { session, router } = setup();
  router.fromServer(request());
  await router.fromClient({ id: 'r1', result: { decision: 'decline' } });
  router.fromServer(resolved());
  await tick();
  assert.deepEqual(session.items.get('bubble-1').resolution.answer.value, { decision: 'decline' });
  router.fromServer(request('r2'));
  router.fromServer(resolved('r2'));
  await tick();
  assert.equal(session.items.get('bubble-2').state, 'cancelled');
});
test('native completion wins races with a late delivery acknowledgement', async () => {
  let finish;
  const { session, router } = setup(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  router.fromServer(request());
  session.submit({ selected_choice_ids: ['accept'] });
  router.fromServer(resolved());
  await tick();
  finish();
  await tick();
  assert.equal(session.items.get('bubble-1').state, 'resolved');
  assert.deepEqual(session.acknowledgements, []);
});
test('invalid answers reopen the bubble without invoking native; dismissal sends no decision', async () => {
  const { session, calls, router } = setup();
  router.fromServer(request());
  session.submit({ selected_choice_ids: ['made-up'] });
  await tick();
  assert.equal(session.items.get('bubble-1').state, 'pending');
  assert.deepEqual(calls, []);
  session.submit({ selected_choice_ids: ['decline'] });
  await tick();
  assert.equal(calls.length, 1);
  router.fromServer(request('r2'));
  await session.dismiss('bubble-2', 'Hidden');
  session.emit('notification', session.items.get('bubble-2'));
  await tick();
  assert.equal(calls.length, 1);
});
test('offline requests remain native; service restart fences existing mirrors and queued proposals', async () => {
  let finish;
  const { session, calls, router } = setup(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  session.online = false;
  router.fromServer(request('offline'));
  session.online = true;
  assert.equal(session.items.size, 0);
  router.fromServer(request());
  session.submit({ selected_choice_ids: ['accept'] });
  session.emit('session_lost');
  finish();
  router.fromServer(resolved());
  await tick();
  assert.deepEqual(session.acknowledgements, []);
  assert.equal(calls.length, 1);
  session.submit({ selected_choice_ids: ['decline'] });
  await tick();
  assert.equal(calls.length, 1);
});
test('turn interruption and transport closure close mirrors without making native decisions', async () => {
  const { session, calls, router, bridge } = setup();
  router.fromServer(request());
  router.fromServer({
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } },
  });
  await tick();
  assert.equal(session.items.get('bubble-1').state, 'cancelled');
  router.fromServer(request('r2'));
  router.close();
  await tick();
  assert.equal(session.items.get('bubble-2').state, 'cancelled');
  assert.deepEqual(calls, []);
  bridge.close();
  assert.equal(session.online, false);
});
test('only final public messages are mirrored, once per completed turn; token and reasoning events stay native', () => {
  const { session, bridge } = setup();
  for (const type of ['reasoning', 'agentMessage'])
    bridge.notification({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type, text: 'Do not mirror', phase: 'commentary' },
      },
    });
  assert.equal(session.items.size, 0);
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      item: { type: 'agentMessage', text: 'Finished', phase: 'final_answer' },
    },
  });
  const done = {
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
  };
  bridge.notification(done);
  bridge.notification(done);
  assert.equal(session.items.size, 1);
  assert.equal(session.items.get('bubble-1').message, 'Finished');
});

test('connection handoff clears its mirrors while another conversation uses the same Sloppy session', async () => {
  const session = new Session(),
    firstCalls = [],
    secondCalls = [];
  const first = new CodexRouter(async (value) => {
    firstCalls.push(value);
  });
  const second = new CodexRouter(async (value) => {
    secondCalls.push(value);
  });
  const firstBridge = new CodexBridge(first, session);
  const secondBridge = new CodexBridge(second, session);
  first.fromServer(request());
  second.fromServer({ ...request(), params: { ...request().params, threadId: 'other-thread' } });
  first.close();
  firstBridge.close(false);
  await tick();
  assert.equal(session.online, true);
  assert.equal(session.items.get('bubble-1').state, 'cancelled');
  assert.equal(session.items.get('bubble-2').state, 'pending');
  session.submit({ selected_choice_ids: ['accept'] }, 'bubble-2');
  await tick();
  assert.deepEqual(firstCalls, []);
  assert.deepEqual(secondCalls, [{ id: 'r1', result: { decision: 'accept' } }]);
  secondBridge.close(false);
  second.close();
});

test('structured completions show their summary and optional next action as prose', () => {
  for (const [content, expected] of [
    [
      JSON.stringify({
        summary: '**28 tests passed.** Ubuntu installation is unconfirmed.',
        next_action: null,
      }),
      '**28 tests passed.** Ubuntu installation is unconfirmed.',
    ],
    [
      JSON.stringify({ summary: 'CUDA needs investigation.', next_action: 'Check `nvidia-smi`.' }),
      'CUDA needs investigation.\n\n**Next action**\n\nCheck `nvidia-smi`.',
    ],
    ['```json\n{"summary":"Ready.","next_action":null}\n```', 'Ready.'],
    [JSON.stringify({ summary: 'é'.repeat(12_100), next_action: null }), 'é'.repeat(12_000)],
    [JSON.stringify({ summary: 'Ready.', next_action: { type: 'internal' } }), 'Ready.'],
    ['A **normal** answer with `code`.', 'A **normal** answer with `code`.'],
    ['```json\n{"port":8080}\n```', '```json\n{"port":8080}\n```'],
  ]) {
    const { session, bridge } = setup();
    bridge.notification({
      method: 'item/completed',
      params: {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'agentMessage', phase: 'final_answer', text: content },
      },
    });
    bridge.notification({
      method: 'turn/completed',
      params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } },
    });
    assert.equal(session.items.get('bubble-1').message, expected);
  }
});

test('background subagent completions and failures stay quiet while root completions remain visible', () => {
  const { session, bridge, router } = setup();
  for (const source of [
    'review',
    'compact',
    'memory_consolidation',
    { thread_spawn: { parent_thread_id: 'thread', depth: 1 } },
  ]) {
    const id = `child-${JSON.stringify(source)}`;
    attach(bridge, id);
    bridge.notification({
      method: 'thread/started',
      params: { thread: { id, source: { subAgent: source } } },
    });
    for (const status of ['completed', 'failed']) {
      bridge.notification({
        method: 'item/completed',
        params: {
          threadId: id,
          turnId: status,
          item: { type: 'agentMessage', phase: 'final_answer', text: 'Background result' },
        },
      });
      bridge.notification({
        method: 'turn/completed',
        params: {
          threadId: id,
          turn: { id: status, status, error: { message: 'Background failure' } },
        },
      });
    }
  }
  assert.equal(session.items.size, 0);
  // Filtering is confined to informational completions, never approvals.
  router.fromServer({ ...request(), params: { ...request().params, threadId: 'child-"review"' } });
  assert.equal(session.items.size, 1);
  bridge.notification({
    method: 'thread/started',
    params: { thread: { id: 'thread', source: 'cli', parentThreadId: null } },
  });
  started(bridge, 'thread', 'root');
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'thread',
      turnId: 'root',
      item: { type: 'agentMessage', phase: 'final_answer', text: 'Main task complete' },
    },
  });
  bridge.notification({
    method: 'turn/completed',
    params: { threadId: 'thread', turn: { id: 'root', status: 'completed' } },
  });
  assert.equal(session.items.size, 2);
  assert.equal(session.items.get('bubble-2').message, 'Main task complete');
  // A background result arriving after the foreground turn finished is still quiet.
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'child-"review"',
      turnId: 'late',
      item: { type: 'agentMessage', phase: 'final_answer', text: 'Late background completion' },
    },
  });
  bridge.notification({
    method: 'turn/completed',
    params: { threadId: 'child-"review"', turn: { id: 'late', status: 'completed' } },
  });
  assert.equal(session.items.size, 2);
});

test('resumed subagent provenance survives Sloppy reconnect and clears a final cached before metadata', () => {
  const { session, bridge } = setup();
  attach(bridge, 'child');
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'child',
      turnId: 'turn',
      item: { type: 'agentMessage', text: 'Old child result' },
    },
  });
  bridge.notification({ id: 10, result: { thread: { id: 'child', parentThreadId: 'root' } } });
  bridge.notification({
    method: 'turn/completed',
    params: { threadId: 'child', turn: { id: 'turn', status: 'completed' } },
  });
  assert.equal(session.items.size, 0);
  session.emit('session_lost');
  bridge.notification({
    method: 'turn/completed',
    params: {
      threadId: 'child',
      turn: { id: 'later', status: 'failed', error: { message: 'Child failed' } },
    },
  });
  assert.equal(session.items.size, 0);
});

test('native spawn metadata identifies children even without a thread-start notification', () => {
  const { bridge, session } = setup();
  attach(bridge, 'child', [{ id: 'child-turn', status: 'inProgress' }]);
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'root',
      turnId: 'root-turn',
      item: { type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'] },
    },
  });
  bridge.notification({
    method: 'item/completed',
    params: {
      threadId: 'child',
      turnId: 'child-turn',
      item: { type: 'agentMessage', text: 'Child result' },
    },
  });
  bridge.notification({
    method: 'turn/completed',
    params: { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } },
  });
  assert.equal(session.items.size, 0);
});

test('daemon summaries, thread-list previews and history reads cannot produce completion bubbles', () => {
  const { bridge, session } = setup();
  const summary = JSON.stringify({ summary: 'Old task summary', next_action: 'Try Again' });
  for (const id of ['background-summary', 'picker-preview', 'unknown-child']) {
    bridge.observeClient({
      id: `read-${id}`,
      method: 'thread/read',
      params: { threadId: id, includeTurns: true },
    });
    bridge.notification({ id: `read-${id}`, result: { thread: { id, source: 'cli', turns: [] } } });
    bridge.notification({ method: 'thread/started', params: { thread: { id, source: 'cli' } } });
    broadcastStarted(bridge, id, 'background-turn');
    final(bridge, id, 'background-turn', summary);
    completed(bridge, id, 'background-turn');
    completed(bridge, id, 'background-turn', {
      status: 'failed',
      error: { message: 'Background failed' },
    });
  }
  assert.equal(session.items.size, 0);
  final(bridge, 'thread', 'turn', 'Actual foreground answer');
  completed(bridge, 'thread', 'turn');
  assert.equal(session.items.size, 1);
  assert.equal(session.items.get('bubble-1').message, 'Actual foreground answer');
});

test('a half-hour-late turn completion is discarded without suppressing long-running work', () => {
  let now = 2_000_000;
  const { bridge, session } = setup(undefined, () => now);
  final(bridge, 'thread', 'turn', 'Old cached answer');
  now += 30 * 60 * 1000;
  completed(bridge, 'thread', 'turn');
  assert.equal(session.items.size, 0);
  started(bridge, 'thread', 'long-task', { startedAt: (now - 4 * 60 * 60 * 1000) / 1000 });
  now += 4 * 60 * 60 * 1000;
  final(bridge, 'thread', 'long-task', 'Long task just finished');
  completed(bridge, 'thread', 'long-task', { completedAt: now / 1000 });
  assert.equal(session.items.size, 1);
  assert.equal(session.items.get('bubble-1').message, 'Long task just finished');
});

test('a fresh background recap in the selected thread stays quiet after half an hour idle', () => {
  let now = 2_000_000;
  const { bridge, session } = setup(undefined, () => now);
  final(bridge, 'thread', 'turn', 'The user task is complete.');
  completed(bridge, 'thread', 'turn');
  now += 30 * 60 * 1000;
  broadcastStarted(bridge, 'thread', 'recap');
  final(
    bridge,
    'thread',
    'recap',
    JSON.stringify({ summary: 'A recap of earlier tasks', next_action: 'Restart Sloppy' }),
  );
  completed(bridge, 'thread', 'recap', { completedAt: now / 1000 });
  assert.equal(session.items.size, 1);
  started(bridge, 'thread', 'next-user-turn');
  final(bridge, 'thread', 'next-user-turn', 'The next user task is complete.');
  completed(bridge, 'thread', 'next-user-turn');
  assert.equal(session.items.size, 2);
});

test('TUI-created temporary summary threads cannot notify, even with fresh timestamps', () => {
  for (const metadata of ['request', 'reply', 'notification']) {
    const { bridge, session } = setup();
    bridge.observeClient({
      id: 'summary-thread',
      method: 'thread/start',
      params: metadata === 'request' ? { ephemeral: true } : {},
    });
    if (metadata === 'notification')
      bridge.notification({
        method: 'thread/started',
        params: { thread: { id: 'recap', ephemeral: true } },
      });
    bridge.notification({
      id: 'summary-thread',
      result: {
        thread: { id: 'recap', ...(metadata === 'reply' ? { ephemeral: true } : {}), turns: [] },
      },
    });
    started(bridge, 'recap', 'summary-turn');
    final(
      bridge,
      'recap',
      'summary-turn',
      JSON.stringify({ summary: 'Old work recap', next_action: 'Restart Sloppy' }),
    );
    completed(bridge, 'recap', 'summary-turn');
    assert.equal(session.items.size, 0, metadata);
  }
});

test('a pending user start cannot be reused by background work before its reply', () => {
  const { bridge, session } = setup();
  started(bridge, 'thread', 'user-turn');
  broadcastStarted(bridge, 'thread', 'recap');
  final(bridge, 'thread', 'recap', 'Background recap');
  completed(bridge, 'thread', 'recap');
  final(bridge, 'thread', 'user-turn', 'Actual answer');
  completed(bridge, 'thread', 'user-turn');
  assert.equal(session.items.size, 1);
  assert.equal(session.items.get('bubble-1').message, 'Actual answer');
});

test('old native completion timestamps and already-completed resumed turns cannot replay alerts', () => {
  const now = 5_000_000;
  const { bridge, session } = setup(undefined, () => now);
  final(bridge, 'thread', 'turn', 'Replayed native final');
  completed(bridge, 'thread', 'turn', { completedAt: (now - 30 * 60 * 1000) / 1000 });
  attach(bridge, 'thread', [
    { id: 'historical', status: 'completed', completedAt: (now - 30 * 60 * 1000) / 1000 },
  ]);
  final(bridge, 'thread', 'historical', 'Historical answer');
  completed(bridge, 'thread', 'historical');
  assert.equal(session.items.size, 0);
  started(bridge, 'thread', 'fresh');
  final(bridge, 'thread', 'fresh', 'Fresh answer');
  completed(bridge, 'thread', 'fresh');
  attach(bridge, 'thread', [{ id: 'fresh', status: 'inProgress' }]);
  started(bridge, 'thread', 'fresh');
  final(bridge, 'thread', 'fresh', 'Duplicate answer');
  completed(bridge, 'thread', 'fresh');
  assert.equal(session.items.size, 1);
});

test('disconnects and offline answers cannot become delayed completion notifications', () => {
  const { bridge, session } = setup();
  final(bridge, 'thread', 'turn', 'Answer before disconnect');
  session.online = false;
  session.emit('status', { online: false, code: 'service_unavailable' });
  final(bridge, 'thread', 'turn', 'Answer while offline');
  session.online = true;
  completed(bridge, 'thread', 'turn');
  assert.equal(session.items.size, 0);
  started(bridge, 'thread', 'live');
  final(bridge, 'thread', 'live', 'Live answer');
  completed(bridge, 'thread', 'live');
  assert.equal(session.items.size, 1);
});

test('a TUI-started thread and its live turn are observed through native RPC replies', () => {
  const { bridge, session } = setup();
  bridge.observeClient({ id: 100, method: 'thread/start', params: {} });
  bridge.notification({
    id: 100,
    result: { thread: { id: 'new-thread', source: 'cli', turns: [] } },
  });
  bridge.observeClient({ id: 101, method: 'turn/start', params: { threadId: 'new-thread' } });
  bridge.notification({ id: 101, result: { turn: { id: 'new-turn', status: 'inProgress' } } });
  final(bridge, 'new-thread', 'new-turn', 'New thread finished');
  completed(bridge, 'new-thread', 'new-turn');
  assert.equal(session.items.size, 1);
  started(bridge, 'new-thread', 'failed-turn');
  completed(bridge, 'new-thread', 'failed-turn', {
    status: 'failed',
    error: { message: 'Foreground failure' },
  });
  assert.equal(session.items.get('bubble-2').title, 'Codex could not finish');
});
