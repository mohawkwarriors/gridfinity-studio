import { getBinPerimeterRuns, type BinWallSegment } from '../core/shapeUtils';
import type { CellCoord, NotchSides } from '../core/types';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface BoardGridMetrics {
  cellW: number;
  cellH: number;
  gap: number;
}

/**
 * Measures the exact CSS Grid track cell dimensions for a rendered `.drawer-board`.
 * Falls back to clean square cells if the board is not yet laid out (e.g. headless DOM).
 */
export function measureBoardGrid(
  board: HTMLElement,
  cols: number,
  rows: number,
  pad: number,
  gap: number,
): BoardGridMetrics {
  const rect = board.getBoundingClientRect();
  const innerW = rect.width - pad * 2;
  const innerH = rect.height - pad * 2;
  if (innerW > cols * 4 && innerH > rows * 4) {
    return {
      cellW: (innerW - (cols - 1) * gap) / cols,
      cellH: (innerH - (rows - 1) * gap) / rows,
      gap,
    };
  }
  return { cellW: 36, cellH: 36, gap };
}

function runLineCoord(
  run: BinWallSegment,
  gridY: number,
  cellW: number,
  cellH: number,
  gap: number,
  inset: number,
): number {
  switch (run.wall) {
    case 'south':
      return (gridY - 1 - run.startGridV[1]) * (cellH + gap) + cellH - inset;
    case 'north':
      return (gridY - run.startGridV[1]) * (cellH + gap) + inset;
    case 'west':
      return run.startGridV[0] * (cellW + gap) + inset;
    case 'east':
      return (run.startGridV[0] - 1) * (cellW + gap) + cellW - inset;
  }
}

function isHorizontalWall(wall: BinWallSegment['wall']): boolean {
  return wall === 'north' || wall === 'south';
}

function fmt(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/**
 * Builds a single closed SVG path tracing the exact outer boundary of a 4-connected
 * polyomino aligned to CSS Grid tracks and gaps, with concentric rounded convex and
 * concave corners and zero seam artifacts.
 */
export function buildPolyominoSvgPath(
  localCells: CellCoord[],
  gridX: number,
  gridY: number,
  cellW: number,
  cellH: number,
  gap: number,
  inset = 0,
  convexR = 5,
  concaveR = 2.5,
): string {
  const runs = getBinPerimeterRuns({ gridX, gridY, cells: localCells });
  const n = runs.length;
  if (n < 4) return '';

  const coords = runs.map((r) => runLineCoord(r, gridY, cellW, cellH, gap, inset));
  const verts: Array<[number, number]> = [];

  for (let i = 0; i < n; i++) {
    const prevIdx = (i - 1 + n) % n;
    const prevRun = runs[prevIdx];
    const currRun = runs[i];
    if (isHorizontalWall(prevRun.wall) && !isHorizontalWall(currRun.wall)) {
      verts.push([coords[i], coords[prevIdx]]);
    } else {
      verts.push([coords[prevIdx], coords[i]]);
    }
  }

  const corners: Array<{
    inX: number;
    inY: number;
    outX: number;
    outY: number;
    r: number;
    sweep: 0 | 1;
  }> = [];

  for (let i = 0; i < n; i++) {
    const [prevX, prevY] = verts[(i - 1 + n) % n];
    const [vx, vy] = verts[i];
    const [nextX, nextY] = verts[(i + 1) % n];

    const dx1 = vx - prevX;
    const dy1 = vy - prevY;
    const len1 = Math.hypot(dx1, dy1);

    const dx2 = nextX - vx;
    const dy2 = nextY - vy;
    const len2 = Math.hypot(dx2, dy2);

    if (len1 < 1e-4 || len2 < 1e-4) {
      corners.push({ inX: vx, inY: vy, outX: vx, outY: vy, r: 0, sweep: 0 });
      continue;
    }

    const cross = dx1 * dy2 - dy1 * dx2;
    const isConcave = cross > 0;
    const targetR = isConcave ? concaveR : convexR;
    const r = Math.max(0, Math.min(targetR, len1 / 2 - 0.1, len2 / 2 - 0.1));

    const ux1 = dx1 / len1;
    const uy1 = dy1 / len1;
    const ux2 = dx2 / len2;
    const uy2 = dy2 / len2;

    corners.push({
      inX: vx - ux1 * r,
      inY: vy - uy1 * r,
      outX: vx + ux2 * r,
      outY: vy + uy2 * r,
      r,
      sweep: isConcave ? 1 : 0,
    });
  }

  const parts: string[] = [`M ${fmt(corners[0].inX)} ${fmt(corners[0].inY)}`];
  for (let i = 0; i < n; i++) {
    const c = corners[i];
    const next = corners[(i + 1) % n];
    if (c.r > 0.05) {
      parts.push(`A ${fmt(c.r)} ${fmt(c.r)} 0 0 ${c.sweep} ${fmt(c.outX)} ${fmt(c.outY)}`);
    }
    parts.push(`L ${fmt(next.inX)} ${fmt(next.inY)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

export interface PolyominoNotchRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Computes crisp SVG notch indicator bars along every exterior straight wall segment >= 2u
 * that has its cardinal notch enabled.
 */
export function buildPolyominoNotchRects(
  localCells: CellCoord[],
  gridX: number,
  gridY: number,
  cellW: number,
  cellH: number,
  gap: number,
  effNotches: NotchSides,
  edgeOffset = 1,
): PolyominoNotchRect[] {
  const runs = getBinPerimeterRuns({ gridX, gridY, cells: localCells });
  const rects: PolyominoNotchRect[] = [];
  const barThickness = 2.5;

  for (const r of runs) {
    if (r.unitLen < 2 || !effNotches[r.wall]) continue;
    if (r.wall === 'north' || r.wall === 'south') {
      const gxMin = Math.min(r.startGridV[0], r.endGridV[0]);
      const gxMax = Math.max(r.startGridV[0], r.endGridV[0]);
      const segStart = gxMin * (cellW + gap);
      const segEnd = (gxMax - 1) * (cellW + gap) + cellW;
      const segLen = segEnd - segStart;
      const trim = Math.max(6, segLen * 0.24);
      const barW = Math.max(4, segLen - trim * 2);
      const x = segStart + (segLen - barW) / 2;
      const y =
        r.wall === 'north'
          ? (gridY - r.startGridV[1]) * (cellH + gap) + edgeOffset
          : (gridY - 1 - r.startGridV[1]) * (cellH + gap) + cellH - edgeOffset - barThickness;
      rects.push({ x, y, width: barW, height: barThickness });
    } else {
      const gyMin = Math.min(r.startGridV[1], r.endGridV[1]);
      const gyMax = Math.max(r.startGridV[1], r.endGridV[1]);
      const segTop = (gridY - gyMax) * (cellH + gap);
      const segBot = (gridY - 1 - gyMin) * (cellH + gap) + cellH;
      const segLen = segBot - segTop;
      const trim = Math.max(6, segLen * 0.24);
      const barH = Math.max(4, segLen - trim * 2);
      const y = segTop + (segLen - barH) / 2;
      const x =
        r.wall === 'west'
          ? r.startGridV[0] * (cellW + gap) + edgeOffset
          : (r.startGridV[0] - 1) * (cellW + gap) + cellW - edgeOffset - barThickness;
      rects.push({ x, y, width: barThickness, height: barH });
    }
  }
  return rects;
}

export interface PolyominoSvgOptions {
  localCells: CellCoord[];
  gridX: number;
  gridY: number;
  metrics: BoardGridMetrics;
  variant: 'bin' | 'preview';
  selected?: boolean;
  redrawTarget?: boolean;
  binId?: string;
  title?: string;
  interactive?: boolean;
  effNotches?: NotchSides;
}

/**
 * Populates an `<svg>` element with exact unified polyomino geometry (fill, concentric
 * selection borders, optional side notch indicators, or drag preview outline).
 */
export function populatePolyominoSvg(svg: SVGSVGElement, opts: PolyominoSvgOptions): SVGPathElement | null {
  const { localCells, gridX, gridY, metrics, variant } = opts;
  const { cellW, cellH, gap } = metrics;
  const boxW = gridX * cellW + Math.max(0, gridX - 1) * gap;
  const boxH = gridY * cellH + Math.max(0, gridY - 1) * gap;

  svg.setAttribute('viewBox', `0 0 ${fmt(boxW)} ${fmt(boxH)}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  while (svg.firstChild) svg.removeChild(svg.firstChild);

  if (variant === 'preview') {
    const strokeInset = 0.75;
    const d = buildPolyominoSvgPath(localCells, gridX, gridY, cellW, cellH, gap, strokeInset, 4.5, 2.5);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'drawer-poly-preview-path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return path;
  }

  const fillD = buildPolyominoSvgPath(localCells, gridX, gridY, cellW, cellH, gap, 0, 5, 2.5);
  const fillPath = document.createElementNS(SVG_NS, 'path');
  fillPath.setAttribute('class', opts.interactive ? 'drawer-poly-fill drawer-poly-hit' : 'drawer-poly-fill');
  fillPath.setAttribute('d', fillD);
  if (opts.binId) fillPath.dataset.binId = opts.binId;
  if (opts.interactive) {
    fillPath.setAttribute('role', 'button');
    fillPath.setAttribute('tabindex', '0');
    if (opts.title) {
      fillPath.setAttribute('aria-label', opts.title);
      const titleEl = document.createElementNS(SVG_NS, 'title');
      titleEl.textContent = opts.title;
      fillPath.appendChild(titleEl);
    }
  }
  svg.appendChild(fillPath);

  if (opts.effNotches) {
    const edgeOffset = opts.selected && !opts.redrawTarget ? 4.25 : 1.5;
    const notchRects = buildPolyominoNotchRects(localCells, gridX, gridY, cellW, cellH, gap, opts.effNotches, edgeOffset);
    for (const nr of notchRects) {
      const rectEl = document.createElementNS(SVG_NS, 'rect');
      rectEl.setAttribute('class', 'drawer-poly-notch');
      rectEl.setAttribute('x', fmt(nr.x));
      rectEl.setAttribute('y', fmt(nr.y));
      rectEl.setAttribute('width', fmt(nr.width));
      rectEl.setAttribute('height', fmt(nr.height));
      rectEl.setAttribute('rx', '1.25');
      svg.appendChild(rectEl);
    }
  }

  if (opts.redrawTarget) {
    const strokeD = buildPolyominoSvgPath(localCells, gridX, gridY, cellW, cellH, gap, 1, 4, 3.5);
    const strokePath = document.createElementNS(SVG_NS, 'path');
    strokePath.setAttribute('class', 'drawer-poly-stroke is-redraw');
    strokePath.setAttribute('d', strokeD);
    svg.appendChild(strokePath);
  } else if (opts.selected) {
    const ringD = buildPolyominoSvgPath(localCells, gridX, gridY, cellW, cellH, gap, 3, 2, 5.5);
    const ringPath = document.createElementNS(SVG_NS, 'path');
    ringPath.setAttribute('class', 'drawer-poly-ring');
    ringPath.setAttribute('d', ringD);
    svg.appendChild(ringPath);

    const strokeD = buildPolyominoSvgPath(localCells, gridX, gridY, cellW, cellH, gap, 1, 4, 3.5);
    const strokePath = document.createElementNS(SVG_NS, 'path');
    strokePath.setAttribute('class', 'drawer-poly-stroke');
    strokePath.setAttribute('d', strokeD);
    svg.appendChild(strokePath);
  }

  return fillPath;
}

export function createPolyominoSvgShell(extraClass = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', extraClass ? `drawer-poly-svg ${extraClass}` : 'drawer-poly-svg');
  return svg;
}
