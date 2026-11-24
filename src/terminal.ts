import { spawn, spawnSync } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { TerminalOutput } from './terminal-output.js';

export function startTerminal(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  endpoint: string,
) {
  // macOS's script(1) supplies a real PTY to Codex while allowing us to replace
  // its ephemeral proxy footer. Quiet mode records nothing (/dev/null), forwards
  // terminal resize/input, and preserves the native command's exit status.
  if (
    process.platform === 'darwin' &&
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    !args.includes('--no-alt-screen')
  ) {
    const child = spawn('/usr/bin/script', ['-q', '-e', '-F', '/dev/null', binary, ...args], {
      stdio: ['inherit', 'pipe', 'inherit'],
      env,
    });
    const output = new TerminalOutput(endpoint);
    const drained = finished(output);
    // Install a rejection handler immediately; launch awaits it after child exit.
    void drained.catch(() => {});
    child.stdout!.pipe(output).pipe(process.stdout, { end: false });
    return { child, drained };
  }
  return { child: spawn(binary, args, { stdio: 'inherit', env }), drained: Promise.resolve() };
}

/** Capture before the TUI changes the shared terminal. A killed native process
 * cannot run its own cleanup, so its parent must restore input and mouse modes. */
export function terminalGuard() {
  const input = process.stdin;
  const output = process.stdout;
  let saved: string | undefined;
  if (input.isTTY && process.platform !== 'win32') {
    const state = spawnSync('stty', ['-g'], { stdio: [0, 'pipe', 'ignore'], encoding: 'utf8' });
    if (state.status === 0 && state.stdout.trim()) saved = state.stdout.trim();
  }
  return () => {
    if (saved) spawnSync('stty', [saved], { stdio: [0, 'ignore', 'ignore'] });
    if (output.isTTY) {
      // Mouse tracking is terminal-emulator state, independent of termios.
      // Disable every mode Codex enables before returning control to the shell.
      output.write(
        '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l' +
          '\x1b[?1007l\x1b[?2004l\x1b[?1004l\x1b[<u\x1b[=0u\x1b[>4;0m' +
          '\x1b[?2026l\x1b[?1049l\x1b[0m\x1b[?25h',
      );
    }
  };
}
