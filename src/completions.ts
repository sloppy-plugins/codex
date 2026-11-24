import type { JsonObject } from '@sloppy-plugins/sdk';
import { object, requestKey, text, type Message } from './protocol.js';

const MAX_COMPLETION_AGE_MS = 60_000;
const MAX_TRACKED = 256;

interface ObservedTurn {
  id: string;
  final?: { message: string; receivedAt: number };
}
interface ClientRequest {
  method: string;
  threadId?: string;
  background: boolean;
  turnId?: string;
}
export interface CompletionNotice {
  threadId: string;
  failed: boolean;
  message: string;
}

/** Internal completion envelopes carry prose, not a user-facing JSON document. */
function completionText(value: string): string {
  const encoded = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(value.trim())?.[1] ?? value;
  try {
    const result = object(JSON.parse(encoded));
    if (
      result &&
      typeof result.summary === 'string' &&
      Object.keys(result).every((key) => ['summary', 'next_action'].includes(key))
    ) {
      const next = typeof result.next_action === 'string' ? result.next_action.trim() : '';
      return [result.summary.trim(), next ? `**Next action**\n\n${next}` : '']
        .filter(Boolean)
        .join('\n\n');
    }
  } catch {
    // Ordinary prose and intentional code examples keep their original text.
  }
  return value;
}

/** Only live turns belonging to this TUI connection may produce completion bubbles. */
export class CodexCompletions {
  private requests = new Map<string, ClientRequest>();
  private threads = new Set<string>();
  private background = new Set<string>();
  private turns = new Map<string, ObservedTurn>();
  private completed = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  private remember(set: Set<string>, value: string): void {
    set.add(value);
    if (set.size > MAX_TRACKED) set.delete(set.values().next().value!);
  }
  private own(threadId: string): void {
    if (this.background.has(threadId)) return;
    this.remember(this.threads, threadId);
    for (const id of this.turns.keys()) if (!this.threads.has(id)) this.turns.delete(id);
  }
  private suppress(threadId: string): void {
    this.remember(this.background, threadId);
    this.threads.delete(threadId);
    this.turns.delete(threadId);
  }
  private watch(threadId: string, turn: JsonObject): void {
    if (!this.threads.has(threadId) || typeof turn.id !== 'string') return;
    if (this.completed.has(JSON.stringify([threadId, turn.id]))) return;
    if (this.turns.get(threadId)?.id !== turn.id) this.turns.set(threadId, { id: turn.id });
  }

  observeClient(value: Message): void {
    if (value.id === undefined || !value.method) return;
    if (
      ![
        'thread/start',
        'thread/resume',
        'thread/fork',
        'turn/start',
        'turn/steer',
        'review/start',
      ].includes(value.method)
    )
      return;
    const params = object(value.params);
    const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
    // A resumed or directly addressed thread is user-selected. Merely receiving
    // thread/read, picker metadata or a daemon broadcast never grants ownership.
    if (threadId && value.method !== 'thread/fork') this.own(threadId);
    this.requests.set(requestKey(value.id), {
      method: value.method,
      threadId,
      background: params?.ephemeral === true || typeof params?.parentTurnId === 'string',
    });
    if (this.requests.size > MAX_TRACKED) this.requests.delete(this.requests.keys().next().value!);
  }

  observeServer(value: Message, online: boolean): CompletionNotice | undefined {
    const params = object(value.params);
    const result = object(value.result);
    const thread = object(params?.thread) ?? object(result?.thread);
    if (
      typeof thread?.id === 'string' &&
      (thread.ephemeral === true ||
        typeof thread.parentThreadId === 'string' ||
        object(thread.source)?.subAgent !== undefined)
    )
      this.suppress(thread.id);
    if (value.id !== undefined && !value.method) {
      const key = requestKey(value.id);
      const request = this.requests.get(key);
      this.requests.delete(key);
      if (
        request?.background &&
        ['thread/start', 'thread/resume', 'thread/fork'].includes(request.method) &&
        typeof thread?.id === 'string'
      )
        this.suppress(thread.id);
      if (request && result) {
        if (
          typeof thread?.id === 'string' &&
          ['thread/start', 'thread/resume', 'thread/fork'].includes(request.method)
        ) {
          this.own(thread.id);
          if (Array.isArray(thread.turns))
            for (const entry of thread.turns) {
              const turn = object(entry);
              if (turn?.status === 'inProgress') this.watch(thread.id, turn);
            }
        } else if (request.threadId && !request.background) {
          const turn = object(result.turn);
          if (turn?.status === 'inProgress') this.watch(request.threadId, turn);
          if (request.method === 'turn/steer' && typeof result.turnId === 'string')
            this.watch(request.threadId, { id: result.turnId });
        }
      }
    }
    if (!params) return;
    const item = object(params.item);
    if (
      ['item/started', 'item/completed'].includes(value.method ?? '') &&
      item?.type === 'collabAgentToolCall' &&
      item.tool === 'spawnAgent' &&
      Array.isArray(item.receiverThreadIds)
    )
      for (const id of item.receiverThreadIds) if (typeof id === 'string') this.suppress(id);
    const threadId = params.threadId;
    if (typeof threadId !== 'string' || !this.threads.has(threadId)) return;
    if (['thread/closed', 'thread/archived'].includes(value.method ?? '')) {
      this.threads.delete(threadId);
      this.turns.delete(threadId);
      return;
    }
    const turn = object(params.turn);
    if (value.method === 'turn/started') {
      // Owning a conversation is not authorization for every later daemon turn
      // in it. Match a pending TUI start request, including event-before-reply
      // ordering, and bind that request to only one native turn.
      if (typeof turn?.id === 'string') {
        const request = [...this.requests.values()].find(
          (request) =>
            request.threadId === threadId &&
            !request.background &&
            ['turn/start', 'review/start'].includes(request.method) &&
            (!request.turnId || request.turnId === turn.id),
        );
        if (request) {
          request.turnId = turn.id;
          this.watch(threadId, turn);
        }
      }
      return;
    }
    const active = this.turns.get(threadId);
    const turnId = params.turnId ?? turn?.id;
    if (!active || active.id !== turnId) return;
    if (
      value.method === 'item/completed' &&
      online &&
      item?.type === 'agentMessage' &&
      (!item.phase || item.phase === 'final_answer')
    ) {
      active.final = {
        message: [...completionText(text(item.text))].slice(0, 12_000).join(''),
        receivedAt: this.now(),
      };
      return;
    }
    if (value.method !== 'turn/completed') return;
    this.turns.delete(threadId);
    this.remember(this.completed, JSON.stringify([threadId, turnId]));
    if (!online || !['completed', 'failed'].includes(String(turn?.status))) return;
    // Turn age is measured from its final answer/completion, never its start:
    // long-running tasks still notify immediately when they actually finish.
    const completedAt = turn?.completedAt;
    if (
      typeof completedAt === 'number' &&
      Number.isFinite(completedAt) &&
      this.now() - completedAt * 1000 > MAX_COMPLETION_AGE_MS
    )
      return;
    if (active.final && this.now() - active.final.receivedAt > MAX_COMPLETION_AGE_MS) return;
    const failed = turn?.status === 'failed';
    const message = failed
      ? text(object(turn.error)?.message, 'The Codex turn failed. See the terminal for details.')
      : active.final?.message;
    return message ? { threadId, failed, message } : undefined;
  }

  disconnected(): void {
    for (const turn of this.turns.values()) delete turn.final;
  }
  sessionLost(): void {
    this.turns.clear();
  }
  clear(): void {
    this.requests.clear();
    this.threads.clear();
    this.background.clear();
    this.turns.clear();
    this.completed.clear();
  }
}
