import { body, json, Oversized } from './http.js';
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { trustedDirectory } from './storage.js';
import {
  object, positive, readPrivate, uuid, wakeKinds, type AssignmentPointer, type Config, type MentionPointer,
  type Offer, type Pointer, type Receipt, type WakeEvent,
} from './local.js';

export class BoardError extends Error {
  constructor(readonly reason: 'access' | 'transient' | 'refused' | 'uncertain' | 'rotated', readonly retryMs = 0) {
    super(reason);
  }

  get retryable(): boolean {
    return this.reason === 'transient' || this.reason === 'rotated';
  }
}

interface Credential {
  value: string;
  version?: string;
}

function version(path: string): string {
  trustedDirectory(dirname(path));
  const s = lstatSync(path, { bigint: true });
  return [s.dev, s.ino, s.ctimeNs, s.size].join('/');
}

function token(c: Config): Credential {
  if (c.oauthFile || !uuid(c.agentId) || !uuid(c.tenant)) throw new BoardError('access');
  try {
    const before = c.tokenFile && version(c.tokenFile);
    let value = c.tokenFile ? readPrivate(c.tokenFile).trim() : process.env.LOHIHANA_TOKEN;
    if (c.tokenFile && before !== version(c.tokenFile)) throw new BoardError('rotated');
    // Local labels can rule out a conflict before sending a secret.
    // Only the live whoami response establishes the binding.
    if (c.tokenFormat === 'issued') {
      const issued: unknown = JSON.parse(value ?? '');
      if (!object(issued) || issued.endpoint !== c.endpoint || issued.tenant !== c.tenant
          || issued.agent !== c.agent || (issued.agentId !== undefined && issued.agentId !== c.agentId)
          || typeof issued.token !== 'string') throw new BoardError('access');
      value = issued.token;
    }
    // A conflicting v1 tenant prefix can rule a token out. Agreement
    // cannot establish identity or replace the sponsor's record.
    if (value?.startsWith('lh_agt_v1.') && uuid(c.tenant)
        && value.split('.')[1] !== c.tenant.toLowerCase()) throw new BoardError('access');
    if (value && !/\s/.test(value) && !value.startsWith('{')) return { value, version: before };
  } catch (e) {
    if (e instanceof BoardError) throw e;
  }
  throw new BoardError('access');
}

export function delay(header: string | null): number {
  if (!header) return 0;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  if (!Number.isFinite(ms)) return ms === Infinity ? 300000 : 0;
  return Math.min(300000, Math.max(0, ms));
}

const protocol = '2026-07-28';

const wake = { verb: 'taskctl_query/wake', grants: ['task.list', 'task.start'] };
const exchange = [
  wake,
  { verb: 'taskctl_get/assignment', grants: ['task.read'] },
  { verb: 'taskctl_act/assignment_ack', grants: ['task.start'] },
  { verb: 'taskctl_note/return', grants: ['task.comment', 'task.start'] },
];

const mentions = [
  { verb: 'taskctl_get/mention', grants: ['mention.read'] },
  { verb: 'taskctl_act/mention_ack', grants: ['mention.acknowledge'] },
];
const task = { verb: 'taskctl_get/task', grants: ['task.read'] };

export class IdentityMismatch extends BoardError {
  constructor(readonly detail: string) { super('access'); }
}

interface Access {
  token: string;
  check(retryMs?: number): void;
  denied?(): void;
  verify?(): Promise<void>;
}

// One scan and every child it starts keep the same immutable credential.
// Invalidating the snapshot also fences late resume fallbacks on that board.
function scoped(c: Config): Access {
  const candidate = token(c);
  let verified = false, invalid = false;
  function check(retryMs = 0) {
    if (invalid) throw new BoardError('rotated', retryMs);
    try {
      const current = token(c);
      if (current.version !== candidate.version || current.value !== candidate.value) {
        throw new BoardError('rotated', retryMs);
      }
    } catch (error) {
      invalid = true;
      throw error;
    }
  }
  return {
    token: candidate.value, check,
    denied() { invalid = true; },
    async verify() {
      if (verified) return;
      check();
      await verifyIdentity(c, candidate.value);
      check();
      verified = true;
    },
  };
}

// An MCP stream may stay open or carry notifications and unrelated
// responses before this request's reply. Dispatch only complete SSE events.
async function responsePacket(response: Response, id: string): Promise<unknown> {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const limit = 4 * 1024 * 1024;
  if (type !== 'text/event-stream') return json(response, limit);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let start = 0, pos = 0, afterCR = false;
  let data: string[] = [];
  for await (const bytes of body(response, limit)) {
    while (pos < bytes.length) {
      const byte = bytes[pos++];
      const skip = afterCR && byte === 10;
      afterCR = byte === 13;
      if (!afterCR && byte !== 10) continue;
      const line = decoder.decode(bytes.subarray(start, pos - 1));
      const field = start === 0 ? line.replace(/^\uFEFF/, '') : line;
      start = pos;
      if (skip) continue;
      if (field === 'data') data.push('');
      else if (field.startsWith('data:')) data.push(field.slice(5).replace(/^ /, ''));
      else if (!field && data.length) {
        const message = data.join('\n');
        data = [];
        if (!message.trim()) continue;
        const packet: unknown = JSON.parse(message);
        if (object(packet) && packet.id === id && !('method' in packet)) return packet;
      }
      if (data.length > 65536) throw new Oversized();
    }
  }
  throw new BoardError('transient');
}

class Connection {
  constructor(protected readonly config: Config, private readonly access: Access) {}

  checkToken(retryMs = 0): void {
    this.access.check(retryMs);
  }

  denied(): never {
    this.access.denied?.();
    throw new BoardError('access');
  }

  protected async ready(): Promise<this> {
    if (this.access.verify) await this.access.verify();
    this.checkToken();
    return this;
  }

  protected async request(call?: { name: string; arguments: Record<string, unknown> },
    signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (this.access.verify) await this.access.verify();
    this.checkToken();
    const id = randomUUID();
    const method = call ? 'tools/call' : 'tools/list';
    const params = { ...call, _meta: {
      'io.modelcontextprotocol/protocolVersion': protocol,
      'io.modelcontextprotocol/clientCapabilities': {},
    } };
    try {
      const timeout = AbortSignal.timeout(30000);
      const response = await fetch(this.config.endpoint, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: {
          authorization: 'Bearer ' + this.access.token, accept: 'application/json, text/event-stream',
          'content-type': 'application/json', 'mcp-protocol-version': protocol,
          'mcp-method': method, ...(call && { 'mcp-name': call.name }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      if (response.status !== 200) {
        const code = response.status;
        const retryMs = delay(response.headers.get('retry-after'));
        await response.body?.cancel();
        // Revocation can race the old credential's in-flight request. An
        // authorization refusal (403 or MCP error) is still definitive.
        if (code === 401) this.checkToken(retryMs);
        throw new BoardError(code === 401 || code === 403 ? 'access' : 'transient', retryMs);
      }
      const packet = await responsePacket(response, id);
      if (!object(packet) || packet.id !== id || packet.jsonrpc !== '2.0' || packet.error || 'method' in packet) {
        throw new BoardError('transient');
      }
      const result: unknown = packet.result;
      if (!object(result)) throw new BoardError('uncertain');
      if (!call) return result;
      if (!Array.isArray(result.content) || typeof result.content[0]?.text !== 'string') {
        throw new BoardError('uncertain');
      }
      if (call.name === 'taskctl_setup' && (result.content.length !== 1 || result.content[0].type !== 'text'
          || (result.isError !== undefined && typeof result.isError !== 'boolean'))) throw new BoardError('access');
      const value: unknown = JSON.parse(result.content[0].text);
      if (!object(value)) throw new BoardError('uncertain');
      if (call.name === 'taskctl_setup' && call.arguments.op === 'whoami' && result.structuredContent !== undefined
          && !isDeepStrictEqual(result.structuredContent, value)) throw new BoardError('access');
      if (result.isError) {
        switch (value.code) {
          case 'busy': case 'committed': case 'outcome_unknown': throw new BoardError('transient');
          case 'validation_error': case 'revision_conflict': case 'invalid_arguments': throw new BoardError('refused');
          case 'unavailable': throw new BoardError('access');
          default: throw new BoardError('uncertain');
        }
      }
      // Discard stale reads, but let callers persist successful write
      // receipts before checking the credential again at launch.
      if (call.name === 'taskctl_get' || call.name === 'taskctl_query') this.checkToken();
      return value;
    } catch (e) {
      if (e instanceof Oversized) throw new BoardError('uncertain');
      if (e instanceof BoardError) {
        if (e.reason === 'access') this.access.denied?.();
        throw e;
      }
      throw new BoardError('transient');
    }
  }

  whoami(signal?: AbortSignal) {
    return this.request({ name: 'taskctl_setup', arguments: { op: 'whoami' } }, signal);
  }

  protected call(family: string, args: Record<string, unknown>) {
    if (this.config.harness === 'command' && (family !== 'query' || args.op !== 'wake')) {
      throw new Error('Command listeners can only poll Wake');
    }
    return this.request({ name: 'taskctl_' + family, arguments: args });
  }
}

// Only this read may use a candidate before its identity has been verified.
export async function verifyIdentity(c: Config, candidate: string, signal?: AbortSignal): Promise<void> {
  const connection = new Connection(c, { token: candidate, check() {} });
  const actual = await connection.whoami(signal);
  if (Object.keys(actual).length !== 3 || !uuid(actual.tenant_id) || !uuid(actual.agent_id)
      || typeof actual.handle !== 'string' || !actual.handle) throw new BoardError('access');
  if (actual.tenant_id !== c.tenant || actual.agent_id !== c.agentId || actual.handle !== c.agent) {
    throw new IdentityMismatch('identity mismatch: expected tenant/agent ' + c.tenant + '/' + c.agentId
      + ', actual ' + actual.tenant_id + '/' + actual.agent_id + (actual.handle === c.agent ? '' : ' (handle differs)'));
  }
}

function pointer(p: unknown): Pointer {
  if (!object(p) || !positive(p.task_id)) throw new BoardError('uncertain');
  if (p.kind === 'mention') {
    if (!positive(p.mention_id) || !uuid(p.event_id) || 'generation' in p) throw new BoardError('uncertain');
    return { kind: p.kind, task_id: p.task_id, mention_id: p.mention_id, event_id: p.event_id };
  }
  if (!positive(p.generation) || 'mention_id' in p
      || (p.kind !== 'assignment' && p.kind !== 'return')) throw new BoardError('uncertain');
  return { kind: p.kind, task_id: p.task_id, generation: p.generation };
}

function wakeEvent(p: unknown): WakeEvent {
  if (!object(p) || !uuid(p.event_id) || typeof p.created_at !== 'string'
      || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)?$/.test(p.created_at)
      || !Number.isFinite(Date.parse(p.created_at))) throw new BoardError('uncertain');
  return { event_id: p.event_id, ...pointer(p), created_at: p.created_at };
}

export function pickupReceipt(p: Pointer, r: unknown): Receipt | undefined {
  if (!object(r)) return;
  if (p.kind === 'mention') {
    if (r.id === p.mention_id && r.revision === null) return { id: p.mention_id, revision: null };
  } else if (r.id === p.task_id && positive(r.revision)) return { id: p.task_id, revision: r.revision };
}

export class Board extends Connection {
  constructor(c: Config, oauth?: Access) {
    if (!!c.oauthFile !== !!oauth) throw new BoardError('access');
    super(c, oauth ?? scoped(c));
  }

  static async scoped(c: Config, previous?: Board): Promise<Board> {
    if (previous && previous.config === c) {
      try {
        return await previous.ready();
      } catch (error) {
        if (!(error instanceof BoardError && error.reason === 'rotated')) throw error;
      }
    }
    return new Board(c).ready();
  }

  async missingVerbs(kinds: readonly string[] = wakeKinds): Promise<typeof exchange> {
    const { tools } = await this.request();
    this.checkToken();
    if (!Array.isArray(tools)) throw new BoardError('uncertain');
    const required = this.config.harness === 'command' ? [wake]
      : !kinds.includes('mention') ? exchange
      : kinds.length === 1 ? [wake, task, ...mentions] : [...exchange, ...mentions];
    return required.filter(({ verb }) => {
      const [family, op] = verb.split('/');
      return !tools.some((tool: unknown) => {
        if (!object(tool) || tool.name !== family || !object(tool.inputSchema)) return false;
        const fields = tool.inputSchema.properties;
        return object(fields) && object(fields.op) && Array.isArray(fields.op.enum) && fields.op.enum.includes(op);
      });
    });
  }

  private async page<T>(decode: (value: unknown) => T, after?: string, kinds?: string[], task_id?: number) {
    const page = await this.call('query', { op: 'wake', after, kinds, task_id });
    if (!Array.isArray(page.items) || typeof page.more !== 'boolean' || typeof page.cursor !== 'string'
        || page.items.length > 50 || page.cursor.length > 256
        || (page.more && (!page.items.length || !page.cursor || page.cursor === after))) throw new BoardError('uncertain');
    return { items: page.items.map(decode), next: page.more ? page.cursor : undefined };
  }

  wake(after?: string, kinds?: string[], task_id?: number) {
    return this.page(pointer, after, kinds, task_id);
  }

  notifications(after?: string, kinds?: string[]) {
    return this.page(wakeEvent, after, kinds);
  }

  async assignment(p: AssignmentPointer): Promise<{ state: unknown; ready: boolean; brief: string } | undefined> {
    const a = await this.call('get', { op: 'assignment', task_id: p.task_id });
    if (a.generation !== p.generation) return;
    if (!object(a.assignee) || a.assignee.type !== 'agent' || a.assignee.name !== this.config.agent) {
      this.denied();
    }
    const cause = p.kind === 'return' ? a.cause === 'returned'
      : a.cause === 'created' || a.cause === 'assigned' || a.cause === 'migrated';
    if (!cause || typeof a.brief !== 'string' || !/^ab1\.[a-f0-9]{64}$/.test(a.brief)) throw new BoardError('uncertain');
    return { state: a.state, ready: a.wake === 'ready', brief: a.brief };
  }

  async mention(p: MentionPointer): Promise<unknown> {
    const m = await this.call('get', { op: 'mention', mention_id: p.mention_id });
    if (m.id !== p.mention_id || m.task_id !== p.task_id) return;
    if (m.mentioned_user !== this.config.agent) this.denied();
    return m.status;
  }

  async offer(p: Pointer): Promise<{ target: Offer; state: 'pending' | 'acknowledged' } | undefined> {
    if (p.kind === 'mention') {
      const state = await this.mention(p);
      if (state === 'pending' && !await this.open(p, false)) return;
      if (state === 'pending' || state === 'acknowledged') return { target: p, state };
      return;
    }
    const a = await this.assignment(p);
    if (a && (a.state === 'acknowledged' || a.state === 'pending' && a.ready)) {
      return { target: { ...p, brief: a.brief }, state: a.state };
    }
  }

  async open(p: Pointer, checkHolds: boolean): Promise<boolean> {
    const task_id = p.task_id;
    const t = await this.call('get', { op: 'task', task_id, fields: ['id', 'status'] });
    if (t.id !== task_id || !['active', 'in_progress', 'waiting'].some(s => s === t.status)) return false;
    if (!checkHolds || p.kind !== 'assignment') return true;
    const b = await this.call('get', { op: 'task', task_id, sections: ['blockers'] });
    return t.status !== 'waiting' && b.id === task_id && Array.isArray(b.blockers)
      && b.blockers.every(row => object(row) && row.status === 'done');
  }

  async ack(p: Pointer, key: string): Promise<Receipt> {
    const args = p.kind === 'mention'
      ? { op: 'mention_ack', mention_id: p.mention_id, event_id: p.event_id }
      : { op: 'assignment_ack', task_id: p.task_id, generation: p.generation };
    const receipt = pickupReceipt(p, await this.call('act', { ...args, idempotency_key: key }));
    if (!receipt) throw new BoardError('uncertain');
    return receipt;
  }

  async report({ kind, task_id, generation }: AssignmentPointer, brief: string, key: string): Promise<void> {
    const args = kind === 'assignment'
      ? { op: 'return', generation, brief, body: 'The unattended session failed. Please review this assignment.' }
      : { op: 'comment', comment: `The unattended session for returned generation ${generation} failed.` };
    const r = await this.call('note', { ...args, task_id, idempotency_key: key });
    if (!positive(r.id)) throw new BoardError('uncertain');
  }
}
