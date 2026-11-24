import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { SloppySession } from '@sloppy-plugins/sdk';
import manifest from '../plugin.json' with { type: 'json' };
import { CodexBridge } from './bridge.js';
import { CodexDiagnostics } from './diagnostics.js';
import { sharedBackend, startBackend } from './backend.js';
import { startProxy } from './proxy.js';
import { CodexRouter } from './router.js';
import { serverArguments } from './options.js';
import { startTerminal, terminalGuard } from './terminal.js';

async function terminate(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const ended = once(child, 'exit').catch(() => {});
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 2_000);
  try {
    await ended;
  } finally {
    clearTimeout(timer);
  }
}

export async function launch(args = process.argv.slice(2)): Promise<number> {
  if (!process.env.SLOPPY_EXECUTION_DIR || !process.env.SLOPPY_EXECUTION_ID)
    throw new Error(
      'Start this plugin with `sloppy codex`; its launcher needs the CLI’s private execution environment.',
    );
  const binary = process.env.CODEX_BINARY || 'codex';
  // A plain help/version request must remain usable without a running service.
  if (args.some((arg) => ['--version', '-V', '--help', '-h'].includes(arg))) {
    const child = spawn(binary, args, { stdio: 'inherit' });
    const [code, signal] = await once(child, 'exit');
    return typeof code === 'number' ? code : signal === 'SIGINT' ? 130 : 1;
  }
  const serverArgs = serverArguments(args);
  const session = new SloppySession({
    pluginId: 'codex',
    application: 'codex',
    descriptor: manifest.plugin,
  });
  const diagnostics = new CodexDiagnostics(session);
  let backend: ChildProcess | undefined, terminal: ChildProcess | undefined;
  let failed: unknown,
    stopping = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreTerminal: (() => void) | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void proxy?.close();
    terminal?.kill('SIGTERM');
    backend?.kill('SIGTERM');
    stopTimer = setTimeout(() => {
      terminal?.kill('SIGKILL');
      backend?.kill('SIGKILL');
    }, 2_000);
    stopTimer.unref();
  };
  const fail = (error: unknown) => {
    if (stopping) return;
    failed ??= error;
    diagnostics.record(error);
    stop();
  };
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    restoreTerminal = terminalGuard();
    let endpoint = await sharedBackend();
    let token: string | undefined;
    if (!endpoint) {
      const server = startBackend(binary, serverArgs);
      backend = server.child;
      token = server.token;
      backend.on('error', fail);
      backend.on('exit', (code, signal) => {
        if (!stopping) fail(server.failure(code, signal));
      });
      endpoint = await server.ready;
    }
    if (failed) throw failed;
    proxy = await startProxy(
      endpoint,
      token,
      (write) => {
        const router = new CodexRouter(write);
        const bridge = new CodexBridge(router, session);
        return {
          fromClient(value) {
            bridge.observeClient(value);
            return router.fromClient(value);
          },
          fromServer(value) {
            try {
              router.fromServer(value);
              bridge.notification(value);
            } catch (error) {
              diagnostics.record(error);
            }
          },
          close() {
            router.close();
            bridge.close(false);
          },
        };
      },
      fail,
    );
    const tui = startTerminal(
      binary,
      ['--remote', proxy.endpoint, '--remote-auth-token-env', 'SLOPPY_CODEX_PROXY_TOKEN', ...args],
      { ...process.env, SLOPPY_CODEX_PROXY_TOKEN: proxy.token },
      proxy.endpoint,
    );
    terminal = tui.child;
    const [code, signal] = await once(terminal, 'close');
    await tui.drained;
    if (failed) throw failed;
    return typeof code === 'number' ? code : signal === 'SIGINT' ? 130 : 1;
  } finally {
    stopping = true;
    session.close();
    await proxy?.close();
    await Promise.all([terminate(terminal), terminate(backend)]);
    clearTimeout(stopTimer);
    restoreTerminal?.();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

// This file is a bundle entry point; library exports live in index.ts.
void launch().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    new CodexDiagnostics().record(error, 'launcher');
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    const description =
      code === 'ENOENT'
        ? "The 'codex' command was not found. Install Codex CLI and check that `codex --version` works, or set CODEX_BINARY."
        : code === 'EACCES'
          ? "The 'codex' command is not executable. Check its permissions and PATH."
          : error instanceof Error
            ? error.message
            : 'Could not start Codex.';
    process.stderr.write(`sloppy codex: ${description}\n`);
    process.exitCode = 1;
  },
);
