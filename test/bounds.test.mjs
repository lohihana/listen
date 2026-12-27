import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { journal, resources } from '../dist/local.js';
import { Harness } from '../dist/native.js';
import { Runner } from '../dist/runner.js';
import { fixture, saved } from './helpers.mjs';

function event(task_id) {
  return { task_id, generation: 1, kind: 'assignment', event_id: randomUUID(), created_at: '2026-09-08 10:15:00' };
}

function setup(t, harness, page) {
  const { config, cleanup } = fixture(harness);
  const calls = [], logs = [], launches = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', message => logs.push(JSON.parse(message).event));
  t.mock.method(Harness.prototype, 'invoke', async p => { launches.push(p.task_id); return 'uncertain'; });
  const notify = t.mock.method(Harness.prototype, 'notify', async p => { launches.push(p.task_id); return true; });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id, params: { name, arguments: args } } = JSON.parse(options.body);
    calls.push({ name, ...args });
    let value;
    switch (args.op) {
      case 'whoami': value = { tenant_id: config.tenant, agent_id: config.agentId, handle: config.agent }; break;
      case 'wake': value = page(args.after); break;
      case 'assignment': value = { generation: 1, cause: 'assigned', state: 'pending', wake: 'ready',
        assignee: { type: 'agent', name: config.agent }, brief: 'ab1.' + 'a'.repeat(64) }; break;
      case 'assignment_ack': value = { id: args.task_id, revision: 2 }; break;
      default: throw new Error('Unexpected board call');
    }
    return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  });

  let runner, loop;
  async function stop() {
    runner?.stop();
    await loop;
  }
  t.after(async () => {
    try {
      await stop();
      if (harness === 'command') assert.deepEqual(calls.filter(({ name, op }) =>
        !(name === 'taskctl_setup' && op === 'whoami' || name === 'taskctl_query' && op === 'wake')), []);
    } finally { cleanup(); }
  });
  return {
    config, logs, launches, calls, notify, stop,
    async start() {
      runner = new Runner(config);
      loop = runner.listen();
      await settle();
    },
    async poll() {
      t.mock.timers.tick(10000);
      await settle();
    },
    edit(change) {
      const j = journal(config);
      try { change(j.data); j.save(); }
      finally { j.close(); }
    },
    pages: () => calls.filter(c => c.op === 'wake').map(c => c.after),
  };
}

for (const mode of ['command', 'codex']) {
  test(mode + ' continues past the reserved prefix without queuing pointers', async t => {
    const reserved = event(1), tail = event(2);
    const f = setup(t, mode, after => {
      const index = Number(after ?? 0);
      return { items: [index === 64 ? tail : reserved], cursor: String(index + 1), more: index < 64 };
    });
    f.edit(data => { data.attempts[1] = { ...reserved, phase: 'unresolved' }; });
    await f.start();
    assert.equal(f.pages().length, 32);
    await f.poll();
    assert.equal(f.pages().length, 64);
    assert.deepEqual(f.launches, []);
    await f.poll();
    assert.deepEqual(f.pages().slice(0, 65), [undefined, ...Array.from({ length: 64 }, (_, n) => String(n + 1))]);
    assert.deepEqual(f.launches, [2]);
    assert.doesNotMatch(JSON.stringify(saved(f.config)), /cursor|after/);
    if (mode === 'codex') assert.equal(f.calls.filter(c => c.op === 'assignment_ack').length, 1);
    else assert.equal(saved(f.config).notifications[tail.event_id].accepted, true);
  });

  for (const length of [2, 39]) test(mode + ' rejects a Wake cursor cycle of length ' + length, async t => {
    const reserved = event(1);
    const f = setup(t, mode, after => ({
      items: [reserved], more: true, cursor: String((Number(after ?? -1) + 1) % length),
    }));
    f.edit(data => { data.attempts[1] = { ...reserved, phase: 'unresolved' }; });
    await f.start();
    for (let i = 0; i < 4 && !f.logs.includes('uncertain'); i++) await f.poll();
    assert.ok(f.logs.includes('uncertain'));
    assert.ok(f.pages().length <= (length === 2 ? 3 : 128));
    await f.stop();
    await f.start();
    assert.equal(f.pages().filter(after => after === undefined).length, 2);
    assert.deepEqual(f.launches, []);
  });
}

test('journal capacity includes in-flight deliveries, retains receipts and permits retries', async t => {
  const existing = event(1), retry = event(2), first = event(3), waiting = event(4);
  const f = setup(t, 'command', () => ({ items: [existing, retry, first, waiting], cursor: '', more: false }));
  f.config.concurrency = 3;
  const expiresAt = Date.now() + 60000;
  const accepted = { accepted: true, expiresAt };
  const expired = randomUUID(), expiring = randomUUID();
  f.edit(data => {
    const records = data.notifications = {};
    records[existing.event_id] = accepted;
    records[expiring] = accepted;
    for (let i = 2; i < 9998; i++) records[randomUUID()] = accepted;
    records[retry.event_id] = { accepted: false, failures: 1, retryAt: 0, expiresAt };
    records[expired] = { accepted: true, expiresAt: 0 };
  });
  const before = saved(f.config).notifications;
  const hold = Promise.withResolvers();
  f.notify.mock.mockImplementationOnce(p => { f.launches.push(p.task_id); return hold.promise; });
  try {
    await f.start();
    await f.poll();
    assert.ok(f.logs.includes('notification-journal-full'));
    assert.deepEqual(f.launches, [3, 2]);
    const inFlight = saved(f.config).notifications;
    assert.equal(inFlight[expired], undefined);
    assert.equal(inFlight[first.event_id], undefined);
    assert.equal(inFlight[retry.event_id].accepted, true);
  } finally { hold.resolve(true); }
  await f.stop();
  await f.start();
  await f.stop();
  const full = saved(f.config).notifications;
  assert.deepEqual(f.launches, [3, 2]);
  assert.equal(Object.keys(full).length, 10000);
  for (const [id, prior] of Object.entries(before)) {
    if (prior.accepted && id !== expired) assert.deepEqual(full[id], prior);
  }
  assert.equal(full[first.event_id].accepted, true);
  assert.equal(full[waiting.event_id], undefined);

  f.edit(data => { data.notifications[expiring].expiresAt = 0; });
  await f.start();
  await f.stop();
  assert.deepEqual(f.launches, [3, 2, 4]);
  assert.equal(saved(f.config).notifications[waiting.event_id].accepted, true);
  assert.equal(Object.keys(saved(f.config).notifications).length, 10000);
});

for (const blocked of [true, false]) {
  test('a later-page command retry can pass a ' + (blocked ? 'reserved resource' : 'newer retry'), async t => {
    const first = event(1), tail = event(51);
    const f = setup(t, 'command', after => after
      ? { items: [tail], cursor: '', more: false }
      : { items: [first], cursor: 'page2', more: true });
    const expiresAt = Date.now() + 60000;
    f.config.exclusive = { 1: ['device'], 77: ['device'] };
    f.edit(data => {
      if (blocked) data.attempts[77] = { ...event(77), phase: 'launched', resources: resources(f.config, 77) };
      data.notifications = {
        [first.event_id]: { accepted: false, failures: 1, retryAt: blocked ? 0 : 2, expiresAt },
        [tail.event_id]: { accepted: false, failures: 1, retryAt: 1, expiresAt },
      };
    });
    await f.start();
    await f.stop();
    assert.deepEqual(f.launches, blocked ? [51] : [51, 1]);
    assert.equal(saved(f.config).notifications[tail.event_id].accepted, true);
    if (blocked) assert.equal(saved(f.config).attempts[77].phase, 'launched');
    await f.start();
    await f.stop();
    assert.deepEqual(f.launches, blocked ? [51] : [51, 1]);
  });
}
