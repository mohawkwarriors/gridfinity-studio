export interface ZipEntry {
  filename: string;
  data: Uint8Array;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Creates a standards-compliant ZIP archive (STORE method, zero dependencies).
 */
export function createZipArchive(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const prepared = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.filename);
    return {
      nameBytes,
      data: entry.data,
      crc: crc32(entry.data),
      offset: 0,
    };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const item of prepared) {
    item.offset = localTotal;
    localTotal += 30 + item.nameBytes.length + item.data.length;
    centralTotal += 46 + item.nameBytes.length;
  }

  const totalSize = localTotal + centralTotal + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  // Local file headers + payloads
  let ptr = 0;
  for (const item of prepared) {
    view.setUint32(ptr, 0x04034b50, true); // Local file header signature
    view.setUint16(ptr + 4, 20, true);     // Version needed (2.0)
    view.setUint16(ptr + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(ptr + 8, 0, true);      // Method: STORE
    view.setUint16(ptr + 10, dosTime, true);
    view.setUint16(ptr + 12, dosDate, true);
    view.setUint32(ptr + 14, item.crc, true);
    view.setUint32(ptr + 18, item.data.length, true);
    view.setUint32(ptr + 22, item.data.length, true);
    view.setUint16(ptr + 26, item.nameBytes.length, true);
    view.setUint16(ptr + 28, 0, true);     // Extra field length
    out.set(item.nameBytes, ptr + 30);
    ptr += 30 + item.nameBytes.length;
    out.set(item.data, ptr);
    ptr += item.data.length;
  }

  // Central directory headers
  const centralStart = ptr;
  for (const item of prepared) {
    view.setUint32(ptr, 0x02014b50, true); // Central directory signature
    view.setUint16(ptr + 4, 20, true);     // Version made by
    view.setUint16(ptr + 6, 20, true);     // Version needed
    view.setUint16(ptr + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(ptr + 10, 0, true);     // STORE
    view.setUint16(ptr + 12, dosTime, true);
    view.setUint16(ptr + 14, dosDate, true);
    view.setUint32(ptr + 16, item.crc, true);
    view.setUint32(ptr + 20, item.data.length, true);
    view.setUint32(ptr + 24, item.data.length, true);
    view.setUint16(ptr + 28, item.nameBytes.length, true);
    view.setUint16(ptr + 30, 0, true);     // Extra length
    view.setUint16(ptr + 32, 0, true);     // Comment length
    view.setUint16(ptr + 34, 0, true);     // Disk start
    view.setUint16(ptr + 36, 0, true);     // Internal attrs
    view.setUint32(ptr + 38, 0, true);     // External attrs
    view.setUint32(ptr + 42, item.offset, true);
    out.set(item.nameBytes, ptr + 46);
    ptr += 46 + item.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(ptr, 0x06054b50, true);
  view.setUint16(ptr + 4, 0, true);
  view.setUint16(ptr + 6, 0, true);
  view.setUint16(ptr + 8, prepared.length, true);
  view.setUint16(ptr + 10, prepared.length, true);
  view.setUint32(ptr + 12, centralTotal, true);
  view.setUint32(ptr + 16, centralStart, true);
  view.setUint16(ptr + 20, 0, true);

  return out;
}
