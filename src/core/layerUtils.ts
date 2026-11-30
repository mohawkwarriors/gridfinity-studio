import {
  GF,
  computeBinHeights,
  createDefaultBin,
  pickNextBinColor,
  resolveBinHeightU,
} from './constants';
import {
  cellKey,
  describeBinShape,
  getBinCells,
  getBinOccupiedDrawerCells,
  isBinInsideDrawer,
  isCustomShapeBin,
} from './shapeUtils';
import type { BinConfig, CellCoord, DrawerLayer } from './types';

export interface CellSupportInfo {
  binId: string;
  topZ: number;
  stackZ: number;
  canStack: boolean;
}

export interface StackValidationIssue {
  binId: string;
  binName: string;
  kind: 'unsupported' | 'uneven' | 'too_tall';
  message: string;
}

/**
 * Returns bins belonging to the requested drawer layer (0 = Bottom, 1 = Top).
 */
export function getLayerBins(bins: BinConfig[], layer: DrawerLayer): BinConfig[] {
  return bins.filter((b) => (b.drawerLayer ?? 0) === layer);
}

/**
 * Determines whether a Layer 1 bin can accept a stacked Layer 2 bin on top of it.
 * - Must have `stackable: true`.
 * - Any stackable 7mm U bin <= 10U can be stacked on.
 */
export function canBinSupportUpperLayer(bin: BinConfig): boolean {
  if (!bin.stackable) return false;
  return resolveBinHeightU(bin) <= 10;
}

/**
 * Maps every Layer 1 occupied drawer cell `"x,y"` to its support metadata for Layer 2 placement.
 */
export function getCellSupportMap(
  bins: BinConfig[],
  cols: number,
  rows: number,
): Map<string, CellSupportInfo> {
  const map = new Map<string, CellSupportInfo>();
  for (const bin of bins) {
    if ((bin.drawerLayer ?? 0) !== 0) continue;
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const { totalHeight } = computeBinHeights(bin);
    const canStack = canBinSupportUpperLayer(bin);
    const stackZ = Math.round((totalHeight - GF.STACK_OVERLAP) * 100) / 100;
    for (const [gx, gy] of getBinOccupiedDrawerCells(bin)) {
      map.set(cellKey(gx, gy), {
        binId: bin.id,
        topZ: totalHeight,
        stackZ,
        canStack,
      });
    }
  }
  return map;
}

/**
 * Builds the set of cells occupied on a specific drawer layer (excluding optional `ignoreBinId`).
 */
export function buildLayerOccupiedSet(
  bins: BinConfig[],
  cols: number,
  rows: number,
  layer: DrawerLayer,
  ignoreBinId?: string,
): Set<string> {
  const occupied = new Set<string>();
  for (const b of bins) {
    if ((b.drawerLayer ?? 0) !== layer) continue;
    if (b.id === ignoreBinId) continue;
    if (!isBinInsideDrawer(b, cols, rows)) continue;
    for (const [gx, gy] of getBinOccupiedDrawerCells(b)) {
      occupied.add(cellKey(gx, gy));
    }
  }
  return occupied;
}

/**
 * Validates that a set of absolute drawer cells can legally host a Layer 2 bin:
 * - In bounds of `[0..cols-1, 0..rows-1]`
 * - Free on Layer 2 (ignoring `ignoreBinId`)
 * - Every cell sits on a stackable Layer 1 bin
 * - All supporting Layer 1 cells share a uniform `stackZ` (within 0.05 mm)
 */
export function isLayer2CellsValid(
  bins: BinConfig[],
  cols: number,
  rows: number,
  cells: CellCoord[],
  ignoreBinId?: string,
  precomputedSupport?: Map<string, CellSupportInfo>,
): { valid: boolean; stackZ: number | null; reason?: 'bounds' | 'overlap' | 'unsupported' | 'uneven' } {
  if (cells.length === 0) return { valid: false, stackZ: null, reason: 'bounds' };
  const occupiedL2 = buildLayerOccupiedSet(bins, cols, rows, 1, ignoreBinId);
  const supportMap = precomputedSupport ?? getCellSupportMap(bins, cols, rows);

  let expectedZ: number | null = null;
  for (const [x, y] of cells) {
    if (x < 0 || y < 0 || x >= cols || y >= rows) {
      return { valid: false, stackZ: null, reason: 'bounds' };
    }
    const k = cellKey(x, y);
    if (occupiedL2.has(k)) {
      return { valid: false, stackZ: null, reason: 'overlap' };
    }
    const sup = supportMap.get(k);
    if (!sup || !sup.canStack) {
      return { valid: false, stackZ: null, reason: 'unsupported' };
    }
    if (expectedZ === null) {
      expectedZ = sup.stackZ;
    } else if (Math.abs(sup.stackZ - expectedZ) > 0.05) {
      return { valid: false, stackZ: null, reason: 'uneven' };
    }
  }

  return { valid: true, stackZ: expectedZ };
}

/**
 * Finds an open drawer slot on `layer` (for Layer 2, enforces stackable uniform support).
 */
export function findOpenLayerSlot(
  bins: BinConfig[],
  cols: number,
  rows: number,
  w: number,
  h: number,
  layer: DrawerLayer,
  ignoreBinId?: string,
  localCells?: CellCoord[],
): { x: number; y: number } | null {
  const occupied = buildLayerOccupiedSet(bins, cols, rows, layer, ignoreBinId);
  const supportMap = layer === 1 ? getCellSupportMap(bins, cols, rows) : null;

  const shapeCells: CellCoord[] =
    localCells && localCells.length > 0
      ? localCells
      : (() => {
          const rect: CellCoord[] = [];
          for (let dy = 0; dy < h; dy++) {
            for (let dx = 0; dx < w; dx++) rect.push([dx, dy]);
          }
          return rect;
        })();

  for (let y = 0; y <= rows - h; y++) {
    for (let x = 0; x <= cols - w; x++) {
      let ok = true;
      let expectedZ: number | null = null;
      for (const [cx, cy] of shapeCells) {
        const k = cellKey(x + cx, y + cy);
        if (occupied.has(k)) {
          ok = false;
          break;
        }
        if (supportMap) {
          const sup = supportMap.get(k);
          if (!sup || !sup.canStack) {
            ok = false;
            break;
          }
          if (expectedZ === null) {
            expectedZ = sup.stackZ;
          } else if (Math.abs(sup.stackZ - expectedZ) > 0.05) {
            ok = false;
            break;
          }
        }
      }
      if (ok) return { x, y };
    }
  }
  return null;
}

/**
 * Computes the safe world Z seating offset (in mm) for any bin in the 3D Drawer view.
 * Guaranteed finite (never NaN) even if a Layer 2 bin has been orphaned from Layer 1 support.
 */
export function computeBinDrawerZ(
  bin: BinConfig,
  bins: BinConfig[],
  cols: number,
  rows: number,
  baseplateFloorZ: number,
  explodeLayers: boolean,
  precomputedSupport?: Map<string, CellSupportInfo>,
): { z: number; supported: boolean; uneven: boolean } {
  if ((bin.drawerLayer ?? 0) === 0) {
    return { z: baseplateFloorZ, supported: true, uneven: false };
  }

  const supportMap = precomputedSupport ?? getCellSupportMap(bins, cols, rows);
  const absCells = getBinOccupiedDrawerCells(bin);
  const explodeOffset = explodeLayers ? GF.EXPLODE_GAP_MM : 0;

  let minZ = Infinity;
  let maxZ = -Infinity;
  let allSupported = absCells.length > 0;

  for (const [gx, gy] of absCells) {
    const sup = supportMap.get(cellKey(gx, gy));
    if (!sup || !sup.canStack) {
      allSupported = false;
      if (sup) {
        minZ = Math.min(minZ, sup.stackZ);
        maxZ = Math.max(maxZ, sup.stackZ);
      }
    } else {
      minZ = Math.min(minZ, sup.stackZ);
      maxZ = Math.max(maxZ, sup.stackZ);
    }
  }

  const fallbackStackZ = GF.STANDARD_HALF_U * GF.UNIT_Z + GF.LIP_HEIGHT - GF.STACK_OVERLAP;

  const baseStackZ = Number.isFinite(maxZ) ? maxZ : fallbackStackZ;
  const uneven = allSupported && Number.isFinite(minZ) && Number.isFinite(maxZ) && Math.abs(maxZ - minZ) > 0.05;

  return {
    z: Math.round((baseplateFloorZ + baseStackZ + explodeOffset) * 100) / 100,
    supported: allSupported && !uneven,
    uneven,
  };
}

/**
 * Validates all placed Layer 2 bins for support integrity and drawer height clearance.
 */
export function computeStackValidationIssues(
  bins: BinConfig[],
  cols: number,
  rows: number,
  drawerHeightMm: number | null,
  baseplateFloorZ: number,
): StackValidationIssue[] {
  const issues: StackValidationIssue[] = [];
  const supportMap = getCellSupportMap(bins, cols, rows);
  const supportHint = 'stackable bottom-layer trays (≤10U) underneath';

  for (const bin of bins) {
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const { totalHeight } = computeBinHeights(bin);

    if ((bin.drawerLayer ?? 0) === 1) {
      const seated = computeBinDrawerZ(bin, bins, cols, rows, baseplateFloorZ, false, supportMap);
      if (!seated.supported) {
        issues.push({
          binId: bin.id,
          binName: bin.name,
          kind: seated.uneven ? 'uneven' : 'unsupported',
          message: seated.uneven
            ? `${bin.name} spans uneven bottom-layer heights.`
            : `${bin.name} needs ${supportHint}.`,
        });
      }
      if (drawerHeightMm !== null && seated.z + totalHeight > drawerHeightMm + 0.05) {
        issues.push({
          binId: bin.id,
          binName: bin.name,
          kind: 'too_tall',
          message: `${bin.name} stacks to ${(seated.z + totalHeight).toFixed(1)} mm (exceeds ${drawerHeightMm.toFixed(1)} mm drawer height).`,
        });
      }
    } else if (drawerHeightMm !== null && baseplateFloorZ + totalHeight > drawerHeightMm + 0.05) {
      issues.push({
        binId: bin.id,
        binName: bin.name,
        kind: 'too_tall',
        message: `${bin.name} reaches ${(baseplateFloorZ + totalHeight).toFixed(1)} mm (exceeds ${drawerHeightMm.toFixed(1)} mm drawer height).`,
      });
    }
  }

  return issues;
}

/**
 * Helper to compute cell coordinates of a bin if placed at `(x, y)` using its local shape.
 */
export function getBinCellsAt(bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>, x: number, y: number): CellCoord[] {
  return getBinCells(bin).map(([cx, cy]): CellCoord => [x + cx, y + cy]);
}

export interface SendSingleBinResult {
  bin: BinConfig;
  nextCols: number;
  nextRows: number;
  nextWidthMm: number;
  nextDepthMm: number;
  placed: boolean;
  expandedDrawer: boolean;
}

/**
 * Clones a Single-Bin design into a Multi-Bin drawer tray on Layer 1, preserving
 * every geometric and ergonomic setting, expanding the drawer if needed to fit the
 * bin's footprint, and placing it into the first open slot.
 */
export function createDrawerBinFromSingle(
  singleBin: BinConfig,
  existingBins: BinConfig[],
  drawerCols: number,
  drawerRows: number,
  drawerWidthMm: number,
  drawerDepthMm: number,
  maxDrawerCells = 20,
): SendSingleBinResult {
  const nextCols = Math.min(maxDrawerCells, Math.max(drawerCols, singleBin.gridX));
  const nextRows = Math.min(maxDrawerCells, Math.max(drawerRows, singleBin.gridY));
  const expandedDrawer = nextCols > drawerCols || nextRows > drawerRows;
  const nextWidthMm = nextCols > drawerCols ? Math.max(drawerWidthMm, nextCols * GF.PITCH) : drawerWidthMm;
  const nextDepthMm = nextRows > drawerRows ? Math.max(drawerDepthMm, nextRows * GF.PITCH) : drawerDepthMm;

  const localCells = isCustomShapeBin(singleBin) ? getBinCells(singleBin) : undefined;
  const slot = findOpenLayerSlot(
    existingBins,
    nextCols,
    nextRows,
    singleBin.gridX,
    singleBin.gridY,
    0,
    undefined,
    localCells,
  );

  const lastExistingColor = (existingBins[existingBins.length - 1]?.color ?? '').toLowerCase();
  const color =
    existingBins.length > 0 && singleBin.color.toLowerCase() === lastExistingColor
      ? pickNextBinColor(existingBins)
      : singleBin.color;

  const trimmedLabel = singleBin.labelText.trim();
  const shapeName = `${describeBinShape(singleBin)} Tray`;
  const scoopSides = singleBin.floorScoopSides
    ? { ...singleBin.floorScoopSides }
    : { north: false, south: Boolean(singleBin.floorScoop), east: false, west: false };

  const bin = createDefaultBin({
    ...singleBin,
    id: `bin-${Math.random().toString(36).slice(2, 8)}`,
    name: trimmedLabel || shapeName,
    cells: singleBin.cells ? singleBin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
    notches: { ...singleBin.notches },
    floorScoopSides: scoopSides,
    quantity: 1,
    color,
    drawerX: slot ? slot.x : null,
    drawerY: slot ? slot.y : null,
    drawerLayer: 0,
  });

  return {
    bin,
    nextCols,
    nextRows,
    nextWidthMm,
    nextDepthMm,
    placed: slot !== null,
    expandedDrawer,
  };
}
