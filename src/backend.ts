import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';

/** Let Codex allocate the port and authenticate every connection before RPC. */
export function startBackend(binary: string, args: string[]) {
  const token = randomBytes(32).toString('base64url');
  const child = spawn(
    binary,
    [
      ...args,
      'app-server',
      '--listen',
      'ws://127.0.0.1:0',
      '--ws-auth',
      'capability-token',
      '--ws-token-sha256',
      createHash('sha256').update(token).digest('hex'),
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let tail = '';
  child.stderr!.on('data', (data: Buffer) => {
    tail = (tail + data.toString()).slice(-8192);
  });
  const failure = (code: number | null, signal: NodeJS.Signals | null) => {
    const lines = tail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line &&
          !/^(?:codex app-server \(WebSockets\)|listening on:|readyz:|healthz:|note: binds localhost)/.test(
            line,
          ),
      );
    const detail = lines.find((line) => /error|fatal|panic|failed/i.test(line)) ?? lines.at(-1);
    return new Error(
      `Codex app-server stopped (${signal ?? `exit ${code ?? 'unknown'}`}).${detail ? ' ' + detail.slice(0, 600) : ''}`,
    );
  };
  const ready = new Promise<string>((resolve, reject) => {
    let startup = '';
    const timer = setTimeout(
      () =>
        finish(
          new Error('Codex app-server did not announce its WebSocket listener within 15 seconds.'),
        ),
      15_000,
    );
    const finish = (error?: Error, endpoint?: string) => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      child.stderr!.off('data', onData);
      if (error) reject(error);
      else resolve(endpoint!);
    };
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(failure(code, signal));
    const onData = (data: Buffer) => {
      startup = (startup + data.toString()).slice(-65536);
      const endpoint = /listening on: (ws:\/\/127\.0\.0\.1:\d+)/.exec(startup)?.[1];
      if (endpoint) finish(undefined, endpoint);
    };
    child.on('error', onError);
    child.on('exit', onExit);
    child.stderr!.on('data', onData);
  });
  // This is a private transport helper, not another user-facing CLI. Drain its
  // output without printing listener URLs, health endpoints or SSH hints.
  // Real startup/exit failures are reported by ready/the launcher.
  child.stderr!.resume();
  return { child, ready, token, failure };
}

/** Reuse the native daemon's writer ownership. Never stop or restart it. */
export async function sharedBackend(): Promise<string | undefined> {
  if (process.platform === 'win32') return;
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const socket = resolve(home, 'app-server-control', 'app-server-control.sock');
  if (!existsSync(socket)) return;
  const endpoint = `ws+unix:${socket}:/`;
  return new Promise((resolve, reject) => {
    const connection = new WebSocket(endpoint, { perMessageDeflate: false });
    const timer = setTimeout(() => {
      connection.terminate();
      reject(new Error('The existing Codex app-server did not accept a local connection.'));
    }, 3_000);
    connection.on('open', () => {
      clearTimeout(timer);
      connection.close();
      resolve(endpoint);
    });
    connection.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // A stale socket can remain after a daemon stops. Start an owned server
      // only when there is no live owner, never after an authorization error.
      if (['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(error.code ?? '')) resolve(undefined);
      else reject(error);
    });
  });
}
