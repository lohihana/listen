import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Harness } from '../dist/native.js';
import { journal, target } from '../dist/local.js';
import { Runner } from '../dist/runner.js';
import { fixture, put, saved, until } from './helpers.mjs';

function syntheticChild(t) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const mock = t.mock.method(childProcess, 'spawn', (_file, _args, options) => {
    child.detached = !!options.detached;
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return child;
}

const event = { kind: 'assignment', task_id: 1, generation: 1, event_id: 'x', created_at: 'now' };

for (const outcome of ['clean', 'nonzero', 'signal', 'deadline', 'other pipe error', 'process error', 'sync EPIPE', 'sync EIO']) {
  test('command stdin EPIPE still requires a clean timely exit: ' + outcome, async t => {
    const { config, cleanup } = fixture('command');
    t.after(cleanup);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = syntheticChild(t);
    let killed;
    child.kill = signal => { killed = signal; };
    if (outcome.startsWith('sync ')) {
      child.stdin.end = () => { throw Object.assign(new Error(), { code: outcome.slice(5) }); };
    }
    const result = new Harness(config).notify(event);
    assert.equal(child.detached, false);
    child.pid = 12345;
    child.emit('spawn');
    child.stdin.emit('error', Object.assign(new Error(), { code: 'EPIPE' }));
    if (outcome === 'deadline') {
      t.mock.timers.tick(10000);
      assert.equal(killed, 'SIGKILL');
    }
    if (outcome === 'other pipe error') child.stdin.emit('error', Object.assign(new Error(), { code: 'EIO' }));
    if (outcome === 'process error') child.emit('error', Object.assign(new Error(), { code: 'EPIPE' }));
    child.emit('close', outcome === 'nonzero' ? 1 : 0, outcome === 'signal' ? 'SIGINT' : null);
    assert.equal(await result, outcome === 'clean' || outcome === 'sync EPIPE');
  });
}

for (const lost of [true, false]) test('supervised stdin EPIPE controls uncertain outcomes, lost = ' + lost, async t => {
  const { config, cleanup } = fixture('codex');
  t.after(cleanup);
  t.mock.method(console, 'error', () => {});
  const child = syntheticChild(t);
  const result = new Harness(config).invoke(event, undefined, () => {});
  child.emit('spawn');
  child.stdout.write('{"type":"thread.started","thread_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"}\n');
  child.stdout.end('{"type":"turn.completed"}\n');
  if (lost) child.stdin.emit('error', Object.assign(new Error(), { code: 'EPIPE' }));
  child.emit('close', 0, null);
  assert.equal(await result, lost ? 'uncertain' : 'clean');
});

const start = '{"type":"thread.started","thread_id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"}';
const complete = '{"type":"turn.completed"}';

for (const extra of [0, 1]) test('native stdout has a byte limit per envelope, extra bytes = ' + extra, async t => {
  const { config, cleanup } = fixture();
  t.after(cleanup);
  t.mock.method(console, 'error', () => {});
  const child = syntheticChild(t);
  const result = new Harness(config).invoke(event, undefined, () => {});
  child.emit('spawn');
  const large = Buffer.from('{"text":"🌴"}');
  child.stdout.write(start + '\r');
  child.stdout.write(Buffer.alloc(1024 * 1024 - large.length + extra, 32));
  child.stdout.write(large.subarray(0, 11));
  child.stdout.write(large.subarray(11));
  child.stdout.end('\r\n' + complete);
  child.emit('close', 0, null);
  assert.equal(await result, extra ? 'uncertain' : 'clean');
});

for (const race of ['spawn', 'missing pid', 'unsafe pid', 'exited', 'ESRCH', 'EPERM']) {
  test('forced termination respects child ownership during ' + race, async t => {
    const { config, cleanup } = fixture();
    t.after(cleanup);
    t.mock.method(console, 'error', () => {});
    const child = syntheticChild(t);
    const signals = [];
    child.kill = signal => signals.push(['direct', signal]);
    t.mock.method(process, 'kill', (target, signal) => {
      signals.push([target, signal]);
      if (race === 'ESRCH' || race === 'EPERM') throw Object.assign(new Error(), { code: race });
    });
    const harness = new Harness(config);
    const result = harness.invoke(event, undefined, () => {});
    assert.equal(child.detached, process.platform !== 'win32');
    if (race === 'spawn') {
      harness.terminate();
      assert.deepEqual(signals, []);
    }
    child.pid = race === 'missing pid' ? undefined : race === 'unsafe pid' ? 1 : process.pid + 1;
    child.emit('spawn');
    if (race === 'exited') child.emit('exit', 0, null);
    harness.terminate();
    harness.terminate();
    child.emit('close', 0, null);
    assert.equal(await result, 'uncertain');
    const expected = [];
    if (!['missing pid', 'unsafe pid', 'exited'].includes(race)) {
      if (child.detached) expected.push([-child.pid, 'SIGKILL']);
      if (!child.detached || race === 'EPERM') expected.push(['direct', 'SIGKILL']);
    }
    assert.deepEqual(signals, expected);
  });
}

test('a grandchild holding both pipes cannot confirm success or block supervised drain', async t => {
  const { config, cleanup } = fixture();
  t.after(cleanup);
  t.mock.method(console, 'error', () => {});
  const grandchild = `
    const fs = require('node:fs');
    const deadline = Date.now() + 8000;
    const timer = setInterval(() => {
      if (fs.existsSync('release') || Date.now() > deadline) {
        clearInterval(timer);
        fs.writeFileSync('released', '');
      }
    }, 20);
  `;
  config.fresh = [process.execPath, '-e', `
    require('node:fs').readFileSync(0);
    console.log(${JSON.stringify(start)});
    console.log(${JSON.stringify(complete)});
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}],
      { stdio: ['ignore', 'inherit', 'inherit'] }).unref();
  `];
  let confirmed;
  try {
    const result = await new Harness(config).invoke(event, undefined, id => { confirmed = id; });
    assert.ok(confirmed);
    assert.equal(result, 'uncertain');
    assert.equal(existsSync(join(config.cwd, 'released')), false);
  } finally {
    put(join(config.cwd, 'release'));
    await until(() => existsSync(join(config.cwd, 'released')));
  }
});

test('oversize plus a missing-session diagnostic preserves the launch across restart', async t => {
  const { config, cleanup } = fixture();
  t.after(cleanup);
  const logs = [], writes = [];
  t.mock.method(console, 'error', message => logs.push(JSON.parse(message).event));
  const id = JSON.parse(start).thread_id;
  const source = `
    const fs = require('node:fs');
    fs.readFileSync(0);
    fs.appendFileSync('invoked', 'x');
    process.stdout.write(' '.repeat(1024 * 1024 + 1));
    console.error('Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)');
    process.exitCode = 1;
  `;
  config.fresh = [process.execPath, '-e', source];
  config.resume = [...config.fresh, '{session}'];
  const j = journal(config);
  j.data.sessions[1] = { target: target(config), id };
  j.save();
  j.close();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id, params: { arguments: args } } = JSON.parse(options.body);
    let value;
    if (args.op === 'whoami') value = { tenant_id: config.tenant, agent_id: config.agentId, handle: config.agent };
    else if (args.op === 'wake') value = { items: [event], cursor: '', more: false };
    else if (args.op === 'assignment') value = { assignee: { type: 'agent', name: config.agent },
      generation: 1, cause: 'assigned', state: 'pending', wake: 'ready', brief: 'ab1.' + 'a'.repeat(64) };
    else {
      writes.push(args.op);
      value = { id: 1, revision: 2 };
    }
    return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  });
  for (let n = 1; n <= 2; n++) {
    const runner = new Runner(config);
    const loop = runner.listen();
    try { await until(() => logs.filter(e => e === 'uncertain-launch-reconcile-manually').length === n); }
    finally { runner.stop(true); await loop; }
    assert.equal(saved(config).attempts[1].phase, 'launched');
    assert.deepEqual(writes, ['assignment_ack']);
    assert.equal(readFileSync(join(config.cwd, 'invoked'), 'utf8'), 'x');
  }
});
