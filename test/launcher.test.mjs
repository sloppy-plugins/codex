import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, cp, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startBackend } from '../dist/index.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sloppy-codex-launch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundle = join(directory, 'package');
  await cp(new URL('../build/package', import.meta.url), bundle, { recursive: true });
  const env = {
    ...process.env,
    HOME: directory,
    CODEX_HOME: directory,
    APPDATA: directory,
    XDG_DATA_HOME: directory,
    SLOPPY_EXECUTION_DIR: directory,
    SLOPPY_EXECUTION_ID: 'test-launch',
    SLOPPY_CONNECTION_FILE: join(directory, 'connection.json'),
  };
  return { directory, bundle, env };
}
async function execute(t, bundle, env, args = []) {
  const child = spawn(process.execPath, [join(bundle, 'dist/launch.mjs'), ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  const [code, signal] = await once(child, 'exit');
  return { code, signal, stdout, stderr };
}
test(
  'copied distribution runs offline without node_modules, preserves native responses, and cleans up its app-server',
  { skip: process.platform === 'win32', timeout: 15_000 },
  async (t) => {
    const { directory, bundle, env } = await fixture(t),
      binary = join(directory, 'fake codex');
    await writeFile(
      binary,
      `#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import WebSocket, {WebSocketServer} from ${JSON.stringify(import.meta.resolve('ws'))};
const args=process.argv.slice(2);
if(args.includes('app-server')) {
  const expected=args[args.indexOf('--ws-token-sha256')+1];
  const server=new WebSocketServer({host:'127.0.0.1',port:0,verifyClient:({req})=>createHash('sha256').update(req.headers.authorization.slice(7)).digest('hex')===expected});
  server.on('listening',()=>console.error('codex app-server (WebSockets)\\n  listening on: ws://127.0.0.1:'+server.address().port+'\\n  readyz: http://127.0.0.1:4567/readyz\\n  healthz: http://127.0.0.1:4567/healthz\\n  note: binds localhost only (use SSH port-forwarding for remote access)'));
  server.on('connection',ws=>{
    const send=value=>ws.send(JSON.stringify(value));
    ws.on('message',line=>{
      const m=JSON.parse(line.toString());
      if(m.method==='initialize')send({id:m.id,result:{userAgent:'fake-codex'}});
      if(m.method==='thread/start') {
        send({id:m.id,result:{thread:{id:'thread'}}});
        send({id:100,method:'item/commandExecution/requestApproval',params:{threadId:'thread',turnId:'turn',itemId:'item',command:'echo test'}});
      }
      if(m.id===100&&m.result){send({method:'serverRequest/resolved',params:{threadId:'thread',requestId:100}});}
    });
  });
  process.on('SIGTERM',()=>{writeFileSync(${JSON.stringify(join(directory, 'backend-stopped'))},'stopped');process.exit(0);});
} else {
  const endpoint=args[args.indexOf('--remote')+1],name=args[args.indexOf('--remote-auth-token-env')+1];
  const ws=new WebSocket(endpoint,{headers:{authorization:'Bearer '+process.env[name]}});
  ws.on('open',()=>ws.send(JSON.stringify({id:0,method:'initialize',params:{clientInfo:{name:'native-tui'},capabilities:null}})));
  ws.on('message',data=>{const m=JSON.parse(data);
    if(m.id===0&&m.result){ws.send(JSON.stringify({method:'initialized'}));ws.send(JSON.stringify({id:1,method:'thread/start',params:{}}));}
    if(m.method==='item/commandExecution/requestApproval')ws.send(JSON.stringify({id:m.id,result:{decision:'decline'}}));
    if(m.method==='serverRequest/resolved'){console.log('Native terminal answered');ws.close();}
  });
  ws.on('close',()=>process.exit(0));
}
`,
    );
    await chmod(binary, 0o755);
    const result = await execute(t, bundle, { ...env, CODEX_BINARY: binary });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Native terminal answered/);
    assert.doesNotMatch(result.stderr, /Sloppy|ENOENT|Unhandled/);
    assert.doesNotMatch(result.stderr, /listening on:|readyz:|healthz:|SSH port-forwarding/);
    assert.equal(await readFile(join(directory, 'backend-stopped'), 'utf8'), 'stopped');
  },
);
test(
  'native startup failures remain actionable without helper banners',
  { skip: process.platform === 'win32', timeout: 10_000 },
  async (t) => {
    const { directory, bundle, env } = await fixture(t),
      binary = join(directory, 'bad-codex');
    await writeFile(
      binary,
      '#!/usr/bin/env node\nconsole.error("codex app-server (WebSockets)\\nError: invalid configuration fixture"); process.exit(23);\n',
    );
    await chmod(binary, 0o755);
    const result = await execute(t, bundle, { ...env, CODEX_BINARY: binary });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /exit 23.*invalid configuration fixture/);
    assert.doesNotMatch(result.stderr, /codex app-server \(WebSockets\)|at .*\.mjs:/);
  },
);
test('backend startup failures preserve their exit code and error on every platform', async (t) => {
  const backend = startBackend(process.execPath, [
    '--eval',
    'console.error("codex app-server (WebSockets)\\nError: invalid configuration fixture"); process.exit(23);',
    '--',
  ]);
  t.after(() => {
    if (backend.child.exitCode === null && backend.child.signalCode === null) {
      backend.child.kill('SIGKILL');
    }
  });
  await assert.rejects(backend.ready, /exit 23.*invalid configuration fixture/);
});
test(
  'missing native executable produces a useful startup error and exits',
  { timeout: 10_000 },
  async (t) => {
    const { directory, bundle, env } = await fixture(t);
    const result = await execute(t, bundle, {
      ...env,
      CODEX_BINARY: join(directory, 'not-installed'),
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Install Codex CLI/);
    assert.doesNotMatch(result.stderr, /at .*\.mjs:/);
  },
);
test('direct launcher reports the required Sloppy environment', { timeout: 10_000 }, async (t) => {
  const { bundle, env } = await fixture(t);
  delete env.SLOPPY_EXECUTION_DIR;
  const result = await execute(t, bundle, env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /sloppy codex/);
});
