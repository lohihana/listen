import assert from 'node:assert/strict';
import { linkSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { journal, readPrivate } from '../dist/local.js';
import { checkAcl, drivePath, windowsReplace } from '../dist/windows.js';
import { fixture } from './helpers.mjs';

test('private state rejects hardlinks and a directory substituted while locked', t => {
  const { config, cleanup } = fixture();
  t.after(cleanup);
  const other = join(config.cwd, 'before');
  const state = journal(config);
  t.after(() => state.close());
  const alias = join(config.cwd, 'alias');
  linkSync(config.tokenFile, alias);
  assert.throws(() => readPrivate(config.tokenFile));
  assert.throws(() => readPrivate(alias));
  renameSync(config.stateDir, other);
  mkdirSync(config.stateDir, { mode: 0o700 });
  assert.throws(() => state.save(), /Directory changed/);
  assert.equal(statSync(join(config.stateDir, 'state.json'), { throwIfNoEntry: false }), undefined);
});

test('Windows paths reject aliases, device paths, ADS, traversal, quotes and UNC', () => {
  const base = 'C:\\Users\\User Name\\';
  assert.ok(drivePath(base + 'Private & Local\\文件.json'));
  for (const name of ['..\\config', '.\\cfg', 'a.txt:secret', 'com2.log', 'AUX', 'x.', 'cfg ', '/cfg', 'a"b', 'a\nb']) {
    assert.equal(drivePath(base + name), false, name);
  }
  for (const path of ['C:relative', '/tmp/path', '\\\\?\\C:\\cfg', '\\\\host\\path', '\\root']) assert.ok(!drivePath(path));
});

// Minimal SECURITY_DESCRIPTOR_RELATIVE with a single ACCESS_ALLOWED_ACE.
function descriptor(sid = 18, mask = 0x1f01ff, flags = 0) {
  const sd = Buffer.alloc(60);
  sd.writeUInt8(1);
  sd.writeUInt16LE(0x8004, 2);
  sd.writeUInt32LE(20, 4);
  sd.writeUInt32LE(32, 16);
  const principal = id => Buffer.from([1, 1, 0, 0, 0, 0, 0, 5, id, 0, 0, 0]);
  principal(42).copy(sd, 20);
  sd.writeUInt8(2, 32);
  sd.writeUInt16LE(28, 34);
  sd.writeUInt16LE(1, 36);
  sd.writeUInt8(flags, 41);
  sd.writeUInt16LE(20, 42);
  sd.writeUInt32LE(mask, 44);
  principal(sid).copy(sd, 48);
  return sd;
}

test('Windows ACLs require an owner, DACL, protected ancestors and no foreign private access', () => {
  const check = (data, scope = 'private') => checkAcl(data, 'S-1-5-42', scope);
  check(descriptor());
  check(descriptor(42));
  assert.throws(() => checkAcl(descriptor(), 'S-1-5-99', 'private'));
  const empty = descriptor();
  empty.writeUInt32LE(0, 16);
  assert.throws(() => check(empty));
  assert.throws(() => check(descriptor(11, 0x120089)));
  assert.throws(() => check(descriptor(11, 0x120089, 0x0b)));
  check(descriptor(11, 0x120089), 'ancestor');
  for (const mask of [0x40, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000]) {
    assert.throws(() => check(descriptor(11, mask), 'ancestor'));
  }
  assert.throws(() => check(descriptor(11, 2), 'executable'));
  const object = descriptor();
  object.writeUInt8(5, 40);
  assert.throws(() => check(object));
});

test('only volume roots tolerate the Users create-directory right', () => {
  const check = (mask, scope) => checkAcl(descriptor(11, mask), 'S-1-5-42', scope);
  check(0x120089 | 4, 'volume');
  for (const mask of [2, 6, 0x40, 0x100, 0x40000]) assert.throws(() => check(mask, 'volume'));
  for (const scope of ['ancestor', 'private', 'executable']) {
    for (const mask of [2, 4, 6]) assert.throws(() => check(mask, scope));
  }
});

test('Windows replacement retries only brief sharing and access errors, revalidating every attempt', () => {
  const from = 'C:\\private\\temp', to = 'C:\\private\\saved';
  const calls = [];
  const errors = [32, 5];
  const api = {
    MoveFileExW(a, b, flags) {
      calls.push('move');
      assert.equal(a.toString('utf16le'), from + '\0');
      assert.equal(b.toString('utf16le'), to + '\0');
      assert.equal(flags, 9);
      return Number(!errors.length);
    },
    GetLastError() { return errors.shift(); },
  };
  const replace = () => windowsReplace(from, to, () => calls.push('check'), api);
  replace();
  assert.deepEqual(calls, ['move', 'check', 'move', 'check', 'move']);
  calls.length = 0;
  errors.push(3);
  assert.throws(replace, /replacement failed/);
  assert.deepEqual(calls, ['move']);
  calls.length = 0;
  errors.push(32);
  assert.throws(() => windowsReplace(from, to, () => { throw new Error('stale'); }, api), /stale/);
  assert.deepEqual(calls, ['move']);
  calls.length = 0;
  errors.push(...Array(6).fill(5));
  assert.throws(replace, /replacement failed/);
  assert.equal(calls.filter(c => c === 'move').length, 6);
  assert.throws(() => windowsReplace(from, 'C:\\elsewhere\\dest', assert.fail, api), /Invalid replacement/);
});
