// Exercise the actual entry point and loopback receiver on both runtimes.
// A synthetic HTTPS issuer checks the public registration and PKCE exchange.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import test from 'node:test';
import { cli, fixture, put, until } from './helpers.mjs';

export function pairing(binary) {
  test('pair through a temporary IPv4 callback, reject ambiguity, verify and rotate before discovery', async t => {
    const { config: c, cleanup } = fixture();
    t.after(cleanup);
    const root = c.cwd;
    const path = name => join(root, name);
    c.cwd = join(root, 'work');
    mkdirSync(c.cwd);
    const cert = path('cert'), cfg = path('config'), opener = path('xdg-open'), visit = path('url');
    delete c.tokenFile;
    Object.assign(c, { tenant: randomUUID(), agentId: randomUUID(), oauthFile: path('oauth') });
    put(opener, '#!/bin/sh\n[ "$#" = 1 ] && printf "%s" "$1" > "${0%/*}/url.new" && /bin/mv "${0%/*}/url.new" "${0%/*}/url"\n');
    chmodSync(opener, 0o700);
    c.fresh[0] = c.resume[0] = path('native');
    put(c.fresh[0], '#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli 1.2.3"\n');
    chmodSync(c.fresh[0], 0o700);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', path('key'), '-out', cert],
      { stdio: 'ignore' });
    let callback, query, verifier, generation = 0;
    let identity = { tenant_id: c.tenant, agent_id: c.agentId, handle: c.agent };
    const calls = [];
    let holdIdentity = false, clientId = 'public';
    const server = createServer({ key: readFileSync(path('key')), cert: readFileSync(cert) }, async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.setHeader('content-type', 'application/json');
      assert.equal(req.headers.cookie, undefined);
      if (req.url === '/api/auth/oauth2/register') {
        const client = JSON.parse(body);
        assert.equal(client.token_endpoint_auth_method, 'none');
        assert.equal(client.redirect_uris.length, 1);
        callback = new URL(client.redirect_uris[0]);
        assert.match(callback.href, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        res.statusCode = 201;
        return res.end(JSON.stringify({ client_id: clientId, ...client }));
      }
      if (req.url === '/api/auth/oauth2/token') {
        if (req.method === 'HEAD') {
          assert.equal(req.headers.authorization, undefined);
          assert.equal(body, '');
          assert.equal(JSON.parse(readFileSync(c.oauthFile)).rotating, undefined);
          res.statusCode = 405;
          return res.end();
        }
        const params = new URLSearchParams(body);
        assert.equal(params.get('client_id'), 'public');
        assert.equal(params.get('resource'), c.endpoint);
        if (params.get('grant_type') === 'authorization_code') {
          verifier = params.get('code_verifier');
          assert.equal(params.get('redirect_uri'), callback.href);
          assert.equal(params.get('code'), 'test-code');
          assert.equal(createHash('sha256').update(verifier).digest('base64url'), query.get('code_challenge'));
        } else {
          assert.equal(params.get('grant_type'), 'refresh_token');
          assert.equal(params.get('refresh_token'), 'test-refresh-' + generation);
          assert.equal(JSON.parse(readFileSync(c.oauthFile)).rotating, true);
        }
        generation++;
        return res.end(JSON.stringify({ token_type: 'Bearer', expires_in: 300,
          access_token: 'test-access-' + generation, refresh_token: 'test-refresh-' + generation }));
      }
      assert.equal(req.url, '/mcp');
      assert.equal(req.headers.authorization, 'Bearer test-access-' + generation);
      const { id, method, params } = JSON.parse(body);
      calls.push(params.arguments?.op ?? method);
      let result;
      if (method === 'tools/list') {
        const tools = ['query/wake', 'get/assignment', 'act/assignment_ack', 'note/return', 'get/mention', 'act/mention_ack'].map(entry => {
          const [family, op] = entry.split('/');
          return { name: 'taskctl_' + family, inputSchema: { properties: { op: { enum: [op] } } } };
        });
        result = { tools };
      } else {
        assert.equal(params.name, 'taskctl_setup');
        assert.deepEqual(params.arguments, { op: 'whoami' });
        if (holdIdentity) return;
        result = { content: [{ type: 'text', text: JSON.stringify(identity) }], structuredContent: identity };
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'https://localhost:' + server.address().port;
    c.endpoint = origin + '/mcp';
    put(cfg, JSON.stringify(c));
    const running = new Set();
    t.after(async () => {
      for (const child of running) child.kill('SIGKILL');
      await Promise.all([...running].map(child => once(child, 'close')));
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    function start(action) {
      const args = ['listen', action, '--config', cfg];
      const child = spawn(binary ?? process.execPath, binary ? args : [cli, ...args], {
        env: { PATH: root, NODE_EXTRA_CA_CERTS: cert }, timeout: 20000, killSignal: 'SIGKILL',
      });
      running.add(child);
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
      const done = once(child, 'close').then(([code]) => {
        running.delete(child);
        assert.doesNotMatch(output, /test-access|test-refresh|test-code|code_challenge/);
        if (verifier) assert.ok(!output.includes(verifier));
        return { code, output };
      });
      return { child, done };
    }
    const seen = new Set();
    async function begin() {
      if (existsSync(visit)) unlinkSync(visit);
      const proc = start('pair');
      await Promise.race([until(() => existsSync(visit)), proc.done.then(r => assert.fail(r.output))]);
      const url = new URL(readFileSync(visit, 'utf8'));
      assert.equal(url.origin + url.pathname, origin + '/api/auth/oauth2/authorize');
      query = url.searchParams;
      assert.equal(query.get('redirect_uri'), callback.href);
      assert.equal(query.get('code_challenge_method'), 'S256');
      assert.equal(query.get('scope'), 'mcp offline_access');
      assert.ok(!query.has('code_verifier'));
      for (const key of ['code_challenge', 'state']) {
        assert.match(query.get(key), /^[A-Za-z0-9_-]{43}$/);
        assert.ok(!seen.has(query.get(key)));
        seen.add(query.get(key));
      }
      return proc;
    }
    function send(change, extra = '', headers = {}, path = '/callback') {
      const params = new URLSearchParams({ state: query.get('state'), iss: origin + '/api/auth', ...change });
      return fetch(callback.origin + path + '?' + params + extra, { headers }).then(r => r.status);
    }
    for (clientId of ['invalid id', 'x'.repeat(65536)]) {
      assert.equal((await start('pair').done).code, 1);
      assert.ok(!existsSync(visit) && !existsSync(c.oauthFile));
    }
    clientId = 'public';
    const refused = await begin();
    for (let i = 1; i <= 32; ++i) {
      const status = await send({ code: 'test-code', state: 'x'.repeat(43) }).catch(() => 0);
      assert.ok(status === 400 || (i === 32 && status === 0));
    }
    assert.equal((await refused.done).code, 1);
    assert.ok(!existsSync(c.oauthFile));
    const first = await begin();
    const valid = { code: 'test-code' };
    for (const args of [[{ ...valid, state: 'stale' }], [{ ...valid, iss: origin }], [valid, '&code=other'],
      [valid, '&state=' + query.get('state')], [valid, '&error=access_denied'], [valid, '', {}, '/other'],
      [valid, '', { referer: 'https://elsewhere.test/' }], [valid, '&unknown=1']]) assert.equal(await send(...args), 400);
    const wrongHost = new URLSearchParams({ state: query.get('state'), iss: origin + '/api/auth', ...valid });
    const response = await once(get(callback.href + '?' + wrongHost, { headers: { host: 'elsewhere.test' } }), 'response');
    assert.equal(response[0].statusCode, 400);
    response[0].resume();
    assert.equal((await start('pair').done).code, 1);
    assert.equal(await send(valid, '', { cookie: 'unrelated=local-cookie' }), 200);
    const paired = await first.done;
    assert.equal(paired.code, 0, paired.output);
    assert.doesNotMatch(paired.output, /local-cookie/);
    assert.equal(JSON.parse(paired.output).action, 'paired');
    assert.equal(statSync(c.oauthFile).mode & 0o777, 0o600);
    assert.ok(!existsSync(c.stateDir));
    await assert.rejects(send(valid));
    const saved = JSON.parse(readFileSync(c.oauthFile));
    assert.equal(saved.accessToken, 'test-access-1');
    put(c.oauthFile, JSON.stringify({ ...saved, expiresAt: Date.now() }));
    const checked = await start('check').done;
    assert.equal(checked.code, 0, checked.output);
    const before = readFileSync(c.oauthFile, 'utf8');
    assert.equal(JSON.parse(before).refreshToken, 'test-refresh-2');
    // Leave whoami unanswered. Cancellation must interrupt the final
    // fetch and release the directory lock for the next pairing.
    const delayed = await begin();
    holdIdentity = true;
    assert.equal(await send(valid), 200);
    await until(() => calls.length === 4);
    const closed = once(delayed.child, 'close', { signal: AbortSignal.timeout(3000) });
    delayed.child.kill('SIGTERM');
    await closed;
    assert.equal((await delayed.done).code, 1);
    assert.equal(readFileSync(c.oauthFile, 'utf8'), before);
    holdIdentity = false;
    const wrong = await begin();
    identity = { ...identity, agent_id: randomUUID() };
    assert.equal(await send(valid), 200);
    const mismatch = await wrong.done;
    assert.equal(mismatch.code, 1);
    assert.match(mismatch.output, /identity mismatch/);
    const denied = await begin();
    assert.equal(await send({ error: 'access_denied' }), 200);
    assert.equal((await denied.done).code, 1);
    const canceled = await begin();
    canceled.child.kill('SIGINT');
    assert.equal((await canceled.done).code, 1);
    await assert.rejects(send(valid));
    assert.equal(readFileSync(c.oauthFile, 'utf8'), before);
    assert.deepEqual(calls, ['whoami', 'whoami', 'tools/list', 'whoami', 'whoami']);
    assert.equal(generation, 4);
  });
}
