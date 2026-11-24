import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { SessionLog, connectionPath, type SloppySession } from '@sloppy-plugins/sdk';

const codes = [
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EACCES',
  'EPERM',
  'ENOENT',
  'service_unavailable',
  'session_lost',
  'closed',
  'plugin_disabled',
  'protocol_error',
  'plugin_version_mismatch',
  'identity_error',
  'server_trust_required',
  'server_identity_changed',
];

export function expectedDisconnect(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['service_unavailable', 'session_lost', 'closed', 'dismissed'].includes(String(error.code))
  );
}

/** Private, bounded SDK logs contain codes, never prompts, paths, or answers. */
export class CodexDiagnostics {
  private readonly id = randomUUID();
  constructor(private readonly session?: Pick<SloppySession, 'diagnosticFile'>) {}
  record(error: unknown, operation: 'bridge' | 'launcher' = 'bridge'): void {
    if (expectedDisconnect(error)) return;
    const code =
      error instanceof Error && 'code' in error && codes.includes(String(error.code))
        ? String(error.code)
        : 'other';
    try {
      const file = this.session?.diagnosticFile;
      const directory = file
        ? dirname(file)
        : join(dirname(connectionPath()), 'logs', 'client-sessions');
      new SessionLog(directory, this.id).record(
        file ? basename(file, '.log') : this.id,
        'adapter_error',
        { operation, code },
      );
    } catch {
      // A diagnostics failure must never interrupt Codex's transport or terminal.
    }
  }
}
