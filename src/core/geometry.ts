import {
  DEFAULT_LABEL_STYLE,
  GF,
  computeBinHeights,
  computeOuterFootprint,
} from './constants';
import { generateLabelTextMesh, type LabelShelfDeckBounds } from './labelEngine';
import {
  cellKey,
  fillInteriorHoles,
  getBinCells,
  getLabelShelfWall,
  isCustomShapeBin,
  normalizeShapeCells,
} from './shapeUtils';
import type {
  BinConfig,
  BinMetrics,
  CellCoord,
  HeightSystem,
  LabelStyleConfig,
  NotchSides,
  TriangleMesh,
} from './types';

type WallDir = 'south' | 'east' | 'north' | 'west';
type CornerSlot = 'se' | 'ne' | 'nw' | 'sw';

interface PerimStation {
  x: number;
  y: number;
  nx: number;
  ny: number;
  wall: WallDir | 'corner';
  /** Distance from midpoint of straight wall segment (mm) */
  u: number;
  /** Total straight length of this wall segment (mm) */
  straightLen: number;
}

interface BoundaryUnitEdge {
  from: [number, number];
  to: [number, number];
  wall: WallDir;
  cellGx: number;
  cellGy: number;
}

interface WallRun {
  wall: WallDir;
  edges: BoundaryUnitEdge[];
  startGridV: [number, number];
  endGridV: [number, number];
  dir: [number, number];
  norm: [number, number];
}

interface StraightWallSegment {
  wall: WallDir;
  fixedCoord: number;
  startCoord: number;
  endCoord: number;
  straightLen: number;
  /** Whether the minimum-coordinate end of this straight run is a convex outer corner */
  leftConvex: boolean;
  /** Whether the maximum-coordinate end of this straight run is a convex outer corner */
  rightConvex: boolean;
}

function evalCubicBezier2D(
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  t: number,
): [number, number] {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  const w0 = mt2 * mt;
  const w1 = 3 * mt2 * t;
  const w2 = 3 * mt * t2;
  const w3 = t2 * t;
  return [
    w0 * p0[0] + w1 * p1[0] + w2 * p2[0] + w3 * p3[0],
    w0 * p0[1] + w1 * p1[1] + w2 * p2[1] + w3 * p3[1],
  ];
}

const WALL_DIR_VEC: Record<WallDir, [number, number]> = {
  south: [1, 0],
  east: [0, 1],
  north: [-1, 0],
  west: [0, -1],
};

const WALL_NORM_VEC: Record<WallDir, [number, number]> = {
  south: [0, -1],
  east: [1, 0],
  north: [0, 1],
  west: [-1, 0],
};

const CORNER_AFTER_WALL: Record<WallDir, CornerSlot> = {
  south: 'se',
  east: 'ne',
  north: 'nw',
  west: 'sw',
};

const CORNER_BEFORE_WALL: Record<WallDir, CornerSlot> = {
  east: 'se',
  north: 'ne',
  west: 'nw',
  south: 'sw',
};

class MeshBuilder {
  private coords: number[] = [];
  private tris: number[] = [];
  private components: Array<{ name: string; indexStart: number; indexCount: number }> = [];
  private activeComponentStart: number | null = null;
  private activeComponentName = '';

  beginComponent(name: string): void {
    this.activeComponentStart = this.tris.length;
    this.activeComponentName = name;
  }

  endComponent(): void {
    if (this.activeComponentStart !== null) {
      const count = this.tris.length - this.activeComponentStart;
      if (count > 0) {
        this.components.push({
          name: this.activeComponentName,
          indexStart: this.activeComponentStart,
          indexCount: count,
        });
      }
      this.activeComponentStart = null;
    }
  }

  addVertex(x: number, y: number, z: number): number {
    const idx = this.coords.length / 3;
    this.coords.push(x, y, z);
    return idx;
  }

  addTri(a: number, b: number, c: number): void {
    if (a === b || b === c || c === a) return;
    this.tris.push(a, b, c);
  }

  addQuad(a: number, b: number, c: number, d: number): void {
    this.addTri(a, b, c);
    this.addTri(a, c, d);
  }

  /** Appends an axis-aligned closed watertight box [x0,x1] x [y0,y1] x [z0,z1] */
  addBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    const v000 = this.addVertex(x0, y0, z0);
    const v100 = this.addVertex(x1, y0, z0);
    const v110 = this.addVertex(x1, y1, z0);
    const v010 = this.addVertex(x0, y1, z0);
    const v001 = this.addVertex(x0, y0, z1);
    const v101 = this.addVertex(x1, y0, z1);
    const v111 = this.addVertex(x1, y1, z1);
    const v011 = this.addVertex(x0, y1, z1);

    // Bottom (-Z)
    this.addQuad(v000, v010, v110, v100);
    // Top (+Z)
    this.addQuad(v001, v101, v111, v011);
    // South (-Y)
    this.addQuad(v000, v100, v101, v001);
    // North (+Y)
    this.addQuad(v110, v010, v011, v111);
    // West (-X)
    this.addQuad(v010, v000, v001, v011);
    // East (+X)
    this.addQuad(v100, v110, v111, v101);
  }

  /**
   * Lofts a closed watertight solid along increasing X through an array of slices.
   * Every slice must have the same vertex count K >= 3, ordered CCW when viewed from +X (+Y right, +Z up),
   * star-shaped from vertex 0 (or optional interior `capAnchor`).
   */
  addLoftedYZ(
    slices: Array<{ x: number; profileYZ: Array<[number, number]>; capAnchor?: [number, number] }>,
  ): void {
    const numSlices = slices.length;
    if (numSlices < 2) return;
    const k = slices[0].profileYZ.length;
    if (k < 3) return;

    const rings: number[][] = [];
    for (let s = 0; s < numSlices; s++) {
      const { x, profileYZ } = slices[s];
      const ring: number[] = new Array(k);
      for (let i = 0; i < k; i++) {
        ring[i] = this.addVertex(x, profileYZ[i][0], profileYZ[i][1]);
      }
      rings.push(ring);
    }

    for (let s = 0; s < numSlices - 1; s++) {
      const a = rings[s];
      const b = rings[s + 1];
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        this.addQuad(a[i], a[j], b[j], b[i]);
      }
    }

    const first = rings[0];
    const last = rings[numSlices - 1];
    const firstAnchor = slices[0].capAnchor;
    const lastAnchor = slices[numSlices - 1].capAnchor;
    if (firstAnchor && lastAnchor) {
      const fc = this.addVertex(slices[0].x, firstAnchor[0], firstAnchor[1]);
      const lc = this.addVertex(slices[numSlices - 1].x, lastAnchor[0], lastAnchor[1]);
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        this.addTri(lc, last[i], last[j]);
        this.addTri(fc, first[j], first[i]);
      }
    } else {
      for (let i = 1; i < k - 1; i++) {
        // +X end cap (CCW from +X)
        this.addTri(last[0], last[i], last[i + 1]);
        // -X start cap (CW from +X)
        this.addTri(first[0], first[i + 1], first[i]);
      }
    }
  }

  /**
   * Lofts a closed watertight solid along increasing Y through an array of (x, z) profile slices.
   * Mirrors `addLoftedYZ` for East (+X) wall shelves with exact outward-facing CCW winding.
   */
  addLoftedXZ(
    slices: Array<{ y: number; profileXZ: Array<[number, number]>; capAnchor?: [number, number] }>,
  ): void {
    const numSlices = slices.length;
    if (numSlices < 2) return;
    const k = slices[0].profileXZ.length;
    if (k < 3) return;

    const rings: number[][] = [];
    for (let s = 0; s < numSlices; s++) {
      const { y, profileXZ } = slices[s];
      const ring: number[] = new Array(k);
      for (let i = 0; i < k; i++) {
        ring[i] = this.addVertex(profileXZ[i][0], y, profileXZ[i][1]);
      }
      rings.push(ring);
    }

    for (let s = 0; s < numSlices - 1; s++) {
      const a = rings[s];
      const b = rings[s + 1];
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        this.addQuad(a[i], b[i], b[j], a[j]);
      }
    }

    const first = rings[0];
    const last = rings[numSlices - 1];
    const firstAnchor = slices[0].capAnchor;
    const lastAnchor = slices[numSlices - 1].capAnchor;
    if (firstAnchor && lastAnchor) {
      const fc = this.addVertex(firstAnchor[0], slices[0].y, firstAnchor[1]);
      const lc = this.addVertex(lastAnchor[0], slices[numSlices - 1].y, lastAnchor[1]);
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        this.addTri(lc, last[j], last[i]);
        this.addTri(fc, first[i], first[j]);
      }
    } else {
      for (let i = 1; i < k - 1; i++) {
        // +Y end cap (outward +Y)
        this.addTri(last[0], last[i + 1], last[i]);
        // -Y start cap (outward -Y)
        this.addTri(first[0], first[i], first[i + 1]);
      }
    }
  }

  build(): TriangleMesh {
    return {
      positions: new Float32Array(this.coords),
      indices: new Uint32Array(this.tris),
      components: this.components,
    };
  }
}

function smootherstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * c * (c * (6 * c - 15) + 10);
}

/** Minimum straight wall length (mm) eligible for a side notch (suppresses 1-unit ~34 mm walls; allows 2+ unit >= 76 mm walls). */
export const MIN_NOTCH_STRAIGHT_LEN = 50.0;
/** Fixed straight-wall corner shoulder (mm past the 3.75 mm outer corner fillet) so notches align identically across 2×..7× bins. */
export const UNIFORM_NOTCH_SHOULDER = 10.0;
/** Uniform maximum S-curve slope width (mm) so Full- and Half-height notch slopes align across all 2×..7× bin lengths. */
export const UNIFORM_MAX_NOTCH_SLOPE_W = 24.0;

/**
 * Evaluates side notch drop, stacking-lip taper factor, and comfort-rim rounding
 * at position `u` along a straight wall of length `straightLen`.
 * Uses C² quintic smootherstep with an integrated lip fade-out for one continuous,
 * organic S-curve silhouette with zero stair-stepping or jagged transitions.
 *
 * Walls shorter than 2 Gridfinity units (`straightLen < MIN_NOTCH_STRAIGHT_LEN`) are never notched.
 * All 2+ unit walls share an identical fixed corner shoulder and uniform S-curve slope width
 * measured from the outer bin edge so adjacent bins of different lengths align cleanly.
 */
export function evaluateNotchProfile(
  u: number,
  straightLen: number,
  bodyHeight: number,
  hasNotch: boolean,
  stackable: boolean,
): { zRim: number; lipAlpha: number; notchRound: number } {
  const defaultLip = stackable ? 1.0 : 0.0;
  if (!hasNotch || straightLen < MIN_NOTCH_STRAIGHT_LEN) {
    return { zRim: bodyHeight, lipAlpha: defaultLip, notchRound: 0.0 };
  }

  const halfNotch = straightLen / 2 - UNIFORM_NOTCH_SHOULDER;
  if (halfNotch <= 4.0) {
    return { zRim: bodyHeight, lipAlpha: defaultLip, notchRound: 0.0 };
  }

  const availInterior = Math.max(0, bodyHeight - GF.FLOOR_Z);
  const depth = Math.min(23.0, Math.max(0, Math.min(availInterior * 0.46, availInterior - 3.5)));

  const edgeDist = halfNotch - Math.abs(u);
  if (edgeDist <= 0) {
    return { zRim: bodyHeight, lipAlpha: defaultLip, notchRound: 0.0 };
  }

  // Uniform organic shoulder sweep with zero-slope & zero-curvature transitions
  const slopeW = Math.min(UNIFORM_MAX_NOTCH_SLOPE_W, halfNotch * 0.88, Math.max(11.5, depth * 1.45));
  const dropFactor = smootherstep(edgeDist / Math.max(1e-6, slopeW));

  // Integrate stacking-lip melt into the upper half of the same S-curve (no separate harsh cliff)
  const lipFadeW = Math.min(slopeW * 0.62, Math.max(5.5, slopeW * 0.48));
  const lipMelt = smootherstep(edgeDist / Math.max(1e-6, lipFadeW));

  return {
    zRim: bodyHeight - depth * dropFactor,
    lipAlpha: defaultLip * (1.0 - lipMelt),
    notchRound: lipMelt,
  };
}

/**
 * Generates a CCW rounded-rectangle loop centered at (cx, cy).
 */
function buildRoundedRect2D(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  radius: number,
  cornerSegs: number,
  sideSegs: number,
): Array<[number, number]> {
  const r = Math.min(radius, halfW - 1e-4, halfH - 1e-4);
  const pts: Array<[number, number]> = [];

  const pushArc = (acx: number, acy: number, a0: number, a1: number) => {
    for (let i = 0; i <= cornerSegs; i++) {
      const a = a0 + ((a1 - a0) * i) / cornerSegs;
      pts.push([acx + r * Math.cos(a), acy + r * Math.sin(a)]);
    }
  };

  const pushEdge = (x0: number, y0: number, x1: number, y1: number) => {
    for (let i = 1; i < sideSegs; i++) {
      const t = i / sideSegs;
      pts.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
  };

  pushArc(cx + halfW - r, cy - halfH + r, -Math.PI / 2, 0);
  pushEdge(cx + halfW, cy - halfH + r, cx + halfW, cy + halfH - r);
  pushArc(cx + halfW - r, cy + halfH - r, 0, Math.PI / 2);
  pushEdge(cx + halfW - r, cy + halfH, cx - halfW + r, cy + halfH);
  pushArc(cx - halfW + r, cy + halfH - r, Math.PI / 2, Math.PI);
  pushEdge(cx - halfW, cy + halfH - r, cx - halfW, cy - halfH + r);
  pushArc(cx - halfW + r, cy - halfH + r, Math.PI, (3 * Math.PI) / 2);
  pushEdge(cx - halfW + r, cy - halfH, cx + halfW - r, cy - halfH);

  return pts;
}

/**
 * Computes unwrapped polar angles around (cx, cy) starting from minimum angle in [-PI, PI).
 */
function rotateToMinAngle(
  cx: number,
  cy: number,
  points: Array<[number, number]>,
  vertIndices: number[],
): { indices: number[]; angles: number[] } {
  const n = points.length;
  const rawAngles = points.map(([x, y]) => Math.atan2(y - cy, x - cx));

  let start = 0;
  for (let i = 1; i < n; i++) {
    if (rawAngles[i] < rawAngles[start]) {
      start = i;
    }
  }

  const indices: number[] = [];
  const angles: number[] = [];
  for (let k = 0; k < n; k++) {
    const idx = (start + k) % n;
    indices.push(vertIndices[idx]);
    let ang = rawAngles[idx];
    if (k > 0 && ang < angles[k - 1] - 1e-6) {
      ang += Math.PI * 2;
    }
    angles.push(ang);
  }
  return { indices, angles };
}

/**
 * Triangulates the planar annulus between an outer CCW loop and an inner CCW loop
 * around (cx, cy), emitting triangles with downward normal (-Z).
 */
function stitchAnnulusDownward(
  builder: MeshBuilder,
  cx: number,
  cy: number,
  outerPts: Array<[number, number]>,
  outerVerts: number[],
  innerPts: Array<[number, number]>,
  innerVerts: number[],
): void {
  const B = rotateToMinAngle(cx, cy, outerPts, outerVerts);
  const F = rotateToMinAngle(cx, cy, innerPts, innerVerts);

  const M = B.indices.length;
  const K = F.indices.length;
  let i = 0;
  let j = 0;

  while (i < M || j < K) {
    const bCurr = B.indices[i % M];
    const fCurr = F.indices[j % K];

    if (i < M && j < K) {
      const nextAngleB = i + 1 < M ? B.angles[i + 1] : B.angles[0] + Math.PI * 2;
      const nextAngleF = j + 1 < K ? F.angles[j + 1] : F.angles[0] + Math.PI * 2;

      if (nextAngleB <= nextAngleF) {
        const bNext = B.indices[(i + 1) % M];
        builder.addTri(bCurr, fCurr, bNext);
        i++;
      } else {
        const fNext = F.indices[(j + 1) % K];
        builder.addTri(bCurr, fCurr, fNext);
        j++;
      }
    } else if (i < M) {
      const bNext = B.indices[(i + 1) % M];
      builder.addTri(bCurr, fCurr, bNext);
      i++;
    } else {
      const fNext = F.indices[(j + 1) % K];
      builder.addTri(bCurr, fCurr, fNext);
      j++;
    }
  }
}

function cross2D(a: [number, number], b: [number, number], c: [number, number]): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointInTriangle2D(
  p: [number, number],
  a: [number, number],
  b: [number, number],
  c: [number, number],
): boolean {
  const eps = 1e-7;
  const c1 = cross2D(a, b, p);
  const c2 = cross2D(b, c, p);
  const c3 = cross2D(c, a, p);
  return c1 >= -eps && c2 >= -eps && c3 >= -eps;
}

/**
 * Triangulates any simple closed 2D CCW polygon (convex or non-convex, e.g. L/T/U/Z shapes)
 * using ear-clipping, emitting upward (+Z) triangles that share exact boundary vertices.
 */
function triangulateSimplePolygonCCW(
  pts: Array<[number, number]>,
  verts: number[],
  builder: MeshBuilder,
): void {
  const poly = pts.map((_, idx) => idx);

  let guard = poly.length * poly.length + 10;
  while (poly.length > 3 && guard-- > 0) {
    const m = poly.length;
    let bestIdx = -1;
    let bestScore = Infinity;

    for (let k = 0; k < m; k++) {
      const iPrev = poly[(k - 1 + m) % m];
      const iCurr = poly[k];
      const iNext = poly[(k + 1) % m];
      const a = pts[iPrev];
      const b = pts[iCurr];
      const c = pts[iNext];

      const area2 = cross2D(a, b, c);
      if (area2 <= 1e-7) continue;

      let containsAny = false;
      for (let j = 0; j < m; j++) {
        const idx = poly[j];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        if (pointInTriangle2D(pts[idx], a, b, c)) {
          containsAny = true;
          break;
        }
      }
      if (containsAny) continue;

      // Prefer shorter ear diagonals to avoid long skinny slivers across L-shape bends
      const diagLenSq = (c[0] - a[0]) * (c[0] - a[0]) + (c[1] - a[1]) * (c[1] - a[1]);
      if (diagLenSq < bestScore) {
        bestScore = diagLenSq;
        bestIdx = k;
      }
    }

    if (bestIdx === -1) {
      // Fallback: remove most nearly-collinear convex vertex so loop always terminates
      let fallbackIdx = 0;
      let maxCross = -Infinity;
      for (let k = 0; k < m; k++) {
        const iPrev = poly[(k - 1 + m) % m];
        const iCurr = poly[k];
        const iNext = poly[(k + 1) % m];
        const cr = cross2D(pts[iPrev], pts[iCurr], pts[iNext]);
        if (cr > maxCross) {
          maxCross = cr;
          fallbackIdx = k;
        }
      }
      bestIdx = fallbackIdx;
    }

    const iPrev = poly[(bestIdx - 1 + m) % m];
    const iCurr = poly[bestIdx];
    const iNext = poly[(bestIdx + 1) % m];
    builder.addTri(verts[iPrev], verts[iCurr], verts[iNext]);
    poly.splice(bestIdx, 1);
  }

  if (poly.length === 3) {
    builder.addTri(verts[poly[0]], verts[poly[1]], verts[poly[2]]);
  }
}

/**
 * Traces the single CCW outer boundary loop of a 4-connected, hole-free polyomino
 * and merges collinear consecutive unit edges into maximal straight wall runs.
 */
function tracePolyominoWallRuns(
  cells: CellCoord[],
  hasCell: (gx: number, gy: number) => boolean,
): WallRun[] {
  const edgeByStart = new Map<string, BoundaryUnitEdge>();
  let firstEdge: BoundaryUnitEdge | null = null;

  const vKey = (x: number, y: number) => `${x},${y}`;

  for (const [gx, gy] of cells) {
    if (!hasCell(gx, gy - 1)) {
      const e: BoundaryUnitEdge = { from: [gx, gy], to: [gx + 1, gy], wall: 'south', cellGx: gx, cellGy: gy };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!hasCell(gx + 1, gy)) {
      const e: BoundaryUnitEdge = { from: [gx + 1, gy], to: [gx + 1, gy + 1], wall: 'east', cellGx: gx, cellGy: gy };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!hasCell(gx, gy + 1)) {
      const e: BoundaryUnitEdge = { from: [gx + 1, gy + 1], to: [gx, gy + 1], wall: 'north', cellGx: gx, cellGy: gy };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!hasCell(gx - 1, gy)) {
      const e: BoundaryUnitEdge = { from: [gx, gy + 1], to: [gx, gy], wall: 'west', cellGx: gx, cellGy: gy };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
  }

  if (!firstEdge) return [];

  const ordered: BoundaryUnitEdge[] = [];
  let curr: BoundaryUnitEdge | undefined = firstEdge;
  const maxSteps = edgeByStart.size + 2;
  while (curr && ordered.length < maxSteps) {
    ordered.push(curr);
    const next = edgeByStart.get(vKey(curr.to[0], curr.to[1]));
    if (!next || next === firstEdge) break;
    curr = next;
  }

  // Rotate so index 0 begins right after a corner turn
  let startOffset = 0;
  for (let i = 0; i < ordered.length; i++) {
    const prev = ordered[(i - 1 + ordered.length) % ordered.length];
    if (ordered[i].wall !== prev.wall) {
      startOffset = i;
      break;
    }
  }
  const rotated = [...ordered.slice(startOffset), ...ordered.slice(0, startOffset)];

  const runs: WallRun[] = [];
  for (const edge of rotated) {
    const last = runs[runs.length - 1];
    if (last && last.wall === edge.wall) {
      last.edges.push(edge);
      last.endGridV = edge.to;
    } else {
      runs.push({
        wall: edge.wall,
        edges: [edge],
        startGridV: edge.from,
        endGridV: edge.to,
        dir: WALL_DIR_VEC[edge.wall],
        norm: WALL_NORM_VEC[edge.wall],
      });
    }
  }

  return runs;
}

/**
 * Generates a complete, watertight, print-ready Gridfinity bin mesh + metrics.
 * Supports both rectangular bins and arbitrary 4-connected custom polyomino trays (L, T, U, etc.).
 */
export function generateBinMesh(
  bin: BinConfig,
  heightSystem: HeightSystem,
  labelStyle?: LabelStyleConfig,
): { mesh: TriangleMesh; metrics: BinMetrics } {
  const customShape = isCustomShapeBin(bin);
  let cells: CellCoord[];
  let gridX: number;
  let gridY: number;

  if (customShape) {
    const filled = fillInteriorHoles(getBinCells(bin));
    const norm = normalizeShapeCells(filled);
    cells = norm.cells;
    gridX = Math.max(1, Math.min(7, norm.gridX));
    gridY = Math.max(1, Math.min(7, norm.gridY));
    cells = cells.filter(([x, y]) => x >= 0 && x < gridX && y >= 0 && y < gridY);
    if (cells.length === 0) cells = [[0, 0]];
  } else {
    gridX = Math.max(1, Math.min(7, Math.round(bin.gridX)));
    gridY = Math.max(1, Math.min(7, Math.round(bin.gridY)));
    cells = [];
    for (let gy = 0; gy < gridY; gy++) {
      for (let gx = 0; gx < gridX; gx++) {
        cells.push([gx, gy]);
      }
    }
  }

  const cellSet = new Set(cells.map(([x, y]) => cellKey(x, y)));
  const hasCell = (gx: number, gy: number) => cellSet.has(cellKey(gx, gy));

  const { outerX, outerY } = computeOuterFootprint(gridX, gridY);
  const { bodyHeight, totalHeight } = computeBinHeights(bin, heightSystem);

  const c = GF.CLEARANCE_XY / 2; // 0.25 mm inset per exposed exterior wall
  const R_OUT = GF.OUTER_RADIUS; // 3.75 mm convex outer corner fillet
  // Exact concave corner fillet radius so the 45° arc midpoint lands precisely on the
  // shared interior grid vertex (gx * P, gy * P) for 100% watertight cell-seam stitching!
  const R_IN = c / (1 - Math.SQRT1_2); // ~0.853553 mm

  const CORNER_SEGS = 6; // Must be even so CORNER_SEGS / 2 lands exactly at 45°
  const SEG_PER_CELL_NOTCHED = 28;
  const SEG_PER_CELL_SOLID = 4;
  const SEAM_SEGS = 4;

  const gridXMm = (vx: number) => (-gridX / 2 + vx) * GF.PITCH;
  const gridYMm = (vy: number) => (-gridY / 2 + vy) * GF.PITCH;

  const isWallNotched = (wall: PerimStation['wall'], notches: NotchSides): boolean => {
    if (wall === 'south') return notches.south;
    if (wall === 'north') return notches.north;
    if (wall === 'east') return notches.east;
    if (wall === 'west') return notches.west;
    return false;
  };

  // Trace single CCW outer boundary and build perimeter stations + per-cell exterior/corner ranges
  const runs = tracePolyominoWallRuns(cells, hasCell);
  const numRuns = runs.length;

  const isCornerConvex = (runIdx: number): boolean => {
    const a = runs[runIdx];
    const b = runs[(runIdx + 1) % numRuns];
    return a.dir[0] * b.dir[1] - a.dir[1] * b.dir[0] > 0;
  };

  const stations: PerimStation[] = [];
  const straightRunsInfo: StraightWallSegment[] = [];

  type CellPerimRefs = {
    edges: Partial<Record<WallDir, [number, number]>>;
    corners: Partial<Record<CornerSlot, [number, number]>>;
  };
  const cellPerimMap = new Map<string, CellPerimRefs>();
  const getCellRefs = (gx: number, gy: number): CellPerimRefs => {
    const k = cellKey(gx, gy);
    let ref = cellPerimMap.get(k);
    if (!ref) {
      ref = { edges: {}, corners: {} };
      cellPerimMap.set(k, ref);
    }
    return ref;
  };

  for (let rIdx = 0; rIdx < numRuns; rIdx++) {
    const run = runs[rIdx];
    const prevCornerConvex = isCornerConvex((rIdx - 1 + numRuns) % numRuns);
    const nextCornerConvex = isCornerConvex(rIdx);
    const startTrim = prevCornerConvex ? R_OUT + c : R_IN - c;
    const endTrim = nextCornerConvex ? R_OUT + c : R_IN - c;

    const [dx, dy] = run.dir;
    const [nx, ny] = run.norm;
    const sx = gridXMm(run.startGridV[0]);
    const sy = gridYMm(run.startGridV[1]);
    const ex = gridXMm(run.endGridV[0]);
    const ey = gridYMm(run.endGridV[1]);

    // Coordinate along tangent direction `dir` and fixed perpendicular coordinate
    const tGridStart = sx * dx + sy * dy;
    const tGridEnd = ex * dx + ey * dy;
    const tStart = tGridStart + startTrim;
    const tEnd = tGridEnd - endTrim;
    const straightLen = Math.max(0.1, tEnd - tStart);
    const tMid = (tStart + tEnd) / 2;

    const fixedCoord = (sx * nx + sy * ny) - c;
    const isForwardAxis = dx + dy > 0;
    straightRunsInfo.push({
      wall: run.wall,
      fixedCoord,
      startCoord: Math.min(tStart * (dx + dy), tEnd * (dx + dy)),
      endCoord: Math.max(tStart * (dx + dy), tEnd * (dx + dy)),
      straightLen,
      leftConvex: isForwardAxis ? prevCornerConvex : nextCornerConvex,
      rightConvex: isForwardAxis ? nextCornerConvex : prevCornerConvex,
    });

    const steps =
      isWallNotched(run.wall, bin.notches) && straightLen >= MIN_NOTCH_STRAIGHT_LEN
        ? SEG_PER_CELL_NOTCHED
        : SEG_PER_CELL_SOLID;

    for (let k = 0; k < run.edges.length; k++) {
      const edge = run.edges[k];
      const eFromT = gridXMm(edge.from[0]) * dx + gridYMm(edge.from[1]) * dy;
      const eToT = gridXMm(edge.to[0]) * dx + gridYMm(edge.to[1]) * dy;
      const segStart = k === 0 ? tStart : eFromT;
      const segEnd = k === run.edges.length - 1 ? tEnd : eToT;

      const rangeStart = stations.length;
      for (let s = 0; s < steps; s++) {
        const frac = s / steps;
        const t = segStart + (segEnd - segStart) * frac;
        const px = dx !== 0 ? t * dx : fixedCoord * nx;
        const py = dy !== 0 ? t * dy : fixedCoord * ny;
        stations.push({
          x: px,
          y: py,
          nx,
          ny,
          wall: run.wall,
          u: t - tMid,
          straightLen,
        });
      }
      getCellRefs(edge.cellGx, edge.cellGy).edges[run.wall] = [rangeStart, stations.length];
    }

    // Emit corner arc between run[rIdx] and run[rIdx + 1]
    const nextRun = runs[(rIdx + 1) % numRuns];
    const gvX = gridXMm(run.endGridV[0]);
    const gvY = gridYMm(run.endGridV[1]);
    const [n1x, n1y] = run.norm;
    const [n2x, n2y] = nextRun.norm;
    const prevEdge = run.edges[run.edges.length - 1];
    const nextEdge = nextRun.edges[0];
    const arcStartIdx = stations.length;

    if (nextCornerConvex) {
      const acx = gvX - (R_OUT + c) * (n1x + n2x);
      const acy = gvY - (R_OUT + c) * (n1y + n2y);
      for (let i = 0; i < CORNER_SEGS; i++) {
        const theta = ((Math.PI / 2) * i) / CORNER_SEGS;
        const cT = Math.cos(theta);
        const sT = Math.sin(theta);
        const cnx = cT * n1x + sT * n2x;
        const cny = cT * n1y + sT * n2y;
        stations.push({
          x: acx + R_OUT * cnx,
          y: acy + R_OUT * cny,
          nx: cnx,
          ny: cny,
          wall: 'corner',
          u: 0,
          straightLen: 0,
        });
      }
      const slot = CORNER_AFTER_WALL[run.wall];
      getCellRefs(prevEdge.cellGx, prevEdge.cellGy).corners[slot] = [arcStartIdx, stations.length];
    } else {
      // Concave (reflex) 90° inner corner fillet
      const acx = gvX + (R_IN - c) * (n1x + n2x);
      const acy = gvY + (R_IN - c) * (n1y + n2y);
      for (let i = 0; i < CORNER_SEGS; i++) {
        const theta = ((Math.PI / 2) * i) / CORNER_SEGS;
        const cT = Math.cos(theta);
        const sT = Math.sin(theta);
        const cnx = cT * n1x + sT * n2x;
        const cny = cT * n1y + sT * n2y;
        stations.push({
          x: acx - R_IN * cnx,
          y: acy - R_IN * cny,
          nx: cnx,
          ny: cny,
          wall: 'corner',
          u: 0,
          straightLen: 0,
        });
      }
      const half = CORNER_SEGS / 2;
      const slotA = CORNER_AFTER_WALL[run.wall];
      const slotB = CORNER_BEFORE_WALL[nextRun.wall];
      getCellRefs(prevEdge.cellGx, prevEdge.cellGy).corners[slotA] = [arcStartIdx, arcStartIdx + half];
      getCellRefs(nextEdge.cellGx, nextEdge.cellGy).corners[slotB] = [arcStartIdx + half, stations.length];
    }
  }

  const N = stations.length;
  const builder = new MeshBuilder();
  builder.beginComponent('bin_shell');

  // --- MAIN SHELL CROSS-SECTION RINGS (p0..p7) ---
  const rings: number[][] = Array.from({ length: 8 }, () => new Array<number>(N));
  const floorPts: Array<[number, number]> = new Array(N);
  const wallT = GF.WALL_THICKNESS;

  for (let i = 0; i < N; i++) {
    const st = stations[i];
    const hasNotch = isWallNotched(st.wall, bin.notches);
    const { zRim, lipAlpha, notchRound } = evaluateNotchProfile(
      st.u,
      st.straightLen,
      bodyHeight,
      hasNotch,
      bin.stackable,
    );

    const a = lipAlpha;
    const rem = 1.0 - a;
    const f = rem * (1.0 - notchRound); // Crisp flat non-stackable rim
    const nr = rem * notchRound; // Rounded comfort-grip rim inside side notches
    const rRim = wallT * 0.48;

    const profile: Array<[number, number]> = [
      [0.0, GF.FOOT_Z3],
      [0.0, zRim + GF.LIP_HEIGHT * a - rRim * nr],
      [
        GF.LIP_TOP_FLAT * a + wallT * 0.35 * f + wallT * 0.16 * nr,
        zRim + GF.LIP_HEIGHT * a - rRim * 0.28 * nr,
      ],
      [
        GF.LIP_INNER_BEVEL_INSET * a + wallT * 0.75 * f + wallT * 0.50 * nr,
        zRim + GF.LIP_INNER_BEVEL_Z * a,
      ],
      [
        GF.LIP_INNER_BEVEL_INSET * a + wallT * f + wallT * 0.84 * nr,
        zRim + GF.LIP_VERT_BOTTOM_Z * a - rRim * 0.28 * nr,
      ],
      [
        GF.LIP_SHELF_INSET * a + wallT * (f + nr),
        zRim - 0.15 * f - rRim * nr,
      ],
      [
        wallT,
        zRim - GF.LIP_SUPPORT_CHAMFER_Z * a - 0.35 * f - (rRim + 0.35) * nr,
      ],
      [wallT, GF.FLOOR_Z],
    ];

    for (let r = 0; r < 8; r++) {
      const [inset, z] = profile[r];
      const vx = st.x - st.nx * inset;
      const vy = st.y - st.ny * inset;
      rings[r][i] = builder.addVertex(vx, vy, z);
      if (r === 7) {
        floorPts[i] = [vx, vy];
      }
    }
  }

  // Stitch the 7 vertical/bevel bands of the main shell around the perimeter
  for (let r = 0; r < 7; r++) {
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      builder.addQuad(rings[r][i], rings[r][j], rings[r + 1][j], rings[r + 1][i]);
    }
  }

  // Close the inner cavity floor at z = GF.FLOOR_Z (normal +Z)
  if (!customShape) {
    const floorCenter = builder.addVertex(0, 0, GF.FLOOR_Z);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      builder.addTri(floorCenter, rings[7][i], rings[7][j]);
    }
  } else {
    triangulateSimplePolygonCCW(floorPts, rings[7], builder);
  }

  // --- CELL-GRID UNDERSIDE AT z = 4.75 mm + INDIVIDUAL GRIDFINITY FEET ---
  const seamVertMap = new Map<string, number>();
  const getSeamVertex = (x: number, y: number): number => {
    const key = `${Math.round(x * 10000)},${Math.round(y * 10000)}`;
    let idx = seamVertMap.get(key);
    if (idx === undefined) {
      idx = builder.addVertex(x, y, GF.FOOT_Z3);
      seamVertMap.set(key, idx);
    }
    return idx;
  };

  // Pre-seed with all outer ring p0 vertices so seams hitting exterior walls & concave midpoints share exact indices
  for (let i = 0; i < N; i++) {
    const st = stations[i];
    const key = `${Math.round(st.x * 10000)},${Math.round(st.y * 10000)}`;
    seamVertMap.set(key, rings[0][i]);
  }

  // Compute exact shared endpoints for any vertical seam along x = gridXMm(vx) from vy to vy + 1
  const verticalSeamEndpoints = (vx: number, vy: number): [[number, number], [number, number]] => {
    const x = gridXMm(vx);
    const botIsStraightExt = !hasCell(vx - 1, vy - 1) && !hasCell(vx, vy - 1);
    const topIsStraightExt = !hasCell(vx - 1, vy + 1) && !hasCell(vx, vy + 1);
    const y0 = botIsStraightExt ? gridYMm(vy) + c : gridYMm(vy);
    const y1 = topIsStraightExt ? gridYMm(vy + 1) - c : gridYMm(vy + 1);
    return [[x, y0], [x, y1]];
  };

  // Compute exact shared endpoints for any horizontal seam along y = gridYMm(vy) from vx to vx + 1
  const horizontalSeamEndpoints = (vx: number, vy: number): [[number, number], [number, number]] => {
    const y = gridYMm(vy);
    const leftIsStraightExt = !hasCell(vx - 1, vy - 1) && !hasCell(vx - 1, vy);
    const rightIsStraightExt = !hasCell(vx + 1, vy - 1) && !hasCell(vx + 1, vy);
    const x0 = leftIsStraightExt ? gridXMm(vx) + c : gridXMm(vx);
    const x1 = rightIsStraightExt ? gridXMm(vx + 1) - c : gridXMm(vx + 1);
    return [[x0, y], [x1, y]];
  };

  const FOOT_CORNER_SEGS = 5;
  const FOOT_SIDE_SEGS = 4;
  const cellBaseHalf = (GF.PITCH - GF.CLEARANCE_XY) / 2; // 20.75 mm
  const footLevels: Array<{ z: number; half: number; r: number }> = [
    { z: GF.FOOT_Z3, half: cellBaseHalf - 0.1, r: GF.FOOT_RADIUS_TOP - 0.1 },
    { z: GF.FOOT_Z2, half: cellBaseHalf - GF.FOOT_INSET_MID, r: GF.FOOT_RADIUS_MID },
    { z: GF.FOOT_Z1, half: cellBaseHalf - GF.FOOT_INSET_MID, r: GF.FOOT_RADIUS_MID },
    { z: GF.FOOT_Z0, half: cellBaseHalf - GF.FOOT_INSET_BOTTOM, r: GF.FOOT_RADIUS_BOTTOM },
  ];

  for (const [gx, gy] of cells) {
    const cx = (-gridX / 2 + gx + 0.5) * GF.PITCH;
    const cy = (-gridY / 2 + gy + 0.5) * GF.PITCH;
    const refs = cellPerimMap.get(cellKey(gx, gy));

    const outerPts: Array<[number, number]> = [];
    const outerVerts: number[] = [];

    const pushExteriorRange = (range: [number, number] | undefined) => {
      if (!range) return;
      for (let k = range[0]; k < range[1]; k++) {
        outerPts.push([stations[k].x, stations[k].y]);
        outerVerts.push(rings[0][k]);
      }
    };

    const pushSeamEdge = (ax: number, ay: number, bx: number, by: number) => {
      for (let s = 0; s < SEAM_SEGS; s++) {
        const t = s / SEAM_SEGS;
        const px = ax + (bx - ax) * t;
        const py = ay + (by - ay) * t;
        outerPts.push([px, py]);
        outerVerts.push(getSeamVertex(px, py));
      }
    };

    // 1. South boundary (left -> right)
    if (refs?.edges.south) {
      pushExteriorRange(refs.edges.south);
    } else {
      const [p0, p1] = horizontalSeamEndpoints(gx, gy);
      pushSeamEdge(p0[0], p0[1], p1[0], p1[1]);
    }
    // 2. SE corner (convex or concave half)
    pushExteriorRange(refs?.corners.se);

    // 3. East boundary (bottom -> top)
    if (refs?.edges.east) {
      pushExteriorRange(refs.edges.east);
    } else {
      const [p0, p1] = verticalSeamEndpoints(gx + 1, gy);
      pushSeamEdge(p0[0], p0[1], p1[0], p1[1]);
    }
    // 4. NE corner
    pushExteriorRange(refs?.corners.ne);

    // 5. North boundary (right -> left)
    if (refs?.edges.north) {
      pushExteriorRange(refs.edges.north);
    } else {
      const [p0, p1] = horizontalSeamEndpoints(gx, gy + 1);
      pushSeamEdge(p1[0], p1[1], p0[0], p0[1]);
    }
    // 6. NW corner
    pushExteriorRange(refs?.corners.nw);

    // 7. West boundary (top -> bottom)
    if (refs?.edges.west) {
      pushExteriorRange(refs.edges.west);
    } else {
      const [p0, p1] = verticalSeamEndpoints(gx, gy);
      pushSeamEdge(p1[0], p1[1], p0[0], p0[1]);
    }
    // 8. SW corner
    pushExteriorRange(refs?.corners.sw);

    // Build the 4 vertical rings of this cell's Gridfinity foot
    const footRingsPts: Array<Array<[number, number]>> = [];
    const footRingsVerts: number[][] = [];

    for (const lvl of footLevels) {
      const pts = buildRoundedRect2D(
        cx,
        cy,
        lvl.half,
        lvl.half,
        lvl.r,
        FOOT_CORNER_SEGS,
        FOOT_SIDE_SEGS,
      );
      const verts = pts.map(([px, py]) => builder.addVertex(px, py, lvl.z));
      footRingsPts.push(pts);
      footRingsVerts.push(verts);
    }

    stitchAnnulusDownward(
      builder,
      cx,
      cy,
      outerPts,
      outerVerts,
      footRingsPts[0],
      footRingsVerts[0],
    );

    const K = footRingsVerts[0].length;
    for (let l = 0; l < footLevels.length - 1; l++) {
      const topRing = footRingsVerts[l];
      const botRing = footRingsVerts[l + 1];
      for (let k = 0; k < K; k++) {
        const kn = (k + 1) % K;
        builder.addQuad(topRing[k], botRing[k], botRing[kn], topRing[kn]);
      }
    }

    const footBottomCenter = builder.addVertex(cx, cy, GF.FOOT_Z0);
    const botRing = footRingsVerts[footRingsVerts.length - 1];
    for (let k = 0; k < K; k++) {
      const kn = (k + 1) % K;
      builder.addTri(footBottomCenter, botRing[kn], botRing[k]);
    }
  }

  builder.endComponent();

  // --- OPTIONAL INTERIOR FEATURES ---
  const innerX = outerX - 2 * wallT;
  const innerY = outerY - 2 * wallT;
  const innerHx = innerX / 2;
  const innerHy = innerY / 2;
  const embed = 0.25;
  const maxInteriorTop = Math.max(GF.FLOOR_Z + 4.0, bodyHeight - GF.DIVIDER_TOP_CLEARANCE);
  const cornerInset = Math.max(1.2, GF.OUTER_RADIUS - wallT);

  // Helper to evaluate rim height along any matching wall run at a given coordinate
  const rimHeightOnWall = (wall: WallDir, coord: number): number => {
    if (!isWallNotched(wall, bin.notches)) return bodyHeight;
    let minRim = bodyHeight;
    for (const seg of straightRunsInfo) {
      if (seg.wall !== wall) continue;
      if (coord >= seg.startCoord - 0.5 && coord <= seg.endCoord + 0.5) {
        const mid = (seg.startCoord + seg.endCoord) / 2;
        const r = evaluateNotchProfile(coord - mid, seg.straightLen, bodyHeight, true, bin.stackable).zRim;
        if (r < minRim) minRim = r;
      }
    }
    return minRim;
  };

  // 1. Interior Grid Dividers (clipped strictly inside occupied cells for custom polyominoes)
  const divsX = Math.max(1, Math.min(6, Math.round(bin.dividersX)));
  const divsY = Math.max(1, Math.min(6, Math.round(bin.dividersY)));
  const divHalfT = GF.DIVIDER_THICKNESS / 2;

  if (divsX > 1) {
    for (let d = 1; d < divsX; d++) {
      const dx = -innerHx + (innerX * d) / divsX;
      // Determine which grid column(s) contain x = dx (strictly inside interior clearance)
      const colFloat = dx / GF.PITCH + gridX / 2;
      const gx = Math.max(0, Math.min(gridX - 1, Math.floor(colFloat)));
      const colLeft = gridXMm(gx) + (hasCell(gx - 1, 0) ? 0 : c + wallT);
      const colRight = gridXMm(gx + 1) - (hasCell(gx + 1, 0) ? 0 : c + wallT);
      void colLeft;
      void colRight;

      // Collect contiguous occupied gy spans where dx lies strictly inside cell interior
      const spans: Array<[number, number]> = [];
      let spanStart: number | null = null;
      let spanEnd: number | null = null;

      for (let gy = 0; gy < gridY; gy++) {
        const occupied = hasCell(gx, gy);
        const insideX =
          occupied &&
          dx - divHalfT >= gridXMm(gx) + (hasCell(gx - 1, gy) ? 0 : c + wallT + 0.6) &&
          dx + divHalfT <= gridXMm(gx + 1) - (hasCell(gx + 1, gy) ? 0 : c + wallT + 0.6);

        if (insideX) {
          const yLo = hasCell(gx, gy - 1) ? gridYMm(gy) : gridYMm(gy) + c + wallT - embed;
          const yHi = hasCell(gx, gy + 1) ? gridYMm(gy + 1) : gridYMm(gy + 1) - c - wallT + embed;
          if (spanStart === null) {
            spanStart = yLo;
            spanEnd = yHi;
          } else {
            spanEnd = yHi;
          }
        } else if (spanStart !== null && spanEnd !== null) {
          spans.push([spanStart, spanEnd]);
          spanStart = null;
          spanEnd = null;
        }
      }
      if (spanStart !== null && spanEnd !== null) {
        spans.push([spanStart, spanEnd]);
      }

      const southRim = rimHeightOnWall('south', dx);
      const northRim = rimHeightOnWall('north', dx);
      const divTop = Math.max(GF.FLOOR_Z + 3.0, Math.min(maxInteriorTop, southRim - 0.8, northRim - 0.8));

      spans.forEach(([y0, y1], sIdx) => {
        if (y1 - y0 < 6.0) return;
        builder.beginComponent(`divider_x_${d}_${sIdx}`);
        builder.addBox(dx - divHalfT, y0, GF.FLOOR_Z - embed, dx + divHalfT, y1, divTop);
        builder.endComponent();
      });
    }
  }

  if (divsY > 1) {
    for (let d = 1; d < divsY; d++) {
      const dy = -innerHy + (innerY * d) / divsY;
      const rowFloat = dy / GF.PITCH + gridY / 2;
      const gy = Math.max(0, Math.min(gridY - 1, Math.floor(rowFloat)));

      const spans: Array<[number, number]> = [];
      let spanStart: number | null = null;
      let spanEnd: number | null = null;

      for (let gx = 0; gx < gridX; gx++) {
        const occupied = hasCell(gx, gy);
        const insideY =
          occupied &&
          dy - divHalfT >= gridYMm(gy) + (hasCell(gx, gy - 1) ? 0 : c + wallT + 0.6) &&
          dy + divHalfT <= gridYMm(gy + 1) - (hasCell(gx, gy + 1) ? 0 : c + wallT + 0.6);

        if (insideY) {
          const xLo = hasCell(gx - 1, gy) ? gridXMm(gx) : gridXMm(gx) + c + wallT - embed;
          const xHi = hasCell(gx + 1, gy) ? gridXMm(gx + 1) : gridXMm(gx + 1) - c - wallT + embed;
          if (spanStart === null) {
            spanStart = xLo;
            spanEnd = xHi;
          } else {
            spanEnd = xHi;
          }
        } else if (spanStart !== null && spanEnd !== null) {
          spans.push([spanStart, spanEnd]);
          spanStart = null;
          spanEnd = null;
        }
      }
      if (spanStart !== null && spanEnd !== null) {
        spans.push([spanStart, spanEnd]);
      }

      const eastRim = rimHeightOnWall('east', dy);
      const westRim = rimHeightOnWall('west', dy);
      const divTop = Math.max(GF.FLOOR_Z + 3.0, Math.min(maxInteriorTop, eastRim - 0.8, westRim - 0.8));

      spans.forEach(([x0, x1], sIdx) => {
        if (x1 - x0 < 6.0) return;
        builder.beginComponent(`divider_y_${d}_${sIdx}`);
        builder.addBox(x0, dy - divHalfT, GF.FLOOR_Z - embed, x1, dy + divHalfT, divTop);
        builder.endComponent();
      });
    }
  }

  // 2. Front Floor Scoop (-Y wall clean circular quarter-fillet)
  const rInner = Math.max(0.5, R_OUT - wallT); // 2.15 mm inner corner fillet radius
  const wallEmbed = 0.22; // Safely embedded inside 1.6 mm wall (1.38 mm from outer surface)
  const rEmbed = rInner + wallEmbed;

  const dedupeSortedX = (vals: number[]): number[] => {
    vals.sort((a, b) => a - b);
    const out: number[] = [];
    for (const v of vals) {
      if (out.length === 0 || v - out[out.length - 1] > 0.04) {
        out.push(v);
      }
    }
    return out;
  };

  if (bin.floorScoop && bodyHeight - GF.FLOOR_Z > 5.5) {
    const southRuns = straightRunsInfo.filter((s) => s.wall === 'south');
    const fullSpan = bin.floorScoopFull !== false;
    const availH = bodyHeight - GF.FLOOR_Z;
    const requestedR =
      typeof bin.floorScoopRadius === 'number' && Number.isFinite(bin.floorScoopRadius)
        ? Math.max(4, Math.min(18, bin.floorScoopRadius))
        : 12;
    const maxByDepth = Math.min(18, (GF.PITCH - GF.CLEARANCE_XY - 2 * wallT) * 0.47);

    southRuns.forEach((seg, sIdx) => {
      if (seg.endCoord - seg.startCoord < 6.0) return;
      const wallInnerY = -seg.fixedCoord + wallT;

      // Respect bin height and any South wall finger notch so the fillet never reaches the rim
      let maxRByHeight = Math.max(3.2, availH - 1.6);
      if (bin.notches.south) {
        const midRim = rimHeightOnWall('south', (seg.startCoord + seg.endCoord) / 2);
        maxRByHeight = Math.min(maxRByHeight, Math.max(3.0, midRim - GF.FLOOR_Z - 2.0));
      }
      const scoopR = Math.min(requestedR, maxByDepth, maxRByHeight);
      if (scoopR < 3.0) return;

      const touchLeft = fullSpan && seg.leftConvex;
      const touchRight = fullSpan && seg.rightConvex;

      const xLo = touchLeft ? seg.startCoord - rEmbed : seg.startCoord + (seg.leftConvex ? 1.5 : 0.4);
      const xHi = touchRight ? seg.endCoord + rEmbed : seg.endCoord - (seg.rightConvex ? 1.5 : 0.4);
      const span = xHi - xLo;
      if (span < 6.0) return;

      // Build X sample stations: smooth quarter-circle clustering in corners or cosine-tapered shoulders
      const rawX: number[] = [];
      const cornerSegs = 8;
      const shoulderLen = Math.min(8.5, span * 0.26);
      const shoulderSegs = 8;

      if (touchLeft) {
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (1 - i / cornerSegs);
          rawX.push(seg.startCoord - rEmbed * Math.sin(theta));
        }
      } else {
        for (let i = 0; i <= shoulderSegs; i++) {
          rawX.push(xLo + (shoulderLen * i) / shoulderSegs);
        }
      }

      if (touchRight) {
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (i / cornerSegs);
          rawX.push(seg.endCoord + rEmbed * Math.sin(theta));
        }
      } else {
        for (let i = 0; i <= shoulderSegs; i++) {
          rawX.push(xHi - shoulderLen + (shoulderLen * i) / shoulderSegs);
        }
      }

      const xs = dedupeSortedX(rawX);
      const curveSegs = 20;
      const zBot = GF.FLOOR_Z - embed;

      const slices = xs.map((x) => {
        // Compute exact wall-hugging back Y coordinate (strictly inside rounded corner fillets)
        let yBack = wallInnerY - wallEmbed;
        if (touchLeft && x < seg.startCoord) {
          const dx = Math.min(rEmbed, seg.startCoord - x);
          yBack = wallInnerY + rInner - Math.sqrt(Math.max(0, rEmbed * rEmbed - dx * dx));
        } else if (touchRight && x > seg.endCoord) {
          const dx = Math.min(rEmbed, x - seg.endCoord);
          yBack = wallInnerY + rInner - Math.sqrt(Math.max(0, rEmbed * rEmbed - dx * dx));
        }

        // Smooth cosine-bell radius taper on non-wall-touching ends so tips melt flush into the floor
        let scale = 1.0;
        if (!touchLeft && x < xLo + shoulderLen) {
          const u = Math.max(0, Math.min(1, (x - xLo) / shoulderLen));
          scale = Math.min(scale, 0.04 + 0.96 * (0.5 - 0.5 * Math.cos(Math.PI * u)));
        }
        if (!touchRight && x > xHi - shoulderLen) {
          const u = Math.max(0, Math.min(1, (xHi - x) / shoulderLen));
          scale = Math.min(scale, 0.04 + 0.96 * (0.5 - 0.5 * Math.cos(Math.PI * u)));
        }

        const localR = Math.max(0.45, scoopR * scale);
        const yCenter = Math.max(yBack + 0.5, wallInnerY + localR);
        const zCenter = GF.FLOOR_Z + localR;

        // Gentle ~11° buried tangent runouts tuck the 90° solid closure strictly below the floor
        // and inside the front wall so zero sharp seam lines appear on the visible interior.
        const runoutLen = Math.min(0.40, localR * 0.15);
        const runoutDip = Math.min(0.08, localR * 0.04, embed * 0.35);
        const yFrontRunout = yCenter + runoutLen;
        const zFloorRunout = GF.FLOOR_Z - runoutDip;
        const zTopRunout = zCenter + runoutLen;

        // Closed CCW YZ profile (viewed from +X), strictly star-shaped from vertex 0 [yBack, zBot]
        const profileYZ: Array<[number, number]> = [
          [yBack, zBot],
          [yFrontRunout, zBot],
          [yFrontRunout, zFloorRunout],
        ];
        let lastPy = yCenter;
        for (let k = 0; k <= curveSegs; k++) {
          const theta = (Math.PI / 2) * (k / curveSegs);
          const py = Math.max(yBack + 0.02, yCenter - localR * Math.sin(theta));
          const pz = zCenter - localR * Math.cos(theta);
          profileYZ.push([py, pz]);
          lastPy = py;
        }
        const yWallRunout = Math.max(yBack + 0.01, lastPy - runoutDip);
        profileYZ.push([yWallRunout, zTopRunout]);
        profileYZ.push([yBack, zTopRunout]);

        return { x, profileYZ };
      });

      builder.beginComponent(sIdx === 0 ? 'floor_scoop' : `floor_scoop_${sIdx}`);
      builder.addLoftedYZ(slices);
      builder.endComponent();
    });
  }

  // 3. Label Shelf (user-selected side, or short side when labelSide === 'auto')
  const activeStyle = labelStyle ?? DEFAULT_LABEL_STYLE;
  const trimmedLabel = (bin.labelText ?? '').trim();
  const wantRecessedPocket = activeStyle.mode === 'recessed' && trimmedLabel.length > 0;
  const labelWall = getLabelShelfWall(bin);
  const isVerticalLabelWall = labelWall === 'east' || labelWall === 'west';
  const wallSign: 1 | -1 = labelWall === 'north' || labelWall === 'east' ? 1 : -1;
  const hasActiveLabelWallNotch =
    isWallNotched(labelWall, bin.notches) &&
    straightRunsInfo.some((s) => s.wall === labelWall && s.straightLen >= MIN_NOTCH_STRAIGHT_LEN);
  const labelShelfSuppressed = bin.labelShelf && hasActiveLabelWallNotch;
  let bestLabelDeck: (LabelShelfDeckBounds & { fixedCoord: number }) | null = null;
  if (bin.labelShelf && !labelShelfSuppressed && bodyHeight - GF.FLOOR_Z > 12) {
    const targetRuns = straightRunsInfo.filter((s) => s.wall === labelWall);
    const fullSpan = bin.labelShelfFull !== false;
    const lipInnerOverhang = bin.stackable ? GF.LIP_SHELF_INSET - wallT : 0;

    targetRuns.forEach((seg, sIdx) => {
      if (seg.endCoord - seg.startCoord < 8.0) return;
      const wallOuter = wallSign * seg.fixedCoord;
      const wallInner = wallOuter - wallSign * wallT;
      // Flush with the stacking lip shelf (z = bodyHeight) — eliminates the overhanging shadow slot
      const zTop = bodyHeight;
      const shelfT = GF.LABEL_SHELF_THICKNESS; // 1.6 mm
      const lipR = shelfT * 0.5; // 0.8 mm smooth semicircular bullnose lip
      const zFrontBot = zTop - shelfT;
      const maxCoveDrop = Math.max(3.0, zFrontBot - (GF.FLOOR_Z + 1.5));

      // Keep underside cove strictly >= 46° everywhere (100% support-free FDM printing)
      const maxDepthForAngle = maxCoveDrop / 1.48 + lipR;
      const baseDepth = Math.min(
        GF.LABEL_SHELF_DEPTH,
        (GF.PITCH - GF.CLEARANCE_XY - 2 * wallT) * 0.34,
        maxDepthForAngle,
      );
      if (baseDepth < 4.0) return;

      // Check whether adjacent perpendicular side notches dip below zTop near the label wall
      const depthProbe = wallInner - wallSign * baseDepth;
      const startWall: WallDir = isVerticalLabelWall ? 'south' : 'west';
      const endWall: WallDir = isVerticalLabelWall ? 'north' : 'east';
      const startSafe = !isWallNotched(startWall, bin.notches) || rimHeightOnWall(startWall, depthProbe) >= zTop + 0.4;
      const endSafe = !isWallNotched(endWall, bin.notches) || rimHeightOnWall(endWall, depthProbe) >= zTop + 0.4;

      const touchStart = fullSpan && seg.leftConvex && startSafe;
      const touchEnd = fullSpan && seg.rightConvex && endSafe;

      let uLo: number;
      let uHi: number;
      if (fullSpan) {
        uLo = touchStart ? seg.startCoord - rEmbed : seg.startCoord + 1.2;
        uHi = touchEnd ? seg.endCoord + rEmbed : seg.endCoord - 1.2;
      } else {
        // Centered organic label tab (generous width on 1-unit walls so text remains crisp)
        const midU = (seg.startCoord + seg.endCoord) / 2;
        const tabW =
          seg.straightLen <= 40.0
            ? seg.straightLen - 1.2
            : Math.min(seg.straightLen - 1.0, Math.max(26, seg.straightLen * 0.64));
        uLo = midU - tabW / 2;
        uHi = midU + tabW / 2;
      }

      const span = uHi - uLo;
      if (span < 8.0) return;

      const cornerSegs = 6;
      const flareLen = Math.min(6.5, (seg.endCoord - seg.startCoord) * 0.24);
      const flareSegs = 6;
      const wingLen = seg.straightLen <= 40.0 ? Math.min(2.8, span * 0.12) : Math.min(8.0, span * 0.26);
      const wingSegs = 8;

      // Exposed flat deck bounds for label placement (staying clear of stacking lip overhang)
      const usableLo = touchStart ? seg.startCoord + 1.6 : uLo + wingLen + 0.5;
      const usableHi = touchEnd ? seg.endCoord - 1.6 : uHi - wingLen - 0.5;
      const usableW = usableHi - usableLo;
      const wallClearMargin = lipInnerOverhang + 0.45;
      const frontClearMargin = lipR + 0.35;
      const wallClear = wallInner - wallSign * wallClearMargin;
      const frontClear = wallInner - wallSign * (baseDepth - frontClearMargin);
      const flatMin = Math.min(wallClear, frontClear);
      const flatMax = Math.max(wallClear, frontClear);
      const flatDepth = flatMax - flatMin;

      // Optional recessed well carved directly into the flush shelf for non-AMS tactile printing
      const pocketDepth = GF.LABEL_POCKET_DEPTH; // 0.55 mm
      const pocketBevel = 0.25;
      const uPocketLo = Math.max(uLo + 1.0, usableLo - 0.2);
      const uPocketHi = Math.min(uHi - 1.0, usableHi + 0.2);
      const hasPocket =
        wantRecessedPocket &&
        usableW >= 6.0 &&
        flatDepth >= 4.0 &&
        uPocketHi - uPocketLo >= 5.0;

      const dPocketBack = wallInner - wallSign * (lipInnerOverhang + 0.25);
      const dPocketBackIn = dPocketBack - wallSign * pocketBevel;
      const dPocketFront = wallInner - wallSign * (baseDepth - lipR - 0.30);
      const dPocketFrontIn = dPocketFront + wallSign * pocketBevel;

      const rawU: number[] = [];
      if (touchStart) {
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (1 - i / cornerSegs);
          rawU.push(seg.startCoord - rEmbed * Math.sin(theta));
        }
        for (let i = 1; i <= flareSegs; i++) {
          rawU.push(seg.startCoord + (flareLen * i) / flareSegs);
        }
      } else {
        for (let i = 0; i <= wingSegs; i++) {
          rawU.push(uLo + (wingLen * i) / wingSegs);
        }
      }

      if (hasPocket) {
        rawU.push(uPocketLo - pocketBevel, uPocketLo, uPocketHi, uPocketHi + pocketBevel);
      }

      if (touchEnd) {
        for (let i = 0; i < flareSegs; i++) {
          rawU.push(seg.endCoord - flareLen + (flareLen * i) / flareSegs);
        }
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (i / cornerSegs);
          rawU.push(seg.endCoord + rEmbed * Math.sin(theta));
        }
      } else {
        for (let i = 0; i <= wingSegs; i++) {
          rawU.push(uHi - wingLen + (wingLen * i) / wingSegs);
        }
      }

      const us = dedupeSortedX(rawU);
      const lipArcSegs = 5;
      const coveSegs = 10;
      const maxFlareDepth = Math.min(2.2, baseDepth * 0.2);

      const profiles = us.map((u) => {
        // Exact wall-hugging back coordinate along inner rounded corners
        let dBack = wallInner + wallSign * wallEmbed;
        if (touchStart && u < seg.startCoord) {
          const du = Math.min(rEmbed, seg.startCoord - u);
          dBack = wallInner - wallSign * rInner + wallSign * Math.sqrt(Math.max(0, rEmbed * rEmbed - du * du));
        } else if (touchEnd && u > seg.endCoord) {
          const du = Math.min(rEmbed, u - seg.endCoord);
          dBack = wallInner - wallSign * rInner + wallSign * Math.sqrt(Math.max(0, rEmbed * rEmbed - du * du));
        }
        const dWallCurve =
          wallSign > 0
            ? Math.min(wallInner, dBack - wallEmbed)
            : Math.max(wallInner, dBack + wallEmbed);

        let localDepth = baseDepth;
        if (touchStart) {
          const distFromCorner = Math.max(0, u - seg.startCoord);
          if (distFromCorner < flareLen) {
            const t = 1 - distFromCorner / flareLen;
            const f = 0.5 - 0.5 * Math.cos(Math.PI * t);
            localDepth += maxFlareDepth * f * f;
          }
        } else if (u < uLo + wingLen) {
          const t = Math.max(0, Math.min(1, (u - uLo) / wingLen));
          const wingScale = 0.16 + 0.84 * Math.pow(Math.sin((Math.PI / 2) * t), 0.78);
          localDepth *= wingScale;
        }

        if (touchEnd) {
          const distFromCorner = Math.max(0, seg.endCoord - u);
          if (distFromCorner < flareLen) {
            const t = 1 - distFromCorner / flareLen;
            const f = 0.5 - 0.5 * Math.cos(Math.PI * t);
            localDepth += maxFlareDepth * f * f;
          }
        } else if (u > uHi - wingLen) {
          const t = Math.max(0, Math.min(1, (uHi - u) / wingLen));
          const wingScale = 0.16 + 0.84 * Math.pow(Math.sin((Math.PI / 2) * t), 0.78);
          localDepth *= wingScale;
        }

        const dTip =
          wallSign > 0
            ? Math.min(dWallCurve - lipR * 1.4, wallInner - localDepth)
            : Math.max(dWallCurve + lipR * 1.4, wallInner + localDepth);
        const dLipCenter = dTip + wallSign * lipR;
        const ddCove = Math.max(0.5, wallSign * (dWallCurve - dLipCenter));
        const drop = Math.min(maxCoveDrop, ddCove * 1.48);
        const zBackBot = zFrontBot - drop;

        // Top deck profile: flat flush deck or beveled recessed pocket well
        const rawProfile: Array<[number, number]> = [[dBack, zTop]];
        if (hasPocket) {
          let pocketScale = 0;
          if (u >= uPocketLo && u <= uPocketHi) {
            pocketScale = 1;
          } else if (u > uPocketLo - pocketBevel && u < uPocketLo) {
            pocketScale = (u - (uPocketLo - pocketBevel)) / pocketBevel;
          } else if (u > uPocketHi && u < uPocketHi + pocketBevel) {
            pocketScale = (uPocketHi + pocketBevel - u) / pocketBevel;
          }
          const spanD = Math.max(0.4, wallSign * (dBack - dLipCenter));
          const rawT1 = (wallSign * (dBack - dPocketBack)) / spanD;
          const rawT2 = (wallSign * (dBack - dPocketBackIn)) / spanD;
          const rawT3 = (wallSign * (dBack - dPocketFrontIn)) / spanD;
          const rawT4 = (wallSign * (dBack - dPocketFront)) / spanD;
          const fitsFullPocket = rawT1 > 0.04 && rawT4 < 0.96 && rawT3 - rawT2 > 0.08;
          const [t1, t2, t3, t4] = fitsFullPocket
            ? [rawT1, rawT2, rawT3, rawT4]
            : [0.15, 0.25, 0.75, 0.85];
          const zWell = zTop - pocketDepth * (fitsFullPocket ? pocketScale : 0);
          rawProfile.push(
            [dBack - wallSign * spanD * t1, zTop],
            [dBack - wallSign * spanD * t2, zWell],
            [dBack - wallSign * spanD * t3, zWell],
            [dBack - wallSign * spanD * t4, zTop],
          );
        }
        rawProfile.push([dLipCenter, zTop]);

        const zLipMid = zTop - lipR;
        for (let k = 1; k <= lipArcSegs; k++) {
          const ang = Math.PI / 2 + (Math.PI * k) / lipArcSegs;
          rawProfile.push([dLipCenter + wallSign * lipR * Math.cos(ang), zLipMid + lipR * Math.sin(ang)]);
        }

        const q0: [number, number] = [dLipCenter, zFrontBot];
        const q1: [number, number] = [dLipCenter + wallSign * ddCove * 0.45, zFrontBot - drop * 0.33];
        const q2: [number, number] = [dWallCurve, zFrontBot - drop * 0.73];
        const q3: [number, number] = [dWallCurve, zBackBot];
        for (let k = 1; k <= coveSegs; k++) {
          rawProfile.push(evalCubicBezier2D(q0, q1, q2, q3, k / coveSegs));
        }

        rawProfile.push([dBack, zBackBot]);

        // Ensure strictly CCW winding in (d, z) while keeping vertex 0 at (dBack, zTop)
        const profile = wallSign > 0 ? rawProfile : [rawProfile[0], ...rawProfile.slice(1).reverse()];
        const capAnchor: [number, number] | undefined = hasPocket
          ? [dBack + (dLipCenter - dBack) * 0.35, zTop - lipR]
          : undefined;
        return { u, profile, capAnchor };
      });

      builder.beginComponent(sIdx === 0 ? 'label_shelf' : `label_shelf_${sIdx}`);
      if (isVerticalLabelWall) {
        builder.addLoftedXZ(
          profiles.map(({ u, profile, capAnchor }) => ({ y: u, profileXZ: profile, capAnchor })),
        );
      } else {
        builder.addLoftedYZ(
          profiles.map(({ u, profile, capAnchor }) => ({ x: u, profileYZ: profile, capAnchor })),
        );
      }
      builder.endComponent();

      // Track the widest safe flat deck across targetRuns for 3D label placement
      if (usableW >= 6.0 && flatDepth >= 3.4) {
        const prevW = bestLabelDeck ? bestLabelDeck.usableXHi - bestLabelDeck.usableXLo : -1;
        if (
          !bestLabelDeck ||
          usableW > prevW + 0.1 ||
          (Math.abs(usableW - prevW) <= 0.1 && seg.fixedCoord > bestLabelDeck.fixedCoord)
        ) {
          bestLabelDeck = {
            usableXLo: usableLo,
            usableXHi: usableHi,
            flatYMin: flatMin,
            flatYMax: flatMax,
            zTop: hasPocket ? zTop - pocketDepth : zTop,
            wall: labelWall,
            fixedCoord: seg.fixedCoord,
          };
        }
      }
    });
  }

  void cornerInset;

  let mesh = builder.build();

  // 4. Optional Uniform 3D Label Text (Flush AMS inlay or Recessed tactile relief)
  if (
    bestLabelDeck &&
    trimmedLabel.length > 0 &&
    (activeStyle.mode === 'flush' || activeStyle.mode === 'recessed')
  ) {
    const textMesh = generateLabelTextMesh(trimmedLabel, bestLabelDeck, activeStyle);
    if (textMesh) {
      mesh = mergeMeshes([mesh, textMesh]);
    }
  }

  // Compute accurate solid volume & filament weight estimate
  let vol6 = 0;
  const pos = mesh.positions;
  const idx = mesh.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const cIdx = idx[i + 2] * 3;
    vol6 +=
      pos[a] * (pos[b + 1] * pos[cIdx + 2] - pos[b + 2] * pos[cIdx + 1]) -
      pos[a + 1] * (pos[b] * pos[cIdx + 2] - pos[b + 2] * pos[cIdx]) +
      pos[a + 2] * (pos[b] * pos[cIdx + 1] - pos[b + 1] * pos[cIdx]);
  }
  const volumeCm3 = Math.max(0, vol6 / 6000);
  const estimatedGrams = Math.round(volumeCm3 * 1.24 * 0.88 * 10) / 10;

  return {
    mesh,
    metrics: {
      outerX,
      outerY,
      bodyHeight,
      totalHeight,
      triangleCount: idx.length / 3,
      volumeCm3: Math.round(volumeCm3 * 10) / 10,
      estimatedGrams,
      labelShelfSuppressed,
    },
  };
}

/**
 * Creates a transformed copy of a mesh (optional 90° Z rotation + XY translation in mm).
 */
export function transformMesh(
  mesh: TriangleMesh,
  tx: number,
  ty: number,
  tz: number,
  rotateZ90 = false,
): TriangleMesh {
  const out = new Float32Array(mesh.positions.length);
  for (let i = 0; i < mesh.positions.length; i += 3) {
    const x = mesh.positions[i];
    const y = mesh.positions[i + 1];
    const z = mesh.positions[i + 2];
    if (rotateZ90) {
      out[i] = -y + tx;
      out[i + 1] = x + ty;
    } else {
      out[i] = x + tx;
      out[i + 1] = y + ty;
    }
    out[i + 2] = z + tz;
  }
  return {
    positions: out,
    indices: new Uint32Array(mesh.indices),
    components: mesh.components ? mesh.components.map((c) => ({ ...c })) : undefined,
  };
}

/**
 * Merges multiple meshes into a single combined TriangleMesh (used for print bed plates).
 */
export function mergeMeshes(meshes: TriangleMesh[]): TriangleMesh {
  let totalVertFloats = 0;
  let totalIndices = 0;
  for (const m of meshes) {
    totalVertFloats += m.positions.length;
    totalIndices += m.indices.length;
  }

  const positions = new Float32Array(totalVertFloats);
  const indices = new Uint32Array(totalIndices);
  const components: Array<{ name: string; indexStart: number; indexCount: number }> = [];

  let posOffset = 0;
  let idxOffset = 0;
  let vertBase = 0;

  for (const m of meshes) {
    positions.set(m.positions, posOffset);
    for (let i = 0; i < m.indices.length; i++) {
      indices[idxOffset + i] = m.indices[i] + vertBase;
    }
    if (m.components) {
      for (const comp of m.components) {
        components.push({
          name: comp.name,
          indexStart: comp.indexStart + idxOffset,
          indexCount: comp.indexCount,
        });
      }
    }
    posOffset += m.positions.length;
    idxOffset += m.indices.length;
    vertBase += m.positions.length / 3;
  }

  return { positions, indices, components };
}
