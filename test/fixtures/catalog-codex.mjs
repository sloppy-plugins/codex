// Real Codex backend/TUI with a large catalog and seeded picker rows. No inference.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';

const args = process.argv.slice(2);
if (!args.includes('app-server')) {
  const child = spawn(process.env.SLOPPY_REAL_CODEX_BINARY, args, { stdio: 'inherit' });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  process.on('SIGINT', () => child.kill('SIGINT'));
  child.on('exit', (code) => process.exit(code ?? 1));
} else {
  const token = randomBytes(32).toString('base64url');
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const authIndex = args.indexOf('--ws-token-sha256') + 1;
  const expected = args[authIndex];
  const nativeArgs = [...args];
  nativeArgs[authIndex] = hash(token);
  const shared = process.env.SLOPPY_CODEX_TEST_SHARED_READY;
  const listener = shared ? createServer() : undefined;
  const socket = join(process.env.CODEX_HOME, 'app-server-control', 'app-server-control.sock');
  const sockets = new WebSocketServer({
    ...(listener ? { server: listener } : { host: '127.0.0.1', port: 0 }),
    maxPayload: 128 * 1024 * 1024,
    verifyClient: ({ req }) =>
      !req.headers.origin &&
      (shared || hash((req.headers.authorization ?? '').replace(/^Bearer /, '')) === expected),
  });
  if (listener) {
    mkdirSync(join(process.env.CODEX_HOME, 'app-server-control'), { recursive: true });
    listener.listen(socket);
  }
  await once(sockets, 'listening');
  const child = spawn(process.env.SLOPPY_REAL_CODEX_BINARY, nativeArgs, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let endpoint,
    startup = '',
    crashed = false;
  const threads = [];
  async function announce() {
    if (process.env.SLOPPY_CODEX_TEST_PICKERS) {
      const seed = new WebSocket(endpoint, { headers: { authorization: `Bearer ${token}` } });
      await once(seed, 'open');
      const rpc = async (id, method, params) => {
        const reply = new Promise((resolve, reject) => {
          const receive = (data) => {
            const value = JSON.parse(data.toString());
            if (value.id !== id) return;
            seed.off('message', receive);
            if (value.error) reject(new Error(JSON.stringify(value.error)));
            else resolve(value.result);
          };
          seed.on('message', receive);
        });
        seed.send(JSON.stringify({ id, method, params }));
        return reply;
      };
      await rpc(0, 'initialize', {
        clientInfo: { name: 'sloppy_fixture', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      seed.send(JSON.stringify({ method: 'initialized' }));
      for (let id = 1; id <= 2; id++) {
        const result = await rpc(id, 'thread/start', { cwd: process.cwd() });
        await rpc(id + 10, 'thread/inject_items', {
          threadId: result.thread.id,
          items: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: `Fixture conversation ${id}` }],
            },
          ],
        });
        threads.push({
          ...result.thread,
          name: `Fixture conversation ${id}`,
          preview: `Fixture conversation ${id}`,
        });
      }
      // The injected fixture history is persisted without a model turn.
    }
    if (shared) writeFileSync(shared, JSON.stringify(threads.map((thread) => thread.id)));
    else console.error(`listening on: ws://127.0.0.1:${sockets.address().port}`);
  }
  child.stderr.on('data', (data) => {
    if (endpoint) {
      process.stderr.write(data);
      return;
    }
    startup += data.toString();
    endpoint = /listening on: (ws:\/\/127\.0\.0\.1:\d+)/.exec(startup)?.[1];
    if (endpoint)
      void announce().catch((error) => {
        console.error(error);
        process.exit(1);
      });
  });
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  process.on('SIGINT', () => child.kill('SIGINT'));
  child.on('error', () => process.exit(1));
  child.on('exit', (code) => {
    if (!endpoint) process.stderr.write(startup);
    process.exit(crashed ? 47 : (code ?? 1));
  });
  const progress = {
    catalog_bytes: 0,
    thread_started: false,
    resumed_ids: [],
    model_turns: 0,
    connections: 0,
    thread_lists: 0,
    renames: 0,
  };
  const save = () =>
    writeFileSync(process.env.SLOPPY_CODEX_TEST_PROGRESS, JSON.stringify(progress));
  const catalog = {
    marketplaces: [
      {
        name: 'fixture',
        path: null,
        interface: null,
        plugins: Array.from({ length: 10_000 }, (_, id) => ({
          id: `fixture-${id}`,
          remotePluginId: null,
          version: '0.0.0',
          localVersion: null,
          name: `Fixture ${id}`,
          shareContext: null,
          source: { type: 'remote' },
          installed: false,
          installedAt: null,
          enabled: false,
          installPolicy: 'AVAILABLE',
          installPolicySource: null,
          mustShowInstallationInterstitial: null,
          authPolicy: 'ON_USE',
          availability: 'AVAILABLE',
          disabledReason: null,
          eligiblePlanTypes: null,
          keywords: [],
          interface: {
            displayName: `Fixture ${id}`,
            shortDescription: 'Transport fixture',
            longDescription: 'Catalog metadata. '.repeat(120),
            developerName: null,
            category: null,
            capabilities: [],
            websiteUrl: null,
            privacyPolicyUrl: null,
            termsOfServiceUrl: null,
            defaultPrompt: [],
            brandColor: null,
            composerIcon: null,
            composerIconUrl: null,
            logo: null,
            logoDark: null,
            logoUrl: null,
            logoUrlDark: null,
            screenshots: [],
            screenshotUrls: [],
          },
        })),
      },
    ],
    marketplaceLoadErrors: [],
    featuredPluginIds: [],
  };
  sockets.on('connection', (client) => {
    progress.connections++;
    save();
    const native = new WebSocket(endpoint, {
      headers: { authorization: `Bearer ${token}` },
      maxPayload: 128 * 1024 * 1024,
    });
    const methods = new Map();
    client.pause();
    native.on('open', () => client.resume());
    client.on('message', (data) => {
      const value = JSON.parse(data.toString());
      if (value.id !== undefined && value.method)
        methods.set(JSON.stringify(value.id), value.method);
      if (value.method === 'turn/start') {
        progress.model_turns++;
        save();
      }
      native.send(data.toString());
    });
    native.on('message', (data) => {
      let value = JSON.parse(data.toString());
      const method = methods.get(JSON.stringify(value.id));
      if (value.result && method === 'plugin/list') value = { ...value, result: catalog };
      if (value.result && method === 'thread/start') progress.thread_started = true;
      if (value.result && method === 'thread/name/set') progress.renames++;
      if (value.result && method === 'thread/resume') {
        progress.resumed_ids.push(value.result.thread.id);
        threads.reverse();
      }
      if (value.result && method === 'thread/list' && threads.length) {
        progress.thread_lists++;
        value = { ...value, result: { ...value.result, data: [...threads], nextCursor: null } };
      }
      const raw = JSON.stringify(value);
      if (method === 'plugin/list')
        progress.catalog_bytes = Math.max(progress.catalog_bytes, Buffer.byteLength(raw));
      save();
      native.pause();
      client.send(raw, () => native.resume());
    });
    client.on('close', () => native.terminate());
    native.on('close', () => client.terminate());
    client.on('error', () => native.terminate());
    native.on('error', () => client.terminate());
  });
  const timer = setInterval(() => {
    if (existsSync(process.env.SLOPPY_CODEX_TEST_CRASH)) {
      crashed = true;
      child.kill('SIGKILL');
    }
  }, 50);
  child.once('exit', () => clearInterval(timer));
}
