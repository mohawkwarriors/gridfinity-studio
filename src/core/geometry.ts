import {
  DEFAULT_LABEL_STYLE,
  GF,
  computeBinHeights,
  computeOuterFootprint,
  resolveBinHeightU,
} from './constants';
import { buildSolidDeckWithCutouts } from './cutoutGeometry';
import { generateLabelTextMesh, type LabelShelfDeckBounds } from './labelEngine';
import {
  cellKey,
  getBinCells,
  getLabelShelfWall,
  isCustomShapeBin,
  resolveLabelShelfSegment,
  sanitizePolyominoCells,
  shapeCellsKey,
} from './shapeUtils';
import type {
  BinConfig,
  BinMetrics,
  CellCoord,
  LabelStyleConfig,
  NotchSides,
  Point2D,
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
  key: string;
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

  /**
   * Lofts a closed watertight solid (open chain or closed ring) along an arbitrary 3D CCW perimeter path.
   * Each slice must have K >= 3 vertices ordered (sBack, zBot) -> (sFront, zBot) -> curve -> (sBack, zTop)
   * so that outward normals point into the interior cavity and downward at -Z.
   */
  addLoftedSlices3D(
    slices: Array<Array<[number, number, number]>>,
    closed: boolean,
  ): void {
    const numSlices = slices.length;
    if (numSlices < (closed ? 3 : 2)) return;
    const k = slices[0].length;
    if (k < 3) return;

    const rings: number[][] = [];
    for (let s = 0; s < numSlices; s++) {
      const pts = slices[s];
      const ring: number[] = new Array(k);
      for (let i = 0; i < k; i++) {
        ring[i] = this.addVertex(pts[i][0], pts[i][1], pts[i][2]);
      }
      rings.push(ring);
    }

    const segCount = closed ? numSlices : numSlices - 1;
    for (let s = 0; s < segCount; s++) {
      const a = rings[s];
      const b = rings[(s + 1) % numSlices];
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        this.addQuad(a[i], a[j], b[j], b[i]);
      }
    }

    if (!closed) {
      const first = rings[0];
      const last = rings[numSlices - 1];
      for (let i = 1; i < k - 1; i++) {
        // End cap (+T)
        this.addTri(last[0], last[i], last[i + 1]);
        // Start cap (-T)
        this.addTri(first[0], first[i + 1], first[i]);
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
    // Only reflex vertices (cross2D <= 0) can lie inside a convex ear triangle
    const reflex: number[] = [];
    for (let k = 0; k < m; k++) {
      const iPrev = poly[(k - 1 + m) % m];
      const iCurr = poly[k];
      const iNext = poly[(k + 1) % m];
      if (cross2D(pts[iPrev], pts[iCurr], pts[iNext]) <= 1e-7) {
        reflex.push(iCurr);
      }
    }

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
      for (let j = 0; j < reflex.length; j++) {
        const idx = reflex[j];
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
 * Computes the exact 2D CCW inner top-deck boundary polygon (`rings[5]` when stackable,
 * `rings[4]` when flat non-stackable) for any rectangular or polyomino Gridfinity bin.
 * Shared as single source of truth across 3D mesh generation, 2D fit guardrails, and Auto-Fit.
 */
export function computeBinDeckBoundary2D(
  bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells' | 'stackable'>,
): Point2D[] {
  const customShape = isCustomShapeBin(bin);
  let cells: CellCoord[];
  let gridX: number;
  let gridY: number;

  if (customShape) {
    const clean = sanitizePolyominoCells(getBinCells(bin), 7);
    cells = clean.cells;
    gridX = clean.gridX;
    gridY = clean.gridY;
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
  const c = GF.CLEARANCE_XY / 2;
  const R_OUT = GF.OUTER_RADIUS;
  const R_IN = c / (1 - Math.SQRT1_2);
  const CORNER_SEGS = 6;
  const SEG_PER_CELL_SOLID = 4;
  const inset = bin.stackable ? GF.LIP_SHELF_INSET : GF.WALL_THICKNESS;

  const gridXMm = (vx: number) => (-gridX / 2 + vx) * GF.PITCH;
  const gridYMm = (vy: number) => (-gridY / 2 + vy) * GF.PITCH;
  const runs = tracePolyominoWallRuns(cells, hasCell);
  const numRuns = runs.length;
  const isCornerConvex = (runIdx: number): boolean => {
    const a = runs[runIdx];
    const b = runs[(runIdx + 1) % numRuns];
    return a.dir[0] * b.dir[1] - a.dir[1] * b.dir[0] > 0;
  };

  const pts: Point2D[] = [];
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

    const tGridStart = sx * dx + sy * dy;
    const tGridEnd = ex * dx + ey * dy;
    const tStart = tGridStart + startTrim;
    const tEnd = tGridEnd - endTrim;
    const fixedCoord = sx * nx + sy * ny - c;

    for (let k = 0; k < run.edges.length; k++) {
      const edge = run.edges[k];
      const eFromT = gridXMm(edge.from[0]) * dx + gridYMm(edge.from[1]) * dy;
      const eToT = gridXMm(edge.to[0]) * dx + gridYMm(edge.to[1]) * dy;
      const segStart = k === 0 ? tStart : eFromT;
      const segEnd = k === run.edges.length - 1 ? tEnd : eToT;
      for (let s = 0; s < SEG_PER_CELL_SOLID; s++) {
        const t = segStart + (segEnd - segStart) * (s / SEG_PER_CELL_SOLID);
        const px = dx !== 0 ? t * dx : fixedCoord * nx;
        const py = dy !== 0 ? t * dy : fixedCoord * ny;
        pts.push([px - nx * inset, py - ny * inset]);
      }
    }

    const nextRun = runs[(rIdx + 1) % numRuns];
    const gvX = gridXMm(run.endGridV[0]);
    const gvY = gridYMm(run.endGridV[1]);
    const [n1x, n1y] = run.norm;
    const [n2x, n2y] = nextRun.norm;

    if (nextCornerConvex) {
      const acx = gvX - (R_OUT + c) * (n1x + n2x);
      const acy = gvY - (R_OUT + c) * (n1y + n2y);
      for (let i = 0; i < CORNER_SEGS; i++) {
        const theta = ((Math.PI / 2) * i) / CORNER_SEGS;
        const cT = Math.cos(theta);
        const sT = Math.sin(theta);
        const cnx = cT * n1x + sT * n2x;
        const cny = cT * n1y + sT * n2y;
        pts.push([acx + (R_OUT - inset) * cnx, acy + (R_OUT - inset) * cny]);
      }
    } else {
      const acx = gvX + (R_IN - c) * (n1x + n2x);
      const acy = gvY + (R_IN - c) * (n1y + n2y);
      for (let i = 0; i < CORNER_SEGS; i++) {
        const theta = ((Math.PI / 2) * i) / CORNER_SEGS;
        const cT = Math.cos(theta);
        const sT = Math.sin(theta);
        const cnx = cT * n1x + sT * n2x;
        const cny = cT * n1y + sT * n2y;
        pts.push([acx - (R_IN + inset) * cnx, acy - (R_IN + inset) * cny]);
      }
    }
  }
  return pts;
}

/**
 * Generates a complete, watertight, print-ready Gridfinity bin mesh + metrics.
 * Supports both rectangular bins and arbitrary 4-connected custom polyomino trays (L, T, U, etc.),
 * as well as solid-deck custom cutout tool bins.
 */
export function generateBinMesh(
  bin: BinConfig,
  labelStyle?: LabelStyleConfig,
): { mesh: TriangleMesh; metrics: BinMetrics } {
  const hasCutouts = Boolean(bin.cutouts && bin.cutouts.length > 0);
  const effectiveNotches: NotchSides = hasCutouts
    ? { north: false, south: false, east: false, west: false }
    : bin.notches;

  const customShape = isCustomShapeBin(bin);
  let cells: CellCoord[];
  let gridX: number;
  let gridY: number;

  if (customShape) {
    const clean = sanitizePolyominoCells(getBinCells(bin), 7);
    cells = clean.cells;
    gridX = clean.gridX;
    gridY = clean.gridY;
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
  const { bodyHeight, totalHeight } = computeBinHeights(bin);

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
      key: `${run.wall}:${run.startGridV[0]},${run.startGridV[1]}-${run.endGridV[0]},${run.endGridV[1]}`,
      wall: run.wall,
      fixedCoord,
      startCoord: Math.min(tStart * (dx + dy), tEnd * (dx + dy)),
      endCoord: Math.max(tStart * (dx + dy), tEnd * (dx + dy)),
      straightLen,
      leftConvex: isForwardAxis ? prevCornerConvex : nextCornerConvex,
      rightConvex: isForwardAxis ? nextCornerConvex : prevCornerConvex,
    });

    const steps =
      isWallNotched(run.wall, effectiveNotches) && straightLen >= MIN_NOTCH_STRAIGHT_LEN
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

  // --- MAIN SHELL CROSS-SECTION RINGS (p0..p7, or p0..deckRingIdx for solid-deck cutout bins) ---
  const deckRingIdx = hasCutouts ? (bin.stackable ? 5 : 4) : 7;
  const ringCount = deckRingIdx + 1;
  const rings: number[][] = Array.from({ length: ringCount }, () => new Array<number>(N));
  const capPts: Array<[number, number]> = new Array(N);
  const wallT = GF.WALL_THICKNESS;

  for (let i = 0; i < N; i++) {
    const st = stations[i];
    const hasNotch = isWallNotched(st.wall, effectiveNotches);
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

    for (let r = 0; r < ringCount; r++) {
      const [inset, z] = profile[r];
      const vx = st.x - st.nx * inset;
      const vy = st.y - st.ny * inset;
      rings[r][i] = builder.addVertex(vx, vy, z);
      if (r === deckRingIdx) {
        capPts[i] = [vx, vy];
      }
    }
  }

  // Stitch vertical/bevel bands of the main shell around the perimeter
  for (let r = 0; r < ringCount - 1; r++) {
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      builder.addQuad(rings[r][i], rings[r][j], rings[r + 1][j], rings[r + 1][i]);
    }
  }

  if (hasCutouts) {
    // Audit Fix P0-1: Solid top deck flush at z = bodyHeight stitched to rings[5] (stackable) or rings[4] (flat)
    buildSolidDeckWithCutouts(bin.cutouts!, capPts, rings[deckRingIdx], bodyHeight, builder);
  } else {
    // Close the inner cavity floor at z = GF.FLOOR_Z (normal +Z)
    if (!customShape) {
      const floorCenter = builder.addVertex(0, 0, GF.FLOOR_Z);
      for (let i = 0; i < N; i++) {
        const j = (i + 1) % N;
        builder.addTri(floorCenter, rings[7][i], rings[7][j]);
      }
    } else {
      triangulateSimplePolygonCCW(capPts, rings[7], builder);
    }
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

  // --- OPTIONAL INTERIOR FEATURES (suppressed for solid-deck custom cutout bins) ---
  const activeStyle = labelStyle ?? DEFAULT_LABEL_STYLE;
  const trimmedLabel = (bin.labelText ?? '').trim();
  let labelShelfSuppressed = hasCutouts ? Boolean(bin.labelShelf) : false;
  let bestLabelDeck: (LabelShelfDeckBounds & { fixedCoord: number }) | null = null;

  if (!hasCutouts) {
  const innerX = outerX - 2 * wallT;
  const innerY = outerY - 2 * wallT;
  const innerHx = innerX / 2;
  const innerHy = innerY / 2;
  const embed = 0.25;
  const maxInteriorTop = Math.max(GF.FLOOR_Z + 4.0, bodyHeight - GF.DIVIDER_TOP_CLEARANCE);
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

  // Helper to evaluate rim height along a matching wall run at a given coordinate,
  // optionally matching a specific outer wall coordinate (for stepped L/T/U shapes).
  const rimHeightOnWall = (wall: WallDir, coord: number, expectedWallOuter?: number): number => {
    if (!isWallNotched(wall, bin.notches)) return bodyHeight;
    const wSign = wall === 'north' || wall === 'east' ? 1 : -1;
    let minRim = bodyHeight;
    for (const seg of straightRunsInfo) {
      if (seg.wall !== wall) continue;
      if (expectedWallOuter !== undefined && Math.abs(wSign * seg.fixedCoord - expectedWallOuter) > 4.0) {
        continue;
      }
      if (coord >= seg.startCoord - 0.5 && coord <= seg.endCoord + 0.5) {
        const mid = (seg.startCoord + seg.endCoord) / 2;
        const r = evaluateNotchProfile(coord - mid, seg.straightLen, bodyHeight, true, bin.stackable).zRim;
        if (r < minRim) minRim = r;
      }
    }
    return minRim;
  };

  // 1. Label Shelf (single chosen wall segment, or best short-side segment when auto)
  // Built first so dividers and floor scoop respect its exact 3D envelope with zero collisions.
  const wantRecessedPocket = activeStyle.mode === 'recessed' && trimmedLabel.length > 0;
  const resolvedLabelSeg = resolveLabelShelfSegment(bin);
  const labelWall = resolvedLabelSeg ? resolvedLabelSeg.wall : getLabelShelfWall(bin);
  const isVerticalLabelWall = labelWall === 'east' || labelWall === 'west';
  const wallSign: 1 | -1 = labelWall === 'north' || labelWall === 'east' ? 1 : -1;
  const matchedSeg = resolvedLabelSeg
    ? straightRunsInfo.find((s) => s.key === resolvedLabelSeg.key)
    : straightRunsInfo.find((s) => s.wall === labelWall);
  const targetRuns = matchedSeg ? [matchedSeg] : [];
  const hasActiveLabelWallNotch =
    Boolean(matchedSeg) &&
    isWallNotched(labelWall, bin.notches) &&
    matchedSeg!.straightLen >= MIN_NOTCH_STRAIGHT_LEN;
  const labelHeightTooLow = bodyHeight - GF.FLOOR_Z <= 12;
  labelShelfSuppressed = bin.labelShelf && (hasActiveLabelWallNotch || labelHeightTooLow);

  interface ShelfEnvelope {
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    zUnderShelf: number;
    wall: WallDir;
    runKey: string;
    evalUndersideZ: (u: number, d: number) => number;
    sampleDepthStops: (u: number) => number[];
    sampleAlongStops: () => number[];
  }
  let shelfEnvelope: ShelfEnvelope | null = null;

  if (bin.labelShelf && !labelShelfSuppressed && targetRuns.length > 0) {
    const lipInnerOverhang = bin.stackable ? GF.LIP_SHELF_INSET - wallT : 0;

    // Pre-compute eligible shelf run dimensions (always full width)
    const runMeta = targetRuns.map((seg) => {
      if (seg.endCoord - seg.startCoord < 8.0) return null;
      const wallOuter = wallSign * seg.fixedCoord;
      const wallInner = wallOuter - wallSign * wallT;
      const zTop = bodyHeight;
      const shelfT = GF.LABEL_SHELF_THICKNESS; // 1.6 mm
      const lipR = shelfT * 0.5; // 0.8 mm smooth semicircular bullnose lip
      const zFrontBot = zTop - shelfT;
      const maxCoveDrop = Math.max(3.0, zFrontBot - (GF.FLOOR_Z + 1.5));
      const maxDepthForAngle = maxCoveDrop / 1.48 + lipR;
      const baseDepth = Math.min(
        GF.LABEL_SHELF_DEPTH,
        (GF.PITCH - GF.CLEARANCE_XY - 2 * wallT) * 0.34,
        maxDepthForAngle,
      );
      if (baseDepth < 4.0) return null;

      const maxFlareDepth = Math.min(2.2, baseDepth * 0.2);
      const depthProbe = wallInner - wallSign * (baseDepth + maxFlareDepth);
      const startWall: WallDir = isVerticalLabelWall ? 'south' : 'west';
      const endWall: WallDir = isVerticalLabelWall ? 'north' : 'east';
      const startWallOuter = seg.startCoord - R_OUT;
      const endWallOuter = seg.endCoord + R_OUT;
      // Adjacent corner is safe to attach wall-to-wall if un-notched at the shelf's inner corner
      const startSafe =
        !isWallNotched(startWall, bin.notches) ||
        rimHeightOnWall(startWall, depthProbe, startWallOuter) >= zTop - 0.15;
      const endSafe =
        !isWallNotched(endWall, bin.notches) ||
        rimHeightOnWall(endWall, depthProbe, endWallOuter) >= zTop - 0.15;

      const touchStart = seg.leftConvex && startSafe;
      const touchEnd = seg.rightConvex && endSafe;

      const uLo = touchStart ? seg.startCoord - rEmbed : seg.startCoord + 1.2;
      const uHi = touchEnd ? seg.endCoord + rEmbed : seg.endCoord - 1.2;
      const span = uHi - uLo;
      if (span < 8.0) return null;

      const wingLen = seg.straightLen <= 40.0 ? Math.min(2.8, span * 0.12) : Math.min(8.0, span * 0.26);
      const usableLo = touchStart ? seg.startCoord + 1.6 : uLo + wingLen + 0.5;
      const usableHi = touchEnd ? seg.endCoord - 1.6 : uHi - wingLen - 0.5;
      const usableW = usableHi - usableLo;

      return {
        seg,
        wallInner,
        zTop,
        lipR,
        zFrontBot,
        maxCoveDrop,
        baseDepth,
        maxFlareDepth,
        touchStart,
        touchEnd,
        uLo,
        uHi,
        span,
        wingLen,
        usableLo,
        usableHi,
        usableW,
      };
    });

    let primaryLabelRunIdx = -1;
    let bestRunW = -1;
    runMeta.forEach((m, idx) => {
      if (!m || m.usableW < 6.0) return;
      if (
        primaryLabelRunIdx === -1 ||
        m.usableW > bestRunW + 0.1 ||
        (Math.abs(m.usableW - bestRunW) <= 0.1 && m.seg.fixedCoord > runMeta[primaryLabelRunIdx]!.seg.fixedCoord)
      ) {
        primaryLabelRunIdx = idx;
        bestRunW = m.usableW;
      }
    });

    runMeta.forEach((m, sIdx) => {
      if (!m) return;
      const {
        seg,
        wallInner,
        zTop,
        lipR,
        zFrontBot,
        maxCoveDrop,
        baseDepth,
        maxFlareDepth,
        touchStart,
        touchEnd,
        uLo,
        uHi,
        wingLen,
        usableLo,
        usableHi,
        usableW,
      } = m;

      const cornerSegs = 6;
      const flareLen = Math.min(6.5, (seg.endCoord - seg.startCoord) * 0.24);
      const flareSegs = 6;
      const wingSegs = 8;

      // Single source of truth for the shelf cross-section at any station `u` along the wall
      const evalShelfSection = (u: number) => {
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

        const q0: [number, number] = [dLipCenter, zFrontBot];
        const q1: [number, number] = [dLipCenter + wallSign * ddCove * 0.45, zFrontBot - drop * 0.33];
        const q2: [number, number] = [dWallCurve, zFrontBot - drop * 0.73];
        const q3: [number, number] = [dWallCurve, zBackBot];

        return { dBack, dWallCurve, dTip, dLipCenter, ddCove, drop, zBackBot, q0, q1, q2, q3 };
      };

      const evalUndersideZ = (u: number, d: number): number => {
        if (u < uLo || u > uHi) return Infinity;
        const sec = evalShelfSection(u);
        const s = wallSign * (d - sec.dTip);
        if (s <= 0) return Infinity;
        if (s < lipR) {
          const dx = lipR - s;
          return zTop - lipR - Math.sqrt(Math.max(0, lipR * lipR - dx * dx));
        }
        const sFromWall = wallSign * (sec.dWallCurve - d);
        if (sFromWall <= 0) return sec.zBackBot;
        let tLo = 0;
        let tHi = 1;
        for (let iter = 0; iter < 24; iter++) {
          const tMid = (tLo + tHi) * 0.5;
          const dMid = evalCubicBezier2D(sec.q0, sec.q1, sec.q2, sec.q3, tMid)[0];
          if (wallSign * (d - dMid) >= 0) {
            tLo = tMid;
          } else {
            tHi = tMid;
          }
        }
        return evalCubicBezier2D(sec.q0, sec.q1, sec.q2, sec.q3, (tLo + tHi) * 0.5)[1];
      };

      const sampleDepthStops = (u: number): number[] => {
        if (u < uLo || u > uHi) return [];
        const sec = evalShelfSection(u);
        const stops: number[] = [
          sec.dTip,
          sec.dTip + wallSign * lipR * 0.35,
          sec.dTip + wallSign * lipR * 0.7,
          sec.dLipCenter,
        ];
        const coveSamples = 14;
        for (let k = 1; k < coveSamples; k++) {
          stops.push(evalCubicBezier2D(sec.q0, sec.q1, sec.q2, sec.q3, k / coveSamples)[0]);
        }
        stops.push(sec.dWallCurve);
        return stops;
      };

      const sampleAlongStops = (): number[] => {
        const stops: number[] = [uLo - 0.04, uLo, uHi, uHi + 0.04];
        if (touchStart) {
          stops.push(seg.startCoord);
          for (let k = 1; k <= 6; k++) stops.push(seg.startCoord + (flareLen * k) / 6);
        } else {
          for (let k = 1; k <= 6; k++) stops.push(uLo + (wingLen * k) / 6);
        }
        if (touchEnd) {
          stops.push(seg.endCoord);
          for (let k = 1; k <= 6; k++) stops.push(seg.endCoord - (flareLen * k) / 6);
        } else {
          for (let k = 1; k <= 6; k++) stops.push(uHi - (wingLen * k) / 6);
        }
        return stops;
      };

      // Optional recessed well carved directly into the flush shelf for non-AMS tactile printing
      const pocketDepth = GF.LABEL_POCKET_DEPTH; // 0.55 mm
      const pocketBevel = 0.25;
      const pocketWallInset = lipInnerOverhang + 0.30;
      const pocketFrontRim = 0.65;
      const dPocketBack = wallInner - wallSign * pocketWallInset;
      const dPocketBackIn = dPocketBack - wallSign * pocketBevel;
      const dPocketFront = wallInner - wallSign * (baseDepth - lipR - pocketFrontRim);
      const dPocketFrontIn = dPocketFront + wallSign * pocketBevel;
      const pocketFloorDepth = wallSign * (dPocketBackIn - dPocketFrontIn);

      const uPocketLo = Math.max(uLo + 1.0, usableLo - 0.2);
      const uPocketHi = Math.min(uHi - 1.0, usableHi + 0.2);
      const hasPocket =
        wantRecessedPocket &&
        sIdx === primaryLabelRunIdx &&
        usableW >= 6.0 &&
        pocketFloorDepth >= 3.6 &&
        uPocketHi - uPocketLo >= 5.0;

      // Exposed flat deck bounds for label placement (centered inside pocket when recessed, or exposed flat deck when flush)
      const textWallEdge = hasPocket
        ? dPocketBackIn - wallSign * 0.2
        : wallInner - wallSign * (lipInnerOverhang + 0.45);
      const textFrontEdge = hasPocket
        ? dPocketFrontIn + wallSign * 0.2
        : wallInner - wallSign * (baseDepth - lipR - 0.35);
      const flatMin = Math.min(textWallEdge, textFrontEdge);
      const flatMax = Math.max(textWallEdge, textFrontEdge);
      const flatDepth = flatMax - flatMin;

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
        rawU.push(
          uPocketLo - pocketBevel,
          uPocketLo,
          (uPocketLo + uPocketHi) / 2,
          uPocketHi,
          uPocketHi + pocketBevel,
        );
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
      let minZBackBot = zFrontBot;

      const profiles = us.map((u) => {
        const {
          dBack,
          dLipCenter,
          zBackBot,
          q0,
          q1,
          q2,
          q3,
        } = evalShelfSection(u);
        if (zBackBot < minZBackBot) minZBackBot = zBackBot;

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
          const fitsFullPocket = rawT1 > 0.03 && rawT4 < 0.985 && rawT3 - rawT2 > 0.08;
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

      // Record exact 3D envelope + underside evaluator so dividers contour cleanly against the shelf with zero gap
      const shelfDepthMax = baseDepth + (touchStart || touchEnd ? maxFlareDepth : 0) + 0.4;
      const dNearWall = wallInner + wallSign * embed;
      const dFrontEdge = wallInner - wallSign * shelfDepthMax;
      const dMin = Math.min(dNearWall, dFrontEdge);
      const dMax = Math.max(dNearWall, dFrontEdge);
      const uMin = Math.min(uLo, uHi) - 0.3;
      const uMax = Math.max(uLo, uHi) + 0.3;
      shelfEnvelope = {
        x0: isVerticalLabelWall ? dMin : uMin,
        x1: isVerticalLabelWall ? dMax : uMax,
        y0: isVerticalLabelWall ? uMin : dMin,
        y1: isVerticalLabelWall ? uMax : dMax,
        zUnderShelf: minZBackBot - 0.4,
        wall: labelWall,
        runKey: seg.key,
        evalUndersideZ,
        sampleDepthStops,
        sampleAlongStops,
      };

      if (sIdx === primaryLabelRunIdx && usableW >= 6.0 && flatDepth >= 3.4) {
        bestLabelDeck = {
          usableXLo: usableLo,
          usableXHi: usableHi,
          flatYMin: flatMin,
          flatYMax: flatMax,
          zTop: hasPocket ? zTop - pocketDepth : zTop,
          wall: labelWall,
          hasPocket,
          fixedCoord: seg.fixedCoord,
        };
      }
    });
  }

  // 2. Interior Grid Dividers (seam-safe, concave-corner-safe, per-span rim heights, contoured flush against label shelf)
  const divsX = Math.max(1, Math.min(6, Math.round(bin.dividersX)));
  const divsY = Math.max(1, Math.min(6, Math.round(bin.dividersY)));
  const divHalfT = GF.DIVIDER_THICKNESS / 2;
  const zDivBot = GF.FLOOR_Z - embed;
  const shelfEmbed = 0.2;

  const buildCleanStations = (lo: number, hi: number, candidates: number[]): number[] => {
    const interior = candidates
      .filter((v) => v > lo + 0.03 && v < hi - 0.03)
      .sort((a, b) => a - b);
    const out: number[] = [lo];
    for (const v of interior) {
      if (v - out[out.length - 1] > 0.025) {
        out.push(v);
      }
    }
    out.push(hi);
    return out;
  };

  const emitDividerWithShelfStep = (
    baseName: string,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    fullTop: number,
    isAlongY: boolean,
  ): void => {
    const se = shelfEnvelope;
    const overlapsShelf =
      se !== null && x1 > se.x0 && x0 < se.x1 && y1 > se.y0 && y0 < se.y1 && fullTop > se.zUnderShelf;

    if (!overlapsShelf || !se) {
      builder.beginComponent(baseName);
      builder.addBox(x0, y0, zDivBot, x1, y1, fullTop);
      builder.endComponent();
      return;
    }

    const shelfIsVertical = se.wall === 'east' || se.wall === 'west';
    const isPerpendicular = isAlongY !== shelfIsVertical;
    const zTopAt = (u: number, d: number): number =>
      Math.max(zDivBot + 0.5, Math.min(fullTop, se.evalUndersideZ(u, d) + shelfEmbed));

    if (isAlongY) {
      const candidates = isPerpendicular
        ? [
            ...se.sampleDepthStops(x0),
            ...se.sampleDepthStops((x0 + x1) * 0.5),
            ...se.sampleDepthStops(x1),
          ]
        : se.sampleAlongStops();
      const ys = buildCleanStations(y0, y1, candidates);
      let hasContour = false;
      const slices = ys.map((y) => {
        const zL = isPerpendicular ? zTopAt(x0, y) : zTopAt(y, x0);
        const zR = isPerpendicular ? zTopAt(x1, y) : zTopAt(y, x1);
        if (zL < fullTop - 1e-4 || zR < fullTop - 1e-4) hasContour = true;
        return {
          y,
          profileXZ: [
            [x0, zDivBot],
            [x1, zDivBot],
            [x1, zR],
            [x0, zL],
          ] as Array<[number, number]>,
        };
      });
      builder.beginComponent(baseName);
      if (hasContour) {
        builder.addLoftedXZ(slices);
      } else {
        builder.addBox(x0, y0, zDivBot, x1, y1, fullTop);
      }
      builder.endComponent();
    } else {
      const candidates = isPerpendicular
        ? [
            ...se.sampleDepthStops(y0),
            ...se.sampleDepthStops((y0 + y1) * 0.5),
            ...se.sampleDepthStops(y1),
          ]
        : se.sampleAlongStops();
      const xs = buildCleanStations(x0, x1, candidates);
      let hasContour = false;
      const slices = xs.map((x) => {
        const zL = isPerpendicular ? zTopAt(y0, x) : zTopAt(x, y0);
        const zR = isPerpendicular ? zTopAt(y1, x) : zTopAt(x, y1);
        if (zL < fullTop - 1e-4 || zR < fullTop - 1e-4) hasContour = true;
        return {
          x,
          profileYZ: [
            [y0, zDivBot],
            [y1, zDivBot],
            [y1, zR],
            [y0, zL],
          ] as Array<[number, number]>,
        };
      });
      builder.beginComponent(baseName);
      if (hasContour) {
        builder.addLoftedYZ(slices);
      } else {
        builder.addBox(x0, y0, zDivBot, x1, y1, fullTop);
      }
      builder.endComponent();
    }
  };

  if (divsX > 1) {
    for (let d = 1; d < divsX; d++) {
      const dx = -innerHx + (innerX * d) / divsX;
      const xLoDiv = dx - divHalfT;
      const xHiDiv = dx + divHalfT;
      const gxL = Math.floor(xLoDiv / GF.PITCH + gridX / 2);
      const gxR = Math.floor(xHiDiv / GF.PITCH + gridX / 2);
      if (gxL < 0 || gxR >= gridX) continue;

      const spans: Array<[number, number]> = [];
      let spanStart: number | null = null;
      let spanEnd: number | null = null;

      for (let gy = 0; gy < gridY; gy++) {
        let allOccupied = true;
        for (let gx = gxL; gx <= gxR; gx++) {
          if (!hasCell(gx, gy)) {
            allOccupied = false;
            break;
          }
        }
        const clearsLeftWall =
          hasCell(gxL - 1, gy) || xLoDiv >= gridXMm(gxL) + c + wallT + 0.6;
        const clearsRightWall =
          hasCell(gxR + 1, gy) || xHiDiv <= gridXMm(gxR + 1) - (c + wallT + 0.6);
        const insideX = allOccupied && clearsLeftWall && clearsRightWall;

        if (insideX) {
          let openBelow = true;
          let openAbove = true;
          for (let gx = gxL; gx <= gxR; gx++) {
            if (!hasCell(gx, gy - 1)) openBelow = false;
            if (!hasCell(gx, gy + 1)) openAbove = false;
          }
          // Concave corner guards: don't extend into a diagonal exterior wall fillet
          if (openBelow) {
            if (xLoDiv < gridXMm(gxL) + c + wallT + 0.6 && !hasCell(gxL - 1, gy - 1)) openBelow = false;
            if (xHiDiv > gridXMm(gxR + 1) - (c + wallT + 0.6) && !hasCell(gxR + 1, gy - 1)) openBelow = false;
          }
          if (openAbove) {
            if (xLoDiv < gridXMm(gxL) + c + wallT + 0.6 && !hasCell(gxL - 1, gy + 1)) openAbove = false;
            if (xHiDiv > gridXMm(gxR + 1) - (c + wallT + 0.6) && !hasCell(gxR + 1, gy + 1)) openAbove = false;
          }

          const yLo = openBelow ? gridYMm(gy) : gridYMm(gy) + c + wallT - embed;
          const yHi = openAbove ? gridYMm(gy + 1) : gridYMm(gy + 1) - c - wallT + embed;

          if (spanStart === null) {
            spanStart = yLo;
            spanEnd = yHi;
          } else if (openBelow) {
            spanEnd = yHi;
          } else {
            spans.push([spanStart, spanEnd!]);
            spanStart = yLo;
            spanEnd = yHi;
          }
          if (!openAbove && spanStart !== null && spanEnd !== null) {
            spans.push([spanStart, spanEnd]);
            spanStart = null;
            spanEnd = null;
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

      spans.forEach(([y0, y1], sIdx) => {
        if (y1 - y0 < 6.0) return;
        const southRim = rimHeightOnWall('south', dx, y0 - wallT + embed);
        const northRim = rimHeightOnWall('north', dx, y1 + wallT - embed);
        const divTop = Math.max(GF.FLOOR_Z + 3.0, Math.min(maxInteriorTop, southRim - 0.8, northRim - 0.8));
        emitDividerWithShelfStep(`divider_x_${d}_${sIdx}`, xLoDiv, y0, xHiDiv, y1, divTop, true);
      });
    }
  }

  if (divsY > 1) {
    for (let d = 1; d < divsY; d++) {
      const dy = -innerHy + (innerY * d) / divsY;
      const yLoDiv = dy - divHalfT;
      const yHiDiv = dy + divHalfT;
      const gyL = Math.floor(yLoDiv / GF.PITCH + gridY / 2);
      const gyR = Math.floor(yHiDiv / GF.PITCH + gridY / 2);
      if (gyL < 0 || gyR >= gridY) continue;

      const spans: Array<[number, number]> = [];
      let spanStart: number | null = null;
      let spanEnd: number | null = null;

      for (let gx = 0; gx < gridX; gx++) {
        let allOccupied = true;
        for (let gy = gyL; gy <= gyR; gy++) {
          if (!hasCell(gx, gy)) {
            allOccupied = false;
            break;
          }
        }
        const clearsBotWall =
          hasCell(gx, gyL - 1) || yLoDiv >= gridYMm(gyL) + c + wallT + 0.6;
        const clearsTopWall =
          hasCell(gx, gyR + 1) || yHiDiv <= gridYMm(gyR + 1) - (c + wallT + 0.6);
        const insideY = allOccupied && clearsBotWall && clearsTopWall;

        if (insideY) {
          let openLeft = true;
          let openRight = true;
          for (let gy = gyL; gy <= gyR; gy++) {
            if (!hasCell(gx - 1, gy)) openLeft = false;
            if (!hasCell(gx + 1, gy)) openRight = false;
          }
          if (openLeft) {
            if (yLoDiv < gridYMm(gyL) + c + wallT + 0.6 && !hasCell(gx - 1, gyL - 1)) openLeft = false;
            if (yHiDiv > gridYMm(gyR + 1) - (c + wallT + 0.6) && !hasCell(gx - 1, gyR + 1)) openLeft = false;
          }
          if (openRight) {
            if (yLoDiv < gridYMm(gyL) + c + wallT + 0.6 && !hasCell(gx + 1, gyL - 1)) openRight = false;
            if (yHiDiv > gridYMm(gyR + 1) - (c + wallT + 0.6) && !hasCell(gx + 1, gyR + 1)) openRight = false;
          }

          const xLo = openLeft ? gridXMm(gx) : gridXMm(gx) + c + wallT - embed;
          const xHi = openRight ? gridXMm(gx + 1) : gridXMm(gx + 1) - c - wallT + embed;

          if (spanStart === null) {
            spanStart = xLo;
            spanEnd = xHi;
          } else if (openLeft) {
            spanEnd = xHi;
          } else {
            spans.push([spanStart, spanEnd!]);
            spanStart = xLo;
            spanEnd = xHi;
          }
          if (!openRight && spanStart !== null && spanEnd !== null) {
            spans.push([spanStart, spanEnd]);
            spanStart = null;
            spanEnd = null;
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

      spans.forEach(([x0, x1], sIdx) => {
        if (x1 - x0 < 6.0) return;
        const westRim = rimHeightOnWall('west', dy, x0 - wallT + embed);
        const eastRim = rimHeightOnWall('east', dy, x1 + wallT - embed);
        const divTop = Math.max(GF.FLOOR_Z + 3.0, Math.min(maxInteriorTop, eastRim - 0.8, westRim - 0.8));
        emitDividerWithShelfStep(`divider_y_${d}_${sIdx}`, x0, yLoDiv, x1, yHiDiv, divTop, false);
      });
    }
  }

  // 3. Multi-wall Floor Scoops (clean circular quarter-fillet with smooth G1 corner blends across adjoining walls)
  const activeScoopSides: NotchSides = !bin.floorScoop
    ? { north: false, south: false, east: false, west: false }
    : bin.floorScoopSides &&
        (bin.floorScoopSides.north ||
          bin.floorScoopSides.south ||
          bin.floorScoopSides.east ||
          bin.floorScoopSides.west)
      ? bin.floorScoopSides
      : { north: false, south: true, east: false, west: false };
  const scoopWalls = (['south', 'north', 'east', 'west'] as const).filter((w) => activeScoopSides[w]);

  if (scoopWalls.length > 0 && bodyHeight - GF.FLOOR_Z > 5.5) {
    const fullSpan = bin.floorScoopFull !== false;
    const availH = bodyHeight - GF.FLOOR_Z;
    const requestedR =
      typeof bin.floorScoopRadius === 'number' && Number.isFinite(bin.floorScoopRadius)
        ? Math.max(4, Math.min(18, bin.floorScoopRadius))
        : 12;
    const innerCellSpan = GF.PITCH - GF.CLEARANCE_XY - 2 * wallT;
    const maxByDepthY = Math.min(18, innerCellSpan * (activeScoopSides.north && activeScoopSides.south ? 0.44 : 0.47));
    const maxByDepthX = Math.min(18, innerCellSpan * (activeScoopSides.east && activeScoopSides.west ? 0.44 : 0.47));

    interface RunScoopSpec {
      rIdx: number;
      wall: WallDir;
      scoopR: number;
      gridLen: number;
      innerLen: number;
      prevConvex: boolean;
      nextConvex: boolean;
      sx0: number;
      sy0: number;
      dx: number;
      dy: number;
      inX: number;
      inY: number;
    }

    const runSpecs: Array<RunScoopSpec | null> = runs.map((run, rIdx) => {
      const wall = run.wall;
      if (!activeScoopSides[wall]) return null;
      const seg = straightRunsInfo[rIdx];
      if (!seg || seg.endCoord - seg.startCoord < 6.0) return null;

      const isVerticalWall = wall === 'east' || wall === 'west';
      const wSign: 1 | -1 = wall === 'north' || wall === 'east' ? 1 : -1;
      const maxByDepth = isVerticalWall ? maxByDepthX : maxByDepthY;
      const wallOuter = wSign * seg.fixedCoord;

      // Respect bin height, any finger notch on this wall, and any label shelf on this segment
      let maxRByHeight = availH - 2.0;
      if (bin.notches[wall]) {
        const midRim = rimHeightOnWall(wall, (seg.startCoord + seg.endCoord) / 2, wallOuter);
        maxRByHeight = Math.min(maxRByHeight, midRim - GF.FLOOR_Z - 2.2);
      }
      const activeShelfEnv = shelfEnvelope as ShelfEnvelope | null;
      if (activeShelfEnv && activeShelfEnv.wall === wall && activeShelfEnv.runKey === seg.key) {
        maxRByHeight = Math.min(maxRByHeight, activeShelfEnv.zUnderShelf - GF.FLOOR_Z - 0.8);
      }
      const scoopR = Math.min(requestedR, maxByDepth, maxRByHeight);
      if (scoopR < 3.0) return null;

      const prevConvex = isCornerConvex((rIdx - 1 + numRuns) % numRuns);
      const nextConvex = isCornerConvex(rIdx);
      const sx0 = gridXMm(run.startGridV[0]);
      const sy0 = gridYMm(run.startGridV[1]);
      const ex0 = gridXMm(run.endGridV[0]);
      const ey0 = gridYMm(run.endGridV[1]);
      const gridLen = Math.hypot(ex0 - sx0, ey0 - sy0);
      const startInset = prevConvex ? c + wallT : wallT - c;
      const endInset = nextConvex ? c + wallT : wallT - c;
      const innerLen = gridLen - startInset - endInset;
      if (innerLen < 6.0) return null;

      return {
        rIdx,
        wall,
        scoopR,
        gridLen,
        innerLen,
        prevConvex,
        nextConvex,
        sx0,
        sy0,
        dx: run.dir[0],
        dy: run.dir[1],
        inX: -run.norm[0],
        inY: -run.norm[1],
      };
    });

    // Identify every convex corner where two adjoining wall-to-wall scoops meet
    const cornerBlend: boolean[] = runSpecs.map((specA, rIdx) => {
      if (!fullSpan || !specA) return false;
      const specB = runSpecs[(rIdx + 1) % numRuns];
      return specB !== null && isCornerConvex(rIdx);
    });

    const cornerFloorR: number[] = cornerBlend.map((blends, rIdx) => {
      if (!blends) return 0;
      const specA = runSpecs[rIdx]!;
      const nextIdx = (rIdx + 1) % numRuns;
      const specB = runSpecs[nextIdx]!;
      const otherBlendA = cornerBlend[(rIdx - 1 + numRuns) % numRuns];
      const otherBlendB = cornerBlend[nextIdx];
      const availA = otherBlendA
        ? specA.innerLen * 0.5 - specB.scoopR
        : specA.innerLen - specB.scoopR - (specA.prevConvex ? rInner + 2.0 : 8.5);
      const availB = otherBlendB
        ? specB.innerLen * 0.5 - specA.scoopR
        : specB.innerLen - specA.scoopR - (specB.nextConvex ? rInner + 2.0 : 8.5);
      return Math.max(
        0.8,
        Math.min(0.6 * Math.min(specA.scoopR, specB.scoopR), 0.85 * availA, 0.85 * availB),
      );
    });

    const curveSegs = 20;
    const zBot = GF.FLOOR_Z - embed;
    const cornerSegs = 8;
    const shoulderSegs = 8;

    const buildSliceFromFloorWall = (
      pFloor: [number, number],
      pWall: [number, number],
      pBack: [number, number],
      localR: number,
    ): Array<[number, number, number]> => {
      const dx = pWall[0] - pFloor[0];
      const dy = pWall[1] - pFloor[1];
      const span = Math.max(0.5, Math.hypot(dx, dy));
      const hx = dx / span;
      const hy = dy / span;
      const sBack = Math.max(span + 0.02, (pBack[0] - pFloor[0]) * hx + (pBack[1] - pFloor[1]) * hy);

      const runoutLen = Math.min(0.4, localR * 0.15);
      const runoutDip = Math.min(0.08, localR * 0.04, embed * 0.35);
      const sFrontRunout = -runoutLen;
      const zFloorRunout = GF.FLOOR_Z - runoutDip;
      const zCenter = GF.FLOOR_Z + localR;
      const zTopRunout = zCenter + runoutLen;
      const sWallRunout = span + Math.min(runoutDip, (sBack - span) * 0.5);

      const pt = (s: number, z: number): [number, number, number] => [
        pFloor[0] + hx * s,
        pFloor[1] + hy * s,
        z,
      ];

      const out: Array<[number, number, number]> = [
        pt(sBack, zBot),
        pt(sFrontRunout, zBot),
        pt(sFrontRunout, zFloorRunout),
      ];
      for (let k = 0; k <= curveSegs; k++) {
        const theta = (Math.PI / 2) * (k / curveSegs);
        out.push(pt(span * Math.sin(theta), zCenter - localR * Math.cos(theta)));
      }
      out.push(pt(sWallRunout, zTopRunout));
      out.push(pt(sBack, zTopRunout));
      return out;
    };

    interface ScoopSliceEntry {
      pFloor: [number, number];
      pWall: [number, number];
      pBack: [number, number];
      localR: number;
    }

    const buildRunEntries = (rIdx: number): ScoopSliceEntry[] => {
      const spec = runSpecs[rIdx]!;
      const prevIdx = (rIdx - 1 + numRuns) % numRuns;
      const nextIdx = (rIdx + 1) % numRuns;
      const startBlend = cornerBlend[prevIdx];
      const endBlend = cornerBlend[rIdx];
      const touchStart = fullSpan && spec.prevConvex && !startBlend;
      const touchEnd = fullSpan && spec.nextConvex && !endBlend;

      const sWallCornerStart = spec.prevConvex ? c + R_OUT : R_IN - c;
      const sWallCornerEnd = spec.gridLen - (spec.nextConvex ? c + R_OUT : R_IN - c);

      const sLo = startBlend
        ? c + wallT + runSpecs[prevIdx]!.scoopR + cornerFloorR[prevIdx]
        : touchStart
          ? sWallCornerStart - rEmbed
          : sWallCornerStart + (spec.prevConvex ? 1.5 : 0.4);
      const sHi = endBlend
        ? spec.gridLen - (c + wallT) - (runSpecs[nextIdx]!.scoopR + cornerFloorR[rIdx])
        : touchEnd
          ? sWallCornerEnd + rEmbed
          : sWallCornerEnd - (spec.nextConvex ? 1.5 : 0.4);

      const span = sHi - sLo;
      if (span < 0.2 && !startBlend && !endBlend) return [];

      const shoulderLen = Math.min(8.5, Math.max(0.5, span) * 0.26);
      const rawS: number[] = [sLo, sHi];

      if (touchStart) {
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (1 - i / cornerSegs);
          rawS.push(sWallCornerStart - rEmbed * Math.sin(theta));
        }
      } else if (!startBlend) {
        for (let i = 0; i <= shoulderSegs; i++) {
          rawS.push(sLo + (shoulderLen * i) / shoulderSegs);
        }
      }

      if (touchEnd) {
        for (let i = 0; i <= cornerSegs; i++) {
          const theta = (Math.PI / 2) * (i / cornerSegs);
          rawS.push(sWallCornerEnd + rEmbed * Math.sin(theta));
        }
      } else if (!endBlend) {
        for (let i = 0; i <= shoulderSegs; i++) {
          rawS.push(sHi - shoulderLen + (shoulderLen * i) / shoulderSegs);
        }
      }

      const ss = dedupeSortedX(rawS.filter((v) => v >= sLo - 1e-4 && v <= sHi + 1e-4));
      if (ss.length === 0 || ss[ss.length - 1] < sHi - 1e-4) {
        if (sHi > sLo + 0.02) ss.push(sHi);
      }

      const wOffset = c + wallT;
      return ss.map((s) => {
        const wx = spec.sx0 + spec.dx * s + spec.inX * wOffset;
        const wy = spec.sy0 + spec.dy * s + spec.inY * wOffset;

        let backShift = -wallEmbed;
        let wallShift = 0;
        if (touchStart && s < sWallCornerStart) {
          const du = Math.min(rEmbed, sWallCornerStart - s);
          backShift = rInner - Math.sqrt(Math.max(0, rEmbed * rEmbed - du * du));
          wallShift = Math.max(0, backShift + 0.02);
        } else if (touchEnd && s > sWallCornerEnd) {
          const du = Math.min(rEmbed, s - sWallCornerEnd);
          backShift = rInner - Math.sqrt(Math.max(0, rEmbed * rEmbed - du * du));
          wallShift = Math.max(0, backShift + 0.02);
        }

        let scale = 1.0;
        if (!startBlend && !touchStart && s < sLo + shoulderLen) {
          const frac = Math.max(0, Math.min(1, (s - sLo) / shoulderLen));
          scale = Math.min(scale, 0.04 + 0.96 * (0.5 - 0.5 * Math.cos(Math.PI * frac)));
        }
        if (!endBlend && !touchEnd && s > sHi - shoulderLen) {
          const frac = Math.max(0, Math.min(1, (sHi - s) / shoulderLen));
          scale = Math.min(scale, 0.04 + 0.96 * (0.5 - 0.5 * Math.cos(Math.PI * frac)));
        }

        const localR = Math.max(0.45, spec.scoopR * scale);
        const floorShift = Math.max(wallShift + 0.5, localR);

        return {
          pFloor: [wx + spec.inX * floorShift, wy + spec.inY * floorShift],
          pWall: [wx + spec.inX * wallShift, wy + spec.inY * wallShift],
          pBack: [wx + spec.inX * backShift, wy + spec.inY * backShift],
          localR,
        };
      });
    };

    const buildCornerEntries = (rIdx: number): ScoopSliceEntry[] => {
      const specA = runSpecs[rIdx]!;
      const nextIdx = (rIdx + 1) % numRuns;
      const specB = runSpecs[nextIdx]!;
      const rFloor = cornerFloorR[rIdx];

      const uCut = specB.scoopR + rFloor;
      const vCut = specA.scoopR + rFloor;

      // Local corner frame anchored at virtual sharp inner corner C_in
      const endGv = runs[rIdx].endGridV;
      const cInX = gridXMm(endGv[0]) + (c + wallT) * (specA.inX + specB.inX);
      const cInY = gridYMm(endGv[1]) + (c + wallT) * (specA.inY + specB.inY);
      const ax = -specA.dx;
      const ay = -specA.dy;
      const bx = specB.dx;
      const by = specB.dy;

      const toWorld = (u: number, v: number): [number, number] => [
        cInX + u * ax + v * bx,
        cInY + u * ay + v * by,
      ];

      // G1 arc-length wall curve from (uCut, 0) -> (rInner, 0) -> rInner arc -> (0, rInner) -> (0, vCut)
      const len1 = Math.max(0, uCut - rInner);
      const lenArc = (Math.PI / 2) * rInner;
      const len2 = Math.max(0, vCut - rInner);
      const lenTotal = len1 + lenArc + len2;

      const rawT: number[] = [];
      const approachSegs = 6;
      const arcSegs = CORNER_SEGS * 2; // hits every bin_shell CORNER_SEGS angle cleanly at 7.5° steps
      const tArcStart = lenTotal > 1e-6 ? len1 / lenTotal : 0.45;
      const tArcEnd = lenTotal > 1e-6 ? (len1 + lenArc) / lenTotal : 0.55;

      for (let k = 1; k < approachSegs; k++) {
        rawT.push((tArcStart * k) / approachSegs);
      }
      for (let k = 0; k <= arcSegs; k++) {
        rawT.push(tArcStart + ((tArcEnd - tArcStart) * k) / arcSegs);
      }
      for (let k = 1; k < approachSegs; k++) {
        rawT.push(tArcEnd + ((1 - tArcEnd) * k) / approachSegs);
      }

      rawT.sort((a, b) => a - b);
      const ts: number[] = [];
      for (const tv of rawT) {
        if (tv > 1e-4 && tv < 1 - 1e-4 && (ts.length === 0 || tv - ts[ts.length - 1] > 1e-4)) {
          ts.push(tv);
        }
      }

      const out: ScoopSliceEntry[] = [];
      for (const t of ts) {
        const alpha = t * (Math.PI / 2);
        const uf = uCut - rFloor * Math.sin(alpha);
        const vf = vCut - rFloor * Math.cos(alpha);

        const sArc = t * lenTotal;
        let uw = 0;
        let vw = 0;
        if (sArc <= len1) {
          uw = uCut - sArc;
          vw = 0;
        } else if (sArc <= len1 + lenArc) {
          const beta = (sArc - len1) / Math.max(1e-6, rInner);
          uw = rInner * (1 - Math.sin(beta));
          vw = rInner * (1 - Math.cos(beta));
        } else {
          uw = 0;
          vw = rInner + (sArc - len1 - lenArc);
        }

        const pFloor = toWorld(uf, vf);
        const pWall = toWorld(uw, vw);
        const dx = pWall[0] - pFloor[0];
        const dy = pWall[1] - pFloor[1];
        const dLen = Math.hypot(dx, dy) || 1;
        const pBack: [number, number] = [
          pWall[0] + (dx / dLen) * wallEmbed,
          pWall[1] + (dy / dLen) * wallEmbed,
        ];
        const localR = specA.scoopR + (specB.scoopR - specA.scoopR) * smootherstep(t);

        out.push({ pFloor, pWall, pBack, localR });
      }
      return out;
    };

    const appendEntries = (dest: ScoopSliceEntry[], src: ScoopSliceEntry[]) => {
      for (const e of src) {
        const prev = dest[dest.length - 1];
        if (
          prev &&
          Math.hypot(e.pFloor[0] - prev.pFloor[0], e.pFloor[1] - prev.pFloor[1]) < 1e-3 &&
          Math.hypot(e.pWall[0] - prev.pWall[0], e.pWall[1] - prev.pWall[1]) < 1e-3
        ) {
          continue;
        }
        dest.push(e);
      }
    };

    let scoopCompIdx = 0;
    const isClosedRing = runSpecs.every((s) => s !== null) && cornerBlend.every(Boolean);

    if (isClosedRing && numRuns >= 3) {
      const entries: ScoopSliceEntry[] = [];
      for (let rIdx = 0; rIdx < numRuns; rIdx++) {
        appendEntries(entries, buildRunEntries(rIdx));
        appendEntries(entries, buildCornerEntries(rIdx));
      }
      const first = entries[0];
      const last = entries[entries.length - 1];
      if (
        first &&
        last &&
        Math.hypot(first.pFloor[0] - last.pFloor[0], first.pFloor[1] - last.pFloor[1]) < 1e-3 &&
        Math.hypot(first.pWall[0] - last.pWall[0], first.pWall[1] - last.pWall[1]) < 1e-3
      ) {
        entries.pop();
      }
      if (entries.length >= 3) {
        builder.beginComponent('floor_scoop');
        builder.addLoftedSlices3D(
          entries.map((e) => buildSliceFromFloorWall(e.pFloor, e.pWall, e.pBack, e.localR)),
          true,
        );
        builder.endComponent();
      }
    } else {
      const visited = new Array<boolean>(numRuns).fill(false);
      for (let rIdx = 0; rIdx < numRuns; rIdx++) {
        if (!runSpecs[rIdx] || visited[rIdx]) continue;
        const prevIdx = (rIdx - 1 + numRuns) % numRuns;
        if (cornerBlend[prevIdx]) continue;

        const entries: ScoopSliceEntry[] = [];
        let curr = rIdx;
        while (!visited[curr] && runSpecs[curr]) {
          visited[curr] = true;
          appendEntries(entries, buildRunEntries(curr));
          if (!cornerBlend[curr]) break;
          appendEntries(entries, buildCornerEntries(curr));
          curr = (curr + 1) % numRuns;
        }
        if (entries.length >= 2) {
          builder.beginComponent(scoopCompIdx === 0 ? 'floor_scoop' : `floor_scoop_${scoopCompIdx}`);
          builder.addLoftedSlices3D(
            entries.map((e) => buildSliceFromFloorWall(e.pFloor, e.pWall, e.pBack, e.localR)),
            false,
          );
          builder.endComponent();
          scoopCompIdx++;
        }
      }
    }
  }
  } // end if (!hasCutouts)

  let mesh = builder.build();

  // 4. Optional Uniform 3D Label Text (Flush AMS inlay or Recessed tactile relief)
  if (!hasCutouts && bestLabelDeck && trimmedLabel.length > 0) {
    const textMesh = generateLabelTextMesh(trimmedLabel, bestLabelDeck, activeStyle);
    if (textMesh) {
      mesh = mergeMeshes([mesh, textMesh]);
    }
  }

  // Compute accurate solid volume & filament weight estimate
  let vol6 = 0;
  let surfaceAreaMm2 = 0;
  const pos = mesh.positions;
  const idx = mesh.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const cIdx = idx[i + 2] * 3;
    const ax = pos[a];
    const ay = pos[a + 1];
    const az = pos[a + 2];
    const bx = pos[b];
    const by = pos[b + 1];
    const bz = pos[b + 2];
    const cx = pos[cIdx];
    const cy = pos[cIdx + 1];
    const cz = pos[cIdx + 2];
    vol6 +=
      ax * (by * cz - bz * cy) -
      ay * (bx * cz - bz * cx) +
      az * (bx * cy - by * cx);
    if (hasCutouts) {
      const ux = bx - ax;
      const uy = by - ay;
      const uz = bz - az;
      const vx = cx - ax;
      const vy = cy - ay;
      const vz = cz - az;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      surfaceAreaMm2 += 0.5 * Math.hypot(nx, ny, nz);
    }
  }
  const volumeCm3 = Math.max(0, vol6 / 6000);
  // Audit Fix P1-8: solid-deck cutout bins slice at ~15% infill + 3 walls (1.2 mm shell)
  let estimatedGrams: number;
  if (hasCutouts) {
    const shellVolCm3 = Math.min(volumeCm3, (surfaceAreaMm2 * 1.2) / 1000);
    const infillVolCm3 = Math.max(0, volumeCm3 - shellVolCm3) * 0.15;
    estimatedGrams = Math.round((shellVolCm3 + infillVolCm3) * 1.24 * 10) / 10;
  } else {
    estimatedGrams = Math.round(volumeCm3 * 1.24 * 0.88 * 10) / 10;
  }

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

  for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
    const m = meshes[mIdx];
    positions.set(m.positions, posOffset);
    for (let i = 0; i < m.indices.length; i++) {
      indices[idxOffset + i] = m.indices[i] + vertBase;
    }
    if (m.components && m.components.length > 0) {
      for (const comp of m.components) {
        if (comp.indexCount <= 0) continue;
        components.push({
          name: comp.name,
          indexStart: comp.indexStart + idxOffset,
          indexCount: comp.indexCount,
        });
      }
    } else if (m.indices.length > 0) {
      components.push({
        name: `merged_${mIdx}`,
        indexStart: idxOffset,
        indexCount: m.indices.length,
      });
    }
    posOffset += m.positions.length;
    idxOffset += m.indices.length;
    vertBase += m.positions.length / 3;
  }

  return { positions, indices, components: components.length > 0 ? components : undefined };
}

/**
 * Canonical cache key covering EVERY geometric parameter of a Gridfinity bin.
 * Excludes non-geometric fields (name, color, quantity, drawer placement, layer).
 */
export function getBinGeometryCacheKey(
  bin: BinConfig,
  labelStyle?: LabelStyleConfig,
): string {
  if (bin.cutouts && bin.cutouts.length > 0) {
    const cutoutSig = bin.cutouts
      .map((p) => {
        let polyHash = 2166136261;
        for (let i = 0; i < p.polygon.length; i++) {
          const qx = Math.round(p.polygon[i][0] * 10);
          const qy = Math.round(p.polygon[i][1] * 10);
          polyHash = Math.imul(polyHash ^ (qx & 0xffff), 16777619);
          polyHash = Math.imul(polyHash ^ (qy & 0xffff), 16777619);
        }
        const notchSig = p.fingerNotches
          .map((n) => `${n.x.toFixed(1)},${n.y.toFixed(1)},${n.radiusMm.toFixed(1)}`)
          .join(';');
        return `${p.x.toFixed(2)},${p.y.toFixed(2)},${p.rotationDeg.toFixed(1)},${p.mirrored ? 1 : 0},${p.clearanceMm.toFixed(2)},${p.depthMm.toFixed(1)},${p.chamferMm.toFixed(2)},${p.polygon.length}:${(polyHash >>> 0).toString(36)}[${notchSig}]`;
      })
      .join('~');
    return [
      shapeCellsKey(bin),
      `u${resolveBinHeightU(bin)}`,
      bin.stackable ? 1 : 0,
      `cut:${cutoutSig}`,
    ].join('|');
  }

  const ls = labelStyle ?? DEFAULT_LABEL_STYLE;
  const trimmedLabel = bin.labelText.trim();
  const labelPart = bin.labelShelf
    ? `ls1:${bin.labelSide}:${bin.labelSegmentKey ?? ''}:${trimmedLabel}:${ls.mode}:${ls.embossHeightMm}`
    : 'ls0';
  const sc = bin.floorScoop
    ? bin.floorScoopSides &&
      (bin.floorScoopSides.north || bin.floorScoopSides.south || bin.floorScoopSides.east || bin.floorScoopSides.west)
      ? bin.floorScoopSides
      : { north: false, south: true, east: false, west: false }
    : null;
  const scoopPart = sc
    ? `sc2:${sc.north ? 'N' : ''}${sc.south ? 'S' : ''}${sc.east ? 'E' : ''}${sc.west ? 'W' : ''}:${bin.floorScoopFull ? 1 : 0}:${bin.floorScoopRadius}`
    : 'sc0';
  return [
    shapeCellsKey(bin),
    `u${resolveBinHeightU(bin)}`,
    bin.stackable ? 1 : 0,
    bin.notches.north ? 1 : 0,
    bin.notches.south ? 1 : 0,
    bin.notches.east ? 1 : 0,
    bin.notches.west ? 1 : 0,
    bin.dividersX,
    bin.dividersY,
    scoopPart,
    labelPart,
  ].join('|');
}
