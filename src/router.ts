import { EventEmitter } from 'node:events';
import type { JsonObject } from '@sloppy-plugins/sdk';
import { object, requestKey, type Message, type NativeRequest } from './protocol.js';

interface Pending {
  request: NativeRequest;
  response?: Message;
}
export interface Completion {
  request: NativeRequest;
  response?: Message;
  reason?: string;
}

/** One transparent stream owns arbitration. Neither observer nor reconnect can
 * invent a native request, replay a reply, or answer a different thread's prompt. */
export class CodexRouter extends EventEmitter {
  private pending = new Map<string, Pending>();
  private items = new Map<string, JsonObject>();
  private closed = false;

  constructor(private write: (value: Message) => Promise<void>) {
    super();
  }

  fromServer(value: Message): void {
    if (this.closed) return;
    const p = object(value.params);
    if (value.method && value.id !== undefined && p && typeof p.threadId === 'string') {
      const key = requestKey(value.id);
      if (!this.pending.has(key) && this.pending.size < 1024) {
        const request = value as NativeRequest;
        this.pending.set(key, { request });
        this.emit('request', request, this.items.get(JSON.stringify([p.threadId, p.itemId])));
      }
    } else if (
      value.method === 'serverRequest/resolved' &&
      p &&
      (typeof p.requestId === 'string' || typeof p.requestId === 'number')
    ) {
      this.complete(requestKey(p.requestId), p.threadId);
    } else if (
      ['turn/completed', 'thread/closed', 'thread/archived'].includes(value.method ?? '') &&
      p
    ) {
      const turn = object(p.turn);
      for (const [key, pending] of this.pending) {
        if (
          pending.request.params.threadId === p.threadId &&
          (value.method !== 'turn/completed' || pending.request.params.turnId === turn?.id)
        )
          this.complete(key, p.threadId, 'The Codex turn ended before a response was confirmed.');
      }
      for (const key of this.items.keys())
        if (JSON.parse(key)[0] === p.threadId) this.items.delete(key);
    } else if (['item/started', 'item/updated'].includes(value.method ?? '') && p) {
      const item = object(p.item);
      if (
        item &&
        ['fileChange', 'commandExecution'].includes(String(item.type)) &&
        typeof item.id === 'string'
      ) {
        // Do not retain command output or reasoning in this metadata cache.
        this.items.set(
          JSON.stringify([p.threadId, item.id]),
          item.type === 'fileChange'
            ? { id: item.id, changes: item.changes }
            : { id: item.id, command: item.command, cwd: item.cwd },
        );
        if (this.items.size > 256) this.items.delete(this.items.keys().next().value!);
      }
    }
  }

  private complete(key: string, threadId: unknown, reason?: string): void {
    const pending = this.pending.get(key);
    if (!pending || pending.request.params.threadId !== threadId) return;
    this.pending.delete(key);
    this.emit('resolved', { ...pending, reason } satisfies Completion);
  }

  async fromClient(value: Message): Promise<void> {
    if (this.closed) throw new Error('Codex transport is closed');
    // Requests in each direction have separate ID spaces. Only responses can
    // compete with a bubble answer; client requests always pass unchanged.
    if (!value.method && value.id !== undefined) {
      const pending = this.pending.get(requestKey(value.id));
      if (pending) {
        if (pending.response) return;
        pending.response = value;
      }
    }
    await this.write(value);
  }

  async invoke(request: NativeRequest, result: JsonObject): Promise<{ success: boolean }> {
    const pending = this.pending.get(requestKey(request.id));
    if (this.closed || !pending || pending.request !== request || pending.response)
      return { success: false };
    const value = { id: request.id, result };
    pending.response = value;
    // Reserve before writing: a simultaneous terminal answer cannot win twice.
    // A failed/uncertain write is never retried by the mirror.
    await this.write(value);
    return { success: true };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [key, pending] of this.pending)
      this.complete(key, pending.request.params.threadId, 'The Codex connection closed.');
    this.items.clear();
    this.removeAllListeners();
  }
}
