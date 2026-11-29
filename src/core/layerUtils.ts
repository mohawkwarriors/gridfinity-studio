import { GF, computeBinHeights } from './constants';
import { cellKey, getBinCells, getBinOccupiedDrawerCells, isBinInsideDrawer } from './shapeUtils';
import type { BinConfig, CellCoord, DrawerLayer, HeightSystem } from './types';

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
 * - In Trycer mode, only Half-height bins accept a stacked second layer (2x Half = 1x Full).
 * - In Standard 7mm U mode, any stackable bin <= 10U can be stacked on.
 */
export function canBinSupportUpperLayer(bin: BinConfig, heightSystem: HeightSystem): boolean {
  if (!bin.stackable) return false;
  if (heightSystem === 'trycer') {
    return bin.heightPreset === 'half';
  }
  const units = bin.useCustomU
    ? Math.max(2, Math.min(12, Math.round(bin.customU)))
    : bin.heightPreset === 'full'
      ? GF.STANDARD_FULL_U
      : GF.STANDARD_HALF_U;
  return units <= 10;
}

/**
 * Maps every Layer 1 occupied drawer cell `"x,y"` to its support metadata for Layer 2 placement.
 */
export function getCellSupportMap(
  bins: BinConfig[],
  cols: number,
  rows: number,
  heightSystem: HeightSystem,
): Map<string, CellSupportInfo> {
  const map = new Map<string, CellSupportInfo>();
  for (const bin of bins) {
    if ((bin.drawerLayer ?? 0) !== 0) continue;
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const { totalHeight } = computeBinHeights(bin, heightSystem);
    const canStack = canBinSupportUpperLayer(bin, heightSystem);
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
  heightSystem: HeightSystem,
  ignoreBinId?: string,
  precomputedSupport?: Map<string, CellSupportInfo>,
): { valid: boolean; stackZ: number | null; reason?: 'bounds' | 'overlap' | 'unsupported' | 'uneven' } {
  if (cells.length === 0) return { valid: false, stackZ: null, reason: 'bounds' };
  const occupiedL2 = buildLayerOccupiedSet(bins, cols, rows, 1, ignoreBinId);
  const supportMap = precomputedSupport ?? getCellSupportMap(bins, cols, rows, heightSystem);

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
  heightSystem: HeightSystem,
  ignoreBinId?: string,
  localCells?: CellCoord[],
): { x: number; y: number } | null {
  const occupied = buildLayerOccupiedSet(bins, cols, rows, layer, ignoreBinId);
  const supportMap = layer === 1 ? getCellSupportMap(bins, cols, rows, heightSystem) : null;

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
  heightSystem: HeightSystem,
  baseplateFloorZ: number,
  explodeLayers: boolean,
  precomputedSupport?: Map<string, CellSupportInfo>,
): { z: number; supported: boolean; uneven: boolean } {
  if ((bin.drawerLayer ?? 0) === 0) {
    return { z: baseplateFloorZ, supported: true, uneven: false };
  }

  const supportMap = precomputedSupport ?? getCellSupportMap(bins, cols, rows, heightSystem);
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

  const fallbackStackZ =
    heightSystem === 'trycer'
      ? GF.TRYCER_HALF_TOTAL - GF.STACK_OVERLAP
      : GF.STANDARD_HALF_U * GF.UNIT_Z + GF.LIP_HEIGHT - GF.STACK_OVERLAP;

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
  heightSystem: HeightSystem,
  drawerHeightMm: number | null,
  baseplateFloorZ: number,
): StackValidationIssue[] {
  const issues: StackValidationIssue[] = [];
  const supportMap = getCellSupportMap(bins, cols, rows, heightSystem);
  const supportHint =
    heightSystem === 'trycer'
      ? 'stackable half-height trays underneath'
      : 'stackable bottom-layer trays (<=10U) underneath';

  for (const bin of bins) {
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const { totalHeight } = computeBinHeights(bin, heightSystem);

    if ((bin.drawerLayer ?? 0) === 1) {
      const seated = computeBinDrawerZ(bin, bins, cols, rows, heightSystem, baseplateFloorZ, false, supportMap);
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
