import type { BinConfig, CellCoord, LabelSide, LabelWall, NotchSides } from './types';

export function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

/**
 * Deduplicates, translates so minX=0 / minY=0, and sorts a cell list canonically.
 */
export function normalizeShapeCells(rawCells: CellCoord[]): {
  cells: CellCoord[];
  gridX: number;
  gridY: number;
  minX: number;
  minY: number;
} {
  const map = new Map<string, CellCoord>();
  for (const [rx, ry] of rawCells) {
    const x = Math.round(rx);
    const y = Math.round(ry);
    map.set(cellKey(x, y), [x, y]);
  }
  const unique = Array.from(map.values());
  if (unique.length === 0) {
    return { cells: [[0, 0]], gridX: 1, gridY: 1, minX: 0, minY: 0 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of unique) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }

  const cells: CellCoord[] = unique
    .map(([x, y]): CellCoord => [x - minX, y - minY])
    .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0] - b[0]));

  return {
    cells,
    gridX: maxX - minX + 1,
    gridY: maxY - minY + 1,
    minX,
    minY,
  };
}

/**
 * Checks whether all cells form a single 4-connected orthogonal component.
 */
export function isConnected4(cells: CellCoord[]): boolean {
  if (cells.length <= 1) return true;
  const set = new Set(cells.map(([x, y]) => cellKey(x, y)));
  const visited = new Set<string>();
  const queue: CellCoord[] = [cells[0]];
  visited.add(cellKey(cells[0][0], cells[0][1]));

  const dirs: CellCoord[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  while (queue.length > 0) {
    const [cx, cy] = queue.shift()!;
    for (const [dx, dy] of dirs) {
      const k = cellKey(cx + dx, cy + dy);
      if (set.has(k) && !visited.has(k)) {
        visited.add(k);
        queue.push([cx + dx, cy + dy]);
      }
    }
  }

  return visited.size === set.size;
}

/**
 * Fills any completely enclosed empty cells (interior holes) so a 4-connected
 * polyomino is guaranteed to be simply connected (one single simple outer loop,
 * zero pinch vertices).
 */
export function fillInteriorHoles(rawCells: CellCoord[]): CellCoord[] {
  const norm = normalizeShapeCells(rawCells);
  const { gridX, gridY } = norm;
  if (gridX < 3 || gridY < 3) {
    return norm.cells.map(([x, y]): CellCoord => [x + norm.minX, y + norm.minY]);
  }

  const occupied = new Set(norm.cells.map(([x, y]) => cellKey(x, y)));
  // Flood fill exterior from padded bounding box [-1..gridX] x [-1..gridY]
  const outside = new Set<string>();
  const queue: CellCoord[] = [[-1, -1]];
  outside.add(cellKey(-1, -1));

  const dirs: CellCoord[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  while (queue.length > 0) {
    const [cx, cy] = queue.shift()!;
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < -1 || nx > gridX || ny < -1 || ny > gridY) continue;
      const k = cellKey(nx, ny);
      if (outside.has(k) || occupied.has(k)) continue;
      outside.add(k);
      queue.push([nx, ny]);
    }
  }

  const filled: CellCoord[] = [];
  for (let y = 0; y < gridY; y++) {
    for (let x = 0; x < gridX; x++) {
      const k = cellKey(x, y);
      if (occupied.has(k) || !outside.has(k)) {
        filled.push([x + norm.minX, y + norm.minY]);
      }
    }
  }
  return filled;
}

/**
 * Returns the local occupied cells `[cx, cy]` of any bin (rectangle or custom polyomino).
 */
export function getBinCells(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): CellCoord[] {
  if (bin.cells && bin.cells.length > 0) {
    return bin.cells;
  }
  const out: CellCoord[] = [];
  for (let y = 0; y < bin.gridY; y++) {
    for (let x = 0; x < bin.gridX; x++) {
      out.push([x, y]);
    }
  }
  return out;
}

/**
 * True if the bin has a non-rectangular custom polyomino silhouette (e.g. L-shape, T-shape).
 */
export function isCustomShapeBin(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): boolean {
  return Boolean(bin.cells && bin.cells.length > 0 && bin.cells.length < bin.gridX * bin.gridY);
}

/**
 * Rotates local cells 90° clockwise (+Y North -> +X East -> -Y South -> -X West).
 */
export function rotateCellsCW(
  cells: CellCoord[],
  gridX: number,
  gridY: number,
): { cells: CellCoord[]; gridX: number; gridY: number } {
  const rotated: CellCoord[] = cells.map(([x, y]) => [y, gridX - 1 - x]);
  const norm = normalizeShapeCells(rotated);
  return {
    cells: norm.cells,
    gridX: gridY,
    gridY: gridX,
  };
}

/**
 * Returns the absolute drawer grid cells occupied by a placed bin.
 */
export function getBinOccupiedDrawerCells(bin: BinConfig): CellCoord[] {
  if (bin.drawerX === null || bin.drawerY === null) return [];
  const dx = bin.drawerX;
  const dy = bin.drawerY;
  return getBinCells(bin).map(([cx, cy]): CellCoord => [dx + cx, dy + cy]);
}

/**
 * True if a bin is placed and every one of its occupied cells lies inside `cols × rows`.
 */
export function isBinInsideDrawer(bin: BinConfig, cols: number, rows: number): boolean {
  if (bin.drawerX === null || bin.drawerY === null) return false;
  const cells = getBinOccupiedDrawerCells(bin);
  if (cells.length === 0) return false;
  return cells.every(([x, y]) => x >= 0 && y >= 0 && x < cols && y < rows);
}

/**
 * Canonical string key for a bin's shape (for mesh caching).
 */
export function shapeCellsKey(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): string {
  if (!isCustomShapeBin(bin)) {
    return `${bin.gridX}x${bin.gridY}`;
  }
  return bin.cells!.map(([x, y]) => `${x}.${y}`).join(',');
}

/**
 * Classifies a custom polyomino silhouette into a friendly human label (e.g., L, T, U, +).
 */
export function classifyCustomShapeKind(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): 'Rect' | 'L' | 'T' | 'U' | '+' | 'Custom' {
  if (!isCustomShapeBin(bin)) return 'Rect';
  const cells = getBinCells(bin);
  const w = bin.gridX;
  const h = bin.gridY;
  const set = new Set(cells.map(([x, y]) => cellKey(x, y)));
  const has = (x: number, y: number) => set.has(cellKey(x, y));

  // Count how many full boundary rows/columns exist
  const fullBottom = Array.from({ length: w }, (_, x) => has(x, 0)).every(Boolean);
  const fullTop = Array.from({ length: w }, (_, x) => has(x, h - 1)).every(Boolean);
  const fullLeft = Array.from({ length: h }, (_, y) => has(0, y)).every(Boolean);
  const fullRight = Array.from({ length: h }, (_, y) => has(w - 1, y)).every(Boolean);

  // L-shape: 1 full row + 1 full col meeting at a corner, with total cells == w + h - 1 (or single carved corner)
  const expectedLCells = w + h - 1;
  if (
    cells.length === expectedLCells &&
    ((fullBottom && fullLeft && !fullTop && !fullRight) ||
      (fullBottom && fullRight && !fullTop && !fullLeft) ||
      (fullTop && fullLeft && !fullBottom && !fullRight) ||
      (fullTop && fullRight && !fullBottom && !fullLeft))
  ) {
    return 'L';
  }
  // Thick L-shape (rectangular notch cut from exactly one bounding corner)
  if (w >= 2 && h >= 2) {
    const emptyCells: CellCoord[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!has(x, y)) emptyCells.push([x, y]);
      }
    }
    const emptyNorm = normalizeShapeCells(emptyCells);
    if (emptyCells.length === emptyNorm.gridX * emptyNorm.gridY) {
      const touchesX = emptyNorm.minX === 0 || emptyNorm.minX + emptyNorm.gridX === w;
      const touchesY = emptyNorm.minY === 0 || emptyNorm.minY + emptyNorm.gridY === h;
      if (touchesX && touchesY) {
        return 'L';
      }
      if (touchesX || touchesY) {
        return 'U';
      }
    }
  }

  const hasInteriorFullRow = Array.from({ length: Math.max(0, h - 2) }, (_, idx) => idx + 1).some((y) =>
    Array.from({ length: w }, (_, x) => has(x, y)).every(Boolean),
  );
  const hasInteriorFullCol = Array.from({ length: Math.max(0, w - 2) }, (_, idx) => idx + 1).some((x) =>
    Array.from({ length: h }, (_, y) => has(x, y)).every(Boolean),
  );

  // T-shape: 1 full outer edge + 1 perpendicular interior stem (total cells == w + h - 1)
  if (
    cells.length === w + h - 1 &&
    (((fullTop || fullBottom) && hasInteriorFullCol) || ((fullLeft || fullRight) && hasInteriorFullRow))
  ) {
    return 'T';
  }

  // Plus shape: 1 interior full row + 1 interior full col (w >= 3, h >= 3)
  if (cells.length === w + h - 1 && hasInteriorFullRow && hasInteriorFullCol) {
    return '+';
  }

  return 'Custom';
}

/**
 * Concise shape label for inspector, tiles, and toasts (e.g., "2×2", "L 3×2", "U 3×2", "5u 3×2").
 */
export function describeBinShape(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): string {
  if (!isCustomShapeBin(bin)) {
    return `${bin.gridX}×${bin.gridY}`;
  }
  const kind = classifyCustomShapeKind(bin);
  if (kind === 'Custom') {
    return `${bin.cells!.length}u ${bin.gridX}×${bin.gridY}`;
  }
  return `${kind} ${bin.gridX}×${bin.gridY}`;
}

/**
 * Compact label suitable for small 2D drawer tiles (e.g., "2×2", "L", "T", "5u").
 */
export function compactShapeTag(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): string {
  if (!isCustomShapeBin(bin)) {
    return `${bin.gridX}×${bin.gridY}`;
  }
  const kind = classifyCustomShapeKind(bin);
  if (kind !== 'Custom') {
    return `${kind}·${bin.cells!.length}`;
  }
  return `${bin.cells!.length}u`;
}

/**
 * Filename-safe shape identifier for STL exports.
 */
export function getShapeFilenameTag(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): string {
  if (!isCustomShapeBin(bin)) {
    return `${bin.gridX}x${bin.gridY}`;
  }
  const kind = classifyCustomShapeKind(bin);
  const prefix = kind === '+' ? 'plus' : kind.toLowerCase();
  return `${prefix}_${bin.gridX}x${bin.gridY}_${bin.cells!.length}u`;
}

/**
 * Chooses the best cell inside a custom polyomino to place its text label
 * (prefers cells with the most orthogonal neighbors, closest to centroid).
 */
export function pickLabelAnchorCell(cells: CellCoord[]): CellCoord {
  if (cells.length === 0) return [0, 0];
  const set = new Set(cells.map(([x, y]) => cellKey(x, y)));
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of cells) {
    sumX += x;
    sumY += y;
  }
  const cx = sumX / cells.length;
  const cy = sumY / cells.length;

  let best = cells[0];
  let bestScore = -Infinity;
  for (const cell of cells) {
    const [x, y] = cell;
    let deg = 0;
    if (set.has(cellKey(x + 1, y))) deg++;
    if (set.has(cellKey(x - 1, y))) deg++;
    if (set.has(cellKey(x, y + 1))) deg++;
    if (set.has(cellKey(x, y - 1))) deg++;
    const dist = Math.hypot(x - cx, y - cy);
    const score = deg * 2 - dist;
    if (score > bestScore) {
      bestScore = score;
      best = cell;
    }
  }
  return best;
}

/**
 * Determines which walls of a bin have at least one continuous exterior straight run
 * of 2 or more Gridfinity units (required for uniform side notches; 1×1 bins return all false).
 */
export function getNotchEligibility(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): NotchSides {
  if (!isCustomShapeBin(bin)) {
    return {
      north: bin.gridX >= 2,
      south: bin.gridX >= 2,
      east: bin.gridY >= 2,
      west: bin.gridY >= 2,
    };
  }

  const cells = getBinCells(bin);
  const set = new Set(cells.map(([x, y]) => cellKey(x, y)));
  const has = (x: number, y: number) => set.has(cellKey(x, y));

  let north = false;
  let south = false;
  let east = false;
  let west = false;

  for (const [cx, cy] of cells) {
    if (!north && !has(cx, cy + 1) && has(cx + 1, cy) && !has(cx + 1, cy + 1)) north = true;
    if (!south && !has(cx, cy - 1) && has(cx + 1, cy) && !has(cx + 1, cy - 1)) south = true;
    if (!east && !has(cx + 1, cy) && has(cx, cy + 1) && !has(cx + 1, cy + 1)) east = true;
    if (!west && !has(cx - 1, cy) && has(cx, cy + 1) && !has(cx - 1, cy + 1)) west = true;
  }

  return { north, south, east, west };
}

/**
 * True if at least one exterior wall on the bin is >= 2 Gridfinity units wide
 * and can accept a uniform side notch (always false for 1×1 bins).
 */
export function canHaveSideNotches(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>): boolean {
  const elig = getNotchEligibility(bin);
  return elig.north || elig.south || elig.east || elig.west;
}

/**
 * Masks a NotchSides object down to only walls that are eligible (>= 2 units wide).
 */
export function clampNotchesForBin(
  bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>,
  notches: NotchSides,
): NotchSides {
  const elig = getNotchEligibility(bin);
  return {
    north: Boolean(notches.north && elig.north),
    south: Boolean(notches.south && elig.south),
    east: Boolean(notches.east && elig.east),
    west: Boolean(notches.west && elig.west),
  };
}

/**
 * Resolves which exterior wall carries the bin's label shelf and 3D embossed text.
 * - When `labelSide` is `'auto'` (default): picks the short side (`'east'` when `gridX > gridY`, `'north'` when `gridY >= gridX`).
 * - Otherwise returns the user-chosen wall (`'north' | 'south' | 'east' | 'west'`).
 */
export function getLabelShelfWall(bin: Pick<BinConfig, 'gridX' | 'gridY'> & { labelSide?: LabelSide }): LabelWall {
  if (bin.labelSide && bin.labelSide !== 'auto') {
    return bin.labelSide;
  }
  return bin.gridX > bin.gridY ? 'east' : 'north';
}

/**
 * Rotates an explicit label side 90° clockwise (`north -> east -> south -> west`); preserves `'auto'`.
 */
export function rotateLabelSideCW(side: LabelSide | undefined): LabelSide {
  switch (side) {
    case 'north':
      return 'east';
    case 'east':
      return 'south';
    case 'south':
      return 'west';
    case 'west':
      return 'north';
    default:
      return 'auto';
  }
}


