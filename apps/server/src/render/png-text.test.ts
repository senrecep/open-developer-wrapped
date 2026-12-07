import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, insertPngText, provenanceText, readPngText, textChunk } from './png-text.js';

// Synthetic 1x1 transparent RGBA PNG: signature, IHDR, IDAT, IEND.
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])));
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, crc]);
}
const IHDR = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const PIXEL = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', IHDR),
  chunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
  chunk('IEND', Buffer.alloc(0)),
]);

describe('png-text', () => {
  it('computes the reference CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.from('IEND'))).toBe(0xae426082);
  });

  it('inserts chunks before IEND and reads them back', () => {
    const out = insertPngText(PIXEL, provenanceText({ generatedAt: '2026-05-01T00:00:00.000Z', period: '2026-05' }));
    expect(out.subarray(out.length - 12).toString('hex')).toBe('0000000049454e44ae426082');
    expect(readPngText(out)).toEqual([
      ['Software', 'Open Developer Wrapped'],
      ['Source', 'Share card from a Wrapped snapshot (allow-list projection)'],
      ['Creation Time', '2026-05-01T00:00:00.000Z'],
      ['Period', '2026-05'],
    ]);
    expect(readPngText(PIXEL)).toEqual([]);
  });

  it('rejects bad keywords, non-Latin-1 text and non-PNG input', () => {
    expect(() => textChunk('', 'x')).toThrow();
    expect(() => textChunk(' lead', 'x')).toThrow();
    expect(() => textChunk('k'.repeat(80), 'x')).toThrow();
    expect(() => textChunk('Title', 'snowman ☃')).toThrow();
    expect(() => insertPngText(Buffer.from('not a png'), [])).toThrow('not a PNG');
  });

  it('detects a corrupted chunk', () => {
    const out = insertPngText(PIXEL, [['Software', 'x']]);
    const bad = Buffer.from(out);
    const at = bad.length - 20;
    bad[at] = (bad[at] ?? 0) ^ 0xff;
    expect(() => readPngText(bad)).toThrow(/bad CRC/);
  });
});
