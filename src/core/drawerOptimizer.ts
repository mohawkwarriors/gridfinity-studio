import { FILAMENT_COLORS, GF, createDefaultBin } from './constants';
import {
  cellKey,
  describeBinShape,
  getBinCells,
  isCustomShapeBin,
  rotateCellsCW,
  rotateLabelSegmentKeyCW,
  rotateLabelSideCW,
} from './shapeUtils';
import type {
  AutofillStrategy,
  BedPreset,
  BinConfig,
  CellCoord,
  DrawerLayer,
  DrawerUnit,
  HeightPreset,
  HeightSystem,
  NotchSides,
} from './types';

export const MAX_DRAWER_CELLS = 20;
export const MM_PER_INCH = 25.4;

export interface DrawerFitInfo {
  widthMm: number;
  depthMm: number;
  heightMm: number | null;
  cols: number;
  rows: number;
  gridWidthMm: number;
  gridDepthMm: number;
  slackWidthMm: number;
  slackDepthMm: number;
  tooSmall: boolean;
  fitsTrycerFull: boolean;
  fitsTrycerHalf: boolean;
  maxStandardU: number | null;
  recommendedPreset: HeightPreset;
}

export interface OptimizeResult {
  bins: BinConfig[];
  placedCount: number;
  unplacedCount: number;
  filledCells: number;
  totalCells: number;
}

export interface AutofillOptions {
  strategy: AutofillStrategy;
  replaceExisting: boolean;
  maxBedUnits: number;
  heightPreset: HeightPreset;
  heightSystem: HeightSystem;
  stackable: boolean;
  useCustomU?: boolean;
  customU?: number;
  targetLayer?: DrawerLayer;
  /** Optional map of cellKey(x,y) -> stackZ for Layer 2 uniform-support autofill */
  supportZMap?: Map<string, number>;
}

export interface AutofillResult {
  bins: BinConfig[];
  addedCount: number;
  filledCells: number;
  totalCells: number;
}

export function mmToUnit(mm: number, unit: DrawerUnit): number {
  if (unit === 'in') {
    return Math.round((mm / MM_PER_INCH) * 100) / 100;
  }
  return Math.round(mm * 10) / 10;
}

export function unitToMm(val: number, unit: DrawerUnit): number {
  const mm = unit === 'in' ? val * MM_PER_INCH : val;
  return Math.round(mm * 10) / 10;
}

/**
 * Computes how many Gridfinity 42 mm units fit inside physical drawer dimensions,
 * leftover slack on each axis, and height clearance compatibility.
 */
export function computeDrawerFit(
  widthMm: number,
  depthMm: number,
  heightMm: number | null,
  stackable = true,
  baseplateFloorZ = 0,
): DrawerFitInfo {
  const safeW = Math.max(10, Number.isFinite(widthMm) ? widthMm : 252);
  const safeD = Math.max(10, Number.isFinite(depthMm) ? depthMm : 168);
  const safeH = heightMm !== null && Number.isFinite(heightMm) && heightMm > 0 ? heightMm : null;

  const rawCols = Math.floor((safeW + 1e-4) / GF.PITCH);
  const rawRows = Math.floor((safeD + 1e-4) / GF.PITCH);
  const tooSmall = rawCols < 1 || rawRows < 1;

  const cols = Math.max(1, Math.min(MAX_DRAWER_CELLS, rawCols));
  const rows = Math.max(1, Math.min(MAX_DRAWER_CELLS, rawRows));
  const gridWidthMm = cols * GF.PITCH;
  const gridDepthMm = rows * GF.PITCH;
  const slackWidthMm = Math.max(0, Math.round((safeW - gridWidthMm) * 10) / 10);
  const slackDepthMm = Math.max(0, Math.round((safeD - gridDepthMm) * 10) / 10);

  const fullNeeded = (stackable ? GF.TRYCER_FULL_TOTAL : GF.TRYCER_FULL_TOTAL - GF.LIP_HEIGHT) + baseplateFloorZ;
  const halfNeeded = (stackable ? GF.TRYCER_HALF_TOTAL : GF.TRYCER_HALF_TOTAL - GF.LIP_HEIGHT) + baseplateFloorZ;
  const fitsTrycerFull = safeH === null || safeH + 1e-4 >= fullNeeded;
  const fitsTrycerHalf = safeH === null || safeH + 1e-4 >= halfNeeded;

  let maxStandardU: number | null = null;
  if (safeH !== null) {
    const lip = stackable ? GF.LIP_HEIGHT : 0;
    maxStandardU = Math.max(0, Math.floor((safeH - baseplateFloorZ - lip + 1e-4) / GF.UNIT_Z));
  }

  return {
    widthMm: safeW,
    depthMm: safeD,
    heightMm: safeH,
    cols,
    rows,
    gridWidthMm,
    gridDepthMm,
    slackWidthMm,
    slackDepthMm,
    tooSmall,
    fitsTrycerFull,
    fitsTrycerHalf,
    maxStandardU,
    recommendedPreset: fitsTrycerFull ? 'full' : 'half',
  };
}

/**
 * Returns the maximum Gridfinity unit span along one axis that fits cleanly
 * on the selected print bed preset (accounting for packing margin and clearance).
 */
export function computeMaxBedUnits(bed: BedPreset): number {
  const usable = Math.min(bed.widthMm, bed.depthMm) - 2 * GF.PACK_MARGIN;
  const units = Math.floor((usable + GF.CLEARANCE_XY + 1e-4) / GF.PITCH);
  return Math.max(1, Math.min(7, units));
}

export function rotateNotchesCW(n: NotchSides): NotchSides {
  return {
    north: n.west,
    east: n.north,
    south: n.east,
    west: n.south,
  };
}

function rotateNotchesByQuarterTurns(n: NotchSides, turns: number): NotchSides {
  let cur: NotchSides = { ...n };
  for (let i = 0; i < (turns & 3); i++) {
    cur = rotateNotchesCW(cur);
  }
  return cur;
}

function canPlaceInGrid(
  grid: boolean[][],
  cols: number,
  rows: number,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  if (x < 0 || y < 0 || x + w > cols || y + h > rows) return false;
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (grid[y + dy][x + dx]) return false;
    }
  }
  return true;
}

function canPlaceCellsInGrid(
  grid: boolean[][],
  cols: number,
  rows: number,
  x: number,
  y: number,
  cells: CellCoord[],
): boolean {
  for (const [cx, cy] of cells) {
    const gx = x + cx;
    const gy = y + cy;
    if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) return false;
    if (grid[gy][gx]) return false;
  }
  return true;
}

function markGrid(grid: boolean[][], x: number, y: number, w: number, h: number, val = true): void {
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      grid[y + dy][x + dx] = val;
    }
  }
}

function markCellsInGrid(grid: boolean[][], x: number, y: number, cells: CellCoord[], val = true): void {
  for (const [cx, cy] of cells) {
    grid[y + cy][x + cx] = val;
  }
}

function countFilledCells(grid: boolean[][]): number {
  let filled = 0;
  for (const row of grid) {
    for (const cell of row) {
      if (cell) filled++;
    }
  }
  return filled;
}

/**
 * Scores how cleanly a cell-set placement packs into the drawer grid.
 * Higher score = tighter packing against walls and neighbors, minimizing isolated gaps.
 */
function scoreCellsPlacement(
  grid: boolean[][],
  cols: number,
  rows: number,
  x: number,
  y: number,
  w: number,
  h: number,
  cells: CellCoord[],
  quarterTurns: number,
): number {
  const localSet = new Set(cells.map(([cx, cy]) => `${cx},${cy}`));
  let contact = 0;

  for (const [cx, cy] of cells) {
    const gx = x + cx;
    const gy = y + cy;
    if (!localSet.has(`${cx},${cy - 1}`) && (gy === 0 || grid[gy - 1][gx])) contact += 2;
    if (!localSet.has(`${cx},${cy + 1}`) && (gy + 1 === rows || grid[gy + 1][gx])) contact += 1.5;
    if (!localSet.has(`${cx - 1},${cy}`) && (gx === 0 || grid[gy][gx - 1])) contact += 2;
    if (!localSet.has(`${cx + 1},${cy}`) && (gx + 1 === cols || grid[gy][gx + 1])) contact += 1.5;
  }

  const positionPenalty = y * 1.4 + x * 1.1;
  const remRight = cols - (x + w);
  const remTop = rows - (y + h);
  const sliverPenalty = (remRight === 1 ? 1.5 : 0) + (remTop === 1 ? 1.5 : 0);
  const rotPenalty = quarterTurns > 0 ? 0.15 : 0;

  return contact * 3.0 - positionPenalty - sliverPenalty - rotPenalty;
}

function hasUniformSupportZ(
  supportZMap: Map<string, number>,
  ox: number,
  oy: number,
  cells: CellCoord[],
): boolean {
  let expectedZ: number | null = null;
  for (const [cx, cy] of cells) {
    const z = supportZMap.get(cellKey(ox + cx, oy + cy));
    if (z === undefined) return false;
    if (expectedZ === null) expectedZ = z;
    else if (Math.abs(z - expectedZ) > 0.05) return false;
  }
  return expectedZ !== null;
}

function rectHasUniformSupportZ(
  supportZMap: Map<string, number>,
  ox: number,
  oy: number,
  w: number,
  h: number,
): boolean {
  let expectedZ: number | null = null;
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      const z = supportZMap.get(cellKey(ox + dx, oy + dy));
      if (z === undefined) return false;
      if (expectedZ === null) expectedZ = z;
      else if (Math.abs(z - expectedZ) > 0.05) return false;
    }
  }
  return expectedZ !== null;
}

/**
 * Optimally packs all existing bins (both rectangular and custom L/T/U/Z/+ polyominoes)
 * inside a `cols × rows` drawer grid, trying 90°/180°/270° rotations when beneficial.
 */
export function optimizeDrawerLayout(
  bins: BinConfig[],
  cols: number,
  rows: number,
  supportZMap?: Map<string, number>,
): OptimizeResult {
  const grid: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
  if (supportZMap) {
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (!supportZMap.has(cellKey(x, y))) {
          grid[y][x] = true;
        }
      }
    }
  }

  // Place custom shapes & largest bins first for tight interlocking packing
  const order = bins.map((b, idx) => ({ bin: b, idx, cellCount: getBinCells(b).length }));
  order.sort((a, b) => {
    const areaDiff = b.cellCount - a.cellCount;
    if (areaDiff !== 0) return areaDiff;
    const customDiff = Number(isCustomShapeBin(b.bin)) - Number(isCustomShapeBin(a.bin));
    if (customDiff !== 0) return customDiff;
    const maxDiff = Math.max(b.bin.gridX, b.bin.gridY) - Math.max(a.bin.gridX, a.bin.gridY);
    if (maxDiff !== 0) return maxDiff;
    return a.idx - b.idx;
  });

  const out: BinConfig[] = new Array(bins.length);
  let placedCount = 0;
  let unplacedCount = 0;
  let placedCells = 0;

  for (const { bin, idx } of order) {
    const custom = isCustomShapeBin(bin);
    const maxTurns = custom ? 4 : bin.gridX !== bin.gridY ? 2 : 1;

    const orientations: Array<{ w: number; h: number; cells: CellCoord[]; turns: number }> = [];
    let curCells = getBinCells(bin);
    let curW = bin.gridX;
    let curH = bin.gridY;
    for (let t = 0; t < maxTurns; t++) {
      orientations.push({ w: curW, h: curH, cells: curCells, turns: t });
      if (t + 1 < maxTurns) {
        const next = rotateCellsCW(curCells, curW, curH);
        curCells = next.cells;
        curW = next.gridX;
        curH = next.gridY;
      }
    }

    let best: {
      x: number;
      y: number;
      w: number;
      h: number;
      cells: CellCoord[];
      turns: number;
      score: number;
    } | null = null;

    for (const ori of orientations) {
      if (ori.w > cols || ori.h > rows) continue;
      for (let y = 0; y <= rows - ori.h; y++) {
        for (let x = 0; x <= cols - ori.w; x++) {
          if (!canPlaceCellsInGrid(grid, cols, rows, x, y, ori.cells)) continue;
          if (supportZMap && !hasUniformSupportZ(supportZMap, x, y, ori.cells)) continue;
          const score = scoreCellsPlacement(grid, cols, rows, x, y, ori.w, ori.h, ori.cells, ori.turns);
          if (!best || score > best.score) {
            best = { x, y, w: ori.w, h: ori.h, cells: ori.cells, turns: ori.turns, score };
          }
        }
      }
    }

    if (best) {
      markCellsInGrid(grid, best.x, best.y, best.cells, true);
      placedCells += best.cells.length;
      const oddTurn = best.turns % 2 === 1;
      let nextLabelSide = bin.labelSide;
      let nextLabelSegKey = bin.labelSegmentKey;
      let curGridX = bin.gridX;
      let curGridY = bin.gridY;
      for (let t = 0; t < best.turns; t++) {
        nextLabelSide = rotateLabelSideCW(nextLabelSide);
        nextLabelSegKey = rotateLabelSegmentKeyCW(nextLabelSegKey, curGridX);
        const tmp = curGridX;
        curGridX = curGridY;
        curGridY = tmp;
      }
      const nextBin: BinConfig = {
        ...bin,
        gridX: best.w,
        gridY: best.h,
        cells: custom ? best.cells : undefined,
        dividersX: oddTurn ? bin.dividersY : bin.dividersX,
        dividersY: oddTurn ? bin.dividersX : bin.dividersY,
        notches: rotateNotchesByQuarterTurns(bin.notches, best.turns),
        labelSide: nextLabelSide,
        labelSegmentKey: nextLabelSegKey,
        drawerX: best.x,
        drawerY: best.y,
      };
      const isAutoName =
        /^\d+×\d+(\s+(Bin|Tray|Storage|Parts|Full|Half))?$/i.test(bin.name.trim()) ||
        /^(L|T|U|\+|Custom|[0-9]+u)\b.*\b(Bin|Tray)$/i.test(bin.name.trim());
      if (best.turns > 0 && isAutoName) {
        nextBin.name = `${describeBinShape(nextBin)} Bin`;
      }
      out[idx] = nextBin;
      placedCount++;
    } else {
      out[idx] = {
        ...bin,
        cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
        notches: { ...bin.notches },
        drawerX: null,
        drawerY: null,
      };
      unplacedCount++;
    }
  }

  return {
    bins: out,
    placedCount,
    unplacedCount,
    filledCells: supportZMap ? placedCells : countFilledCells(grid),
    totalCells: supportZMap ? supportZMap.size : cols * rows,
  };
}

/**
 * Scores a candidate bin size (w, h) to place at empty cell (x, y) inside a
 * contiguous free run of width `availW` and height `availH`.
 * Uses remainder-aware scoring so odd widths like 5 split cleanly into 3+2 rather than 4+1.
 */
function scoreAutofillCandidate(
  w: number,
  h: number,
  availW: number,
  availH: number,
  strategy: AutofillStrategy,
): number {
  const area = w * h;
  const maxSide = Math.max(w, h);
  const aspect = maxSide / Math.min(w, h);
  const remW = availW - w;
  const remH = availH - h;

  // Strongly avoid leaving 1-cell orphan slivers when a cleaner split exists
  let remainderScore = 0;
  if (remW === 0) remainderScore += 8;
  else if (remW === 1 && availW >= 3) remainderScore -= 14;
  else if (remW >= 2) remainderScore += 4;

  if (remH === 0) remainderScore += 8;
  else if (remH === 1 && availH >= 3) remainderScore -= 14;
  else if (remH >= 2) remainderScore += 4;

  if (strategy === 'large') {
    const shapeBonus = aspect <= 2 ? 4 : -2;
    return area * 12 + remainderScore + shapeBonus;
  }

  if (strategy === 'compact') {
    let pref = 0;
    if ((w === 2 && h === 1) || (w === 1 && h === 2)) pref = 26;
    else if (w === 2 && h === 2) pref = 24;
    else if ((w === 3 && h === 1) || (w === 1 && h === 3)) pref = 18;
    else if (w === 1 && h === 1) pref = 10;
    else pref = Math.max(0, 14 - area * 2);
    return pref + remainderScore;
  }

  let pref = 0;
  if ((w === 3 && h === 2) || (w === 2 && h === 3)) pref = 36;
  else if (w === 2 && h === 2) pref = 34;
  else if ((w === 4 && h === 2) || (w === 2 && h === 4)) pref = 30;
  else if ((w === 3 && h === 3)) pref = 28;
  else if ((w === 4 && h === 1) || (w === 1 && h === 4)) pref = 25;
  else if ((w === 3 && h === 1) || (w === 1 && h === 3)) pref = 23;
  else if ((w === 2 && h === 1) || (w === 1 && h === 2)) pref = 20;
  else if (w === 1 && h === 1) pref = 6;
  else pref = Math.max(4, 24 - Math.abs(area - 6) * 3);

  const aspectPenalty = aspect > 3 ? (aspect - 3) * 6 : 0;
  return pref + remainderScore - aspectPenalty;
}

/**
 * Automatically fills all empty cells (or replaces the active layer) with
 * bed-compatible Gridfinity bins, achieving 100% eligible coverage with zero overlaps.
 */
export function autofillDrawerGrid(
  existingBins: BinConfig[],
  cols: number,
  rows: number,
  options: AutofillOptions,
): AutofillResult {
  const targetLayer = options.targetLayer ?? 0;
  const supportZMap = options.supportZMap;
  const grid: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
  const resultBins: BinConfig[] = [];
  let filledEligible = 0;

  if (supportZMap) {
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        if (!supportZMap.has(cellKey(x, y))) {
          grid[y][x] = true;
        }
      }
    }
  }

  if (!options.replaceExisting) {
    for (const b of existingBins) {
      const copy: BinConfig = {
        ...b,
        cells: b.cells ? b.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
        notches: { ...b.notches },
      };
      resultBins.push(copy);
      const binCells = getBinCells(copy);
      if (copy.drawerX !== null && copy.drawerY !== null) {
        // Unconditionally reserve every in-bounds cell occupied by an existing bin
        // (even if partially unsupported on Layer 2) so autofill never stacks on top of it.
        for (const [cx, cy] of binCells) {
          const gx = copy.drawerX + cx;
          const gy = copy.drawerY + cy;
          if (gx >= 0 && gx < cols && gy >= 0 && gy < rows) {
            if (!grid[gy][gx]) {
              grid[gy][gx] = true;
              filledEligible++;
            }
          }
        }
      }
    }
  }

  const bedCap = Math.max(1, Math.min(7, options.maxBedUnits));
  const strategyMaxSide =
    options.strategy === 'large'
      ? Math.min(bedCap, 5)
      : options.strategy === 'compact'
        ? Math.min(bedCap, 2)
        : Math.min(bedCap, 4);
  const strategyMaxArea =
    options.strategy === 'large' ? 16 : options.strategy === 'compact' ? 4 : 9;

  const sizeColorMap = new Map<string, string>();
  let nextColorIdx = resultBins.length;
  const pickColorForSize = (w: number, h: number): string => {
    const key = w >= h ? `${w}x${h}` : `${h}x${w}`;
    let c = sizeColorMap.get(key);
    if (!c) {
      c = FILAMENT_COLORS[nextColorIdx % FILAMENT_COLORS.length];
      nextColorIdx++;
      sizeColorMap.set(key, c);
    }
    return c;
  };

  let addedCount = 0;

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (grid[y][x]) continue;

      const anchorZ = supportZMap?.get(cellKey(x, y));

      let availW = 0;
      while (
        x + availW < cols &&
        !grid[y][x + availW] &&
        (!supportZMap || Math.abs((supportZMap.get(cellKey(x + availW, y)) ?? -999) - (anchorZ ?? 0)) <= 0.05)
      ) {
        availW++;
      }
      let availH = 0;
      while (
        y + availH < rows &&
        !grid[y + availH][x] &&
        (!supportZMap || Math.abs((supportZMap.get(cellKey(x, y + availH)) ?? -999) - (anchorZ ?? 0)) <= 0.05)
      ) {
        availH++;
      }

      const maxW = Math.min(availW, strategyMaxSide);
      const maxH = Math.min(availH, strategyMaxSide);

      let bestW = 1;
      let bestH = 1;
      let bestScore = -Infinity;

      for (let h = 1; h <= maxH; h++) {
        for (let w = 1; w <= maxW; w++) {
          if (w * h > strategyMaxArea) continue;
          if (!canPlaceInGrid(grid, cols, rows, x, y, w, h)) continue;
          if (supportZMap && !rectHasUniformSupportZ(supportZMap, x, y, w, h)) continue;
          const score = scoreAutofillCandidate(w, h, availW, availH, options.strategy);
          if (score > bestScore) {
            bestScore = score;
            bestW = w;
            bestH = h;
          }
        }
      }

      markGrid(grid, x, y, bestW, bestH, true);
      filledEligible += bestW * bestH;
      resultBins.push(
        createDefaultBin({
          name: `${bestW}×${bestH} Bin`,
          gridX: bestW,
          gridY: bestH,
          heightPreset: options.heightPreset,
          useCustomU: Boolean(options.useCustomU),
          customU: options.customU ?? (options.heightPreset === 'full' ? 6 : 3),
          stackable: options.stackable,
          color: pickColorForSize(bestW, bestH),
          drawerX: x,
          drawerY: y,
          drawerLayer: targetLayer,
        }),
      );
      addedCount++;
    }
  }

  return {
    bins: resultBins,
    addedCount,
    filledCells: supportZMap ? filledEligible : countFilledCells(grid),
    totalCells: supportZMap ? supportZMap.size : cols * rows,
  };
}
