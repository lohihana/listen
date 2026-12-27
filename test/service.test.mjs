import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readlinkSync, renameSync,
  readdirSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { Board } from '../dist/board.js';
import { check, manage, status } from '../dist/commands.js';
import { binding, configure, digest, journal } from '../dist/local.js';
import { Service } from '../dist/service.js';
import { cli, fixture, identity, put } from './helpers.mjs';

const invocation = '1'.repeat(32);
function setup(t, legacy = false) {
  const { config: c, root, cleanup } = fixture();
  const file = name => join(c.cwd, name);
  const cfg = join(root, 'first $HOME %h "quoted".json');
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = file('xdg');
  t.after(() => {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
    cleanup();
  });
  const events = [], stdout = [], stderr = [];
  t.mock.method(console, 'log', line => stdout.push(JSON.parse(line)));
  t.mock.method(console, 'error', line => stderr.push(JSON.parse(line)));
  const dir = file('xdg/systemd/user');
  const manager = { active: 'inactive', linger: 'no', dropIn: '', shadow: '', invocation };
  const run = (file, args) => {
    if (file === '/usr/bin/loginctl') return manager.linger;
    assert.equal(file, '/usr/bin/systemctl');
    assert.deepEqual(args.slice(0, 2), ['--user', '--no-pager']);
    const action = args[2];
    if (action !== 'daemon-reload') assert.equal(args.at(-1), service.name);
    if (action === 'show') {
      const fragment = manager.shadow || (existsSync(path) ? path : '');
      return [
        'FragmentPath=' + fragment, 'DropInPaths=' + manager.dropIn,
        'LoadState=' + (fragment ? 'loaded' : 'not-found'), 'ActiveState=' + manager.active,
        'InvocationID=' + manager.invocation,
      ].join('\n');
    }
    events.push(action);
    if (action === 'start') manager.active = 'active';
    else if (action === 'stop') manager.active = 'inactive';
    else assert.equal(action, 'daemon-reload');
    return '';
  };
  if (legacy) {
    c.tenant = 'legacy-team';
    delete c.agentId;
  }
  c.concurrency = 7;
  c.fresh.push('owner-override');
  put(cfg, JSON.stringify(c));
  const service = new Service(configure(cfg, legacy ? 'manage' : 'launch'), cfg, run);
  const path = join(dir, service.name), link = join(dir, 'default.target.wants', service.name);
  return { c, cfg, file, manager, stdout, stderr, events, service, run, path, link, dir };
}

test('one per-user unit, literal arguments, stable settings, scoped removal and no secrets', t => {
  const { c, cfg, file, stdout, events, service, path, link, dir } = setup(t);
  const other = file('owner-file');
  put(other, 'keep');
  manage(service, 'install', ['assignment']);
  assert.equal(stdout[0].linger, 'no');
  assert.match(stdout[0].boot, /owner/);
  const original = readFileSync(path, 'utf8');
  assert.match(original, /KillMode=mixed\nTimeoutStopSec=infinity/);
  assert.match(original, /Restart=on-failure/);
  assert.ok(original.includes('ExecStart=:'));
  assert.ok(original.includes('first $HOME %%h \\"quoted\\".json'));
  assert.ok(original.includes('"--kinds" "assignment"'));
  manage(service, 'install');
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.deepEqual(configure(cfg), c);
  assert.equal(readlinkSync(link), path);
  assert.deepEqual(readdirSync(dir).sort(), ['default.target.wants', service.name]);
  assert.throws(() => manage(service, 'install', ['return']), /kinds/);
  assert.ok(!events.includes('stop'));
  const held = journal(c);
  put(join(c.stateDir, 'unrelated'), 'keep too');
  assert.throws(() => manage(service, 'uninstall'), /locks/);
  assert.ok(existsSync(path));
  held.close();
  manage(service, 'uninstall');
  assert.ok(!existsSync(path));
  assert.deepEqual(readdirSync(join(dir, 'default.target.wants')), []);
  assert.deepEqual(readdirSync(c.stateDir), ['unrelated']);
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.equal(readFileSync(c.tokenFile, 'utf8'), 'synthetic-private-token');
  assert.deepEqual(configure(cfg), c);
  assert.doesNotMatch(original + JSON.stringify(stdout), /synthetic-private-token|owner-override/);
  assert.match(stdout.at(-1).next, /Revoke/);
});

test('service inspection preserves every explicit selection containing mentions', t => {
  const { service, path } = setup(t);
  for (const kinds of [['mention'], ['assignment','mention'], ['mention','return'], ['assignment','mention','return']]) {
    manage(service, 'install', kinds);
    manage(service, 'install');
    assert.ok(readFileSync(path, 'utf8').includes('"--kinds" "' + kinds.join(',') + '"'));
    assert.throws(() => manage(service, 'install', ['assignment','return']), /kinds/);
    manage(service, 'uninstall');
  }
});

test('reject foreign units, links, drop-ins, shadowed definitions and state path changes', t => {
  const { c, cfg, file, path, link, dir, service, manager, events, run } = setup(t);
  mkdirSync(join(dir, 'default.target.wants'), { recursive: true });
  const assertRefused = () => {
    const before = [...events];
    for (const op of ['install', 'uninstall']) assert.throws(() => manage(service, op));
    assert.deepEqual(events, before);
  };
  manager.shadow = '/other/foreign.service';
  assertRefused();
  manager.shadow = '';
  put(path, 'owner');
  assertRefused();
  assert.equal(readFileSync(path, 'utf8'), 'owner');
  unlinkSync(path);
  symlinkSync(file('foreign'), link);
  assertRefused();
  assert.equal(readlinkSync(link), file('foreign'));
  unlinkSync(link);
  manage(service, 'install');
  manager.dropIn = '/other/owner.conf';
  assertRefused();
  manager.dropIn = '';
  const changed = new Service({ ...c, stateDir: file('new-state') }, cfg, run);
  assert.throws(() => manage(changed, 'uninstall'), /ownership/);
  assert.ok(existsSync(path));
  assert.ok(!events.includes('stop'));
});

test('distinguish last listener denial, active run, changed invocation and unresolved stop', t => {
  const { c, file, path, link, service, manager, stdout } = setup(t);
  manage(service, 'install');
  const j = journal(c);
  j.data.attempts[7] = { task_id: 7, generation: 1, phase: 'launched', key: 'private-key' };
  j.data.observation = { invocation, access: 'denied', active: [7] };
  j.save();
  j.close();
  status(c, service);
  assert.equal(stdout.at(-1).service, 'active');
  assert.equal(stdout.at(-1).work[0].outcome, 'in flight');
  assert.equal(stdout.at(-1).childAccess, 'unknown');
  assert.equal(stdout.at(-1).lastListenerAccess, 'denied');
  assert.match(stdout.at(-1).next.join(' '), /sponsor/);
  manager.invocation = '2'.repeat(32);
  status(c, service);
  assert.equal(stdout.at(-1).work[0].outcome, 'uncertain');
  assert.equal(stdout.at(-1).lastListenerAccess, 'unknown');
  assert.doesNotMatch(JSON.stringify(stdout), /private-key|synthetic-private-token/);
  const state = join(c.stateDir, 'state.json');
  const before = readFileSync(state);
  assert.throws(() => manage(service, 'uninstall'), /reconcile/);
  assert.equal(manager.active, 'inactive');
  assert.ok(existsSync(path) && !existsSync(link));
  assert.deepEqual(readFileSync(state), before);
  renameSync(state, file('reconciled'));
  manage(service, 'uninstall');
  assert.deepEqual(readFileSync(file('reconciled')), before);
  assert.ok(!existsSync(path));
});

function exchangeTools() {
  return ['query/wake', 'act/assignment_ack', 'get/assignment', 'note/return'].map(value => {
    const [family, op] = value.split('/');
    return { name: 'taskctl_' + family, inputSchema: { properties: { op: { enum: [op] } } } };
  });
}

test('check probes only native versions and explicit MCP op enums, never executes a turn or health', async t => {
  const { c, file, stdout, stderr } = setup(t);
  const native = file('version');
  c.fresh[0] = c.resume[0] = native;
  c.health = [native, 'health'];
  put(native, '#!/bin/sh\n[ "$1" = --version ] || { touch unexpected; exit 1; }\necho "codex-cli 0.179.0"\n');
  chmodSync(native, 0o700);
  const tools = exchangeTools();
  tools[1].inputSchema.properties.op.enum.push('mention_ack');
  tools[2].inputSchema.properties.op.enum.push('mention');
  const requests = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    if (params.arguments?.op === 'whoami') return identity(c, id);
    assert.equal(method, 'tools/list');
    return Response.json({ id, jsonrpc: '2.0', result: { tools } });
  });
  assert.equal(await check(c), true);
  assert.equal(stdout.at(-1).childAccess, 'unknown');
  assert.ok(!existsSync(file('unexpected')));
  tools[2].inputSchema.properties.op.enum = ['task', 'mention'];
  tools[2].description = 'assignment';
  assert.equal(await check(c), false);
  assert.deepEqual(stderr.at(-1).missing, [{ verb: 'taskctl_get/assignment', grants: ['task.read'] }]);
  put(native, '#!/bin/sh\necho "sensitive-output 2.0.1"\n');
  await assert.rejects(check(c), /version/);
  assert.equal(requests.mock.callCount(), 4);
  assert.doesNotMatch(JSON.stringify([stdout, stderr]), /sensitive-output|synthetic-private-token/);
  assert.ok(!existsSync(c.stateDir));
});

test('a timed out version probe with exit zero and valid partial output cannot authorize installation', async t => {
  const { c } = setup(t);
  const requests = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network'); });
  // A descendant can keep stdout open after the direct child exits zero.
  const run = t.mock.method(childProcess, 'spawnSync', (_file, args, options) => {
    assert.deepEqual(args, ['--version']);
    assert.equal(options.timeout, 10000);
    return { status: 0, stdout: 'codex-cli 1.2.3\n', error: Object.assign(new Error(), { code: 'ETIMEDOUT' }) };
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(check(c, false), /version/);
    assert.equal(requests.mock.callCount(), 0);
  } finally {
    run.mock.restore();
    syncBuiltinESMExports();
  }
});

test('supervised checks include mention verbs by default and respect narrower selections', async t => {
  const { c } = setup(t);
  const tools = exchangeTools();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id, params } = JSON.parse(options.body);
    if (params.arguments?.op === 'whoami') return identity(c, id);
    return Response.json({ id, jsonrpc: '2.0', result: { tools } });
  });
  const board = new Board(c);
  assert.deepEqual(await board.missingVerbs(['assignment', 'return']), []);
  assert.deepEqual(await board.missingVerbs(), await board.missingVerbs(['assignment', 'return', 'mention']));
  assert.deepEqual(await board.missingVerbs(['assignment', 'mention']), [
    { verb: 'taskctl_get/mention', grants: ['mention.read'] },
    { verb: 'taskctl_act/mention_ack', grants: ['mention.acknowledge'] },
  ]);
  tools[1].inputSchema.properties.op.enum = ['mention_ack'];
  tools[2].inputSchema.properties.op.enum = ['mention', 'task'];
  tools.pop();
  assert.deepEqual(await board.missingVerbs(['mention']), []);
});

test('command check requires an executable regular file and never launches it', async t => {
  const { c, file, stdout } = setup(t);
  const receiver = file('receiver');
  c.harness = 'command';
  delete c.resume;
  c.fresh = [receiver];
  const requests = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    if (params.arguments?.op === 'whoami') return identity(c, id);
    assert.equal(method, 'tools/list');
    const tools = exchangeTools().slice(0, 1);
    return Response.json({ id, jsonrpc: '2.0', result: { tools } });
  });
  await assert.rejects(check(c), /command executable/);
  await assert.rejects(check({ ...c, fresh: [c.cwd] }), /command executable/);
  put(receiver, '#!/bin/sh\n: > unexpected\n');
  await assert.rejects(check(c), /command executable/);
  chmodSync(receiver, 0o700);
  assert.equal(await check(c), true);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(stdout.at(-1).childAccess, 'unknown');
  assert.equal(stdout.at(-1).executable, 'available');
  assert.ok(!('resume' in stdout.at(-1)));
  assert.ok(!existsSync(file('unexpected')));
  assert.ok(!existsSync(c.stateDir));
});

test('known v1 tenant conflict blocks the same handle even with a mislabeled issuance record', t => {
  const { c } = setup(t);
  c.tenant = randomUUID();
  const token = 'lh_agt_v1.' + randomUUID() + '.secret';
  put(c.tokenFile, token);
  assert.throws(() => new Board(c), /access/);
  c.tokenFormat = 'issued';
  put(c.tokenFile, JSON.stringify({ agent: c.agent, tenant: c.tenant, endpoint: c.endpoint, token }));
  assert.throws(() => new Board(c), /access/);
});

test('unexpected scratch hardlink and interrupted writes preserve owner files and the committed journal', async t => {
  const { c, file, service, stdout } = setup(t);
  manage(service, 'install');
  const j = journal(c);
  const state = join(c.stateDir, 'state.json'), scratch = join(c.stateDir, 'next.json');
  const before = readFileSync(state);
  linkSync(c.tokenFile, scratch);
  assert.throws(() => j.save(), { code: 'EEXIST' });
  j.close();
  assert.throws(() => journal(c), /next.json/);
  assert.equal(readFileSync(c.tokenFile, 'utf8'), 'synthetic-private-token');
  unlinkSync(scratch);
  put(scratch, 'incomplete');
  await assert.rejects(check(c), /next.json/);
  status(c, service);
  assert.match(stdout.at(-1).next.join(' '), /next.json/);
  assert.throws(() => manage(service, 'uninstall'), /preserve/i);
  assert.deepEqual(readFileSync(state), before);
  renameSync(scratch, file('interrupted'));
  const recovered = journal(c);
  assert.deepEqual(recovered.data, j.data);
  recovered.close();
  assert.equal(readFileSync(file('interrupted'), 'utf8'), 'incomplete');
  manage(service, 'uninstall');
});

test('unresolved reports keep uninstall closed without exposing write keys or implying a live child', t => {
  const { c, service, stdout, path } = setup(t);
  manage(service, 'install');
  const state = journal(c);
  const key = randomUUID();
  state.data.manualReports = [{ task_id: 1, generation: 2, kind: 'return', reportKey: key, reportAt: Date.now() }];
  state.save();
  state.close();
  status(c, service);
  assert.deepEqual(stdout.at(-1).work, [{ task_id: 1, generation: 2, outcome: 'uncertain', subject: 'report' }]);
  assert.ok(!JSON.stringify(stdout).includes(key));
  assert.match(stdout.at(-1).next.join(' '), /reconcile failure reports/);
  assert.doesNotMatch(stdout.at(-1).next.join(' '), /possibly running/);
  const before = readFileSync(join(c.stateDir, 'state.json'));
  assert.throws(() => manage(service, 'uninstall'), /reconcile/);
  assert.ok(existsSync(path));
  assert.deepEqual(readFileSync(join(c.stateDir, 'state.json')), before);
});

test('CLI status and safe uninstall survive removal of the launch directory', t => {
  const { c, cfg, file, path, link, run } = setup(t);
  const cwd = file('project');
  mkdirSync(cwd);
  put(cfg, JSON.stringify({ ...c, cwd }));
  manage(new Service(configure(cfg), cfg, run), 'install');
  const j = journal(c);
  j.data.attempts[7] = { task_id: 7, generation: 1, phase: 'launched', key: 'private-key' };
  j.save();
  j.close();
  const state = join(c.stateDir, 'state.json');
  const before = readFileSync(state);
  renameSync(cwd, file('retired'));

  const invoke = (...args) => spawnSync(process.execPath,
    ['--import', new URL('./manager.mjs', import.meta.url).href, cli, 'listen', ...args, '--config', cfg],
    { env: { HOME: c.cwd, XDG_CONFIG_HOME: file('xdg'), TEST_UNIT: path, LOHIHANA_TOKEN: 'secret' }, encoding: 'utf8', timeout: 5000 });
  for (const args of [[], ['check'], ['install']]) assert.equal(invoke(...args).status, 1);
  const inspection = invoke('status');
  assert.equal(inspection.status, 0);
  const info = JSON.parse(inspection.stdout);
  assert.equal(info.enabled, true);
  assert.equal(info.service, 'active');
  assert.deepEqual(info.work, [{ task_id: 7, generation: 1, outcome: 'uncertain' }]);
  assert.doesNotMatch(inspection.stdout, /private-key/);

  const retired = invoke('uninstall');
  assert.equal(retired.status, 2);
  assert.match(retired.stderr, /Stopped and disabled.*reconcile/);
  assert.ok(existsSync(path) && !existsSync(link));
  assert.deepEqual(readFileSync(state), before);
  renameSync(state, file('reconciled'));
  assert.equal(invoke('uninstall').status, 0);
  assert.ok(!existsSync(path) && !existsSync(cwd));
  assert.deepEqual(readFileSync(file('reconciled')), before);
});

test('canonical scoped identity, private ancestor and work directory checks apply on Linux', t => {
  const { c, cfg, file } = setup(t);
  const other = file('other');
  mkdirSync(other, { mode: 0o700 });
  for (const patch of [{ tenant: 'team' }, { tenant: 'A'.repeat(8) + c.tenant.slice(8) },
    { agentId: undefined }, { agentId: 'agent' }, { tokenFile: file('token') },
    { tokenFile: cfg }, { stateDir: c.cwd }, { stateDir: other }]) {
    put(cfg, JSON.stringify({ ...c, ...patch }));
    assert.throws(() => configure(cfg));
  }
  put(file('config'), JSON.stringify(c));
  assert.throws(() => configure(file('config')));
  const alias = cfg + '.alias';
  symlinkSync(c.cwd, alias);
  put(cfg, JSON.stringify({ ...c, tokenFile: join(alias, 'token') }));
  assert.throws(() => configure(cfg));
  assert.throws(() => journal({ ...c, stateDir: join(alias, 'state') }));
  assert.ok(!existsSync(file('state')));
});

test('legacy config remains usable for teardown without attaching its unresolved work to a UUID', t => {
  const { c, cfg, service, path, link } = setup(t, true);
  assert.throws(() => configure(cfg));
  assert.throws(() => journal(c));
  manage(service, 'install');
  mkdirSync(c.stateDir, { mode: 0o700 });
  const owner = digest([c.endpoint, c.tenant, c.agent]);
  assert.equal(binding(c), owner);
  const data = { version: 1, sessions: {}, attempts: { 7: { phase: 'launched', task_id: 7 } } };
  const state = join(c.stateDir, 'state.json');
  const original = JSON.stringify({ binding: owner, data, check: digest([owner, data]) });
  put(state, original);
  put(c.tokenFile, 'invalid token');
  const updated = { ...c, tenant: randomUUID(), agentId: randomUUID() };
  assert.throws(() => journal(updated), /changed binding/);
  manage(service, 'stop');
  assert.ok(!existsSync(link));
  assert.throws(() => manage(service, 'uninstall'), /reconcile/);
  assert.ok(existsSync(path));
  assert.equal(readFileSync(state, 'utf8'), original);
  renameSync(state, cfg + '.reconciled');
  unlinkSync(c.tokenFile);
  manage(service, 'uninstall');
  assert.ok(!existsSync(path));
});

test('stop and uninstall remain available after scoped credential loss', t => {
  const { c, cfg, service, path, run } = setup(t);
  manage(service, 'install');
  put(c.tokenFile, 'invalid token');
  chmodSync(c.tokenFile, 0o644);
  manage(new Service(configure(cfg, 'manage'), cfg, run), 'stop');
  unlinkSync(c.tokenFile);
  manage(new Service(configure(cfg, 'manage'), cfg, run), 'uninstall');
  assert.ok(!existsSync(path));
});

test('untrusted unit and enablement directories block all manager changes', t => {
  const { service, file, dir, events } = setup(t);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  assert.throws(() => manage(service, 'install'));
  chmodSync(dir, 0o755);
  const other = file('foreign');
  mkdirSync(other);
  symlinkSync(other, join(dir, 'default.target.wants'));
  assert.throws(() => manage(service, 'install'));
  assert.deepEqual(readdirSync(other), []);
  assert.deepEqual(events, []);
});
