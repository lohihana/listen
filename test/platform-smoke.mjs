// Run manually with a trusted absolute binary and an existing private parent.
// Deliberately invalid local credentials prevent any network request.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [binary, parent] = process.argv.slice(2);
assert.ok(isAbsolute(binary) && isAbsolute(parent));
const dir = mkdtempSync(join(realpathSync.native(parent), 'listener-smoke-'));
const work = join(dir, 'work'), data = join(dir, 'private');
const file = join(data, 'config.json'), token = join(data, 'token');
const state = join(data, 'journal');
const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
const opts = { cwd: work, windowsHide: true, env, timeout: 15000, killSignal: 'SIGKILL' };
const run = config => spawnSync(binary, ['listen', '--config', config], { ...opts, encoding: 'utf8' });

async function probe() {
  const child = spawn(binary, ['listen', '--config', file], opts);
  let output = '';
  child.stderr.on('data', chunk => { output += chunk; });
  const done = once(child, 'close');
  try {
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      if (output.includes('check-token-binding-and-grants')) break;
      await sleep(100);
    }
    assert.match(output, /"event":"listening"/);
    assert.match(output, /check-token-binding-and-grants/);
    const denied = run(file);
    assert.equal(denied.status, 2);
    assert.doesNotMatch(denied.stderr, /"event":"listening"/);
    return JSON.parse(readFileSync(join(state, 'state.json'), 'utf8'));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await done;
  }
}

try {
  for (const path of [work, data]) mkdirSync(path, { mode: 0o700 });
  writeFileSync(token, 'invalid token', { mode: 0o600 });
  writeFileSync(file, JSON.stringify({
    endpoint: 'https://127.0.0.1:1/mcp', tenant: randomUUID(), agentId: randomUUID(), agent: 'worker', tokenFile: token,
    stateDir: state, cwd: work, env: {}, concurrency: 1, harness: 'codex',
    fresh: [process.execPath], resume: [process.execPath, '{session}'],
  }), { mode: 0o600 });
  const first = await probe();
  assert.deepEqual(await probe(), first);
  const alias = join(dir, 'alias');
  linkSync(file, alias);
  assert.equal(run(alias).status, 1);
  unlinkSync(alias);
  symlinkSync(data, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(run(join(alias, 'config.json')).status, 1);
  console.log('PASS storage, contention, crash recovery and alias rejection');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
