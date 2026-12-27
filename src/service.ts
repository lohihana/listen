import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binding, digest, readPrivate, kindSelections, type Config } from './local.js';
import { trustedDirectory, unixLock } from './storage.js';
import { conflict, desktopFile, DesktopService, register, retire, ServiceError, type Action, type Unit } from './desktop.js';
import { LaunchAgent, macInvocation } from './launchd.js';
import { LogonTask } from './scheduler.js';
import { windowsPath, windowsUser } from './windows.js';

export { ServiceError };

export function serviceKey(c: Config): string {
  return digest([binding(c), resolve(c.stateDir), c.oauthFile ?? c.tokenFormat]);
}

function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new ServiceError('Use paths without control characters.');
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';
}

declare const LOHIHANA_STANDALONE: boolean;

function trustedLauncher(path: string) {
  trustedDirectory(dirname(path), false);
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || (file.uid !== 0n && file.uid !== BigInt(process.getuid!())) || file.mode & 0o022n) {
    throw new ServiceError('Check the installed launcher ownership and permissions.');
  }
  return file;
}

function launcher(c: Config): string[] {
  const path = realpathSync.native(process.execPath);
  const file = trustedLauncher(path);
  const running = statSync('/proc/self/exe', { bigint: true });
  if (file.dev !== running.dev || file.ino !== running.ino) throw new ServiceError('Check the installed executable.');
  if (typeof LOHIHANA_STANDALONE === 'undefined') {
    const script = fileURLToPath(new URL('../lohihana.mjs', import.meta.url));
    trustedLauncher(script);
    return [path, script];
  }
  // GNU env treats even a quoted absolute path containing '=' as an assignment.
  if (path.includes('=')) throw new ServiceError('Use an executable path without = in any directory or filename.');

  // Bun can process options and preloads before the entry point. GNU env
  // expands these literal references internally, keeping secrets out of argv.
  const keep = ['INVOCATION_ID=${INVOCATION_ID}'];
  if (!c.tokenFile && !c.oauthFile) keep.push('LOHIHANA_TOKEN=${LOHIHANA_TOKEN}');
  return ['/usr/bin/env', '-i', '-S', keep.join(' '), path];
}

function unit(c: Config, file: string, kinds?: string[]) {
  const args = [...launcher(c), 'listen', '--config', file, '--service', serviceKey(c)];
  if (kinds) args.push('--kinds', kinds.join(','));
  // ':' disables environment substitution. Mixed mode sends TERM only to
  // our main process, which drains the children before it exits.
  return `[Unit]
Description=Lohihana listener
StartLimitIntervalSec=0

[Service]
Type=exec
ExecStart=:${args.map(quote).join(' ')}
Restart=on-failure
RestartSec=10s
KillMode=mixed
TimeoutStopSec=infinity
UMask=0077

[Install]
WantedBy=default.target
`;
}

function execute(file: string, args: string[]) {
  const { HOME, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, DBUS_SESSION_BUS_ADDRESS } = process.env;
  const result = spawnSync(file, args, {
    cwd: '/', encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, DBUS_SESSION_BUS_ADDRESS, LC_ALL: 'C' },
    timeout: 30000, killSignal: 'SIGKILL',
  });
  if (result.error || (result.status !== 0 && !(result.status === 4 && args.includes('show')))) {
    throw new ServiceError('Check the user manager and unit with systemctl --user, then retry.');
  }
  return result.stdout;
}

// Reject a redirected existing ancestor before creating even the first
// missing directory. The user's systemd tree can be readable by others.
function unitDirectory(path: string, create: boolean) {
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  trustedDirectory(parent, false);
  if (parent !== path && create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    trustedDirectory(path, false);
  }
}

class Systemd {
  readonly name: string;
  private readonly path: string;
  private readonly link: string;

  constructor(private readonly c: Config, private readonly file: string, private readonly run = execute) {
    this.name = 'lohihana-listen-' + binding(c) + '.service';
    const root = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    if (!isAbsolute(root) || !isAbsolute(file)) throw new ServiceError('Use absolute config paths.');
    const dir = join(root, 'systemd/user');
    this.path = join(dir, this.name);
    this.link = join(dir, 'default.target.wants', this.name);
  }

  linger(): 'yes' | 'no' | 'unknown' {
    try {
      const value = this.run('/usr/bin/loginctl', ['show-user', String(process.getuid!()), '-p', 'Linger', '--value']).trim();
      if (value === 'yes' || value === 'no') return value;
    } catch { /* Some hosts have no logind. */ }
    return 'unknown';
  }

  private systemctl(...args: string[]) {
    return this.run('/usr/bin/systemctl', ['--user', '--no-pager', ...args]);
  }

  inspect() {
    unitDirectory(dirname(this.link), false);
    const result = this.systemctl('show', '--all',
      '--property=LoadState,ActiveState,FragmentPath,DropInPaths,InvocationID', this.name);
    const fields = new Map(result.trim().split('\n').map(line => {
      const index = line.indexOf('=');
      return [line.slice(0, index), line.slice(index + 1)];
    }));
    const installed = lstatSync(this.path, { throwIfNoEntry: false });
    const enabled = lstatSync(this.link, { throwIfNoEntry: false });
    const conflict = new ServiceError('Check unit ownership, original config and overrides. Leave unrelated files intact.');
    if (enabled && (!enabled.isSymbolicLink() || readlinkSync(this.link) !== this.path || !installed)) throw conflict;
    if (fields.get('DropInPaths') !== '' || !fields.has('ActiveState')) throw conflict;
    if (fields.get('LoadState') === 'not-found') {
      if (fields.get('ActiveState') !== 'inactive') throw conflict;
    } else if (!installed || fields.get('FragmentPath') !== this.path || fields.get('LoadState') !== 'loaded') {
      throw conflict;
    }
    let contents: string | undefined;
    if (installed) {
      contents = readPrivate(this.path);
      if (!kindSelections.some(kinds => contents === unit(this.c, this.file, kinds))) throw conflict;
    }
    return { contents, enabled: !!enabled, loaded: fields.get('LoadState') === 'loaded',
      active: fields.get('ActiveState')!, invocation: fields.get('InvocationID') };
  }

  change(action: Action, kinds?: string[], keepState = false): void {
    const dir = dirname(this.path);
    unitDirectory(dir, action === 'install');
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      unixLock(fd);
      const held = fstatSync(fd, { bigint: true });
      const named = lstatSync(dir, { bigint: true });
      if (held.dev !== named.dev || held.ino !== named.ino) conflict();
      const before = this.inspect();
      if (action === 'install') {
        const expected = unit(this.c, this.file, kinds);
        if (before.contents && kinds && before.contents !== expected) {
          throw new ServiceError('Installed --kinds differs. Keep the original selection or uninstall first.');
        }
        if (!before.contents) {
          register(this.c, () => writeFileSync(this.path, expected, { flag: 'wx', mode: 0o600, flush: true }));
        }
        this.systemctl('daemon-reload');
        if (!this.inspect().loaded) throw new ServiceError('Check the user manager unit search path.');
        // Own exactly one enablement link. systemctl disable could remove
        // additional links the owner created for other targets.
        if (!before.enabled) {
          unitDirectory(dirname(this.link), true);
          symlinkSync(this.path, this.link);
          this.systemctl('daemon-reload');
        }
        this.systemctl('start', this.name);
        return;
      }

      if (!before.contents) throw new ServiceError('No matching installed service. Check the original configuration.');
      if (before.enabled) unlinkSync(this.link);
      this.systemctl('daemon-reload');
      if (!this.inspect().loaded) throw new ServiceError('Check the original installed unit.');
      this.systemctl('stop', this.name);
      const stopped = this.inspect();
      if (stopped.active !== 'inactive' || !stopped.loaded || stopped.enabled) {
        throw new ServiceError('Confirm the service is stopped and disabled before retrying removal.');
      }
      if (action === 'stop') return;
      retire(this.c, keepState, () => {
        unlinkSync(this.path);
        this.systemctl('daemon-reload');
      });
    } finally { closeSync(fd); }
  }
}

function desktopJob(c: Config, file: string) {
  if (typeof LOHIHANA_STANDALONE === 'undefined' || !isAbsolute(file)) {
    throw new ServiceError('Use the installed executable and an absolute config path.');
  }
  if (!c.tokenFile && !c.oauthFile) throw new ServiceError('Use a private credential file for a desktop service.');
  const path = desktopFile(process.execPath);
  const config = desktopFile(file);
  const args = (kinds?: string[]) => [path, 'listen', '--config', config, '--service', serviceKey(c),
    ...(kinds ? ['--kinds', kinds.join(',')] : [])];
  if (process.platform === 'win32') {
    windowsPath(process.execPath, 'executable');
    const user = windowsUser();
    return new LogonTask('lohihana-listen-' + digest([user, binding(c)]), user, dirname(config), args);
  }
  const { uid, homedir: home } = userInfo();
  const stat = lstatSync(path);
  if (process.platform !== 'darwin' || !uid || path.includes('=') || stat.uid !== uid || stat.mode & 0o022) conflict();
  trustedDirectory(dirname(path), false);
  trustedDirectory(home, false);
  return new LaunchAgent('com.lohihana.listen.' + binding(c), home, 'gui/' + uid, args);
}

export class Service {
  private readonly manager: Systemd | DesktopService;

  constructor(c: Config, file: string, run = execute) {
    this.manager = process.platform === 'linux'
      ? new Systemd(c, file, run) : new DesktopService(c, desktopJob(c, file));
  }

  get name(): string { return this.manager.name; }
  linger(): 'yes' | 'no' | 'unknown' | undefined {
    if (this.manager instanceof Systemd) return this.manager.linger();
  }

  inspect(): Unit { return this.manager.inspect(); }
  change(action: Action, kinds?: string[], keepState = false): void {
    this.manager.change(action, kinds, keepState);
  }

  invocation(): string {
    const id = process.platform === 'darwin' ? macInvocation(process.pid) : process.env.INVOCATION_ID;
    if (!id || !/^[a-f0-9]{32}$/.test(id)) conflict();
    if (this.manager instanceof DesktopService) {
      const current = this.inspect();
      if (!current.enabled || current.active !== 'active' || current.invocation !== id) conflict();
    }
    return id;
  }
}
