import type { JsonObject } from '@sloppy-plugins/sdk';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { object, text, type NativeRequest } from './protocol.js';

export interface Choice {
  id: string;
  label: string;
  value: unknown;
}
interface Response extends JsonObject {
  value_type: string;
  choices: Choice[];
  allow_custom: boolean;
}
interface Question extends JsonObject {
  id: string;
  title: string;
  description: string;
  required: boolean;
  response: Response;
}
export interface MappedRequest {
  content: JsonObject;
  answer(value: JsonObject): JsonObject;
}
const response = (value_type: string, choices: Choice[] = [], allow_custom = true): Response => ({
  value_type,
  choices,
  allow_custom,
});
const choice = (id: string, label: string, value: unknown): Choice => ({ id, label, value });

function selected(answer: JsonObject, choices: Choice[]): unknown {
  const ids = answer.selected_choice_ids;
  if (!Array.isArray(ids) || ids.length !== 1) throw new Error('Select one native response');
  const value = choices.find((item) => item.id === ids[0]);
  if (!value) throw new Error('Unknown native response');
  return structuredClone(value.value);
}

/** Complex schemas stay explicit JSON instead of losing nested fields or choices. */
export function schemaQuestions(value: unknown): Question[] | undefined {
  const schema = object(value),
    properties = object(schema?.properties);
  if (!properties || !Object.keys(properties).length || Object.keys(properties).length > 32)
    return undefined;
  const questions: Question[] = [];
  for (const [id, value] of Object.entries(properties)) {
    const field = object(value);
    if (
      !field ||
      Object.keys(field).some(
        (key) =>
          ![
            'type',
            'title',
            'description',
            'enum',
            'enumNames',
            'oneOf',
            'items',
            'minItems',
            'maxItems',
            'minimum',
            'maximum',
            'default',
          ].includes(key),
      )
    )
      return undefined;
    const kind = text(field.type, 'string');
    const options = kind === 'array' ? object(field.items) : field;
    const choices: Choice[] = [];
    if (Array.isArray(options?.enum)) {
      const names = Array.isArray(field.enumNames) ? field.enumNames : [];
      for (const [i, value] of options.enum.entries())
        choices.push(
          choice(`option-${i}`, text(names[i], text(value, JSON.stringify(value))), value),
        );
    } else {
      const variants = options?.[kind === 'array' ? 'anyOf' : 'oneOf'];
      if (Array.isArray(variants)) {
        for (const [i, value] of variants.entries()) {
          const item = object(value);
          if (!item || !('const' in item)) return undefined;
          choices.push(
            choice(
              `option-${i}`,
              text(item.title, text(item.const, JSON.stringify(item.const))),
              item.const,
            ),
          );
        }
      }
    }
    const types: Record<string, string> = {
      string: 'text',
      number: 'number',
      integer: 'number',
      boolean: 'boolean',
    };
    const valueType = choices.length
      ? kind === 'array'
        ? 'multi_choice'
        : 'single_choice'
      : types[kind];
    if (!valueType) return undefined;
    const spec = response(valueType, choices, !choices.length);
    for (const [from, to] of [
      ['minimum', 'minimum'],
      ['maximum', 'maximum'],
      ['minItems', 'minimum'],
      ['maxItems', 'maximum'],
    ])
      if (typeof field[from] === 'number') spec[to] = field[from];
    questions.push({
      id,
      title: text(field.title, id),
      description: text(field.description),
      required: Array.isArray(schema?.required) && schema.required.includes(id),
      response: spec,
    });
  }
  return questions;
}

function decisionLabel(value: unknown): string | undefined {
  const labels: Record<string, string> = {
    accept: 'Allow once',
    acceptForSession: 'Allow for this session',
    decline: 'Decline',
    cancel: 'Cancel turn',
  };
  if (typeof value === 'string') return labels[value];
  const amendment = object(object(value)?.acceptWithExecpolicyAmendment)?.execpolicy_amendment;
  if (Array.isArray(amendment) && amendment.every((part) => typeof part === 'string'))
    return `Always allow this command prefix: ${amendment.join(' ')}`;
  const network = object(object(value)?.applyNetworkPolicyAmendment)?.network_policy_amendment;
  if (object(network) && ['allow', 'deny'].includes(text(object(network)?.action)))
    return `Always ${text(object(network)?.action)} ${text(object(network)?.host)}`;
  return undefined;
}

function approval(request: NativeRequest, item?: JsonObject): MappedRequest | undefined {
  const p = request.params;
  let title = 'Codex requests permission',
    body: JsonObject;
  let choices: Choice[];
  if (request.method === 'item/permissions/requestApproval') {
    const permissions = object(p.permissions);
    if (!permissions) return undefined;
    const granted = Object.fromEntries(
      Object.entries(permissions).filter(([, value]) => value !== null),
    );
    choices = [
      choice('allow-turn', 'Allow for this turn', { permissions: granted, scope: 'turn' }),
      choice('allow-session', 'Allow for this session', { permissions: granted, scope: 'session' }),
      choice('decline', 'Decline', { permissions: {}, scope: 'turn' }),
    ];
    body = {
      type: 'report',
      parameters: {
        sections: [
          {
            heading: 'Requested permissions',
            body: JSON.stringify(permissions, null, 2),
            code: true,
          },
          { heading: 'Working directory', body: text(p.cwd), code: false },
        ],
      },
    };
  } else {
    const decisions = Array.isArray(p.availableDecisions)
      ? p.availableDecisions
      : [
          'accept',
          'acceptForSession',
          'decline',
          'cancel',
          ...(request.method === 'item/commandExecution/requestApproval' &&
          Array.isArray(p.proposedExecpolicyAmendment)
            ? [
                {
                  acceptWithExecpolicyAmendment: {
                    execpolicy_amendment: p.proposedExecpolicyAmendment,
                  },
                },
              ]
            : []),
        ];
    if (!decisions.length || decisions.some((value) => !decisionLabel(value))) return undefined;
    choices = decisions.map((value, i) =>
      choice(typeof value === 'string' ? value : `policy-${i}`, decisionLabel(value)!, {
        decision: value,
      }),
    );
    if (request.method === 'item/fileChange/requestApproval') {
      title = 'Codex requests file changes';
      const files = Array.isArray(item?.changes)
        ? item.changes.map((value) => {
            const change = object(value),
              kind = object(change?.kind);
            return {
              path: text(change?.path),
              diff: text(change?.diff),
              operation:
                kind?.type === 'add'
                  ? 'create'
                  : kind?.type === 'delete'
                    ? 'delete'
                    : kind?.type === 'update'
                      ? kind.move_path
                        ? 'rename'
                        : 'edit'
                      : '',
            };
          })
        : [];
      if (files.length && files.length <= 32 && files.every((file) => file.path && file.operation))
        body = { type: 'diff', parameters: { files } };
      else
        body = {
          type: 'message',
          parameters: {
            text: `Review the full file changes in Codex's terminal.${p.grantRoot ? `\nRequested write root: ${text(p.grantRoot)}` : ''}`,
          },
        };
    } else if (object(p.networkApprovalContext)) {
      const network = object(p.networkApprovalContext)!;
      title = 'Codex requests network access';
      body = {
        type: 'resources',
        parameters: {
          resources: [
            { kind: 'network', name: text(network.host), access: text(network.protocol) },
          ],
        },
      };
    } else if (text(p.command, text(item?.command))) {
      body = {
        type: 'command',
        parameters: {
          command: text(p.command, text(item?.command)),
          working_directory: text(p.cwd, text(item?.cwd)) || null,
        },
      };
    } else
      body = {
        type: 'message',
        parameters: { text: 'Review the requested operation in Codex’s terminal.' },
      };
  }
  let description = text(p.reason);
  if (object(p.additionalPermissions))
    description += `\n\nAdditional sandbox access:\n${JSON.stringify(p.additionalPermissions, null, 2)}`;
  return {
    content: {
      kind: 'approval',
      title,
      message: description,
      bubble: body,
      requires_response: true,
      response: response('single_choice', choices, false),
    },
    answer: (answer) => selected(answer, choices) as JsonObject,
  };
}

function userInput(request: NativeRequest): MappedRequest | undefined {
  const native = request.params.questions;
  if (!Array.isArray(native) || !native.length || native.length > 32) return undefined;
  const questions: Question[] = [];
  for (const value of native) {
    const question = object(value);
    // Secret answers stay in Codex's own input control and out of bubble history.
    if (
      !question ||
      question.isSecret === true ||
      typeof question.id !== 'string' ||
      !text(question.question)
    )
      return undefined;
    const options = Array.isArray(question.options) ? question.options : [];
    if (options.some((option) => !text(object(option)?.label))) return undefined;
    const choices = options.map((option, i) =>
      choice(`option-${i}`, text(object(option)?.label), text(object(option)?.label)),
    );
    questions.push({
      id: question.id,
      title: text(question.question),
      required: true,
      description: [
        text(question.header),
        ...options.map(
          (option) => `${text(object(option)?.label)}: ${text(object(option)?.description)}`,
        ),
      ]
        .filter(Boolean)
        .join('\n'),
      response: response(
        choices.length ? 'single_choice' : 'text',
        choices,
        !choices.length || question.isOther === true,
      ),
    });
  }
  if (new Set(questions.map((q) => q.id)).size !== questions.length) return undefined;
  return {
    content: {
      kind: 'question',
      title: 'Codex needs your input',
      message: '',
      requires_response: true,
      response: response('json'),
      bubble: { type: 'questionnaire', parameters: { questions } },
    },
    answer(answer) {
      const values = object(answer.value);
      if (!values || Object.keys(values).some((key) => !questions.some((q) => q.id === key)))
        throw new Error('Answer the native questions');
      const answers = new Map<string, { answers: string[] }>();
      for (const question of questions) {
        const value = values[question.id];
        if (
          typeof value !== 'string' ||
          !value.trim() ||
          (!question.response.allow_custom &&
            !question.response.choices.some((option) => option.value === value))
        )
          throw new Error('Use one of the native choices or enter an allowed text answer');
        answers.set(question.id, { answers: [value] });
      }
      return { answers: Object.fromEntries(answers) };
    },
  };
}

function elicitation(request: NativeRequest): MappedRequest | undefined {
  const p = request.params;
  const choices = [
    choice('decline', 'Decline', { action: 'decline', content: null }),
    choice('cancel', 'Cancel', { action: 'cancel', content: null }),
  ];
  let bubble: JsonObject, spec: Response;
  let validate: ReturnType<Ajv['compile']> | undefined;
  if (p.mode === 'url') {
    choices.unshift(
      choice('accept', 'I completed authentication', { action: 'accept', content: null }),
    );
    bubble = {
      type: 'resources',
      parameters: {
        resources: [
          {
            kind: 'network',
            name: text(p.url),
            access:
              'Open this address yourself to authenticate. Sloppy does not open it automatically.',
          },
        ],
      },
    };
    spec = response('single_choice', choices, false);
  } else if (['form', 'openai/form', 'openaiForm'].includes(text(p.mode))) {
    if (!object(p.requestedSchema) || JSON.stringify(p.requestedSchema).length > 65_536)
      return undefined;
    const schema = object(p.requestedSchema)!;
    const ajv = text(schema.$schema).includes('2020-12')
      ? new Ajv2020({ strict: false })
      : new Ajv({ strict: false });
    addFormats.default(ajv);
    // Compile locally, without remote $ref loading. Unsupported schemas stay
    // native. Never coerce answers, add defaults, or discard unknown fields.
    try {
      validate = ajv.compile(schema);
    } catch {
      return undefined;
    }
    const questions = schemaQuestions(p.requestedSchema) ?? [
      {
        id: 'content',
        title: 'Structured response',
        description: `Enter the requested JSON value. Schema:\n${JSON.stringify(p.requestedSchema, null, 2)}`,
        required: true,
        response: response('json'),
      },
    ];
    bubble = { type: 'questionnaire', parameters: { questions } };
    spec = response('json', choices);
  } else return undefined;
  return {
    content: {
      kind: 'question',
      title: `Codex: ${text(p.serverName, 'MCP')} requests input`,
      message: text(p.message),
      requires_response: true,
      response: spec,
      bubble,
    },
    answer(answer) {
      if (Array.isArray(answer.selected_choice_ids) && answer.selected_choice_ids.length)
        return selected(answer, choices) as JsonObject;
      if (p.mode === 'url') throw new Error('Choose an authentication response');
      const value = schemaQuestions(p.requestedSchema)
        ? answer.value
        : object(answer.value)?.content;
      if (!object(value) || !validate?.(value))
        throw new Error('The answer does not match Codex’s requested schema');
      return { action: 'accept', content: value };
    },
  };
}

export function mapRequest(request: NativeRequest, item?: JsonObject): MappedRequest | undefined {
  if (typeof request.params.threadId !== 'string') return undefined;
  let mapped: MappedRequest | undefined;
  if (
    [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
    ].includes(request.method)
  )
    mapped = approval(request, item);
  else if (request.method === 'item/tool/requestUserInput') mapped = userInput(request);
  else if (request.method === 'mcpServer/elicitation/request') mapped = elicitation(request);
  if (mapped) {
    mapped.content.origin = {
      application: 'codex',
      plugin: 'codex',
      instance: 'sdk',
      session_id: request.params.threadId,
    };
    // Keep the original request for audit/history; it never goes into diagnostics.
    mapped.content.details = {
      method: request.method,
      id: request.id,
      params: request.params,
      ...(item ? { item } : {}),
    };
  }
  return mapped;
}
