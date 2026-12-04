import type { CalibrationMatSize, Point2D } from './types';

export const MM_TO_PT = 72 / 25.4;

/**
 * 12 balanced 4×4 binary fiducial codes mathematically verified to have:
 * - 6..10 white bits each, with >= 1 white bit in every row and every column
 * - Minimum pairwise Hamming distance >= 5 across ALL 48 rotational codewords
 *   (enabling unambiguous 0°/90°/180°/270° pose recovery + 1-bit error correction).
 */
export const FIDUCIAL_CODES_4X4: readonly number[] = [
  0x111e, 0x1169, 0x11a7, 0x123d,
  0x12c3, 0x13d4, 0x146e, 0x149b,
  0x14b4, 0x1857, 0x18f8, 0x1a26,
] as const;

export interface MatMarkerSpec {
  id: number;
  code: number;
  /** Right-handed Y-up world center in mm (origin at bottom-left of page) */
  cx: number;
  cy: number;
  sizeMm: number;
  /**
   * 4 outer corners in world right-handed Y-up mm ordered CW in visual page view:
   * [0]=TL (minX,maxY), [1]=TR (maxX,maxY), [2]=BR (maxX,minY), [3]=BL (minX,minY).
   */
  corners: [Point2D, Point2D, Point2D, Point2D];
}

export interface CalibrationMatPreset {
  size: CalibrationMatSize;
  shortLabel: string;
  selectLabel: string;
  label: string;
  widthMm: number;
  heightMm: number;
  marginMm: number;
  markerSizeMm: number;
  quietZoneMm: number;
  latticePitchMm: number;
  latticeDotSizeMm: number;
  recommendedStepMm: number;
  cssPageSize: string;
}

export const CALIBRATION_MAT_PRESETS: readonly CalibrationMatPreset[] = [
  {
    size: 'letter',
    shortLabel: 'Letter',
    selectLabel: 'US Letter (8.5×11″)',
    label: 'US Letter (215.9 × 279.4 mm)',
    widthMm: 215.9,
    heightMm: 279.4,
    marginMm: 10.0,
    markerSizeMm: 16.0,
    quietZoneMm: 4.0,
    latticePitchMm: 3.0,
    latticeDotSizeMm: 1.05,
    recommendedStepMm: 0.5,
    cssPageSize: 'letter portrait',
  },
  {
    size: 'a4',
    shortLabel: 'A4',
    selectLabel: 'A4 (210×297 mm)',
    label: 'A4 (210 × 297 mm)',
    widthMm: 210.0,
    heightMm: 297.0,
    marginMm: 10.0,
    markerSizeMm: 16.0,
    quietZoneMm: 4.0,
    latticePitchMm: 3.0,
    latticeDotSizeMm: 1.05,
    recommendedStepMm: 0.5,
    cssPageSize: 'A4 portrait',
  },
  {
    size: 'legal',
    shortLabel: 'Legal',
    selectLabel: 'US Legal (8.5×14″)',
    label: 'US Legal (215.9 × 355.6 mm)',
    widthMm: 215.9,
    heightMm: 355.6,
    marginMm: 10.0,
    markerSizeMm: 16.0,
    quietZoneMm: 4.0,
    latticePitchMm: 3.0,
    latticeDotSizeMm: 1.05,
    recommendedStepMm: 0.5,
    cssPageSize: 'legal portrait',
  },
  {
    size: 'tabloid',
    shortLabel: 'Tabloid',
    selectLabel: 'Tabloid (11×17″) — Large',
    label: 'Tabloid 11×17″ (279.4 × 431.8 mm)',
    widthMm: 279.4,
    heightMm: 431.8,
    marginMm: 12.0,
    markerSizeMm: 20.0,
    quietZoneMm: 4.5,
    latticePitchMm: 4.0,
    latticeDotSizeMm: 1.4,
    recommendedStepMm: 0.5,
    cssPageSize: '11in 17in',
  },
  {
    size: 'a3',
    shortLabel: 'A3',
    selectLabel: 'A3 (297×420 mm) — Large',
    label: 'A3 (297 × 420 mm)',
    widthMm: 297.0,
    heightMm: 420.0,
    marginMm: 12.0,
    markerSizeMm: 20.0,
    quietZoneMm: 4.5,
    latticePitchMm: 4.0,
    latticeDotSizeMm: 1.4,
    recommendedStepMm: 0.5,
    cssPageSize: 'A3 portrait',
  },
  {
    size: 'a2',
    shortLabel: 'A2',
    selectLabel: 'A2 (420×594 mm) — XL',
    label: 'A2 (420 × 594 mm)',
    widthMm: 420.0,
    heightMm: 594.0,
    marginMm: 14.0,
    markerSizeMm: 26.0,
    quietZoneMm: 5.0,
    latticePitchMm: 5.5,
    latticeDotSizeMm: 1.9,
    recommendedStepMm: 0.75,
    cssPageSize: 'A2 portrait',
  },
] as const;

export interface CalibrationMatSpec {
  size: CalibrationMatSize;
  shortLabel: string;
  label: string;
  widthMm: number;
  heightMm: number;
  marginMm: number;
  markerSizeMm: number;
  quietZoneMm: number;
  /** Y coordinate (bottom edge, mm from page bottom) of the 100.0 mm verification bar */
  verificationBarY: number;
  /** Recommended coarse rectification step (0.5 mm up to A3/Tabloid, 0.75 mm for XL A2) */
  recommendedStepMm: number;
  cssPageSize: string;
  /** Inner capture zone bounds in right-handed Y-up world mm */
  captureMinX: number;
  captureMaxX: number;
  captureMinY: number;
  captureMaxY: number;
  /** Continuous B&W-safe lattice parameters (Audit Fix P0-5) */
  latticePitchMm: number;
  latticeDotSizeMm: number;
  latticeGray: number; // 0..1 (0.54 = #8e98a0 luminance)
  markers: MatMarkerSpec[];
}

export function rotateCode4x4CW(code: number): number {
  let out = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const bit = (code >> (r * 4 + c)) & 1;
      if (bit) {
        const nr = c;
        const nc = 3 - r;
        out |= 1 << (nr * 4 + nc);
      }
    }
  }
  return out;
}

export function popcount16(x: number): number {
  let v = x & 0xffff;
  let c = 0;
  while (v !== 0) {
    v &= v - 1;
    c++;
  }
  return c;
}

/**
 * Returns the binary value (1 = white, 0 = black) of cell `(row, col)` in a 6×6 marker
 * (`row = 0..5` top-to-bottom visually, `col = 0..5` left-to-right visually).
 */
export function getMarkerCellBit(code: number, row: number, col: number): 0 | 1 {
  if (row <= 0 || row >= 5 || col <= 0 || col >= 5) return 0; // Solid black border
  const r = row - 1;
  const c = col - 1;
  return ((code >> (r * 4 + c)) & 1) as 0 | 1;
}

/**
 * Builds the exact right-handed Cartesian Y-up specification (`+X` right, `+Y` up, `+Z` up)
 * for any supported calibration mat paper size (`letter`, `a4`, `legal`, `tabloid`, `a3`, `a2`).
 */
export function getCalibrationMatSpec(size: CalibrationMatSize): CalibrationMatSpec {
  const preset =
    CALIBRATION_MAT_PRESETS.find((p) => p.size === size) ?? CALIBRATION_MAT_PRESETS[0];
  const {
    widthMm,
    heightMm,
    marginMm,
    markerSizeMm,
    quietZoneMm,
    latticePitchMm,
    latticeDotSizeMm,
    recommendedStepMm,
    cssPageSize,
    shortLabel,
    label,
  } = preset;
  const half = markerSizeMm / 2;

  const leftCx = marginMm + half;
  const rightCx = widthMm - marginMm - half;
  const botCy = marginMm + half;
  const topCy = heightMm - marginMm - half;
  const midCx = widthMm / 2;
  const spanY = topCy - botCy;

  // 12 perimeter marker centers: 3 bottom, 3 top, 3 left-inner, 3 right-inner
  const centers: Array<[number, number]> = [
    [leftCx, botCy],                       // 0: Bottom-Left
    [midCx, botCy],                        // 1: Bottom-Mid
    [rightCx, botCy],                      // 2: Bottom-Right
    [rightCx, botCy + spanY * 0.25],       // 3: Right-Lower
    [rightCx, botCy + spanY * 0.5],        // 4: Right-Mid
    [rightCx, botCy + spanY * 0.75],       // 5: Right-Upper
    [rightCx, topCy],                      // 6: Top-Right
    [midCx, topCy],                        // 7: Top-Mid
    [leftCx, topCy],                       // 8: Top-Left
    [leftCx, botCy + spanY * 0.75],        // 9: Left-Upper
    [leftCx, botCy + spanY * 0.5],         // 10: Left-Mid
    [leftCx, botCy + spanY * 0.25],        // 11: Left-Lower
  ];

  const markers: MatMarkerSpec[] = centers.map(([cx, cy], id) => ({
    id,
    code: FIDUCIAL_CODES_4X4[id],
    cx: Math.round(cx * 100) / 100,
    cy: Math.round(cy * 100) / 100,
    sizeMm: markerSizeMm,
    corners: [
      [Math.round((cx - half) * 100) / 100, Math.round((cy + half) * 100) / 100], // TL
      [Math.round((cx + half) * 100) / 100, Math.round((cy + half) * 100) / 100], // TR
      [Math.round((cx + half) * 100) / 100, Math.round((cy - half) * 100) / 100], // BR
      [Math.round((cx - half) * 100) / 100, Math.round((cy - half) * 100) / 100], // BL
    ],
  }));

  const sideInset = marginMm + markerSizeMm + quietZoneMm;
  const barGapBelow = markerSizeMm >= 24 ? 3.5 : 3.0;
  const barBandHeight = markerSizeMm >= 24 ? 7.5 : markerSizeMm >= 20 ? 6.5 : 6.0;
  const verificationBarY = marginMm + markerSizeMm + barGapBelow; // 29.0 mm on Letter/A4/Legal

  return {
    size: preset.size,
    shortLabel,
    label,
    widthMm,
    heightMm,
    marginMm,
    markerSizeMm,
    quietZoneMm,
    verificationBarY,
    recommendedStepMm,
    cssPageSize,
    captureMinX: sideInset,
    captureMaxX: widthMm - sideInset,
    captureMinY: verificationBarY + barBandHeight, // 35.0 mm on Letter/A4/Legal
    captureMaxY: heightMm - sideInset,
    latticePitchMm,
    latticeDotSizeMm,
    latticeGray: 0.54,
    markers,
  };
}

/**
 * Evaluates the analytical grayscale reflectance [0..1] (1 = white paper, 0 = black ink)
 * of the calibration mat at right-handed world point `(wx, wy)` in mm.
 * Used for both reference-mat NCC segmentation and synthetic projective verification.
 */
export function sampleAnalyticalMatGray(
  spec: CalibrationMatSpec,
  wx: number,
  wy: number,
  includeLattice = true,
): number {
  if (wx < 0 || wx > spec.widthMm || wy < 0 || wy > spec.heightMm) {
    return 0.25; // Contrasting desk outside mat
  }

  // Check 12 fiducial markers
  for (let i = 0; i < spec.markers.length; i++) {
    const m = spec.markers[i];
    const half = m.sizeMm * 0.5;
    if (wx >= m.cx - half && wx <= m.cx + half && wy >= m.cy - half && wy <= m.cy + half) {
      const col = Math.min(5, Math.max(0, Math.floor(((wx - (m.cx - half)) / m.sizeMm) * 6)));
      const row = Math.min(5, Math.max(0, Math.floor((((m.cy + half) - wy) / m.sizeMm) * 6)));
      return getMarkerCellBit(m.code, row, col) === 1 ? 0.98 : 0.05;
    }
  }

  // Check 100 mm verification bar above bottom-mid marker
  const barMinX = spec.widthMm / 2 - 50;
  const barMaxX = spec.widthMm / 2 + 50;
  if (
    wx >= barMinX &&
    wx <= barMaxX &&
    wy >= spec.verificationBarY &&
    wy <= spec.verificationBarY + 1.8
  ) {
    return 0.15;
  }

  // Continuous staggered B&W-safe capture lattice inside capture zone
  if (
    includeLattice &&
    wx >= spec.captureMinX &&
    wx <= spec.captureMaxX &&
    wy >= spec.captureMinY &&
    wy <= spec.captureMaxY
  ) {
    const p = spec.latticePitchMm;
    const halfDot = spec.latticeDotSizeMm * 0.5;
    const lx = ((wx - spec.captureMinX) % p + p) % p;
    const ly = ((wy - spec.captureMinY) % p + p) % p;
    // Primary square dot at (p/2, p/2) and staggered half-cell dot at (0, 0)
    const d1x = Math.abs(lx - p * 0.5);
    const d1y = Math.abs(ly - p * 0.5);
    const d2x = Math.min(lx, p - lx);
    const d2y = Math.min(ly, p - ly);
    if ((d1x <= halfDot && d1y <= halfDot) || (d2x <= halfDot && d2y <= halfDot)) {
      return spec.latticeGray;
    }
  }

  return 0.98;
}

/**
 * Generates a smoothed reference-mat grayscale buffer over the entire mat at `stepMm` resolution
 * (with simple 3×3 box PSF pre-filter) for zero-mean NCC occlusion detection.
 */
export function buildReferenceMatGrid(
  spec: CalibrationMatSpec,
  stepMm = 0.5,
): { width: number; height: number; stepMm: number; gray: Float32Array } {
  const width = Math.ceil(spec.widthMm / stepMm);
  const height = Math.ceil(spec.heightMm / stepMm);
  const raw = new Float32Array(width * height);

  // 2×2 supersampling per pixel models realistic camera PSF blur (~0.4 mm)
  for (let y = 0; y < height; y++) {
    const wyBase = y * stepMm;
    for (let x = 0; x < width; x++) {
      const wxBase = x * stepMm;
      const g =
        0.25 *
        (sampleAnalyticalMatGray(spec, wxBase + 0.25 * stepMm, wyBase + 0.25 * stepMm) +
          sampleAnalyticalMatGray(spec, wxBase + 0.75 * stepMm, wyBase + 0.25 * stepMm) +
          sampleAnalyticalMatGray(spec, wxBase + 0.25 * stepMm, wyBase + 0.75 * stepMm) +
          sampleAnalyticalMatGray(spec, wxBase + 0.75 * stepMm, wyBase + 0.75 * stepMm));
      raw[y * width + x] = g;
    }
  }

  // Gaussian-like PSF smoothing ([1,2,1]/4 separable): 1 pass for Letter/A4/Legal, 2 passes for
  // wider sheets (Tabloid/A3/A2) where the camera stands farther back so PSF is wider in world mm
  const blurPasses = spec.markerSizeMm >= 20 ? 2 : 1;
  let src = raw;
  let dst = new Float32Array(width * height);
  for (let pass = 0; pass < blurPasses; pass++) {
    for (let y = 0; y < height; y++) {
      const ym = Math.max(0, y - 1);
      const yp = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(width - 1, x + 1);
        dst[y * width + x] =
          (src[ym * width + xm] +
            2 * src[ym * width + x] +
            src[ym * width + xp] +
            2 * src[y * width + xm] +
            4 * src[y * width + x] +
            2 * src[y * width + xp] +
            src[yp * width + xm] +
            2 * src[yp * width + x] +
            src[yp * width + xp]) /
          16;
      }
    }
    if (pass + 1 < blurPasses) {
      const tmp = src;
      src = dst;
      dst = tmp;
    }
  }

  return { width, height, stepMm, gray: dst };
}

function pdfEscape(text: string): string {
  return text
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00d7/g, 'x')
    .replace(/\u2033/g, '"')
    .replace(/\u2032/g, "'")
    .replace(/\u00b0/g, ' deg')
    .replace(/\u00b7/g, '|')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function getHeaderLayout(spec: CalibrationMatSpec): {
  leftBayX: number;
  rightBayX: number;
  headerLine1Y: number;
  headerLine2Y: number;
  fontScale: number;
} {
  const midCx = spec.widthMm / 2;
  const topCy = spec.heightMm - spec.marginMm - spec.markerSizeMm * 0.5;
  const fontScale = spec.markerSizeMm >= 24 ? 1.35 : spec.markerSizeMm >= 20 ? 1.15 : 1.0;
  return {
    leftBayX: spec.captureMinX + 0.5,
    rightBayX: midCx + spec.markerSizeMm * 0.5 + spec.quietZoneMm + 0.5,
    headerLine1Y: topCy + 1.5 * fontScale,
    headerLine2Y: topCy - 4.0 * fontScale,
    fontScale,
  };
}

/**
 * Generates an exact 1:1 scale Vector PDF (`Uint8Array`) of the calibration mat using zero
 * runtime dependencies. Opens cleanly in macOS Preview, Acrobat, Chrome, Safari, and Edge
 * with exact MediaBox dimensions for Letter, A4, Legal, Tabloid (11×17″), A3, or A2.
 */
export function generateCalibrationMatPdf(size: CalibrationMatSize): Uint8Array {
  const spec = getCalibrationMatSpec(size);
  const wPt = Number((spec.widthMm * MM_TO_PT).toFixed(3));
  const hPt = Number((spec.heightMm * MM_TO_PT).toFixed(3));
  const pt = (mm: number) => (mm * MM_TO_PT).toFixed(3);

  const ops: string[] = [];

  // White page fill
  ops.push('1 1 1 rg');
  ops.push(`0 0 ${wPt} ${hPt} re f`);

  // Subtle capture zone border
  ops.push('0.78 0.81 0.84 RG 0.5 w');
  ops.push(
    `${pt(spec.captureMinX)} ${pt(spec.captureMinY)} ${pt(spec.captureMaxX - spec.captureMinX)} ${pt(spec.captureMaxY - spec.captureMinY)} re S`,
  );

  // Continuous staggered B&W-safe capture lattice (#8e98a0)
  ops.push('0.557 0.596 0.627 rg');
  const p = spec.latticePitchMm;
  const d = spec.latticeDotSizeMm;
  const halfD = d * 0.5;
  const dPt = pt(d);
  for (let y = spec.captureMinY; y <= spec.captureMaxY + 0.01; y += p) {
    for (let x = spec.captureMinX; x <= spec.captureMaxX + 0.01; x += p) {
      // Staggered dot at (x, y)
      if (x - halfD >= spec.captureMinX && x + halfD <= spec.captureMaxX && y - halfD >= spec.captureMinY && y + halfD <= spec.captureMaxY) {
        ops.push(`${pt(x - halfD)} ${pt(y - halfD)} ${dPt} ${dPt} re f`);
      }
      // Primary center dot at (x + p/2, y + p/2)
      const cx = x + p * 0.5;
      const cy = y + p * 0.5;
      if (cx + halfD <= spec.captureMaxX && cy + halfD <= spec.captureMaxY) {
        ops.push(`${pt(cx - halfD)} ${pt(cy - halfD)} ${dPt} ${dPt} re f`);
      }
    }
  }

  // 12 Fiducial Markers (black outer border + white payload cells)
  const cellMm = spec.markerSizeMm / 6;
  const cellPt = pt(cellMm);
  for (const m of spec.markers) {
    const x0 = m.cx - m.sizeMm * 0.5;
    const y0 = m.cy - m.sizeMm * 0.5;
    ops.push('0 0 0 rg');
    ops.push(`${pt(x0)} ${pt(y0)} ${pt(m.sizeMm)} ${pt(m.sizeMm)} re f`);

    ops.push('1 1 1 rg');
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        if (getMarkerCellBit(m.code, r + 1, c + 1) === 1) {
          const bx = x0 + (c + 1) * cellMm;
          // r=0 is visual top (row=1 from top -> yTop = y0 + 5*cellMm, yBot = y0 + 4*cellMm)
          const by = y0 + (4 - r) * cellMm;
          ops.push(`${pt(bx)} ${pt(by)} ${cellPt} ${cellPt} re f`);
        }
      }
    }
  }

  // 100.0 mm Verification Scale Bar positioned cleanly above Bottom-Mid Marker #1
  const midCx = spec.widthMm / 2;
  const barX0 = midCx - 50;
  const barY = spec.verificationBarY;
  ops.push('0.12 0.11 0.10 rg');
  ops.push(`${pt(barX0)} ${pt(barY)} ${pt(100)} ${pt(1.4)} re f`);
  ops.push('0.12 0.11 0.10 RG 0.6 w');
  for (let t = 0; t <= 100; t += 10) {
    const tickH = t % 50 === 0 ? 2.6 : 1.8;
    ops.push(`${pt(barX0 + t)} ${pt(barY)} m ${pt(barX0 + t)} ${pt(barY + tickH)} l S`);
  }

  // Symmetric two-bay top header flanking Top-Mid Marker #7 (preserving quiet zones around all markers)
  const hdr = getHeaderLayout(spec);
  const titlePt = (7.2 * hdr.fontScale).toFixed(2);
  const bodyPt = (6.2 * hdr.fontScale).toFixed(2);
  const barLabelPt = (5.8 * Math.min(1.2, hdr.fontScale)).toFixed(2);
  const barLabelHalfW = 27.5 * Math.min(1.2, hdr.fontScale);

  ops.push('0.12 0.11 0.10 rg');
  ops.push(`BT /F2 ${titlePt} Tf ${pt(hdr.leftBayX)} ${pt(hdr.headerLine1Y)} Td (${pdfEscape('GRIDFINITY STUDIO - 1:1 MAT')}) Tj ET`);
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 ${bodyPt} Tf ${pt(hdr.leftBayX)} ${pt(hdr.headerLine2Y)} Td (${pdfEscape(spec.label)}) Tj ET`);

  ops.push('0.18 0.16 0.14 rg');
  ops.push(`BT /F1 ${bodyPt} Tf ${pt(hdr.rightBayX)} ${pt(hdr.headerLine1Y)} Td (${pdfEscape('Print 100% / Actual Size (no Fit to Page)')}) Tj ET`);
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 ${bodyPt} Tf ${pt(hdr.rightBayX)} ${pt(hdr.headerLine2Y)} Td (${pdfEscape('Keep 4+ markers visible; 1 top + 2-3 tilted')}) Tj ET`);

  // Bottom verification bar label centered cleanly between bar ticks and capture border
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 ${barLabelPt} Tf ${pt(midCx - barLabelHalfW)} ${pt(barY + 3.3)} Td (${pdfEscape('100.0 mm VERIFICATION BAR - Print at 100% / Actual Size')}) Tj ET`);

  const streamStr = ops.join('\n') + '\n';
  const enc = new TextEncoder();
  const streamBytes = enc.encode(streamStr);

  // Assemble clean PDF 1.4 object table with exact byte offsets
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const pushStr = (s: string) => {
    const b = enc.encode(s);
    chunks.push(b);
    offset += b.length;
  };
  const pushBytes = (b: Uint8Array) => {
    chunks.push(b);
    offset += b.length;
  };

  pushStr('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets: number[] = [0]; // obj 0

  // 1: Catalog
  offsets.push(offset);
  pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // 2: Pages
  offsets.push(offset);
  pushStr('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

  // 3: Page
  offsets.push(offset);
  pushStr(
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
  );

  // 4: Font (Helvetica Regular)
  offsets.push(offset);
  pushStr('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');

  // 5: Font (Helvetica Bold)
  offsets.push(offset);
  pushStr('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');

  // 6: Content stream
  offsets.push(offset);
  pushStr(`6 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`);
  pushBytes(streamBytes);
  pushStr('endstream\nendobj\n');

  const xrefOffset = offset;
  pushStr(`xref\n0 ${offsets.length}\n`);
  pushStr('0000000000 65535 f \n');
  for (let i = 1; i < offsets.length; i++) {
    pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const total = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    total.set(c, pos);
    pos += c.length;
  }
  return total;
}

/**
 * Generates an exact 1:1 millimeter SVG of the calibration mat (for CAD / print preview).
 */
export function generateCalibrationMatSvg(size: CalibrationMatSize): string {
  const spec = getCalibrationMatSpec(size);
  const w = spec.widthMm;
  const h = spec.heightMm;
  const midCx = w / 2;
  const sy = (wy: number) => (h - wy).toFixed(3);

  const rects: string[] = [];

  // Staggered continuous B&W-safe capture lattice
  const p = spec.latticePitchMm;
  const d = spec.latticeDotSizeMm;
  const halfD = d * 0.5;
  for (let y = spec.captureMinY; y <= spec.captureMaxY + 0.01; y += p) {
    for (let x = spec.captureMinX; x <= spec.captureMaxX + 0.01; x += p) {
      if (x - halfD >= spec.captureMinX && x + halfD <= spec.captureMaxX && y - halfD >= spec.captureMinY && y + halfD <= spec.captureMaxY) {
        rects.push(`<rect x="${(x - halfD).toFixed(2)}" y="${sy(y + halfD)}" width="${d.toFixed(2)}" height="${d.toFixed(2)}" fill="#8e98a0"/>`);
      }
      const cx = x + p * 0.5;
      const cy = y + p * 0.5;
      if (cx + halfD <= spec.captureMaxX && cy + halfD <= spec.captureMaxY) {
        rects.push(`<rect x="${(cx - halfD).toFixed(2)}" y="${sy(cy + halfD)}" width="${d.toFixed(2)}" height="${d.toFixed(2)}" fill="#8e98a0"/>`);
      }
    }
  }

  // 12 Fiducial markers
  const cellMm = spec.markerSizeMm / 6;
  const markerSvg: string[] = [];
  for (const m of spec.markers) {
    const x0 = m.cx - m.sizeMm * 0.5;
    const yTop = m.cy + m.sizeMm * 0.5;
    markerSvg.push(
      `<rect x="${x0.toFixed(2)}" y="${sy(yTop)}" width="${m.sizeMm.toFixed(2)}" height="${m.sizeMm.toFixed(2)}" fill="#000"/>`,
    );
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        if (getMarkerCellBit(m.code, r + 1, c + 1) === 1) {
          const bx = x0 + (c + 1) * cellMm;
          const byTop = yTop - (r + 1) * cellMm;
          markerSvg.push(
            `<rect x="${bx.toFixed(3)}" y="${sy(byTop)}" width="${cellMm.toFixed(3)}" height="${cellMm.toFixed(3)}" fill="#fff"/>`,
          );
        }
      }
    }
  }

  const barX0 = midCx - 50;
  const barY = spec.verificationBarY;
  const ticks: string[] = [];
  for (let t = 0; t <= 100; t += 10) {
    const tickH = t % 50 === 0 ? 2.6 : 1.8;
    ticks.push(`<line x1="${(barX0 + t).toFixed(2)}" y1="${sy(barY)}" x2="${(barX0 + t).toFixed(2)}" y2="${sy(barY + tickH)}" stroke="#1e1c1a" stroke-width="0.25"/>`);
  }

  const hdr = getHeaderLayout(spec);
  const titleMm = (2.55 * hdr.fontScale).toFixed(2);
  const bodyMm = (2.15 * hdr.fontScale).toFixed(2);
  const barFontMm = (2.1 * Math.min(1.2, hdr.fontScale)).toFixed(2);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
  <style>@page { size: ${spec.cssPageSize}; margin: 0; }</style>
  <rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff"/>
  <rect x="${spec.captureMinX}" y="${sy(spec.captureMaxY)}" width="${(spec.captureMaxX - spec.captureMinX).toFixed(2)}" height="${(spec.captureMaxY - spec.captureMinY).toFixed(2)}" fill="none" stroke="#c7cfd6" stroke-width="0.25"/>
  <g id="capture-lattice">${rects.join('')}</g>
  <g id="fiducials">${markerSvg.join('')}</g>
  <g id="verification-bar">
    <rect x="${barX0.toFixed(2)}" y="${sy(barY + 1.4)}" width="100" height="1.4" fill="#1e1c1a"/>
    ${ticks.join('')}
    <text x="${midCx.toFixed(2)}" y="${sy(barY + 3.3)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="${barFontMm}" fill="#59534b">100.0 mm VERIFICATION BAR — Print at 100% / Actual Size</text>
  </g>
  <text x="${hdr.leftBayX.toFixed(2)}" y="${sy(hdr.headerLine1Y)}" font-family="Helvetica, Arial, sans-serif" font-size="${titleMm}" font-weight="700" fill="#1e1c1a">GRIDFINITY STUDIO — 1:1 MAT</text>
  <text x="${hdr.leftBayX.toFixed(2)}" y="${sy(hdr.headerLine2Y)}" font-family="Helvetica, Arial, sans-serif" font-size="${bodyMm}" fill="#59534b">${spec.label}</text>
  <text x="${hdr.rightBayX.toFixed(2)}" y="${sy(hdr.headerLine1Y)}" font-family="Helvetica, Arial, sans-serif" font-size="${bodyMm}" fill="#2e2a25">Print 100% / Actual Size (no Fit to Page)</text>
  <text x="${hdr.rightBayX.toFixed(2)}" y="${sy(hdr.headerLine2Y)}" font-family="Helvetica, Arial, sans-serif" font-size="${bodyMm}" fill="#59534b">Keep 4+ markers visible; 1 top + 2–3 tilted</text>
</svg>`;
}

/**
 * Opens a clean print-ready browser window containing the 1:1 SVG calibration mat.
 */
export function openCalibrationMatPrintWindow(size: CalibrationMatSize): boolean {
  const spec = getCalibrationMatSpec(size);
  const svg = generateCalibrationMatSvg(size);
  const win = window.open('', '_blank');
  if (!win) return false;
  win.document.open();
  win.document.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Gridfinity Studio — Calibration Mat (${spec.shortLabel})</title>
  <style>
    @page { size: ${spec.cssPageSize}; margin: 0; }
    html, body { margin: 0; padding: 0; background: #fff; }
    svg { display: block; width: ${spec.widthMm}mm; height: ${spec.heightMm}mm; }
  </style>
</head>
<body>${svg}<script>window.addEventListener('load', () => { setTimeout(() => window.print(), 150); });</script></body>
</html>`);
  win.document.close();
  try {
    win.opener = null;
  } catch {
    // Ignore read-only opener restrictions
  }
  return true;
}
