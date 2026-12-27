/**
 * Pure-TypeScript uncompressed CRC-32 STORE (compression method 0) PKZIP builder.
 * Emits standard PKZIP headers with UTF-8 filename flag (bit 11 / 0x0800).
 * Zero external dependencies.
 */

export interface ZipStoreEntry {
  name: string;
  data: Uint8Array | string;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP_VERSION = 20; // 2.0
const UTF8_FLAG = 0x0800;
const STORE_METHOD = 0;
const DOS_MOD_TIME = 0x0000;
const DOS_MOD_DATE = 0x0021; // 1980-01-01

const textEncoder = new TextEncoder();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.split('/').includes('..')) {
    throw new Error(`Invalid ZIP entry name: "${name}"`);
  }
  return normalized;
}

export function buildZipStore(entries: readonly ZipStoreEntry[]): Uint8Array {
  if (entries.length > 0xffff) {
    throw new Error(`ZIP entry count exceeds 16-bit limit: ${entries.length}`);
  }

  const prepared = entries.map((entry) => {
    const nameBytes = textEncoder.encode(normalizeEntryName(entry.name));
    const dataBytes = typeof entry.data === 'string' ? textEncoder.encode(entry.data) : entry.data;
    return {
      nameBytes,
      dataBytes,
      crc: crc32(dataBytes),
    };
  });

  let localTotalSize = 0;
  let centralTotalSize = 0;
  for (const item of prepared) {
    localTotalSize += 30 + item.nameBytes.byteLength + item.dataBytes.byteLength;
    centralTotalSize += 46 + item.nameBytes.byteLength;
  }

  const totalSize = localTotalSize + centralTotalSize + 22;
  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);

  let offset = 0;
  const offsets: number[] = [];

  // Local file headers + uncompressed data
  for (const item of prepared) {
    offsets.push(offset);
    view.setUint32(offset + 0, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION, true);
    view.setUint16(offset + 6, UTF8_FLAG, true);
    view.setUint16(offset + 8, STORE_METHOD, true);
    view.setUint16(offset + 10, DOS_MOD_TIME, true);
    view.setUint16(offset + 12, DOS_MOD_DATE, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.dataBytes.byteLength, true);
    view.setUint32(offset + 22, item.dataBytes.byteLength, true);
    view.setUint16(offset + 26, item.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true); // extra field length
    offset += 30;

    output.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;

    output.set(item.dataBytes, offset);
    offset += item.dataBytes.byteLength;
  }

  // Central directory headers
  const centralDirOffset = offset;
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    view.setUint32(offset + 0, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(offset + 4, ZIP_VERSION, true); // version made by
    view.setUint16(offset + 6, ZIP_VERSION, true); // version needed
    view.setUint16(offset + 8, UTF8_FLAG, true);
    view.setUint16(offset + 10, STORE_METHOD, true);
    view.setUint16(offset + 12, DOS_MOD_TIME, true);
    view.setUint16(offset + 14, DOS_MOD_DATE, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.dataBytes.byteLength, true);
    view.setUint32(offset + 24, item.dataBytes.byteLength, true);
    view.setUint16(offset + 28, item.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true); // extra field length
    view.setUint16(offset + 32, 0, true); // file comment length
    view.setUint16(offset + 34, 0, true); // disk number start
    view.setUint16(offset + 36, 0, true); // internal file attributes
    view.setUint32(offset + 38, 0, true); // external file attributes
    view.setUint32(offset + 42, offsets[i], true);
    offset += 46;

    output.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
  }

  // End of central directory record
  view.setUint32(offset + 0, END_OF_CENTRAL_DIR_SIG, true);
  view.setUint16(offset + 4, 0, true); // disk number
  view.setUint16(offset + 6, 0, true); // disk with central dir
  view.setUint16(offset + 8, prepared.length, true); // entries on this disk
  view.setUint16(offset + 10, prepared.length, true); // total entries
  view.setUint32(offset + 12, centralTotalSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true); // zip comment length

  return output;
}
