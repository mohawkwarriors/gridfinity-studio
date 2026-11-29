import { GF, computeBinHeights } from './constants';
import { clampNotchesForBin, getShapeFilenameTag, resolveLabelShelfSegment } from './shapeUtils';
import type { BinConfig, HeightSystem, TriangleMesh } from './types';

/**
 * Encodes a TriangleMesh into a standard binary STL ArrayBuffer.
 * Units are millimeters, Z-up, ready for Bambu Studio / OrcaSlicer / PrusaSlicer / Cura.
 */
export function meshToBinaryStl(mesh: TriangleMesh, headerLabel = 'Gridfinity Bin Studio'): Uint8Array {
  const { positions, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  const byteLength = 84 + triCount * 50;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // 80-byte ASCII header (must not start with "solid ")
  const safeHeader = headerLabel.startsWith('solid') ? `GF ${headerLabel}` : headerLabel;
  for (let i = 0; i < Math.min(80, safeHeader.length); i++) {
    bytes[i] = safeHeader.charCodeAt(i) & 0x7f;
  }

  view.setUint32(80, triCount, true);

  let offset = 84;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;

    const ax = positions[i0];
    const ay = positions[i0 + 1];
    const az = positions[i0 + 2];
    const bx = positions[i1];
    const by = positions[i1 + 1];
    const bz = positions[i1 + 2];
    const cx = positions[i2];
    const cy = positions[i2 + 1];
    const cz = positions[i2 + 2];

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;

    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }

    view.setFloat32(offset, nx, true);
    view.setFloat32(offset + 4, ny, true);
    view.setFloat32(offset + 8, nz, true);

    view.setFloat32(offset + 12, ax, true);
    view.setFloat32(offset + 16, ay, true);
    view.setFloat32(offset + 20, az, true);

    view.setFloat32(offset + 24, bx, true);
    view.setFloat32(offset + 28, by, true);
    view.setFloat32(offset + 32, bz, true);

    view.setFloat32(offset + 36, cx, true);
    view.setFloat32(offset + 40, cy, true);
    view.setFloat32(offset + 44, cz, true);

    view.setUint16(offset + 48, 0, true);
    offset += 50;
  }

  return bytes;
}

export function buildBinFilename(bin: BinConfig, heightSystem: HeightSystem): string {
  const clampedU = Math.max(2, Math.min(12, Math.round(bin.customU)));
  const heightTag =
    heightSystem === 'trycer'
      ? bin.heightPreset
      : bin.useCustomU
        ? `${clampedU}U`
        : bin.heightPreset === 'full'
          ? '6U'
          : '3U';

  const effNotches = clampNotchesForBin(bin, bin.notches);
  const notchList: string[] = [];
  if (effNotches.north) notchList.push('N');
  if (effNotches.south) notchList.push('S');
  if (effNotches.east) notchList.push('E');
  if (effNotches.west) notchList.push('W');

  const parts = [`gridfinity`, getShapeFilenameTag(bin), heightTag];
  if (!bin.stackable) parts.push('flat');
  if (notchList.length > 0) parts.push(`notch${notchList.join('')}`);
  if (bin.dividersX > 1 || bin.dividersY > 1) parts.push(`div${bin.dividersX}x${bin.dividersY}`);
  if (bin.floorScoop) parts.push('scoop');
  if (bin.labelShelf) {
    const { bodyHeight } = computeBinHeights(bin, heightSystem);
    const seg = resolveLabelShelfSegment(bin);
    const labelNotched = Boolean(seg && seg.unitLen >= 2 && effNotches[seg.wall]);
    if (bodyHeight - GF.FLOOR_Z > 12 && !labelNotched) {
      parts.push('label');
    }
  }

  return `${parts.join('_')}.stl`;
}

export function triggerBlobDownload(data: Uint8Array | string, filename: string, mime: string): void {
  const blobPart: BlobPart =
    typeof data === 'string'
      ? data
      : data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer
        ? data.buffer
        : data.slice().buffer;
  const blob = new Blob([blobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
