import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export async function simulate(onWork) {
  const input = readFileSync(0, 'utf8');
  const args = process.argv.slice(2);
  const [harness, mode, supplied] = args;
  const pointer = JSON.parse(harness === 'command' ? input : input.split('\n')[1]);
  const { task_id, kind } = pointer;
  const reference = kind === 'mention' ? 'mention_id' : 'generation';
  if (harness === 'command' && Object.keys(pointer).join(',') !== 'event_id,kind,task_id,' + reference + ',created_at') {
    throw new Error('Expected an unsigned Wake data object');
  }
  const id = supplied || randomUUID();
  const behavior = existsSync('mode-' + task_id) ? readFileSync('mode-' + task_id, 'utf8') : '';
  const send = event => console.log(JSON.stringify(event));
  appendFileSync('starts', JSON.stringify({ pointer, input, args, cwd: process.cwd(), env: process.env, id, pid: process.pid }) + '\n');
  if (behavior === 'broken') process.exit(2);
  if (behavior === 'reject' && mode === 'resume') {
    if (existsSync('possible-turn')) send({ type: 'item.started' });
    if (harness === 'codex') console.error(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`);
    else send({ type: 'result', is_error: true, subtype: 'error_during_execution', session_id: id,
      num_turns: 0, errors: ['No conversation found with session ID: ' + id] });
    process.exit(1);
  }
  const signedOut = 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.';
  if (behavior === 'signout-long' || behavior === 'signout-near' || behavior === 'signout-late') {
    if (behavior === 'signout-late') send({ type: 'turn.started' });
    console.error(behavior === 'signout-near' ? signedOut + ' More text' : signedOut);
    process.exit(1);
  }
  if (behavior === 'signout' && !existsSync('healthy')) {
    console.error('Error: Not logged in. Run `codex login`');
    process.exit(1);
  }
  while (existsSync('hold-' + task_id)) await sleep(20);
  if (behavior === 'no-id') process.exit(0);
  if (behavior === 'survivor') {
    appendFileSync('survived-' + task_id, 'alive');
    process.exit(0);
  }
  if (harness === 'codex') {
    send({ type: 'thread.started', thread_id: id });
    send({ type: 'turn.started' });
  } else send({ type: 'system', subtype: 'init', session_id: id });
  send({ type: 'assistant', text: JSON.stringify({ type: 'thread.started', thread_id: randomUUID() }) });
  if (behavior === 'claude-signout') {
    send({ type: 'assistant', error: 'authentication_failed' });
    send({ type: 'result', subtype: 'success', is_error: true, session_id: id, num_turns: 1 });
    process.exit(1);
  }
  if (behavior === 'ambiguous' && mode === 'resume') process.exit(0);
  if (behavior === 'kill') process.kill(process.pid, 'SIGKILL');
  if (behavior === 'timeout') process.exit(124);
  if (onWork) await onWork({ pointer, harness, behavior });
  if (harness === 'command') {
    console.error('sensitive-receiver-output');
    process.exit(behavior === 'failure' ? 1 : 0);
  }
  if (harness === 'codex') send({ type: behavior === 'failure' ? 'turn.failed' : 'turn.completed' });
  else send({ type: 'result', subtype: 'success', session_id: id, is_error: behavior === 'failure' });
}
