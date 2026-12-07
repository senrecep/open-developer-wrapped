// PNG tEXt chunks for shipping rasters (the FINISH contract: every raster carries its provenance). Pure: takes a PNG
// buffer and returns a new one with the chunks inserted right before IEND. Latin-1 keys and values only (PNG spec
// 11.3.4.3); anything else is rejected rather than silently mangled.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let crcTable: Uint32Array | undefined;

function table(): Uint32Array {
  if (crcTable) return crcTable;
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  crcTable = t;
  return t;
}

/** CRC-32 (ISO 3309 / PNG), as an unsigned 32-bit integer. */
export function crc32(bytes: Uint8Array): number {
  const t = table();
  let c = 0xffffffff;
  for (const b of bytes) c = t[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isLatin1(s: string): boolean {
  return /^[\x20-\x7e\xa0-\xff\n]*$/.test(s);
}

/** One tEXt chunk: length, type, keyword NUL text, CRC over type + data. */
export function textChunk(keyword: string, text: string): Buffer {
  if (keyword.length < 1 || keyword.length > 79 || !/^[\x20-\x7e\xa1-\xff]+$/.test(keyword) || /^ | $|  /.test(keyword)) {
    throw new Error(`invalid PNG tEXt keyword: ${JSON.stringify(keyword)}`);
  }
  if (!isLatin1(text)) throw new Error(`PNG tEXt value for ${keyword} is not Latin-1`);
  const data = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')]);
  const type = Buffer.from('tEXt', 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([len, type, data, crc]);
}

/** Byte offset of the IEND chunk (its length field); throws on input that is not a well-formed PNG chunk stream. */
function iendOffset(png: Buffer): number {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  let off = 8;
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('latin1', off + 4, off + 8);
    if (type === 'IEND') return off;
    off += 12 + len;
  }
  throw new Error('PNG has no IEND chunk');
}

/** Returns a copy of `png` with one tEXt chunk per entry inserted before IEND, in the given order. */
export function insertPngText(png: Buffer, entries: readonly (readonly [keyword: string, text: string])[]): Buffer {
  const at = iendOffset(png);
  return Buffer.concat([png.subarray(0, at), ...entries.map(([k, v]) => textChunk(k, v)), png.subarray(at)]);
}

/** Reads every tEXt chunk of a PNG (keyword -> text, in file order). Used by tests and checks. */
export function readPngText(png: Buffer): [string, string][] {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG');
  const out: [string, string][] = [];
  let off = 8;
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('latin1', off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    const crc = png.readUInt32BE(off + 8 + len);
    if (crc !== crc32(png.subarray(off + 4, off + 8 + len))) throw new Error(`bad CRC in ${type} chunk`);
    if (type === 'tEXt') {
      const nul = data.indexOf(0);
      out.push([data.toString('latin1', 0, nul), data.toString('latin1', nul + 1)]);
    }
    if (type === 'IEND') break;
    off += 12 + len;
  }
  return out;
}

export const PNG_SOFTWARE = 'Open Developer Wrapped';
export const PNG_SOURCE = 'Share card from a Wrapped snapshot (allow-list projection)';

/** Provenance chunks every shipping share-card raster carries. */
export function provenanceText(p: { generatedAt: string; period: string }): [string, string][] {
  return [
    ['Software', PNG_SOFTWARE],
    ['Source', PNG_SOURCE],
    ['Creation Time', p.generatedAt],
    ['Period', p.period],
  ];
}
