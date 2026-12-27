import { createHash } from 'node:crypto';
import {
  closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  lstatSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { PrivateDirectory, privateFd, privateFile, syncParent, trustedDirectory } from './storage.js';
import { drivePath } from './windows.js';

type Launcher =
  | { harness: 'claude' | 'codex' | 'grok'; fresh: string[]; resume: string[] }
  | { harness: 'command'; fresh: string[]; resume?: never };

export type Config = Launcher & {
  endpoint: string;
  tenant: string;
  agent: string;
  tokenFile?: string;
  oauthFile?: string;
  agentId?: string;
  tokenFormat?: 'issued';
  stateDir: string;
  concurrency: number;
  cwd: string;
  env: Record<string, string>;
  health?: string[];
  exclusive?: Record<string, string[]>;
};

// The CLI sorts and deduplicates selections before writing service definitions.
export const wakeKinds = ['assignment', 'mention', 'return'] as const;
export const kindSelections: (string[] | undefined)[] = [undefined];
for (const kind of wakeKinds) {
  kindSelections.push(...kindSelections.map(selection => [...selection ?? [], kind]));
}

export interface AssignmentPointer {
  kind: 'assignment' | 'return';
  task_id: number;
  generation: number;
}

export interface MentionPointer {
  kind: 'mention';
  task_id: number;
  mention_id: number;
  event_id: string;
}

export type Pointer = AssignmentPointer | MentionPointer;
export type WakeEvent = Pointer & { event_id: string; created_at: string };

type Notification =
  | { expiresAt: number; accepted: true }
  | { expiresAt: number; accepted: false; failures: number; retryAt: number };

export type Offer = (AssignmentPointer & { brief: string }) | MentionPointer;
export type Claim = Offer & {
  target: string;
  resources: string[];
  key: string;
  at: number;
};

export interface Receipt { id: number; revision: number | null }
export type Won = Claim & { receipt: Receipt };
export type AssignmentWin = Exclude<Won, MentionPointer>;
export type Report = AssignmentWin & { phase: 'report'; reportKey: string; reportAt: number };
export type Attempt =
  | Claim & { phase: 'claim' }
  | Claim & { phase: 'unresolved' }
  | Won & { phase: 'won' | 'launched' }
  | AssignmentWin & { phase: 'failed' }
  | Report;

export interface Observation {
  invocation: string;
  active: number[];
  access: 'unknown' | 'polling' | 'denied' | 'unavailable';
}

interface State {
  observation?: Observation;
  version: 1;
  sessions: Record<string, { target: string; id: string }>;
  attempts: Record<string, Attempt>;
  manualReports?: (AssignmentPointer & { reportKey: string; reportAt: number })[];
  fault?: string;
  notifications?: Record<string, Notification>;
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

export function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function log(event: string, p?: Pointer, extra?: { session?: string; retryMs?: number }): void {
  const task = p && (p.kind === 'mention'
    ? { task_id: p.task_id, mention_id: p.mention_id, kind: p.kind }
    : { task_id: p.task_id, generation: p.generation, kind: p.kind });
  console.error(JSON.stringify({ time: new Date().toISOString(), event, ...task, ...extra }));
}

export function readPrivate(path: string): string {
  const fd = privateFd(path);
  try { return readFileSync(fd, 'utf8'); }
  finally { closeSync(fd); }
}

function text(v: unknown): v is string {
  return typeof v === 'string' && !!v.trim() && !v.includes('\0');
}

// A lexical parent can cross a symlink differently from the kernel. The
// locked directory, joined journal paths and child cwd must agree.
function directory(v: unknown): v is string {
  return text(v) && (process.platform === 'win32' ? drivePath(v) : isAbsolute(v) && !v.split(sep).includes('..'));
}

function command(v: unknown, session: boolean): v is string[] {
  return Array.isArray(v) && v.length > 0 && directory(v[0])
    && (process.platform !== 'win32' || /\.exe$/i.test(v[0]))
    && v.every(a => typeof a === 'string' && !a.includes('\0'))
    && v.filter(a => a === '{session}').length === Number(session);
}

function comparable(path: string) {
  return process.platform === 'linux' ? path : path.normalize('NFC').toLowerCase();
}

function launcher({ harness, fresh, resume }: Record<string, unknown>): Launcher {
  if (harness === 'command' && command(fresh, false) && resume === undefined) return { harness, fresh };
  if ((harness === 'claude' || harness === 'codex' || harness === 'grok')
      && command(fresh, harness === 'claude') && command(resume, true)) return { harness, fresh, resume };
  throw new Error('Invalid launch commands');
}

export function configure(file: string, purpose: 'launch' | 'manage' = 'launch'): Config {
  const c: unknown = JSON.parse(readPrivate(file));
  if (!object(c) || !positive(c.concurrency) || !text(c.endpoint) || !text(c.tenant) || !text(c.agent)
    || !directory(c.stateDir) || !directory(c.cwd)
    || (c.tokenFile !== undefined && !directory(c.tokenFile))
    || (c.tokenFormat !== undefined && (c.tokenFormat !== 'issued' || !c.tokenFile))
    || (c.health !== undefined && !command(c.health, false))
    || !object(c.env) || !Object.entries(c.env).every(([k,v]) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(k)
      && typeof v === 'string' && !v.includes('\0'))
    || (c.exclusive !== undefined && (!object(c.exclusive) || !Object.entries(c.exclusive)
      .every(([k,v]) => (k === '*' || /^[1-9]\d*$/.test(k)) && Array.isArray(v) && v.every(text))))) {
    throw new Error('Invalid config');
  }
  const endpoint = new URL(c.endpoint);
  if (endpoint.protocol !== 'https:' || c.endpoint !== endpoint.origin + '/mcp') throw new Error('Invalid endpoint');
  const cwd = purpose === 'manage' ? c.cwd : realpathSync.native(c.cwd);
  // A pre-UUID scoped config can identify its installed unit for teardown,
  // but must never start work or attach its state to a new identity.
  if (purpose === 'launch') {
    if (!uuid(c.agentId) || !uuid(c.tenant) || c.tenant !== c.tenant.toLowerCase()
        || c.agentId !== c.agentId.toLowerCase()) throw new Error('Expected canonical tenant and agent UUIDs');
    if (!c.tokenFile && !c.oauthFile && process.env.LOHIHANA_TOKEN === undefined) throw new Error('Missing credential source');
    for (const path of [file, c.stateDir, c.tokenFile, c.oauthFile]) {
      if (path === undefined) continue;
      if (!directory(path) || resolve(path) !== path || comparable(path) === comparable(cwd)
          || comparable(path).startsWith(comparable(join(cwd, sep)))) throw new Error('Check private paths');
      trustedDirectory(dirname(path));
    }
    if (c.tokenFile && comparable(file) === comparable(c.tokenFile)) throw new Error('Conflicting private inputs');
    const credential = c.tokenFile ?? c.oauthFile;
    const state = comparable(c.stateDir);
    if ([file, credential].some(path => typeof path === 'string'
        && (comparable(path) === state || comparable(path).startsWith(comparable(join(state, sep)))))) {
      throw new Error('Use a dedicated journal');
    }
  }
  let oauth;
  if (c.oauthFile !== undefined) {
    if (!directory(c.oauthFile) || !uuid(c.agentId) || !uuid(c.tenant) || c.tokenFile || c.tokenFormat
        || endpoint.hostname === '127.0.0.1') throw new Error('Invalid OAuth config');
    if (purpose !== 'manage') {
      // Never fall back to another credential source. Keep stop/removal
      // available if the launch environment or files become unavailable.
      if (process.env.LOHIHANA_TOKEN !== undefined || comparable(c.oauthFile) === comparable(resolve(file))
          || !isAbsolute(file) || lstatSync(file).nlink !== 1) throw new Error('Conflicting private inputs');
    }
    oauth = { oauthFile: c.oauthFile };
  }
  return {
    ...oauth, ...(uuid(c.agentId) && { agentId: c.agentId.toLowerCase() }),
    endpoint: c.endpoint, agent: c.agent, tenant: oauth ? c.tenant.toLowerCase() : c.tenant, stateDir: c.stateDir,
    ...launcher(c), concurrency: c.concurrency,
    cwd, env: c.env as Config['env'],
    ...(c.tokenFormat && { tokenFormat: c.tokenFormat }),
    ...(c.health && { health: c.health }), ...(c.tokenFile && { tokenFile: c.tokenFile }),
    ...(c.exclusive && { exclusive: c.exclusive as Config['exclusive'] }),
  };
}

// One trusted binding per state directory. Session continuity also depends on
// the owner's entire launch context. Store only its fingerprint.
export function binding(c: Config): string {
  const identity = [c.endpoint, c.tenant, c.agent];
  if (c.agentId) identity.push(c.agentId);
  return digest(identity);
}
export function target(c: Config): string {
  return digest([binding(c), c.harness, c.cwd, c.env, c.fresh, c.resume]);
}
export function resources(c: Config, task: number): string[] {
  return [...c.exclusive?.['*'] ?? [], ...c.exclusive?.[task] ?? []].map(digest).sort();
}

function readState(c: Config): State | undefined {
  const path = join(c.stateDir, 'state.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const saved = JSON.parse(readPrivate(path));
  if (saved.binding !== binding(c)) throw new Error('Legacy or changed binding. Preserve state and reconcile with the original config.');
  if (saved.data?.version !== 1
      || saved.check !== digest([saved.binding, saved.data])) throw new Error('Check binding and state');
  return saved.data;
}

// Atomic rename gives diagnostics one snapshot even while a run owns the lock.
export function snapshot(c: Config): State | undefined {
  if (!lstatSync(resolve(c.stateDir), { throwIfNoEntry: false })) return;
  new PrivateDirectory(resolve(c.stateDir)).close();
  return readState(c);
}

export function pendingWrite(c: Config): boolean {
  return !!lstatSync(join(c.stateDir, 'next.json'), { throwIfNoEntry: false });
}

// Serialize registration changes with foreground writers. A failed manager
// operation must leave the existing journal intact, even when fully resolved.
export function withReconciledState(c: Config, change: () => void, keepState: boolean): boolean {
  const dir = resolve(c.stateDir);
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    change();
    return true;
  }
  const held = new PrivateDirectory(dir);
  try {
    held.lock();
    const state = readState(c);
    if (pendingWrite(c) || (state && (Object.keys(state.attempts).length || state.manualReports?.length))) return false;
    change();
    if (state && !keepState) {
      held.verify();
      unlinkSync(join(dir, 'state.json'));
      held.sync();
    }
    return true;
  } finally { held.close(); }
}

export function removeState(c: Config): boolean {
  return withReconciledState(c, () => {}, false);
}

export function journal(c: Config): { data: State; save(): void; close(): void } {
  if (!uuid(c.agentId) || !uuid(c.tenant)) throw new Error('Missing journal identity');
  if (!directory(c.stateDir) || !directory(c.cwd)) throw new Error('Invalid directory');
  const dir = resolve(c.stateDir);
  trustedDirectory(dirname(dir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const held = new PrivateDirectory(dir);
  try {
    held.lock();
    if (pendingWrite(c)) throw new Error('Preserve next.json');
    const path = join(dir, 'state.json');
    const data = readState(c) ?? { version: 1, sessions: {}, attempts: {} };
    function save() {
      held.verify();
      const owner = binding(c);
      const tmp = join(dir, 'next.json');
      // Never follow or truncate an owner's file at the reserved scratch
      // path. Only a completed rename makes a new journal authoritative.
      const out = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        privateFile(tmp);
        writeFileSync(out, JSON.stringify({ binding: owner, data, check: digest([owner, data]) }));
        fsyncSync(out);
      } finally { closeSync(out); }
      held.replace(tmp, path);
    }
    if (!existsSync(path)) {
      save();
      syncParent(dir);
    }
    return { data, save, close: () => held.close() };
  } catch (e) {
    held.close();
    throw e;
  }
}
