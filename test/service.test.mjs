import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SloppyIdentity, SloppySession, certificateFingerprint } from '@sloppy-plugins/sdk';
import { CodexRouter, CodexBridge } from '../dist/index.js';

async function wait(predicate, timeout = 5_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Condition timed out');
}
test(
  'real Sloppy service preserves proposals, native completion, dismissal, and restart fencing',
  { skip: !process.env.SLOPPY_SDK_SERVICE_BINARY, timeout: 25_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'sloppy-codex-service-')),
      file = join(directory, 'connection.json');
    const identity = new SloppyIdentity({
      application: 'codex',
      pluginId: 'codex',
      directory: join(directory, 'identity'),
    });
    const fingerprint = await identity.fingerprint();
    await writeFile(
      join(directory, 'client-trust.json'),
      JSON.stringify({
        version: 1,
        allow_remote_clients: false,
        ignore_unknown_clients: false,
        trusted_clients: {
          [fingerprint]: {
            fingerprint,
            name: 'Codex test',
            first_seen_at_ms: Date.now(),
            last_connected_at_ms: Date.now(),
            address: '127.0.0.1',
          },
        },
        rejected_clients: {},
      }),
    );
    const manifest = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'));
    await writeFile(
      join(directory, 'bubble-plugins.json'),
      JSON.stringify([{ plugin: manifest.plugin, enabled: true, builtin: false }]),
    );
    let server, session, bridge, oldInstance, serverFingerprint;
    const stop = async () => {
      if (server && server.exitCode === null && server.signalCode === null) {
        const ended = once(server, 'exit');
        server.kill();
        await ended;
      }
    };
    t.after(async () => {
      bridge?.close();
      session?.close();
      await stop();
      await rm(directory, { recursive: true, force: true });
    });
    const start = async () => {
      server = spawn(
        process.env.SLOPPY_SDK_SERVICE_BINARY,
        ['--port', '0', '--connection-file', file],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      server.stderr.on('data', (data) => {
        stderr += data;
      });
      await wait(async () => {
        assert.equal(server.exitCode, null, stderr);
        try {
          const connection = JSON.parse(await readFile(file, 'utf8'));
          return connection.instance_id !== oldInstance;
        } catch (error) {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      });
      const tls = JSON.parse(
        await readFile(join(directory, 'service-identity/identity.json'), 'utf8'),
      );
      serverFingerprint = certificateFingerprint(new X509Certificate(tls.certificate_pem).raw);
    };
    await start();
    session = new SloppySession({
      pluginId: 'codex',
      application: 'codex',
      descriptor: manifest.plugin,
      pluginVersion: manifest.plugin.version,
      connectionFile: file,
      identityDirectory: identity.directory,
      confirmServer: (service) => service.fingerprint === serverFingerprint,
      retryDelayMs: 50,
      maxRetryDelayMs: 100,
    });
    const calls = [],
      logs = [],
      router = new CodexRouter(async (value) => {
        calls.push(value);
      });
    let now = Date.now();
    bridge = new CodexBridge(
      router,
      session,
      (error) => logs.push(error),
      () => now,
    );
    await session.ready;
    const request = (id) => ({
      id,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'native-thread',
        turnId: 'turn',
        itemId: id,
        command: 'git status',
        cwd: '/work',
        availableDecisions: ['accept', 'decline'],
      },
    });
    router.fromServer(request('one'));
    const first = await wait(async () => (await session.list())[0]);
    assert.equal(first.session_id, session.sessionId);
    assert.equal(calls.length, 0);
    await assert.rejects(
      session.answer(first.id, { selected_choice_ids: ['invalid'] }),
      /unknown choice/,
    );
    assert.equal(calls.length, 0);
    await session.answer(first.id, { selected_choice_ids: ['accept'] });
    await wait(
      async () => (await session.get(first.id)).acknowledgements?.at(-1)?.status === 'accepted',
    );
    assert.deepEqual(calls, [{ id: 'one', result: { decision: 'accept' } }]);
    assert.equal((await session.get(first.id)).state, 'submitted');
    router.fromServer({
      method: 'serverRequest/resolved',
      params: { threadId: 'native-thread', requestId: 'one' },
    });
    await wait(async () => (await session.get(first.id)).state === 'resolved');
    router.fromServer(request('terminal'));
    const terminal = await wait(async () =>
      (await session.list()).find((item) => item.id !== first.id),
    );
    await router.fromClient({ id: 'terminal', result: { decision: 'decline' } });
    await session.answer(terminal.id, { selected_choice_ids: ['accept'] });
    await wait(
      async () => (await session.get(terminal.id)).acknowledgements?.at(-1)?.status === 'rejected',
    );
    assert.equal((await session.get(terminal.id)).state, 'pending');
    router.fromServer({
      method: 'serverRequest/resolved',
      params: { threadId: 'native-thread', requestId: 'terminal' },
    });
    await wait(async () => (await session.get(terminal.id)).state === 'resolved');
    assert.deepEqual((await session.get(terminal.id)).resolution.answer.value, {
      decision: 'decline',
    });
    router.fromServer(request('dismiss'));
    const dismissed = await wait(async () =>
      (await session.list()).find((item) => ![first.id, terminal.id].includes(item.id)),
    );
    await session.dismiss(dismissed.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(calls.length, 2);
    router.fromServer(request('stranded'));
    await wait(async () => (await session.list()).length === 4);
    oldInstance = session.instanceId;
    await stop();
    await rm(file, { force: true });
    await wait(() => !session.online);
    router.fromServer(request('offline'));
    await start();
    await wait(() => session.online && session.instanceId !== oldInstance);
    assert.deepEqual(await session.list(), []);
    router.fromServer({
      method: 'serverRequest/resolved',
      params: { threadId: 'native-thread', requestId: 'stranded' },
    });
    assert.deepEqual(await session.list(), []);
    assert.equal(calls.length, 2);
    router.fromServer(request('fresh'));
    await wait(async () => (await session.list()).length === 1);
    bridge.observeClient({
      id: 'resume-live',
      method: 'thread/resume',
      params: { threadId: 'native-thread' },
    });
    bridge.notification({
      id: 'resume-live',
      result: {
        thread: {
          id: 'native-thread',
          source: 'cli',
          turns: [{ id: 'live', status: 'inProgress' }],
        },
      },
    });
    const final = (threadId, turnId, message) =>
      bridge.notification({
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          item: { type: 'agentMessage', phase: 'final_answer', text: message },
        },
      });
    const completed = (threadId, id) =>
      bridge.notification({
        method: 'turn/completed',
        params: { threadId, turn: { id, status: 'completed', completedAt: now / 1000 } },
      });
    final('native-thread', 'live', 'The foreground task finished.');
    completed('native-thread', 'live');
    const completion = await wait(async () =>
      (await session.list()).find((item) => item.title === 'Codex finished'),
    );
    assert.equal(completion.message, 'The foreground task finished.');
    bridge.observeClient({
      id: 'start-delayed',
      method: 'turn/start',
      params: { threadId: 'native-thread' },
    });
    bridge.notification({
      method: 'turn/started',
      params: { threadId: 'native-thread', turn: { id: 'delayed', status: 'inProgress' } },
    });
    final('native-thread', 'delayed', 'A final answer cached half an hour ago.');
    now += 30 * 60 * 1000;
    completed('native-thread', 'delayed');
    bridge.notification({
      method: 'turn/started',
      params: { threadId: 'daemon-summary', turn: { id: 'summary', status: 'inProgress' } },
    });
    final(
      'daemon-summary',
      'summary',
      '{"summary":"Old background summary","next_action":"Try Again"}',
    );
    completed('daemon-summary', 'summary');
    // Codex's 30-minute recap uses this same TUI connection to start a fresh
    // ephemeral thread, so timestamps and client ownership alone cannot filter it.
    bridge.observeClient({
      id: 'temporary-structured-recap',
      method: 'thread/start',
      params: { ephemeral: true, threadSource: 'system' },
    });
    bridge.notification({
      id: 'temporary-structured-recap',
      result: { thread: { id: 'temporary-recap', ephemeral: true, source: 'cli', turns: [] } },
    });
    bridge.observeClient({
      id: 'temporary-structured-turn-recap',
      method: 'turn/start',
      params: {
        threadId: 'temporary-recap',
        input: [{ type: 'text', text: 'Summarize earlier work' }],
      },
    });
    bridge.notification({
      method: 'turn/started',
      params: { threadId: 'temporary-recap', turn: { id: 'recap-turn', status: 'inProgress' } },
    });
    bridge.notification({
      id: 'temporary-structured-turn-recap',
      result: { turn: { id: 'recap-turn', status: 'inProgress' } },
    });
    final(
      'temporary-recap',
      'recap-turn',
      '{"summary":"Earlier work is complete.","next_action":"Restart Sloppy"}',
    );
    completed('temporary-recap', 'recap-turn');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await session.list()).length, 2);
    assert.deepEqual(logs, []);
  },
);
