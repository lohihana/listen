#!/usr/bin/env node
import metadata from './package.json' with { type: 'json' };
import { parseArgs } from 'node:util';
import { readFileSync, realpathSync } from 'node:fs';
import { check, manage, status } from './dist/commands.js';
import { configure, log, wakeKinds } from './dist/local.js';
import { pair } from './dist/pair.js';
import { Runner } from './dist/runner.js';
import { Service, ServiceError, serviceKey } from './dist/service.js';

if (process.argv.length === 3 && process.argv[2] === '--licenses') {
  // Standalones can move independently of their installation directory.
  const licenses = typeof LOHIHANA_LICENSES === 'string' ? LOHIHANA_LICENSES
    : ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.md'].map(name => readFileSync(new URL(name, import.meta.url), 'utf8')).join('\n');
  await new Promise((resolve, reject) => process.stdout.write(licenses, err => err ? reject(err) : resolve()));
  process.exit(0);
}
if (process.argv.length === 3 && process.argv[2] === '--version') {
  console.log(metadata.version);
  process.exit(0);
}

function fatal(error) {
  log(error instanceof ServiceError ? error.message : 'check-private-state-binding-lock-and-persistence');
  process.exit(2);
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
let config, file, action, kinds, invocation, keepState;
try {
  const { values, positionals } = parseArgs({
    options: { config: { type: 'string' }, kinds: { type: 'string' }, service: { type: 'string' },
      'keep-state': { type: 'boolean' } },
    allowPositionals: true,
  });
  action = positionals[1];
  keepState = values['keep-state'];
  if (keepState && action !== 'uninstall') throw new Error();
  if (positionals[0] !== 'listen' || positionals.length > 2 || !values.config
      || ![undefined, 'pair', 'check', 'install', 'status', 'stop', 'uninstall'].includes(action)) throw new Error();
  if (values.kinds !== undefined) {
    kinds = [...new Set(values.kinds.split(','))].sort();
    if (kinds.some(k => !wakeKinds.includes(k))) throw new Error();
  }
  config = configure(values.config, ['status', 'stop', 'uninstall'].includes(action) ? 'manage' : 'launch');
  if (action === 'pair' && (!config.oauthFile || kinds)) throw new Error();
  file = realpathSync.native(values.config);
  if (values.service !== undefined) {
    if (action || serviceKey(config) !== values.service) throw new Error();
    invocation = new Service(config, file).invocation();
  }
} catch {
  log('usage: lohihana listen [pair|check|install|status|stop|uninstall] --config PRIVATE_FILE [--kinds assignment,return,mention] [--keep-state for uninstall] (check private config, cwd, commands and positive integer concurrency)');
  process.exit(1);
}

if (!action) {
  const runner = new Runner(config, kinds, invocation);
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => runner.stop());
    if (invocation) {
      process.stdin.once('end', () => runner.stop());
      process.stdin.once('error', () => runner.stop());
      process.stdin.resume();
    }
  } else process.on('SIGTERM', () => runner.stop());
  process.on('SIGINT', () => runner.stop(true));
  await runner.listen();
} else if (action === 'pair') {
  const cancel = new AbortController();
  process.on(process.platform === 'win32' ? 'SIGBREAK' : 'SIGTERM', () => cancel.abort());
  process.on('SIGINT', () => cancel.abort());
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(300000)]);
  if (!await pair(config, signal)) process.exitCode = 1;
} else if (action === 'status') status(config, new Service(config, file));
else if (action === 'stop' || action === 'uninstall') manage(new Service(config, file), action, undefined, keepState);
else if (!await check(config, action === 'check', kinds)) process.exitCode = 1;
else if (action === 'install') manage(new Service(config, file), action, kinds);
