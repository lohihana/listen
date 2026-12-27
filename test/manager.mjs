// Preload for the CLI test. Only the real file lock may leave this process.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const { spawnSync } = childProcess;
const unit = process.env.TEST_UNIT;
let active = 'active';
childProcess.spawnSync = (file, args, options) => {
  if (file === '/usr/bin/flock') return spawnSync(file, args, options);
  assert.equal(options.timeout, 30000);
  assert.equal(options.killSignal, 'SIGKILL');
  assert.equal(options.cwd, '/');
  assert.equal(options.env.HOME, process.env.HOME);
  assert.equal(options.env.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME);
  assert.equal(options.env.LOHIHANA_TOKEN, undefined);
  assert.equal(options.env.TEST_UNIT, undefined);
  if (file === '/usr/bin/loginctl') return { status: 0, stdout: 'no' };
  if (file !== '/usr/bin/systemctl') throw new Error('Unexpected command');
  if (args[2] === 'daemon-reload') return { status: 0 };
  if (args.at(-1) !== basename(unit)) throw new Error('Unexpected unit');
  if (args[2] === 'stop') {
    active = 'inactive';
    return { status: 0 };
  }
  if (args[2] !== 'show') throw new Error('Unexpected action');
  const stdout = ['FragmentPath=' + unit, 'DropInPaths=', 'LoadState=loaded', 'ActiveState=' + active].join('\n');
  return { status: 0, stdout };
};
syncBuiltinESMExports();
