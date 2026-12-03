import {
  FIDUCIAL_CODES_4X4,
  popcount16,
  rotateCode4x4CW,
  type CalibrationMatSpec,
} from './calibrationMat';
import type { Point2D } from './types';

export interface DetectedMarker {
  id: number;
  /** Image-space (u, v) sub-pixel corners aligned to canonical [TL, TR, BR, BL] of MatMarkerSpec */
  corners: [Point2D, Point2D, Point2D, Point2D];
  hammingDistance: number;
  contrast: number;
}

interface DictEntry {
  id: number;
  rot: number; // 0..3 CW rotations
  code: number;
}

const ROTATED_DICTIONARY: DictEntry[] = (() => {
  const list: DictEntry[] = [];
  for (let id = 0; id < FIDUCIAL_CODES_4X4.length; id++) {
    let code = FIDUCIAL_CODES_4X4[id];
    for (let rot = 0; rot < 4; rot++) {
      list.push({ id, rot, code });
      code = rotateCode4x4CW(code);
    }
  }
  return list;
})();

/**
 * Converts RGBA ImageData buffer to 8-bit luminance (`Uint8Array`).
 */
export function rgbaToGrayscale(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    gray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return gray;
}

/**
 * Solves an N×N linear system `A x = b` via Gaussian elimination with partial pivoting.
 * Shared helper across fiducial quad homography and multi-view camera calibration.
 */
export function solveLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      M[r * (n + 1) + c] = A[r * n + c];
    }
    M[r * (n + 1) + n] = b[r];
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col * (n + 1) + col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * (n + 1) + col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;

    if (pivotRow !== col) {
      for (let c = col; c <= n; c++) {
        const tmp = M[col * (n + 1) + c];
        M[col * (n + 1) + c] = M[pivotRow * (n + 1) + c];
        M[pivotRow * (n + 1) + c] = tmp;
      }
    }

    const pivot = M[col * (n + 1) + col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r * (n + 1) + col] / pivot;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r * (n + 1) + c] -= factor * M[col * (n + 1) + c];
      }
    }
  }

  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let sum = M[r * (n + 1) + n];
    for (let c = r + 1; c < n; c++) {
      sum -= M[r * (n + 1) + c] * x[c];
    }
    x[r] = sum / M[r * (n + 1) + r];
    if (!Number.isFinite(x[r])) return null;
  }
  return x;
}

/**
 * Computes exact 3×3 homography mapping `[0,0],[1,0],[1,1],[0,1]` to 4 image corners.
 */
function computeUnitSquareHomography(corners: [Point2D, Point2D, Point2D, Point2D]): Float64Array | null {
  const src: Point2D[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  const A = new Float64Array(64);
  const b = new Float64Array(8);
  for (let i = 0; i < 4; i++) {
    const [sx, sy] = src[i];
    const [dx, dy] = corners[i];
    const r0 = i * 2;
    const r1 = r0 + 1;
    A[r0 * 8 + 0] = sx;
    A[r0 * 8 + 1] = sy;
    A[r0 * 8 + 2] = 1;
    A[r0 * 8 + 6] = -dx * sx;
    A[r0 * 8 + 7] = -dx * sy;
    b[r0] = dx;

    A[r1 * 8 + 3] = sx;
    A[r1 * 8 + 4] = sy;
    A[r1 * 8 + 5] = 1;
    A[r1 * 8 + 6] = -dy * sx;
    A[r1 * 8 + 7] = -dy * sy;
    b[r1] = dy;
  }
  const h = solveLinearSystem(A, b, 8);
  if (!h) return null;
  return new Float64Array([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]);
}

function sampleBilinearGray(gray: Uint8Array, width: number, height: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(width - 1.001, x));
  const cy = Math.max(0, Math.min(height - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const i00 = y0 * width + x0;
  const g00 = gray[i00];
  const g10 = gray[i00 + 1];
  const g01 = gray[i00 + width];
  const g11 = gray[i00 + width + 1];
  return (g00 * (1 - fx) + g10 * fx) * (1 - fy) + (g01 * (1 - fx) + g11 * fx) * fy;
}

/**
 * Fits a 2D line `nx * x + ny * y + d = 0` via total least squares (PCA) to a set of points.
 */
function fitLineTLS(pts: Point2D[]): [number, number, number] | null {
  const n = pts.length;
  if (n < 2) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += pts[i][0];
    my += pts[i][1];
  }
  mx /= n;
  my /= n;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = pts[i][0] - mx;
    const dy = pts[i][1] - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }

  // Eigenvector corresponding to smallest eigenvalue of 2×2 covariance matrix is the line normal
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const tx = Math.cos(theta);
  const ty = Math.sin(theta);
  // Check which eigenvector has smaller variance
  const v1 = tx * tx * sxx + 2 * tx * ty * sxy + ty * ty * syy;
  const nx0 = -ty;
  const ny0 = tx;
  const v2 = nx0 * nx0 * sxx + 2 * nx0 * ny0 * sxy + ny0 * ny0 * syy;
  const nx = v2 <= v1 ? nx0 : tx;
  const ny = v2 <= v1 ? ny0 : ty;
  const d = -(nx * mx + ny * my);
  return [nx, ny, d];
}

function intersectLines(l1: [number, number, number], l2: [number, number, number]): Point2D | null {
  const det = l1[0] * l2[1] - l1[1] * l2[0];
  if (Math.abs(det) < 1e-6) return null;
  const x = (l1[1] * l2[2] - l2[1] * l1[2]) / det;
  const y = (l2[0] * l1[2] - l1[0] * l2[2]) / det;
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/**
 * Refines 4 rough marker quad corners to sub-pixel precision (~0.1 px) by sampling peak
 * black-to-white edge gradients along each of the 4 straight sides and intersecting TLS lines.
 */
function refineQuadCornersSubPixel(
  gray: Uint8Array,
  width: number,
  height: number,
  quad: [Point2D, Point2D, Point2D, Point2D],
): [Point2D, Point2D, Point2D, Point2D] {
  const lines: Array<[number, number, number] | null> = [null, null, null, null];

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 8) return quad;
    // Outward normal for a CW quad in Y-down image coordinates is (dy/len, -dx/len)
    const nx = dy / len;
    const ny = -dx / len;
    const edgePts: Point2D[] = [];
    const numSamples = Math.min(13, Math.max(7, Math.floor(len / 3)));

    for (let s = 0; s < numSamples; s++) {
      const frac = 0.16 + (0.68 * s) / Math.max(1, numSamples - 1);
      const sx = a[0] + dx * frac;
      const sy = a[1] + dy * frac;

      // Evaluate directional gradient along normal from -3.5..+3.5 px (dark inside -> bright outside)
      let weightSum = 0;
      let offsetSum = 0;
      let maxGrad = 0;
      const grads: Array<{ off: number; g: number }> = [];
      for (let step = -7; step <= 7; step++) {
        const off = step * 0.5;
        const gOut = sampleBilinearGray(gray, width, height, sx + nx * (off + 0.5), sy + ny * (off + 0.5));
        const gIn = sampleBilinearGray(gray, width, height, sx + nx * (off - 0.5), sy + ny * (off - 0.5));
        const grad = gOut - gIn; // Positive when stepping from black marker into white quiet zone
        if (grad > maxGrad) maxGrad = grad;
        grads.push({ off, g: grad });
      }
      if (maxGrad < 12) continue;
      const cutoff = maxGrad * 0.45;
      for (let k = 0; k < grads.length; k++) {
        if (grads[k].g >= cutoff) {
          const w = grads[k].g * grads[k].g;
          weightSum += w;
          offsetSum += grads[k].off * w;
        }
      }
      if (weightSum > 0) {
        const bestOff = offsetSum / weightSum;
        edgePts.push([sx + nx * bestOff, sy + ny * bestOff]);
      }
    }

    if (edgePts.length >= 4) {
      lines[e] = fitLineTLS(edgePts);
    }
  }

  const out: [Point2D, Point2D, Point2D, Point2D] = [
    [quad[0][0], quad[0][1]],
    [quad[1][0], quad[1][1]],
    [quad[2][0], quad[2][1]],
    [quad[3][0], quad[3][1]],
  ];

  for (let i = 0; i < 4; i++) {
    const lPrev = lines[(i + 3) % 4];
    const lCurr = lines[i];
    if (!lPrev || !lCurr) continue;
    const pt = intersectLines(lPrev, lCurr);
    if (!pt) continue;
    const shiftSq = (pt[0] - quad[i][0]) ** 2 + (pt[1] - quad[i][1]) ** 2;
    if (shiftSq <= 9.0) {
      // Max 3.0 px refinement guard
      out[i] = pt;
    }
  }

  return out;
}

/**
 * Ensures quad corners are ordered visually CW in Y-down image space (`cross > 0`).
 */
function orientQuadCWImageSpace(pts: [Point2D, Point2D, Point2D, Point2D]): [Point2D, Point2D, Point2D, Point2D] | null {
  // Signed area in Y-down coordinates: positive = CW visually!
  let area2 = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  const ordered: [Point2D, Point2D, Point2D, Point2D] =
    area2 >= 0 ? [pts[0], pts[1], pts[2], pts[3]] : [pts[0], pts[3], pts[2], pts[1]];

  // Verify strict convexity and non-degenerate edge lengths
  for (let i = 0; i < 4; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % 4];
    const c = ordered[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cr <= 12) return null;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 9) return null;
  }
  return ordered;
}

/**
 * Fits a 4-corner convex quadrilateral to a dark connected component's boundary pixels.
 */
function fitQuadToBoundary(boundary: Point2D[]): [Point2D, Point2D, Point2D, Point2D] | null {
  const n = boundary.length;
  if (n < 16) return null;

  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    cx += boundary[i][0];
    cy += boundary[i][1];
  }
  cx /= n;
  cy /= n;

  // Pick corner 0 farthest from centroid
  let i0 = 0;
  let maxD = -1;
  for (let i = 0; i < n; i++) {
    const d = (boundary[i][0] - cx) ** 2 + (boundary[i][1] - cy) ** 2;
    if (d > maxD) {
      maxD = d;
      i0 = i;
    }
  }
  const p0 = boundary[i0];

  // Pick opposite corner 2 farthest from p0
  let i2 = 0;
  maxD = -1;
  for (let i = 0; i < n; i++) {
    const d = (boundary[i][0] - p0[0]) ** 2 + (boundary[i][1] - p0[1]) ** 2;
    if (d > maxD) {
      maxD = d;
      i2 = i;
    }
  }
  const p2 = boundary[i2];

  // Pick corners 1 and 3 maximizing signed perpendicular distance on each side of diagonal p0->p2
  const dx = p2[0] - p0[0];
  const dy = p2[1] - p0[1];
  let i1 = -1;
  let i3 = -1;
  let maxPos = 0;
  let minNeg = 0;
  for (let i = 0; i < n; i++) {
    const cr = dx * (boundary[i][1] - p0[1]) - dy * (boundary[i][0] - p0[0]);
    if (cr > maxPos) {
      maxPos = cr;
      i1 = i;
    }
    if (cr < minNeg) {
      minNeg = cr;
      i3 = i;
    }
  }
  if (i1 < 0 || i3 < 0) return null;

  // 2 passes of greedy area maximization to snap corners onto exact true quad vertices
  const idxs = [i0, i1, i2, i3];
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k < 4; k++) {
      const prev = boundary[idxs[(k + 3) % 4]];
      const next = boundary[idxs[(k + 1) % 4]];
      const ex = next[0] - prev[0];
      const ey = next[1] - prev[1];
      const curPt = boundary[idxs[k]];
      const curSign = Math.sign(ex * (curPt[1] - prev[1]) - ey * (curPt[0] - prev[0])) || 1;
      let bestI = idxs[k];
      let bestVal = -Infinity;
      for (let i = 0; i < n; i++) {
        const val = curSign * (ex * (boundary[i][1] - prev[1]) - ey * (boundary[i][0] - prev[0]));
        if (val > bestVal) {
          bestVal = val;
          bestI = i;
        }
      }
      idxs[k] = bestI;
    }
  }

  const quad = orientQuadCWImageSpace([
    boundary[idxs[0]],
    boundary[idxs[1]],
    boundary[idxs[2]],
    boundary[idxs[3]],
  ]);
  if (!quad) return null;

  // Verify boundary fits the 4 quad edges tightly (reject circles / tools / irregular blobs)
  let minEdgeLen = Infinity;
  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < minEdgeLen) minEdgeLen = l;
  }

  let errSum = 0;
  const stride = Math.max(1, Math.floor(n / 60));
  let samples = 0;
  for (let i = 0; i < n; i += stride) {
    const pt = boundary[i];
    let minDist = Infinity;
    for (let e = 0; e < 4; e++) {
      const a = quad[e];
      const b = quad[(e + 1) % 4];
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const lSq = ex * ex + ey * ey || 1;
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * ex + (pt[1] - a[1]) * ey) / lSq));
      const d = Math.hypot(pt[0] - (a[0] + t * ex), pt[1] - (a[1] + t * ey));
      if (d < minDist) minDist = d;
    }
    errSum += minDist;
    samples++;
  }
  const meanErr = errSum / Math.max(1, samples);
  if (meanErr > Math.max(2.6, minEdgeLen * 0.14)) return null;

  return quad;
}

/**
 * Decodes a candidate CW image-space marker quad against the 12-marker 4×4 dictionary.
 */
function decodeMarkerQuad(
  gray: Uint8Array,
  width: number,
  height: number,
  rawQuad: [Point2D, Point2D, Point2D, Point2D],
): DetectedMarker | null {
  const quad = refineQuadCornersSubPixel(gray, width, height, rawQuad);
  const H = computeUnitSquareHomography(quad);
  if (!H) return null;

  // Sample 6×6 cells using a 3×3 sub-kernel centered in each cell
  const cells = new Float32Array(36);
  const subOffsets = [0.35, 0.5, 0.65];

  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      let sum = 0;
      for (let sr = 0; sr < 3; sr++) {
        const v = (r + subOffsets[sr]) / 6;
        for (let sc = 0; sc < 3; sc++) {
          const u = (c + subOffsets[sc]) / 6;
          const denom = H[6] * u + H[7] * v + H[8];
          const px = (H[0] * u + H[1] * v + H[2]) / denom;
          const py = (H[3] * u + H[4] * v + H[5]) / denom;
          sum += sampleBilinearGray(gray, width, height, px, py);
        }
      }
      cells[r * 6 + c] = sum / 9;
    }
  }

  // Compute dark border baseline vs bright interior signal
  let borderSum = 0;
  let borderMax = 0;
  let innerMax = 0;
  let innerMin = 255;
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      const val = cells[r * 6 + c];
      if (r === 0 || r === 5 || c === 0 || c === 5) {
        borderSum += val;
        if (val > borderMax) borderMax = val;
      } else {
        if (val > innerMax) innerMax = val;
        if (val < innerMin) innerMin = val;
      }
    }
  }

  const borderMean = borderSum / 20;
  const contrast = innerMax - Math.min(borderMean, innerMin);
  if (contrast < 22) return null;

  const thresh = 0.5 * (Math.min(borderMean, innerMin) + innerMax);

  // Verify solid black 1-cell border (>= 18 of 20 border cells dark)
  let borderDark = 0;
  for (let r = 0; r < 6; r++) {
    for (let c = 0; c < 6; c++) {
      if (r === 0 || r === 5 || c === 0 || c === 5) {
        if (cells[r * 6 + c] < thresh) borderDark++;
      }
    }
  }
  if (borderDark < 18) return null;

  // Read 4×4 interior bit payload
  let sampledCode = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      if (cells[(r + 1) * 6 + (c + 1)] >= thresh) {
        sampledCode |= 1 << (r * 4 + c);
      }
    }
  }

  // Match against 48 rotational codewords (Hamming <= 1 -> 3-bit rejection margin!)
  let bestEntry: DictEntry | null = null;
  let bestDist = 16;
  for (let i = 0; i < ROTATED_DICTIONARY.length; i++) {
    const entry = ROTATED_DICTIONARY[i];
    const dist = popcount16(sampledCode ^ entry.code);
    if (dist < bestDist) {
      bestDist = dist;
      bestEntry = entry;
      if (dist === 0) break;
    }
  }

  if (!bestEntry || bestDist > 1) return null;

  // Rotate corners cyclically by `bestEntry.rot` so corners[0..3] align exactly to [TL, TR, BR, BL]
  const rot = bestEntry.rot;
  const aligned: [Point2D, Point2D, Point2D, Point2D] = [
    quad[rot % 4],
    quad[(rot + 1) % 4],
    quad[(rot + 2) % 4],
    quad[(rot + 3) % 4],
  ];

  return {
    id: bestEntry.id,
    corners: aligned,
    hammingDistance: bestDist,
    contrast,
  };
}

/**
 * Extracts dark connected-component outer boundary quads at a given adaptive threshold bias.
 */
function findCandidateQuadsAtThreshold(
  gray: Uint8Array,
  integral: Float64Array,
  width: number,
  height: number,
  radius: number,
  bias: number,
): Array<[Point2D, Point2D, Point2D, Point2D]> {
  const n = width * height;
  const binary = new Uint8Array(n);
  const w1 = width + 1;

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const r0 = y0 * w1;
    const r1 = y1 * w1;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = integral[r1 + x1] - integral[r0 + x1] - integral[r1 + x0] + integral[r0 + x0];
      if (gray[rowOff + x] * area < sum - bias * area) {
        binary[rowOff + x] = 1;
      }
    }
  }

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const minArea = Math.max(100, Math.round(n * 0.00018));
  const maxArea = Math.round(n * 0.14);
  const quads: Array<[Point2D, Point2D, Point2D, Point2D]> = [];

  for (let startIdx = 0; startIdx < n; startIdx++) {
    if (binary[startIdx] === 0 || visited[startIdx] === 1) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    visited[startIdx] = 1;

    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    const borderPts: Point2D[] = [];

    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % width;
      const cy = (cur - cx) / width;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      let isBorder = cx === 0 || cy === 0 || cx === width - 1 || cy === height - 1;

      // 4-connected neighbors
      if (cx > 0) {
        const nb = cur - 1;
        if (binary[nb] === 0) isBorder = true;
        else if (!visited[nb]) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (cx + 1 < width) {
        const nb = cur + 1;
        if (binary[nb] === 0) isBorder = true;
        else if (!visited[nb]) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (cy > 0) {
        const nb = cur - width;
        if (binary[nb] === 0) isBorder = true;
        else if (!visited[nb]) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }
      if (cy + 1 < height) {
        const nb = cur + width;
        if (binary[nb] === 0) isBorder = true;
        else if (!visited[nb]) {
          visited[nb] = 1;
          queue[tail++] = nb;
        }
      }

      if (isBorder && borderPts.length < 4000) {
        borderPts.push([cx, cy]);
      }
    }

    const compArea = tail;
    if (compArea < minArea || compArea > maxArea) continue;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (bw < 12 || bh < 12) continue;
    const aspect = bw / bh;
    if (aspect < 0.25 || aspect > 4.0) continue;
    // Markers have ~60-85% black area (outer black border + ~50% inner dark cells)
    const fillRatio = compArea / (bw * bh);
    if (fillRatio < 0.24 || fillRatio > 0.96) continue;

    // Keep outer convex-hull-adjacent perimeter points by discarding strictly interior hole borders
    const quad = fitQuadToBoundary(borderPts);
    if (quad) quads.push(quad);
  }

  return quads;
}

/**
 * Detects all visible calibration mat fiducial markers in a grayscale photo.
 * Runs two complementary adaptive threshold passes and deduplicates by marker ID,
 * returning sub-pixel corners canonically ordered `[TL, TR, BR, BL]`.
 */
export function detectFiducials(
  gray: Uint8Array,
  width: number,
  height: number,
  matSpec?: CalibrationMatSpec,
): DetectedMarker[] {
  const w1 = width + 1;
  const integral = new Float64Array(w1 * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const gOff = y * width;
    const prevRow = y * w1;
    const curRow = (y + 1) * w1;
    for (let x = 0; x < width; x++) {
      rowSum += gray[gOff + x];
      integral[curRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }

  const radius = Math.max(9, Math.min(38, Math.round(Math.min(width, height) * 0.026)));
  const bestById = new Map<number, DetectedMarker>();

  const tryPass = (bias: number) => {
    const quads = findCandidateQuadsAtThreshold(gray, integral, width, height, radius, bias);
    for (let i = 0; i < quads.length; i++) {
      const decoded = decodeMarkerQuad(gray, width, height, quads[i]);
      if (!decoded) continue;
      const prev = bestById.get(decoded.id);
      if (
        !prev ||
        decoded.hammingDistance < prev.hammingDistance ||
        (decoded.hammingDistance === prev.hammingDistance && decoded.contrast > prev.contrast)
      ) {
        bestById.set(decoded.id, decoded);
      }
    }
  };

  tryPass(14);
  if (bestById.size < 8) {
    tryPass(24);
  }
  if (bestById.size < 4) {
    tryPass(8);
  }

  let detected = Array.from(bestById.values());

  // Cross-marker geometric consistency check (reject rare outlier false positives when >= 5 markers found)
  if (matSpec && detected.length >= 5) {
    const worldById = new Map(matSpec.markers.map((m) => [m.id, m]));
    const valid = detected.filter((d) => worldById.has(d.id));
    if (valid.length >= 5) {
      // Sample marker-center 4-tuples via deterministic RANSAC to find the consensus homography
      const centers = valid.map((d) => {
        const m = worldById.get(d.id)!;
        const ux = 0.25 * (d.corners[0][0] + d.corners[1][0] + d.corners[2][0] + d.corners[3][0]);
        const uy = 0.25 * (d.corners[0][1] + d.corners[1][1] + d.corners[2][1] + d.corners[3][1]);
        return { d, wx: m.cx, wy: m.cy, ux, uy };
      });
      const n = centers.length;
      let bestInliers: number[] = [];

      const solve4 = (idxs: [number, number, number, number]): Float64Array | null => {
        const A = new Float64Array(64);
        const b = new Float64Array(8);
        for (let k = 0; k < 4; k++) {
          const item = centers[idxs[k]];
          const sx = item.wx / matSpec.widthMm;
          const sy = item.wy / matSpec.heightMm;
          const r0 = k * 2;
          const r1 = r0 + 1;
          A[r0 * 8 + 0] = sx;
          A[r0 * 8 + 1] = sy;
          A[r0 * 8 + 2] = 1;
          A[r0 * 8 + 6] = -item.ux * sx;
          A[r0 * 8 + 7] = -item.ux * sy;
          b[r0] = item.ux;
          A[r1 * 8 + 3] = sx;
          A[r1 * 8 + 4] = sy;
          A[r1 * 8 + 5] = 1;
          A[r1 * 8 + 6] = -item.uy * sx;
          A[r1 * 8 + 7] = -item.uy * sy;
          b[r1] = item.uy;
        }
        const h = solveLinearSystem(A, b, 8);
        return h ? new Float64Array([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]) : null;
      };

      const maxTrials = Math.min(40, (n * (n - 1)) / 2);
      const tolPx = Math.max(8, Math.min(width, height) * 0.015);
      for (let t = 0; t < maxTrials; t++) {
        const i0 = t % n;
        const i1 = (t + 2) % n;
        const i2 = (t + Math.floor(n / 2)) % n;
        const i3 = (t + Math.floor((3 * n) / 4)) % n;
        if (new Set([i0, i1, i2, i3]).size < 4) continue;
        const H = solve4([i0, i1, i2, i3]);
        if (!H) continue;
        const inliers: number[] = [];
        for (let k = 0; k < n; k++) {
          const sx = centers[k].wx / matSpec.widthMm;
          const sy = centers[k].wy / matSpec.heightMm;
          const w = H[6] * sx + H[7] * sy + H[8];
          if (Math.abs(w) < 1e-6) continue;
          const px = (H[0] * sx + H[1] * sy + H[2]) / w;
          const py = (H[3] * sx + H[4] * sy + H[5]) / w;
          if (Math.hypot(px - centers[k].ux, py - centers[k].uy) <= tolPx) {
            inliers.push(k);
          }
        }
        if (inliers.length > bestInliers.length) {
          bestInliers = inliers;
        }
      }

      if (bestInliers.length >= 4) {
        detected = bestInliers.map((idx) => centers[idx].d);
      }
    }
  }

  return detected.sort((a, b) => a.id - b.id);
}
