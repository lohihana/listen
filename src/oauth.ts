import { json } from './http.js';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { Board, BoardError, delay, verifyIdentity } from './board.js';
import { object, positive, type Config } from './local.js';
import { PrivateDirectory, privateFd, privateFile, trustedDirectory } from './storage.js';

interface Credential {
  resource: string;
  tenant: string;
  agent: string;
  agentId: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  rotating?: true;
  retryAt?: number;
}

export function opaque(value: unknown): value is string {
  return typeof value === 'string' && /^[!-~]+$/.test(value);
}

function decode(c: Config, text: string, loading = false): Credential {
  const saved: unknown = JSON.parse(text);
  if (!object(saved) || saved.resource !== c.endpoint || saved.tenant !== c.tenant
      || saved.agent !== c.agent || !c.agentId || saved.agentId !== c.agentId
      || !opaque(saved.clientId) || !opaque(saved.accessToken) || !opaque(saved.refreshToken)
      || !positive(saved.expiresAt) || (saved.rotating !== undefined && saved.rotating !== true)
      || (!loading && saved.retryAt !== undefined && !positive(saved.retryAt))) throw new BoardError('access');
  return {
    resource: c.endpoint, tenant: c.tenant, agent: c.agent, agentId: c.agentId,
    clientId: saved.clientId, accessToken: saved.accessToken, refreshToken: saved.refreshToken,
    expiresAt: saved.expiresAt, rotating: saved.rotating,
    // Older releases could serialize an overflowing Retry-After as null.
    retryAt: saved.retryAt === undefined || positive(saved.retryAt) ? saved.retryAt : 0,
  };
}

export function issuer(c: Config): string {
  return new URL(c.endpoint).origin + '/api/auth';
}

// Retry only when the request could not connect or the server explicitly
// refused admission. An aggregate may report just its first error's code.
class NotAdmitted extends BoardError {}

function preConnect(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(preConnect);
  if (!object(error)) return false;
  if (error.code === undefined && error instanceof TypeError) return preConnect(error.cause);
  return error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED'
    || error.code === 'ENETUNREACH' || error.code === 'EHOSTUNREACH';
}

async function probe(c: Config) {
  let response;
  try {
    // Even a method rejection proves connectivity, without sending a token.
    response = await fetch(issuer(c) + '/oauth2/token', {
      method: 'HEAD', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    await response.body?.cancel();
  } catch { throw new BoardError('transient'); }
  if (response.status === 429 || (response.status >= 500 && response.status !== 501)) {
    throw new BoardError('transient', delay(response.headers.get('retry-after')));
  }
}

export async function exchange(c: Config, clientId: string, grant: Record<string, string>,
  signal?: AbortSignal): Promise<Credential> {
  if (!opaque(clientId)) throw new BoardError('access');
  const start = Date.now();
  const timeout = AbortSignal.timeout(30000);
  let response;
  try {
    response = await fetch(issuer(c) + '/oauth2/token', {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      body: new URLSearchParams({ ...grant, client_id: clientId, resource: c.endpoint }),
    });
  } catch (error) {
    if (grant.grant_type === 'refresh_token' && preConnect(error)) throw new NotAdmitted('transient');
    throw error;
  }
  // A failure reading the response can never establish non-delivery.
  const token: unknown = await json(response);
  if (!object(token)) throw new BoardError('access');
  if ((response.status === 429 && token.code === 'rate_limited')
      || (response.status === 503 && token.code === 'service_busy')) {
    throw new NotAdmitted('transient', delay(response.headers.get('retry-after')));
  }
  if (response.status !== 200 || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer'
      || !positive(token.expires_in) || token.expires_in < 61 || token.expires_in > 86400 || token.error !== undefined
      || !opaque(token.access_token) || !opaque(token.refresh_token) || !c.agentId
      || token.refresh_token === grant.refresh_token) throw new BoardError('access');
  return {
    resource: c.endpoint, tenant: c.tenant, agent: c.agent, agentId: c.agentId, clientId,
    accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: start + token.expires_in * 1000,
  };
}

interface Snapshot {
  value: Credential;
  text: string;
  version: string;
}

// Bind checks to the actual file instance, including a same-content replacement.
function current(path: string): string | undefined {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return;
  privateFile(path);
  return [s.dev, s.ino, s.ctimeNs, s.size].join('/');
}

export class OAuthFile {
  private readonly path: string;
  private readonly dir: PrivateDirectory;
  private writing = false;
  private verified?: Snapshot;
  private pending?: { marker: Snapshot; candidate: Credential };

  constructor(private readonly c: Config, mode: 'writer' | 'check' = 'writer') {
    if (!c.oauthFile || !c.agentId) throw new BoardError('access');
    this.path = c.oauthFile;
    trustedDirectory(dirname(this.path));
    this.dir = new PrivateDirectory(dirname(this.path));
    if (mode === 'writer') {
      try { this.acquire(); }
      catch (e) { this.close(); throw e; }
    }
  }

  close(): void { this.dir.close(); }

  private acquire() {
    this.dir.lock();
    this.writing = true;
  }

  private version() {
    this.dir.verify();
    return current(this.path);
  }

  private read(): Snapshot | undefined {
    const version = this.version();
    if (!version) return;
    const fd = privateFd(this.path);
    try {
      const text = readFileSync(fd, 'utf8');
      const value = decode(this.c, text, true);
      if (this.version() !== version) throw new BoardError('rotated');
      return { value, text, version };
    } finally { closeSync(fd); }
  }

  private save(value: Credential, previous?: Snapshot): Snapshot {
    if (!this.writing || this.version() !== previous?.version) throw new BoardError('rotated');
    const tmp = this.path + '.' + randomUUID();
    const text = JSON.stringify(value);
    decode(this.c, text);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try {
        privateFile(tmp);
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      this.dir.replace(tmp, this.path, () => {
        const before = this.read();
        if (before?.version !== previous?.version || before?.text !== previous?.text) throw new BoardError('rotated');
      });
    } catch (e) {
      if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
      throw e;
    }
    const saved = this.read();
    if (saved?.text !== text) throw new BoardError('rotated');
    return saved;
  }

  private async publish(value: Credential, previous?: Snapshot, signal?: AbortSignal) {
    decode(this.c, JSON.stringify(value));
    await verifyIdentity(this.c, value.accessToken, signal);
    signal?.throwIfAborted();
    if (value.expiresAt <= Date.now()) throw new BoardError('access');
    try {
      const saved = this.save(value, previous);
      this.verified = saved;
      return saved;
    } catch (e) {
      // Only the same process holding the rotated candidate can retry a
      // local save. Never turn an identity or replacement error into a retry.
      if (this.pending?.candidate === value && !(e instanceof BoardError)) throw new BoardError('transient');
      throw e;
    }
  }

  async pair(authorize: () => Promise<Credential>, signal: AbortSignal): Promise<void> {
    const previous = this.read();
    const candidate = await authorize();
    signal.throwIfAborted();
    await this.publish(candidate, previous, signal);
  }

  private async refresh(saved: Snapshot) {
    if (!this.writing) this.acquire();
    const { value } = saved;
    await probe(this.c);
    // Persist uncertainty before sending the grant. A crash, lost response
    // or failed publication must never replay a possibly spent token.
    const pending = this.save({ ...value, rotating: true }, saved);
    let next;
    try {
      next = await exchange(this.c, value.clientId, { grant_type: 'refresh_token', refresh_token: value.refreshToken });
    } catch (e) {
      if (e instanceof NotAdmitted) {
        this.save({ ...value, retryAt: Date.now() + Math.max(1000, e.retryMs) }, pending);
      }
      throw e;
    }
    this.pending = { marker: pending, candidate: next };
    return this.finishRotation(pending);
  }

  private async finishRotation(saved: Snapshot) {
    const pending = this.pending;
    if (!pending || pending.marker.version !== saved.version || pending.marker.text !== saved.text
        || pending.candidate.expiresAt <= Date.now()) {
      this.pending = undefined;
      throw new BoardError('access');
    }
    // Retry identity verification and publication only. The previous
    // refresh token may already be spent, even if the rename failed.
    try {
      const published = await this.publish(pending.candidate, saved);
      this.pending = undefined;
      return published;
    } catch (e) {
      if (!(e instanceof BoardError && e.reason === 'transient')) this.pending = undefined;
      throw e;
    }
  }

  async board(): Promise<Board> {
    try {
      let saved = this.read();
      if (!saved) throw new BoardError('access');
      if (saved.value.rotating) saved = await this.finishRotation(saved);
      else {
        this.pending = undefined;
        const now = Date.now();
        const deadline = saved.value.retryAt;
        if (deadline !== undefined && (!positive(deadline) || deadline > now + 300000)) {
          // Persist once under the writer lock. A rolling cap at every read
          // would postpone an old deadline indefinitely across restarts.
          if (!this.writing) this.acquire();
          saved = this.save({ ...saved.value, retryAt: now + 300000 }, saved);
        }
        const wait = (saved.value.retryAt ?? 0) - now;
        if (wait > 0) throw new BoardError('transient', wait);
        if (saved.value.expiresAt <= Date.now() + 60000) saved = await this.refresh(saved);
      }
      const { version, value, text } = saved;
      if (this.verified?.version !== version || this.verified.text !== text) {
        await verifyIdentity(this.c, value.accessToken);
        this.verified = saved;
      }
      const check = () => {
        try {
          if (this.verified?.version === version && this.verified.text === text
              && value.expiresAt > Date.now() + 30000 && version === this.version()) return;
        } catch { /* Reopen outside the current scan before making progress. */ }
        throw new BoardError('rotated');
      };
      check();
      return new Board(this.c, {
        token: value.accessToken, check, denied: () => { this.verified = undefined; },
      });
    } catch (e) {
      this.verified = undefined;
      if (e instanceof BoardError) throw e;
      throw new BoardError('access');
    }
  }
}
