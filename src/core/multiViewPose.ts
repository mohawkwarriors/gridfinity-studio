import type { CalibrationMatSpec } from './calibrationMat';
import { solveLinearSystem, type DetectedMarker } from './fiducialDetector';
import type { Point2D } from './types';

export interface CameraViewPose {
  /** Image dimensions in pixels */
  width: number;
  height: number;
  /** Calibrated focal length in pixels */
  focalPx: number;
  cx: number;
  cy: number;
  /** Optional first-order radial lens distortion coefficient (clamped to [-0.20, 0.20]) */
  k1: number;
  /** 3×3 row-major rotation matrix mapping right-handed mat world (X,Y,Z) to camera (x_c, y_c, z_c) */
  R: Float64Array;
  /** 3-element translation vector in mm */
  t: [number, number, number];
  /** Camera optical center in right-handed mat world mm (C = -R^T t, guaranteed C[2] > 0) */
  cameraCenterMm: [number, number, number];
  /** 3×3 homography mapping mat world (X, Y) mm -> image (u, v) px */
  H_worldToImg: Float64Array;
  /** 3×3 inverse homography mapping image (u, v) px -> mat world (X, Y) mm */
  H_imgToWorld: Float64Array;
  /** Camera viewing tilt angle from vertical +Z in degrees (0° = straight overhead, 35° = tilted) */
  tiltDeg: number;
  /** Camera azimuth angle around mat center in degrees [0..360) */
  azimuthDeg: number;
  /** RMS marker-corner reprojection error measured on the Z=0 mat plane (mm) */
  rmsErrorMm: number;
  /** RMS marker-corner reprojection error in image pixels */
  rmsErrorPx: number;
  /** Number of fiducial markers used to lock this pose */
  markerCount: number;
  /** IDs of markers detected in this view */
  detectedMarkerIds: number[];
}

export interface MultiViewCalibrationSummary {
  poses: Array<CameraViewPose | null>;
  validCount: number;
  maxTiltDeg: number;
  azimuthSpanDeg: number;
  /** True when >= 2 valid views and maxTiltDeg >= 15° (enables 3D Visual Hull carving) */
  use3DVisualHull: boolean;
  /** Advisory warning if views are one-sided (azimuth span < 100° with no overhead shot) */
  coverageWarning: string | null;
}

export function invert3x3(m: Float64Array): Float64Array | null {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[3], a11 = m[4], a12 = m[5];
  const a20 = m[6], a21 = m[7], a22 = m[8];

  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;

  const det = a00 * b01 + a01 * b11 + a02 * b21;
  if (Math.abs(det) < 1e-14) return null;
  const invDet = 1 / det;

  return new Float64Array([
    b01 * invDet,
    (-a22 * a01 + a02 * a21) * invDet,
    (a12 * a01 - a02 * a11) * invDet,
    b11 * invDet,
    (a22 * a00 - a02 * a20) * invDet,
    (-a12 * a00 + a02 * a10) * invDet,
    b21 * invDet,
    (-a21 * a00 + a01 * a20) * invDet,
    (a11 * a00 - a01 * a10) * invDet,
  ]);
}

function mul3x3(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] =
        a[r * 3 + 0] * b[0 * 3 + c] +
        a[r * 3 + 1] * b[1 * 3 + c] +
        a[r * 3 + 2] * b[2 * 3 + c];
    }
  }
  return out;
}

export function applyHomography(H: Float64Array, x: number, y: number): Point2D {
  const w = H[6] * x + H[7] * y + H[8];
  const invW = Math.abs(w) > 1e-12 ? 1 / w : 1;
  return [(H[0] * x + H[1] * y + H[2]) * invW, (H[3] * x + H[4] * y + H[5]) * invW];
}

/**
 * Computes a well-conditioned least-squares homography mapping world mm `(X, Y)` ->
 * image pixels `(u, v)` using Hartley normalization on world points and centered-scaled
 * normalization `(u - cx)/S, (v - cy)/S` on image points (Audit Fix P1-1).
 */
export function solveNormalizedHomography(
  worldPts: Point2D[],
  imgPts: Point2D[],
  width: number,
  height: number,
): { H_worldToImg: Float64Array; H_worldToCentered: Float64Array } | null {
  const n = worldPts.length;
  if (n < 4 || imgPts.length !== n) return null;

  // Normalize world points to zero mean, RMS radius sqrt(2)
  let wmx = 0;
  let wmy = 0;
  for (let i = 0; i < n; i++) {
    wmx += worldPts[i][0];
    wmy += worldPts[i][1];
  }
  wmx /= n;
  wmy /= n;

  let wDistSum = 0;
  for (let i = 0; i < n; i++) {
    wDistSum += Math.hypot(worldPts[i][0] - wmx, worldPts[i][1] - wmy);
  }
  const wScale = wDistSum > 1e-6 ? (Math.SQRT2 * n) / wDistSum : 1;

  // Center & normalize image points by principal point (W/2, H/2) and scale S = max(W, H)/2
  const cx = width * 0.5;
  const cy = height * 0.5;
  const S = Math.max(width, height) * 0.5;

  // Normal equations A^T A h = A^T b for 8-DOF homography (h[8] = 1)
  const AtA = new Float64Array(64);
  const Atb = new Float64Array(8);
  const row0 = new Float64Array(8);
  const row1 = new Float64Array(8);

  for (let i = 0; i < n; i++) {
    const sx = (worldPts[i][0] - wmx) * wScale;
    const sy = (worldPts[i][1] - wmy) * wScale;
    const dx = (imgPts[i][0] - cx) / S;
    const dy = (imgPts[i][1] - cy) / S;

    row0[0] = sx;
    row0[1] = sy;
    row0[2] = 1;
    row0[3] = 0;
    row0[4] = 0;
    row0[5] = 0;
    row0[6] = -dx * sx;
    row0[7] = -dx * sy;

    row1[0] = 0;
    row1[1] = 0;
    row1[2] = 0;
    row1[3] = sx;
    row1[4] = sy;
    row1[5] = 1;
    row1[6] = -dy * sx;
    row1[7] = -dy * sy;

    for (let r = 0; r < 8; r++) {
      const r0 = row0[r];
      const r1 = row1[r];
      Atb[r] += r0 * dx + r1 * dy;
      for (let c = r; c < 8; c++) {
        AtA[r * 8 + c] += r0 * row0[c] + r1 * row1[c];
      }
    }
  }
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < r; c++) {
      AtA[r * 8 + c] = AtA[c * 8 + r];
    }
  }

  const h = solveLinearSystem(AtA, Atb, 8);
  if (!h) return null;

  const H_norm = new Float64Array([h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1]);
  const Tw = new Float64Array([wScale, 0, -wScale * wmx, 0, wScale, -wScale * wmy, 0, 0, 1]);
  const H_worldToCentered = mul3x3(H_norm, Tw);

  // Normalize scale so H_worldToCentered[8] = 1 (if non-zero)
  if (Math.abs(H_worldToCentered[8]) > 1e-12) {
    const inv = 1 / H_worldToCentered[8];
    for (let i = 0; i < 9; i++) H_worldToCentered[i] *= inv;
  }

  const TiInv = new Float64Array([S, 0, cx, 0, S, cy, 0, 0, 1]);
  const H_worldToImg = mul3x3(TiInv, H_worldToCentered);
  if (Math.abs(H_worldToImg[8]) > 1e-12) {
    const inv = 1 / H_worldToImg[8];
    for (let i = 0; i < 9; i++) H_worldToImg[i] *= inv;
  }

  return { H_worldToImg, H_worldToCentered };
}

/**
 * Estimates single-parameter camera focal length `f` (in pixels) from a centered-normalized
 * homography using Zhang's combined 2-equation linear least-squares solution (Audit Fix P1-1),
 * avoiding singularities on both pure-pitch (0°) and 45°-diagonal tilted views.
 */
export function estimateFocalLengthFromHomography(
  H_worldToCentered: Float64Array,
  width: number,
  height: number,
): number | null {
  // Rescale H so column-1 norm is ~1 for numerical balance
  const col1Norm = Math.hypot(H_worldToCentered[0], H_worldToCentered[3], H_worldToCentered[6]);
  if (col1Norm < 1e-12) return null;
  const inv = 1 / col1Norm;
  const h11 = H_worldToCentered[0] * inv;
  const h12 = H_worldToCentered[1] * inv;
  const h21 = H_worldToCentered[3] * inv;
  const h22 = H_worldToCentered[4] * inv;
  const h31 = H_worldToCentered[6] * inv;
  const h32 = H_worldToCentered[7] * inv;

  // Tilt strength check: pure overhead views have h31 ≈ h32 ≈ 0 (ill-conditioned for f)
  const perspStrength = Math.hypot(h31, h32);
  if (perspStrength < 0.08) return null;

  // Equation 1: a1 * alpha + b1 = 0  (h1^T ω h2 = 0)
  const a1 = h11 * h12 + h21 * h22;
  const b1 = h31 * h32;
  // Equation 2: a2 * alpha + b2 = 0  (h1^T ω h1 - h2^T ω h2 = 0)
  const a2 = h11 * h11 + h21 * h21 - h12 * h12 - h22 * h22;
  const b2 = h31 * h31 - h32 * h32;

  const denom = a1 * a1 + a2 * a2;
  if (denom < 1e-8) return null;

  const alpha = -(a1 * b1 + a2 * b2) / denom;
  if (!Number.isFinite(alpha) || alpha <= 1e-6) return null;

  const S = Math.max(width, height) * 0.5;
  const fPx = S / Math.sqrt(alpha);

  // Clamp to plausible real-world camera FOV [24°..95°]
  const maxDim = Math.max(width, height);
  if (fPx < maxDim * 0.42 || fPx > maxDim * 2.55) return null;
  return fPx;
}

/**
 * Orthogonalizes a 3×3 matrix into the nearest proper rotation matrix (`R^T R = I`, `det(R) = +1`)
 * via Newton-Schulz polar iteration.
 */
function orthogonalizeRotation(M: Float64Array): Float64Array {
  let R = new Float64Array(M);
  for (let iter = 0; iter < 8; iter++) {
    const inv = invert3x3(R);
    if (!inv) break;
    const next = new Float64Array(9);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        // R_next = 0.5 * (R + inv(R)^T)
        next[r * 3 + c] = 0.5 * (R[r * 3 + c] + inv[c * 3 + r]);
      }
    }
    R = next;
  }

  // Ensure det(R) = +1
  const det =
    R[0] * (R[4] * R[8] - R[5] * R[7]) -
    R[1] * (R[3] * R[8] - R[5] * R[6]) +
    R[2] * (R[3] * R[7] - R[4] * R[6]);
  if (det < 0) {
    for (let i = 0; i < 9; i++) R[i] = -R[i];
  }
  return R;
}

/**
 * Rodrigues incremental rotation matrix `exp([w]_x)` for Levenberg-Marquardt pose updates.
 */
function rodriguesMatrix(wx: number, wy: number, wz: number): Float64Array {
  const theta = Math.hypot(wx, wy, wz);
  if (theta < 1e-10) {
    return new Float64Array([1, -wz, wy, wz, 1, -wx, -wy, wx, 1]);
  }
  const kx = wx / theta;
  const ky = wy / theta;
  const kz = wz / theta;
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const v = 1 - c;
  return new Float64Array([
    c + kx * kx * v, kx * ky * v - kz * s, kx * kz * v + ky * s,
    ky * kx * v + kz * s, c + ky * ky * v, ky * kz * v - kx * s,
    kz * kx * v - ky * s, kz * ky * v + kx * s, c + kz * kz * v,
  ]);
}

/**
 * Projects a right-handed 3D mat world point `(wx, wy, wz)` into image pixels `(u, v)`.
 */
export function projectWorldPointToImage(
  pose: Pick<CameraViewPose, 'R' | 't' | 'focalPx' | 'cx' | 'cy' | 'k1'>,
  wx: number,
  wy: number,
  wz: number,
): Point2D | null {
  const R = pose.R;
  const xc = R[0] * wx + R[1] * wy + R[2] * wz + pose.t[0];
  const yc = R[3] * wx + R[4] * wy + R[5] * wz + pose.t[1];
  const zc = R[6] * wx + R[7] * wy + R[8] * wz + pose.t[2];
  if (zc <= 1e-4) return null;
  const xn = xc / zc;
  const yn = yc / zc;
  const r2 = xn * xn + yn * yn;
  const radial = 1 + pose.k1 * r2;
  return [pose.cx + pose.focalPx * xn * radial, pose.cy + pose.focalPx * yn * radial];
}

function decomposeHomographyToPose(
  H_worldToCentered: Float64Array,
  focalPx: number,
  width: number,
  height: number,
): { R: Float64Array; t: [number, number, number] } | null {
  const S = Math.max(width, height) * 0.5;
  const fNorm = focalPx / S;
  const invF = 1 / fNorm;

  const m1: [number, number, number] = [H_worldToCentered[0] * invF, H_worldToCentered[3] * invF, H_worldToCentered[6]];
  const m2: [number, number, number] = [H_worldToCentered[1] * invF, H_worldToCentered[4] * invF, H_worldToCentered[7]];
  const m3: [number, number, number] = [H_worldToCentered[2] * invF, H_worldToCentered[5] * invF, H_worldToCentered[8]];

  const n1 = Math.hypot(m1[0], m1[1], m1[2]);
  const n2 = Math.hypot(m2[0], m2[1], m2[2]);
  const avgNorm = 0.5 * (n1 + n2);
  if (avgNorm < 1e-12) return null;

  // Choose sign of lambda so mat sits in front of camera (t_z > 0)
  let lam = 1 / avgNorm;
  if (lam * m3[2] < 0) lam = -lam;

  const r1: [number, number, number] = [m1[0] * lam, m1[1] * lam, m1[2] * lam];
  const r2: [number, number, number] = [m2[0] * lam, m2[1] * lam, m2[2] * lam];
  const r3: [number, number, number] = [
    r1[1] * r2[2] - r1[2] * r2[1],
    r1[2] * r2[0] - r1[0] * r2[2],
    r1[0] * r2[1] - r1[1] * r2[0],
  ];
  const t: [number, number, number] = [m3[0] * lam, m3[1] * lam, m3[2] * lam];

  const R = orthogonalizeRotation(
    new Float64Array([
      r1[0], r2[0], r3[0],
      r1[1], r2[1], r3[1],
      r1[2], r2[2], r3[2],
    ]),
  );

  // Verify camera lies above the mat (C_z = (-R^T t)_z > 0) in right-handed Y-up world coordinates
  const cz = -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2]);
  if (cz <= 0) {
    // Flip Z-plane ambiguity if numerical noise picked the mirrored branch
    R[2] = -R[2];
    R[5] = -R[5];
    R[8] = -R[8];
  }

  return { R, t };
}

/**
 * Refines 6-DOF pose `(R, t)` (plus optional radial `k1` when >= 6 markers visible)
 * via damped Levenberg-Marquardt minimizing exact reprojection error across all marker corners.
 */
function refinePoseLM(
  worldPts: Point2D[],
  imgPts: Point2D[],
  Rinit: Float64Array,
  tInit: [number, number, number],
  focalPx: number,
  cx: number,
  cy: number,
  fitRadialK1: boolean,
): { R: Float64Array; t: [number, number, number]; k1: number; rmsPx: number } {
  const n = worldPts.length;
  const pCount = fitRadialK1 ? 7 : 6;

  let R: Float64Array = new Float64Array(Rinit);
  let t: [number, number, number] = [tInit[0], tInit[1], tInit[2]];
  let k1 = 0;

  const evalCost = (Rc: Float64Array, tc: [number, number, number], k1c: number): number => {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const p = projectWorldPointToImage({ R: Rc, t: tc, focalPx, cx, cy, k1: k1c }, worldPts[i][0], worldPts[i][1], 0);
      if (!p) return 1e18;
      const du = p[0] - imgPts[i][0];
      const dv = p[1] - imgPts[i][1];
      sum += du * du + dv * dv;
    }
    return sum;
  };

  let curCost = evalCost(R, t, k1);
  let lambda = 1e-3;
  const eps = [1e-5, 1e-5, 1e-5, 1e-3, 1e-3, 1e-3, 1e-4];

  for (let iter = 0; iter < 16; iter++) {
    const JtJ = new Float64Array(pCount * pCount);
    const Jtr = new Float64Array(pCount);
    const ju = new Float64Array(pCount);
    const jv = new Float64Array(pCount);

    for (let i = 0; i < n; i++) {
      const wx = worldPts[i][0];
      const wy = worldPts[i][1];
      const p0 = projectWorldPointToImage({ R, t, focalPx, cx, cy, k1 }, wx, wy, 0);
      if (!p0) continue;
      const ru = p0[0] - imgPts[i][0];
      const rv = p0[1] - imgPts[i][1];

      // Numerical Jacobian in tangent space (super clean & fast for 16..48 points)
      for (let p = 0; p < pCount; p++) {
        let Rp = R;
        let tp = t;
        let k1p = k1;
        const h = eps[p];
        if (p < 3) {
          const dR = rodriguesMatrix(p === 0 ? h : 0, p === 1 ? h : 0, p === 2 ? h : 0);
          Rp = mul3x3(dR, R);
        } else if (p < 6) {
          tp = [t[0] + (p === 3 ? h : 0), t[1] + (p === 4 ? h : 0), t[2] + (p === 5 ? h : 0)];
        } else {
          k1p = k1 + h;
        }
        const pp = projectWorldPointToImage({ R: Rp, t: tp, focalPx, cx, cy, k1: k1p }, wx, wy, 0);
        if (!pp) {
          ju[p] = 0;
          jv[p] = 0;
        } else {
          ju[p] = (pp[0] - p0[0]) / h;
          jv[p] = (pp[1] - p0[1]) / h;
        }
      }

      for (let r = 0; r < pCount; r++) {
        Jtr[r] -= ju[r] * ru + jv[r] * rv;
        for (let c = r; c < pCount; c++) {
          JtJ[r * pCount + c] += ju[r] * ju[c] + jv[r] * jv[c];
        }
      }
    }

    for (let r = 0; r < pCount; r++) {
      for (let c = 0; c < r; c++) {
        JtJ[r * pCount + c] = JtJ[c * pCount + r];
      }
      JtJ[r * pCount + r] += lambda * (JtJ[r * pCount + r] + 1e-6);
    }

    const delta = solveLinearSystem(JtJ, Jtr, pCount);
    if (!delta) break;

    const dR = rodriguesMatrix(delta[0], delta[1], delta[2]);
    const nextR: Float64Array = orthogonalizeRotation(mul3x3(dR, R));
    const nextT: [number, number, number] = [t[0] + delta[3], t[1] + delta[4], t[2] + delta[5]];
    const nextK1 = fitRadialK1 ? Math.max(-0.2, Math.min(0.2, k1 + delta[6])) : 0;

    // Preserve camera above mat
    const nextCz = -(nextR[2] * nextT[0] + nextR[5] * nextT[1] + nextR[8] * nextT[2]);
    const nextCost = nextT[2] > 20 && nextCz > 20 ? evalCost(nextR, nextT, nextK1) : 1e18;

    if (nextCost < curCost) {
      const improvement = curCost - nextCost;
      R = nextR;
      t = nextT;
      k1 = nextK1;
      curCost = nextCost;
      lambda = Math.max(1e-6, lambda * 0.35);
      if (improvement < 1e-6) break;
    } else {
      lambda = Math.min(1e5, lambda * 5);
    }
  }

  return { R, t, k1, rmsPx: Math.sqrt(curCost / Math.max(1, n)) };
}

export interface RawViewDetections {
  width: number;
  height: number;
  markers: DetectedMarker[];
}

/**
 * Calibrates camera intrinsics & 3D poses across 1 to N photos taken of the same
 * printable calibration mat. Uses combined-equation Zhang focal-length estimation across
 * tilted views + median pooling + Levenberg-Marquardt nonlinear pose refinement.
 */
export function solveMultiViewPoses(
  views: RawViewDetections[],
  matSpec: CalibrationMatSpec,
): MultiViewCalibrationSummary {
  const markerMap = new Map(matSpec.markers.map((m) => [m.id, m]));

  // Pass 1: Solve normalized homography & per-view Zhang focal length candidate
  interface Stage1 {
    worldPts: Point2D[];
    imgPts: Point2D[];
    H_worldToImg: Float64Array;
    H_worldToCentered: Float64Array;
    focalEst: number | null;
    markerIds: number[];
  }

  const stage1: Array<Stage1 | null> = views.map((v) => {
    const worldPts: Point2D[] = [];
    const imgPts: Point2D[] = [];
    const markerIds: number[] = [];
    for (const det of v.markers) {
      const specM = markerMap.get(det.id);
      if (!specM) continue;
      markerIds.push(det.id);
      for (let c = 0; c < 4; c++) {
        worldPts.push(specM.corners[c]);
        imgPts.push(det.corners[c]);
      }
    }
    if (markerIds.length < 3 || worldPts.length < 12) return null;
    const hom = solveNormalizedHomography(worldPts, imgPts, v.width, v.height);
    if (!hom) return null;
    const focalEst = estimateFocalLengthFromHomography(hom.H_worldToCentered, v.width, v.height);
    return {
      worldPts,
      imgPts,
      H_worldToImg: hom.H_worldToImg,
      H_worldToCentered: hom.H_worldToCentered,
      focalEst,
      markerIds,
    };
  });

  // Compute median normalized focal length (`f / max(W, H)`) across valid tilted views
  const relFocals: number[] = [];
  for (let i = 0; i < stage1.length; i++) {
    const s = stage1[i];
    if (s && s.focalEst !== null) {
      relFocals.push(s.focalEst / Math.max(views[i].width, views[i].height));
    }
  }
  relFocals.sort((a, b) => a - b);
  const sharedRelFocal =
    relFocals.length > 0 ? relFocals[Math.floor(relFocals.length / 2)] : 0.86; // ~26 mm-equiv phone prior

  // Pass 2: Decompose & refine exact 3D pose per view
  const matCenterX = matSpec.widthMm * 0.5;
  const matCenterY = matSpec.heightMm * 0.5;

  const poses: Array<CameraViewPose | null> = views.map((v, idx) => {
    const s = stage1[idx];
    if (!s) return null;

    // Prefer per-view focal estimate if available (handles 1x vs 2x lens switching between shots!)
    const focalPx = s.focalEst ?? sharedRelFocal * Math.max(v.width, v.height);
    const cx = v.width * 0.5;
    const cy = v.height * 0.5;

    const initPose = decomposeHomographyToPose(s.H_worldToCentered, focalPx, v.width, v.height);
    if (!initPose) return null;

    const fitK1 = s.markerIds.length >= 6;
    const refined = refinePoseLM(s.worldPts, s.imgPts, initPose.R, initPose.t, focalPx, cx, cy, fitK1);

    // Recompute exact H_worldToImg from refined pose (zero distortion linear approximation) and exact world RMS error
    const H_imgToWorld = invert3x3(s.H_worldToImg);
    if (!H_imgToWorld) return null;

    let mmErrSqSum = 0;
    for (let i = 0; i < s.worldPts.length; i++) {
      const proj = projectWorldPointToImage(
        { R: refined.R, t: refined.t, focalPx, cx, cy, k1: refined.k1 },
        s.worldPts[i][0],
        s.worldPts[i][1],
        0,
      );
      if (!proj) continue;
      // Map both detected and reprojected corners back to mat mm for physical RMS error
      const detMm = applyHomography(H_imgToWorld, s.imgPts[i][0], s.imgPts[i][1]);
      const projMm = applyHomography(H_imgToWorld, proj[0], proj[1]);
      mmErrSqSum += (detMm[0] - projMm[0]) ** 2 + (detMm[1] - projMm[1]) ** 2;
    }
    const rmsErrorMm = Math.sqrt(mmErrSqSum / Math.max(1, s.worldPts.length));

    // Camera center C = -R^T t in right-handed world mm
    const R = refined.R;
    const t = refined.t;
    const camX = -(R[0] * t[0] + R[3] * t[1] + R[6] * t[2]);
    const camY = -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]);
    const camZ = -(R[2] * t[0] + R[5] * t[1] + R[8] * t[2]);
    if (!Number.isFinite(camZ) || camZ <= 20) return null;

    // Viewing vector from mat center to camera center
    const vx = camX - matCenterX;
    const vy = camY - matCenterY;
    const vz = camZ;
    const horiz = Math.hypot(vx, vy);
    const tiltDeg = Math.round(((Math.atan2(horiz, vz) * 180) / Math.PI) * 10) / 10;
    const azimuthDeg = Math.round(((((Math.atan2(vy, vx) * 180) / Math.PI) % 360) + 360) % 360);

    return {
      width: v.width,
      height: v.height,
      focalPx,
      cx,
      cy,
      k1: refined.k1,
      R,
      t,
      cameraCenterMm: [camX, camY, camZ],
      H_worldToImg: s.H_worldToImg,
      H_imgToWorld,
      tiltDeg,
      azimuthDeg,
      rmsErrorMm: Math.round(rmsErrorMm * 100) / 100,
      rmsErrorPx: Math.round(refined.rmsPx * 100) / 100,
      markerCount: s.markerIds.length,
      detectedMarkerIds: s.markerIds,
    };
  });

  const validPoses = poses.filter((p): p is CameraViewPose => p !== null);
  let maxTiltDeg = 0;
  let hasOverhead = false;
  const tiltedAzimuths: number[] = [];

  for (const p of validPoses) {
    if (p.tiltDeg > maxTiltDeg) maxTiltDeg = p.tiltDeg;
    if (p.tiltDeg < 16) hasOverhead = true;
    else tiltedAzimuths.push(p.azimuthDeg);
  }

  // Compute maximum angular spread around the circle (360° minus largest empty gap)
  let azimuthSpanDeg = 0;
  if (tiltedAzimuths.length >= 2) {
    tiltedAzimuths.sort((a, b) => a - b);
    let maxGap = 0;
    for (let i = 0; i < tiltedAzimuths.length; i++) {
      const next = i + 1 < tiltedAzimuths.length ? tiltedAzimuths[i + 1] : tiltedAzimuths[0] + 360;
      const gap = next - tiltedAzimuths[i];
      if (gap > maxGap) maxGap = gap;
    }
    azimuthSpanDeg = Math.round(360 - maxGap);
  }

  const use3DVisualHull = validPoses.length >= 2 && maxTiltDeg >= 15;
  let coverageWarning: string | null = null;
  if (use3DVisualHull && !hasOverhead && azimuthSpanDeg < 100) {
    coverageWarning =
      'Tilted views are all from one side — add an overhead shot or a photo from the opposite side for cleaner depth.';
  } else if (validPoses.length >= 2 && maxTiltDeg < 15) {
    coverageWarning =
      'All photos are nearly straight overhead — add 2–3 photos tilted ~35° for automatic 3D height & parallax removal.';
  }

  return {
    poses,
    validCount: validPoses.length,
    maxTiltDeg: Math.round(maxTiltDeg * 10) / 10,
    azimuthSpanDeg,
    use3DVisualHull,
    coverageWarning,
  };
}
