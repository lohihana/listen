import { spawnSync } from 'node:child_process';
import {
  accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, renameSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { library } from './ffi.js';
import { windowsLock, windowsPath, windowsReplace } from './windows.js';

const darwin = library('/usr/lib/libSystem.B.dylib', {
  flock: { args: ['i32', 'i32'], returns: 'i32' },
});

export function checkStorage(): void {
  switch (process.platform) {
    case 'linux': return accessSync('/usr/bin/flock', constants.X_OK);
    case 'darwin': darwin(); return;
    case 'win32': return;
    default: throw new Error('Unsupported listener platform');
  }
}

function checkMacAcl(path: string) {
  if (process.platform !== 'darwin') return;
  // Mode bits alone do not exclude extended grants. Allow the default
  // macOS deny-delete entries on home and Library directories.
  const result = spawnSync('/bin/ls', ['-lde', path], {
    cwd: '/', encoding: 'utf8', env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 30000, killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0 || result.stdout.trimEnd().split('\n').slice(1)
    .some(line => !/^\s*\d+: .* deny /.test(line) || line.includes(' allow '))) throw new Error('Unsafe ACL');
}

export function trustedDirectory(path: string, privateDir = true): void {
  if (process.platform === 'win32') return windowsPath(path, privateDir ? 'private' : 'ancestor');
  for (let dir = path; ; dir = dirname(dir)) {
    const s = lstatSync(dir);
    if (!s.isDirectory() || (s.uid !== 0 && s.uid !== process.getuid!())
        || ((s.mode & 0o022) && !(dir !== path && s.uid === 0 && (s.mode & 0o1000)))) throw new Error('Unsafe directory');
    if (privateDir && dir === path && (s.mode & 0o077 || s.uid !== process.getuid!())) throw new Error('Use a private directory');
    checkMacAcl(dir);
    if (dir === sep) break;
  }
}

export function privateFile(path: string): void {
  if (process.platform === 'win32') windowsPath(path, 'private');
  else checkMacAcl(path);
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || (process.platform !== 'win32' && (s.uid !== process.getuid!()
      || s.mode & 0o077))) throw new Error('Insecure file');
}

export function privateFd(path: string): number {
  privateFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (!s.isFile() || s.dev !== named.dev || s.ino !== named.ino || s.nlink !== 1n ||
        (process.platform !== 'win32' && (s.uid !== BigInt(process.getuid!()) || s.mode & 0o077n))) {
      throw new Error('Insecure file');
    }
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}

export function unixLock(fd: number): void {
  // LOCK_EX | LOCK_NB. Linux's flock helper shares our open file description.
  if (process.platform === 'darwin') {
    if (darwin().flock(fd, 6) !== 0) throw new Error('Cannot lock directory');
    return;
  }
  const result = spawnSync('/usr/bin/flock', ['-n', '3'], {
    env: {}, stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 10000, killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) throw new Error('Cannot lock directory');
}

export function syncParent(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Keep locks and durable publication tied to the checked directory. Windows
// uses an exclusive file handle and write-through moves instead of dir fsync.
export class PrivateDirectory {
  private readonly fd?: number;
  private readonly identity;
  private release?: () => void;

  constructor(private readonly path: string) {
    if (process.platform !== 'win32') trustedDirectory(path);
    this.identity = lstatSync(path, { bigint: true });
    if (process.platform !== 'win32') {
      this.fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    try { this.verify(); }
    catch (e) { this.close(); throw e; }
  }

  verify(): void {
    const s = lstatSync(this.path, { bigint: true });
    if (!s.isDirectory() || s.dev !== this.identity.dev || s.ino !== this.identity.ino) throw new Error('Directory changed');
    if (this.fd === undefined) return windowsPath(this.path, 'private');
    const held = fstatSync(this.fd, { bigint: true });
    if (s.dev !== held.dev || s.ino !== held.ino || held.uid !== BigInt(process.getuid!())
        || held.mode & 0o077n) throw new Error('Use a private directory');
    checkMacAcl(this.path);
  }

  lock(): void {
    if (this.fd === undefined) this.release = windowsLock(join(this.path, '.lohihana.lock'));
    else unixLock(this.fd);
    this.verify();
  }

  replace(tmp: string, path: string, validate?: () => void): void {
    this.verify();
    validate?.();
    if (this.fd === undefined) return windowsReplace(tmp, path, () => {
      this.verify();
      privateFile(tmp);
      validate?.();
    });
    renameSync(tmp, path);
    fsyncSync(this.fd);
  }

  sync(): void { if (this.fd !== undefined) fsyncSync(this.fd); }
  close(): void {
    this.release?.();
    if (this.fd !== undefined) closeSync(this.fd);
  }
}
