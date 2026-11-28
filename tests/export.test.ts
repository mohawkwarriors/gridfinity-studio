import { describe, expect, it } from 'vitest';
import { createDefaultBin } from '../src/core/constants';
import { generateBinMesh } from '../src/core/geometry';
import { buildBinFilename, meshToBinaryStl } from '../src/core/stlExporter';
import { createZipArchive } from '../src/core/zipExporter';

describe('STL and ZIP Exporters', () => {
  it('writes valid binary STL with exact byte length and non-ASCII header', () => {
    const bin = createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full' });
    const { mesh, metrics } = generateBinMesh(bin, 'trycer');
    const stl = meshToBinaryStl(mesh, 'Gridfinity 2x2');

    expect(stl.byteLength).toBe(84 + metrics.triangleCount * 50);
    const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    expect(view.getUint32(80, true)).toBe(metrics.triangleCount);

    // Header must not start with "solid" (which tricks some parsers into ASCII mode)
    const headerPrefix = new TextDecoder().decode(stl.slice(0, 5));
    expect(headerPrefix).not.toBe('solid');
  });

  it('creates descriptive filenames reflecting size, height, and notches', () => {
    const bin = createDefaultBin({
      gridX: 4,
      gridY: 1,
      heightPreset: 'half',
      stackable: true,
      notches: { north: true, south: true, east: false, west: false },
      floorScoop: true,
    });
    expect(buildBinFilename(bin, 'trycer')).toBe('gridfinity_4x1_half_notchNS_scoop.stl');
  });

  it('creates a valid ZIP archive with local headers, central directory, and EOCD signature', () => {
    const f1 = new TextEncoder().encode('hello gridfinity');
    const f2 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const zip = createZipArchive([
      { filename: 'bin1.stl', data: f1 },
      { filename: 'bin2.stl', data: f2 },
    ]);

    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // Local file header signature at byte 0
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // EOCD signature at end - 22
    expect(view.getUint32(zip.byteLength - 22, true)).toBe(0x06054b50);
    // Entry count in EOCD
    expect(view.getUint16(zip.byteLength - 12, true)).toBe(2);
  });
});
