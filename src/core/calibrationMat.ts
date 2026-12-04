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

export interface CalibrationMatSpec {
  size: CalibrationMatSize;
  label: string;
  widthMm: number;
  heightMm: number;
  markerSizeMm: number;
  /** Inner capture zone bounds in right-handed Y-up world mm */
  captureMinX: number;
  captureMaxX: number;
  captureMinY: number;
  captureMaxY: number;
  /** Continuous B&W-safe lattice parameters (Audit Fix P0-5) */
  latticePitchMm: number;
  latticeDotSizeMm: number;
  latticeGray: number; // 0..1 (0.57 = #919191 / ~#8e98a0 luminance)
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
 * for US Letter (`215.9 × 279.4 mm`) or A4 (`210.0 × 297.0 mm`).
 */
export function getCalibrationMatSpec(size: CalibrationMatSize): CalibrationMatSpec {
  const widthMm = size === 'a4' ? 210.0 : 215.9;
  const heightMm = size === 'a4' ? 297.0 : 279.4;
  const label = size === 'a4' ? 'A4 (210 × 297 mm)' : 'US Letter (215.9 × 279.4 mm)';
  const marginMm = 10.0;
  const markerSizeMm = 16.0;
  const half = markerSizeMm / 2;

  const leftCx = marginMm + half; // 18 mm
  const rightCx = widthMm - marginMm - half;
  const botCy = marginMm + half; // 18 mm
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

  return {
    size,
    label,
    widthMm,
    heightMm,
    markerSizeMm,
    captureMinX: marginMm + markerSizeMm + 4.0,  // 30 mm
    captureMaxX: widthMm - (marginMm + markerSizeMm + 4.0),
    captureMinY: marginMm + markerSizeMm + 9.0,  // 35 mm (leaves room for 100 mm check bar at y=29.5)
    captureMaxY: heightMm - (marginMm + markerSizeMm + 4.0),
    latticePitchMm: 3.0,
    latticeDotSizeMm: 1.05,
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

  // Check 100 mm verification bar at y = 29..31 mm
  const barMinX = spec.widthMm / 2 - 50;
  const barMaxX = spec.widthMm / 2 + 50;
  if (wx >= barMinX && wx <= barMaxX && wy >= 29.0 && wy <= 30.8) {
    return 0.15;
  }

  // Continuous staggered 3.0 mm B&W-safe capture lattice inside capture zone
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

  // Light 3×3 Gaussian-like PSF smoothing ([1,2,1]/4 separable)
  const blur = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(width - 1, x + 1);
      blur[y * width + x] =
        (raw[ym * width + xm] +
          2 * raw[ym * width + x] +
          raw[ym * width + xp] +
          2 * raw[y * width + xm] +
          4 * raw[y * width + x] +
          2 * raw[y * width + xp] +
          raw[yp * width + xm] +
          2 * raw[yp * width + x] +
          raw[yp * width + xp]) /
        16;
    }
  }

  return { width, height, stepMm, gray: blur };
}

function pdfEscape(text: string): string {
  return text
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00d7/g, 'x')
    .replace(/\u00b0/g, ' deg')
    .replace(/\u00b7/g, '|')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Generates an exact 1:1 scale Vector PDF (`Uint8Array`) of the calibration mat using zero
 * runtime dependencies. Opens cleanly in macOS Preview, Acrobat, Chrome, Safari, and Edge
 * with exact Letter (`612 × 792 pt`) or A4 (`595.28 × 841.89 pt`) MediaBox dimensions.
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

  // Continuous staggered 3.0 mm B&W-safe capture lattice (#8e98a0)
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

  // 100.0 mm Verification Scale Bar centered at y = 29.0..30.4 mm
  const midCx = spec.widthMm / 2;
  const barX0 = midCx - 50;
  ops.push('0.12 0.11 0.10 rg');
  ops.push(`${pt(barX0)} ${pt(29.0)} ${pt(100)} ${pt(1.4)} re f`);
  ops.push('0.12 0.11 0.10 RG 0.6 w');
  for (let t = 0; t <= 100; t += 10) {
    const tickH = t % 50 === 0 ? 2.6 : 1.8;
    ops.push(`${pt(barX0 + t)} ${pt(29.0)} m ${pt(barX0 + t)} ${pt(29.0 + tickH)} l S`);
  }

  // Symmetric two-bay top header flanking Top-Mid Marker #7 (preserving >= 4.5 mm quiet zones around all markers)
  const leftBayX = 30.5;
  const rightBayX = midCx + 12.5;
  const headerLine1Y = spec.heightMm - 16.5;
  const headerLine2Y = spec.heightMm - 22.0;

  ops.push('0.12 0.11 0.10 rg');
  ops.push(`BT /F2 7.2 Tf ${pt(leftBayX)} ${pt(headerLine1Y)} Td (${pdfEscape('GRIDFINITY STUDIO - 1:1 MAT')}) Tj ET`);
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 6.2 Tf ${pt(leftBayX)} ${pt(headerLine2Y)} Td (${pdfEscape(spec.label)}) Tj ET`);

  ops.push('0.18 0.16 0.14 rg');
  ops.push(`BT /F1 6.2 Tf ${pt(rightBayX)} ${pt(headerLine1Y)} Td (${pdfEscape('Print 100% / Actual Size (no Fit to Page)')}) Tj ET`);
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 6.2 Tf ${pt(rightBayX)} ${pt(headerLine2Y)} Td (${pdfEscape('Keep 4+ markers visible; 1 top + 2-3 tilted')}) Tj ET`);

  // Bottom verification bar label centered cleanly between ticks (y=31.6) and capture border (y=35.0)
  ops.push('0.35 0.32 0.29 rg');
  ops.push(`BT /F1 5.8 Tf ${pt(midCx - 27)} ${pt(32.3)} Td (${pdfEscape('100.0 mm VERIFICATION BAR - Print at 100% / Actual Size')}) Tj ET`);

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

  // Staggered 3.0 mm continuous lattice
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
  const ticks: string[] = [];
  for (let t = 0; t <= 100; t += 10) {
    const tickH = t % 50 === 0 ? 2.6 : 1.8;
    ticks.push(`<line x1="${(barX0 + t).toFixed(2)}" y1="${sy(29.0)}" x2="${(barX0 + t).toFixed(2)}" y2="${sy(29.0 + tickH)}" stroke="#1e1c1a" stroke-width="0.25"/>`);
  }

  const leftBayX = 30.5;
  const rightBayX = midCx + 12.5;
  const headerLine1Y = h - 16.5;
  const headerLine2Y = h - 22.0;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
  <style>@page { size: ${size === 'a4' ? 'A4' : 'letter'}; margin: 0; }</style>
  <rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff"/>
  <rect x="${spec.captureMinX}" y="${sy(spec.captureMaxY)}" width="${(spec.captureMaxX - spec.captureMinX).toFixed(2)}" height="${(spec.captureMaxY - spec.captureMinY).toFixed(2)}" fill="none" stroke="#c7cfd6" stroke-width="0.25"/>
  <g id="capture-lattice">${rects.join('')}</g>
  <g id="fiducials">${markerSvg.join('')}</g>
  <g id="verification-bar">
    <rect x="${barX0.toFixed(2)}" y="${sy(30.4)}" width="100" height="1.4" fill="#1e1c1a"/>
    ${ticks.join('')}
    <text x="${midCx.toFixed(2)}" y="${sy(32.3)}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="2.1" fill="#59534b">100.0 mm VERIFICATION BAR — Print at 100% / Actual Size</text>
  </g>
  <text x="${leftBayX.toFixed(2)}" y="${sy(headerLine1Y)}" font-family="Helvetica, Arial, sans-serif" font-size="2.55" font-weight="700" fill="#1e1c1a">GRIDFINITY STUDIO — 1:1 MAT</text>
  <text x="${leftBayX.toFixed(2)}" y="${sy(headerLine2Y)}" font-family="Helvetica, Arial, sans-serif" font-size="2.15" fill="#59534b">${spec.label}</text>
  <text x="${rightBayX.toFixed(2)}" y="${sy(headerLine1Y)}" font-family="Helvetica, Arial, sans-serif" font-size="2.15" fill="#2e2a25">Print 100% / Actual Size (no Fit to Page)</text>
  <text x="${rightBayX.toFixed(2)}" y="${sy(headerLine2Y)}" font-family="Helvetica, Arial, sans-serif" font-size="2.15" fill="#59534b">Keep 4+ markers visible; 1 top + 2–3 tilted</text>
</svg>`;
}

/**
 * Opens a clean print-ready browser window containing the 1:1 SVG calibration mat.
 */
export function openCalibrationMatPrintWindow(size: CalibrationMatSize): boolean {
  const svg = generateCalibrationMatSvg(size);
  const win = window.open('', '_blank');
  if (!win) return false;
  const pageRule = size === 'a4' ? 'A4 portrait' : 'letter portrait';
  win.document.open();
  win.document.write(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Gridfinity Studio — Calibration Mat (${size.toUpperCase()})</title>
  <style>
    @page { size: ${pageRule}; margin: 0; }
    html, body { margin: 0; padding: 0; background: #fff; }
    svg { display: block; width: ${size === 'a4' ? '210mm' : '215.9mm'}; height: ${size === 'a4' ? '297mm' : '279.4mm'}; }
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
