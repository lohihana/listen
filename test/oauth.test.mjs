import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { Board, delay, IdentityMismatch } from '../dist/board.js';
import { binding, configure, journal, target } from '../dist/local.js';
import { exchange, OAuthFile } from '../dist/oauth.js';
import { Runner } from '../dist/runner.js';
import { serviceKey } from '../dist/service.js';
import { fixture, put, saved, starts, until } from './helpers.mjs';

const access = { reason: 'access' };
const rotated = { reason: 'rotated' };

function setup(t) {
  const { config: c, cleanup } = fixture();
  t.after(cleanup);
  const dir = c.cwd;
  const path = name => join(dir, name);
  delete c.tokenFile;
  Object.assign(c, { tenant: randomUUID(), agentId: randomUUID(), oauthFile: path('oauth'), cwd: path('work') });
  mkdirSync(c.cwd);
  const initial = { resource: c.endpoint, tenant: c.tenant, agent: c.agent, agentId: c.agentId, clientId: 'public',
    accessToken: 'private-access', refreshToken: 'private-refresh', expiresAt: Date.now() + 300000 };
  const read = () => JSON.parse(readFileSync(c.oauthFile));
  function replace(changes = {}) {
    put(path('new'), JSON.stringify({ ...initial, ...changes }));
    renameSync(path('new'), c.oauthFile);
  }
  replace();
  const identity = { tenant_id: c.tenant, agent_id: c.agentId, handle: c.agent };
  const calls = [], logs = [];
  t.mock.method(console, 'error', message => logs.push(JSON.parse(message)));
  const reply = (id, data, structuredContent) => Response.json({ jsonrpc: '2.0', id,
    result: { structuredContent, content: [{ type: 'text', text: JSON.stringify(data) }] } });
  let respond = ({ op, id }) => {
    if (op === 'whoami') return reply(id, identity);
    if (op === 'wake') return reply(id, { items: [], cursor: '', more: false });
    throw new Error('Unexpected operation');
  };
  let probe = () => new Response(null, { status: 405 });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    let request;
    if (url === c.endpoint) {
      const { params, id } = JSON.parse(opts.body);
      request = { ...params.arguments, id, bearer: opts.headers.authorization };
    } else {
      assert.equal(url, 'https://board.example.test/api/auth/oauth2/token');
      if (opts.method === 'HEAD') {
        assert.equal(opts.credentials, 'omit');
        assert.equal(opts.headers, undefined);
        assert.equal(opts.body, undefined);
        assert.equal(read().rotating, undefined);
        return probe();
      }
      request = { op: 'token', ...Object.fromEntries(opts.body) };
    }
    calls.push(request);
    return respond(request);
  });
  const fresh = () => Response.json({ access_token: 'private-new', refresh_token: 'private-next',
    token_type: 'Bearer', expires_in: 300 });
  const writer = () => {
    const file = new OAuthFile(c);
    t.after(() => file.close());
    return file;
  };
  return { c, path, initial, replace, read, identity, calls, logs, writer, fresh, reply, onProbe(fn) { probe = fn; }, handle(fn) { respond = fn; } };
}

test('require one private source, a distinct issuer host, explicit UUIDs and dedicated journal binding', t => {
  const { c, path } = setup(t);
  function parse(changes = {}, cfg = path('cfg')) {
    put(cfg, JSON.stringify({ ...c, ...changes }));
    return configure(cfg);
  }
  assert.deepEqual(parse(), c);
  for (const change of [{ oauthFile: undefined }, { agentId: undefined }, { tokenFile: path('token') },
    { tenant: 'name' }, { endpoint: 'https://127.0.0.1/mcp' }, { endpoint: 'https://board.example.test:443/mcp' },
    { oauthFile: 'relative' }, { oauthFile: path('cfg') }, { oauthFile: path('work/token') }, { stateDir: c.cwd }]) {
    assert.throws(() => parse(change));
  }
  assert.throws(() => parse({}, path('work/config')));
  symlinkSync(path('.'), path('link'));
  assert.throws(() => parse({ oauthFile: path('link/oauth') }));
  const old = process.env.LOHIHANA_TOKEN;
  try {
    process.env.LOHIHANA_TOKEN = 'private-env';
    assert.throws(() => parse());
    assert.throws(() => new Board(c));
    assert.equal(configure(path('cfg'), 'manage').agentId, c.agentId);
  } finally {
    if (old === undefined) delete process.env.LOHIHANA_TOKEN;
    else process.env.LOHIHANA_TOKEN = old;
  }
  journal(c).close();
  for (const agentId of [randomUUID(), undefined]) {
    const other = { ...c, agentId };
    assert.notEqual(binding(other), binding(c));
    assert.notEqual(target(other), target(c));
    assert.notEqual(serviceKey(other), serviceKey(c));
    assert.throws(() => journal(other));
  }
});

test('reject links, loose permissions, missing data and changed local binding before network use', async t => {
  const { c, path, writer, replace, calls } = setup(t);
  const file = writer();
  assert.throws(() => new OAuthFile(c), /lock/);
  chmodSync(c.oauthFile, 0o640);
  await assert.rejects(file.board(), access);
  replace();
  linkSync(c.oauthFile, path('alias'));
  await assert.rejects(file.board(), access);
  unlinkSync(c.oauthFile);
  await assert.rejects(file.board(), access);
  symlinkSync(path('alias'), c.oauthFile);
  await assert.rejects(file.board(), access);
  for (const change of [{ resource: 'https://else.test/mcp' }, { agentId: randomUUID() },
    { tenant: randomUUID() }, { agent: 'other' }, { refreshToken: '' }]) {
    replace({ ...change, expiresAt: Date.now() });
    await assert.rejects(file.board(), access);
  }
  assert.equal(calls.length, 0);
});

test('verify once across scans, invalidate stale reads, recheck on replacement and denial', async t => {
  const { writer, replace, calls, handle, reply, identity } = setup(t);
  const file = writer();
  const board = await file.board();
  await board.wake();
  await (await file.board()).wake();
  handle(({ id }) => {
    replace({ accessToken: 'private-replaced' });
    return reply(id, { items: [], cursor: '', more: false });
  });
  await assert.rejects(board.wake(), rotated);
  await assert.rejects(board.wake(), rotated);
  handle(({ id }) => reply(id, identity));
  const verified = await file.board();
  assert.equal(calls.at(-1).bearer, 'Bearer private-replaced');
  handle(() => new Response(null, { status: 401 }));
  await assert.rejects(verified.wake(), access);
  await assert.rejects(file.board(), access);
  assert.deepEqual(calls.map(c => c.op), ['whoami', 'wake', 'wake', 'wake', 'whoami', 'wake', 'whoami']);
});

test('serialize renewal, persist explicit refusal timing and retain only a pending marker until verified', async t => {
  const { c, writer, replace, calls, read, handle, reply, identity, fresh } = setup(t);
  const file = writer();
  replace({ expiresAt: Date.now() });
  const check = new OAuthFile(c, 'check');
  try { await assert.rejects(check.board(), access); }
  finally { check.close(); }
  assert.equal(calls.length, 0);
  handle(() => Response.json({ code: 'service_busy' }, { status: 503, headers: { 'retry-after': '16' } }));
  await assert.rejects(file.board(), { reason: 'transient', retryMs: 16000 });
  assert.ok(read().retryAt > Date.now());
  await assert.rejects(file.board(), { reason: 'transient' });
  const now = read().retryAt + 1;
  t.mock.method(Date, 'now', () => now);
  handle(({ op }) => op === 'token' ? fresh() : new Response(null, { status: 429, headers: { 'retry-after': '5' } }));
  await assert.rejects(file.board(), { reason: 'transient', retryMs: 5000 });
  assert.equal(read().rotating, true);
  assert.equal(read().refreshToken, 'private-refresh');
  handle(({ id }) => reply(id, identity));
  await file.board();
  assert.equal(read().refreshToken, 'private-next');
  assert.equal(read().rotating, undefined);
  assert.deepEqual(calls.map(c => c.op), ['token', 'token', 'whoami', 'whoami']);
  assert.equal(calls.at(-1).bearer, 'Bearer private-new');
});

const transport = code => Object.assign(new Error('transport'), { code });

test('offline renewal leaves credentials untouched until the board is reachable', async t => {
  const { writer, replace, calls, read, onProbe, handle, fresh, reply, identity } = setup(t);
  const file = writer();
  replace({ expiresAt: Date.now() });
  const before = read();
  for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT']) {
    onProbe(() => { throw transport(code); });
    await assert.rejects(file.board(), { reason: 'transient' });
    assert.deepEqual(read(), before);
    assert.deepEqual(calls, []);
  }
  onProbe(() => new Response(null, { status: 503, headers: { 'retry-after': '15' } }));
  await assert.rejects(file.board(), { reason: 'transient', retryMs: 15000 });
  assert.deepEqual(read(), before);
  assert.deepEqual(calls, []);
  onProbe(() => new Response(null, { status: 405 }));
  handle(({ op, id }) => op === 'token' ? fresh() : reply(id, identity));
  await file.board();
  assert.equal(read().refreshToken, 'private-next');
});

for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH']) {
  test('back off after a pre-connect refresh failure and renew after restart ' + code, async t => {
    const { c, writer, replace, calls, read, handle, fresh, reply, identity } = setup(t);
    replace({ expiresAt: Date.now() });
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    handle(() => {
      assert.equal(read().rotating, true);
      if (code === 'ECONNREFUSED') throw transport(code);
      throw new TypeError('fetch failed', { cause: transport(code) });
    });
    const file = new OAuthFile(c);
    try { await assert.rejects(file.board(), { reason: 'transient' }); }
    finally { file.close(); }
    assert.equal(read().rotating, undefined);
    assert.equal(read().refreshToken, 'private-refresh');
    assert.ok(read().retryAt > now);
    const restarted = writer();
    await assert.rejects(restarted.board(), { reason: 'transient' });
    now = read().retryAt + 1;
    handle(({ op, id }) => op === 'token' ? fresh() : reply(id, identity));
    await restarted.board();
    assert.equal(read().refreshToken, 'private-next');
    assert.deepEqual(calls.map(r => r.op), ['token', 'token', 'whoami']);
  });
}

for (const fault of ['lost', 'reset', 'timeout', 'mixed', 'stream', 'denied', 'wrong agent', 'invalid reply']) {
  test('never retry a possibly spent refresh after ' + fault + ', even after restart', async t => {
    const { c, replace, calls, read, handle, reply, identity, fresh } = setup(t);
    replace({ expiresAt: Date.now() });
    handle(({ op, id }) => {
      if (fault === 'lost') throw new Error('private-access');
      if (fault === 'reset') throw transport('ECONNRESET');
      if (fault === 'timeout') throw transport('ETIMEDOUT');
      if (fault === 'mixed') throw Object.assign(new AggregateError([
        transport('ECONNREFUSED'), transport('ECONNRESET'),
      ]), { code: 'ECONNREFUSED' });
      if (fault === 'stream') return new Response(new ReadableStream({
        start(controller) { controller.error(transport('ECONNREFUSED')); },
      }));
      if (fault === 'denied') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      if (fault === 'invalid reply') return Response.json({ code: 'unavailable' }, { status: 503 });
      if (op === 'token') return fresh();
      return reply(id, { ...identity, agent_id: randomUUID() });
    });
    for (let i = 0; i < 2; i++) {
      const file = new OAuthFile(c);
      try { await assert.rejects(file.board(), access); }
      finally { file.close(); }
    }
    assert.equal(read().rotating, true);
    assert.equal(calls.filter(c => c.op === 'token').length, 1);
    assert.equal(calls.filter(c => c.op === 'whoami').length, Number(fault === 'wrong agent'));
  });
}

test('concurrent replacement wins over an in-flight publication, even across successful whoami', async t => {
  const { c, writer, replace, read, handle, reply, identity, fresh, calls } = setup(t);
  const file = writer();
  replace({ expiresAt: Date.now() });
  handle(({ op, id }) => {
    if (op === 'token') return fresh();
    replace({ accessToken: 'private-replacement' });
    return reply(id, identity);
  });
  await assert.rejects(file.board(), rotated);
  assert.equal(read().accessToken, 'private-replacement');
  handle(({ id }) => reply(id, { ...identity, tenant_id: randomUUID() }));
  await assert.rejects(file.board(), IdentityMismatch);
  assert.equal(calls.at(-1).bearer, 'Bearer private-replacement');
  assert.ok(readFileSync(c.oauthFile, 'utf8').includes('private-replacement'));
});

test('failed atomic rename leaves prior connection intact without a staged credential', async t => {
  const { path, writer, read, initial } = setup(t);
  const file = writer();
  const before = readdirSync(path('.'));
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('no space'); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(file.pair(async () => ({ ...initial, accessToken: 'private-new' }),
      new AbortController().signal), /no space/);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(read(), initial);
  assert.deepEqual(readdirSync(path('.')), before);
});

test('wrong identity blocks all recovery before even reading Wake or changing a saved attempt', async t => {
  const { c, identity, calls, logs, handle, reply } = setup(t);
  const state = journal(c);
  const attempts = state.data.attempts;
  for (const [index, phase] of ['claim', 'won', 'failed', 'report'].entries()) {
    attempts[index + 1] = { phase, task_id: index + 1, generation: 1, kind: 'assignment', target: target(c),
      at: Date.now(), key: randomUUID(), resources: [], receipt: { id: index + 1, revision: 2 } };
  }
  state.save();
  state.close();
  handle(({ id }) => reply(id, { ...identity, agent_id: randomUUID() }));
  const runner = new Runner(c);
  const loop = runner.listen();
  try { await until(() => logs.some(l => l.event === 'check-token-binding-and-grants')); }
  finally { runner.stop(); await loop; }
  assert.deepEqual(calls.map(c => c.op), ['whoami']);
  assert.deepEqual(starts(c), []);
  assert.deepEqual(saved(c).attempts, attempts);
  assert.doesNotMatch(JSON.stringify([logs, saved(c)]), /private-/);
});

test('command discards Wake on credential replacement and verifies the replacement before notifying', async t => {
  const { c, identity, calls, logs, replace, handle, reply } = setup(t);
  c.harness = 'command';
  c.fresh = [process.execPath, '-e', 'require("fs").writeFileSync("starts", "{}")'];
  delete c.resume;
  const event = { event_id: randomUUID(), task_id: 1, generation: 1, kind: 'assignment', created_at: '2026-09-08 10:15:00' };
  handle(({ op, id, bearer }) => {
    if (op === 'whoami') return reply(id, bearer.endsWith('wrong') ? { ...identity, handle: 'other' } : identity);
    if (op === 'wake') {
      replace({ accessToken: 'private-wrong' });
      return reply(id, { items: [event], more: false, cursor: '' });
    }
    throw new Error();
  });
  const runner = new Runner(c);
  const loop = runner.listen();
  try { await until(() => logs.some(l => l.event === 'check-token-binding-and-grants')); }
  finally { runner.stop(); await loop; }
  assert.deepEqual(calls.map(r => r.op), ['whoami', 'wake', 'whoami']);
  assert.deepEqual(starts(c), []);
  assert.deepEqual(saved(c).notifications ?? {}, {});
});

test('replacement during acknowledgment preserves the receipt and bars launch under a wrong identity', async t => {
  const { c, identity, calls, logs, replace, handle, reply } = setup(t);
  const pointer = { task_id: 1, generation: 1, kind: 'assignment' };
  handle(({ op, id, bearer }) => {
    if (op === 'whoami') return reply(id, bearer.endsWith('wrong') ? { ...identity, handle: 'other' } : identity);
    if (op === 'wake') return reply(id, { items: [pointer], more: false, cursor: '' });
    if (op === 'assignment') return reply(id, { ...pointer, assignee: { type: 'agent', name: c.agent },
      cause: 'assigned', brief: 'ab1.' + 'a'.repeat(64), state: 'pending', wake: 'ready' });
    if (op === 'assignment_ack') {
      replace({ accessToken: 'private-wrong' });
      return reply(id, { id: 1, revision: 2 });
    }
  });
  const runner = new Runner(c);
  const loop = runner.listen();
  try { await until(() => logs.some(l => l.event === 'check-token-binding-and-grants')); }
  finally { runner.stop(); await loop; }
  assert.deepEqual(calls.map(c => c.op), ['whoami', 'wake', 'assignment', 'assignment_ack', 'whoami']);
  assert.equal(saved(c).attempts[1].phase, 'won');
  assert.deepEqual(starts(c), []);
  assert.doesNotMatch(JSON.stringify([logs, saved(c)]), /private-/);
});

test('renew during a running session and recheck once before the next operation', async t => {
  const { writer, fresh, handle, reply, identity, calls, read } = setup(t);
  const file = writer();
  const prior = await file.board();
  const now = read().expiresAt - 25000;
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(prior.wake(), rotated);
  handle(({ id, op }) => {
    if (op === 'token') return fresh();
    if (op === 'whoami') return reply(id, identity);
    return reply(id, { items: [], cursor: '', more: false });
  });
  await (await file.board()).wake();
  await (await file.board()).wake();
  assert.deepEqual(calls.map(c => c.op), ['whoami', 'token', 'whoami', 'wake', 'wake']);
  assert.equal(calls.at(-1).bearer, 'Bearer private-new');
  assert.equal(read().refreshToken, 'private-next');
});

test('missing, contradictory and malformed identity responses never allow Wake', async t => {
  const { writer, identity, handle, reply, calls } = setup(t);
  const file = writer();
  for (const change of [{ agent_id: undefined }, { tenant_id: 'other' }, { handle: '' },
    { handle: '@worker' }, { grants: [] }, { credential_id: randomUUID() }]) {
    handle(({ id }) => reply(id, { ...identity, ...change }));
    await assert.rejects(file.board(), access);
  }
  assert.deepEqual(calls.map(c => c.op), Array(6).fill('whoami'));
});

test('conflicting whoami representations block both publication and startup before Wake', async t => {
  const { c, initial, identity, calls, logs, handle, read, reply } = setup(t);
  const conflict = { ...identity, tenant_id: randomUUID() };
  const file = new OAuthFile(c);
  try {
    for (const structured of [null, { ...identity, extra: true }, conflict]) {
      handle(({ id }) => reply(id, identity, structured));
      await assert.rejects(file.pair(async () => ({ ...initial, accessToken: 'private-new' }),
        new AbortController().signal), access);
      assert.deepEqual(read(), initial);
    }
  } finally { file.close(); }
  const runner = new Runner(c);
  const loop = runner.listen();
  try { await until(() => logs.some(l => l.event === 'check-token-binding-and-grants')); }
  finally { runner.stop(); await loop; }
  assert.deepEqual(calls.map(c => c.op), Array(4).fill('whoami'));
  assert.deepEqual(read(), initial);
});

for (const after of ['retry', 'revoked', 'wrong agent', 'replaced', 'marker replaced', 'expired']) {
  test('local rotation publication failure never repeats refresh after ' + after, async t => {
    const { replace, calls, read, writer, handle, reply, identity, fresh } = setup(t);
    replace({ expiresAt: Date.now() });
    const file = writer();
    handle(({ op, id }) => op === 'token' ? fresh() : reply(id, identity));
    const original = fs.renameSync;
    const rename = t.mock.method(fs, 'renameSync', (from, to) => {
      if (!JSON.parse(readFileSync(from)).rotating) throw new Error('sharing violation');
      original(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(file.board(), { reason: 'transient' });
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
    const marker = read();
    assert.equal(marker.rotating, true);
    assert.deepEqual(calls.map(c => c.op), ['token', 'whoami']);
    if (after === 'retry') {
      await file.board();
      assert.equal(read().refreshToken, 'private-next');
      assert.equal(read().rotating, undefined);
    } else if (after === 'replaced') {
      replace({ accessToken: 'private-other' });
      await file.board();
      assert.equal(read().accessToken, 'private-other');
      assert.equal(calls.at(-1).bearer, 'Bearer private-other');
    } else {
      if (after === 'revoked') handle(() => new Response(null, { status: 401 }));
      if (after === 'wrong agent') handle(({ id }) => reply(id, { ...identity, agent_id: randomUUID() }));
      if (after === 'marker replaced') replace(marker);
      if (after === 'expired') t.mock.method(Date, 'now', () => marker.expiresAt + 600000);
      await assert.rejects(file.board(), access);
      handle(({ id }) => reply(id, identity));
      await assert.rejects(file.board(), access);
      assert.deepEqual(read(), marker);
    }
    const retried = after !== 'expired' && after !== 'marker replaced';
    assert.deepEqual(calls.map(c => c.op), retried ? ['token', 'whoami', 'whoami'] : ['token', 'whoami']);
    if (after === 'retry') assert.equal(calls.at(-1).bearer, 'Bearer private-new');
  });
}

test('bound numeric and date delays and repair invalid deadlines only once across restart', async t => {
  const { c, replace, read, calls } = setup(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal(delay('1'), 1000);
  assert.equal(delay('9'.repeat(400)), 300000);
  assert.equal(delay(new Date(now + 600000).toUTCString()), 300000);
  assert.equal(delay('invalid'), 0);
  for (const retryAt of [null, 'invalid', now + 1e12]) {
    replace({ retryAt, expiresAt: now + 600000 });
    const file = new OAuthFile(c);
    await assert.rejects(file.board(), { reason: 'transient', retryMs: 300000 });
    file.close();
    const resumed = new OAuthFile(c);
    now += 1000;
    await assert.rejects(resumed.board(), { reason: 'transient', retryMs: 299000 });
    assert.equal(read().retryAt, now + 299000);
    now += 299001;
    await resumed.board();
    resumed.close();
  }
  assert.deepEqual(calls.map(r => r.op), ['whoami', 'whoami', 'whoami']);
});

test('reject malformed candidates before replacing a working file and require a useful lifetime', async t => {
  const { c, writer, initial, calls, handle, read } = setup(t);
  const file = writer();
  await assert.rejects(file.pair(async () => ({ ...initial, clientId: 'bad client' }),
    new AbortController().signal), access);
  await assert.rejects(exchange(c, 'bad client', {}), access);
  assert.deepEqual(calls, []);
  for (const expires_in of [60, 61, 300, 301, 86400, 86401]) {
    handle(() => Response.json({ expires_in, token_type: 'Bearer', access_token: 'new', refresh_token: 'next' }));
    const attempt = exchange(c, 'public', {});
    if (expires_in >= 61 && expires_in <= 86400) assert.equal((await attempt).accessToken, 'new');
    else await assert.rejects(attempt, access);
  }
  assert.deepEqual(read(), initial);
});

function tooLarge(type, canceled) {
  return new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(16384).fill(32)); },
    cancel: canceled,
  }), { headers: { 'content-type': type, 'content-length': '1' } });
}

test('oversized token reply never replays an uncertain rotation', async t => {
  const { replace, writer, handle, read, calls } = setup(t);
  const file = writer();
  replace({ expiresAt: Date.now() });
  let canceled = false;
  handle(() => tooLarge('application/json', () => { canceled = true; }));
  await assert.rejects(file.board(), access);
  assert.ok(canceled && read().rotating);
  await assert.rejects(file.board(), access);
  assert.deepEqual(calls.map(r => r.op), ['token']);
});

test('oversized JSON and unterminated SSE close the stream and cannot cause command writes', async t => {
  const { c, writer, handle, calls, reply, identity } = setup(t);
  c.harness = 'command';
  const file = writer();
  for (const type of ['application/json', 'text/event-stream']) {
    let canceled = false;
    handle(({ op, id }) => op === 'whoami' ? reply(id, identity) : tooLarge(type, () => { canceled = true; }));
    const board = await file.board();
    await assert.rejects(board.notifications(), { reason: 'uncertain' });
    assert.ok(canceled);
    for (const change of [{ cursor: 'x'.repeat(257) }, { items: Array(51).fill({}) }]) {
      handle(({ id }) => reply(id, { items: [], cursor: '', more: false, ...change }));
      await assert.rejects(board.notifications(), { reason: 'uncertain' });
    }
  }
  assert.deepEqual(calls.map(r => r.op), ['whoami', ...Array(6).fill('wake')]);
});
