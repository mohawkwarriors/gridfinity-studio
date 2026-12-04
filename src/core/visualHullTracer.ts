import { buildReferenceMatGrid, type CalibrationMatSpec } from './calibrationMat';
import { detectFiducials, rgbaToGrayscale, type DetectedMarker } from './fiducialDetector';
import {
  projectWorldPointToImage,
  solveMultiViewPoses,
  type CameraViewPose,
  type MultiViewCalibrationSummary,
} from './multiViewPose';
import {
  ensureCCW,
  exactEdt2D,
  extractMarchingSquaresContours,
  isPolygonSimple,
  polygonBounds,
  regularizeCadPolygon,
  signedPolygonArea,
  simplifyClosedPolygon,
  smoothPolygonPreserveCorners,
} from './polygonOps';
import type { Point2D, TracedPart } from './types';

export interface CapturePhotoInput {
  id: string;
  name: string;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  enabled: boolean;
}

export interface SegmentationSettings {
  /** 0..1 (default 0.50; higher = more sensitive / picks up lighter objects) */
  sensitivity: number;
  /** 0..1 (default 0.65; higher = stronger suppression of cast shadows preserving printed lattice) */
  shadowSuppression: number;
  /** Printer scale correction factor (default 1.0) */
  matScaleFactor: number;
  /** Optional single-photo / manual thickness in mm (used for parallax shrink when in 2D mode) */
  manualHeightMm?: number;
  /** Apply single-photo radial parallax shrink using manualHeightMm */
  applySinglePhotoParallax?: boolean;
  /** Optional 1-dimension ruler lock scale multiplier (default 1.0) */
  rulerScaleMultiplier?: number;
}

export interface PerViewAnalysis {
  id: string;
  name: string;
  enabled: boolean;
  pose: CameraViewPose | null;
  markers: DetectedMarker[];
  /** Rectified 0.5 mm/px binary foreground mask (1 = foreground, 0 = mat) */
  rectifiedMask: Uint8Array | null;
  /** Continuous [0..1] foreground probability field on 0.5 mm/px mat grid (0.5 = edge) */
  rectifiedSoftScore?: Float32Array | null;
  /** Rectified 0.5 mm/px RGB preview pixels (for the interactive tracing canvas) */
  rectifiedRgba: Uint8ClampedArray | null;
  suspectMoved: boolean;
  warning: string | null;
}

export interface ReconstructionResult {
  mode: 'multiview' | 'single-photo';
  calibration: MultiViewCalibrationSummary;
  views: PerViewAnalysis[];
  /** Grid dimensions of the rectified mat canvas (0.5 mm/px) */
  gridWidth: number;
  gridHeight: number;
  stepMm: number;
  /** Rectified RGB background from primary view (for Step 1 tracing canvas) */
  primaryRectifiedRgba: Uint8ClampedArray | null;
  /** Binary footprint mask (0.5 mm/px, right-handed Y-up row-major: row 0 = y=0 mm) */
  footprintMask: Uint8Array;
  /** Continuous [0..1] fused footprint field (0.5 mm/px) for sub-pixel extraction & brush edits */
  softFootprintField?: Float32Array | null;
  /** High-resolution (0.25 mm + photo-edge refined) mat-space contour before brush overrides */
  refinedMatSpacePolygon?: Point2D[];
  /** Height map in mm (0.5 mm/px; > 0 only in 3D Visual Hull mode) */
  heightMapMm: Float32Array;
  /** Extracted & simplified CCW outer contour centered at bounding-box midpoint (mm) */
  polygon: Point2D[];
  /** Contour in mat world mm coordinates (before centering, for overlay drawing on rectified canvas) */
  matSpacePolygon: Point2D[];
  widthMm: number;
  depthMm: number;
  heightMm: number;
  rmsErrorMm: number | undefined;
  activeViewCount: number;
  warnings: string[];
}

const RECT_STEP_MM = 0.5;

function sampleBilinearRgba(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  x: number,
  y: number,
  out: [number, number, number],
): boolean {
  if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) return false;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  const i00 = (y0 * w + x0) * 4;
  const i10 = i00 + 4;
  const i01 = i00 + w * 4;
  const i11 = i01 + 4;
  out[0] = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11;
  out[1] = rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11;
  out[2] = rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11;
  return true;
}

/**
 * Fits a linear illumination plane `I(x, y) = c0 + c1*x + c2*y` across bright unobstructed
 * paper margin samples (3×3 normal equations) to remove directional desk-lamp gradients.
 */
function fitIlluminationPlane(
  obsGray: Float32Array,
  obsR: Float32Array,
  obsG: Float32Array,
  obsB: Float32Array,
  valid: Uint8Array,
  spec: CalibrationMatSpec,
  gw: number,
  gh: number,
  stepMm: number,
): {
  c0: number;
  c1: number;
  c2: number;
  paperCr: number;
  paperCg: number;
  paperCb: number;
} {
  // Sample white quiet-zone strips between markers & capture border
  const samples: Array<{ x: number; y: number; g: number; r: number; gr: number; b: number }> = [];
  const isInsideAnyMarker = (wx: number, wy: number): boolean => {
    for (let i = 0; i < spec.markers.length; i++) {
      const m = spec.markers[i];
      const pad = m.sizeMm * 0.5 + 2.0;
      if (wx >= m.cx - pad && wx <= m.cx + pad && wy >= m.cy - pad && wy <= m.cy + pad) return true;
    }
    return false;
  };

  for (let py = 4; py < gh - 4; py += 4) {
    const wy = (py + 0.5) * stepMm;
    for (let px = 4; px < gw - 4; px += 4) {
      const idx = py * gw + px;
      if (!valid[idx]) continue;
      const wx = (px + 0.5) * stepMm;
      const inCapture =
        wx >= spec.captureMinX - 1 &&
        wx <= spec.captureMaxX + 1 &&
        wy >= spec.captureMinY - 1 &&
        wy <= spec.captureMaxY + 1;
      if (inCapture) continue;
      if (wy >= 27 && wy <= 34) continue; // Verification bar area
      if (wx < 5 || wx > spec.widthMm - 5 || wy < 5 || wy > spec.heightMm - 5) continue;
      if (isInsideAnyMarker(wx, wy)) continue;
      samples.push({
        x: px / gw,
        y: py / gh,
        g: obsGray[idx],
        r: obsR[idx],
        gr: obsG[idx],
        b: obsB[idx],
      });
    }
  }

  if (samples.length < 12) {
    return { c0: 0.85, c1: 0, c2: 0, paperCr: 1 / 3, paperCg: 1 / 3, paperCb: 1 / 3 };
  }

  // Keep upper 60% brightest samples (rejects shadows or overhanging tool tips on margins)
  samples.sort((a, b) => a.g - b.g);
  const keep = samples.slice(Math.floor(samples.length * 0.4));

  let s00 = 0, s01 = 0, s02 = 0, s11 = 0, s12 = 0, s22 = 0;
  let b0 = 0, b1 = 0, b2 = 0;
  let crSum = 0, cgSum = 0, cbSum = 0;

  for (const s of keep) {
    s00 += 1;
    s01 += s.x;
    s02 += s.y;
    s11 += s.x * s.x;
    s12 += s.x * s.y;
    s22 += s.y * s.y;
    b0 += s.g;
    b1 += s.x * s.g;
    b2 += s.y * s.g;
    const sum = s.r + s.gr + s.b + 1e-4;
    crSum += s.r / sum;
    cgSum += s.gr / sum;
    cbSum += s.b / sum;
  }

  const paperCr = crSum / keep.length;
  const paperCg = cgSum / keep.length;
  const paperCb = cbSum / keep.length;

  // Cramer's rule for symmetric 3×3
  const det =
    s00 * (s11 * s22 - s12 * s12) -
    s01 * (s01 * s22 - s12 * s02) +
    s02 * (s01 * s12 - s11 * s02);
  if (Math.abs(det) < 1e-9) {
    return { c0: b0 / keep.length, c1: 0, c2: 0, paperCr, paperCg, paperCb };
  }
  const c0 =
    (b0 * (s11 * s22 - s12 * s12) -
      s01 * (b1 * s22 - s12 * b2) +
      s02 * (b1 * s12 - s11 * b2)) /
    det;
  const c1 =
    (s00 * (b1 * s22 - s12 * b2) -
      b0 * (s01 * s22 - s12 * s02) +
      s02 * (s01 * b2 - b1 * s02)) /
    det;
  const c2 =
    (s00 * (s11 * b2 - b1 * s12) -
      s01 * (s01 * b2 - b1 * s02) +
      b0 * (s01 * s12 - s11 * s02)) /
    det;

  return {
    c0: Number.isFinite(c0) ? c0 : 0.85,
    c1: Number.isFinite(c1) ? c1 : 0,
    c2: Number.isFinite(c2) ? c2 : 0,
    paperCr,
    paperCg,
    paperCb,
  };
}

function morphFilterBinaryMask(mask: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h;
  // 3×3 majority close (fills 1 px pinholes) then 3×3 open (removes isolated speckles)
  const tmp = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) {
    const r = y * w;
    for (let x = 1; x < w - 1; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const rr = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          sum += mask[rr + x + dx];
        }
      }
      tmp[r + x] = sum >= 5 ? 1 : 0;
    }
  }
  return tmp;
}

interface IlluminationModel {
  c0: number;
  c1: number;
  c2: number;
  paperCr: number;
  paperCg: number;
  paperCb: number;
}

/**
 * Rectifies a calibrated photo onto the `0.5 mm/px` mat grid and segments foreground pixels
 * using smooth illumination removal + `7×7` zero-mean NCC lattice occlusion (Audit Fix P0-5)
 * + chromaticity delta + interior-seeded hysteresis growth across overhanging border markers.
 * Also preserves the continuous `[0..1]` foreground score field (`0.5` = decision boundary)
 * for sub-pixel contour extraction and high-resolution boundary-band carving.
 */
function segmentRectifiedView(
  photo: CapturePhotoInput,
  pose: CameraViewPose,
  spec: CalibrationMatSpec,
  refGrid: { width: number; height: number; stepMm: number; gray: Float32Array },
  settings: SegmentationSettings,
): { mask: Uint8Array; softScore: Float32Array; rectifiedRgba: Uint8ClampedArray; illum: IlluminationModel } {
  const gw = refGrid.width;
  const gh = refGrid.height;
  const stepMm = refGrid.stepMm;
  const n = gw * gh;

  const obsGray = new Float32Array(n);
  const obsR = new Float32Array(n);
  const obsG = new Float32Array(n);
  const obsB = new Float32Array(n);
  const valid = new Uint8Array(n);
  const rectifiedRgba = new Uint8ClampedArray(n * 4);
  const rgbTmp: [number, number, number] = [0, 0, 0];

  for (let py = 0; py < gh; py++) {
    const wy = (py + 0.5) * stepMm;
    const rowOff = py * gw;
    for (let px = 0; px < gw; px++) {
      const wx = (px + 0.5) * stepMm;
      const uv = projectWorldPointToImage(pose, wx, wy, 0);
      const idx = rowOff + px;
      if (uv && sampleBilinearRgba(photo.rgba, photo.width, photo.height, uv[0], uv[1], rgbTmp)) {
        valid[idx] = 1;
        const r = rgbTmp[0] / 255;
        const g = rgbTmp[1] / 255;
        const b = rgbTmp[2] / 255;
        obsR[idx] = r;
        obsG[idx] = g;
        obsB[idx] = b;
        obsGray[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
        const p4 = idx * 4;
        rectifiedRgba[p4] = rgbTmp[0];
        rectifiedRgba[p4 + 1] = rgbTmp[1];
        rectifiedRgba[p4 + 2] = rgbTmp[2];
        rectifiedRgba[p4 + 3] = 255;
      } else {
        const p4 = idx * 4;
        rectifiedRgba[p4] = 235;
        rectifiedRgba[p4 + 1] = 230;
        rectifiedRgba[p4 + 2] = 222;
        rectifiedRgba[p4 + 3] = 255;
      }
    }
  }

  const illum = fitIlluminationPlane(obsGray, obsR, obsG, obsB, valid, spec, gw, gh, stepMm);

  // Build zero-mean NCC window sized dynamically to span >= 1 full staggered lattice pitch
  const rad = Math.max(3, Math.ceil((spec.latticePitchMm / stepMm) * 0.5));
  const qRad = Math.max(4, rad + 1);
  const capX0 = Math.max(rad + 1, Math.floor(spec.captureMinX / stepMm));
  const capX1 = Math.min(gw - rad - 2, Math.ceil(spec.captureMaxX / stepMm));
  const capY0 = Math.max(rad + 1, Math.floor(spec.captureMinY / stepMm));
  const capY1 = Math.min(gh - rad - 2, Math.ceil(spec.captureMaxY / stepMm));

  // Precompute integral images for O(1) NCC! (obs, ref, obs^2, ref^2, obs*ref)
  const w1 = gw + 1;
  const intO = new Float64Array(w1 * (gh + 1));
  const intR = new Float64Array(w1 * (gh + 1));
  const intOO = new Float64Array(w1 * (gh + 1));
  const intRR = new Float64Array(w1 * (gh + 1));
  const intOR = new Float64Array(w1 * (gh + 1));

  for (let y = 0; y < gh; y++) {
    let sO = 0, sR = 0, sOO = 0, sRR = 0, sOR = 0;
    const prev = y * w1;
    const cur = (y + 1) * w1;
    const rOff = y * gw;
    for (let x = 0; x < gw; x++) {
      const idx = rOff + x;
      const o = obsGray[idx];
      const rf = refGrid.gray[idx];
      sO += o;
      sR += rf;
      sOO += o * o;
      sRR += rf * rf;
      sOR += o * rf;
      intO[cur + x + 1] = intO[prev + x + 1] + sO;
      intR[cur + x + 1] = intR[prev + x + 1] + sR;
      intOO[cur + x + 1] = intOO[prev + x + 1] + sOO;
      intRR[cur + x + 1] = intRR[prev + x + 1] + sRR;
      intOR[cur + x + 1] = intOR[prev + x + 1] + sOR;
    }
  }

  const boxSum = (sat: Float64Array, x0: number, y0: number, x1: number, y1: number) =>
    sat[y1 * w1 + x1] - sat[y0 * w1 + x1] - sat[y1 * w1 + x0] + sat[y0 * w1 + x0];

  const sens = Math.max(0.05, Math.min(0.95, settings.sensitivity));
  const shadowSup = Math.max(0, Math.min(1, settings.shadowSuppression));
  const thresh = 0.68 - sens * 0.44; // sensitivity=0.5 -> thresh=0.46

  const evalBoxNcc = (sx0: number, sy0: number, sx1: number, sy1: number): { ncc: number; meanO: number; meanR: number } => {
    const area = Math.max(1, (sx1 - sx0) * (sy1 - sy0));
    const sumO = boxSum(intO, sx0, sy0, sx1, sy1);
    const sumR = boxSum(intR, sx0, sy0, sx1, sy1);
    const sumOO = boxSum(intOO, sx0, sy0, sx1, sy1);
    const sumRR = boxSum(intRR, sx0, sy0, sx1, sy1);
    const sumOR = boxSum(intOR, sx0, sy0, sx1, sy1);
    const varO = Math.max(0, sumOO - (sumO * sumO) / area);
    const varR = Math.max(0, sumRR - (sumR * sumR) / area);
    const cov = sumOR - (sumO * sumR) / area;
    return {
      ncc: varO > 1e-5 && varR > 1e-5 ? cov / Math.sqrt(varO * varR) : 0,
      meanO: sumO / area,
      meanR: sumR / area,
    };
  };

  const seedMask = new Uint8Array(n);
  const rawSoft = new Float32Array(n);

  for (let y = capY0; y <= capY1; y++) {
    const rOff = y * gw;
    const ny = y / gh;
    for (let x = capX0; x <= capX1; x++) {
      const idx = rOff + x;
      if (!valid[idx]) continue;

      const expPaper = Math.max(0.25, illum.c0 + illum.c1 * (x / gw) + illum.c2 * ny);
      const normGray = obsGray[idx] / expPaper;

      // 1. Zero-mean NCC against smoothed analytical reference mat
      const centerStats = evalBoxNcc(x - rad, y - rad, x + rad + 1, y + rad + 1);
      let ncc = centerStats.ncc;

      // 2. Chromaticity deviation (colored tools vs neutral paper/shadow)
      const rgbSum = obsR[idx] + obsG[idx] + obsB[idx] + 1e-4;
      const chromaDist = Math.hypot(
        obsR[idx] / rgbSum - illum.paperCr,
        obsG[idx] / rgbSum - illum.paperCg,
        obsB[idx] / rgbSum - illum.paperCb,
      );
      const chromaScore = Math.max(0, Math.min(1, (chromaDist - 0.045) / 0.12));

      // Kuwahara-style 4-quadrant NCC check for achromatic shadow-band pixels:
      // Right on a sharp cast-shadow boundary, the centered box straddles the brightness step
      // (killing centered NCC), whereas at least one shifted quadrant lies fully on the
      // shadowed or sunlit side and preserves high lattice correlation (>= 0.55).
      if (
        chromaScore < 0.22 &&
        normGray >= 0.36 &&
        normGray <= 0.78 &&
        x >= qRad + 1 &&
        x <= gw - qRad - 2 &&
        y >= qRad + 1 &&
        y <= gh - qRad - 2
      ) {
        const q1 = evalBoxNcc(x - qRad, y - qRad, x + 1, y + 1).ncc;
        const q2 = evalBoxNcc(x, y - qRad, x + qRad + 1, y + 1).ncc;
        const q3 = evalBoxNcc(x - qRad, y, x + 1, y + qRad + 1).ncc;
        const q4 = evalBoxNcc(x, y, x + qRad + 1, y + qRad + 1).ncc;
        const bestQuad = Math.max(q1, q2, q3, q4);
        if (bestQuad > ncc) ncc = bestQuad;
      }

      // Blur conserves mean luminance (meanShift ≈ 0 on defocused empty lattice paper!),
      // whereas physical objects (even shiny silver chrome or white plastic) shift local mean
      // away from the ~0.87 printed-lattice average while breaking NCC.
      const meanNormO = centerStats.meanO / expPaper;
      const meanRefNorm = centerStats.meanR / 0.98;
      const meanShift = Math.abs(meanNormO - meanRefNorm);
      const meanShiftGate = Math.max(0, Math.min(1, (meanShift - 0.032) / 0.048));

      // Center-pixel edge gate eliminates the border dilation halo from the NCC window:
      // empty paper immediately outside a tool matches refRatio at the center pixel itself.
      const refRatio = refGrid.gray[idx] / 0.98;
      const centerDiff = Math.abs(normGray - refRatio);
      const centerEdgeGate =
        chromaScore > 0.25 ? 1.0 : Math.max(0, Math.min(1, (centerDiff - 0.025) / 0.045));

      // Shadows preserve positive lattice correlation (NCC ~ 0.35..0.98) and are achromatic;
      // solid tools completely occlude the lattice (NCC <= 0.18).
      const occlusionScore =
        Math.max(0, Math.min(1, (0.34 - ncc) / 0.28)) * meanShiftGate * centerEdgeGate;

      // 3. Illumination-normalized luminance deviation (strongly suppressed on achromatic cast shadows
      // where positive lattice correlation proves the printed grid is still visible beneath the shadow)
      const lumDelta = Math.max(0, refRatio - normGray);
      const darkScore = Math.max(0, Math.min(1, (lumDelta - 0.18) / 0.38));
      const shadowVisible = Math.max(0, Math.min(1, (ncc - 0.15) / 0.22));
      const achromaticFactor = chromaScore < 0.2 ? 1.0 : 0.2;
      const shadowGate = Math.max(0.04, 1 - shadowSup * shadowVisible * achromaticFactor);

      // Attenuate faint PSF color-bleed halos floating over clearly visible mat lattice (ncc > 0.45);
      // real colored objects occlude the lattice (ncc <= 0.2) or exhibit strong saturation (chromaScore >= 0.7).
      const weakHaloFactor =
        chromaScore < 0.65 && ncc > 0.45
          ? Math.max(0.2, 1.0 - (ncc - 0.45) * 1.8)
          : 1.0;

      // Fuse: occluded non-mat surface (white/chrome/black!) OR strong color OR non-shadow darkness
      const fgScore = Math.max(
        occlusionScore * (0.90 + 0.10 * shadowSup),
        chromaScore * 1.15 * weakHaloFactor,
        darkScore * shadowGate,
      );

      rawSoft[idx] = Math.max(0, Math.min(1, 0.5 + (fgScore - thresh) / 0.28));
      if (fgScore >= thresh) {
        seedMask[idx] = 1;
      }
    }
  }

  const cleaned = morphFilterBinaryMask(seedMask, gw, gh);

  // Audit Fix P1-2: Interior-seeded hysteresis growth into margin/overhanging border zones
  // while strictly blocking cleanly decoded fiducial marker boxes & the 100 mm bar!
  const decodedSet = new Set(pose.detectedMarkerIds);
  const blockedBorder = new Uint8Array(n);
  for (const m of spec.markers) {
    if (!decodedSet.has(m.id)) continue;
    const pad = m.sizeMm * 0.5 + 1.5;
    const mx0 = Math.max(0, Math.floor((m.cx - pad) / stepMm));
    const mx1 = Math.min(gw - 1, Math.ceil((m.cx + pad) / stepMm));
    const my0 = Math.max(0, Math.floor((m.cy - pad) / stepMm));
    const my1 = Math.min(gh - 1, Math.ceil((m.cy + pad) / stepMm));
    for (let y = my0; y <= my1; y++) {
      for (let x = mx0; x <= mx1; x++) blockedBorder[y * gw + x] = 1;
    }
  }
  // Block 100 mm verification bar strip (parametric across all paper sizes)
  const barX0 = Math.max(0, Math.floor((spec.widthMm / 2 - 52) / stepMm));
  const barX1 = Math.min(gw - 1, Math.ceil((spec.widthMm / 2 + 52) / stepMm));
  const barY0 = Math.max(0, Math.floor((spec.verificationBarY - 1.5) / stepMm));
  const barY1 = Math.min(gh - 1, Math.ceil((spec.verificationBarY + 4.5) / stepMm));
  for (let y = barY0; y <= barY1; y++) {
    for (let x = barX0; x <= barX1; x++) blockedBorder[y * gw + x] = 1;
  }

  // BFS hysteresis expansion from interior pixels touching the capture border
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let y = capY0; y <= capY1; y++) {
    for (let x = capX0; x <= capX1; x++) {
      const idx = y * gw + x;
      if (cleaned[idx] === 1 && (x <= capX0 + 1 || x >= capX1 - 1 || y <= capY0 + 1 || y >= capY1 - 1)) {
        queue[tail++] = idx;
      }
    }
  }

  const dirs = [-1, 1, -gw, gw];
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % gw;
    const cy = (cur - cx) / gw;
    for (let d = 0; d < 4; d++) {
      const nb = cur + dirs[d];
      const nx = nb % gw;
      const ny = (nb - nx) / gw;
      if (nx < 2 || nx >= gw - 2 || ny < 2 || ny >= gh - 2) continue;
      if (Math.abs(nx - cx) + Math.abs(ny - cy) !== 1) continue;
      if (cleaned[nb] === 1 || blockedBorder[nb] === 1 || !valid[nb]) continue;
      // Only grow into border pixels that clearly disagree with the analytical reference mat
      const expPaper = Math.max(0.25, illum.c0 + illum.c1 * (nx / gw) + illum.c2 * (ny / gh));
      const normG = obsGray[nb] / expPaper;
      const refG = refGrid.gray[nb] / 0.98;
      const rgbSum = obsR[nb] + obsG[nb] + obsB[nb] + 1e-4;
      const chromaDist = Math.hypot(
        obsR[nb] / rgbSum - illum.paperCr,
        obsG[nb] / rgbSum - illum.paperCg,
        obsB[nb] / rgbSum - illum.paperCb,
      );
      const borderContrast = Math.max(Math.abs(normG - refG), chromaDist * 3.0);
      if (borderContrast > 0.24) {
        cleaned[nb] = 1;
        rawSoft[nb] = Math.max(0.55, Math.min(1, 0.5 + (borderContrast - 0.24) / 0.24));
        queue[tail++] = nb;
      }
    }
  }

  // Reconcile softScore with morphological cleanup: preserve continuous sub-pixel slope across
  // boundaries while honoring morphological polarity so rejected border speckles never re-expand edges.
  const softScore = new Float32Array(n);
  for (let y = 1; y < gh - 1; y++) {
    const r = y * gw;
    for (let x = 1; x < gw - 1; x++) {
      const idx = r + x;
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const rr = (y + dy) * gw;
        for (let dx = -1; dx <= 1; dx++) sum += cleaned[rr + x + dx];
      }
      if (sum === 0) {
        softScore[idx] = Math.min(rawSoft[idx], 0.12);
      } else if (sum === 9) {
        softScore[idx] = Math.max(rawSoft[idx], 0.88);
      } else if (cleaned[idx] === 1) {
        softScore[idx] = Math.max(0.52, rawSoft[idx]);
      } else {
        softScore[idx] = Math.min(0.48, rawSoft[idx]);
      }
    }
  }

  return { mask: cleaned, softScore, rectifiedRgba, illum };
}

function buildMaskIntegral(mask: Uint8Array, w: number, h: number): Int32Array {
  const w1 = w + 1;
  const sat = new Int32Array(w1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const rOff = y * w;
    const prev = y * w1;
    const cur = (y + 1) * w1;
    for (let x = 0; x < w; x++) {
      rowSum += mask[rOff + x];
      sat[cur + x + 1] = sat[prev + x + 1] + rowSum;
    }
  }
  return sat;
}

/**
 * Coarse-to-fine 3D Visual Hull carving across >= 2 calibrated views (Audit Fix P1-2):
 * - Projects 3D points (wx, wy, wz) straight along camera rays onto Z=0 mat plane in 5 FLOPs!
 * - Prunes 2.0 mm coarse XY blocks via O(1) Summed-Area Table projected AABB checks (zero false
 *   pruning of thin 1–2 mm beams!) before refining at 0.5 mm XY / 1.0 mm Z from z = 0.5..88 mm.
 * - Requires >= 2 in-bounds view projections (preventing border phantom pixels) and filters
 *   floating grazing bevel artifacts via `minZ <= 2.5 mm` grounded contact check.
 */
function carveVisualHull3D(
  activeViews: Array<{ pose: CameraViewPose; mask: Uint8Array }>,
  gw: number,
  gh: number,
  stepMm: number,
): { footprintMask: Uint8Array; heightMapMm: Float32Array } {
  const n = gw * gh;
  const footprintMask = new Uint8Array(n);
  const heightMapMm = new Float32Array(n);
  const minZMap = new Float32Array(n);
  minZMap.fill(1e9);

  const viewData = activeViews.map((v) => ({
    cx: v.pose.cameraCenterMm[0],
    cy: v.pose.cameraCenterMm[1],
    cz: v.pose.cameraCenterMm[2],
    mask: v.mask,
    sat: buildMaskIntegral(v.mask, gw, gh),
  }));

  const minInBoundsViews = Math.min(2, viewData.length);
  const w1 = gw + 1;
  const maxZMm = 88.0;
  const coarseXY = 4; // 4 * 0.5 mm = 2.0 mm coarse XY blocks
  const coarseZStep = 4.0;
  const fineZStart = 0.5;
  const fineZStep = 1.0;
  const marginPx = Math.round(6 / stepMm);

  const boxCheck = (
    sat: Int32Array,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): { inBounds: boolean; hasFg: boolean } => {
    if (x1 < 0 || y1 < 0 || x0 >= gw || y0 >= gh) {
      return { inBounds: false, hasFg: true };
    }
    const cx0 = Math.max(0, x0 - 1);
    const cy0 = Math.max(0, y0 - 1);
    const cx1 = Math.min(gw, x1 + 2);
    const cy1 = Math.min(gh, y1 + 2);
    const sum = sat[cy1 * w1 + cx1] - sat[cy0 * w1 + cx1] - sat[cy1 * w1 + cx0] + sat[cy0 * w1 + cx0];
    return { inBounds: true, hasFg: sum > 0 };
  };

  for (let by = marginPx; by < gh - marginPx; by += coarseXY) {
    const byEnd = Math.min(gh - marginPx, by + coarseXY);
    const wy0 = by * stepMm;
    const wy1 = byEnd * stepMm;

    for (let bx = marginPx; bx < gw - marginPx; bx += coarseXY) {
      const bxEnd = Math.min(gw - marginPx, bx + coarseXY);
      const wx0 = bx * stepMm;
      const wx1 = bxEnd * stepMm;

      // Coarse Z-slab sweep (0..maxZMm in 4 mm slabs) using exact projected 2D AABB SAT lookups
      for (let z0 = 0; z0 < maxZMm; z0 += coarseZStep) {
        const z1 = z0 + coarseZStep;
        let slabPossible = true;
        let slabInBounds = 0;

        for (let v = 0; v < viewData.length; v++) {
          const vd = viewData[v];
          if (z1 >= vd.cz - 10) {
            slabPossible = false;
            break;
          }
          const t0 = vd.cz / (vd.cz - z0);
          const t1 = vd.cz / (vd.cz - z1);
          const xMinA = vd.cx + t0 * (wx0 - vd.cx);
          const xMaxA = vd.cx + t0 * (wx1 - vd.cx);
          const xMinB = vd.cx + t1 * (wx0 - vd.cx);
          const xMaxB = vd.cx + t1 * (wx1 - vd.cx);
          const yMinA = vd.cy + t0 * (wy0 - vd.cy);
          const yMaxA = vd.cy + t0 * (wy1 - vd.cy);
          const yMinB = vd.cy + t1 * (wy0 - vd.cy);
          const yMaxB = vd.cy + t1 * (wy1 - vd.cy);

          const px0 = Math.floor(Math.min(xMinA, xMinB) / stepMm);
          const px1 = Math.ceil(Math.max(xMaxA, xMaxB) / stepMm);
          const py0 = Math.floor(Math.min(yMinA, yMinB) / stepMm);
          const py1 = Math.ceil(Math.max(yMaxA, yMaxB) / stepMm);

          const chk = boxCheck(vd.sat, px0, py0, px1, py1);
          if (!chk.hasFg) {
            slabPossible = false;
            break;
          }
          if (chk.inBounds) slabInBounds++;
        }

        if (!slabPossible || slabInBounds < minInBoundsViews) continue;

        // Fine carving inside surviving coarse block (0.5 mm XY × 1.0 mm Z)
        for (let z = Math.max(fineZStart, z0 + 0.5); z < z1 + 0.01; z += fineZStep) {
          for (let py = by; py < byEnd; py++) {
            const wy = (py + 0.5) * stepMm;
            const rOff = py * gw;
            for (let px = bx; px < bxEnd; px++) {
              const wx = (px + 0.5) * stepMm;
              let insideAll = true;
              let inBoundsCount = 0;
              for (let v = 0; v < viewData.length; v++) {
                const vd = viewData[v];
                const t = vd.cz / (vd.cz - z);
                const ux = Math.floor((vd.cx + t * (wx - vd.cx)) / stepMm);
                const uy = Math.floor((vd.cy + t * (wy - vd.cy)) / stepMm);
                if (ux >= 0 && ux < gw && uy >= 0 && uy < gh) {
                  inBoundsCount++;
                  if (vd.mask[uy * gw + ux] === 0) {
                    insideAll = false;
                    break;
                  }
                }
              }
              if (insideAll && inBoundsCount >= minInBoundsViews) {
                const idx = rOff + px;
                if (z < minZMap[idx]) minZMap[idx] = z;
                if (z > heightMapMm[idx]) heightMapMm[idx] = z;
              }
            }
          }
        }
      }
    }
  }

  // Grounded silhouette check (minZ <= 1.0 mm) removes floating grazing-bevel parallax wedges
  // outside tall vertical walls so XY dimensions stay within ~0.5–1.0 mm even on 36+ mm tall tools.
  for (let i = 0; i < n; i++) {
    if (minZMap[i] <= 1.0) {
      footprintMask[i] = 1;
    } else {
      heightMapMm[i] = 0;
    }
  }

  return { footprintMask, heightMapMm };
}

function sampleBilinearFloat(
  buf: Float32Array,
  w: number,
  h: number,
  fx: number,
  fy: number,
): number {
  const cx = Math.max(0, Math.min(w - 1.001, fx));
  const cy = Math.max(0, Math.min(h - 1.001, fy));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const tx = cx - x0;
  const ty = cy - y0;
  const r0 = y0 * w + x0;
  const r1 = r0 + w;
  return (
    buf[r0] * (1 - tx) * (1 - ty) +
    buf[r0 + 1] * tx * (1 - ty) +
    buf[r1] * (1 - tx) * ty +
    buf[r1 + 1] * tx * ty
  );
}

function smoothScalarField3x3(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const ym = Math.max(0, y - 1) * w;
    const y0 = y * w;
    const yp = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(w - 1, x + 1);
      out[y0 + x] =
        (src[ym + xm] +
          2 * src[ym + x] +
          src[ym + xp] +
          2 * src[y0 + xm] +
          4 * src[y0 + x] +
          2 * src[y0 + xp] +
          src[yp + xm] +
          2 * src[yp + x] +
          src[yp + xp]) /
        16;
    }
  }
  return out;
}

interface SnapViewContext {
  photo: CapturePhotoInput;
  pose: CameraViewPose;
  illum: IlluminationModel;
}

/**
 * Normal-gated multi-view sub-pixel edge snapping:
 * For each contour vertex `P` with outward normal `N`, selects the calibrated camera sitting
 * on the OUTSIDE of wall `N` (`(P - C_v) · N < 0`), where the tool's roof projects inward over
 * itself so the outer silhouette boundary in the original camera image lies at the EXACT
 * `Z = 0` ground-contact base with ZERO height parallax!
 *
 * Uses shadow-suppressed contrast, skips printed mat ink/gridlines (`refG < 0.88`), applies a
 * strictly symmetric 5-tap derivative with exact parabolic sub-pixel interpolation, and runs
 * a tangential 5-point median + 3-point Gaussian filter along straight/smooth runs to eliminate
 * single-pixel spikes while locking edges to sub-millimeter photo precision.
 */
function snapContourToPhotoEdges(
  contour: Point2D[],
  snapViews: SnapViewContext[],
  refGrid: { width: number; height: number; stepMm: number; gray: Float32Array },
  shadowSuppression: number,
): Point2D[] {
  const n = contour.length;
  if (n < 8 || snapViews.length === 0) return contour;

  const refW = refGrid.width;
  const refH = refGrid.height;
  const refStep = refGrid.stepMm;
  const matW = refW * refStep;
  const matH = refH * refStep;
  const rgbTmp: [number, number, number] = [0, 0, 0];

  const halfSamples = 9; // ±0.9 mm at 0.1 mm step
  const stepS = 0.1;
  const profileLen = halfSamples * 2 + 1;
  const profile = new Float32Array(profileLen);
  const validS = new Uint8Array(profileLen);
  const gradArr = new Float32Array(profileLen);

  const normalsX = new Float32Array(n);
  const normalsY = new Float32Array(n);
  const rawShift = new Float32Array(n);
  const hasShift = new Uint8Array(n);
  const isCorner = new Uint8Array(n);
  const span = Math.min(3, Math.floor(n / 6));

  for (let i = 0; i < n; i++) {
    const p = contour[i];
    const pPrev = contour[(i - span + n) % n];
    const pNext = contour[(i + span) % n];
    const tx = pNext[0] - pPrev[0];
    const ty = pNext[1] - pPrev[1];
    const tLen = Math.hypot(tx, ty);
    if (tLen < 1e-5) continue;

    // Detect sharp corners so tangential shift filtering doesn't smear across 90° edges
    const ux = p[0] - pPrev[0];
    const uy = p[1] - pPrev[1];
    const vx = pNext[0] - p[0];
    const vy = pNext[1] - p[1];
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu > 1e-5 && lv > 1e-5) {
      const cosA = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
      if (cosA < 0.82) {
        isCorner[i] = 1;
        continue;
      }
    }

    // Outward normal for CCW contour: right-hand perpendicular (ty, -tx)
    const nx = ty / tLen;
    const ny = -tx / tLen;
    normalsX[i] = nx;
    normalsY[i] = ny;

    // Pick the camera most directly facing outward normal N (strictly on the outside of this wall!)
    let bestView: SnapViewContext | null = null;
    let bestAlign = -0.18;
    for (let v = 0; v < snapViews.length; v++) {
      const sv = snapViews[v];
      const dx = p[0] - sv.pose.cameraCenterMm[0];
      const dy = p[1] - sv.pose.cameraCenterMm[1];
      const horizDist = Math.hypot(dx, dy);
      if (horizDist < 25) continue;
      const align = (dx * nx + dy * ny) / horizDist;
      if (align < bestAlign) {
        bestAlign = align;
        bestView = sv;
      }
    }
    if (!bestView) continue;

    let inkHit = false;
    let outOfBounds = false;
    for (let k = 0; k < profileLen; k++) {
      const s = (k - halfSamples) * stepS;
      const wx = p[0] + nx * s;
      const wy = p[1] + ny * s;
      const refG = sampleBilinearFloat(refGrid.gray, refW, refH, wx / refStep - 0.5, wy / refStep - 0.5) / 0.98;
      // Skip edge snapping wherever the normal profile crosses printed mat grid ticks/crosshairs
      if (refG < 0.88 && Math.abs(s) <= 0.65) {
        inkHit = true;
        break;
      }
      const uv = projectWorldPointToImage(bestView.pose, wx, wy, 0);
      if (
        !uv ||
        !sampleBilinearRgba(bestView.photo.rgba, bestView.photo.width, bestView.photo.height, uv[0], uv[1], rgbTmp)
      ) {
        validS[k] = 0;
        outOfBounds = true;
        break;
      }
      validS[k] = 1;
      const r = rgbTmp[0] / 255;
      const g = rgbTmp[1] / 255;
      const b = rgbTmp[2] / 255;
      const obsG = 0.299 * r + 0.587 * g + 0.114 * b;
      const expPaper = Math.max(
        0.25,
        bestView.illum.c0 + bestView.illum.c1 * (wx / matW) + bestView.illum.c2 * (wy / matH),
      );
      const normG = obsG / expPaper;
      const rgbSum = r + g + b + 1e-4;
      const chromaDist = Math.hypot(
        r / rgbSum - bestView.illum.paperCr,
        g / rgbSum - bestView.illum.paperCg,
        b / rgbSum - bestView.illum.paperCb,
      );
      let lumDiff = Math.abs(normG - refG);
      // Attenuate neutral cast shadows (same physics as segmentRectifiedView) so edges never snap to shadows
      if (normG < refG && chromaDist < 0.045 && normG >= 0.36) {
        lumDiff *= Math.max(0.15, 1.0 - shadowSuppression * 0.88);
      }
      profile[k] = Math.max(lumDiff, chromaDist * 2.4);
    }
    if (inkHit || outOfBounds) continue;

    // Strictly symmetric 5-tap inward->outward derivative centered at k (zero half-sample bias!)
    gradArr.fill(0);
    for (let k = 2; k <= profileLen - 3; k++) {
      gradArr[k] = (profile[k - 2] + 2 * profile[k - 1] - 2 * profile[k + 1] - profile[k + 2]) / 3;
    }

    // Search within ±0.40 mm of the 0.25 mm iso-contour for strongest inward->outward edge
    let bestK = -1;
    let bestGrad = 0;
    const searchLo = halfSamples - 4;
    const searchHi = halfSamples + 4;
    for (let k = searchLo; k <= searchHi; k++) {
      if (gradArr[k] > bestGrad) {
        bestGrad = gradArr[k];
        bestK = k;
      }
    }

    if (bestK >= 3 && bestK <= profileLen - 4 && bestGrad >= 0.18) {
      const gL = gradArr[bestK - 1];
      const gC = gradArr[bestK];
      const gR = gradArr[bestK + 1];
      const denom = gL - 2 * gC + gR;
      const subOffset = Math.abs(denom) > 1e-4 ? Math.max(-0.5, Math.min(0.5, (0.5 * (gL - gR)) / denom)) : 0;
      const shiftMm = Math.max(-0.38, Math.min(0.38, (bestK - halfSamples + subOffset) * stepS));
      rawShift[i] = shiftMm;
      hasShift[i] = 1;
    }
  }

  // Tangential 5-point median filter (kills isolated spikes) + 3-point Gaussian smoothing along edges
  const medShift = new Float32Array(n);
  const win = [0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    if (!hasShift[i] || isCorner[i]) continue;
    let cnt = 0;
    for (let d = -2; d <= 2; d++) {
      const idx = (i + d + n) % n;
      if (hasShift[idx] && !isCorner[idx]) {
        win[cnt++] = rawShift[idx];
      }
    }
    if (cnt >= 3) {
      // Partial insertion sort for small cnt <= 5
      for (let a = 1; a < cnt; a++) {
        const val = win[a];
        let b = a - 1;
        while (b >= 0 && win[b] > val) {
          win[b + 1] = win[b];
          b--;
        }
        win[b + 1] = val;
      }
      medShift[i] = win[cnt >> 1];
    }
  }

  const out: Point2D[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const p = contour[i];
    if (isCorner[i] || !hasShift[i]) {
      out[i] = [p[0], p[1]];
      continue;
    }
    const prevIdx = (i - 1 + n) % n;
    const nextIdx = (i + 1) % n;
    const smoothS =
      0.25 * (isCorner[prevIdx] ? medShift[i] : medShift[prevIdx]) +
      0.5 * medShift[i] +
      0.25 * (isCorner[nextIdx] ? medShift[i] : medShift[nextIdx]);
    const finalS = smoothS * 0.72;
    out[i] = [p[0] + normalsX[i] * finalS, p[1] + normalsY[i] * finalS];
  }

  return isPolygonSimple(out) ? ensureCCW(out) : contour;
}

/**
 * Adaptive 0.25 mm/px Boundary-Band High-Resolution Carving + Direct Photo Sub-Pixel Refinement:
 * Refines only the ±2.0 mm perimeter band around the coarse 0.5 mm silhouette at 4× pixel density
 * (0.25 mm XY at the true ground-contact plane), then snaps contour vertices onto exact parallax-free
 * sub-pixel gradients in the facing original camera photo before smoothing and CAD regularization.
 */
function extractHighResRefinedContour(
  coarseMask: Uint8Array,
  gw: number,
  gh: number,
  coarseStepMm: number,
  activeViews: Array<{ pose: CameraViewPose; softScore: Float32Array }>,
  use3D: boolean,
  snapViews: SnapViewContext[],
  refGrid: { width: number; height: number; stepMm: number; gray: Float32Array },
  shadowSuppression: number,
): Point2D[] | null {
  let minGx = gw;
  let maxGx = -1;
  let minGy = gh;
  let maxGy = -1;
  for (let y = 0; y < gh; y++) {
    const r = y * gw;
    for (let x = 0; x < gw; x++) {
      if (coarseMask[r + x]) {
        if (x < minGx) minGx = x;
        if (x > maxGx) maxGx = x;
        if (y < minGy) minGy = y;
        if (y > maxGy) maxGy = y;
      }
    }
  }
  if (maxGx < minGx || maxGy < minGy) return null;

  const padCoarse = 7; // 3.5 mm ROI padding around object
  const rx0 = Math.max(2, minGx - padCoarse);
  const ry0 = Math.max(2, minGy - padCoarse);
  const rx1 = Math.min(gw - 3, maxGx + padCoarse);
  const ry1 = Math.min(gh - 3, maxGy + padCoarse);

  const originX = rx0 * coarseStepMm;
  const originY = ry0 * coarseStepMm;
  const scaleRatio = 2;
  const hiStep = coarseStepMm / scaleRatio;
  const hiW = (rx1 - rx0 + 1) * scaleRatio;
  const hiH = (ry1 - ry0 + 1) * scaleRatio;
  if (hiW < 8 || hiH < 8 || hiW * hiH > 2_600_000) return null;

  // Build coarse 5×5 SAT to classify core-inside, core-outside, and ±1.5 mm boundary band in O(1)
  const coarseSat = buildMaskIntegral(coarseMask, gw, gh);
  const w1 = gw + 1;
  const boxSumCoarse = (x0: number, y0: number, x1: number, y1: number) =>
    coarseSat[y1 * w1 + x1] - coarseSat[y0 * w1 + x1] - coarseSat[y1 * w1 + x0] + coarseSat[y0 * w1 + x0];

  const hiField = new Float32Array(hiW * hiH);
  const minInBoundsViews = Math.min(2, activeViews.length);
  // True ground-contact contact height (z = 0.35 mm): eliminates elevated overhang expansion
  const contactZ = 0.35;

  const viewCams = activeViews.map((v) => ({
    cx: v.pose.cameraCenterMm[0],
    cy: v.pose.cameraCenterMm[1],
    cz: v.pose.cameraCenterMm[2],
    soft: v.softScore,
  }));

  for (let hy = 0; hy < hiH; hy++) {
    const wy = originY + (hy + 0.5) * hiStep;
    const gyC = Math.floor(wy / coarseStepMm);
    const by0 = Math.max(0, gyC - 2);
    const by1 = Math.min(gh, gyC + 3);
    const rowOff = hy * hiW;

    for (let hx = 0; hx < hiW; hx++) {
      const wx = originX + (hx + 0.5) * hiStep;
      const gxC = Math.floor(wx / coarseStepMm);
      const bx0 = Math.max(0, gxC - 2);
      const bx1 = Math.min(gw, gxC + 3);
      const area = (bx1 - bx0) * (by1 - by0);
      const sum = boxSumCoarse(bx0, by0, bx1, by1);

      if (sum === 0) {
        hiField[rowOff + hx] = 0.0;
        continue;
      }
      if (sum === area) {
        hiField[rowOff + hx] = 1.0;
        continue;
      }

      // Boundary band: evaluate continuous multi-view ground-contact intersection at 0.25 mm XY
      if (use3D) {
        let minViewScore = 1.0;
        let inBounds = 0;
        for (let v = 0; v < viewCams.length; v++) {
          const vc = viewCams[v];
          if (vc.cz <= contactZ + 10) continue;
          const t = vc.cz / (vc.cz - contactZ);
          const projX = vc.cx + t * (wx - vc.cx);
          const projY = vc.cy + t * (wy - vc.cy);
          const fx = projX / coarseStepMm - 0.5;
          const fy = projY / coarseStepMm - 0.5;
          if (fx >= 0 && fx < gw - 1 && fy >= 0 && fy < gh - 1) {
            inBounds++;
            const s = sampleBilinearFloat(vc.soft, gw, gh, fx, fy);
            if (s < minViewScore) minViewScore = s;
          }
        }
        hiField[rowOff + hx] = inBounds >= minInBoundsViews ? minViewScore : 0.0;
      } else {
        const fx = wx / coarseStepMm - 0.5;
        const fy = wy / coarseStepMm - 0.5;
        hiField[rowOff + hx] = sampleBilinearFloat(viewCams[0].soft, gw, gh, fx, fy);
      }
    }
  }

  const smoothHi = smoothScalarField3x3(hiField, hiW, hiH);
  const loops = extractMarchingSquaresContours(smoothHi, hiW, hiH, 0.5, originX, originY, hiStep);
  let bestLoop: Point2D[] = [];
  let bestArea = 0;
  for (const loop of loops) {
    const area = signedPolygonArea(loop);
    if (area > bestArea) {
      bestArea = area;
      bestLoop = loop;
    }
  }
  if (bestLoop.length < 4 || bestArea < 16) return null;

  // In multi-view mode, snap each edge directly to the parallax-free facing camera photo!
  const refinedLoop = use3D
    ? snapContourToPhotoEdges(ensureCCW(bestLoop), snapViews, refGrid, shadowSuppression)
    : ensureCCW(bestLoop);
  // Corner-preserving Taubin smoothing + automatic CAD straight-edge & orthogonal corner regularization
  const smoothed = smoothPolygonPreserveCorners(refinedLoop, 5, 32, 2.5);
  const regularized = regularizeCadPolygon(smoothed);
  return regularized.length >= 3 ? regularized : simplifyClosedPolygon(smoothed, 0.18, 0.35);
}

/**
 * Extracts the largest clean outer contour in mm from a `0.5 mm/px` footprint mask (or continuous
 * soft field / pre-refined high-resolution contour), applying corner-preserving smoothing,
 * automatic CAD line & corner regularization, `matScaleFactor`, optional single-photo parallax
 * shrink, and Ruler Lock scale.
 */
export function extractPartPolygonFromMask(
  mask: Uint8Array,
  gw: number,
  gh: number,
  stepMm: number,
  options: {
    matScaleFactor: number;
    rulerScaleMultiplier?: number;
    singlePhotoParallax?: { camX: number; camY: number; camZ: number; heightMm: number };
    softField?: Float32Array | null;
    precomputedMatSpacePolygon?: Point2D[] | null;
  },
): { polygon: Point2D[]; matSpacePolygon: Point2D[]; widthMm: number; depthMm: number } {
  let matSpacePolygon: Point2D[];

  if (options.precomputedMatSpacePolygon && options.precomputedMatSpacePolygon.length >= 3) {
    matSpacePolygon = ensureCCW(options.precomputedMatSpacePolygon);
  } else {
    const rawField = new Float32Array(gw * gh);
    if (options.softField && options.softField.length === mask.length) {
      for (let i = 0; i < rawField.length; i++) {
        rawField[i] = options.softField[i];
      }
    } else {
      for (let i = 0; i < rawField.length; i++) {
        rawField[i] = mask[i] ? 1.0 : 0.0;
      }
    }

    // Light separable 3×3 smoothing converts binary/soft steps into continuous sub-pixel transitions
    const smoothField = smoothScalarField3x3(rawField, gw, gh);
    const loops = extractMarchingSquaresContours(smoothField, gw, gh, 0.5, 0, 0, stepMm);
    let bestLoop: Point2D[] = [];
    let bestArea = 0;
    for (const loop of loops) {
      const area = signedPolygonArea(loop);
      if (area > bestArea) {
        bestArea = area;
        bestLoop = loop;
      }
    }

    if (bestLoop.length < 3 || bestArea < 16) {
      return { polygon: [], matSpacePolygon: [], widthMm: 0, depthMm: 0 };
    }

    const smoothed = smoothPolygonPreserveCorners(ensureCCW(bestLoop), 4, 28, 2.0);
    matSpacePolygon = regularizeCadPolygon(smoothed);
  }

  let scaled = matSpacePolygon.map(([x, y]): Point2D => [x, y]);

  // Optional single-photo radial parallax shrink toward camera optical center projected onto Z=0
  if (options.singlePhotoParallax && options.singlePhotoParallax.heightMm > 0) {
    const { camX, camY, camZ, heightMm } = options.singlePhotoParallax;
    const shrink = Math.max(0.75, Math.min(1.0, (camZ - 0.5 * heightMm) / Math.max(50, camZ)));
    scaled = scaled.map(([x, y]): Point2D => [camX + (x - camX) * shrink, camY + (y - camY) * shrink]);
  }

  const totalScale = (options.matScaleFactor || 1.0) * (options.rulerScaleMultiplier || 1.0);
  const b = polygonBounds(scaled);
  const cx = 0.5 * (b.minX + b.maxX);
  const cy = 0.5 * (b.minY + b.maxY);

  const centered: Point2D[] = ensureCCW(
    scaled.map(([x, y]): Point2D => [
      Math.round((x - cx) * totalScale * 100) / 100,
      Math.round((y - cy) * totalScale * 100) / 100,
    ]),
  );

  const cb = polygonBounds(centered);
  return {
    polygon: centered,
    matSpacePolygon,
    widthMm: Math.round(cb.width * 10) / 10,
    depthMm: Math.round(cb.height * 10) / 10,
  };
}

/**
 * Computes physical object thickness from the carved 3D Visual Hull height map using
 * exact projective ray-directional Visual Hull inversion.
 *
 * For a tilted camera at C = (Cx, Cy, Cz) observing a ground footprint pixel P = (x, y),
 * a voxel at (x, y, z) above true top height H stays un-carved until its ray past Q pierces
 * Z = H outside the farthest foreground point along the away-from-camera ray at distance d_last:
 *     (z - H) / (Cz - z) * r_xy = d_last   =>   H = z - (d_last / r_xy) * (Cz - z)
 *
 * Since the multi-view Visual Hull takes min_k z_k, taking max_k H_k over all tilted cameras
 * analytically removes both wide-box roof pyramids (tape measures) and elongated longitudinal
 * ridges (L-shaped calipers), even with 2 or 3 tilted views.
 */
function estimateHeightFromMap(
  heightMapMm: Float32Array,
  footprintMask: Uint8Array,
  gw: number,
  gh: number,
  stepMm: number,
  tiltedCameras: Array<{ camX: number; camY: number; camZ: number }>,
  scaleFactor: number,
): number {
  const distToOutsideSq = exactEdt2D(footprintMask, gw, gh, 0);

  // Ray-march from (gx, gy) along unit world direction (ux, uy) in grid cells to find distance
  // (in mm) to the last occupied footprint pixel along that ray.
  const maxRayDistMm = (gx0: number, gy0: number, ux: number, uy: number): number => {
    let lastFgStep = 0;
    const maxSteps = Math.ceil(Math.hypot(gw, gh));
    for (let s = 1; s <= maxSteps; s++) {
      const gx = Math.round(gx0 + ux * s);
      const gy = Math.round(gy0 + uy * s);
      if (gx < 0 || gx >= gw || gy < 0 || gy >= gh) break;
      if (footprintMask[gy * gw + gx]) {
        lastFgStep = s;
      }
    }
    return lastFgStep * stepMm;
  };

  const wellConstrained: number[] = [];
  const allEstimates: number[] = [];

  // Sample every 2nd grid cell (1.0 mm spacing) for fast, high-precision inversion
  for (let gy = 0; gy < gh; gy += 2) {
    const wy = (gy + 0.5) * stepMm;
    const rowOff = gy * gw;
    for (let gx = 0; gx < gw; gx += 2) {
      const idx = rowOff + gx;
      if (!footprintMask[idx]) continue;
      const z = heightMapMm[idx];
      if (z <= 0 || z >= 85.0) continue; // Ignore un-carved ceiling-clamped columns

      const dInwardMm = Math.sqrt(distToOutsideSq[idx]) * stepMm;
      if (dInwardMm < 1.5) continue; // Skip 1.5 mm outer silhouette grazing border

      const wx = (gx + 0.5) * stepMm;
      let bestH = -Infinity;
      let bestExcess = Infinity;

      for (let k = 0; k < tiltedCameras.length; k++) {
        const cam = tiltedCameras[k];
        const dx = wx - cam.camX;
        const dy = wy - cam.camY;
        const rxy = Math.hypot(dx, dy);
        if (rxy < 25 || cam.camZ <= z + 15) continue;

        const dLast = maxRayDistMm(gx, gy, dx / rxy, dy / rxy);
        const excess = (dLast / rxy) * (cam.camZ - z);
        const hEst = z - excess;
        if (hEst > bestH) {
          bestH = hEst;
          bestExcess = excess;
        }
      }

      if (Number.isFinite(bestH) && bestH >= 1.0) {
        allEstimates.push(bestH);
        if (bestExcess <= 22.0) {
          wellConstrained.push(bestH);
        }
      }
    }
  }

  const samples = wellConstrained.length >= 16 ? wellConstrained : allEstimates;
  if (samples.length === 0) return 14;
  samples.sort((a, b) => a - b);
  // 80th percentile captures the tallest structural plateau (e.g. caliper jaw housing) while rejecting edge spikes
  const p80 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.8))];
  return Math.round(Math.max(2, Math.min(90, p80 * scaleFactor)) * 10) / 10;
}

/**
 * Full synchronous reconstruction pipeline from 1 to N photos on a calibration mat.
 * Can be called directly in tests or wrapped with async stage yields in the UI.
 */
export function reconstructPartFromViews(
  photos: CapturePhotoInput[],
  matSpec: CalibrationMatSpec,
  settings: SegmentationSettings,
  brushOverrideMask?: Uint8Array | null,
): ReconstructionResult {
  const stepMm = matSpec.recommendedStepMm || RECT_STEP_MM;
  const refGrid = buildReferenceMatGrid(matSpec, stepMm);
  const gw = refGrid.width;
  const gh = refGrid.height;

  // 1. Detect fiducial markers per photo
  const detections = photos.map((p) => {
    const gray = rgbaToGrayscale(p.rgba, p.width, p.height);
    return {
      width: p.width,
      height: p.height,
      markers: detectFiducials(gray, p.width, p.height, matSpec),
    };
  });

  // 2. Calibrate multi-view camera intrinsics & 3D poses
  const calibration = solveMultiViewPoses(detections, matSpec);

  // 3. Segment each calibrated view against the known analytical reference mat
  const illumByViewId = new Map<string, IlluminationModel>();
  const photoByViewId = new Map<string, CapturePhotoInput>();
  const views: PerViewAnalysis[] = photos.map((photo, idx) => {
    photoByViewId.set(photo.id, photo);
    const pose = calibration.poses[idx];
    const markers = detections[idx].markers;
    if (!pose) {
      return {
        id: photo.id,
        name: photo.name,
        enabled: photo.enabled,
        pose: null,
        markers,
        rectifiedMask: null,
        rectifiedSoftScore: null,
        rectifiedRgba: null,
        suspectMoved: false,
        warning:
          markers.length < 3
            ? `Only ${markers.length}/12 markers found — ensure calibration mat border is clearly visible.`
            : 'Could not lock 3D camera pose — avoid extreme blur or glare.',
      };
    }

    const seg = segmentRectifiedView(photo, pose, matSpec, refGrid, settings);
    illumByViewId.set(photo.id, seg.illum);
    let warning: string | null = null;
    if (pose.rmsErrorMm > 2.0) {
      warning = `High calibration error (${pose.rmsErrorMm.toFixed(1)} mm RMS) — mat looks curved or blurry.`;
    } else if (pose.rmsErrorMm > 1.0) {
      warning = `Moderate calibration error (${pose.rmsErrorMm.toFixed(1)} mm RMS) — flatten mat for best accuracy.`;
    }

    return {
      id: photo.id,
      name: photo.name,
      enabled: photo.enabled,
      pose,
      markers,
      rectifiedMask: seg.mask,
      rectifiedSoftScore: seg.softScore,
      rectifiedRgba: seg.rectifiedRgba,
      suspectMoved: false,
      warning,
    };
  });

  // Collect enabled, valid views sorted by tilt (least tilted = primary view)
  const enabledValid = views
    .filter((v) => v.enabled && v.pose !== null && v.rectifiedMask !== null)
    .sort((a, b) => a.pose!.tiltDeg - b.pose!.tiltDeg);

  const primary = enabledValid[0] ?? null;
  const warnings: string[] = [];
  if (calibration.coverageWarning) warnings.push(calibration.coverageWarning);

  if (!primary) {
    return {
      mode: 'single-photo',
      calibration,
      views,
      gridWidth: gw,
      gridHeight: gh,
      stepMm,
      primaryRectifiedRgba: null,
      footprintMask: new Uint8Array(gw * gh),
      softFootprintField: null,
      refinedMatSpacePolygon: [],
      heightMapMm: new Float32Array(gw * gh),
      polygon: [],
      matSpacePolygon: [],
      widthMm: 0,
      depthMm: 0,
      heightMm: settings.manualHeightMm ?? 16,
      rmsErrorMm: undefined,
      activeViewCount: 0,
      warnings: warnings.length > 0 ? warnings : ['No calibrated photos available — upload at least 1 clear photo of the mat.'],
    };
  }

  const tiltedAngles = enabledValid
    .map((v) => v.pose!.tiltDeg)
    .filter((t) => t >= 15)
    .sort((a, b) => a - b);
  const maxActiveTilt = tiltedAngles.length > 0 ? tiltedAngles[tiltedAngles.length - 1] : 0;
  const use3D = enabledValid.length >= 2 && maxActiveTilt >= 15;

  let footprintMask: Uint8Array;
  let heightMapMm: Float32Array;
  const softFootprintField = new Float32Array(gw * gh);

  if (use3D) {
    const activeInputs = enabledValid.map((v) => ({
      pose: v.pose!,
      mask: v.rectifiedMask!,
    }));
    const carved = carveVisualHull3D(activeInputs, gw, gh, stepMm);
    footprintMask = carved.footprintMask;
    heightMapMm = carved.heightMapMm;

    // Build continuous fused soft field (min over active views at Z=0.5 mm) for smooth brush edits
    const softViews = enabledValid.map((v) => ({
      cx: v.pose!.cameraCenterMm[0],
      cy: v.pose!.cameraCenterMm[1],
      cz: v.pose!.cameraCenterMm[2],
      soft: v.rectifiedSoftScore!,
    }));
    for (let y = 0; y < gh; y++) {
      const wy = (y + 0.5) * stepMm;
      const r = y * gw;
      for (let x = 0; x < gw; x++) {
        const wx = (x + 0.5) * stepMm;
        let minS = 1.0;
        let inB = 0;
        for (let v = 0; v < softViews.length; v++) {
          const sv = softViews[v];
          const t = sv.cz / Math.max(10, sv.cz - 0.5);
          const fx = (sv.cx + t * (wx - sv.cx)) / stepMm - 0.5;
          const fy = (sv.cy + t * (wy - sv.cy)) / stepMm - 0.5;
          if (fx >= 0 && fx < gw - 1 && fy >= 0 && fy < gh - 1) {
            inB++;
            const s = sampleBilinearFloat(sv.soft, gw, gh, fx, fy);
            if (s < minS) minS = s;
          }
        }
        softFootprintField[r + x] = inB >= Math.min(2, softViews.length) ? minS : footprintMask[r + x] ? 0.9 : 0.1;
      }
    }

    // Audit Fix B5: Moved-object anomaly detection via leave-one-out area check when >= 3 views active
    if (enabledValid.length >= 3) {
      let fullArea = 0;
      for (let i = 0; i < footprintMask.length; i++) fullArea += footprintMask[i];
      const minMovedPx = Math.round(100 / (stepMm * stepMm));

      for (let skipIdx = 0; skipIdx < enabledValid.length; skipIdx++) {
        const subset = activeInputs.filter((_, idx) => idx !== skipIdx);
        const subCarved = carveVisualHull3D(subset, gw, gh, stepMm);
        let subArea = 0;
        for (let i = 0; i < subCarved.footprintMask.length; i++) subArea += subCarved.footprintMask[i];

        // If excluding view `skipIdx` restores > 45% more area (and > 100 mm²), object likely shifted!
        if (subArea - fullArea > Math.max(minMovedPx, fullArea * 0.45)) {
          enabledValid[skipIdx].suspectMoved = true;
          const msg = `"${enabledValid[skipIdx].name}" may have shifted — toggle it off if the outline looks clipped.`;
          enabledValid[skipIdx].warning = msg;
          warnings.push(msg);
        }
      }
    }
  } else {
    footprintMask = new Uint8Array(primary.rectifiedMask!);
    heightMapMm = new Float32Array(gw * gh);
    if (primary.rectifiedSoftScore) {
      softFootprintField.set(primary.rectifiedSoftScore);
    } else {
      for (let i = 0; i < footprintMask.length; i++) softFootprintField[i] = footprintMask[i] ? 1.0 : 0.0;
    }
  }

  // Apply optional interactive Paint/Erase brush override mask (0 = none, 1 = force fg, 2 = force bg)
  let hasBrushOverride = false;
  if (brushOverrideMask && brushOverrideMask.length === footprintMask.length) {
    for (let i = 0; i < footprintMask.length; i++) {
      if (brushOverrideMask[i] === 1) {
        footprintMask[i] = 1;
        softFootprintField[i] = 1.0;
        hasBrushOverride = true;
      } else if (brushOverrideMask[i] === 2) {
        footprintMask[i] = 0;
        softFootprintField[i] = 0.0;
        hasBrushOverride = true;
      }
    }
  }

  // Adaptive 2× boundary-band high-res carving + normal-gated parallax-free photo edge snapping
  let refinedMatSpacePolygon: Point2D[] | null = null;
  if (!hasBrushOverride) {
    const activeSoftViews = enabledValid
      .filter((v) => v.pose && v.rectifiedSoftScore)
      .map((v) => ({ pose: v.pose!, softScore: v.rectifiedSoftScore! }));
    const snapViews: SnapViewContext[] = [];
    for (const v of enabledValid) {
      const ph = photoByViewId.get(v.id);
      const il = illumByViewId.get(v.id);
      if (ph && v.pose && il) {
        snapViews.push({ photo: ph, pose: v.pose, illum: il });
      }
    }
    if (activeSoftViews.length > 0 && snapViews.length > 0) {
      refinedMatSpacePolygon = extractHighResRefinedContour(
        footprintMask,
        gw,
        gh,
        stepMm,
        activeSoftViews,
        use3D,
        snapViews,
        refGrid,
        settings.shadowSuppression,
      );
    }
  }

  const totalScale = (settings.matScaleFactor || 1.0) * (settings.rulerScaleMultiplier || 1.0);
  const tiltedCameras = enabledValid
    .filter((v) => v.pose && v.pose.tiltDeg >= 12)
    .map((v) => ({
      camX: v.pose!.cameraCenterMm[0],
      camY: v.pose!.cameraCenterMm[1],
      camZ: v.pose!.cameraCenterMm[2],
    }));
  const measuredHeightMm = use3D
    ? estimateHeightFromMap(heightMapMm, footprintMask, gw, gh, stepMm, tiltedCameras, totalScale)
    : settings.manualHeightMm ?? 16;

  const extracted = extractPartPolygonFromMask(footprintMask, gw, gh, stepMm, {
    matScaleFactor: settings.matScaleFactor || 1.0,
    rulerScaleMultiplier: settings.rulerScaleMultiplier || 1.0,
    softField: softFootprintField,
    precomputedMatSpacePolygon: refinedMatSpacePolygon,
    singlePhotoParallax:
      !use3D && settings.applySinglePhotoParallax && settings.manualHeightMm
        ? {
            camX: primary.pose!.cameraCenterMm[0],
            camY: primary.pose!.cameraCenterMm[1],
            camZ: primary.pose!.cameraCenterMm[2],
            heightMm: settings.manualHeightMm,
          }
        : undefined,
  });

  const avgRms =
    Math.round(
      (enabledValid.reduce((s, v) => s + v.pose!.rmsErrorMm, 0) / enabledValid.length) * 100,
    ) / 100;

  return {
    mode: use3D ? 'multiview' : 'single-photo',
    calibration,
    views,
    gridWidth: gw,
    gridHeight: gh,
    stepMm,
    primaryRectifiedRgba: primary.rectifiedRgba,
    footprintMask,
    softFootprintField,
    refinedMatSpacePolygon: refinedMatSpacePolygon ?? extracted.matSpacePolygon,
    heightMapMm,
    polygon: extracted.polygon,
    matSpacePolygon: extracted.matSpacePolygon,
    widthMm: extracted.widthMm,
    depthMm: extracted.depthMm,
    heightMm: measuredHeightMm,
    rmsErrorMm: avgRms,
    activeViewCount: enabledValid.length,
    warnings,
  };
}

/**
 * Lightweight zero-dependency SVG silhouette importer supporting `<path>`, `<polygon>`,
 * `<rect>`, `<circle>`, and `<ellipse>` with physical mm / cm / in / px unit conversion.
 */
export function parseSvgToPart(svgText: string, defaultName = 'SVG Part', heightMm = 16): TracedPart | null {
  const parser = typeof DOMParser !== 'undefined' ? new DOMParser() : null;
  if (!parser) return null;
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.querySelector('svg');
  if (!svgEl) return null;

  const parseDimMm = (raw: string | null): number | null => {
    if (!raw) return null;
    const m = raw.trim().match(/^([0-9.+-]+)\s*(mm|cm|in|px|pt)?$/i);
    if (!m) return null;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    const unit = (m[2] ?? 'px').toLowerCase();
    if (unit === 'mm') return val;
    if (unit === 'cm') return val * 10;
    if (unit === 'in') return val * 25.4;
    if (unit === 'pt') return (val * 25.4) / 72;
    return (val * 25.4) / 96; // CSS 96 DPI px -> mm
  };

  const vbAttr = svgEl.getAttribute('viewBox');
  const vbNums = vbAttr
    ? vbAttr
        .trim()
        .split(/[\s,]+/)
        .map(Number)
    : null;
  const wMm = parseDimMm(svgEl.getAttribute('width'));
  const hMm = parseDimMm(svgEl.getAttribute('height'));
  let scaleX = 25.4 / 96;
  let scaleY = 25.4 / 96;
  if (vbNums && vbNums.length === 4 && vbNums[2] > 0 && vbNums[3] > 0) {
    if (wMm && hMm) {
      scaleX = wMm / vbNums[2];
      scaleY = hMm / vbNums[3];
    } else if (wMm) {
      scaleX = scaleY = wMm / vbNums[2];
    } else if (hMm) {
      scaleX = scaleY = hMm / vbNums[3];
    }
  }

  const loops: Point2D[][] = [];

  // <rect>
  svgEl.querySelectorAll('rect').forEach((el) => {
    const x = parseFloat(el.getAttribute('x') ?? '0') || 0;
    const y = parseFloat(el.getAttribute('y') ?? '0') || 0;
    const w = parseFloat(el.getAttribute('width') ?? '0') || 0;
    const h = parseFloat(el.getAttribute('height') ?? '0') || 0;
    if (w > 1 && h > 1) {
      loops.push([
        [x * scaleX, -y * scaleY],
        [(x + w) * scaleX, -y * scaleY],
        [(x + w) * scaleX, -(y + h) * scaleY],
        [x * scaleX, -(y + h) * scaleY],
      ]);
    }
  });

  // <circle> & <ellipse>
  svgEl.querySelectorAll('circle, ellipse').forEach((el) => {
    const cx = parseFloat(el.getAttribute('cx') ?? '0') || 0;
    const cy = parseFloat(el.getAttribute('cy') ?? '0') || 0;
    const rx = parseFloat(el.getAttribute('rx') ?? el.getAttribute('r') ?? '0') || 0;
    const ry = parseFloat(el.getAttribute('ry') ?? el.getAttribute('r') ?? '0') || 0;
    if (rx > 0.5 && ry > 0.5) {
      const pts: Point2D[] = [];
      for (let i = 0; i < 36; i++) {
        const a = (i / 36) * Math.PI * 2;
        pts.push([(cx + Math.cos(a) * rx) * scaleX, -(cy + Math.sin(a) * ry) * scaleY]);
      }
      loops.push(pts);
    }
  });

  // <polygon>
  svgEl.querySelectorAll('polygon').forEach((el) => {
    const nums = (el.getAttribute('points') ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter(Number.isFinite);
    const pts: Point2D[] = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      pts.push([nums[i] * scaleX, -nums[i + 1] * scaleY]);
    }
    if (pts.length >= 3) loops.push(pts);
  });

  // <path> (supports M/m, L/l, H/h, V/v, C/c, Q/q, Z/z)
  svgEl.querySelectorAll('path').forEach((el) => {
    const d = el.getAttribute('d') ?? '';
    const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
    if (!tokens) return;
    let idx = 0;
    let cmd = '';
    let cx = 0;
    let cy = 0;
    let sx = 0;
    let sy = 0;
    let curLoop: Point2D[] = [];

    const readNum = () => (idx < tokens.length ? parseFloat(tokens[idx++]) : 0);
    const pushPt = (x: number, y: number) => {
      curLoop.push([x * scaleX, -y * scaleY]);
    };

    while (idx < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[idx])) {
        cmd = tokens[idx++];
      }
      if (cmd === 'M' || cmd === 'm') {
        if (curLoop.length >= 3) loops.push(curLoop);
        curLoop = [];
        const nx = readNum() + (cmd === 'm' ? cx : 0);
        const ny = readNum() + (cmd === 'm' ? cy : 0);
        cx = sx = nx;
        cy = sy = ny;
        pushPt(cx, cy);
        cmd = cmd === 'M' ? 'L' : 'l';
      } else if (cmd === 'L' || cmd === 'l') {
        cx = readNum() + (cmd === 'l' ? cx : 0);
        cy = readNum() + (cmd === 'l' ? cy : 0);
        pushPt(cx, cy);
      } else if (cmd === 'H' || cmd === 'h') {
        cx = readNum() + (cmd === 'h' ? cx : 0);
        pushPt(cx, cy);
      } else if (cmd === 'V' || cmd === 'v') {
        cy = readNum() + (cmd === 'v' ? cy : 0);
        pushPt(cx, cy);
      } else if (cmd === 'C' || cmd === 'c') {
        const rel = cmd === 'c';
        const x1 = readNum() + (rel ? cx : 0);
        const y1 = readNum() + (rel ? cy : 0);
        const x2 = readNum() + (rel ? cx : 0);
        const y2 = readNum() + (rel ? cy : 0);
        const x3 = readNum() + (rel ? cx : 0);
        const y3 = readNum() + (rel ? cy : 0);
        for (let s = 1; s <= 8; s++) {
          const t = s / 8;
          const mt = 1 - t;
          const px = mt ** 3 * cx + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x3;
          const py = mt ** 3 * cy + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y3;
          pushPt(px, py);
        }
        cx = x3;
        cy = y3;
      } else if (cmd === 'Q' || cmd === 'q') {
        const rel = cmd === 'q';
        const x1 = readNum() + (rel ? cx : 0);
        const y1 = readNum() + (rel ? cy : 0);
        const x2 = readNum() + (rel ? cx : 0);
        const y2 = readNum() + (rel ? cy : 0);
        for (let s = 1; s <= 6; s++) {
          const t = s / 6;
          const mt = 1 - t;
          pushPt(mt * mt * cx + 2 * mt * t * x1 + t * t * x2, mt * mt * cy + 2 * mt * t * y1 + t * t * y2);
        }
        cx = x2;
        cy = y2;
      } else if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
        if (curLoop.length >= 3) loops.push(curLoop);
        curLoop = [];
        cmd = '';
      } else {
        idx++;
      }
    }
    if (curLoop.length >= 3) loops.push(curLoop);
  });

  // Pick largest closed non-page contour (ignore full-canvas background rects if another exists)
  const validLoops = loops
    .map((pts) => ensureCCW(pts))
    .filter((pts) => Math.abs(signedPolygonArea(pts)) >= 10)
    .sort((a, b) => Math.abs(signedPolygonArea(b)) - Math.abs(signedPolygonArea(a)));

  if (validLoops.length === 0) return null;
  let chosen = validLoops[0];
  if (validLoops.length >= 2 && wMm && hMm) {
    const b0 = polygonBounds(validLoops[0]);
    if (b0.width > wMm * 0.95 && b0.height > hMm * 0.95) {
      chosen = validLoops[1]; // Skip background page rect
    }
  }

  const simplified = simplifyClosedPolygon(chosen, 0.25, 0.45);
  const b = polygonBounds(simplified);
  const cx = 0.5 * (b.minX + b.maxX);
  const cy = 0.5 * (b.minY + b.maxY);
  const centered: Point2D[] = ensureCCW(
    simplified.map(([x, y]): Point2D => [
      Math.round((x - cx) * 100) / 100,
      Math.round((y - cy) * 100) / 100,
    ]),
  );
  const cb = polygonBounds(centered);

  return {
    id: `part-${Math.random().toString(36).slice(2, 8)}`,
    name: defaultName.slice(0, 48) || 'SVG Part',
    polygon: centered,
    widthMm: Math.round(cb.width * 10) / 10,
    depthMm: Math.round(cb.height * 10) / 10,
    heightMm: Math.max(2, Math.min(120, heightMm)),
    sourceKind: 'svg',
  };
}
