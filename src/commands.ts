import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { checkStorage } from './storage.js';
import { OAuthFile } from './oauth.js';
import { Board, BoardError, IdentityMismatch } from './board.js';
import { pendingWrite, snapshot, type Config } from './local.js';
import { Service, ServiceError } from './service.js';

const interrupted = 'Retry after any active write. If next.json persists, stop all writers and preserve it. See OPERATIONS.md.';

function version(c: Config, executable: string) {
  const result = spawnSync(executable, ['--version'], {
    windowsHide: true, cwd: c.cwd, env: c.env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
    timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4096,
  });
  if (result.error || result.status !== 0) return;
  // Report only the native numeric version. Arbitrary output may be sensitive.
  const format = c.harness === 'codex' ? /^codex-cli (\d+\.\d+\.\d+)$/
    : c.harness === 'claude' ? /^(\d+\.\d+\.\d+) \(Claude Code\)$/
    : /^grok (\d+\.\d+\.\d+)$/i;
  return result.stdout.trim().match(format)?.[1];
}

function checkLauncher(c: Config) {
  if (c.harness === 'command') {
    try {
      accessSync(c.fresh[0], constants.X_OK);
      if (statSync(c.fresh[0]).isFile()) return { executable: 'available' };
    } catch { /* Do not disclose the owner command or path. */ }
    throw new ServiceError('Check the command executable and its permissions.');
  }
  const fresh = version(c, c.fresh[0]);
  const resume = c.resume[0] === c.fresh[0] ? fresh : version(c, c.resume[0]);
  if (!fresh || !resume) {
    throw new ServiceError('Check fresh and resume executables, native --version output, cwd and child PATH.');
  }
  return { fresh, resume };
}

export async function check(c: Config, print = true, kinds?: string[]): Promise<boolean> {
  let oauth;
  try {
    snapshot(c);
    if (pendingWrite(c)) throw new ServiceError(interrupted);
    checkStorage();
    if (c.harness !== 'command' && c.health) {
      accessSync(c.health[0], constants.X_OK);
      if (!statSync(c.health[0]).isFile()) throw new Error();
    }
    if (c.oauthFile) oauth = new OAuthFile(c, 'check');
    const verified = await oauth?.board();
    const launch = checkLauncher(c);
    const missing = await (verified ?? new Board(c)).missingVerbs(kinds);
    const report = {
      harness: c.harness, ...launch, concurrency: c.concurrency, missing,
      listenerAccess: missing.length ? 'incomplete' : 'verbs offered', childAccess: 'unknown',
    };
    if (missing.length) console.error(JSON.stringify(report));
    else if (print) console.log(JSON.stringify(report));
    return missing.length === 0;
  } catch (e) {
    if (e instanceof BoardError) {
      const remedy = e instanceof IdentityMismatch ? e.detail
        : c.oauthFile && e.reason === 'access' ? 'Check private OAuth state, grants and revocation. See OPERATIONS.md before pairing again.'
        : e.reason === 'access' ? 'Check private token, sponsor issuance and grants.'
        : e.reason === 'rotated' ? 'Credential changed during discovery. Run check again.'
        : 'Check HTTPS and hosted MCP availability.';
      console.error(JSON.stringify({ listenerAccess: e.reason, childAccess: 'unknown', remedy, retryMs: e.retryMs }));
      return false;
    }
    throw e;
  } finally { oauth?.close(); }
}

function startup(service: Service) {
  const linger = service.linger();
  if (linger === undefined) return { unit: service.name, boot: 'Runs in the owner’s signed-in desktop session.' };
  return { unit: service.name, linger, ...(linger !== 'yes' && {
    boot: 'Ask the host owner to check logind lingering and home availability before login and after logout.',
  }) };
}

export function status(c: Config, service: Service): void {
  const next = [];
  let state, unit;
  try {
    state = snapshot(c);
    if (pendingWrite(c)) next.push(interrupted);
  }
  catch { next.push('Check private recovery files and binding. Preserve evidence.'); }
  try { unit = service.inspect(); }
  catch { next.push('Check the user manager, installed paths and unit ownership.'); }
  const running = unit?.active === 'active' || unit?.active === 'deactivating';
  const seen = state?.observation;
  const current = running && seen && seen.invocation === unit?.invocation ? seen : undefined;
  const work = Object.values(state?.attempts ?? {}).map(p => {
    const { task_id, phase } = p;
    const observed = phase === 'launched' && current?.active.includes(task_id);
    const outcome = observed ? 'in flight' : phase === 'launched' || phase === 'unresolved' ? 'uncertain' : 'pending recovery';
    return p.kind === 'mention' ? { task_id, mention_id: p.mention_id, outcome } : { task_id, generation: p.generation, outcome };
  });
  if (work.some(row => row.outcome === 'uncertain')) next.push('Treat as possibly running until reconciled. See OPERATIONS.md.');
  const reports = (state?.manualReports ?? []).map(({ task_id, generation }) =>
    ({ task_id, generation, outcome: 'uncertain', subject: 'report' }));
  if (reports.length) next.push('Keep state and reconcile failure reports against board history. See OPERATIONS.md.');
  if (c.harness === 'command' && (work.length || reports.length || state?.fault)) {
    next.push('Command mode leaves supervised recovery untouched. Reconcile it with the original launcher.');
  }
  if (state?.fault && c.harness !== 'command') next.push(c.health
    ? 'Repair the executable or sign-in and check the health command.'
    : 'Repair the executable or sign-in before restarting. Each restart allows one trial pickup until it exits cleanly.');
  if (current?.access === 'denied') next.push(c.oauthFile ? 'Check OAuth state and grants. See OPERATIONS.md before pairing again.' : 'Verify the sponsor issuance, replace a denied token and check grants.');
  if (current?.access === 'unavailable') next.push('Check HTTPS and retry after backoff.');
  if (!current || current.access === 'unknown') next.push('Run check to test listener discovery separately.');
  console.log(JSON.stringify({
    ...startup(service), service: unit?.active ?? 'unknown', enabled: unit?.enabled ?? 'unknown',
    lastListenerAccess: current?.access ?? 'unknown', childAccess: 'unknown', work: state ? [...work, ...reports] : 'unknown', next,
  }));
}

export function manage(service: Service, action: 'install' | 'stop' | 'uninstall', kinds?: string[], keepState = false): void {
  try { service.change(action, kinds, keepState); }
  catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('Check unit paths, ownership and locks. Preserve recovery files and stop competing writers.');
  }
  if (action === 'install') console.log(JSON.stringify({ ...startup(service), action, childAccess: 'unknown' }));
  else if (action === 'stop') console.log(JSON.stringify({ unit: service.name, action, enabled: false }));
  else console.log(JSON.stringify({
    unit: service.name, action, ...(keepState && { state: 'retained' }),
    next: 'Revoke the listener token separately. Config, credentials, native sessions and host settings remain yours.',
  }));
}
