import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const cli = fileURLToPath(new URL('../lohihana.mjs', import.meta.url));
export const mock = fileURLToPath(new URL('./mock.mjs', import.meta.url));
export const put = (file, value = '') => writeFileSync(file, value, { mode: 0o600 });
export const starts = c => existsSync(join(c.cwd, 'starts'))
  ? readFileSync(join(c.cwd, 'starts'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
export const saved = c => JSON.parse(readFileSync(join(c.stateDir, 'state.json'))).data;

export function fixture(harness = 'codex', executable = mock) {
  const root = mkdtempSync(join(tmpdir(), 'listener-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd, { mode: 0o700 });
  const command = [process.execPath, executable, harness];
  const config = {
    endpoint: 'https://board.example.test/mcp', agent: 'worker', tenant: randomUUID(), agentId: randomUUID(),
    tokenFile: join(root, 'token'), stateDir: join(root, 'state'), cwd, concurrency: 1,
    harness, env: { OWNER_SETTING: 'approved' },
    ...(harness === 'command' ? { fresh: command } : {
      fresh: [...command, 'fresh', ...(harness === 'claude' ? ['{session}'] : [])],
      resume: [...command, 'resume', '{session}'],
    }),
  };
  put(config.tokenFile, 'synthetic-private-token');
  return { config, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

export function identity(c, id) {
  const data = { tenant_id: c.tenant, agent_id: c.agentId, handle: c.agent };
  return Response.json({ id, jsonrpc: '2.0', result: { structuredContent: data,
    content: [{ type: 'text', text: JSON.stringify(data) }] } });
}

export async function until(predicate) {
  for (let n = 0; n < 500; n++) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error('Listener condition timed out: ' + String(predicate));
}
