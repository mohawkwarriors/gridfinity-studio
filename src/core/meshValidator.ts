import type { TriangleMesh } from './types';

export interface ManifoldReport {
  isWatertight: boolean;
  isManifold: boolean;
  hasNaNs: boolean;
  openEdges: number;
  nonManifoldEdges: number;
  degenerateTriangles: number;
  triangleCount: number;
  signedVolumeMm3: number;
  componentVolumes?: Array<{ name: string; signedVolumeMm3: number }>;
  bounds: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
    sizeX: number;
    sizeY: number;
    sizeZ: number;
  };
}

/**
 * Validates triangle mesh topology (watertightness, half-edge manifoldness,
 * positive volume, finite coordinates, and bounding box dimensions).
 */
export function validateMesh(mesh: TriangleMesh): ManifoldReport {
  const { positions, indices } = mesh;
  let hasNaNs = false;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      hasNaNs = true;
      continue;
    }
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  // Quantize vertex positions to 1e-4 mm so identical vertices share keys
  // even across stitched sub-components.
  const vertCount = positions.length / 3;
  const canonicalId = new Uint32Array(vertCount);
  const posMap = new Map<string, number>();
  let nextCanonical = 0;

  for (let v = 0; v < vertCount; v++) {
    const qx = Math.round(positions[v * 3] * 10000);
    const qy = Math.round(positions[v * 3 + 1] * 10000);
    const qz = Math.round(positions[v * 3 + 2] * 10000);
    const key = `${qx},${qy},${qz}`;
    let id = posMap.get(key);
    if (id === undefined) {
      id = nextCanonical++;
      posMap.set(key, id);
    }
    canonicalId[v] = id;
  }

  const checkRange = (start: number, count: number) => {
    const halfEdges = new Map<string, number>();
    const undirectedEdges = new Map<string, number>();
    let degenerate = 0;
    let outOfBounds = 0;
    let vol6 = 0;

    const end = Math.min(indices.length, start + count);
    if (start < 0 || start + count > indices.length || count % 3 !== 0) {
      outOfBounds++;
    }

    for (let i = start; i + 2 < end; i += 3) {
      const i0 = indices[i];
      const i1 = indices[i + 1];
      const i2 = indices[i + 2];

      if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) {
        outOfBounds++;
        continue;
      }

      const a = canonicalId[i0];
      const b = canonicalId[i1];
      const c = canonicalId[i2];

      if (a === b || b === c || c === a) {
        degenerate++;
        continue;
      }

      const ax = positions[i0 * 3];
      const ay = positions[i0 * 3 + 1];
      const az = positions[i0 * 3 + 2];
      const bx = positions[i1 * 3];
      const by = positions[i1 * 3 + 1];
      const bz = positions[i1 * 3 + 2];
      const cx = positions[i2 * 3];
      const cy = positions[i2 * 3 + 1];
      const cz = positions[i2 * 3 + 2];

      // 6 * signed tetrahedron volume
      vol6 +=
        ax * (by * cz - bz * cy) -
        ay * (bx * cz - bz * cx) +
        az * (bx * cy - by * cx);

      const edges: Array<[number, number]> = [
        [a, b],
        [b, c],
        [c, a],
      ];
      for (const [u, v] of edges) {
        const hk = `${u}->${v}`;
        halfEdges.set(hk, (halfEdges.get(hk) ?? 0) + 1);
        const uk = u < v ? `${u}-${v}` : `${v}-${u}`;
        undirectedEdges.set(uk, (undirectedEdges.get(uk) ?? 0) + 1);
      }
    }

    let open = 0;
    let nonManifold = 0;

    for (const [uk, cnt] of undirectedEdges) {
      if (cnt === 1) {
        open++;
      } else if (cnt > 2) {
        nonManifold++;
      } else if (cnt === 2) {
        const [uStr, vStr] = uk.split('-');
        const fwd = halfEdges.get(`${uStr}->${vStr}`) ?? 0;
        const rev = halfEdges.get(`${vStr}->${uStr}`) ?? 0;
        if (fwd !== 1 || rev !== 1) {
          nonManifold++;
        }
      }
    }

    return { open, nonManifold, degenerate, outOfBounds, volume: vol6 / 6 };
  };

  let openEdges = 0;
  let nonManifoldEdges = 0;
  let degenerateTriangles = 0;
  let outOfBoundsIndices = 0;
  let signedVolumeMm3 = 0;
  let hasInvertedComponent = false;
  const componentVolumes: Array<{ name: string; signedVolumeMm3: number }> = [];

  if (mesh.components && mesh.components.length > 0) {
    let coveredIndices = 0;
    for (const comp of mesh.components) {
      if (comp.indexCount <= 0) continue;
      const r = checkRange(comp.indexStart, comp.indexCount);
      openEdges += r.open;
      nonManifoldEdges += r.nonManifold;
      degenerateTriangles += r.degenerate;
      outOfBoundsIndices += r.outOfBounds;
      signedVolumeMm3 += r.volume;
      coveredIndices += comp.indexCount;
      componentVolumes.push({ name: comp.name, signedVolumeMm3: r.volume });
      if (r.volume <= 0) hasInvertedComponent = true;
    }
    if (coveredIndices !== indices.length) {
      outOfBoundsIndices++;
    }
  } else {
    const r = checkRange(0, indices.length);
    openEdges = r.open;
    nonManifoldEdges = r.nonManifold;
    degenerateTriangles = r.degenerate;
    outOfBoundsIndices = r.outOfBounds;
    signedVolumeMm3 = r.volume;
    if (indices.length > 0 && r.volume <= 0) hasInvertedComponent = true;
  }

  return {
    isWatertight:
      !hasNaNs &&
      outOfBoundsIndices === 0 &&
      openEdges === 0 &&
      nonManifoldEdges === 0 &&
      degenerateTriangles === 0 &&
      !hasInvertedComponent &&
      (indices.length === 0 || signedVolumeMm3 > 0),
    isManifold: !hasNaNs && outOfBoundsIndices === 0 && nonManifoldEdges === 0,
    hasNaNs,
    openEdges,
    nonManifoldEdges,
    degenerateTriangles,
    triangleCount: indices.length / 3,
    signedVolumeMm3,
    componentVolumes,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      minZ,
      maxZ,
      sizeX: maxX - minX,
      sizeY: maxY - minY,
      sizeZ: maxZ - minZ,
    },
  };
}
