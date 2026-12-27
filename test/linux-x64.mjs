import metadata from '../package.json' with { type: 'json' };
import { pairing } from './pairing.mjs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { journal } from '../dist/local.js';
import { serviceKey } from '../dist/service.js';
import { fixture, put, saved, until } from './helpers.mjs';

const session = '11111111-2222-4333-8444-555555555555';
const token = 'synthetic-private-token';
const harness = `#!/bin/sh
set -eu
[ "$OWNER_SETTING" = approved ]
[ -z "\${LOHIHANA_TOKEN-}\${NODE_EXTRA_CA_CERTS-}\${INVOCATION_ID-}" ]
if [ "$1" = --version ]; then
  echo 'codex-cli 0.179.0'
  exit
fi
[ "$2" = 'literal $HOME %h' ]
printf '%s\\n' "$1" >> starts
/bin/cat > handoff
echo 'secret-output' >&2
echo '{"type":"thread.started","thread_id":"${session}"}'
if [ -f hold ]; then
  while [ -f hold ]; do /bin/sleep 0.02; done
  echo '{"type":"turn.completed"}'
else
  echo '{"type":"turn.failed"}'
  exit 1
fi
`;

async function setup(t) {
  const { config: c, root, cleanup } = fixture();
  const file = name => join(c.cwd, name);
  const read = name => readFileSync(file(name), 'utf8');
  const bin = file('bin %h');
  const binary = join(bin, 'lohihana');
  mkdirSync(bin);
  copyFileSync(new URL('../dist/lohihana', import.meta.url), binary);
  const cfg = join(root, 'config $HOME');
  const native = file('native');
  put(native, harness);
  chmodSync(native, 0o700);
  c.fresh = [native, 'fresh', 'literal $HOME %h'];
  c.resume = [native, 'resume', 'literal $HOME %h', '{session}'];
  const cert = file('cert');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', file('key'), '-out', cert],
    { stdio: 'ignore' });
  const requests = [];
  let respond = () => ({});
  const server = createServer({ key: read('key'), cert: read('cert') }, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const args = params.arguments;
    requests.push({ args, time: Date.now() });
    const tools = ['query/wake', 'get/assignment', 'act/assignment_ack', 'note/return', 'get/mention', 'act/mention_ack'].map(entry => {
      const [family, op] = entry.split('/');
      return { name: 'taskctl_' + family, inputSchema: { properties: { op: { enum: [op] } } } };
    });
    const value = args?.op === 'whoami' ? { tenant_id: c.tenant, agent_id: c.agentId, handle: c.agent }
      : args && respond(args);
    const result = method === 'tools/list' ? { tools }
      : { isError: value.code === 'busy', content: [{ type: 'text', text: JSON.stringify(value) }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  c.endpoint = 'https://127.0.0.1:' + server.address().port + '/mcp';
  put(cfg, JSON.stringify(c));
  const env = { HOME: c.cwd, PATH: bin, NODE_EXTRA_CA_CERTS: cert };
  const running = new Set();
  function launch(args = [], command = binary, environment = env) {
    const child = spawn(command, args, { env: environment, cwd: c.cwd, detached: true, timeout: 20000, killSignal: 'SIGKILL' });
    running.add(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    const events = [];
    createInterface({ input: child.stderr }).on('line', line => {
      stderr += line;
      if (line.startsWith('{')) events.push(JSON.parse(line));
    });
    const done = once(child, 'close').then(([code, signal]) => {
      running.delete(child);
      assert.doesNotMatch(stderr + stdout, /synthetic-private-token|secret-output/);
      return { code, signal, stdout, stderr };
    });
    return { child, done, events, wait: event => until(() => events.some(e => e.event === event)) };
  }
  t.after(async () => {
    for (const child of running) process.kill(-child.pid, 'SIGKILL');
    await Promise.all([...running].map(child => once(child, 'close')));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    cleanup();
  });
  const listen = ['listen', '--config', cfg];
  return { c, cfg, file, read, binary, env, requests, launch, listen, handle: fn => { respond = fn; } };
}

test('private inputs and explicit trust only, despite project files and runtime flags', async t => {
  const { c, cfg, file, env, requests, launch, listen } = await setup(t);
  put(file('preload.js'), 'process.exit(77)');
  put(file('bunfig.toml'), 'preload = ["./preload.js"]');
  put(file('.bunfig.toml'), 'preload = ["./preload.js"]');
  put(file('.env'), 'LOHIHANA_TOKEN=from-dotenv\nNODE_TLS_REJECT_UNAUTHORIZED=0');
  for (const name of ['package.json', 'tsconfig.json']) put(file(name), 'invalid json');
  const check = [...listen, 'check'];
  assert.deepEqual(await launch(['--version']).done, { code: 0, signal: null, stdout: metadata.version + '\n', stderr: '' });
  const noTrust = await launch(check, undefined, { ...env, NODE_EXTRA_CA_CERTS: undefined }).done;
  assert.equal(noTrust.code, 1);
  assert.equal(JSON.parse(noTrust.stderr).listenerAccess, 'transient');
  put(cfg, JSON.stringify({ ...c, tokenFile: undefined }));
  assert.match((await launch(check).done).stderr, /usage:/);
  put(cfg, JSON.stringify(c));
  const link = file('link');
  symlinkSync(cfg, link);
  for (const args of [['listen', 'check', '--config', link], [...check, '--kinds', 'other'],
    [...check, '--preload', './preload.js'], ['--eval', 'process.exit(77)'], ['--version', 'extra']]) {
    const result = await launch(args).done;
    assert.equal(result.code, 1);
    assert.match(result.stderr, /usage:/);
    assert.equal(result.stdout, '');
  }
  chmodSync(cfg, 0o644);
  assert.equal((await launch(check).done).code, 1);
  chmodSync(cfg, 0o600);
  assert.equal(requests.length, 0);
  const result = await launch(check).done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).fresh, '0.179.0');
  assert.deepEqual(requests.map(r => r.args?.op), ['whoami', undefined]);
  assert.ok(!existsSync(c.stateDir) && !existsSync(file('starts')));
});

function offer({ c, requests, handle }, busy = false) {
  const pointer = { kind: 'assignment', task_id: 7, generation: 1 };
  let state = 'pending';
  const writes = op => requests.filter(r => r.args.op === op);
  handle(({ op }) => {
    if (op === 'wake') return { items: state === 'pending' ? [pointer] : [], more: false, cursor: '' };
    if (op === 'task') return { id: 7, status: 'active', blockers: [] };
    if (op === 'assignment') return { generation: 1, assignee: { name: c.agent, type: 'agent' },
      cause: 'assigned', brief: 'ab1.' + 'a'.repeat(64), state, wake: 'ready' };
    assert.ok(op === 'assignment_ack' || op === 'return');
    if (busy && writes(op).length === 1) return { code: 'busy' };
    state = 'acknowledged';
    return { id: 7, revision: 2 };
  });
  return { pointer, writes };
}

for (const fail of [false, true]) test('standalone command only polls, including restart after '
    + (fail ? 'failure' : 'success'), async t => {
  const { c, cfg, file, read, launch, listen, requests, handle } = await setup(t);
  c.harness = 'command';
  delete c.resume;
  put(cfg, JSON.stringify(c));
  const pointer = { event_id: session, kind: 'assignment', task_id: 7, generation: 1, created_at: '2026-09-08 10:15:00' };
  handle(({ op }) => {
    assert.equal(op, 'wake');
    return { items: [{ ...pointer, description: 'secret-output' }], more: false, cursor: '' };
  });
  if (!fail) put(file('hold'));
  const run = launch(listen);
  await until(() => existsSync(file('handoff')) && read('handoff').endsWith('\n'));
  assert.equal(read('handoff'), JSON.stringify(pointer) + '\n');
  if (!fail) unlinkSync(file('hold'));
  await run.wait(fail ? 'notification-failed' : 'notified');
  run.child.kill('SIGTERM');
  assert.equal((await run.done).code, 0);
  assert.equal(saved(c).notifications[session].accepted, !fail);
  const count = requests.length;
  const restart = launch(listen);
  await until(() => requests.length >= count + 2);
  await sleep(150);
  restart.child.kill('SIGTERM');
  assert.equal((await restart.done).code, 0);
  assert.deepEqual(requests.slice(count).map(r => r.args.op), ['whoami', 'wake']);
  assert.equal(read('starts'), 'fresh\n');
  assert.deepEqual(saved(c).sessions, {});
  assert.deepEqual(saved(c).attempts, {});
});

for (const restart of [false, true]) test('busy acknowledgment and failure return with '
  + (restart ? 'restart' : 'backoff'), async t => {
  const f = await setup(t);
  const { c, file, read, launch, listen } = f;
  const { pointer, writes } = offer(f, true);
  const first = launch(listen);
  await first.wait('transient');
  assert.equal(first.events.at(-1).retryMs, 1000);
  const key = saved(c).attempts[7].key;
  assert.ok(key && !existsSync(file('starts')));
  async function crash(listener) {
    listener.child.kill('SIGKILL');
    assert.equal((await listener.done).signal, 'SIGKILL');
    return launch(listen);
  }
  const second = restart ? await crash(first) : first;
  await until(() => second.events.filter(e => e.event === 'transient').length === (restart ? 1 : 2));
  const reportKey = saved(c).attempts[7].reportKey;
  assert.ok(reportKey && reportKey !== key);
  const last = restart ? await crash(second) : second;
  await last.wait('reported');
  last.child.kill('SIGTERM');
  assert.equal((await last.done).code, 0);
  for (const [op, id] of [['assignment_ack', key], ['return', reportKey]]) {
    const sent = writes(op);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0].args, sent[1].args);
    assert.equal(sent[0].args.idempotency_key, id);
    if (!restart) assert.ok(sent[1].time - sent[0].time >= 1000);
  }
  assert.equal(read('starts'), 'fresh\n');
  assert.deepEqual(JSON.parse(read('handoff').split('\n')[1]), pointer);
  assert.deepEqual(saved(c).attempts, {});
  assert.equal(saved(c).sessions[7].id, session);
  assert.equal(statSync(c.stateDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(c.stateDir, 'state.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(c.stateDir, 'state.json'), 'utf8'), /secret-output|synthetic-private-token/);
  journal(c).close();
});

for (const signal of ['SIGTERM', 'SIGINT']) test(signal + ' with an active native process', async t => {
  const f = await setup(t);
  const { c, file, read, launch, listen } = f;
  offer(f);
  put(file('hold'));
  const runner = launch(listen);
  await runner.wait('session');
  assert.equal(saved(c).attempts[7].phase, 'launched');
  const competing = await launch(listen).done;
  assert.equal(competing.code, 2);
  runner.child.kill(signal);
  if (signal === 'SIGTERM') {
    await sleep(100);
    assert.equal(runner.child.exitCode, null);
    unlinkSync(file('hold'));
    await runner.wait('clean');
    assert.deepEqual(saved(c).attempts, {});
  } else {
    await runner.wait('failed');
    await runner.wait('reported');
    assert.deepEqual(saved(c).attempts, {});
  }
  assert.equal((await runner.done).code, 0);
  assert.equal(read('starts'), 'fresh\n');
});

// Run the actual install command behind an isolated manager. Never connect to
// the user's bus or let the test write the host's service directory.
const manager = `#!/bin/sh
set -eu
case "$3" in
  daemon-reload) exit 0 ;;
  start) echo "$4" >> "$HOME/service-starts" ;;
  show)
    unit="$HOME/.config/systemd/user/$6"
    echo 'ActiveState=inactive'
    echo 'DropInPaths='
    if [ -f "$unit" ]; then
      echo 'LoadState=loaded'
      echo "FragmentPath=$unit"
    else
      echo 'LoadState=not-found'
    fi ;;
  *) exit 1 ;;
esac
`;

async function serviceFixture(t, fromFile) {
  const f = await setup(t);
  const { c, file, cfg, env, launch, listen } = f;
  if (!fromFile) delete c.tokenFile;
  put(cfg, JSON.stringify(c));
  put(file('manager'), manager);
  chmodSync(file('manager'), 0o700);
  function install(executable) {
    // Root-owned host directories map to nobody in an unprivileged user
    // namespace. Give the fixture trusted ancestors on a fresh mount.
    return launch(['--die-with-parent', '--tmpfs', '/', '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc',
      '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--bind', join(c.cwd, '..'), join(c.cwd, '..'),
      '--ro-bind', file('manager'), '/usr/bin/systemctl', '--ro-bind', '/usr/bin/false', '/usr/bin/loginctl',
      '--', executable, ...listen, 'install', '--kinds', 'return'], '/usr/bin/bwrap', { ...env, LOHIHANA_TOKEN: token }).done;
  }
  return { ...f, install };
}

for (const fromFile of [true, false]) test('refuse an assignment-like executable behind a symlink with '
  + (fromFile ? 'file' : 'manager') + ' credentials', async t => {
  const { file, binary, install } = await serviceFixture(t, fromFile);
  mkdirSync(file('build=x64'));
  copyFileSync(binary, file('build=x64/lohihana'));
  symlinkSync(file('build=x64/lohihana'), file('owner-bin'));
  const result = await install(file('owner-bin'));
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /executable path without =/);
  assert.equal(result.stdout, '');
  const units = file('.config/systemd/user');
  if (existsSync(units)) assert.deepEqual(readdirSync(units), []);
  assert.ok(!existsSync(file('service-starts')));
});

for (const fromFile of [true, false]) test('systemd uses the copied binary and a clean environment with '
  + (fromFile ? 'file' : 'manager') + ' credentials', async t => {
  const { c, file, read, binary, env, launch, listen, requests, install } = await serviceFixture(t, fromFile);
  const result = await install(binary);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(read('service-starts'), JSON.parse(result.stdout).unit + '\n');
  const path = '.config/systemd/user/' + JSON.parse(result.stdout).unit;
  const unit = read(path);
  assert.doesNotMatch(unit, /synthetic-private-token|lohihana.mjs/);
  const keep = 'INVOCATION_ID=${INVOCATION_ID}' + (fromFile ? '' : ' LOHIHANA_TOKEN=${LOHIHANA_TOKEN}');
  const args = ['-i', '-S', keep, binary, ...listen, '--service', serviceKey(c), '--kinds', 'return'];
  const expected = ['/usr/bin/env', ...args].map(s => JSON.stringify(s.replaceAll('%', '%%'))).join(' ');
  assert.ok(unit.includes('ExecStart=:' + expected + '\n'));
  execFileSync('/usr/bin/systemd-analyze', ['verify', '--generators=no', file(path)], {
    env: { SYSTEMD_UNIT_PATH: '/usr/lib/systemd/system' },
  });
  const id = '1'.repeat(32);
  put(file('preload.js'), 'process.exit(77)');
  const runner = launch(args, '/usr/bin/env', {
    ...env, INVOCATION_ID: id, LOHIHANA_TOKEN: token, BUN_BE_BUN: '1',
    BUN_OPTIONS: '--preload ./preload.js', NODE_OPTIONS: '--require ./preload.js', NODE_TLS_REJECT_UNAUTHORIZED: '0',
  });
  // Reaching TLS proves a token was read. With a clean environment the private
  // test CA is absent and the service cannot reach the unauthenticated peer.
  await runner.wait('transient');
  const proc = '/proc/' + runner.child.pid;
  assert.equal(readlinkSync(proc + '/exe'), binary);
  assert.ok(!readFileSync(proc + '/cmdline', 'utf8').includes(token));
  const inherited = readFileSync(proc + '/environ', 'utf8').split('\0').filter(Boolean).sort();
  assert.deepEqual(inherited, ['INVOCATION_ID=' + id, ...(fromFile ? [] : ['LOHIHANA_TOKEN=' + token])]);
  assert.equal(saved(c).observation.invocation, id);
  assert.deepEqual(requests.map(r => r.args?.op), ['whoami', undefined]);
  assert.throws(() => journal(c), /lock/);
  runner.child.kill('SIGTERM');
  assert.equal((await runner.done).code, 0);
});
pairing(fileURLToPath(new URL('../dist/lohihana', import.meta.url)));

test('standalone registration rejects a writable launcher or parent', async t => {
  const { c, binary, install, file } = await serviceFixture(t, true);
  for (const target of [binary, file('bin %h')]) {
    chmodSync(target, 0o777);
    const result = await install(binary);
    assert.equal(result.code, 2, result.stderr);
    chmodSync(target, 0o700);
  }
  assert.ok(!existsSync(file('service-starts')));
  assert.ok(!existsSync(c.stateDir));
});
