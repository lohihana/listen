import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { signIntel, verifyMachO } from '../release/macho.mjs';

// Independent two-slot fixture with a short last page.
function executable() {
  const offset = 4144;
  const bytes = Buffer.alloc(offset + 178);
  [0xfeedfacf, 0x1000007, 3, 2, 4, 232].forEach((n, i) => bytes.writeUInt32LE(n, 4 * i));
  function segment(pos, name, start, size) {
    bytes.writeUInt32LE(25, pos);
    bytes.writeUInt32LE(72, pos + 4);
    bytes.write(name, pos + 8);
    bytes.writeUInt32LE(start, pos + 40);
    bytes.writeUInt32LE(size, pos + 48);
  }
  segment(32, '__TEXT', 0, 2048);
  segment(104, '__BUN', 2048, 2048);
  segment(176, '__LINKEDIT', 4096, bytes.length - 4096);
  [29, 16, offset, 178].forEach((n, i) => bytes.writeUInt32LE(n, 248 + i * 4));
  bytes.write('fade0cc0000000b2000000010000000000000014fade0c020000009e00020400000200020000005e000000580000000000000002000010302002000c', offset, 'hex');
  bytes.writeBigUInt64BE(2048n, offset + 92);
  bytes.writeBigUInt64BE(1n, offset + 100);
  bytes.write('a.out', offset + 108);
  createHash('sha256').update(bytes.subarray(0, 4096)).digest().copy(bytes, offset + 114);
  createHash('sha256').update(bytes.subarray(4096, offset)).digest().copy(bytes, offset + 146);
  return bytes;
}

test('require a single full-coverage ad-hoc signature over every byte before LC_CODE_SIGNATURE data', () => {
  const file = executable();
  const target = 'darwin-x64';
  assert.equal(verifyMachO(file, target), 2);
  assert.throws(() => verifyMachO(file, 'darwin-arm64'));
  assert.throws(() => signIntel(file));
  for (const pos of [20, 36, 256, 300, 4096, 4143, 4144 + 11, 4144 + 35, 4144 + 55, file.length - 1]) {
    const broken = Buffer.from(file);
    broken[pos] ^= 1;
    assert.throws(() => verifyMachO(broken, target));
  }
  assert.throws(() => verifyMachO(file.subarray(0, -1), target));
});
