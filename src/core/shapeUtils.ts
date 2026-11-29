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
 * Keeps only the largest 4-connected component of a cell list so disconnected
 * imports or clipped shapes always produce a single valid polyomino.
 */
export function keepLargestConnected4(rawCells: CellCoord[]): CellCoord[] {
  const norm = normalizeShapeCells(rawCells);
  if (norm.cells.length <= 1) {
    return norm.cells.map(([x, y]): CellCoord => [x + norm.minX, y + norm.minY]);
  }
  const set = new Set(norm.cells.map(([x, y]) => cellKey(x, y)));
  const visited = new Set<string>();
  const dirs: CellCoord[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  let bestComp: CellCoord[] = [];
  for (const start of norm.cells) {
    const sk = cellKey(start[0], start[1]);
    if (visited.has(sk)) continue;
    const comp: CellCoord[] = [];
    const queue: CellCoord[] = [start];
    visited.add(sk);
    while (queue.length > 0) {
      const [cx, cy] = queue.shift()!;
      comp.push([cx, cy]);
      for (const [dx, dy] of dirs) {
        const nk = cellKey(cx + dx, cy + dy);
        if (set.has(nk) && !visited.has(nk)) {
          visited.add(nk);
          queue.push([cx + dx, cy + dy]);
        }
      }
    }
    if (comp.length > bestComp.length) {
      bestComp = comp;
    }
  }
  return bestComp.map(([x, y]): CellCoord => [x + norm.minX, y + norm.minY]);
}

/**
 * Canonical polyomino sanitizer shared by geometry, UI perimeter maps, and state import:
 * normalizes, clips to maxUnits × maxUnits BEFORE hole-filling, retains the largest
 * 4-connected component, and fills any enclosed interior holes so the boundary is
 * guaranteed to be one simple closed loop with zero pinch vertices.
 */
export function sanitizePolyominoCells(
  rawCells: CellCoord[],
  maxUnits = 7,
): { cells: CellCoord[]; gridX: number; gridY: number } {
  const initial = normalizeShapeCells(rawCells);
  const clipped = initial.cells.filter(([x, y]) => x >= 0 && x < maxUnits && y >= 0 && y < maxUnits);
  const connected = keepLargestConnected4(clipped.length > 0 ? clipped : [[0, 0]]);
  const filled = fillInteriorHoles(connected);
  const finalNorm = normalizeShapeCells(filled);
  return {
    cells: finalNorm.cells,
    gridX: Math.max(1, Math.min(maxUnits, finalNorm.gridX)),
    gridY: Math.max(1, Math.min(maxUnits, finalNorm.gridY)),
  };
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
 * Finds the largest axis-aligned rectangle strictly contained within `cells` for centering
 * 2D shape labels cleanly inside both rectangular bins (returns full bounding rect) and
 * custom polyominoes (L/T/U/+ shapes — never lands in empty concave pockets).
 */
export function pickLabelInscribedRect(
  cells: CellCoord[],
): { x: number; y: number; w: number; h: number } {
  if (cells.length === 0) return { x: 0, y: 0, w: 1, h: 1 };
  const set = new Set(cells.map(([x, y]) => cellKey(x, y)));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of cells) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    sumX += x + 0.5;
    sumY += y + 0.5;
  }
  const cx = sumX / cells.length;
  const cy = sumY / cells.length;

  let best = { x: cells[0][0], y: cells[0][1], w: 1, h: 1 };
  let bestArea = 0;
  let bestDist = Infinity;

  for (let y0 = minY; y0 <= maxY; y0++) {
    for (let x0 = minX; x0 <= maxX; x0++) {
      if (!set.has(cellKey(x0, y0))) continue;
      let maxW = maxX - x0 + 1;
      for (let y1 = y0; y1 <= maxY; y1++) {
        let rowW = 0;
        while (rowW < maxW && set.has(cellKey(x0 + rowW, y1))) {
          rowW++;
        }
        if (rowW === 0) break;
        maxW = rowW;
        const h = y1 - y0 + 1;
        const w = maxW;
        const area = w * h;
        const dist = Math.hypot(x0 + w / 2 - cx, y0 + h / 2 - cy);
        const better =
          area > bestArea ||
          (area === bestArea && w > best.w) ||
          (area === bestArea && w === best.w && dist < bestDist - 1e-6);
        if (better) {
          best = { x: x0, y: y0, w, h };
          bestArea = area;
          bestDist = dist;
        }
      }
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

export interface BinWallSegment {
  /** Deterministic key for this straight perimeter run, e.g. "east:3,1-3,2" */
  key: string;
  wall: LabelWall;
  startGridV: [number, number];
  endGridV: [number, number];
  unitLen: number;
}

/**
 * Traces the exact CCW outer perimeter of a bin (rectangular or custom polyomino)
 * and merges collinear unit edges into maximal straight exterior wall segments.
 */
export function getBinPerimeterRuns(
  bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>,
): BinWallSegment[] {
  let cells: CellCoord[];
  let gridX: number;
  let gridY: number;

  if (isCustomShapeBin(bin)) {
    const clean = sanitizePolyominoCells(getBinCells(bin), 7);
    cells = clean.cells;
    gridX = clean.gridX;
    gridY = clean.gridY;
  } else {
    gridX = Math.max(1, Math.min(7, Math.round(bin.gridX)));
    gridY = Math.max(1, Math.min(7, Math.round(bin.gridY)));
    cells = [];
    for (let gy = 0; gy < gridY; gy++) {
      for (let gx = 0; gx < gridX; gx++) cells.push([gx, gy]);
    }
  }

  const cellSet = new Set(cells.map(([x, y]) => cellKey(x, y)));
  const has = (gx: number, gy: number) => cellSet.has(cellKey(gx, gy));

  type UnitEdge = { from: [number, number]; to: [number, number]; wall: LabelWall };
  const edgeByStart = new Map<string, UnitEdge>();
  let firstEdge: UnitEdge | null = null;
  const vKey = (x: number, y: number) => `${x},${y}`;

  for (const [gx, gy] of cells) {
    if (!has(gx, gy - 1)) {
      const e: UnitEdge = { from: [gx, gy], to: [gx + 1, gy], wall: 'south' };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!has(gx + 1, gy)) {
      const e: UnitEdge = { from: [gx + 1, gy], to: [gx + 1, gy + 1], wall: 'east' };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!has(gx, gy + 1)) {
      const e: UnitEdge = { from: [gx + 1, gy + 1], to: [gx, gy + 1], wall: 'north' };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
    if (!has(gx - 1, gy)) {
      const e: UnitEdge = { from: [gx, gy + 1], to: [gx, gy], wall: 'west' };
      edgeByStart.set(vKey(e.from[0], e.from[1]), e);
      if (!firstEdge) firstEdge = e;
    }
  }

  if (!firstEdge) return [];

  const ordered: UnitEdge[] = [];
  let curr: UnitEdge | undefined = firstEdge;
  const maxSteps = edgeByStart.size + 2;
  while (curr && ordered.length < maxSteps) {
    ordered.push(curr);
    const next = edgeByStart.get(vKey(curr.to[0], curr.to[1]));
    if (!next || next === firstEdge) break;
    curr = next;
  }

  let startOffset = 0;
  for (let i = 0; i < ordered.length; i++) {
    const prev = ordered[(i - 1 + ordered.length) % ordered.length];
    if (ordered[i].wall !== prev.wall) {
      startOffset = i;
      break;
    }
  }
  const rotated = [...ordered.slice(startOffset), ...ordered.slice(0, startOffset)];

  const runs: Array<{ wall: LabelWall; startGridV: [number, number]; endGridV: [number, number]; unitLen: number }> = [];
  for (const edge of rotated) {
    const last = runs[runs.length - 1];
    if (last && last.wall === edge.wall) {
      last.endGridV = edge.to;
      last.unitLen += 1;
    } else {
      runs.push({
        wall: edge.wall,
        startGridV: edge.from,
        endGridV: edge.to,
        unitLen: 1,
      });
    }
  }

  return runs.map((r) => ({
    ...r,
    key: `${r.wall}:${r.startGridV[0]},${r.startGridV[1]}-${r.endGridV[0]},${r.endGridV[1]}`,
  }));
}

/**
 * Resolves the SINGLE exterior wall segment that carries the bin's label shelf.
 * - If `bin.labelSegmentKey` matches a valid segment on the current footprint, uses that exact segment.
 * - Otherwise picks the single widest segment on `getLabelShelfWall(bin)` (tie-breaking by outermost position).
 */
export function resolveLabelShelfSegment(
  bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'> & { labelSide?: LabelSide; labelSegmentKey?: string },
): BinWallSegment | null {
  const runs = getBinPerimeterRuns(bin);
  if (runs.length === 0) return null;

  if (bin.labelSegmentKey) {
    const exact = runs.find((r) => r.key === bin.labelSegmentKey);
    if (exact && (!bin.labelSide || bin.labelSide === 'auto' || exact.wall === bin.labelSide)) {
      return exact;
    }
  }

  const targetWall = getLabelShelfWall(bin);
  const candidates = runs.filter((r) => r.wall === targetWall);
  const pool = candidates.length > 0 ? candidates : runs;

  const outwardCoord = (s: BinWallSegment): number => {
    if (s.wall === 'north') return s.startGridV[1];
    if (s.wall === 'south') return -s.startGridV[1];
    if (s.wall === 'east') return s.startGridV[0];
    return -s.startGridV[0];
  };

  let best = pool[0];
  for (let i = 1; i < pool.length; i++) {
    const c = pool[i];
    if (
      c.unitLen > best.unitLen ||
      (c.unitLen === best.unitLen && outwardCoord(c) > outwardCoord(best))
    ) {
      best = c;
    }
  }
  return best;
}

/**
 * Rotates a `labelSegmentKey` 90° clockwise matching `rotateCellsCW((x, y) => [y, prevGridX - 1 - x])`.
 */
export function rotateLabelSegmentKeyCW(
  key: string | undefined,
  prevGridX: number,
): string | undefined {
  if (!key) return undefined;
  const m = /^(north|south|east|west):(\d+),(\d+)-(\d+),(\d+)$/.exec(key);
  if (!m) return undefined;
  const nextWall = rotateLabelSideCW(m[1] as LabelWall);
  if (nextWall === 'auto') return undefined;
  const x0 = Number(m[2]);
  const y0 = Number(m[3]);
  const x1 = Number(m[4]);
  const y1 = Number(m[5]);
  const rx0 = y0;
  const ry0 = prevGridX - x0;
  const rx1 = y1;
  const ry1 = prevGridX - x1;
  return `${nextWall}:${rx0},${ry0}-${rx1},${ry1}`;
}



