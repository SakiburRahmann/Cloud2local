import test from 'node:test';
import assert from 'node:assert/strict';
import { buildZipBuffer, crc32 } from './zip';

test('crc32 matches known IEEE 802.3 vector', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
});

test('buildZipBuffer produces valid ZIP local, central directory, and EOCD signatures', () => {
  const zip = buildZipBuffer([
    { name: 'deskline-desktop/README.md', data: Buffer.from('# Deskline\n', 'utf8') },
    { name: 'deskline-desktop/src-tauri/build.rs', data: Buffer.from('fn main() {}\n', 'utf8') },
  ]);
  assert.equal(zip.readUInt32LE(0), 0x04034b50); // Local header signature
  const eocdOffset = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocdOffset), 0x06054b50); // EOCD signature
  assert.equal(zip.readUInt16LE(eocdOffset + 8), 2); // Total entries
});
