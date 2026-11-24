/** Forward server-owned configuration without changing the user's policies.
 * Model, cwd, sandbox, and approval settings also remain on the native TUI's
 * thread/start request, which the proxy forwards unchanged. */
export function serverArguments(args: string[]): string[] {
  const result: string[] = [];
  const values = new Set(['-c', '--config', '--enable', '--disable']);
  const nativeValues = new Set([
    '--model',
    '-m',
    '--sandbox',
    '-s',
    '--ask-for-approval',
    '-a',
    '--cd',
    '-C',
    '--image',
    '-i',
    '--add-dir',
    '--local-provider',
  ]);
  let foundPrompt = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === '-p' || arg === '--profile' || /^--profile=|^-p.+/.test(arg))
      throw new Error(
        'Codex app-server does not support named profiles. Use explicit --config overrides with sloppy codex, or run codex --profile directly.',
      );
    if (/^--remote(?:=|$)|^--remote-auth-token-env(?:=|$)|^--no-daemon$/.test(arg))
      throw new Error(
        'The Sloppy adapter manages Codex’s transport. Omit --remote, --remote-auth-token-env, and --no-daemon.',
      );
    if (values.has(arg)) {
      const value = args[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      result.push(arg, value);
    } else if (/^--(?:config|enable|disable)=|^-c.+/.test(arg) || arg === '--strict-config')
      result.push(arg);
    else if (nativeValues.has(arg)) i++;
    else if (!arg.startsWith('-') && !foundPrompt) {
      foundPrompt = true;
      if (
        [
          'exec',
          'e',
          'review',
          'login',
          'logout',
          'mcp',
          'plugin',
          'app-server',
          'remote-control',
          'agents',
          'queue',
          'archive',
          'delete',
          'unarchive',
          'migrate-rollouts',
          'migrate-nfs-db',
          'cloud',
          'exec-server',
          'app',
          'completion',
          'update',
          'doctor',
          'sandbox',
          'debug',
          'apply',
          'a',
          'features',
          'help',
        ].includes(arg)
      )
        throw new Error(
          `Use codex ${arg} directly. The Sloppy adapter mirrors interactive Codex, resume, and fork conversations.`,
        );
    }
  }
  return result;
}
