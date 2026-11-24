import assert from 'node:assert/strict';
import test from 'node:test';
import { mapRequest, schemaQuestions } from '../dist/index.js';

const request = (method, params = {}) => ({
  id: 'approval-id',
  method,
  params: { threadId: 'thread', turnId: 'turn', itemId: 'item', ...params },
});
const command = (params) =>
  request('item/commandExecution/requestApproval', {
    command: 'git status',
    cwd: '/work',
    ...params,
  });
const select = (id) => ({ selected_choice_ids: [id] });

test('commands preserve available decisions, command text, scope, and exact policy amendments', () => {
  const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  const item = mapRequest(command({ availableDecisions: ['accept', amendment, 'decline'] }));
  assert.equal(item.content.bubble.type, 'command');
  assert.equal(item.content.bubble.parameters.command, 'git status');
  assert.equal(item.content.bubble.parameters.working_directory, '/work');
  assert.deepEqual(
    item.content.response.choices.map((c) => c.id),
    ['accept', 'policy-1', 'decline'],
  );
  assert.deepEqual(item.answer(select('policy-1')), { decision: amendment });
  assert.throws(() => item.answer(select('acceptForSession')), /Unknown/);
  assert.throws(() => item.answer({ value: { decision: 'accept' } }), /Select one/);
  assert.equal(mapRequest(command({ availableDecisions: ['new-unknown-decision'] })), undefined);
});
test('network prompts display the destination and preserve native allow/deny policy scope', () => {
  const decision = {
    applyNetworkPolicyAmendment: {
      network_policy_amendment: { host: 'example.test', action: 'deny' },
    },
  };
  const item = mapRequest(
    command({
      networkApprovalContext: { host: 'example.test', protocol: 'https' },
      availableDecisions: ['decline', decision],
    }),
  );
  assert.equal(item.content.bubble.type, 'resources');
  assert.equal(item.content.bubble.parameters.resources[0].name, 'example.test');
  assert.match(item.content.response.choices[1].label, /Always deny/);
  assert.deepEqual(item.answer(select('policy-1')), { decision });
});
test('file changes retain full diff and exact create/edit/delete/rename metadata', () => {
  for (const [kind, operation] of [
    [{ type: 'add' }, 'create'],
    [{ type: 'delete' }, 'delete'],
    [{ type: 'update', move_path: null }, 'edit'],
    [{ type: 'update', move_path: '/new' }, 'rename'],
  ]) {
    const item = mapRequest(request('item/fileChange/requestApproval'), {
      changes: [{ path: '/old', kind, diff: '--- a/old\n+++ b/new\n+hello' }],
    });
    assert.equal(item.content.bubble.parameters.files[0].operation, operation);
    assert.match(item.content.bubble.parameters.files[0].diff, /hello/);
    assert.deepEqual(item.answer(select('decline')), { decision: 'decline' });
    assert.deepEqual(item.content.details.item.changes[0].kind, kind);
  }
  assert.match(
    mapRequest(request('item/fileChange/requestApproval', { grantRoot: '/work' })).content.bubble
      .parameters.text,
    /\/work/,
  );
});
test('permission grants contain only the requested permissions and explicit turn/session scope', () => {
  const permissions = {
    network: { enabled: true },
    fileSystem: { read: ['/read'], write: ['/write'] },
  };
  const item = mapRequest(
    request('item/permissions/requestApproval', { permissions, cwd: '/work' }),
  );
  assert.deepEqual(item.answer(select('allow-turn')), { permissions, scope: 'turn' });
  assert.deepEqual(item.answer(select('allow-session')), { permissions, scope: 'session' });
  assert.deepEqual(item.answer(select('decline')), { permissions: {}, scope: 'turn' });
});
test('native questions preserve labels/descriptions and freeform semantics for multiple fields', () => {
  const questions = [
    {
      id: 'db',
      header: 'Database',
      question: 'Which database?',
      isOther: false,
      isSecret: false,
      options: [
        { label: 'SQLite', description: 'Local' },
        { label: 'Postgres', description: 'Server' },
      ],
    },
    { id: 'name', question: 'Name?', isOther: true, isSecret: false, options: null },
  ];
  const item = mapRequest(request('item/tool/requestUserInput', { questions }));
  const displayed = item.content.bubble.parameters.questions;
  assert.match(displayed[0].description, /SQLite: Local/);
  assert.equal(displayed[0].response.allow_custom, false);
  assert.deepEqual(item.answer({ value: { db: 'SQLite', name: 'My app' } }), {
    answers: { db: { answers: ['SQLite'] }, name: { answers: ['My app'] } },
  });
  assert.throws(() => item.answer({ value: { db: 'Other', name: 'x' } }), /native choices/);
  assert.throws(() => item.answer({ value: { db: 'SQLite' } }), /native choices/);
  assert.equal(
    mapRequest(
      request('item/tool/requestUserInput', { questions: [{ ...questions[0], isSecret: true }] }),
    ),
    undefined,
  );
});
test('MCP typed fields preserve enum labels, multi-select, and bounds; complex fields use explicit JSON', () => {
  const schema = {
    type: 'object',
    required: ['count'],
    properties: {
      count: { type: 'integer', minimum: 1, maximum: 4 },
      tags: {
        type: 'array',
        items: { type: 'string', enum: ['a', 'b'] },
        enumNames: ['Alpha', 'Beta'],
        minItems: 1,
        maxItems: 2,
      },
    },
  };
  const item = mapRequest(
    request('mcpServer/elicitation/request', {
      mode: 'form',
      serverName: 'example',
      message: 'Input',
      requestedSchema: schema,
    }),
  );
  assert.equal(item.content.bubble.parameters.questions[0].response.minimum, 1);
  assert.equal(schemaQuestions(schema)[1].response.value_type, 'multi_choice');
  assert.equal(schemaQuestions(schema)[1].response.choices[0].label, 'Alpha');
  assert.deepEqual(item.answer({ value: { count: 2, tags: ['a'] } }), {
    action: 'accept',
    content: { count: 2, tags: ['a'] },
  });
  assert.throws(() => item.answer({ value: { count: 1.5, tags: ['a'] } }), /requested schema/);
  assert.throws(() => item.answer({ value: { count: 2, tags: ['unknown'] } }), /requested schema/);
  assert.throws(() => item.answer({ value: { count: 5, tags: [] } }), /requested schema/);
  assert.deepEqual(item.answer(select('cancel')), { action: 'cancel', content: null });
  const complex = mapRequest(
    request('mcpServer/elicitation/request', {
      mode: 'openai/form',
      requestedSchema: {
        type: 'object',
        properties: { nested: { type: 'object', properties: { x: { type: 'string' } } } },
      },
    }),
  );
  assert.equal(complex.content.bubble.parameters.questions[0].response.value_type, 'json');
  assert.deepEqual(complex.answer({ value: { content: { nested: { x: 'yes' } } } }), {
    action: 'accept',
    content: { nested: { x: 'yes' } },
  });
});
test('MCP URL authentication never opens a browser; unsupported verification remains native', () => {
  const item = mapRequest(
    request('mcpServer/elicitation/request', { mode: 'url', url: 'https://example.test/auth' }),
  );
  assert.equal(item.content.bubble.type, 'resources');
  assert.match(item.content.bubble.parameters.resources[0].access, /does not open/);
  assert.deepEqual(item.answer(select('accept')), { action: 'accept', content: null });
  assert.equal(
    mapRequest(
      request('mcpServer/elicitation/request', {
        mode: 'openai/userVerification',
        challenge: 'secret',
      }),
    ),
    undefined,
  );
  assert.equal(mapRequest(request('unknown/request')), undefined);
});
