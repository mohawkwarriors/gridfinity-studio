import { GF, computeBinHeights } from './constants';
import { getBinCells, sanitizePolyominoCells } from './shapeUtils';
import type {
  BinConfig,
  CellCoord,
  CutoutFitIssue,
  CutoutPocket,
  FingerNotchSpec,
  Point2D,
} from './types';

const EDT_INF = 1e20;
const DEFAULT_EDT_STEP_MM = 0.25;
const MAX_EDT_DIM = 1400;
const CONCAVE_FILLET_MM = 1.0;

export function cloneCutouts(cutouts?: CutoutPocket[]): CutoutPocket[] | undefined {
  if (!cutouts || cutouts.length === 0) return undefined;
  return cutouts.map((p) => ({
    ...p,
    polygon: p.polygon.map(([x, y]): Point2D => [x, y]),
    fingerNotches: p.fingerNotches.map((n): FingerNotchSpec => ({ ...n })),
    subPockets: p.subPockets
      ? p.subPockets.map((sp) => ({
          ...sp,
          polygon: sp.polygon.map(([x, y]): Point2D => [x, y]),
        }))
      : undefined,
  }));
}

/**
 * Rotates placed cutout pockets 90° clockwise around the bin center,
 * matching `rotateCellsCW` where centered `(x, y) -> (y, -x)`.
 * Part-local `fingerNotches` are NOT rotated separately because updating
 * `rotationDeg` already rotates all part-local geometry.
 */
export function rotateCutoutsCW(cutouts?: CutoutPocket[]): CutoutPocket[] | undefined {
  if (!cutouts || cutouts.length === 0) return undefined;
  return cutouts.map((p) => ({
    ...p,
    polygon: p.polygon.map(([x, y]): Point2D => [x, y]),
    x: Math.round(p.y * 100) / 100,
    y: Math.round(-p.x * 100) / 100,
    rotationDeg: ((p.rotationDeg - 90) % 360 + 360) % 360,
    fingerNotches: p.fingerNotches.map((n): FingerNotchSpec => ({ ...n })),
    subPockets: p.subPockets
      ? p.subPockets.map((sp) => ({
          ...sp,
          polygon: sp.polygon.map(([x, y]): Point2D => [x, y]),
        }))
      : undefined,
  }));
}

/**
 * Translates all placed cutout pockets in bin-centered mm coordinates.
 */
export function translateCutouts(
  cutouts: CutoutPocket[] | undefined,
  dxMm: number,
  dyMm: number,
): CutoutPocket[] | undefined {
  if (!cutouts || cutouts.length === 0) return undefined;
  return cutouts.map((p) => ({
    ...p,
    polygon: p.polygon.map(([x, y]): Point2D => [x, y]),
    x: Math.round((p.x + dxMm) * 100) / 100,
    y: Math.round((p.y + dyMm) * 100) / 100,
    fingerNotches: p.fingerNotches.map((n): FingerNotchSpec => ({ ...n })),
    subPockets: p.subPockets
      ? p.subPockets.map((sp) => ({
          ...sp,
          polygon: sp.polygon.map(([x, y]): Point2D => [x, y]),
        }))
      : undefined,
  }));
}

export function signedPolygonArea(pts: Point2D[]): number {
  const n = pts.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    sum += x0 * y1 - x1 * y0;
  }
  return sum * 0.5;
}

export function ensureCCW(pts: Point2D[]): Point2D[] {
  if (pts.length < 3) return pts.map(([x, y]) => [x, y]);
  return signedPolygonArea(pts) >= 0
    ? pts.map(([x, y]) => [x, y])
    : pts.slice().reverse().map(([x, y]) => [x, y]);
}

export function ensureCW(pts: Point2D[]): Point2D[] {
  if (pts.length < 3) return pts.map(([x, y]) => [x, y]);
  return signedPolygonArea(pts) <= 0
    ? pts.map(([x, y]) => [x, y])
    : pts.slice().reverse().map(([x, y]) => [x, y]);
}

export function polygonBounds(pts: Point2D[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export function cross2D(a: Point2D, b: Point2D, c: Point2D): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

export function pointInPolygon(pt: Point2D, poly: Point2D[]): boolean {
  const [px, py] = pt;
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function distSqPointToSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = p[0] - a[0];
    const ey = p[1] - a[1];
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const cx = a[0] + t * dx;
  const cy = a[1] + t * dy;
  const ex = p[0] - cx;
  const ey = p[1] - cy;
  return ex * ex + ey * ey;
}

export function minDistancePointToPolygonBoundary(p: Point2D, poly: Point2D[]): number {
  let minSq = Infinity;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const dSq = distSqPointToSegment(p, poly[i], poly[(i + 1) % n]);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

export function segmentsProperlyIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D): boolean {
  const minAx = Math.min(a[0], b[0]);
  const maxAx = Math.max(a[0], b[0]);
  const minAy = Math.min(a[1], b[1]);
  const maxAy = Math.max(a[1], b[1]);
  const minCx = Math.min(c[0], d[0]);
  const maxCx = Math.max(c[0], d[0]);
  const minCy = Math.min(c[1], d[1]);
  const maxCy = Math.max(c[1], d[1]);
  if (maxAx < minCx - 1e-7 || maxCx < minAx - 1e-7 || maxAy < minCy - 1e-7 || maxCy < minAy - 1e-7) {
    return false;
  }
  const o1 = cross2D(a, b, c);
  const o2 = cross2D(a, b, d);
  const o3 = cross2D(c, d, a);
  const o4 = cross2D(c, d, b);
  if ((o1 > 1e-8 && o2 < -1e-8) || (o1 < -1e-8 && o2 > 1e-8)) {
    if ((o3 > 1e-8 && o4 < -1e-8) || (o3 < -1e-8 && o4 > 1e-8)) {
      return true;
    }
  }
  const onSeg = (p: Point2D, q: Point2D, r: Point2D) =>
    r[0] >= Math.min(p[0], q[0]) - 1e-7 &&
    r[0] <= Math.max(p[0], q[0]) + 1e-7 &&
    r[1] >= Math.min(p[1], q[1]) - 1e-7 &&
    r[1] <= Math.max(p[1], q[1]) + 1e-7;
  if (Math.abs(o1) <= 1e-8 && onSeg(a, b, c)) return true;
  if (Math.abs(o2) <= 1e-8 && onSeg(a, b, d)) return true;
  if (Math.abs(o3) <= 1e-8 && onSeg(c, d, a)) return true;
  if (Math.abs(o4) <= 1e-8 && onSeg(c, d, b)) return true;
  return false;
}

export function isPolygonSimple(poly: Point2D[]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  if (Math.abs(signedPolygonArea(poly)) < 1e-3) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const lenSq = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
    if (lenSq < 1e-8) return false;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsProperlyIntersect(a, b, poly[j], poly[(j + 1) % n])) {
        return false;
      }
    }
  }
  return true;
}

export function polygonsOverlapOrTouch(a: Point2D[], b: Point2D[]): boolean {
  const ba = polygonBounds(a);
  const bb = polygonBounds(b);
  if (ba.maxX < bb.minX || bb.maxX < ba.minX || ba.maxY < bb.minY || bb.maxY < ba.minY) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j++) {
      if (segmentsProperlyIntersect(a0, a1, b[j], b[(j + 1) % b.length])) {
        return true;
      }
    }
  }
  return pointInPolygon(a[0], b) || pointInPolygon(b[0], a);
}

export function minDistanceBetweenPolygons(a: Point2D[], b: Point2D[]): number {
  if (polygonsOverlapOrTouch(a, b)) return 0;
  let minSq = Infinity;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      const d1 = distSqPointToSegment(a[i], b[j], b[(j + 1) % b.length]);
      if (d1 < minSq) minSq = d1;
      const d2 = distSqPointToSegment(b[j], a[i], a[(i + 1) % a.length]);
      if (d2 < minSq) minSq = d2;
    }
  }
  return Math.sqrt(minSq);
}

/**
 * Checks whether every vertex and edge of `inner` lies strictly inside `outer`,
 * returning the signed minimum clearance (negative if any part is outside).
 */
export function measurePolygonInsideDeck(inner: Point2D[], deckPoly: Point2D[]): {
  inside: boolean;
  minClearanceMm: number;
} {
  let minDist = Infinity;
  for (let i = 0; i < inner.length; i++) {
    const p = inner[i];
    if (!pointInPolygon(p, deckPoly)) {
      const d = minDistancePointToPolygonBoundary(p, deckPoly);
      return { inside: false, minClearanceMm: -d };
    }
    const d = minDistancePointToPolygonBoundary(p, deckPoly);
    if (d < minDist) minDist = d;
  }
  // Check edge-edge intersections and deck vertices protruding inward (concave polyomino corners)
  for (let i = 0; i < inner.length; i++) {
    const a0 = inner[i];
    const a1 = inner[(i + 1) % inner.length];
    for (let j = 0; j < deckPoly.length; j++) {
      const b0 = deckPoly[j];
      const b1 = deckPoly[(j + 1) % deckPoly.length];
      if (segmentsProperlyIntersect(a0, a1, b0, b1)) {
        return { inside: false, minClearanceMm: -0.1 };
      }
      const d = Math.sqrt(distSqPointToSegment(b0, a0, a1));
      if (d < minDist) minDist = d;
    }
  }
  // Also check no deck vertex sits inside the pocket
  for (let j = 0; j < deckPoly.length; j++) {
    if (pointInPolygon(deckPoly[j], inner)) {
      return { inside: false, minClearanceMm: -0.5 };
    }
  }
  return { inside: true, minClearanceMm: minDist };
}

/**
 * Transforms a pocket's part-local CCW polygon into bin-centered mm coordinates.
 * Reverses vertex order when `mirrored === true` so the returned polygon is strictly CCW.
 */
export function transformPocketPolygon(pocket: Pick<CutoutPocket, 'polygon' | 'x' | 'y' | 'rotationDeg' | 'mirrored'>): Point2D[] {
  const rad = (pocket.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const out: Point2D[] = new Array(pocket.polygon.length);
  for (let i = 0; i < pocket.polygon.length; i++) {
    const lx = pocket.mirrored ? -pocket.polygon[i][0] : pocket.polygon[i][0];
    const ly = pocket.polygon[i][1];
    out[i] = [lx * cos - ly * sin + pocket.x, lx * sin + ly * cos + pocket.y];
  }
  return pocket.mirrored ? ensureCCW(out.reverse()) : ensureCCW(out);
}

/**
 * Transforms a part-local finger notch center into bin-centered mm coordinates.
 */
export function transformFingerNotchCenter(
  pocket: Pick<CutoutPocket, 'x' | 'y' | 'rotationDeg' | 'mirrored'>,
  notch: Pick<FingerNotchSpec, 'x' | 'y'>,
): Point2D {
  const rad = (pocket.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const lx = pocket.mirrored ? -notch.x : notch.x;
  const ly = notch.y;
  return [lx * cos - ly * sin + pocket.x, lx * sin + ly * cos + pocket.y];
}

/**
 * Inverse transform: maps a bin-centered mm point back into part-local mm coordinates
 * (used for stamping finger notches directly onto a rotated/mirrored pocket).
 */
export function binPointToPartLocal(
  pocket: Pick<CutoutPocket, 'x' | 'y' | 'rotationDeg' | 'mirrored'>,
  binPt: Point2D,
): Point2D {
  const rad = (-pocket.rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = binPt[0] - pocket.x;
  const dy = binPt[1] - pocket.y;
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return [pocket.mirrored ? -rx : rx, ry];
}

/**
 * Closed-loop Douglas-Peucker simplification followed by short-edge cleanup.
 */
export function simplifyClosedPolygon(pts: Point2D[], epsilonMm: number, minEdgeMm = 0.45): Point2D[] {
  if (pts.length <= 4) return ensureCCW(pts);

  // Split closed ring at the two farthest vertices for symmetry
  let aIdx = 0;
  let bIdx = 1;
  let maxDistSq = -1;
  for (let i = 0; i < pts.length; i++) {
    const dSq = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
    if (dSq > maxDistSq) {
      maxDistSq = dSq;
      aIdx = i;
    }
  }
  maxDistSq = -1;
  for (let i = 0; i < pts.length; i++) {
    const dSq = (pts[i][0] - pts[aIdx][0]) ** 2 + (pts[i][1] - pts[aIdx][1]) ** 2;
    if (dSq > maxDistSq) {
      maxDistSq = dSq;
      bIdx = i;
    }
  }

  const dpChain = (chain: Point2D[], epsSq: number): Point2D[] => {
    if (chain.length <= 2) return chain;
    const first = chain[0];
    const last = chain[chain.length - 1];
    let maxD = -1;
    let split = 1;
    for (let i = 1; i < chain.length - 1; i++) {
      const d = distSqPointToSegment(chain[i], first, last);
      if (d > maxD) {
        maxD = d;
        split = i;
      }
    }
    if (maxD > epsSq) {
      const left = dpChain(chain.slice(0, split + 1), epsSq);
      const right = dpChain(chain.slice(split), epsSq);
      return left.slice(0, -1).concat(right);
    }
    return [first, last];
  };

  const n = pts.length;
  const chain1: Point2D[] = [];
  for (let i = aIdx; ; i = (i + 1) % n) {
    chain1.push(pts[i]);
    if (i === bIdx) break;
  }
  const chain2: Point2D[] = [];
  for (let i = bIdx; ; i = (i + 1) % n) {
    chain2.push(pts[i]);
    if (i === aIdx) break;
  }

  const epsSq = epsilonMm * epsilonMm;
  const s1 = dpChain(chain1, epsSq);
  const s2 = dpChain(chain2, epsSq);
  let merged = s1.slice(0, -1).concat(s2.slice(0, -1));

  // Remove near-duplicate / micro edges and nearly collinear vertices
  const minEdgeSq = minEdgeMm * minEdgeMm;
  let changed = true;
  let iter = 0;
  while (changed && merged.length > 4 && iter++ < 6) {
    changed = false;
    const next: Point2D[] = [];
    const m = merged.length;
    for (let i = 0; i < m; i++) {
      const prev = next.length > 0 ? next[next.length - 1] : merged[(i - 1 + m) % m];
      const curr = merged[i];
      if ((curr[0] - prev[0]) ** 2 + (curr[1] - prev[1]) ** 2 < minEdgeSq) {
        changed = true;
        continue;
      }
      next.push(curr);
    }
    if (next.length >= 3) {
      const first = next[0];
      const last = next[next.length - 1];
      if ((first[0] - last[0]) ** 2 + (first[1] - last[1]) ** 2 < minEdgeSq && next.length > 3) {
        next.pop();
        changed = true;
      }
      merged = next;
    } else {
      break;
    }
  }

  return ensureCCW(merged);
}

/**
 * Corner-preserving zero-shrinkage Taubin (λ/μ) smoothing for closed 2D contours.
 * Eliminates pixel/voxel staircase jitter along curves and walls while pinning sharp
 * machined corners (detected over a scale-invariant ~2.0 mm chord window) in place.
 */
export function smoothPolygonPreserveCorners(
  pts: Point2D[],
  iterations = 4,
  cornerAngleDeg = 28,
  chordSpanMm = 2.0,
): Point2D[] {
  const input = ensureCCW(pts);
  const n = input.length;
  if (n < 6 || iterations <= 0) return input;

  // Compute chord-window turning angle at each vertex (immune to single-pixel staircases)
  const rawLock = new Float32Array(n);
  const walkBack = (idx: number): Point2D => {
    let acc = 0;
    let cur = idx;
    const maxSteps = Math.min(n - 2, 24);
    for (let s = 0; s < maxSteps; s++) {
      const prev = (cur - 1 + n) % n;
      acc += Math.hypot(input[cur][0] - input[prev][0], input[cur][1] - input[prev][1]);
      cur = prev;
      if (acc >= chordSpanMm) break;
    }
    return input[cur];
  };
  const walkFwd = (idx: number): Point2D => {
    let acc = 0;
    let cur = idx;
    const maxSteps = Math.min(n - 2, 24);
    for (let s = 0; s < maxSteps; s++) {
      const next = (cur + 1) % n;
      acc += Math.hypot(input[next][0] - input[cur][0], input[next][1] - input[cur][1]);
      cur = next;
      if (acc >= chordSpanMm) break;
    }
    return input[cur];
  };

  const lowDeg = cornerAngleDeg * 0.55;
  const degSpan = Math.max(1, cornerAngleDeg - lowDeg);
  for (let i = 0; i < n; i++) {
    const pPrev = walkBack(i);
    const pCurr = input[i];
    const pNext = walkFwd(i);
    const ux = pCurr[0] - pPrev[0];
    const uy = pCurr[1] - pPrev[1];
    const vx = pNext[0] - pCurr[0];
    const vy = pNext[1] - pCurr[1];
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu < 1e-6 || lv < 1e-6) continue;
    const cosA = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
    const turnDeg = (Math.acos(cosA) * 180) / Math.PI;
    if (turnDeg >= cornerAngleDeg) {
      rawLock[i] = 1.0;
    } else if (turnDeg > lowDeg) {
      rawLock[i] = (turnDeg - lowDeg) / degSpan;
    }
  }

  // Spread a soft lock shoulder to immediate ±1 neighbors so sharp corners stay crisp without ears
  const lock = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const prev = (i - 1 + n) % n;
    const next = (i + 1) % n;
    lock[i] = Math.max(rawLock[i], 0.55 * rawLock[prev], 0.55 * rawLock[next]);
  }

  let cur: Point2D[] = input.map(([x, y]): Point2D => [x, y]);
  const lambda = 0.40;
  const mu = -0.42; // |mu| > lambda guarantees zero area shrinkage

  for (let iter = 0; iter < iterations; iter++) {
    for (const weight of [lambda, mu]) {
      const next: Point2D[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const mob = 1 - lock[i];
        if (mob <= 1e-4) {
          next[i] = [cur[i][0], cur[i][1]];
          continue;
        }
        const prev = cur[(i - 1 + n) % n];
        const curr = cur[i];
        const nxt = cur[(i + 1) % n];
        const lx = 0.5 * (prev[0] + nxt[0]) - curr[0];
        const ly = 0.5 * (prev[1] + nxt[1]) - curr[1];
        next[i] = [curr[0] + weight * mob * lx, curr[1] + weight * mob * ly];
      }
      cur = next;
    }
  }

  if (Math.abs(signedPolygonArea(cur)) > 4 && isPolygonSimple(cur)) {
    return ensureCCW(cur);
  }
  return input;
}

/**
 * Automatic CAD Line & Corner Regularization ("Snap Straight Edges"):
 * - Identifies genuinely straight machined edges via Total-Least-Squares (PCA) regression
 *   with an arc-bow rejection test so organic curves (tape measures, curved handles) stay smooth.
 * - Estimates dominant tool orientation via length-weighted `4θ` circular mean and snaps
 *   near-orthogonal (0°/90°) and 45° chamfer edges only when every point stays within tolerance.
 * - Intersects adjacent straight edges analytically to restore crisp machined CAD corners,
 *   while preserving wide physical fillets and curved segments seamlessly.
 */
export function regularizeCadPolygon(pts: Point2D[]): Point2D[] {
  const src = ensureCCW(pts);
  const n = src.length;
  if (n < 6) return src;
  const srcArea = Math.abs(signedPolygonArea(src));
  if (srcArea < 16) return src;

  // 1. Discover piecewise segment breakpoints via closed-loop Douglas-Peucker returning source indices
  let aIdx = 0;
  let bIdx = 1;
  let maxDistSq = -1;
  for (let i = 0; i < n; i++) {
    const dSq = (src[i][0] - src[0][0]) ** 2 + (src[i][1] - src[0][1]) ** 2;
    if (dSq > maxDistSq) {
      maxDistSq = dSq;
      aIdx = i;
    }
  }
  maxDistSq = -1;
  for (let i = 0; i < n; i++) {
    const dSq = (src[i][0] - src[aIdx][0]) ** 2 + (src[i][1] - src[aIdx][1]) ** 2;
    if (dSq > maxDistSq) {
      maxDistSq = dSq;
      bIdx = i;
    }
  }

  const dpIndices = (chainIdx: number[], epsSq: number): number[] => {
    if (chainIdx.length <= 2) return chainIdx;
    const first = src[chainIdx[0]];
    const last = src[chainIdx[chainIdx.length - 1]];
    let maxD = -1;
    let split = 1;
    for (let i = 1; i < chainIdx.length - 1; i++) {
      const d = distSqPointToSegment(src[chainIdx[i]], first, last);
      if (d > maxD) {
        maxD = d;
        split = i;
      }
    }
    if (maxD > epsSq) {
      const left = dpIndices(chainIdx.slice(0, split + 1), epsSq);
      const right = dpIndices(chainIdx.slice(split), epsSq);
      return left.slice(0, -1).concat(right);
    }
    return [chainIdx[0], chainIdx[chainIdx.length - 1]];
  };

  const c1: number[] = [];
  for (let i = aIdx; ; i = (i + 1) % n) {
    c1.push(i);
    if (i === bIdx) break;
  }
  const c2: number[] = [];
  for (let i = bIdx; ; i = (i + 1) % n) {
    c2.push(i);
    if (i === aIdx) break;
  }

  const detectEpsSq = 0.85 * 0.85;
  const bp1 = dpIndices(c1, detectEpsSq);
  const bp2 = dpIndices(c2, detectEpsSq);
  const breakpoints = bp1.slice(0, -1).concat(bp2.slice(0, -1));
  if (breakpoints.length < 3) return simplifyClosedPolygon(src, 0.18, 0.35);

  interface FittedLine {
    mx: number;
    my: number;
    tx: number; // unit tangent along chain direction
    ty: number;
    nx: number; // unit normal (-ty, tx)
    ny: number;
    d: number; // nx * x + ny * y = d
    angle: number;
    length: number;
  }

  interface ChainSeg {
    kind: 'line' | 'curve';
    points: Point2D[];
    line?: FittedLine;
  }

  const chainArcLen = (chain: Point2D[]): number => {
    let total = 0;
    for (let i = 1; i < chain.length; i++) {
      total += Math.hypot(chain[i][0] - chain[i - 1][0], chain[i][1] - chain[i - 1][1]);
    }
    return total;
  };

  const fitTlsLine = (chain: Point2D[]): { line: FittedLine; rms: number; maxDev: number; isBowedArc: boolean } => {
    const fullM = chain.length;
    const fullChord = Math.hypot(
      chain[fullM - 1][0] - chain[0][0],
      chain[fullM - 1][1] - chain[0][1],
    );

    // Trim up to min(2.2 mm, 12% of chord) from each endpoint on long walls (>= 16 mm) so blur-rounded
    // 90° corners never bias a fitted straight wall inward, while keeping short circular chords untouched!
    let iStart = 0;
    let iEnd = fullM - 1;
    const trimMm = fullChord >= 16 ? Math.min(2.2, fullChord * 0.12) : 0;
    if (fullM >= 12 && trimMm > 0.3) {
      let acc = 0;
      while (iStart + 3 < iEnd - 3) {
        acc += Math.hypot(chain[iStart + 1][0] - chain[iStart][0], chain[iStart + 1][1] - chain[iStart][1]);
        iStart++;
        if (acc >= trimMm) break;
      }
      acc = 0;
      while (iEnd - 3 > iStart + 3) {
        acc += Math.hypot(chain[iEnd][0] - chain[iEnd - 1][0], chain[iEnd][1] - chain[iEnd - 1][1]);
        iEnd--;
        if (acc >= trimMm) break;
      }
    }
    const core = iEnd - iStart + 1 >= 6 ? chain.slice(iStart, iEnd + 1) : chain;
    const m = core.length;

    let mx = 0;
    let my = 0;
    for (let i = 0; i < m; i++) {
      mx += core[i][0];
      my += core[i][1];
    }
    mx /= m;
    my /= m;

    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (let i = 0; i < m; i++) {
      const dx = core[i][0] - mx;
      const dy = core[i][1] - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    let angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let tx = Math.cos(angle);
    let ty = Math.sin(angle);
    const cdx = core[m - 1][0] - core[0][0];
    const cdy = core[m - 1][1] - core[0][1];
    const coreChord = Math.hypot(cdx, cdy);
    if (cdx * tx + cdy * ty < 0) {
      tx = -tx;
      ty = -ty;
      angle = Math.atan2(ty, tx);
    }
    const nx = -ty;
    const ny = tx;
    const d = nx * mx + ny * my;

    let errSqSum = 0;
    let maxDev = 0;
    for (let i = 0; i < m; i++) {
      const e = Math.abs(nx * core[i][0] + ny * core[i][1] - d);
      errSqSum += e * e;
      if (e > maxDev) maxDev = e;
    }
    const rms = Math.sqrt(errSqSum / m);

    // Noise-immune 3-band quadratic arc-bow check relative to the TLS best-fit line:
    // A true circular arc has left & right quarters shifted to ONE side of the TLS line and the
    // middle half shifted to the OPPOSITE side (`estSagitta ≈ 0.85 * sagitta`), whereas a noisy
    // straight machined wall averages near zero in every band regardless of noisy endpoints!
    let isBowedArc = false;
    if (m >= 6 && coreChord > 1e-4) {
      const q1 = Math.max(1, Math.floor(m * 0.25));
      const q3 = Math.min(m - 1, Math.ceil(m * 0.75));
      let sumL = 0;
      let cntL = 0;
      let sumM = 0;
      let cntM = 0;
      let sumR = 0;
      let cntR = 0;
      for (let i = 0; i < m; i++) {
        const sd = nx * core[i][0] + ny * core[i][1] - d;
        if (i < q1) {
          sumL += sd;
          cntL++;
        } else if (i >= q3) {
          sumR += sd;
          cntR++;
        } else {
          sumM += sd;
          cntM++;
        }
      }
      if (cntL > 0 && cntM > 0 && cntR > 0) {
        const meanL = sumL / cntL;
        const meanM = sumM / cntM;
        const meanR = sumR / cntR;
        const endsAvg = 0.5 * (meanL + meanR);
        const estSagitta = Math.abs(meanM - endsAvg);
        // True circular arc: BOTH ends bend to the same side of the TLS line, opposite the middle,
        // with measurable sagitta (> 0.22 mm) and genuine curvature (estSagitta / coreChord > 0.014)
        if (
          meanL * meanR > 0 &&
          meanM * endsAvg < 0 &&
          estSagitta > 0.22 &&
          estSagitta / coreChord > 0.014
        ) {
          isBowedArc = true;
        }
      }
    }

    return {
      line: { mx, my, tx, ty, nx, ny, d, angle, length: fullChord },
      rms,
      maxDev,
      isBowedArc,
    };
  };

  // Extract raw point chains between consecutive breakpoints
  const segs: ChainSeg[] = [];
  const bpCount = breakpoints.length;
  for (let k = 0; k < bpCount; k++) {
    const startIdx = breakpoints[k];
    const endIdx = breakpoints[(k + 1) % bpCount];
    const chain: Point2D[] = [];
    for (let i = startIdx; ; i = (i + 1) % n) {
      chain.push(src[i]);
      if (i === endIdx) break;
      if (chain.length > n + 1) break;
    }
    const chordLen = Math.hypot(
      chain[chain.length - 1][0] - chain[0][0],
      chain[chain.length - 1][1] - chain[0][1],
    );
    if (chordLen >= 6.5 && chain.length >= 3) {
      const fit = fitTlsLine(chain);
      if (!fit.isBowedArc && fit.rms <= 0.45 && fit.maxDev <= 1.05) {
        segs.push({ kind: 'line', points: chain, line: fit.line });
        continue;
      }
    }
    segs.push({ kind: 'curve', points: chain });
  }

  const lineSegs = segs.filter((s) => s.kind === 'line' && s.line);
  if (lineSegs.length === 0) {
    return simplifyClosedPolygon(src, 0.16, 0.35);
  }

  // 2. Dominant tool orientation via length-weighted 4θ circular mean (0°/90°/180°/270° add in phase!)
  let rx = 0;
  let ry = 0;
  let totalLineLen = 0;
  for (const s of lineSegs) {
    const l = s.line!;
    rx += l.length * Math.cos(4 * l.angle);
    ry += l.length * Math.sin(4 * l.angle);
    totalLineLen += l.length;
  }

  const coherence = totalLineLen > 0 ? Math.hypot(rx, ry) / totalLineLen : 0;
  let dominantBaseAngle: number | null = null;
  const wrapAngle = (a: number): number => {
    let out = a;
    while (out <= -Math.PI) out += 2 * Math.PI;
    while (out > Math.PI) out -= 2 * Math.PI;
    return out;
  };
  const trySnapLineToDominant = (s: ChainSeg): void => {
    if (dominantBaseAngle === null || s.kind !== 'line' || !s.line) return;
    const l = s.line;
    let bestTarget = l.angle;
    let bestErrDeg = Infinity;
    let snapped = false;
    // Short machined ends (8–18 mm) can tilt 5–7° from just ±0.7 mm corner wobble, while
    // maxDev <= 0.90 mm strictly prevents snapping any genuine taper or angled edge!
    const orthoTolDeg = Math.min(8.5, Math.max(4.5, (Math.atan2(1.5, Math.max(6, l.length)) * 180) / Math.PI));
    for (let m = 0; m < 8; m++) {
      const cand = wrapAngle(dominantBaseAngle + (m * Math.PI) / 4);
      const diffDeg = Math.abs((wrapAngle(l.angle - cand) * 180) / Math.PI);
      const tol = m % 2 === 0 ? orthoTolDeg : 2.5;
      if (diffDeg <= tol && diffDeg < bestErrDeg) {
        bestErrDeg = diffDeg;
        bestTarget = cand;
        snapped = true;
      }
    }
    if (snapped) {
      const tx = Math.cos(bestTarget);
      const ty = Math.sin(bestTarget);
      const nx = -ty;
      const ny = tx;
      const d = nx * l.mx + ny * l.my;
      let maxDev = 0;
      for (let i = 0; i < s.points.length; i++) {
        const e = Math.abs(nx * s.points[i][0] + ny * s.points[i][1] - d);
        if (e > maxDev) maxDev = e;
      }
      if (maxDev <= 0.90) {
        s.line = { ...l, tx, ty, nx, ny, d, angle: bestTarget };
      }
    }
  };

  if (totalLineLen >= 24 && coherence >= 0.45) {
    let baseAngle = 0.25 * Math.atan2(ry, rx);
    // If tool lies essentially straight with the mat axes (±1.8°), snap baseAngle cleanly to 0
    const degToAxis = Math.abs((baseAngle * 180) / Math.PI);
    if (degToAxis <= 1.8) baseAngle = 0;
    else if (Math.abs(degToAxis - 90) <= 1.8) baseAngle = 0;
    dominantBaseAngle = baseAngle;

    // Snap individual lines to nearest 90° or 45° cardinal direction if points stay within tolerance
    for (const s of lineSegs) {
      trySnapLineToDominant(s);
    }
  }

  // 3. Merge adjacent collinear lines AND heal mid-wall/tail noise blips sitting strictly on a straight line
  let mergedSegs: ChainSeg[] = segs.slice();
  const combineTwoLines = (a: ChainSeg, mid: ChainSeg | null, b: ChainSeg): ChainSeg => {
    const comb = mid
      ? a.points.concat(mid.points.slice(1), b.points.slice(1))
      : a.points.concat(b.points.slice(1));
    const fit = fitTlsLine(comb);
    const dom = a.line!.length >= b.line!.length ? a.line! : b.line!;
    const d = dom.nx * fit.line.mx + dom.ny * fit.line.my;
    return {
      kind: 'line',
      points: comb,
      line: { ...dom, mx: fit.line.mx, my: fit.line.my, d, length: fit.line.length },
    };
  };

  let didMerge = true;
  let mergeGuard = 0;
  const maxMergeIters = Math.max(64, segs.length * 4);
  while (didMerge && mergedSegs.length >= 2 && mergeGuard++ < maxMergeIters) {
    didMerge = false;
    // Pass A: merge immediately adjacent collinear line -> line (including wrap-around)
    for (let i = 0; i < mergedSegs.length; i++) {
      const nextIdx = (i + 1) % mergedSegs.length;
      if (nextIdx === i) break;
      const a = mergedSegs[i];
      const b = mergedSegs[nextIdx];
      if (a.kind === 'line' && b.kind === 'line' && a.line && b.line) {
        const dot = a.line.tx * b.line.tx + a.line.ty * b.line.ty;
        const perpGap = Math.abs(a.line.nx * b.line.mx + a.line.ny * b.line.my - a.line.d);
        if (dot > 0.9985 && perpGap <= 0.85) {
          const combined = combineTwoLines(a, null, b);
          if (nextIdx > i) {
            mergedSegs.splice(i, 2, combined);
          } else {
            mergedSegs[0] = combined;
            mergedSegs.pop();
          }
          didMerge = true;
          break;
        }
      }
    }
    if (didMerge) continue;

    // Pass A2: coalesce ALL consecutive curve -> curve runs in one O(n) pass so Pass B/C/D &
    // blur-corner snapping always see full unbroken chains even on large Tabloid/A2 contours
    const coalesced: ChainSeg[] = [];
    let mergedAnyCurve = false;
    for (const seg of mergedSegs) {
      const prev = coalesced.length > 0 ? coalesced[coalesced.length - 1] : null;
      if (prev && prev.kind === 'curve' && seg.kind === 'curve') {
        prev.points = prev.points.concat(seg.points.slice(1));
        mergedAnyCurve = true;
      } else {
        coalesced.push(seg);
      }
    }
    if (coalesced.length >= 2 && coalesced[0].kind === 'curve' && coalesced[coalesced.length - 1].kind === 'curve') {
      const last = coalesced.pop()!;
      coalesced[0] = { kind: 'curve', points: last.points.concat(coalesced[0].points.slice(1)) };
      mergedAnyCurve = true;
    }
    if (mergedAnyCurve) {
      mergedSegs = coalesced;
      didMerge = true;
      continue;
    }

    // Pass C: promote a coalesced curve run that is actually a straight wall (non-bowed, low RMS) into a CAD line
    for (let i = 0; i < mergedSegs.length; i++) {
      const s = mergedSegs[i];
      if (s.kind !== 'curve' || s.points.length < 4) continue;
      const chordLen = Math.hypot(
        s.points[s.points.length - 1][0] - s.points[0][0],
        s.points[s.points.length - 1][1] - s.points[0][1],
      );
      if (chordLen >= 9.0) {
        const fit = fitTlsLine(s.points);
        if (!fit.isBowedArc && fit.rms <= 0.45 && fit.maxDev <= 1.05) {
          s.kind = 'line';
          s.line = fit.line;
          trySnapLineToDominant(s);
          didMerge = true;
          break;
        }
      }
    }
    if (didMerge) continue;

    // Pass B: bridge line -> shallow mid-wall blip (strictly within 1.15 mm of line) -> collinear line
    if (mergedSegs.length >= 3) {
      for (let i = 0; i < mergedSegs.length; i++) {
        const midIdx = (i + 1) % mergedSegs.length;
        const bIdx = (i + 2) % mergedSegs.length;
        const a = mergedSegs[i];
        const mid = mergedSegs[midIdx];
        const b = mergedSegs[bIdx];
        if (
          a.kind === 'line' &&
          b.kind === 'line' &&
          a.line &&
          b.line &&
          chainArcLen(mid.points) <= 24.0
        ) {
          const dot = a.line.tx * b.line.tx + a.line.ty * b.line.ty;
          const perpGap = Math.abs(a.line.nx * b.line.mx + a.line.ny * b.line.my - a.line.d);
          if (dot > 0.998 && perpGap <= 0.95) {
            const candidate = combineTwoLines(a, mid, b);
            const cl = candidate.line!;
            let midMaxDev = 0;
            for (const pt of mid.points) {
              const e = Math.abs(cl.nx * pt[0] + cl.ny * pt[1] - cl.d);
              if (e > midMaxDev) midMaxDev = e;
            }
            if (midMaxDev <= 1.15) {
              const keep: ChainSeg[] = [];
              for (let k = 0; k < mergedSegs.length; k++) {
                if (k === i) keep.push(candidate);
                else if (k === midIdx || k === bIdx) continue;
                else keep.push(mergedSegs[k]);
              }
              mergedSegs = keep;
              didMerge = true;
              break;
            }
          }
        }
      }
    }
    if (didMerge) continue;

    // Pass D: absorb a noisy collinear tail (every point within 1.05 mm of an adjacent long line >= 16 mm)
    // Never fires on real fillets (R >= 2 mm curves > 2 mm away from tangent) or tapers (> 2 mm away).
    for (let i = 0; i < mergedSegs.length; i++) {
      const nextIdx = (i + 1) % mergedSegs.length;
      if (nextIdx === i) break;
      const a = mergedSegs[i];
      const b = mergedSegs[nextIdx];
      let lineSeg: ChainSeg | null = null;
      let tailSeg: ChainSeg | null = null;
      let tailFirst = false;
      if (a.kind === 'line' && a.line && a.line.length >= 16 && b.kind === 'curve') {
        lineSeg = a;
        tailSeg = b;
        tailFirst = false;
      } else if (b.kind === 'line' && b.line && b.line.length >= 16 && a.kind === 'curve') {
        lineSeg = b;
        tailSeg = a;
        tailFirst = true;
      }
      if (!lineSeg || !tailSeg || !lineSeg.line) continue;
      const l = lineSeg.line;
      let maxDev = 0;
      for (const pt of tailSeg.points) {
        const e = Math.abs(l.nx * pt[0] + l.ny * pt[1] - l.d);
        if (e > maxDev) maxDev = e;
      }
      if (maxDev <= 1.05) {
        const comb = tailFirst
          ? tailSeg.points.concat(lineSeg.points.slice(1))
          : lineSeg.points.concat(tailSeg.points.slice(1));
        const fit = fitTlsLine(comb);
        const d = l.nx * fit.line.mx + l.ny * fit.line.my;
        const extended: ChainSeg = {
          kind: 'line',
          points: comb,
          line: { ...l, mx: fit.line.mx, my: fit.line.my, d, length: fit.line.length },
        };
        if (nextIdx > i) {
          mergedSegs.splice(i, 2, extended);
        } else {
          mergedSegs[0] = extended;
          mergedSegs.pop();
        }
        didMerge = true;
        break;
      }
    }
  }

  // 4. Reconstruct closed polygon with exact analytic line-line corner intersections
  const projectPt = (pt: Point2D, l: FittedLine): Point2D => {
    const dist = l.nx * pt[0] + l.ny * pt[1] - l.d;
    return [pt[0] - dist * l.nx, pt[1] - dist * l.ny];
  };

  const intersectLines = (a: FittedLine, b: FittedLine): Point2D | null => {
    const det = a.nx * b.ny - a.ny * b.nx;
    if (Math.abs(det) < 0.22) return null; // Nearly parallel (< ~12.7°)
    const x = (a.d * b.ny - a.ny * b.d) / det;
    const y = (a.nx * b.d - a.d * b.nx) / det;
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  };

  const simplifyOpenChain = (chain: Point2D[], eps: number): Point2D[] => {
    if (chain.length <= 2) return chain;
    const first = chain[0];
    const last = chain[chain.length - 1];
    let maxD = -1;
    let split = 1;
    for (let i = 1; i < chain.length - 1; i++) {
      const d = distSqPointToSegment(chain[i], first, last);
      if (d > maxD) {
        maxD = d;
        split = i;
      }
    }
    if (maxD > eps * eps) {
      const l = simplifyOpenChain(chain.slice(0, split + 1), eps);
      const r = simplifyOpenChain(chain.slice(split), eps);
      return l.slice(0, -1).concat(r);
    }
    return [first, last];
  };

  // Pre-check blur-rounded sharp corners between two intersecting lines:
  // Measure `max_p min(dist(p, prevLine), dist(p, nextLine))`:
  // - A blur-rounded sharp 90° corner (r_blur <= 3.0 mm) has maxMinDist <= 0.90 mm regardless of
  //   how far along either wall the breakpoint fell.
  // - A real ergonomic fillet (R >= 5 mm) has apex min-dist = R*(1 - cos(45°)) >= 1.46 mm > 1.15 mm,
  //   so genuine wide fillets stay smoothly curved!
  const m = mergedSegs.length;
  const collapsedCorner = new Uint8Array(m);
  const collapsedCornerPt: Array<Point2D | null> = new Array(m).fill(null);
  for (let i = 0; i < m; i++) {
    const curr = mergedSegs[i];
    if (curr.kind !== 'curve' || chainArcLen(curr.points) > 12.0) continue;
    const prev = mergedSegs[(i - 1 + m) % m];
    const next = mergedSegs[(i + 1) % m];
    if (prev.kind === 'line' && next.kind === 'line' && prev.line && next.line) {
      const inter = intersectLines(prev.line, next.line);
      if (inter) {
        let maxMinLineDist = 0;
        let maxCornerRadius = 0;
        for (const pt of curr.points) {
          const dPrev = Math.abs(prev.line.nx * pt[0] + prev.line.ny * pt[1] - prev.line.d);
          const dNext = Math.abs(next.line.nx * pt[0] + next.line.ny * pt[1] - next.line.d);
          const minLineD = Math.min(dPrev, dNext);
          if (minLineD > maxMinLineDist) maxMinLineDist = minLineD;
          const rCorner = Math.hypot(pt[0] - inter[0], pt[1] - inter[1]);
          if (rCorner > maxCornerRadius) maxCornerRadius = rCorner;
        }
        if (maxMinLineDist <= 1.15 && maxCornerRadius <= 10.0) {
          collapsedCorner[i] = 1;
          collapsedCornerPt[i] = inter;
        }
      }
    }
  }

  const out: Point2D[] = [];
  const pushPt = (p: Point2D) => {
    if (out.length > 0) {
      const prev = out[out.length - 1];
      if ((p[0] - prev[0]) ** 2 + (p[1] - prev[1]) ** 2 < 0.04) return; // < 0.2 mm dedup
    }
    out.push(p);
  };

  for (let i = 0; i < m; i++) {
    const prevIdx = (i - 1 + m) % m;
    const prev = mergedSegs[prevIdx];
    const curr = mergedSegs[i];
    const rawJunction = curr.points[0];

    if (collapsedCorner[i] && collapsedCornerPt[i]) {
      pushPt(collapsedCornerPt[i]!);
      continue;
    }

    if (collapsedCorner[prevIdx]) {
      // Junction already emitted as the crisp corner intersection of prev-prev and curr!
      continue;
    }

    if (prev.kind === 'line' && curr.kind === 'line' && prev.line && curr.line) {
      const inter = intersectLines(prev.line, curr.line);
      if (inter && Math.hypot(inter[0] - rawJunction[0], inter[1] - rawJunction[1]) <= 2.5) {
        pushPt(inter);
      } else {
        pushPt(projectPt(rawJunction, prev.line));
        pushPt(projectPt(rawJunction, curr.line));
      }
    } else if (prev.kind === 'line' && curr.kind === 'curve' && prev.line) {
      pushPt(projectPt(rawJunction, prev.line));
      const simp = simplifyOpenChain(curr.points, 0.15);
      for (let k = 1; k < simp.length - 1; k++) pushPt(simp[k]);
    } else if (prev.kind === 'curve' && curr.kind === 'line' && curr.line) {
      pushPt(projectPt(rawJunction, curr.line));
    } else {
      // curve -> curve
      const simp = simplifyOpenChain(curr.points, 0.15);
      for (let k = 0; k < simp.length - 1; k++) pushPt(simp[k]);
    }
  }

  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if ((first[0] - last[0]) ** 2 + (first[1] - last[1]) ** 2 < 0.04) {
      out.pop();
    }
  }

  // 5. Defensive verification: must stay simple and preserve physical area within ±8%
  if (out.length >= 3 && isPolygonSimple(out)) {
    const outArea = Math.abs(signedPolygonArea(out));
    if (outArea >= 16 && Math.abs(outArea - srcArea) / srcArea <= 0.08) {
      return ensureCCW(out);
    }
  }

  return simplifyClosedPolygon(src, 0.18, 0.35);
}

/**
 * 1D exact squared Euclidean distance transform (Felzenszwalb-Huttenlocher, O(n)).
 */
function edt1d(
  f: Float32Array,
  n: number,
  out: Float32Array,
  v: Int32Array,
  z: Float32Array,
): void {
  let k = -1;
  for (let q = 0; q < n; q++) {
    const fq = f[q];
    if (fq >= EDT_INF * 0.5) continue;
    if (k < 0) {
      k = 0;
      v[0] = q;
      z[0] = -Infinity;
      z[1] = Infinity;
      continue;
    }
    let s = 0;
    while (k >= 0) {
      const vk = v[k];
      s = (fq + q * q - (f[vk] + vk * vk)) / (2 * (q - vk));
      if (s <= z[k]) {
        k--;
      } else {
        break;
      }
    }
    k++;
    v[k] = q;
    z[k] = k === 0 ? -Infinity : s;
    z[k + 1] = Infinity;
  }
  if (k < 0) {
    for (let q = 0; q < n; q++) out[q] = EDT_INF;
    return;
  }
  let idx = 0;
  for (let q = 0; q < n; q++) {
    while (z[idx + 1] < q) idx++;
    const d = q - v[idx];
    out[q] = d * d + f[v[idx]];
  }
}

/**
 * Exact 2D Euclidean Distance Transform (squared distance in pixels from `targetValue` pixels).
 * Runs in O(width * height) time with zero external dependencies.
 */
export function exactEdt2D(
  mask: Uint8Array,
  width: number,
  height: number,
  targetValue: 0 | 1 = 1,
): Float32Array {
  const size = width * height;
  const tmp = new Float32Array(size);
  const out = new Float32Array(size);
  const maxDim = Math.max(width, height);
  const colIn = new Float32Array(maxDim);
  const colOut = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // Column pass
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      colIn[y] = mask[y * width + x] === targetValue ? 0 : EDT_INF;
    }
    edt1d(colIn, height, colOut, v, z);
    for (let y = 0; y < height; y++) {
      tmp[y * width + x] = colOut[y];
    }
  }

  // Row pass
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      colIn[x] = tmp[rowOff + x];
    }
    edt1d(colIn, width, colOut, v, z);
    for (let x = 0; x < width; x++) {
      out[rowOff + x] = colOut[x];
    }
  }

  return out;
}

/**
 * Scanline rasterizes a simple 2D polygon into a binary mask (inside = 1).
 */
export function rasterizePolygonIntoMask(
  poly: Point2D[],
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  stepMm: number,
): void {
  const n = poly.length;
  if (n < 3) return;
  const b = polygonBounds(poly);
  const yStart = Math.max(0, Math.floor((b.minY - originY) / stepMm));
  const yEnd = Math.min(height - 1, Math.ceil((b.maxY - originY) / stepMm));
  const xs: number[] = [];

  for (let py = yStart; py <= yEnd; py++) {
    const wy = originY + (py + 0.5) * stepMm;
    xs.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const [xi, yi] = poly[i];
      const [xj, yj] = poly[j];
      if ((yi <= wy && yj > wy) || (yj <= wy && yi > wy)) {
        const ix = xi + ((wy - yi) * (xj - xi)) / (yj - yi);
        xs.push(ix);
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, bVal) => a - bVal);
    const rowOff = py * width;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.floor((xs[k] - originX) / stepMm));
      const x1 = Math.min(width - 1, Math.floor((xs[k + 1] - originX) / stepMm));
      for (let px = x0; px <= x1; px++) {
        mask[rowOff + px] = 1;
      }
    }
  }
}

function rasterizeCircleIntoMask(
  cx: number,
  cy: number,
  radiusMm: number,
  mask: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originY: number,
  stepMm: number,
): void {
  const rSq = radiusMm * radiusMm;
  const x0 = Math.max(0, Math.floor((cx - radiusMm - originX) / stepMm));
  const x1 = Math.min(width - 1, Math.ceil((cx + radiusMm - originX) / stepMm));
  const y0 = Math.max(0, Math.floor((cy - radiusMm - originY) / stepMm));
  const y1 = Math.min(height - 1, Math.ceil((cy + radiusMm - originY) / stepMm));
  for (let py = y0; py <= y1; py++) {
    const dy = originY + (py + 0.5) * stepMm - cy;
    const dySq = dy * dy;
    const rowOff = py * width;
    for (let px = x0; px <= x1; px++) {
      const dx = originX + (px + 0.5) * stepMm - cx;
      if (dx * dx + dySq <= rSq) {
        mask[rowOff + px] = 1;
      }
    }
  }
}

/**
 * Extracts all closed iso-contours at `field >= iso` from a continuous 2D scalar field
 * via Marching Squares with exact linear edge interpolation (smooth sub-pixel precision).
 * Returns world-space CCW loops.
 */
export function extractMarchingSquaresContours(
  field: Float32Array,
  width: number,
  height: number,
  iso: number,
  originX: number,
  originY: number,
  stepMm: number,
): Point2D[][] {
  // Edges indexed by cell (x, y) and side: 0=bottom, 1=right, 2=top, 3=left
  // Sample positions sit at pixel centers (originX + (x + 0.5) * stepMm, originY + (y + 0.5) * stepMm)
  interface Seg {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    k0: string;
    k1: string;
  }

  const segs: Seg[] = [];
  const interp = (a: number, b: number): number => {
    const denom = b - a;
    if (Math.abs(denom) < 1e-9) return 0.5;
    return Math.max(0.01, Math.min(0.99, (iso - a) / denom));
  };

  // Edge key quantized cleanly to shared grid edge (horizontal H:x,y or vertical V:x,y)
  const hKey = (x: number, y: number) => `H:${x},${y}`;
  const vKey = (x: number, y: number) => `V:${x},${y}`;

  for (let y = 0; y < height - 1; y++) {
    const row0 = y * width;
    const row1 = (y + 1) * width;
    const wy0 = originY + (y + 0.5) * stepMm;
    const wy1 = wy0 + stepMm;

    for (let x = 0; x < width - 1; x++) {
      const v0 = field[row0 + x]; // BL
      const v1 = field[row0 + x + 1]; // BR
      const v2 = field[row1 + x + 1]; // TR
      const v3 = field[row1 + x]; // TL

      const c0 = v0 >= iso ? 1 : 0;
      const c1 = v1 >= iso ? 2 : 0;
      const c2 = v2 >= iso ? 4 : 0;
      const c3 = v3 >= iso ? 8 : 0;
      const code = c0 | c1 | c2 | c3;
      if (code === 0 || code === 15) continue;

      const wx0 = originX + (x + 0.5) * stepMm;
      const wx1 = wx0 + stepMm;

      const bottom: [number, number, string] = [wx0 + interp(v0, v1) * stepMm, wy0, hKey(x, y)];
      const right: [number, number, string] = [wx1, wy0 + interp(v1, v2) * stepMm, vKey(x + 1, y)];
      const top: [number, number, string] = [wx0 + interp(v3, v2) * stepMm, wy1, hKey(x, y + 1)];
      const left: [number, number, string] = [wx0, wy0 + interp(v0, v3) * stepMm, vKey(x, y)];

      // Oriented so interior (`field >= iso`) is always on the LEFT of directed segment pA -> pB
      // (CCW positive-area outer contours in right-handed Y-up coordinates, CW negative-area holes)
      const pushSeg = (pA: [number, number, string], pB: [number, number, string]) => {
        segs.push({ x0: pA[0], y0: pA[1], x1: pB[0], y1: pB[1], k0: pA[2], k1: pB[2] });
      };

      const avg = 0.25 * (v0 + v1 + v2 + v3);
      switch (code) {
        case 1:
          pushSeg(bottom, left);
          break;
        case 2:
          pushSeg(right, bottom);
          break;
        case 3:
          pushSeg(right, left);
          break;
        case 4:
          pushSeg(top, right);
          break;
        case 5:
          if (avg >= iso) {
            pushSeg(top, left);
            pushSeg(bottom, right);
          } else {
            pushSeg(bottom, left);
            pushSeg(top, right);
          }
          break;
        case 6:
          pushSeg(top, bottom);
          break;
        case 7:
          pushSeg(top, left);
          break;
        case 8:
          pushSeg(left, top);
          break;
        case 9:
          pushSeg(bottom, top);
          break;
        case 10:
          if (avg >= iso) {
            pushSeg(right, top);
            pushSeg(left, bottom);
          } else {
            pushSeg(right, bottom);
            pushSeg(left, top);
          }
          break;
        case 11:
          pushSeg(right, top);
          break;
        case 12:
          pushSeg(left, right);
          break;
        case 13:
          pushSeg(bottom, right);
          break;
        case 14:
          pushSeg(left, bottom);
          break;
      }
    }
  }

  // Stitch directed segments into closed loops using exact shared edge keys
  const nextByStart = new Map<string, number[]>();
  for (let i = 0; i < segs.length; i++) {
    const k = segs[i].k0;
    const arr = nextByStart.get(k);
    if (arr) arr.push(i);
    else nextByStart.set(k, [i]);
  }

  const used = new Uint8Array(segs.length);
  const loops: Point2D[][] = [];

  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    const loop: Point2D[] = [];
    let cur = i;
    const startKey = segs[i].k0;
    let guard = segs.length + 2;

    while (guard-- > 0) {
      used[cur] = 1;
      loop.push([segs[cur].x0, segs[cur].y0]);
      const endKey = segs[cur].k1;
      if (endKey === startKey) {
        if (loop.length >= 3) {
          loops.push(loop);
        }
        break;
      }
      const candidates = nextByStart.get(endKey);
      if (!candidates) break;
      let nextIdx = -1;
      for (let c = 0; c < candidates.length; c++) {
        if (!used[candidates[c]]) {
          nextIdx = candidates[c];
          break;
        }
      }
      if (nextIdx === -1) break;
      cur = nextIdx;
    }
  }

  return loops;
}

export interface ResolvedPocketContour {
  /** Source pocket IDs merged into this strictly disjoint outer contour */
  sourcePocketIds: string[];
  /** Strictly simple CCW pocket wall contour in bin-centered mm */
  innerLoop: Point2D[];
  /** Requested pocket depth in mm (max of merged pockets) */
  depthMm: number;
  /** Requested top 45° chamfer in mm (min of merged pockets) */
  chamferMm: number;
  /** True if multiple pockets with different depths were merged */
  mergedDifferentDepths: boolean;
}

/**
 * Computes strictly simple, pairwise-disjoint outer pocket contours for all placed pockets
 * using per-cluster tight-AABB Exact Euclidean Distance Transforms + morphological closing
 * (genuinely filleting concave crevices while rounding convex corners cleanly).
 */
export function buildMergedPocketContours(
  pockets: CutoutPocket[],
  stepMm = DEFAULT_EDT_STEP_MM,
): ResolvedPocketContour[] {
  if (pockets.length === 0) return [];

  // Transform every pocket + its finger notches and compute expanded AABBs
  interface PreparedPocket {
    pocket: CutoutPocket;
    poly: Point2D[];
    notches: Array<{ x: number; y: number; r: number }>;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }

  const prepared: PreparedPocket[] = [];
  for (const p of pockets) {
    if (p.polygon.length < 3) continue;
    const poly = transformPocketPolygon(p);
    if (Math.abs(signedPolygonArea(poly)) < 1.0) continue;
    const notches = p.fingerNotches.map((n) => {
      const [nx, ny] = transformFingerNotchCenter(p, n);
      return { x: nx, y: ny, r: Math.max(4, Math.min(20, n.radiusMm)) };
    });
    const b = polygonBounds(poly);
    let minX = b.minX;
    let minY = b.minY;
    let maxX = b.maxX;
    let maxY = b.maxY;
    for (const n of notches) {
      if (n.x - n.r < minX) minX = n.x - n.r;
      if (n.x + n.r > maxX) maxX = n.x + n.r;
      if (n.y - n.r < minY) minY = n.y - n.r;
      if (n.y + n.r > maxY) maxY = n.y + n.r;
    }
    const pad = Math.max(0.2, p.clearanceMm) + CONCAVE_FILLET_MM + 1.5;
    prepared.push({
      pocket: p,
      poly,
      notches,
      minX: minX - pad,
      minY: minY - pad,
      maxX: maxX + pad,
      maxY: maxY + pad,
    });
  }

  if (prepared.length === 0) return [];

  // Group overlapping expanded AABBs into clusters via Union-Find so isolated pockets stay fast
  const parent = prepared.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      const a = prepared[i];
      const b = prepared[j];
      const gapPad = 0.6;
      if (
        a.maxX + gapPad >= b.minX &&
        b.maxX + gapPad >= a.minX &&
        a.maxY + gapPad >= b.minY &&
        b.maxY + gapPad >= a.minY
      ) {
        unite(i, j);
      }
    }
  }

  const clusterMap = new Map<number, PreparedPocket[]>();
  for (let i = 0; i < prepared.length; i++) {
    const r = find(i);
    const arr = clusterMap.get(r);
    if (arr) arr.push(prepared[i]);
    else clusterMap.set(r, [prepared[i]]);
  }

  const allContours: ResolvedPocketContour[] = [];

  for (const cluster of clusterMap.values()) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of cluster) {
      if (item.minX < minX) minX = item.minX;
      if (item.minY < minY) minY = item.minY;
      if (item.maxX > maxX) maxX = item.maxX;
      if (item.maxY > maxY) maxY = item.maxY;
    }

    const spanX = Math.max(4, maxX - minX);
    const spanY = Math.max(4, maxY - minY);
    const effStep = Math.max(stepMm, Math.max(spanX, spanY) / (MAX_EDT_DIM - 8));
    const width = Math.min(MAX_EDT_DIM, Math.ceil(spanX / effStep) + 4);
    const height = Math.min(MAX_EDT_DIM, Math.ceil(spanY / effStep) + 4);
    const originX = minX - effStep * 2;
    const originY = minY - effStep * 2;

    // Morphological closing: dilate each pocket by (clearance + R_fillet) into shared union mask M1,
    // then compute signed distance to !M1 and extract iso-contour at R_fillet.
    const m1 = new Uint8Array(width * height);
    const scratch = new Uint8Array(width * height);
    const rFillet = CONCAVE_FILLET_MM;

    for (const item of cluster) {
      scratch.fill(0);
      rasterizePolygonIntoMask(item.poly, scratch, width, height, originX, originY, effStep);
      const distSq = exactEdt2D(scratch, width, height, 1);
      const dilatePx = (Math.max(0.1, item.pocket.clearanceMm) + rFillet) / effStep;
      const dilatePxSq = dilatePx * dilatePx;
      for (let i = 0; i < m1.length; i++) {
        if (distSq[i] <= dilatePxSq) m1[i] = 1;
      }
      // Finger notches are dilated by rFillet so they smoothly blend into the pocket perimeter
      for (const n of item.notches) {
        rasterizeCircleIntoMask(n.x, n.y, n.r + rFillet, m1, width, height, originX, originY, effStep);
      }
    }

    // Signed distance field: positive inside eroded final pocket, negative outside
    const distToOutsideSq = exactEdt2D(m1, width, height, 0);
    const distToInsideSq = exactEdt2D(m1, width, height, 1);
    const sdf = new Float32Array(width * height);
    for (let i = 0; i < sdf.length; i++) {
      if (m1[i] === 1) {
        sdf[i] = Math.sqrt(distToOutsideSq[i]) * effStep - rFillet;
      } else {
        sdf[i] = -Math.sqrt(distToInsideSq[i]) * effStep - rFillet;
      }
    }

    const rawLoops = extractMarchingSquaresContours(sdf, width, height, 0, originX, originY, effStep);
    // Keep strictly positive-area outer loops (discard CW interior island holes in Milestone 1)
    const outerLoops: Point2D[][] = [];
    for (const loop of rawLoops) {
      const area = signedPolygonArea(loop);
      if (area < 4.0) continue; // Ignore interior holes (negative area) and tiny noise
      const smoothed = smoothPolygonPreserveCorners(loop, 2, 26, 1.8);
      const simplified = simplifyClosedPolygon(smoothed, 0.14, 0.35);
      if (simplified.length >= 3 && Math.abs(signedPolygonArea(simplified)) >= 4.0 && isPolygonSimple(simplified)) {
        outerLoops.push(simplified);
      }
    }

    // Discard any contour nested inside another outer contour (defensive guard against nested islands)
    const nonNested = outerLoops.filter((loop, idx) => {
      for (let j = 0; j < outerLoops.length; j++) {
        if (j === idx) continue;
        if (signedPolygonArea(outerLoops[j]) > signedPolygonArea(loop) && pointInPolygon(loop[0], outerLoops[j])) {
          return false;
        }
      }
      return true;
    });

    // Map each extracted outer loop back to the source pockets it encloses
    for (const loop of nonNested) {
      const members = cluster.filter((item) => {
        if (pointInPolygon([item.pocket.x, item.pocket.y], loop)) return true;
        return item.poly.some((pt) => pointInPolygon(pt, loop));
      });
      if (members.length === 0) continue;
      let maxDepth = 0;
      let minDepth = Infinity;
      let minChamfer = Infinity;
      for (const m of members) {
        if (m.pocket.depthMm > maxDepth) maxDepth = m.pocket.depthMm;
        if (m.pocket.depthMm < minDepth) minDepth = m.pocket.depthMm;
        if (m.pocket.chamferMm < minChamfer) minChamfer = m.pocket.chamferMm;
      }
      allContours.push({
        sourcePocketIds: members.map((m) => m.pocket.id),
        innerLoop: loop,
        depthMm: maxDepth,
        chamferMm: Number.isFinite(minChamfer) ? minChamfer : 0,
        mergedDifferentDepths: members.length > 1 && maxDepth - minDepth > 0.25,
      });
    }
  }

  return allContours;
}

/**
 * Expands a CCW pocket contour outward by `offsetMm` via miter-clamped vertex normals,
 * preserving exact 1-to-1 vertex correspondence for clean chamfer quad stitching.
 */
function expandLoopByNormals(loop: Point2D[], offsetMm: number): Point2D[] {
  const n = loop.length;
  const out: Point2D[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const prev = loop[(i - 1 + n) % n];
    const curr = loop[i];
    const next = loop[(i + 1) % n];

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    // Outward normal for a CCW loop is right-hand perpendicular: (dy, -dx)
    const n1x = e1y / l1;
    const n1y = -e1x / l1;

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = e2y / l2;
    const n2y = -e2x / l2;

    let bx = n1x + n2x;
    let by = n1y + n2y;
    const bLen = Math.hypot(bx, by);
    let scale = offsetMm;
    if (bLen < 1e-5) {
      bx = n1x;
      by = n1y;
    } else {
      bx /= bLen;
      by /= bLen;
      const cosHalf = Math.max(0.5, bx * n1x + by * n1y); // Miter clamp <= 2x
      scale = Math.min(offsetMm * 1.85, offsetMm / cosHalf);
    }
    out[i] = [curr[0] + bx * scale, curr[1] + by * scale];
  }
  return out;
}

function preservesEdgeDirection(inner: Point2D[], outer: Point2D[]): boolean {
  const n = inner.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = inner[j][0] - inner[i][0];
    const ay = inner[j][1] - inner[i][1];
    const bx = outer[j][0] - outer[i][0];
    const by = outer[j][1] - outer[i][1];
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (lb < 1e-4) return false;
    if (ax * bx + ay * by <= 0.25 * la * lb) return false;
  }
  return true;
}

/**
 * Generates a validated 1-to-1 outward top-chamfer loop for a pocket,
 * binary-searching down to the largest safe chamfer width if walls or sibling pockets are tight.
 */
export function buildSafeChamferLoop(
  innerLoop: Point2D[],
  requestedChamferMm: number,
  maxDepthChamferMm: number,
  deckPoly: Point2D[],
  siblingOuterLoops: Point2D[][],
  minDeckMarginMm = 1.0,
  minSiblingGapMm = 0.4,
): { outerLoop: Point2D[]; effectiveChamferMm: number } | null {
  const hi = Math.min(requestedChamferMm, maxDepthChamferMm);
  if (hi < 0.15) return null;

  const isValid = (d: number): Point2D[] | null => {
    const candidate = expandLoopByNormals(innerLoop, d);
    if (!preservesEdgeDirection(innerLoop, candidate)) return null;
    if (!isPolygonSimple(candidate)) return null;
    const deckCheck = measurePolygonInsideDeck(candidate, deckPoly);
    if (!deckCheck.inside || deckCheck.minClearanceMm < minDeckMarginMm) return null;
    for (let s = 0; s < siblingOuterLoops.length; s++) {
      if (minDistanceBetweenPolygons(candidate, siblingOuterLoops[s]) < minSiblingGapMm) {
        return null;
      }
    }
    return candidate;
  };

  const full = isValid(hi);
  if (full) return { outerLoop: full, effectiveChamferMm: hi };

  // 5-step binary search for largest safe chamfer >= 0.2 mm
  let lo = 0;
  let upper = hi;
  let bestLoop: Point2D[] | null = null;
  let bestD = 0;
  for (let step = 0; step < 5; step++) {
    const mid = 0.5 * (lo + upper);
    const cand = isValid(mid);
    if (cand) {
      bestLoop = cand;
      bestD = mid;
      lo = mid;
    } else {
      upper = mid;
    }
  }
  if (bestLoop && bestD >= 0.2) {
    return { outerLoop: bestLoop, effectiveChamferMm: Math.round(bestD * 100) / 100 };
  }
  return null;
}

interface RingNode {
  pt: Point2D;
  vertId: number;
  prev: RingNode;
  next: RingNode;
}

function buildLinkedRing(pts: Point2D[], verts: number[]): RingNode {
  const n = pts.length;
  const nodes: RingNode[] = new Array(n);
  for (let i = 0; i < n; i++) {
    nodes[i] = {
      pt: pts[i],
      vertId: verts[i],
      prev: null as unknown as RingNode,
      next: null as unknown as RingNode,
    };
  }
  for (let i = 0; i < n; i++) {
    nodes[i].prev = nodes[(i - 1 + n) % n];
    nodes[i].next = nodes[(i + 1) % n];
  }
  return nodes[0];
}

function samePoint(a: Point2D, b: Point2D): boolean {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy < 1e-10;
}

/**
 * Tests whether directed ray `curr -> target` lies strictly inside the CCW interior sector
 * between incoming edge `prev -> curr` and outgoing edge `curr -> next`.
 */
function isPointInVertexCone(prev: Point2D, curr: Point2D, next: Point2D, target: Point2D): boolean {
  const turn = cross2D(prev, curr, next);
  if (turn >= -1e-9) {
    // Convex (or straight) vertex: interior is strictly left of both edges
    return cross2D(curr, next, target) >= -1e-9 && cross2D(prev, curr, target) >= -1e-9;
  }
  // Reflex vertex: exterior is strictly right of both edges
  return !(cross2D(curr, next, target) < -1e-9 && cross2D(prev, curr, target) < -1e-9);
}

function pointInOrOnTriangle(p: Point2D, a: Point2D, b: Point2D, c: Point2D): boolean {
  const eps = -1e-8;
  return cross2D(a, b, p) >= eps && cross2D(b, c, p) >= eps && cross2D(c, a, p) >= eps;
}

/**
 * Triangulates a CCW outer polygon containing zero or more strictly disjoint interior hole loops
 * using David Eberly's visibility bridging + canonical-vertex-ID ear-clipping.
 * - Holes may be passed in either CCW or CW winding; they are bridged internally as CW so
 *   the solid deck interior stays consistently to the left of every directed edge.
 * - Handles duplicate bridge vertices and multiple holes bridging to the same outer vertex
 *   via strict CCW `inCone` sector selection, guaranteeing 100% half-edge manifold output.
 */
export function triangulatePolygonWithHolesCCW(
  outerPts: Point2D[],
  outerVerts: number[],
  holes: Array<{ pts: Point2D[]; verts: number[] }>,
  addTri: (a: number, b: number, c: number) => void,
): void {
  if (outerPts.length < 3) return;
  let outerHead = buildLinkedRing(outerPts, outerVerts);

  // Normalize each hole to CW winding and locate its rightmost vertex M
  const preparedHoles = holes
    .filter((h) => h.pts.length >= 3)
    .map((h) => {
      const area = signedPolygonArea(h.pts);
      const pts = area > 0 ? h.pts.slice().reverse() : h.pts.slice();
      const verts = area > 0 ? h.verts.slice().reverse() : h.verts.slice();
      let maxIdx = 0;
      for (let i = 1; i < pts.length; i++) {
        if (pts[i][0] > pts[maxIdx][0] || (pts[i][0] === pts[maxIdx][0] && pts[i][1] > pts[maxIdx][1])) {
          maxIdx = i;
        }
      }
      return { pts, verts, maxIdx, maxX: pts[maxIdx][0], maxY: pts[maxIdx][1] };
    })
    .sort((a, b) => (b.maxX !== a.maxX ? b.maxX - a.maxX : b.maxY - a.maxY));

  for (const hole of preparedHoles) {
    const M = hole.pts[hole.maxIdx];
    const mx = M[0];
    const my = M[1];

    // 1. Cast +X ray from M against every edge A -> B of the current merged ring
    let bestIx = Infinity;
    let hitEdgeA: RingNode | null = null;
    let hitEdgeB: RingNode | null = null;
    let exactHitNode: RingNode | null = null;

    let cur = outerHead;
    do {
      const next = cur.next;
      const ax = cur.pt[0];
      const ay = cur.pt[1];
      const bx = next.pt[0];
      const by = next.pt[1];

      // In a CCW outer / CW hole ring, interior is to the LEFT of edge A -> B.
      // A +X ray leaving the interior hits edges crossing upward (ay <= my <= by, by > ay).
      if (ay <= my + 1e-9 && by >= my - 1e-9 && by - ay > 1e-9) {
        const t = Math.max(0, Math.min(1, (my - ay) / (by - ay)));
        const ix = ax + t * (bx - ax);
        if (ix >= mx - 1e-7 && ix < bestIx - 1e-9) {
          bestIx = ix;
          hitEdgeA = cur;
          hitEdgeB = next;
          if (Math.abs(my - ay) <= 1e-7 && Math.abs(ix - ax) <= 1e-7) {
            exactHitNode = cur;
          } else if (Math.abs(my - by) <= 1e-7 && Math.abs(ix - bx) <= 1e-7) {
            exactHitNode = next;
          } else {
            exactHitNode = null;
          }
        }
      }
      cur = next;
    } while (cur !== outerHead);

    let visibleNode: RingNode | null = null;

    if (exactHitNode) {
      visibleNode = exactHitNode;
    } else if (hitEdgeA && hitEdgeB) {
      const I: Point2D = [bestIx, my];
      const P = hitEdgeA.pt[0] >= hitEdgeB.pt[0] ? hitEdgeA : hitEdgeB;
      visibleNode = P;

      // Build properly oriented triangle (M, I, P) for reflex testing
      const triArea = cross2D(M, I, P.pt);
      const tA = M;
      const tB = triArea >= 0 ? I : P.pt;
      const tC = triArea >= 0 ? P.pt : I;

      let bestAngle = Infinity;
      let bestDistSq = Infinity;

      let scan = outerHead;
      do {
        if (!samePoint(scan.pt, M) && !samePoint(scan.pt, P.pt) && scan.pt[0] >= mx - 1e-7) {
          // Check reflex vertex in merged loop (cross2D <= 0)
          if (cross2D(scan.prev.pt, scan.pt, scan.next.pt) <= 1e-8) {
            if (Math.abs(triArea) > 1e-10 && pointInOrOnTriangle(scan.pt, tA, tB, tC)) {
              const dx = scan.pt[0] - mx;
              const dy = Math.abs(scan.pt[1] - my);
              const angle = Math.atan2(dy, Math.max(1e-9, dx));
              const dSq = dx * dx + dy * dy;
              if (angle < bestAngle - 1e-7 || (Math.abs(angle - bestAngle) <= 1e-7 && dSq < bestDistSq)) {
                bestAngle = angle;
                bestDistSq = dSq;
                visibleNode = scan;
              }
            }
          }
        }
        scan = scan.next;
      } while (scan !== outerHead);
    }

    if (!visibleNode) {
      // Defensive fallback: pick nearest cone-visible node on the merged ring
      let bestD = Infinity;
      let scan = outerHead;
      do {
        if (isPointInVertexCone(scan.prev.pt, scan.pt, scan.next.pt, M)) {
          const dSq = (scan.pt[0] - mx) ** 2 + (scan.pt[1] - my) ** 2;
          if (dSq < bestD) {
            bestD = dSq;
            visibleNode = scan;
          }
        }
        scan = scan.next;
      } while (scan !== outerHead);
    }
    if (!visibleNode) continue;

    // 2. Shared-vertex cone disambiguation (Audit Fix P0-2):
    // If `visibleNode`'s vertex already appears multiple times in the merged ring,
    // pick the unique occurrence whose CCW interior cone contains ray `O -> M`.
    let spliceTarget = visibleNode;
    if (!isPointInVertexCone(spliceTarget.prev.pt, spliceTarget.pt, spliceTarget.next.pt, M)) {
      let scan = outerHead;
      do {
        if (
          (scan.vertId === visibleNode.vertId || samePoint(scan.pt, visibleNode.pt)) &&
          isPointInVertexCone(scan.prev.pt, scan.pt, scan.next.pt, M)
        ) {
          spliceTarget = scan;
          break;
        }
        scan = scan.next;
      } while (scan !== outerHead);
    }

    // 3. Splice CW hole ring into spliceTarget at O <-> M with exact shared canonical vertex IDs
    const holeRing = buildLinkedRing(hole.pts, hole.verts);
    let holeStart = holeRing;
    for (let step = 0; step < hole.maxIdx; step++) {
      holeStart = holeStart.next;
    }
    const holeEnd = holeStart.prev;

    const holeDup: RingNode = {
      pt: holeStart.pt,
      vertId: holeStart.vertId,
      prev: holeEnd,
      next: null as unknown as RingNode,
    };
    const outerDup: RingNode = {
      pt: spliceTarget.pt,
      vertId: spliceTarget.vertId,
      prev: holeDup,
      next: spliceTarget.next,
    };

    holeDup.next = outerDup;
    spliceTarget.next.prev = outerDup;
    spliceTarget.next = holeStart;
    holeStart.prev = spliceTarget;
    holeEnd.next = holeDup;
  }

  // 4. Ear-clip the single merged ring using canonical vertex IDs for reflex checks (Audit Fix P0-2)
  let count = 0;
  let p = outerHead;
  do {
    count++;
    p = p.next;
  } while (p !== outerHead);

  let guard = count * count + 20;
  while (count > 3 && guard-- > 0) {
    // Gather reflex nodes
    const reflex: RingNode[] = [];
    let scan = outerHead;
    for (let i = 0; i < count; i++) {
      if (cross2D(scan.prev.pt, scan.pt, scan.next.pt) <= 1e-8) {
        reflex.push(scan);
      }
      scan = scan.next;
    }

    let bestEar: RingNode | null = null;
    let bestScore = Infinity;

    scan = outerHead;
    for (let i = 0; i < count; i++) {
      const prev = scan.prev;
      const next = scan.next;
      const area2 = cross2D(prev.pt, scan.pt, next.pt);
      if (area2 > 1e-8 && prev.vertId !== scan.vertId && scan.vertId !== next.vertId && prev.vertId !== next.vertId) {
        let blocked = false;
        for (let r = 0; r < reflex.length; r++) {
          const rn = reflex[r];
          // Skip by canonical vertex ID AND coordinate equality (duplicate bridge endpoints!)
          if (
            rn.vertId === prev.vertId ||
            rn.vertId === scan.vertId ||
            rn.vertId === next.vertId ||
            samePoint(rn.pt, prev.pt) ||
            samePoint(rn.pt, scan.pt) ||
            samePoint(rn.pt, next.pt)
          ) {
            continue;
          }
          if (pointInOrOnTriangle(rn.pt, prev.pt, scan.pt, next.pt)) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          const diagSq = (next.pt[0] - prev.pt[0]) ** 2 + (next.pt[1] - prev.pt[1]) ** 2;
          if (diagSq < bestScore) {
            bestScore = diagSq;
            bestEar = scan;
          }
        }
      }
      scan = scan.next;
    }

    if (!bestEar) {
      // Degenerate collinear fallback: clip highest cross-product node with distinct verts
      let maxCr = -Infinity;
      scan = outerHead;
      for (let i = 0; i < count; i++) {
        const cr = cross2D(scan.prev.pt, scan.pt, scan.next.pt);
        if (cr > maxCr) {
          maxCr = cr;
          bestEar = scan;
        }
        scan = scan.next;
      }
    }
    if (!bestEar) break;

    const prev = bestEar.prev;
    const next = bestEar.next;
    if (prev.vertId !== bestEar.vertId && bestEar.vertId !== next.vertId && prev.vertId !== next.vertId) {
      addTri(prev.vertId, bestEar.vertId, next.vertId);
    }

    prev.next = next;
    next.prev = prev;
    if (bestEar === outerHead) outerHead = next;
    count--;
  }

  if (count === 3) {
    const a = outerHead;
    const b = a.next;
    const c = b.next;
    if (a.vertId !== b.vertId && b.vertId !== c.vertId && a.vertId !== c.vertId) {
      addTri(a.vertId, b.vertId, c.vertId);
    }
  }
}

/**
 * Analyzes every cutout pocket against the bin's exact inner deck boundary and floor height,
 * returning structured real-time fit & printability warnings for the 2D Arrange canvas.
 */
export function analyzeCutoutFit(
  bin: BinConfig,
  deckPoly: Point2D[],
  minWallMm = 1.6,
): CutoutFitIssue[] {
  const pockets = bin.cutouts ?? [];
  if (pockets.length === 0) return [];
  const issues: CutoutFitIssue[] = [];
  const { bodyHeight } = computeBinHeights(bin);
  const maxDepth = Math.max(2, bodyHeight - GF.FLOOR_Z);

  const contours = buildMergedPocketContours(pockets);
  const pocketById = new Map(pockets.map((p) => [p.id, p]));

  for (const p of pockets) {
    if (p.depthMm > maxDepth + 0.25) {
      issues.push({
        pocketId: p.id,
        kind: 'depth_clamped',
        severity: 'warning',
        message: `"${p.name}" depth (${p.depthMm.toFixed(1)} mm) exceeds bin depth (${maxDepth.toFixed(1)} mm) — clamped above floor`,
      });
    }
  }

  for (const c of contours) {
    if (c.mergedDifferentDepths) {
      for (const pid of c.sourcePocketIds) {
        const p = pocketById.get(pid);
        issues.push({
          pocketId: pid,
          kind: 'pocket_overlap',
          severity: 'warning',
          message: `"${p?.name ?? 'Part'}" overlaps a pocket of different depth — merged at ${c.depthMm.toFixed(1)} mm`,
        });
      }
    }

    const deckCheck = measurePolygonInsideDeck(c.innerLoop, deckPoly);
    if (!deckCheck.inside || deckCheck.minClearanceMm < 0.8) {
      for (const pid of c.sourcePocketIds) {
        const p = pocketById.get(pid);
        issues.push({
          pocketId: pid,
          kind: 'out_of_bounds',
          severity: 'error',
          clearanceMm: Math.round(deckCheck.minClearanceMm * 10) / 10,
          message: `"${p?.name ?? 'Part'}" crosses the bin rim — nudge inward or expand bin grid`,
        });
      }
    } else if (deckCheck.minClearanceMm < minWallMm) {
      for (const pid of c.sourcePocketIds) {
        const p = pocketById.get(pid);
        issues.push({
          pocketId: pid,
          kind: 'thin_wall',
          severity: 'warning',
          clearanceMm: Math.round(deckCheck.minClearanceMm * 10) / 10,
          message: `"${p?.name ?? 'Part'}" wall is ${deckCheck.minClearanceMm.toFixed(1)} mm (< ${minWallMm.toFixed(1)} mm recommended)`,
        });
      }
    }
  }

  // Pairwise thin-bridge check between distinct contours
  for (let i = 0; i < contours.length; i++) {
    for (let j = i + 1; j < contours.length; j++) {
      const gap = minDistanceBetweenPolygons(contours[i].innerLoop, contours[j].innerLoop);
      if (gap < minWallMm) {
        const pid = contours[i].sourcePocketIds[0];
        const p = pocketById.get(pid);
        issues.push({
          pocketId: pid,
          kind: 'thin_wall',
          severity: 'warning',
          clearanceMm: Math.round(gap * 10) / 10,
          message: `Wall between "${p?.name ?? 'Part'}" and neighbor is ${gap.toFixed(1)} mm (< ${minWallMm.toFixed(1)} mm)`,
        });
      }
    }
  }

  return issues;
}

export interface AutoFitResult {
  gridX: number;
  gridY: number;
  cells?: CellCoord[];
  cutouts: CutoutPocket[];
  suggestedU: number;
  fits: boolean;
}

/**
 * Automatically fits one or more cutout pockets into the smallest valid Gridfinity
 * rectangle or tight L/T/U polyomino footprint (≤ 7×7), testing 15° rotation angles
 * for single-part layouts and centering the arrangement cleanly.
 */
export function autoFitBinForCutouts(
  bin: BinConfig,
  mode: 'rect' | 'polyomino',
  getDeckPoly: (candBin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells' | 'stackable'>) => Point2D[],
): AutoFitResult {
  const origCutouts = cloneCutouts(bin.cutouts) ?? [];
  if (origCutouts.length === 0) {
    return {
      gridX: bin.gridX,
      gridY: bin.gridY,
      cells: bin.cells,
      cutouts: [],
      suggestedU: bin.useCustomU ? bin.customU : bin.heightPreset === 'half' ? 3 : 6,
      fits: true,
    };
  }

  const maxDepth = origCutouts.reduce((m, p) => Math.max(m, p.depthMm), 10);
  const suggestedU = Math.max(2, Math.min(12, Math.ceil((maxDepth + GF.FLOOR_Z + 1.0) / GF.UNIT_Z)));
  const safeRimInset = (bin.stackable ? GF.LIP_SHELF_INSET : GF.WALL_THICKNESS) + 2.2;

  // Test rotation angles for single-pocket layouts (preserves multi-part relative layout at 0°/90°)
  const testAngles =
    origCutouts.length === 1 ? [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165] : [0, 90];

  let bestScore = Infinity;
  let bestResult: AutoFitResult | null = null;

  for (const deltaDeg of testAngles) {
    const rad = (deltaDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    // Rotate pockets around their collective origin
    const rotatedPockets: CutoutPocket[] = origCutouts.map((p) => {
      if (origCutouts.length === 1) {
        return {
          ...p,
          x: 0,
          y: 0,
          rotationDeg: ((p.rotationDeg + deltaDeg) % 360 + 360) % 360,
        };
      }
      return {
        ...p,
        x: p.x * cos - p.y * sin,
        y: p.x * sin + p.y * cos,
        rotationDeg: ((p.rotationDeg + deltaDeg) % 360 + 360) % 360,
      };
    });

    const contours = buildMergedPocketContours(rotatedPockets);
    if (contours.length === 0) continue;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const c of contours) {
      const b = polygonBounds(c.innerLoop);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }

    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const neededW = spanX + 2 * (safeRimInset + 0.8);
    const neededH = spanY + 2 * (safeRimInset + 0.8);

    const gridX = Math.max(1, Math.min(7, Math.ceil((neededW + GF.CLEARANCE_XY) / GF.PITCH)));
    const gridY = Math.max(1, Math.min(7, Math.ceil((neededH + GF.CLEARANCE_XY) / GF.PITCH)));

    const centeredPockets = rotatedPockets.map((p) => ({
      ...p,
      x: Math.round((p.x - cx) * 100) / 100,
      y: Math.round((p.y - cy) * 100) / 100,
    }));
    const centeredContours = contours.map((c) => ({
      ...c,
      innerLoop: c.innerLoop.map(([x, y]): Point2D => [x - cx, y - cy]),
    }));

    if (mode === 'rect') {
      const deckPoly = getDeckPoly({ gridX, gridY, cells: undefined, stackable: bin.stackable });
      const allInside = centeredContours.every((c) => {
        const chk = measurePolygonInsideDeck(c.innerLoop, deckPoly);
        return chk.inside && chk.minClearanceMm >= 1.6;
      });
      const cellCount = gridX * gridY;
      const score = (allInside ? 0 : 1000) + cellCount * 10 + Math.abs(gridX - gridY) * 0.2 + (deltaDeg % 90 === 0 ? 0 : 0.5);
      if (score < bestScore) {
        bestScore = score;
        bestResult = {
          gridX,
          gridY,
          cells: undefined,
          cutouts: centeredPockets,
          suggestedU,
          fits: allInside,
        };
      }
      continue;
    }

    // Polyomino mode: search sub-cell grid phase offsets (dx, dy) so L/T/U beams align
    // cleanly into grid rows/columns instead of straddling cell seams!
    const margin = safeRimInset + 0.6;
    const slackX = Math.max(0, gridX * GF.PITCH - GF.CLEARANCE_XY - 2 * safeRimInset - spanX);
    const slackY = Math.max(0, gridY * GF.PITCH - GF.CLEARANCE_XY - 2 * safeRimInset - spanY);
    const maxShiftX = Math.min(16, slackX * 0.5);
    const maxShiftY = Math.min(16, slackY * 0.5);
    const xShifts = maxShiftX > 2 ? [-maxShiftX, 0, maxShiftX] : [0];
    const yShifts = maxShiftY > 2 ? [-maxShiftY, 0, maxShiftY] : [0];

    for (const sx of xShifts) {
      for (const sy of yShifts) {
        const trialContours = centeredContours.map((c) => ({
          ...c,
          innerLoop: c.innerLoop.map(([x, y]): Point2D => [x + sx, y + sy]),
        }));
        const trialPockets = centeredPockets.map((p) => ({
          ...p,
          x: Math.round((p.x + sx) * 100) / 100,
          y: Math.round((p.y + sy) * 100) / 100,
        }));

        const occupiedCells: CellCoord[] = [];
        for (let gy = 0; gy < gridY; gy++) {
          for (let gx = 0; gx < gridX; gx++) {
            const cellMinX = (-gridX / 2 + gx) * GF.PITCH - margin;
            const cellMaxX = (-gridX / 2 + gx + 1) * GF.PITCH + margin;
            const cellMinY = (-gridY / 2 + gy) * GF.PITCH - margin;
            const cellMaxY = (-gridY / 2 + gy + 1) * GF.PITCH + margin;
            const cellRect: Point2D[] = [
              [cellMinX, cellMinY],
              [cellMaxX, cellMinY],
              [cellMaxX, cellMaxY],
              [cellMinX, cellMaxY],
            ];
            const touches = trialContours.some((c) => polygonsOverlapOrTouch(c.innerLoop, cellRect));
            if (touches) occupiedCells.push([gx, gy]);
          }
        }

        if (occupiedCells.length === 0) continue;
        const clean = sanitizePolyominoCells(occupiedCells, 7);
        const isCustom = clean.cells.length < clean.gridX * clean.gridY;

        const oldOrigMinX = (-gridX / 2) * GF.PITCH;
        const oldOrigMinY = (-gridY / 2) * GF.PITCH;
        let occMinGx = Infinity;
        let occMinGy = Infinity;
        for (const [gx, gy] of occupiedCells) {
          if (gx < occMinGx) occMinGx = gx;
          if (gy < occMinGy) occMinGy = gy;
        }
        const newOrigMinX = (-clean.gridX / 2) * GF.PITCH;
        const newOrigMinY = (-clean.gridY / 2) * GF.PITCH;
        const shiftX = newOrigMinX - (oldOrigMinX + occMinGx * GF.PITCH);
        const shiftY = newOrigMinY - (oldOrigMinY + occMinGy * GF.PITCH);

        const shiftedPockets = trialPockets.map((p) => ({
          ...p,
          x: Math.round((p.x + shiftX) * 100) / 100,
          y: Math.round((p.y + shiftY) * 100) / 100,
        }));
        const shiftedContours = trialContours.map((c) => ({
          ...c,
          innerLoop: c.innerLoop.map(([x, y]): Point2D => [x + shiftX, y + shiftY]),
        }));

        const candCells = isCustom ? clean.cells : undefined;
        const deckPoly = getDeckPoly({
          gridX: clean.gridX,
          gridY: clean.gridY,
          cells: candCells,
          stackable: bin.stackable,
        });
        const allInside = shiftedContours.every((c) => {
          const chk = measurePolygonInsideDeck(c.innerLoop, deckPoly);
          return chk.inside && chk.minClearanceMm >= 1.6;
        });

        const cellCount = getBinCells({ gridX: clean.gridX, gridY: clean.gridY, cells: candCells }).length;
        const score =
          (allInside ? 0 : 1000) +
          cellCount * 10 +
          Math.abs(clean.gridX - clean.gridY) * 0.1 +
          (deltaDeg % 90 === 0 ? 0 : 0.5);
        if (score < bestScore) {
          bestScore = score;
          bestResult = {
            gridX: clean.gridX,
            gridY: clean.gridY,
            cells: candCells,
            cutouts: shiftedPockets,
            suggestedU,
            fits: allInside,
          };
        }
      }
    }

    // Also score the full bounding rectangle as a guaranteed valid fallback
    const rectDeckPoly = getDeckPoly({ gridX, gridY, cells: undefined, stackable: bin.stackable });
    const rectInside = centeredContours.every((c) => {
      const chk = measurePolygonInsideDeck(c.innerLoop, rectDeckPoly);
      return chk.inside && chk.minClearanceMm >= 1.6;
    });
    const rectScore = (rectInside ? 0 : 1000) + gridX * gridY * 10 + (deltaDeg % 90 === 0 ? 0 : 0.5);
    if (rectScore < bestScore) {
      bestScore = rectScore;
      bestResult = {
        gridX,
        gridY,
        cells: undefined,
        cutouts: centeredPockets,
        suggestedU,
        fits: rectInside,
      };
    }
  }

  return (
    bestResult ?? {
      gridX: bin.gridX,
      gridY: bin.gridY,
      cells: bin.cells,
      cutouts: origCutouts,
      suggestedU,
      fits: false,
    }
  );
}
