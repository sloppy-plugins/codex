import {
  SloppySession,
  type BubblePromise,
  type JsonObject,
  type Notification,
} from '@sloppy-plugins/sdk';
import { mapRequest, type MappedRequest } from './mapping.js';
import { CodexDiagnostics, expectedDisconnect } from './diagnostics.js';
import { CodexRouter, type Completion } from './router.js';
import { requestKey, type Message, type NativeRequest } from './protocol.js';
import { CodexCompletions } from './completions.js';

interface Pending {
  request: NativeRequest;
  mapped: MappedRequest;
  bubble: BubblePromise;
  sent: boolean;
  completed: boolean;
}

export class CodexBridge {
  private pending = new Map<string, Pending>();
  private completions: CodexCompletions;
  private stopped = false;
  private report: (error: unknown) => void;

  constructor(
    readonly native: CodexRouter,
    readonly sloppy = new SloppySession({ pluginId: 'codex', application: 'codex' }),
    report?: (error: unknown) => void,
    now: () => number = Date.now,
  ) {
    this.completions = new CodexCompletions(now);
    const diagnostics = new CodexDiagnostics(sloppy);
    this.report = report ?? ((error) => diagnostics.record(error));
    native.on('request', this.onRequest);
    native.on('resolved', this.onResolved);
    sloppy.on('notification', this.onNotification);
    sloppy.on('session_lost', this.onLost);
    sloppy.on('status', this.onStatus);
  }

  private safely(work: Promise<unknown>): void {
    void work.catch((error) => {
      if (!expectedDisconnect(error)) this.report(error);
    });
  }
  private onStatus = ({ online, code }: { online: boolean; code?: string }) => {
    if (!online) this.completions.disconnected();
    if (!online && code && code !== 'service_unavailable')
      this.report(Object.assign(new Error('Sloppy connection failed'), { code }));
  };
  private onLost = () => {
    this.pending.clear();
    this.completions.sessionLost();
  };
  private onRequest = (request: NativeRequest, item?: JsonObject) => {
    if (this.stopped || !this.sloppy.online) return;
    try {
      const mapped = mapRequest(request, item);
      if (!mapped) return;
      const key = requestKey(request.id);
      if (this.pending.has(key)) return;
      const bubble = this.sloppy.send(mapped.content);
      const pending = { request, mapped, bubble, sent: false, completed: false };
      this.pending.set(key, pending);
      // Consume both promises. Dismissal closes only the mirror, never Codex.
      void bubble.catch((error) => {
        if (this.pending.get(key) === pending) this.pending.delete(key);
        if (!expectedDisconnect(error)) this.report(error);
      });
      this.safely(bubble.created);
    } catch (error) {
      this.report(error);
    }
  };
  private onResolved = (completion: Completion) => {
    const key = requestKey(completion.request.id),
      pending = this.pending.get(key);
    if (!pending || pending.request !== completion.request || this.stopped) return;
    pending.completed = true;
    this.safely(
      pending.bubble.created
        .then(async () => {
          if (this.stopped || this.pending.get(key) !== pending) return;
          if (completion.response && 'result' in completion.response && !completion.reason)
            await this.sloppy.resolve(pending.bubble.id, {
              value: completion.response.result,
              selected_choice_ids: [],
            });
          else
            await this.sloppy.dismiss(
              pending.bubble.id,
              completion.reason ?? 'Codex cleared this request.',
            );
        })
        .finally(() => {
          if (this.pending.get(key) === pending) this.pending.delete(key);
        }),
    );
  };
  private onNotification = (item: Notification) => {
    for (const [key, pending] of this.pending)
      if (pending.bubble.id === item.id) {
        this.safely(this.observe(key, pending, item));
        break;
      }
  };
  private async observe(key: string, pending: Pending, item: Notification): Promise<void> {
    if (this.stopped || pending.completed) return;
    if (['resolved', 'cancelled'].includes(item.state)) {
      this.pending.delete(key);
      return;
    }
    if (item.state !== 'submitted' || !item.resolution || pending.sent) return;
    pending.sent = true;
    let success = false;
    try {
      const result = pending.mapped.answer(item.resolution.answer);
      if (this.stopped || pending.completed || this.pending.get(key) !== pending) return;
      success = (await this.native.invoke(pending.request, result)).success;
    } catch (error) {
      this.report(error);
    }
    if (this.stopped || pending.completed || this.pending.get(key) !== pending) return;
    await this.sloppy.acknowledge(
      item.id,
      success ? 'accepted' : 'rejected',
      success
        ? null
        : 'Codex could not accept this response. Check the native choices or answer in the terminal.',
    );
    if (!success && this.pending.get(key) === pending) {
      pending.sent = false;
      await this.observe(key, pending, await this.sloppy.get(item.id));
    }
  }

  /** Observe TUI requests so daemon background work cannot claim a completion. */
  observeClient(value: Message): void {
    if (!this.stopped) this.completions.observeClient(value);
  }

  notification(value: Message): void {
    if (this.stopped) return;
    const notice = this.completions.observeServer(value, this.sloppy.online);
    if (!notice) return;
    try {
      const bubble = this.sloppy.send({
        kind: notice.failed ? 'error' : 'information',
        title: notice.failed ? 'Codex could not finish' : 'Codex finished',
        message: notice.message,
        requires_response: false,
        origin: {
          application: 'codex',
          plugin: 'codex',
          instance: 'sdk',
          session_id: notice.threadId,
        },
      });
      this.safely(bubble);
      this.safely(bubble.created);
    } catch (error) {
      this.report(error);
    }
  }

  close(closeSession = true): void {
    if (this.stopped) return;
    this.stopped = true;
    if (!closeSession)
      for (const pending of this.pending.values())
        this.safely(
          pending.bubble.created.then(() =>
            this.sloppy.dismiss(pending.bubble.id, 'The Codex connection closed.'),
          ),
        );
    this.pending.clear();
    this.completions.clear();
    this.native.off('request', this.onRequest);
    this.native.off('resolved', this.onResolved);
    this.sloppy.off('notification', this.onNotification);
    this.sloppy.off('session_lost', this.onLost);
    this.sloppy.off('status', this.onStatus);
    if (closeSession) this.sloppy.close();
  }
}
