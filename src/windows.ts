import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { win32 } from 'node:path';
import { library } from './ffi.js';

// Windows KnownDLLs. No PATH lookup for PowerShell or reliance on SystemRoot
// supplied by the calling process.
const kernel = library('kernel32.dll', {
  GetSystemWindowsDirectoryW: { args: ['buffer', 'u32'], returns: 'u32' },
  GetFileAttributesW: { args: ['buffer'], returns: 'u32' },
  GetDriveTypeW: { args: ['buffer'], returns: 'u32' },
  GetVolumeInformationW: { args: ['buffer', 'u64', 'u32', 'u64', 'u64', 'u64', 'buffer', 'u32'], returns: 'i32' },
  CreateFileW: { args: ['buffer', 'u32', 'u32', 'u64', 'u32', 'u32', 'u64'], returns: 'u64' },
  CloseHandle: { args: ['u64'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
  MoveFileExW: { args: ['buffer', 'buffer', 'u32'], returns: 'i32' },
});
const security = library('advapi32.dll', {
  GetFileSecurityW: { args: ['buffer', 'u32', 'buffer', 'u32', 'buffer'], returns: 'i32' },
});
const wide = (path: string) => Buffer.from(path + '\0', 'utf16le');

export function windowsPaths(): { root: string; system: string; shell: string } {
  const out = Buffer.alloc(520);
  const n = kernel().GetSystemWindowsDirectoryW(out, 260);
  if (!n || n >= 260) throw new Error('Windows system directory unavailable');
  const root = out.toString('utf16le', 0, 2 * n);
  const system = win32.join(root, 'System32');
  return { root, system, shell: win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe') };
}

function shellCommand(script: string, { root, system, shell } = windowsPaths()) {
  const command = Buffer.from("$ErrorActionPreference = 'Stop'\n" + script, 'utf16le').toString('base64');
  const args = ['-NoLogo', '-NonInteractive', '-NoProfile', '-EncodedCommand', command];
  const env: NodeJS.ProcessEnv = { SystemRoot: root, WINDIR: root, PATH: system };
  return { shell, args, options: { cwd: system, windowsHide: true, env, timeout: 30000 } };
}

export function openWindowsBrowser(url: string, fail: () => void, paths = windowsPaths(), start = spawn): void {
  // The URL travels as data on stdin. The browser needs the signed-in
  // profile, while other shell settings and secrets stay in the listener.
  const { shell, args, options } = shellCommand('[void][Diagnostics.Process]::Start([Console]::In.ReadToEnd())', paths);
  for (const key of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP']) {
    if (process.env[key]) options.env[key] = process.env[key];
  }
  const opener = start(shell, args, { ...options, stdio: ['pipe', 'ignore', 'ignore'] });
  opener.once('error', fail);
  opener.once('exit', code => { if (code !== 0) fail(); });
  opener.stdin.once('error', fail);
  opener.stdin.end(url);
  opener.unref();
}

export function powershell(script: string, input = ''): string {
  const { shell, args, options } = shellCommand(script);
  const result = spawnSync(shell, args, {
    ...options, stdio: ['pipe', 'pipe', 'ignore'], input, encoding: 'utf8',
  });
  if (result.error || result.status !== 0) throw new Error('Windows operation failed');
  return result.stdout.trim();
}

let sid: string | undefined;
export function windowsUser(): string {
  if (!sid) {
    const user = powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
    if (!/^S-1-(?:5-21|12-1)(?:-\d+){4}$/.test(user)) throw new Error('Use a standard user');
    sid = user;
  }
  return sid;
}

// Reject device names, UNC, ADS, relative drive paths, and Win32 aliases.
export function drivePath(path: string): boolean {
  return /^[A-Za-z]:\\/.test(path) && path.length < 260 && !/[:/"<>|?*\x00-\x1f]/.test(path.slice(2))
    && win32.normalize(path) === path && (path.length === 3 || path.slice(3).split('\\').every(part =>
      !!part && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)));
}

// Read only bounded self-relative descriptors returned by GetFileSecurityW.
// A deny entry never makes a foreign allow safe. Unknown ACE types fail closed.
function readSid(data: Buffer, at: number) {
  const count = data.readUInt8(at + 1);
  if (!at || data.readUInt8(at) !== 1 || count > 15) throw new Error('Invalid SID');
  let value = 'S-1-' + data.readUIntBE(at + 2, 6);
  for (let i = 0; i < count; i++) value += '-' + data.readUInt32LE(at + 8 + i * 4);
  return value;
}

export function checkAcl(data: Buffer, user: string, access: 'volume' | 'ancestor' | 'executable' | 'private'): void {
  const owner = readSid(data, data.readUInt32LE(4));
  const trusted = [user, 'S-1-5-18', 'S-1-5-32-544', // SYSTEM and Administrators
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464']; // TrustedInstaller
  const acl = data.readUInt32LE(16);
  if (!trusted.includes(owner) || (access === 'private' && user !== owner)
      || !acl || (data.readUInt16LE(2) & 0x8004) !== 0x8004) throw new Error('Unsafe owner or DACL');
  const count = data.readUInt16LE(acl + 4);
  let at = acl + 8;
  for (let i = 0; i < count; i++) {
    const type = data.readUInt8(at), flags = data.readUInt8(at + 1);
    const size = data.readUInt16LE(at + 2);
    const rights = data.readUInt32LE(at + 4);
    if (size < 16 || at + size > data.length || type > 1) throw new Error('Unsupported ACE');
    if (type === 0 && (access === 'private' || !(flags & 8)) && !trusted.includes(readSid(data, at + 8))) {
      // At volume roots Users may create new directories. They may never
      // replace existing children, change ACLs/attributes or delete a parent.
      const unsafe = 0x500d0150 | (access === 'volume' ? 0x2 : 0x6);
      if (access === 'private' || (rights & unsafe)) throw new Error('Unsafe ACL');
    }
    at += size;
  }
}

export function windowsPath(path: string, access: 'ancestor' | 'executable' | 'private'): void {
  if (!drivePath(path)) throw new Error('Use a canonical local path');
  const volume = wide(path.slice(0, 3));
  const format = Buffer.alloc(64);
  if (kernel().GetDriveTypeW(volume) !== 3
      || !kernel().GetVolumeInformationW(volume, 0n, 0, 0n, 0n, 0n, format, 32)
      || format.toString('utf16le').split('\0')[0] !== 'NTFS') throw new Error('Use local NTFS');
  const paths = [path];
  while (paths[0].length > 3) paths.unshift(win32.dirname(paths[0]));
  const data = Buffer.alloc(128 * 1024), length = Buffer.alloc(4);
  for (const dir of paths) {
    const name = wide(dir);
    const attributes = kernel().GetFileAttributesW(name);
    if (attributes & 0x400) throw new Error('Missing or reparse path');
    if (!security().GetFileSecurityW(name, 5, data, data.length, length)) throw new Error('Check permissions');
    const scope = dir === path ? access : dir === path.slice(0, 3) ? 'volume' : 'ancestor';
    checkAcl(data.subarray(0, length.readUInt32LE()), windowsUser(), scope);
  }
  if (realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw new Error('Use canonical spelling');
}

export function windowsLock(path: string): () => void {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (before) {
    windowsPath(path, 'private');
    if (!before.isFile() || before.nlink !== 1 || before.size) throw new Error('Occupied lock path');
  }
  // OPEN_ALWAYS, no sharing, OPEN_REPARSE_POINT. The inert zero-byte file
  // persists, the exclusive handle dies with this process and is not inherited.
  if (!drivePath(path)) throw new Error('Invalid lock path');
  const handle = kernel().CreateFileW(wide(path), 0xc0000000, 0, 0n, 4, 0x200000, 0n);
  if (handle === 0xffffffffffffffffn) throw new Error('Cannot lock directory');
  return () => { if (!kernel().CloseHandle(handle)) throw new Error('Cannot release lock'); };
}

type Move = Pick<ReturnType<typeof kernel>, 'MoveFileExW' | 'GetLastError'>;

export function windowsReplace(from: string, to: string, recheck: () => void, api: Move = kernel()): void {
  if (!drivePath(from) || !drivePath(to) || win32.dirname(from) !== win32.dirname(to)) {
    throw new Error('Invalid replacement paths');
  }
  const source = wide(from), destination = wide(to);
  // REPLACE_EXISTING | WRITE_THROUGH. A scanner can briefly hold a file
  // open without delete sharing. Bound the total added delay to 310 ms.
  for (let delay = 10; ; delay *= 2) {
    if (api.MoveFileExW(source, destination, 9)) return;
    const error = api.GetLastError();
    if ((error !== 32 && error !== 5) || delay > 160) throw new Error('Atomic replacement failed');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    recheck();
  }
}
