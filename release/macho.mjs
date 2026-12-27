// Only the thin, little-endian 64-bit executable layout emitted by our
// locked compiler is supported. Requalify this format on runtime updates.
import { createHash } from 'node:crypto';

const page = 4096;
const headerSize = 20 + 88 + 6; // SuperBlob index, v0x20400 directory, "a.out\0"
const sha256 = bytes => createHash('sha256').update(bytes).digest();

function layout(bytes, target) {
  const cpu = { 'darwin-x64': 0x1000007, 'darwin-arm64': 0x100000c }[target];
  if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== cpu
      || bytes.readUInt32LE(12) !== 2) throw new Error('Unexpected Mach-O architecture or file type');
  const end = 32 + bytes.readUInt32LE(20);
  let pos = 32, signature, text, link, bun;
  for (let i = 0; i < bytes.readUInt32LE(16); i++) {
    const cmd = bytes.readUInt32LE(pos), size = bytes.readUInt32LE(pos + 4);
    if (size < 8 || size % 8 || pos + size > end || end > bytes.length) throw new Error('Bad load command');
    if (cmd === 0x1d) {
      if (signature || size !== 16) throw new Error('Ambiguous signature');
      signature = pos;
    } else if (cmd === 0x19) {
      if (size < 72) throw new Error('Short segment');
      const name = bytes.toString('latin1', pos + 8, pos + 24).replace(/\0+$/, '');
      const start = Number(bytes.readBigUInt64LE(pos + 40));
      const length = Number(bytes.readBigUInt64LE(pos + 48));
      if (start + length > bytes.length) throw new Error('Truncated segment');
      if (name === '__TEXT') {
        if (text || start || length < end) throw new Error('Unexpected text segment');
        text = length;
      } else if (name === '__BUN') {
        if (bun || !length) throw new Error('Unexpected executable payload');
        bun = { start, length };
      } else if (name === '__LINKEDIT') {
        if (link || start + length !== bytes.length) throw new Error('Unexpected linkedit segment');
        link = { start, pos };
      }
    }
    pos += size;
  }
  if (pos !== end || !signature || !text || !bun || !link || text > bun.start
      || bun.start + bun.length !== link.start) throw new Error('Missing or inconsistent Mach-O layout');
  const offset = bytes.readUInt32LE(signature + 8);
  const size = bytes.readUInt32LE(signature + 12);
  if (offset < link.start || offset % 16 || offset + size !== bytes.length) throw new Error('Bad signature range');
  const pages = Math.ceil(offset / page);
  return { offset, pages, text, signature, link, size: headerSize + pages * 32 };
}

function header({ offset, pages, text, size }) {
  const bytes = Buffer.alloc(headerSize);
  // A single SHA-256 CodeDirectory, CS_ADHOC | CS_LINKER_SIGNED.
  const fields = [0xfade0cc0, size, 1, 0, 20,
    0xfade0c02, size - 20, 0x20400, 0x20002, headerSize - 20, 88, 0, pages, offset, 0x2002000c];
  fields.forEach((word, index) => bytes.writeUInt32BE(word, index * 4));
  bytes.writeBigUInt64BE(BigInt(text), 20 + 72);
  bytes.writeBigUInt64BE(1n, 20 + 80);
  bytes.write('a.out', 20 + 88);
  return bytes;
}

function* hashes(bytes, { offset }) {
  for (let pos = 0; pos < offset; pos += page) {
    yield sha256(bytes.subarray(pos, Math.min(pos + page, offset)));
  }
}

export function signIntel(bytes) {
  const info = layout(bytes, 'darwin-x64');
  const { offset, size, signature, link } = info;
  // Only replace the exact stale CMS trailer copied by Bun 1.5.0.
  if (sha256(bytes.subarray(offset)).toString('hex') !== 'c3756b45613405c8d283d27b32fc44692af30c384c6328db1812535feb37fd2f') {
    throw new Error('Unexpected Intel runtime signature');
  }
  const result = Buffer.alloc(offset + size);
  bytes.copy(result, 0, 0, offset);
  // The load commands themselves are signed. Finalize them before hashing.
  const length = result.length - link.start;
  result.writeUInt32LE(size, signature + 12);
  result.writeBigUInt64LE(BigInt(length), link.pos + 48);
  result.writeBigUInt64LE(BigInt(Math.ceil(length / page) * page), link.pos + 32);
  header(info).copy(result, offset);
  let slot = offset + headerSize;
  for (const digest of hashes(result, info)) slot += digest.copy(result, slot);
  return result;
}

export function verifyMachO(bytes, target) {
  const info = layout(bytes, target);
  const { offset, size, pages } = info;
  // Require the exact ad-hoc header, flags, slot count, codeLimit and EOF.
  // Additional slots (including CMS), gaps and partial coverage all fail.
  if (offset + size !== bytes.length || !header(info).equals(bytes.subarray(offset, offset + headerSize))) {
    throw new Error('Invalid ad-hoc CodeDirectory for ' + target);
  }
  let slot = offset + headerSize;
  for (const digest of hashes(bytes, info)) {
    if (!digest.equals(bytes.subarray(slot, slot + 32))) throw new Error('Code page mismatch for ' + target);
    slot += 32;
  }
  return pages;
}
