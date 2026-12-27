import { json } from './http.js';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { delimiter, isAbsolute, sep } from 'node:path';
import { BoardError, IdentityMismatch } from './board.js';
import { trustedDirectory } from './storage.js';
import { openWindowsBrowser } from './windows.js';
import { log, object, pendingWrite, snapshot, type Config } from './local.js';
import { exchange, issuer, OAuthFile, opaque } from './oauth.js';

function launch(c: Config, url: string, fail: () => void) {
  if (process.platform === 'win32') return openWindowsBrowser(url, fail);
  const paths: string[] = [];
  const mac = process.platform === 'darwin';
  for (const path of (mac ? '/usr/bin:/bin' : process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(path)) continue;
    try {
      const dir = realpathSync.native(path);
      trustedDirectory(dir, false);
      if (!dir.includes(delimiter) && dir !== c.cwd && !dir.startsWith(c.cwd + sep)) paths.push(dir);
    } catch { /* Exclude missing or untrusted search paths. */ }
  }
  if (!paths.length) throw new Error('Missing trusted PATH');
  const env: NodeJS.ProcessEnv = { PATH: paths.join(delimiter) };
  for (const key of ['HOME', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME', 'XDG_CURRENT_DESKTOP', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const opener = spawn(mac ? '/usr/bin/open' : 'xdg-open', [url], { cwd: '/', stdio: 'ignore', env });
  opener.once('error', fail);
  opener.once('exit', status => { if (status !== 0) fail(); });
  // Some openers remain attached to a browser after handoff.
  opener.unref();
}

function outcome(req: IncomingMessage, host: string, expectedIssuer: string, state: string) {
  if (req.method !== 'GET' || !req.url?.startsWith('/callback?') || req.url.includes('#')
      || req.headers.host !== host || req.headers.referer !== undefined
      || req.rawHeaders.filter((key, i) => i % 2 === 0 && key.toLowerCase() === 'host').length !== 1) return;
  const params = new URLSearchParams(req.url.slice('/callback?'.length));
  const returned = params.get('state');
  if (!returned || !/^[A-Za-z0-9_-]{43}$/.test(returned)
      || !timingSafeEqual(Buffer.from(returned), Buffer.from(state)) || params.get('iss') !== expectedIssuer) return;
  const denied = params.get('error') === 'access_denied';
  const allowed = denied ? ['state', 'iss', 'error', 'error_description', 'error_uri'] : ['state', 'iss', 'code'];
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return;
  }
  if (denied) return null;
  const code = params.get('code');
  if (code && /^[!-~]+$/.test(code)) return code;
}

async function authorize(c: Config, signal: AbortSignal) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000 });
  server.setTimeout(10000);
  server.maxConnections = 32;
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening', { signal });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error();
    const host = '127.0.0.1:' + address.port;
    const redirect = 'http://' + host + '/callback';
    const origin = new URL(c.endpoint).origin;
    const base = issuer(c);
    const response = await fetch(base + '/oauth2/register', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Lohihana listener', redirect_uris: [redirect],
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
    });
    const client: unknown = await json(response);
    if (response.status !== 201 || !object(client) || !opaque(client.client_id)
        || (client.token_endpoint_auth_method !== undefined && client.token_endpoint_auth_method !== 'none')
        || client.client_secret || JSON.stringify(client.redirect_uris) !== JSON.stringify([redirect])) throw new Error();
    const query = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, resource: c.endpoint, state,
      response_type: 'code', scope: 'mcp offline_access', code_challenge_method: 'S256', code_challenge: challenge,
    });
    const code = await new Promise<string>((resolve, reject) => {
      signal.throwIfAborted();
      const fail = () => reject(new Error());
      signal.addEventListener('abort', fail, { once: true });
      server.once('error', fail);
      let used = false, refused = 0;
      server.on('request', (req, res) => {
        const result = used ? undefined : outcome(req, host, base, state);
        const valid = result !== undefined;
        if (valid) used = true;
        res.writeHead(valid ? 200 : 400, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
          'content-type': 'text/plain', connection: 'close' }).end(valid ? 'Received' : 'Refused');
        if (result === null || (!valid && ++refused >= 32)) fail();
        else if (result) resolve(result);
      });
      launch(c, base + '/oauth2/authorize?' + query, fail);
    });
    return exchange(c, client.client_id, { grant_type: 'authorization_code', code,
      redirect_uri: redirect, code_verifier: verifier }, signal);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function pair(c: Config, signal: AbortSignal): Promise<boolean> {
  let file;
  try {
    if (pendingWrite(c)) throw new Error();
    snapshot(c);
    file = new OAuthFile(c);
    await file.pair(() => authorize(c, signal), signal);
    console.log(JSON.stringify({ action: 'paired', tenant: c.tenant, agent: c.agent, agentId: c.agentId }));
    return true;
  } catch (e) {
    if (e instanceof IdentityMismatch) log(e.detail);
    log('Pairing failed or canceled. Check private files, locks and browser. If approved, inspect and revoke only the affected listener connection.',
      undefined, e instanceof BoardError ? { retryMs: e.retryMs } : undefined);
    return false;
  } finally { file?.close(); }
}
