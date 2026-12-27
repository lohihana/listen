import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { conflict, desktopFile, ServiceError, type DesktopJob, type Unit } from './desktop.js';
import { library } from './ffi.js';
import { digest, readPrivate } from './local.js';
import { syncParent, trustedDirectory, unixLock } from './storage.js';

const proc = library('/usr/lib/libproc.dylib', {
  proc_pidinfo: { args: ['i32', 'i32', 'u64', 'buffer', 'i32'], returns: 'i32' },
});

// Darwin proc_bsdinfo finishes with the process birth time in seconds
// and microseconds. A PID alone can refer to an unrelated later process.
export function macInvocation(pid: number): string {
  const info = Buffer.alloc(136);
  if (proc().proc_pidinfo(pid, 3, 0n, info, info.length) !== info.length || info.readUInt32LE(12) !== pid) conflict();
  return digest([pid, info.subarray(120).toString('hex')]).slice(0, 32);
}

function launchctl(args: string[]) {
  const result = spawnSync('/bin/launchctl', args, {
    cwd: '/', env: { LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30000, killSignal: 'SIGKILL',
  });
  if (!result.error && args[0] === 'print' && result.status === 113) return undefined;
  if (result.error || result.status !== 0) throw new ServiceError('Check launchctl in the signed-in user’s GUI session.');
  return result.stdout;
}

function xml(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value) || value.trim() !== value) conflict();
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export class LaunchAgent implements DesktopJob {
  private readonly target: string;
  private readonly path: string;

  constructor(readonly name: string, home: string, private readonly domain: string,
    private readonly args: (kinds?: string[]) => string[],
    private readonly run = launchctl, private readonly invocation = macInvocation) {
    this.target = domain + '/' + name;
    this.path = join(home, 'Library', 'LaunchAgents', name + '.plist');
  }

  definition(kinds?: string[]): string {
    const argv = ['/usr/bin/env', '-i', ...this.args(kinds)];
    return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${this.name}</string>
<key>ProgramArguments</key><array>
${argv.map(arg => '<string>' + xml(arg) + '</string>').join('\n')}
</array>
<key>WorkingDirectory</key><string>/</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>Umask</key><integer>63</integer>
</dict></plist>
`;
  }

  lock(create: boolean): () => void {
    const dir = dirname(this.path);
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    trustedDirectory(dir, false);
    const fd = openSync(dir, 'r');
    try { unixLock(fd); }
    catch (e) { closeSync(fd); throw e; }
    return () => closeSync(fd);
  }

  inspect(): Unit {
    const contents = lstatSync(this.path, { throwIfNoEntry: false }) && readPrivate(this.path);
    const overrides = this.run(['print-disabled', this.domain]);
    if (!overrides?.includes('disabled services = {')) conflict();
    const setting = overrides.split('\n').find(line => line.trim().startsWith('"' + this.name + '"'));
    const enabled = !!contents && !setting?.match(/=> (disabled|true)\s*$/);
    if (setting && !/=> (disabled|enabled|true|false)\s*$/.test(setting)) conflict();

    const loaded = this.run(['print', this.target]);
    if (loaded === undefined) return { contents, enabled, loaded: false, active: 'inactive' };
    const path = loaded.match(/^\s*path = (.+)$/m)?.[1];
    const argv = loaded.match(/^\s*arguments = \{\n([\s\S]*?)\n\s*\}/m)?.[1].split('\n').map(arg => arg.trim());
    if (!contents || !path || !argv || loaded.match(/^\s*program = (.+)$/m)?.[1] !== '/usr/bin/env') conflict();
    if (path !== this.path && (path.toLowerCase() !== this.path.toLowerCase()
        || desktopFile(path) !== desktopFile(this.path))) conflict();
    const printed = argv.map(arg => '<string>' + xml(arg) + '</string>').join('\n');
    if (!contents.includes('<array>\n' + printed + '\n</array>')) conflict();
    const pid = Number(loaded.match(/^\s*pid = (\d+)$/m)?.[1]);
    const state = loaded.match(/^\s*state = (.+)$/m)?.[1];
    if (!pid && (state === 'spawning' || state === 'spawn scheduled' || state === 'waiting')) {
      // A disabled job can remain scheduled with no process indefinitely.
      // A late spawn must prove enablement again before entering the runner.
      return { contents, enabled, loaded: true, active: enabled ? 'activating' : 'inactive' };
    }
    if (!pid && state !== 'not running' && state !== 'exited') conflict();
    return { contents, enabled, loaded: true, active: pid ? 'active' : 'inactive',
      invocation: pid ? this.invocation(pid) : undefined };
  }

  create(definition: string): void {
    const fd = openSync(this.path, 'wx', 0o600);
    try { writeFileSync(fd, definition); fsyncSync(fd); } finally { closeSync(fd); }
    syncParent(this.path);
  }

  start(unit: Unit): void {
    this.run(['enable', this.target]);
    if (!unit.loaded) this.run(['bootstrap', this.domain, this.path]);
    else if (unit.active === 'inactive') this.run(['kickstart', this.target]);
  }

  disable(unit: Unit): void {
    if (unit.enabled) this.run(['disable', this.target]);
    const current = this.inspect();
    if (current.contents !== unit.contents || current.enabled) conflict();
    if (current.active !== 'active') return;
    try { this.run(['kill', 'SIGTERM', this.target]); }
    catch (error) {
      // A child can finish between print and kill. Only a fresh, matching
      // disabled and stopped registration proves the signal is unnecessary.
      const after = this.inspect();
      if (after.contents !== unit.contents || after.enabled || after.active !== 'inactive') throw error;
    }
  }

  remove(): void {
    const before = this.inspect();
    if (before.enabled || before.active !== 'inactive') conflict();
    if (before.loaded) this.run(['bootout', this.target]);
    const after = this.inspect();
    if (after.loaded || after.enabled || after.contents !== before.contents) conflict();
    unlinkSync(this.path);
    syncParent(this.path);
  }
}
