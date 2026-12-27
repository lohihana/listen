import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, linkSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { status } from '../dist/commands.js';
import { desktopFile, DesktopService } from '../dist/desktop.js';
import { LaunchAgent } from '../dist/launchd.js';
import { journal } from '../dist/local.js';
import { LogonTask, schedulerScript, supervisor } from '../dist/scheduler.js';
import { Service } from '../dist/service.js';
import { openWindowsBrowser } from '../dist/windows.js';
import { fixture, put } from './helpers.mjs';

const invocation = 'a'.repeat(32);
const name = 'lohihana-listen-' + 'b'.repeat(64);
const argv = kinds => ['/Users/Owner A & B/lohihana', 'listen', '--config', '/a/b <config>.json', '--service',
  'c'.repeat(64), ...kinds ? ['--kinds', kinds.join(',')] : []];

function mac(t) {
  const { config: c, cleanup } = fixture();
  t.after(cleanup);
  const target = 'gui/501/' + name;
  const path = join(c.cwd, 'Library/LaunchAgents', name + '.plist');
  const state = { disabled: false, active: false, loaded: false, calls: [], invocation };
  const run = args => {
    if (args[0] === 'print-disabled') {
      assert.equal(args[1], 'gui/501');
      return 'disabled services = {\n "' + name + '" => ' + (state.disabled ? 'disabled' : 'enabled') + '\n}';
    }
    if (args[0] === 'print') {
      assert.equal(args[1], target);
      if (!state.loaded) return;
      return [
        target + ' = {', 'path = ' + (state.shadow ?? path), 'program = /usr/bin/env', 'arguments = {',
        '/usr/bin/env', '-i', ...argv(['return']), '}', state.active ? 'state = running\npid = 45' : 'state = ' + (state.idle ?? 'not running'), '}',
      ].join('\n');
    }
    state.calls.push(args);
    if (args[0] === 'bootstrap') {
      assert.deepEqual(args.slice(1), ['gui/501', path]);
      state.loaded = state.active = true;
    } else {
      assert.equal(args.at(-1), target);
      switch (args[0]) {
        case 'enable': state.disabled = false; break;
        case 'disable': state.disabled = true; break;
        case 'kickstart': state.active = true; break;
        case 'kill':
          assert.equal(args[1], 'SIGTERM');
          assert.ok(state.disabled);
          if (state.kill === 'denied') throw new Error('kill failed');
          state.active = false;
          if (state.kill === 'replaced') state.shadow = '/other/foreign.plist';
          if (state.kill) throw new Error('kill failed');
          break;
        case 'bootout':
          assert.ok(state.disabled && !state.active);
          state.loaded = false;
          break;
        default: assert.fail();
      }
    }
  };
  const job = new LaunchAgent(name, c.cwd, 'gui/501', argv, run, pid => {
    assert.equal(pid, 45);
    return state.invocation;
  });
  const service = new DesktopService(c, job);
  return { c, path, state, service };
}

test('launchd runs a literal clean argv, resists foreign jobs, drains before unregister and preserves upgrade state', t => {
  const { c, path, state, service } = mac(t);
  service.change('install', ['return']);
  const plist = readFileSync(path, 'utf8');
  assert.match(plist, /<string>\/usr\/bin\/env<\/string>\n<string>-i<\/string>/);
  assert.ok(plist.includes('/Users/Owner A &amp; B/lohihana'));
  assert.ok(plist.includes('/a/b &lt;config&gt;.json'));
  assert.doesNotMatch(plist, /synthetic-private-token|owner-setting|LOHIHANA_TOKEN/);
  assert.equal(service.inspect().invocation, invocation);
  service.change('install');
  assert.throws(() => service.change('install', ['assignment']), /kinds/);
  assert.equal(state.calls.filter(([op]) => op === 'bootstrap').length, 1);
  state.shadow = '/other/foreign.plist';
  assert.throws(() => service.change('uninstall'), /ownership/);
  delete state.shadow;
  put(path, plist.replace('/a/b', '/other'));
  assert.throws(() => service.change('stop'), /ownership/);
  assert.ok(state.active && !state.disabled);
  put(path, plist);

  const j = journal(c);
  j.data.sessions[7] = { id: 'original', target: 'context' };
  j.save();
  j.close();
  const journalPath = join(c.stateDir, 'state.json');
  const before = readFileSync(journalPath);
  service.change('stop');
  assert.deepEqual(state.calls.slice(-2).map(([op]) => op), ['disable', 'kill']);
  assert.ok(existsSync(path));
  service.change('install');
  assert.equal(state.calls.at(-1)[0], 'kickstart');
  service.change('uninstall', undefined, true);
  assert.equal(state.calls.at(-1)[0], 'bootout');
  assert.ok(!existsSync(path));
  assert.deepEqual(readFileSync(journalPath), before);
});

test('launchd refuses orphan registration and occupied plist without manager changes', t => {
  const { path, state, service } = mac(t);
  state.loaded = true;
  assert.throws(() => service.change('install'), /ownership/);
  state.loaded = false;
  put(path, 'owner file');
  assert.throws(() => service.change('install'), /ownership/);
  assert.equal(readFileSync(path, 'utf8'), 'owner file');
  assert.deepEqual(state.calls, []);
});

const windowsArgs = kinds => ['C:\\User Name\\bin\\lohihana.exe', 'listen', '--config',
  "C:\\User Name\\\u4e2d & $x %TEMP% 'config'.json", '--service', 'f'.repeat(64), ...kinds ? ['--kinds', kinds.join(',')] : []];

test('Windows supervisor uses data arguments, a minimal environment and pipe EOF for drain', () => {
  const argv = windowsArgs(['return']);
  const command = supervisor(name, argv);
  assert.match(command, /^-NoLogo -NonInteractive -NoProfile -WindowStyle Hidden -EncodedCommand [a-zA-Z0-9+/=]+$/);
  const body = Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le');
  const data = [...body.matchAll(/FromBase64String\('(.+?)'\)/g)].map(m => Buffer.from(m[1], 'base64').toString('utf16le'));
  assert.deepEqual(data, [argv[0], argv.slice(1).map(a => '"' + a + '"').join(' ')]);
  assert.ok(body.includes('EnvironmentVariables.Clear()'));
  assert.ok(body.includes('StandardInput.Close()'));
  assert.ok(body.includes('InstanceGuid'));
  assert.doesNotMatch(body + schedulerScript, /RunAs|Bypass|LOHIHANA_TOKEN|\.Stop\(|\.Kill\(/);
  assert.match(schedulerScript, /RegisterTaskDefinition\(\$r.name, \$d, 2, \$r.user, \$null, 3\)/);
  assert.match(schedulerScript, /Triggers.Create\(9\)/);
  assert.ok(schedulerScript.includes("ExecutionTimeLimit = 'PT0S'"));
  assert.throws(() => supervisor(name, ['invalid"quote']));
});

function windows(t) {
  const { config: c, cleanup } = fixture();
  t.after(cleanup);
  const state = { calls: [], task: null, locked: false };
  const run = (script, request) => {
    assert.equal(script, schedulerScript);
    const { op, name: requested, command, stamp } = JSON.parse(request);
    assert.equal(requested, name);
    if (op === 'inspect') return JSON.stringify(state.task);
    state.calls.push(op);
    if (op === 'create') {
      assert.equal(state.task, null);
      state.task = { stamp: 'x'.repeat(43) + '=', command, enabled: false, busy: false, id: null };
      return JSON.stringify(state.task);
    }
    const task = state.task;
    assert.equal(stamp, task.stamp);
    if (op === 'start') Object.assign(task, { enabled: true, busy: true, id: invocation });
    else if (op === 'disable') Object.assign(task, { enabled: false, busy: false, id: null });
    else {
      assert.equal(op, 'remove');
      assert.ok(!task.enabled && !task.busy);
      state.task = null;
    }
  };
  const job = new LogonTask(name, 'S-1-5-21-1-2-3-4', c.cwd, windowsArgs, run);
  job.lock = () => {
    assert.ok(!state.locked);
    state.locked = true;
    return () => { state.locked = false; };
  };
  const service = new DesktopService(c, job);
  return { c, service, state, receipt: join(c.cwd, '.' + name + '.task') };
}

test('Task Scheduler requires a matching receipt, instance and unmodified registration', t => {
  const { c, service, state, receipt } = windows(t);
  service.change('install', ['assignment', 'mention']);
  assert.deepEqual(state.calls, ['create', 'start']);
  const stamp = readFileSync(receipt, 'utf8');
  service.change('install');
  assert.throws(() => service.change('install', ['return']), /kinds/);
  const task = state.task;
  task.stamp = 'y'.repeat(43) + '=';
  assert.throws(() => service.change('stop'), /ownership/);
  task.stamp = stamp;
  unlinkSync(receipt);
  assert.throws(() => service.change('uninstall'), /ownership/);
  put(receipt, stamp);
  assert.ok(task.enabled && task.busy);
  assert.ok(!state.locked);

  const j = journal(c);
  j.data.observation = { invocation, access: 'polling', active: [1] };
  j.data.attempts[1] = { task_id: 1, generation: 1, phase: 'launched' };
  j.save();
  j.close();
  const log = t.mock.method(console, 'log', () => {});
  const report = () => {
    status(c, { name: service.name, linger: () => undefined, inspect: () => service.inspect() });
    return JSON.parse(log.mock.calls.at(-1).arguments[0]);
  };
  assert.equal(report().lastListenerAccess, 'polling');
  task.id = 'e'.repeat(32);
  assert.equal(report().lastListenerAccess, 'unknown');
  assert.equal(report().work[0].outcome, 'uncertain');
  assert.throws(() => service.change('uninstall', undefined, true), /reconcile/);
  assert.ok(!task.enabled && !task.busy && existsSync(receipt));
  assert.ok(!state.calls.includes('remove'));
  const recovered = journal(c);
  recovered.data.attempts = {};
  recovered.save();
  recovered.close();
  service.change('uninstall');
  assert.equal(state.task, null);
  assert.ok(!existsSync(receipt));
});

test('systemd stop disables without removal and unregister retains a reconciled session map on request', t => {
  const { config: c, cleanup } = fixture();
  t.after(cleanup);
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = c.cwd;
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  });
  const j = journal(c);
  j.data.sessions[12] = { target: 'original', id: 'same' };
  j.save();
  j.close();
  const original = readFileSync(join(c.stateDir, 'state.json'));
  let active = 'inactive';
  const service = new Service(c, join(c.cwd, 'config'), (_file, args) => {
    if (args[2] === 'start') active = 'active';
    if (args[2] === 'stop') active = 'inactive';
    const path = join(c.cwd, 'systemd/user', service.name);
    return ['DropInPaths=', 'ActiveState=' + active, 'FragmentPath=' + path,
      'LoadState=' + (existsSync(path) ? 'loaded' : 'not-found')].join('\n');
  });
  service.change('install');
  service.change('stop');
  assert.equal(service.inspect().enabled, false);
  assert.equal(service.inspect().active, 'inactive');
  service.change('uninstall', undefined, true);
  assert.equal(service.inspect().loaded, false);
  assert.deepEqual(readFileSync(join(c.stateDir, 'state.json')), original);
});

test('registering a new version cannot take over a locked or unresolved journal', t => {
  const { c, state, service } = mac(t);
  const held = journal(c);
  assert.throws(() => service.change('install'), /lock/);
  held.data.attempts[42] = { task_id: 42, phase: 'launched' };
  held.save();
  held.close();
  assert.throws(() => service.change('install'), /Reconcile/);
  assert.deepEqual(state.calls, []);
});

for (const idle of ['spawning', 'spawn scheduled', 'waiting']) {
  test('launchd ' + idle + ' has no live invocation and no unbounded wait after disabling', t => {
    const { service, state } = mac(t);
    service.change('install', ['return']);
    state.active = false;
    state.idle = idle;
    assert.equal(service.inspect().active, 'activating');
    assert.equal(service.inspect().invocation, undefined);
    service.change('install');
    assert.ok(!state.calls.some(([op]) => op === 'kickstart'));
    service.change('uninstall');
    assert.deepEqual(state.calls.slice(-2).map(([op]) => op), ['disable', 'bootout']);
  });
}

for (const kill of ['exited', 'denied', 'replaced']) {
  test('launchd signal race rechecks ownership and stopped state after ' + kill, t => {
    const { service, state, path } = mac(t);
    service.change('install', ['return']);
    state.kill = kill;
    if (kill === 'exited') {
      service.change('uninstall');
      assert.ok(!existsSync(path));
    } else {
      assert.throws(() => service.change('uninstall'), /kill failed|ownership/);
      assert.ok(existsSync(path));
      assert.ok(!state.calls.some(([op]) => op === 'bootout'));
    }
  });
}

test('desktop registration has stable path spelling without accepting aliases or links', t => {
  const { config: c, cleanup } = fixture();
  t.after(cleanup);
  const file = join(c.cwd, 'MixedCase'), other = join(c.cwd, 'mixedcase');
  put(file);
  // Simulate a native path resolver returning the caller's casing.
  const real = t.mock.method(realpathSync, 'native', input => input.toUpperCase());
  assert.equal(desktopFile(file), file);
  real.mock.restore();
  symlinkSync(file, other);
  assert.throws(() => desktopFile(other));
  unlinkSync(other);
  linkSync(file, other);
  assert.throws(() => desktopFile(file));
  unlinkSync(other);
  put(other);
  assert.throws(() => desktopFile(file));
});

test('Windows opener keeps the desktop profile, omits secrets and leaves the loopback responsive', async t => {
  const paths = { shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    root: 'C:\\Windows', system: 'C:\\Windows\\System32' };
  const profile = { USERPROFILE: 'C:\\Owner', LOCALAPPDATA: 'C:\\Owner\\Local',
    APPDATA: 'C:\\Owner\\Roaming', TEMP: 'C:\\Owner\\Temp' };
  const original = process.env;
  process.env = { ...profile, LOHIHANA_TOKEN: 'secret', BUN_OPTIONS: 'untrusted', PATH: 'untrusted',
    SystemRoot: 'untrusted', NODE_OPTIONS: 'untrusted' };
  t.after(() => { process.env = original; });
  const server = createServer((_req, res) => res.end('ready'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const opener = new EventEmitter();
  opener.stdin = new EventEmitter();
  let url, failed = false, released = false;
  opener.stdin.end = input => { url = input; };
  opener.unref = () => { released = true; };
  const input = 'https://example.invalid/authorize?state=private&client_id=public';
  openWindowsBrowser(input, () => { failed = true; }, paths, (shell, argv, options) => {
    assert.equal(shell, paths.shell);
    assert.equal(options.cwd, paths.system);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
    assert.deepEqual(options.env, { ...profile, PATH: paths.system, SystemRoot: paths.root, WINDIR: paths.root });
    assert.doesNotMatch(argv.join(' '), /private|Bypass/);
    assert.match(Buffer.from(argv.at(-1), 'base64').toString('utf16le'), /ReadToEnd/);
    return opener;
  });
  assert.equal(url, input);
  assert.ok(released);
  const response = await fetch('http://127.0.0.1:' + server.address().port);
  assert.equal(await response.text(), 'ready');
  assert.equal(failed, false);
  opener.emit('exit', 1);
  assert.equal(failed, true);
});
