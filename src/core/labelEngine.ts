import { GF } from './constants';
import { describeBinShape, getLabelShelfWall, resolveLabelShelfSegment } from './shapeUtils';
import type { BinConfig, LabelStyleConfig, LabelWall, TriangleMesh } from './types';

type StrokeSeg = [number, number, number, number];

/**
 * Clean geometric stroke font in normalized [0..1] × [0..1] glyph box (bottom-left origin).
 * Optimized for crisp, uniform FDM 3D embossing at 4–7 mm cap height with a 0.4 mm nozzle.
 */
const GLYPH_STROKES: Record<string, StrokeSeg[]> = {
  A: [[0, 0, 0.5, 1], [0.5, 1, 1, 0], [0.2, 0.36, 0.8, 0.36]],
  B: [[0, 0, 0, 1], [0, 1, 0.72, 1], [0.72, 1, 0.92, 0.84], [0.92, 0.84, 0.92, 0.66], [0.92, 0.66, 0.72, 0.52], [0, 0.52, 0.76, 0.52], [0.76, 0.52, 0.98, 0.36], [0.98, 0.36, 0.98, 0.16], [0.98, 0.16, 0.76, 0], [0, 0, 0.76, 0]],
  C: [[0.95, 0.84, 0.72, 1], [0.72, 1, 0.28, 1], [0.28, 1, 0.04, 0.78], [0.04, 0.78, 0.04, 0.22], [0.04, 0.22, 0.28, 0], [0.28, 0, 0.72, 0], [0.72, 0, 0.95, 0.16]],
  D: [[0, 0, 0, 1], [0, 1, 0.64, 1], [0.64, 1, 0.96, 0.74], [0.96, 0.74, 0.96, 0.26], [0.96, 0.26, 0.64, 0], [0, 0, 0.64, 0]],
  E: [[0, 0, 0, 1], [0, 1, 0.94, 1], [0, 0.52, 0.78, 0.52], [0, 0, 0.94, 0]],
  F: [[0, 0, 0, 1], [0, 1, 0.94, 1], [0, 0.52, 0.76, 0.52]],
  G: [[0.95, 0.84, 0.72, 1], [0.72, 1, 0.28, 1], [0.28, 1, 0.04, 0.78], [0.04, 0.78, 0.04, 0.22], [0.04, 0.22, 0.28, 0], [0.28, 0, 0.76, 0], [0.76, 0, 0.96, 0.2], [0.96, 0.2, 0.96, 0.46], [0.54, 0.46, 0.96, 0.46]],
  H: [[0, 0, 0, 1], [1, 0, 1, 1], [0, 0.52, 1, 0.52]],
  I: [[0.18, 1, 0.82, 1], [0.5, 0, 0.5, 1], [0.18, 0, 0.82, 0]],
  J: [[0.2, 1, 0.94, 1], [0.72, 1, 0.72, 0.22], [0.72, 0.22, 0.5, 0], [0.5, 0, 0.2, 0], [0.2, 0, 0.04, 0.2]],
  K: [[0, 0, 0, 1], [0.96, 1, 0.06, 0.48], [0.34, 0.62, 0.98, 0]],
  L: [[0, 1, 0, 0], [0, 0, 0.94, 0]],
  M: [[0, 0, 0, 1], [0, 1, 0.5, 0.34], [0.5, 0.34, 1, 1], [1, 1, 1, 0]],
  N: [[0, 0, 0, 1], [0, 1, 1, 0], [1, 0, 1, 1]],
  O: [[0.26, 1, 0.74, 1], [0.74, 1, 0.98, 0.76], [0.98, 0.76, 0.98, 0.24], [0.98, 0.24, 0.74, 0], [0.74, 0, 0.26, 0], [0.26, 0, 0.02, 0.24], [0.02, 0.24, 0.02, 0.76], [0.02, 0.76, 0.26, 1]],
  P: [[0, 0, 0, 1], [0, 1, 0.72, 1], [0.72, 1, 0.96, 0.82], [0.96, 0.82, 0.96, 0.62], [0.96, 0.62, 0.72, 0.46], [0, 0.46, 0.72, 0.46]],
  Q: [[0.26, 1, 0.74, 1], [0.74, 1, 0.98, 0.76], [0.98, 0.76, 0.98, 0.24], [0.98, 0.24, 0.74, 0], [0.74, 0, 0.26, 0], [0.26, 0, 0.02, 0.24], [0.02, 0.24, 0.02, 0.76], [0.02, 0.76, 0.26, 1], [0.56, 0.3, 1, 0]],
  R: [[0, 0, 0, 1], [0, 1, 0.72, 1], [0.72, 1, 0.96, 0.82], [0.96, 0.82, 0.96, 0.62], [0.96, 0.62, 0.72, 0.48], [0, 0.48, 0.72, 0.48], [0.56, 0.48, 0.98, 0]],
  S: [[0.94, 0.84, 0.74, 1], [0.74, 1, 0.26, 1], [0.26, 1, 0.04, 0.84], [0.04, 0.84, 0.04, 0.66], [0.04, 0.66, 0.26, 0.54], [0.26, 0.54, 0.74, 0.46], [0.74, 0.46, 0.96, 0.32], [0.96, 0.32, 0.96, 0.16], [0.96, 0.16, 0.74, 0], [0.74, 0, 0.24, 0], [0.24, 0, 0.04, 0.16]],
  T: [[0, 1, 1, 1], [0.5, 0, 0.5, 1]],
  U: [[0.04, 1, 0.04, 0.24], [0.04, 0.24, 0.26, 0], [0.26, 0, 0.74, 0], [0.74, 0, 0.96, 0.24], [0.96, 0.24, 0.96, 1]],
  V: [[0, 1, 0.5, 0], [0.5, 0, 1, 1]],
  W: [[0, 1, 0.22, 0], [0.22, 0, 0.5, 0.62], [0.5, 0.62, 0.78, 0], [0.78, 0, 1, 1]],
  X: [[0, 1, 1, 0], [0, 0, 1, 1]],
  Y: [[0, 1, 0.5, 0.48], [1, 1, 0.5, 0.48], [0.5, 0.48, 0.5, 0]],
  Z: [[0, 1, 1, 1], [1, 1, 0, 0], [0, 0, 1, 0]],
  '0': [[0.26, 1, 0.74, 1], [0.74, 1, 0.96, 0.78], [0.96, 0.78, 0.96, 0.22], [0.96, 0.22, 0.74, 0], [0.74, 0, 0.26, 0], [0.26, 0, 0.04, 0.22], [0.04, 0.22, 0.04, 0.78], [0.04, 0.78, 0.26, 1], [0.2, 0.2, 0.8, 0.8]],
  '1': [[0.22, 0.78, 0.54, 1], [0.54, 1, 0.54, 0], [0.18, 0, 0.86, 0]],
  '2': [[0.06, 0.78, 0.28, 1], [0.28, 1, 0.74, 1], [0.74, 1, 0.96, 0.8], [0.96, 0.8, 0.96, 0.6], [0.96, 0.6, 0.04, 0], [0.04, 0, 0.98, 0]],
  '3': [[0.08, 0.84, 0.28, 1], [0.28, 1, 0.74, 1], [0.74, 1, 0.96, 0.82], [0.96, 0.82, 0.96, 0.64], [0.96, 0.64, 0.72, 0.52], [0.38, 0.52, 0.72, 0.52], [0.72, 0.52, 0.96, 0.36], [0.96, 0.36, 0.96, 0.16], [0.96, 0.16, 0.74, 0], [0.74, 0, 0.26, 0], [0.26, 0, 0.06, 0.16]],
  '4': [[0.76, 0, 0.76, 1], [0.76, 1, 0.04, 0.34], [0.04, 0.34, 0.98, 0.34]],
  '5': [[0.92, 1, 0.1, 1], [0.1, 1, 0.08, 0.54], [0.08, 0.54, 0.72, 0.54], [0.72, 0.54, 0.96, 0.38], [0.96, 0.38, 0.96, 0.16], [0.96, 0.16, 0.72, 0], [0.72, 0, 0.24, 0], [0.24, 0, 0.04, 0.16]],
  '6': [[0.84, 1, 0.34, 1], [0.34, 1, 0.06, 0.72], [0.06, 0.72, 0.06, 0.2], [0.06, 0.2, 0.28, 0], [0.28, 0, 0.74, 0], [0.74, 0, 0.96, 0.2], [0.96, 0.2, 0.96, 0.42], [0.96, 0.42, 0.74, 0.58], [0.74, 0.58, 0.06, 0.58]],
  '7': [[0.04, 1, 0.98, 1], [0.98, 1, 0.34, 0]],
  '8': [[0.26, 1, 0.74, 1], [0.74, 1, 0.94, 0.82], [0.94, 0.82, 0.94, 0.66], [0.94, 0.66, 0.74, 0.52], [0.26, 0.52, 0.74, 0.52], [0.26, 0.52, 0.06, 0.66], [0.06, 0.66, 0.06, 0.82], [0.06, 0.82, 0.26, 1], [0.74, 0.52, 0.96, 0.36], [0.96, 0.36, 0.96, 0.16], [0.96, 0.16, 0.74, 0], [0.74, 0, 0.26, 0], [0.26, 0, 0.04, 0.16], [0.04, 0.16, 0.04, 0.36], [0.04, 0.36, 0.26, 0.52]],
  '9': [[0.94, 0.46, 0.26, 0.46], [0.26, 0.46, 0.04, 0.64], [0.04, 0.64, 0.04, 0.82], [0.04, 0.82, 0.26, 1], [0.26, 1, 0.74, 1], [0.74, 1, 0.94, 0.8], [0.94, 0.8, 0.94, 0.24], [0.94, 0.24, 0.68, 0], [0.68, 0, 0.18, 0]],
  '-': [[0.14, 0.5, 0.86, 0.5]],
  '_': [[0.06, 0.06, 0.94, 0.06]],
  '/': [[0.14, 0, 0.86, 1]],
  '.': [[0.42, 0.06, 0.58, 0.06]],
  '+': [[0.12, 0.5, 0.88, 0.5], [0.5, 0.14, 0.5, 0.86]],
  '#': [[0.28, 0.08, 0.38, 0.92], [0.62, 0.08, 0.72, 0.92], [0.08, 0.34, 0.92, 0.34], [0.08, 0.66, 0.92, 0.66]],
  '&': [[0.94, 0.04, 0.14, 0.72], [0.14, 0.72, 0.36, 1], [0.36, 1, 0.66, 0.82], [0.66, 0.82, 0.08, 0.3], [0.08, 0.3, 0.28, 0], [0.28, 0, 0.64, 0], [0.64, 0, 0.96, 0.36]],
  '(': [[0.68, 1, 0.38, 0.74], [0.38, 0.74, 0.38, 0.26], [0.38, 0.26, 0.68, 0]],
  ')': [[0.32, 1, 0.62, 0.74], [0.62, 0.74, 0.62, 0.26], [0.62, 0.26, 0.32, 0]],
  ':': [[0.44, 0.72, 0.56, 0.72], [0.44, 0.22, 0.56, 0.22]],
  '×': [[0.16, 0.2, 0.84, 0.8], [0.16, 0.8, 0.84, 0.2]],
  '"': [[0.32, 0.72, 0.32, 0.98], [0.68, 0.72, 0.68, 0.98]],
  "'": [[0.5, 0.72, 0.5, 0.98]],
};

export interface LabelShelfDeckBounds {
  usableXLo: number;
  usableXHi: number;
  flatYMin: number;
  flatYMax: number;
  zTop: number;
  /** Shelf wall orientation ('north' | 'south' | 'east' | 'west') */
  wall?: LabelWall;
  /** True when a recessed pocket was actually carved into the shelf (recessed mode only) */
  hasPocket?: boolean;
}

function normalizeLabelGlyphText(raw: string): string {
  return raw
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-') // Hyphens / dashes / minus -> ASCII hyphen
    .replace(/[\u2715\u2716]/g, '×')        // Heavy/thin multiplication X -> ×
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .toUpperCase()
    .slice(0, 24);
}

function srgbToLinear(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/**
 * Always picks a high-contrast label color — strictly Black (#1E2024) or White (#FFFFFF) —
 * based on the bin's WCAG 2.1 linear relative luminance so embossed labels always stand out.
 */
export function pickAutoLabelColor(binColorHex: string): '#FFFFFF' | '#1E2024' {
  const clean = (binColorHex ?? '').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(clean)) return '#FFFFFF';
  const r = parseInt(clean.slice(1, 3), 16);
  const g = parseInt(clean.slice(3, 5), 16);
  const b = parseInt(clean.slice(5, 7), 16);
  const luminance = 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  // 0.1791 is the exact WCAG crossover where white and black have identical contrast ratio
  return luminance > 0.1791 ? '#1E2024' : '#FFFFFF';
}

/**
 * Generates watertight 3D lettering for a Gridfinity label shelf:
 * - In `flush` mode (AMS multi-color): inlaid 0.60 mm deep into the shelf with top strictly flush at `deck.zTop`.
 * - In `recessed` mode (single-extruder): raised tactile lettering inside the recessed pocket, staying below the bin rim.
 */
export function generateLabelTextMesh(
  rawText: string,
  deck: LabelShelfDeckBounds,
  style: LabelStyleConfig,
): TriangleMesh | null {
  const text = normalizeLabelGlyphText(rawText);
  if (!text) return null;

  const usableW = deck.usableXHi - deck.usableXLo;
  const flatDepth = deck.flatYMax - deck.flatYMin;
  if (usableW < 6.0 || flatDepth < 3.4) return null;

  const reliefH = Math.max(0.3, Math.min(0.5, style.embossHeightMm));

  const charAspect = 0.62;
  const gapRatio = 0.24;
  const spaceRatio = 0.46;

  // Compute nominal width in units of capH
  const chars = Array.from(text);
  let widthUnits = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    widthUnits += ch === ' ' ? spaceRatio : charAspect;
    if (i < chars.length - 1 && ch !== ' ' && chars[i + 1] !== ' ') {
      widthUnits += gapRatio;
    }
  }
  if (widthUnits <= 0) return null;

  // Budget stroke thickness + cap extension INSIDE usableW & flatDepth so glyphs never clip pocket bevels
  const estStrokeBudget = (h: number): number => {
    const sw = Math.max(0.46, Math.min(1.15, h * 0.165));
    return sw * 0.92; // half-stroke + cap-extend margin on each side
  };

  let capH = Math.min(GF.LABEL_FONT_SIZE_MM, Math.max(2.2, flatDepth - 1.5));
  // Refine capH twice accounting for stroke width overhead
  for (let iter = 0; iter < 2; iter++) {
    const margin = estStrokeBudget(capH);
    const maxCapByDepth = Math.max(1.35, flatDepth - 2 * margin - 0.3);
    const maxCapByWidth = (usableW - 2 * margin) / widthUnits;
    capH = Math.min(capH, maxCapByDepth, maxCapByWidth);
  }
  capH = Math.max(1.35, capH);

  const strokeW = Math.max(0.46, Math.min(1.15, capH * 0.165));
  const halfStroke = strokeW / 2;
  const capExtend = halfStroke * 0.85;
  const finalW = widthUnits * capH;
  if (finalW + strokeW > usableW + 0.35) return null;

  const wall: LabelWall = deck.wall ?? 'north';
  const startU = (usableW - finalW) / 2;
  const centerDepth = (deck.flatYMin + deck.flatYMax) / 2;
  const baseDepth = centerDepth - capH / 2;

  // Map local reading coords (lx left-to-right along shelf, ly bottom-to-top) to world XY (all det = +1, zero mirroring)
  const mapLocalToWorld = (lx: number, ly: number): [number, number] => {
    if (wall === 'east') {
      // East (+X) shelf: text runs +Y -> -Y (left-to-right viewed from -X/SW), tops point toward +X wall
      return [baseDepth + ly, deck.usableXHi - (startU + lx)];
    }
    if (wall === 'west') {
      // West (-X) shelf: text runs -Y -> +Y (left-to-right viewed from +X), tops point toward -X wall
      return [centerDepth + capH / 2 - ly, deck.usableXLo + startU + lx];
    }
    // North (+Y) & South (-Y) shelves: text runs -X -> +X, tops point toward +Y (readable standing in front of drawer)
    return [deck.usableXLo + startU + lx, baseDepth + ly];
  };

  // In recessed mode, if no pocket could be carved (e.g. narrow short shelf), stay flush at <= deck.zTop so stacking is never broken
  const useFlushZ = style.mode === 'flush' || (style.mode === 'recessed' && deck.hasPocket === false);
  const zBot = useFlushZ ? deck.zTop - GF.LABEL_FLUSH_INLAY_DEPTH : deck.zTop - 0.15;
  const zTop = useFlushZ ? deck.zTop : deck.zTop + Math.min(reliefH, GF.LABEL_POCKET_DEPTH - 0.05);

  const coords: number[] = [];
  const tris: number[] = [];
  const components: Array<{ name: string; indexStart: number; indexCount: number }> = [];

  const addVert = (x: number, y: number, z: number): number => {
    const idx = coords.length / 3;
    coords.push(x, y, z);
    return idx;
  };

  const addQuad = (a: number, b: number, c: number, d: number): void => {
    tris.push(a, b, c, a, c, d);
  };

  let cursorU = 0;
  let strokeCounter = 0;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ') {
      cursorU += spaceRatio * capH;
      continue;
    }

    const glyphW = charAspect * capH;
    const strokes = GLYPH_STROKES[ch] ?? GLYPH_STROKES['-'];

    for (const [gx0, gy0, gx1, gy1] of strokes) {
      const [ax, ay] = mapLocalToWorld(cursorU + gx0 * glyphW, gy0 * capH);
      const [bx, by] = mapLocalToWorld(cursorU + gx1 * glyphW, gy1 * capH);

      let dx = bx - ax;
      let dy = by - ay;
      let len = Math.hypot(dx, dy);
      if (len < 1e-4) {
        dx = 1;
        dy = 0;
        len = 1;
      } else {
        dx /= len;
        dy /= len;
      }
      const nx = -dy;
      const ny = dx;

      const p0x = ax - dx * capExtend;
      const p0y = ay - dy * capExtend;
      const p1x = bx + dx * capExtend;
      const p1y = by + dy * capExtend;

      const cornersXY: Array<[number, number]> = [
        [p0x - nx * halfStroke, p0y - ny * halfStroke],
        [p1x - nx * halfStroke, p1y - ny * halfStroke],
        [p1x + nx * halfStroke, p1y + ny * halfStroke],
        [p0x + nx * halfStroke, p0y + ny * halfStroke],
      ];

      // Check signed 2D area to guarantee CCW winding
      const area2 =
        (cornersXY[1][0] - cornersXY[0][0]) * (cornersXY[2][1] - cornersXY[0][1]) -
        (cornersXY[2][0] - cornersXY[0][0]) * (cornersXY[1][1] - cornersXY[0][1]);
      if (area2 < 0) cornersXY.reverse();

      const indexStart = tris.length;
      const bot = cornersXY.map(([x, y]) => addVert(x, y, zBot));
      const top = cornersXY.map(([x, y]) => addVert(x, y, zTop));

      // Bottom (-Z) and Top (+Z)
      addQuad(bot[0], bot[3], bot[2], bot[1]);
      addQuad(top[0], top[1], top[2], top[3]);
      // 4 side walls
      for (let e = 0; e < 4; e++) {
        const next = (e + 1) % 4;
        addQuad(bot[e], bot[next], top[next], top[e]);
      }

      components.push({
        name: `label_glyph_${strokeCounter++}`,
        indexStart,
        indexCount: tris.length - indexStart,
      });
    }

    cursorU += glyphW;
    if (i < chars.length - 1 && chars[i + 1] !== ' ') {
      cursorU += gapRatio * capH;
    }
  }

  if (tris.length === 0) return null;

  return {
    positions: new Float32Array(coords),
    indices: new Uint32Array(tris),
    components,
  };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Computes the exact physical printable label strip width (mm) along the bin's chosen label segment (always full width).
 */
export function computePrintableLabelWidthMm(bin: BinConfig): number {
  const seg = resolveLabelShelfSegment(bin);
  const segUnits = seg ? seg.unitLen : getLabelShelfWall(bin) === 'east' || getLabelShelfWall(bin) === 'west' ? bin.gridY : bin.gridX;
  const wallOuter = segUnits * GF.PITCH - GF.CLEARANCE_XY;
  const innerSpan = Math.max(18, wallOuter - 2 * GF.WALL_THICKNESS - 2.0);
  return Math.round(innerSpan * 10) / 10;
}

/**
 * Generates an exact 1:1 millimeter printable SVG label cut-sheet for all labeled bins.
 * Fits cleanly on US Letter and A4 paper (190 mm content width).
 */
export function generateLabelSheetSvg(
  bins: BinConfig[],
  _style?: LabelStyleConfig,
): { svg: string; labelCount: number } {
  const labeledBins = bins.filter(
    (b) => !(b.cutouts && b.cutouts.length > 0) && b.labelText.trim().length > 0,
  );
  const marginMm = 8;
  const gapX = 4;
  const gapY = 5;
  const labelHeightMm = GF.LABEL_SHELF_DEPTH; // 11.5 mm exact shelf depth

  const maxLabelW = labeledBins.reduce((acc, b) => Math.max(acc, computePrintableLabelWidthMm(b)), 0);
  const pageWidthMm = Math.max(190, Math.ceil(maxLabelW + 2 * marginMm));

  interface PlacedLabel {
    x: number;
    y: number;
    w: number;
    h: number;
    text: string;
    meta: string;
  }

  const placed: PlacedLabel[] = [];
  let cursorX = marginMm;
  let cursorY = marginMm + 12; // Room for sheet header

  for (const bin of labeledBins) {
    const w = computePrintableLabelWidthMm(bin);
    const copies = Math.max(1, bin.quantity);
    const display = bin.labelText.trim().toUpperCase();
    const meta = `${describeBinShape(bin)} · L${(bin.drawerLayer ?? 0) + 1}`;

    for (let c = 0; c < copies; c++) {
      if (cursorX + w > pageWidthMm - marginMm + 0.01 && cursorX > marginMm) {
        cursorX = marginMm;
        cursorY += labelHeightMm + gapY;
      }
      placed.push({
        x: Math.round(cursorX * 10) / 10,
        y: Math.round(cursorY * 10) / 10,
        w,
        h: labelHeightMm,
        text: display,
        meta,
      });
      cursorX += w + gapX;
    }
  }

  const pageHeightMm = Math.max(
    48,
    Math.ceil(cursorY + labelHeightMm + marginMm + 4),
  );
  const fontSize = GF.LABEL_FONT_SIZE_MM;
  const textAnchor = 'middle';

  const itemsSvg = placed
    .map((item) => {
      const tx = item.x + item.w / 2;
      const ty = item.y + item.h * 0.67;
      // Gently shrink SVG font size if label text is long for narrow 1x bins (down to 1.8 mm so 24 chars never overflow)
      const estW = item.text.length * fontSize * 0.64;
      const fittedFont = estW > item.w - 3.5 ? Math.max(1.8, ((item.w - 3.5) / estW) * fontSize) : fontSize;

      return `
  <g>
    <rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" rx="1.2" fill="#ffffff" stroke="#54575c" stroke-width="0.25" stroke-dasharray="1.6 1.0" />
    <text x="${tx.toFixed(2)}" y="${ty.toFixed(2)}" text-anchor="${textAnchor}" font-family="Inter, Helvetica, Arial, sans-serif" font-weight="700" font-size="${fittedFont.toFixed(2)}" letter-spacing="0.18" fill="#1c1a17">${escapeXml(item.text)}</text>
    <text x="${(item.x + item.w - 1.2).toFixed(2)}" y="${(item.y + item.h + 2.6).toFixed(2)}" text-anchor="end" font-family="ui-monospace, Menlo, monospace" font-size="2.1" fill="#7c756b">${escapeXml(item.meta)} (${item.w}×${item.h}mm)</text>
  </g>`;
    })
    .join('');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${pageWidthMm}mm" height="${pageHeightMm}mm" viewBox="0 0 ${pageWidthMm} ${pageHeightMm}">
  <rect x="0" y="0" width="${pageWidthMm}" height="${pageHeightMm}" fill="#ffffff" />
  <text x="${marginMm}" y="${marginMm + 3.5}" font-family="Inter, Helvetica, Arial, sans-serif" font-weight="700" font-size="4.2" fill="#1c1a17">Gridfinity Studio — 1:1 Printable Label Sheet</text>
  <text x="${marginMm}" y="${marginMm + 7.2}" font-family="Inter, Helvetica, Arial, sans-serif" font-size="2.5" fill="#6e685f">Print at 100% scale (Actual Size). Dashed lines match ${labelHeightMm} mm shelf depth.</text>
  <line x1="${marginMm}" y1="${marginMm + 9.2}" x2="${pageWidthMm - marginMm}" y2="${marginMm + 9.2}" stroke="#e2dcd2" stroke-width="0.3" />
${itemsSvg}
</svg>`;

  return { svg, labelCount: placed.length };
}
