import { resolveBinHeightU } from '../core/constants';
import { getCellSupportMap, type CellSupportInfo } from '../core/layerUtils';
import {
  cellKey,
  clampNotchesForBin,
  compactShapeTag,
  describeBinShape,
  fillInteriorHoles,
  getBinCells,
  getBinOccupiedDrawerCells,
  isBinInsideDrawer,
  isConnected4,
  isCustomShapeBin,
  normalizeShapeCells,
  pickLabelInscribedRect,
} from '../core/shapeUtils';
import type { BinConfig, CellCoord, DrawerLayer } from '../core/types';

export type ResizeHandle = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

export interface GridBox {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

export interface ResizedBinResult {
  drawerX: number;
  drawerY: number;
  gridX: number;
  gridY: number;
  cells?: CellCoord[];
  absCells: CellCoord[];
}

export interface DrawerGridCallbacks {
  onSelectBin: (binId: string) => void;
  onEditBin?: (binId: string) => void;
  onCreateShapeAt: (
    x: number,
    y: number,
    w: number,
    h: number,
    cells?: CellCoord[],
  ) => void;
  onResizeBin?: (
    binId: string,
    x: number,
    y: number,
    w: number,
    h: number,
    cells?: CellCoord[],
  ) => void;
}

export interface DrawerGridLayerOptions {
  activeLayer?: DrawerLayer;
  allBins?: BinConfig[];
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Builds a fast lookup set of all drawer grid cells occupied by placed bins (optionally filtered by layer).
 */
function buildOccupiedSet(
  bins: BinConfig[],
  cols: number,
  rows: number,
  ignoreBinId?: string,
  layer?: DrawerLayer,
): Set<string> {
  const occupied = new Set<string>();
  for (const b of bins) {
    if (layer !== undefined && (b.drawerLayer ?? 0) !== layer) continue;
    if (b.id === ignoreBinId) continue;
    if (!isBinInsideDrawer(b, cols, rows)) continue;
    for (const [gx, gy] of getBinOccupiedDrawerCells(b)) {
      occupied.add(cellKey(gx, gy));
    }
  }
  return occupied;
}

/**
 * Checks whether every drawer coordinate in `cells` is in bounds and unoccupied.
 */
export function isDrawerCellsFree(
  bins: BinConfig[],
  cols: number,
  rows: number,
  cells: CellCoord[],
  ignoreBinId?: string,
  layer?: DrawerLayer,
): boolean {
  if (cells.length === 0) return false;
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId, layer);
  for (const [x, y] of cells) {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    if (occupied.has(cellKey(x, y))) return false;
  }
  return true;
}

/**
 * Checks whether a rectangle (x, y, w, h) overlaps any placed bin cell in the drawer.
 */
export function isDrawerRegionFree(
  bins: BinConfig[],
  cols: number,
  rows: number,
  x: number,
  y: number,
  w: number,
  h: number,
  ignoreBinId?: string,
  layer?: DrawerLayer,
): boolean {
  if (x < 0 || y < 0 || x + w > cols || y + h > rows) return false;
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId, layer);
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      if (occupied.has(cellKey(x + dx, y + dy))) return false;
    }
  }
  return true;
}

/**
 * Finds the first available (x, y) drawer coordinate for a rectangular or custom-shaped bin.
 */
export function findOpenDrawerSlot(
  bins: BinConfig[],
  cols: number,
  rows: number,
  w: number,
  h: number,
  ignoreBinId?: string,
  localCells?: CellCoord[],
  layer?: DrawerLayer,
): { x: number; y: number } | null {
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId, layer);
  for (let y = 0; y <= rows - h; y++) {
    for (let x = 0; x <= cols - w; x++) {
      let fits = true;
      if (localCells && localCells.length > 0) {
        for (const [cx, cy] of localCells) {
          if (occupied.has(cellKey(x + cx, y + cy))) {
            fits = false;
            break;
          }
        }
      } else {
        for (let dy = 0; dy < h && fits; dy++) {
          for (let dx = 0; dx < w; dx++) {
            if (occupied.has(cellKey(x + dx, y + dy))) {
              fits = false;
              break;
            }
          }
        }
      }
      if (fits) return { x, y };
    }
  }
  return null;
}

/**
 * Generates an orthogonal 4-connected step path from (x0, y0) to (x1, y1),
 * preferring the axis with larger remaining delta so fast drags never skip L-corners.
 */
function orthogonalSteps(x0: number, y0: number, x1: number, y1: number): CellCoord[] {
  const steps: CellCoord[] = [];
  let cx = x0;
  let cy = y0;
  while (cx !== x1 || cy !== y1) {
    const dx = x1 - cx;
    const dy = y1 - cy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      cx += Math.sign(dx);
    } else {
      cy += Math.sign(dy);
    }
    steps.push([cx, cy]);
  }
  return steps;
}

function roundSymmetric(val: number): number {
  return val >= 0 ? Math.round(val) : -Math.round(-val);
}

/**
 * Computes the largest valid resized shape when dragging one of a bin's 8 edge/corner handles
 * by `(dxCells, dyCells)` grid units, stepping smoothly up to drawer bounds, 7×7 limits,
 * neighboring bin collisions, and Layer 2 uniform stackable support.
 */
export function computeResizedBinShape(
  bin: BinConfig,
  handle: ResizeHandle,
  dxCells: number,
  dyCells: number,
  layerBins: BinConfig[],
  cols: number,
  rows: number,
  activeLayer: DrawerLayer = 0,
  supportMap: Map<string, CellSupportInfo> | null = null,
): ResizedBinResult | null {
  if (bin.drawerX === null || bin.drawerY === null) return null;

  const origBox: GridBox = {
    left: bin.drawerX,
    right: bin.drawerX + bin.gridX - 1,
    bottom: bin.drawerY,
    top: bin.drawerY + bin.gridY - 1,
  };

  const hasE = handle.includes('e');
  const hasW = handle.includes('w');
  const hasN = handle.includes('n');
  const hasS = handle.includes('s');

  const targetRight = hasE
    ? Math.max(origBox.left, Math.min(cols - 1, origBox.left + 6, origBox.right + dxCells))
    : origBox.right;
  const targetLeft = hasW
    ? Math.min(origBox.right, Math.max(0, origBox.right - 6, origBox.left + dxCells))
    : origBox.left;
  const targetTop = hasN
    ? Math.max(origBox.bottom, Math.min(rows - 1, origBox.bottom + 6, origBox.top + dyCells))
    : origBox.top;
  const targetBottom = hasS
    ? Math.min(origBox.top, Math.max(0, origBox.top - 6, origBox.bottom + dyCells))
    : origBox.bottom;

  const isCustom = isCustomShapeBin(bin);
  const origSet = isCustom
    ? new Set(getBinOccupiedDrawerCells(bin).map(([x, y]) => cellKey(x, y)))
    : null;

  const buildCellsForBox = (box: GridBox): CellCoord[] | null => {
    if (
      box.left < 0 ||
      box.right >= cols ||
      box.bottom < 0 ||
      box.top >= rows ||
      box.left > box.right ||
      box.bottom > box.top
    ) {
      return null;
    }
    if (box.right - box.left + 1 > 7 || box.top - box.bottom + 1 > 7) return null;

    const absCells: CellCoord[] = [];
    for (let y = box.bottom; y <= box.top; y++) {
      for (let x = box.left; x <= box.right; x++) {
        if (!origSet) {
          absCells.push([x, y]);
        } else {
          const sx = Math.max(origBox.left, Math.min(origBox.right, x));
          const sy = Math.max(origBox.bottom, Math.min(origBox.top, y));
          if (origSet.has(cellKey(sx, sy))) {
            absCells.push([x, y]);
          }
        }
      }
    }
    if (absCells.length === 0 || !isConnected4(absCells)) return null;
    return absCells;
  };

  const buildValidResultForBox = (box: GridBox): ResizedBinResult | null => {
    const absCells = buildCellsForBox(box);
    if (!absCells) return null;
    const norm = normalizeShapeCells(absCells);
    if (norm.gridX > 7 || norm.gridY > 7) return null;
    if (!isDrawerCellsFree(layerBins, cols, rows, absCells, bin.id, activeLayer)) return null;
    if (activeLayer === 1 && supportMap) {
      let expectedZ: number | null = null;
      for (const [cx, cy] of absCells) {
        const sup = supportMap.get(cellKey(cx, cy));
        if (!sup || !sup.canStack) return null;
        if (expectedZ === null) expectedZ = sup.stackZ;
        else if (Math.abs(sup.stackZ - expectedZ) > 0.05) return null;
      }
      if (expectedZ === null) return null;
    }
    const resultCustom = norm.cells.length < norm.gridX * norm.gridY;
    return {
      drawerX: norm.minX,
      drawerY: norm.minY,
      gridX: norm.gridX,
      gridY: norm.gridY,
      cells: resultCustom ? norm.cells : undefined,
      absCells,
    };
  };

  const cur: GridBox = { ...origBox };
  let bestValid: ResizedBinResult | null = buildValidResultForBox(cur);
  let xBlocked = false;
  let yBlocked = false;

  while (
    (!xBlocked && (cur.left !== targetLeft || cur.right !== targetRight)) ||
    (!yBlocked && (cur.bottom !== targetBottom || cur.top !== targetTop))
  ) {
    let progressed = false;

    if (!xBlocked && (cur.left !== targetLeft || cur.right !== targetRight)) {
      const nextLeft =
        cur.left !== targetLeft ? cur.left + Math.sign(targetLeft - cur.left) : cur.left;
      const nextRight =
        cur.right !== targetRight ? cur.right + Math.sign(targetRight - cur.right) : cur.right;
      const cand: GridBox = { ...cur, left: nextLeft, right: nextRight };
      const isShrinkX = nextLeft > cur.left || nextRight < cur.right;
      const res = buildValidResultForBox(cand);
      if (res) {
        cur.left = cand.left;
        cur.right = cand.right;
        bestValid = res;
        progressed = true;
      } else if (isShrinkX && cand.left <= cand.right && buildCellsForBox(cand)) {
        cur.left = cand.left;
        cur.right = cand.right;
        progressed = true;
      } else {
        xBlocked = true;
      }
    }

    if (!yBlocked && (cur.bottom !== targetBottom || cur.top !== targetTop)) {
      const nextBottom =
        cur.bottom !== targetBottom ? cur.bottom + Math.sign(targetBottom - cur.bottom) : cur.bottom;
      const nextTop =
        cur.top !== targetTop ? cur.top + Math.sign(targetTop - cur.top) : cur.top;
      const cand: GridBox = { ...cur, bottom: nextBottom, top: nextTop };
      const isShrinkY = nextBottom > cur.bottom || nextTop < cur.top;
      const res = buildValidResultForBox(cand);
      if (res) {
        cur.bottom = cand.bottom;
        cur.top = cand.top;
        bestValid = res;
        progressed = true;
      } else if (isShrinkY && cand.bottom <= cand.top && buildCellsForBox(cand)) {
        cur.bottom = cand.bottom;
        cur.top = cand.top;
        progressed = true;
      } else {
        yBlocked = true;
      }
    }

    if (!progressed) break;
  }

  return bestValid;
}

/**
 * Renders an interactive 2D Gridfinity drawer layout supporting 2-layer stacked planning,
 * click-and-drag freeform polyomino painting (L/T/U/Z/+), in-place bin resizing, and uniform bin labels.
 */
export function renderDrawerGrid(
  container: HTMLElement,
  cols: number,
  rows: number,
  bins: BinConfig[],
  selectedBinId: string,
  callbacks: DrawerGridCallbacks,
  layerOpts: DrawerGridLayerOptions = {},
): void {
  container.innerHTML = '';

  const activeLayer: DrawerLayer = layerOpts.activeLayer ?? 0;
  const allBins = layerOpts.allBins ?? bins;
  const layerBins = allBins.filter((b) => (b.drawerLayer ?? 0) === activeLayer);
  const bottomBins = allBins.filter((b) => (b.drawerLayer ?? 0) === 0);
  const topBins = allBins.filter((b) => (b.drawerLayer ?? 0) === 1);

  const supportMap: Map<string, CellSupportInfo> | null =
    activeLayer === 1 ? getCellSupportMap(allBins, cols, rows) : null;
  const topOccupiedSet = buildOccupiedSet(topBins, cols, rows);

  const isDense = cols > 8 || rows > 6;
  const board = document.createElement('div');
  board.className = isDense ? 'drawer-board dense' : 'drawer-board';
  if (activeLayer === 1) board.classList.add('layer-top-mode');
  board.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  board.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  board.style.aspectRatio = `${cols} / ${rows}`;

  const occupiedSet = buildOccupiedSet(layerBins, cols, rows);

  const isCellsValidForActiveLayer = (cells: CellCoord[], ignoreBinId?: string): boolean => {
    if (!isDrawerCellsFree(layerBins, cols, rows, cells, ignoreBinId, activeLayer)) return false;
    if (activeLayer === 0 || !supportMap) return true;
    let expectedZ: number | null = null;
    for (const [cx, cy] of cells) {
      const sup = supportMap.get(cellKey(cx, cy));
      if (!sup || !sup.canStack) return false;
      if (expectedZ === null) expectedZ = sup.stackZ;
      else if (Math.abs(sup.stackZ - expectedZ) > 0.05) return false;
    }
    return expectedZ !== null;
  };

  // Drag-to-paint, handle-resize, and extend-drag state
  let isDrawing = false;
  let isResizingHandle = false;
  let resizeBin: BinConfig | null = null;
  let resizeHandleKind: ResizeHandle | null = null;
  let resizeStartX = 0;
  let resizeStartY = 0;
  let resizeLastResult: ResizedBinResult | null = null;

  let extendPending: { bin: BinConfig; startCell: { x: number; y: number }; pointerId: number } | null = null;
  let isExtending = false;
  let extendBin: BinConfig | null = null;
  let extendBaseOccupied: Set<string> | null = null;
  let extendAdded = false;
  let suppressNextClick = false;

  let activePointerId: number | null = null;
  let strokeCells: CellCoord[] = [];
  let strokeSet = new Set<string>();
  let strokeAnchorZ: number | null = null;
  let lastPaintCell: { x: number; y: number } | null = null;
  let previewNodes: HTMLElement[] = [];

  const clearPreviewNodes = () => {
    for (const node of previewNodes) node.remove();
    previewNodes = [];
    board.querySelectorAll('.is-resizing').forEach((el) => el.classList.remove('is-resizing'));
    board.classList.remove('resizing-active');
  };

  const pointerToCell = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = board.getBoundingClientRect();
    const pad = isDense ? 4 : 5;
    const innerW = Math.max(1, rect.width - pad * 2);
    const innerH = Math.max(1, rect.height - pad * 2);
    const relX = Math.max(0, Math.min(0.9999, (clientX - rect.left - pad) / innerW));
    const relY = Math.max(0, Math.min(0.9999, (clientY - rect.top - pad) / innerH));
    const x = Math.floor(relX * cols);
    const visualRow = Math.floor(relY * rows);
    const y = rows - 1 - visualRow;
    return { x, y };
  };

  const renderCellsPreview = (rawCells: CellCoord[], dimBinId?: string) => {
    clearPreviewNodes();
    if (rawCells.length === 0) return;

    if (dimBinId) {
      board.classList.add('resizing-active');
      board.querySelectorAll<HTMLElement>('[data-bin-id]').forEach((el) => {
        if (el.dataset.binId === dimBinId) el.classList.add('is-resizing');
      });
    }

    const previewSet = new Set(rawCells.map(([x, y]) => cellKey(x, y)));
    const norm = normalizeShapeCells(rawCells);
    const isCustom = norm.cells.length < norm.gridX * norm.gridY;
    const previewLabel = describeBinShape({
      gridX: norm.gridX,
      gridY: norm.gridY,
      cells: isCustom ? norm.cells : undefined,
    });
    const previewRect = pickLabelInscribedRect(norm.cells);

    for (const [cx, cy] of rawCells) {
      const el = document.createElement('div');
      el.className = 'drawer-drag-cell';
      if (previewSet.has(cellKey(cx, cy + 1))) el.classList.add('join-n');
      if (previewSet.has(cellKey(cx, cy - 1))) el.classList.add('join-s');
      if (previewSet.has(cellKey(cx + 1, cy))) el.classList.add('join-e');
      if (previewSet.has(cellKey(cx - 1, cy))) el.classList.add('join-w');
      el.style.gridColumn = String(cx + 1);
      el.style.gridRow = String(rows - cy);
      board.appendChild(el);
      previewNodes.push(el);
    }

    const previewOverlay = document.createElement('div');
    previewOverlay.className = 'shape-label-overlay is-preview';
    previewOverlay.style.gridColumn = `${norm.minX + previewRect.x + 1} / span ${previewRect.w}`;
    previewOverlay.style.gridRow = `${rows - (norm.minY + previewRect.y + previewRect.h) + 1} / span ${previewRect.h}`;
    const span = document.createElement('span');
    span.className = 'drag-cell-tag';
    span.textContent = previewLabel;
    previewOverlay.appendChild(span);
    board.appendChild(previewOverlay);
    previewNodes.push(previewOverlay);
  };

  const renderStrokePreview = () => {
    if (!isDrawing || strokeCells.length === 0) {
      clearPreviewNodes();
      return;
    }
    const previewCells = fillInteriorHoles(strokeCells);
    renderCellsPreview(previewCells);
  };

  const canAppendPaintCell = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    const k = cellKey(x, y);
    if (occupiedSet.has(k)) return false;
    if (strokeSet.has(k)) return true;

    if (activeLayer === 1 && supportMap) {
      const sup = supportMap.get(k);
      if (!sup || !sup.canStack) return false;
      if (strokeAnchorZ !== null && Math.abs(sup.stackZ - strokeAnchorZ) > 0.05) return false;
    }

    let minX = x;
    let maxX = x;
    let minY = y;
    let maxY = y;
    for (const [sx, sy] of strokeCells) {
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    if (maxX - minX + 1 > 7 || maxY - minY + 1 > 7) return false;

    return (
      strokeSet.has(cellKey(x + 1, y)) ||
      strokeSet.has(cellKey(x - 1, y)) ||
      strokeSet.has(cellKey(x, y + 1)) ||
      strokeSet.has(cellKey(x, y - 1))
    );
  };

  const canAppendExtendCell = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    const k = cellKey(x, y);
    if (extendBaseOccupied && extendBaseOccupied.has(k)) return false;
    if (strokeSet.has(k)) return true;

    if (activeLayer === 1 && supportMap) {
      const sup = supportMap.get(k);
      if (!sup || !sup.canStack) return false;
      if (strokeAnchorZ !== null && Math.abs(sup.stackZ - strokeAnchorZ) > 0.05) return false;
    }

    let minX = x;
    let maxX = x;
    let minY = y;
    let maxY = y;
    for (const [sx, sy] of strokeCells) {
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    if (maxX - minX + 1 > 7 || maxY - minY + 1 > 7) return false;

    return (
      strokeSet.has(cellKey(x + 1, y)) ||
      strokeSet.has(cellKey(x - 1, y)) ||
      strokeSet.has(cellKey(x, y + 1)) ||
      strokeSet.has(cellKey(x, y - 1))
    );
  };

  const cancelDrag = () => {
    isDrawing = false;
    isResizingHandle = false;
    resizeBin = null;
    resizeHandleKind = null;
    resizeLastResult = null;
    extendPending = null;
    isExtending = false;
    extendBin = null;
    extendBaseOccupied = null;
    extendAdded = false;
    activePointerId = null;
    strokeCells = [];
    strokeSet.clear();
    strokeAnchorZ = null;
    lastPaintCell = null;
    clearPreviewNodes();
  };

  const finishDrag = () => {
    if (isResizingHandle) {
      const targetBin = resizeBin;
      const res = resizeLastResult;
      cancelDrag();
      if (targetBin && res && callbacks.onResizeBin) {
        callbacks.onResizeBin(
          targetBin.id,
          res.drawerX,
          res.drawerY,
          res.gridX,
          res.gridY,
          res.cells,
        );
      }
      return;
    }

    if (isExtending) {
      const targetBin = extendBin;
      const didAdd = extendAdded;
      const raw = strokeCells.slice();
      cancelDrag();
      if (!targetBin || !didAdd || !callbacks.onResizeBin) return;
      suppressNextClick = true;

      const filled = fillInteriorHoles(raw);
      const useCells = isCellsValidForActiveLayer(filled, targetBin.id) ? filled : raw;
      if (!isCellsValidForActiveLayer(useCells, targetBin.id)) return;

      const norm = normalizeShapeCells(useCells);
      if (norm.gridX > 7 || norm.gridY > 7) return;
      const isCustom = norm.cells.length < norm.gridX * norm.gridY;
      callbacks.onResizeBin(
        targetBin.id,
        norm.minX,
        norm.minY,
        norm.gridX,
        norm.gridY,
        isCustom ? norm.cells : undefined,
      );
      return;
    }

    if (extendPending) {
      cancelDrag();
      return;
    }

    if (!isDrawing || strokeCells.length === 0) {
      cancelDrag();
      return;
    }

    const raw = strokeCells.slice();
    cancelDrag();

    // Fill interior holes ONLY when every hole cell is also valid on the active layer (including L2 support!)
    const filled = fillInteriorHoles(raw);
    const useCells = isCellsValidForActiveLayer(filled) ? filled : raw;
    if (!isCellsValidForActiveLayer(useCells)) return;

    const norm = normalizeShapeCells(useCells);
    if (norm.gridX > 7 || norm.gridY > 7) return;
    const isCustom = norm.cells.length < norm.gridX * norm.gridY;
    callbacks.onCreateShapeAt(
      norm.minX,
      norm.minY,
      norm.gridX,
      norm.gridY,
      isCustom ? norm.cells : undefined,
    );
  };

  // Base empty cells (row 0 = bottom / South front of drawer)
  for (let visualRow = 0; visualRow < rows; visualRow++) {
    const y = rows - 1 - visualRow;
    for (let x = 0; x < cols; x++) {
      const cell = document.createElement('div');
      cell.className = 'drawer-cell';
      if (activeLayer === 1 && supportMap) {
        const sup = supportMap.get(cellKey(x, y));
        if (sup && sup.canStack) {
          cell.classList.add('stackable-support');
          cell.title = 'Stackable Layer 1 support — drag to draw a Layer 2 tray';
        } else {
          cell.classList.add('blocked-support');
          cell.title = sup
            ? 'Blocked — Layer 1 tray below is Full height or non-stackable'
            : 'No Layer 1 tray underneath';
        }
      }
      cell.dataset.x = String(x);
      cell.dataset.y = String(y);
      cell.style.gridColumn = String(x + 1);
      cell.style.gridRow = String(visualRow + 1);
      board.appendChild(cell);
    }
  }

  // On Layer 2, render muted ghost silhouettes of Layer 1 trays underneath for spatial orientation
  if (activeLayer === 1) {
    for (const b of bottomBins) {
      if (!isBinInsideDrawer(b, cols, rows)) continue;
      const dx = b.drawerX!;
      const dy = b.drawerY!;
      const sup = supportMap?.get(cellKey(dx + getBinCells(b)[0][0], dy + getBinCells(b)[0][1]));
      const stackable = Boolean(sup?.canStack);
      for (const [cx, cy] of getBinCells(b)) {
        const ghost = document.createElement('div');
        ghost.className = stackable ? 'drawer-underlay-cell stackable' : 'drawer-underlay-cell blocked';
        ghost.style.gridColumn = String(dx + cx + 1);
        ghost.style.gridRow = String(rows - (dy + cy));
        ghost.style.setProperty('--underlay-color', b.color);
        board.appendChild(ghost);
      }
    }
  }

  board.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    suppressNextClick = false;
    const targetEl = e.target as HTMLElement;

    // 1. Check resize handles on the selected bin
    const handleEl = targetEl.closest<HTMLElement>('.resize-handle');
    if (handleEl && callbacks.onResizeBin) {
      const binId = handleEl.dataset.binId;
      const handle = handleEl.dataset.resizeHandle as ResizeHandle | undefined;
      const targetBin = layerBins.find((b) => b.id === binId);
      if (targetBin && handle && isBinInsideDrawer(targetBin, cols, rows)) {
        e.preventDefault();
        e.stopPropagation();
        activePointerId = e.pointerId;
        try {
          board.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic events without active pointers
        }
        isResizingHandle = true;
        resizeBin = targetBin;
        resizeHandleKind = handle;
        resizeStartX = e.clientX;
        resizeStartY = e.clientY;
        resizeLastResult = null;
        return;
      }
    }

    // 2. Check dragging out of an already-selected bin to extend it into adjacent empty cells
    const binEl = targetEl.closest<HTMLElement>('.drawer-bin-tile, .drawer-bin-cell');
    if (binEl) {
      const binId = binEl.dataset.binId;
      if (binId && binId === selectedBinId && callbacks.onResizeBin) {
        const targetBin = layerBins.find((b) => b.id === binId);
        if (targetBin && isBinInsideDrawer(targetBin, cols, rows)) {
          extendPending = {
            bin: targetBin,
            startCell: pointerToCell(e.clientX, e.clientY),
            pointerId: e.pointerId,
          };
          activePointerId = e.pointerId;
        }
      }
      return;
    }

    // 3. Draw a new bin starting on an empty cell
    const startCell = pointerToCell(e.clientX, e.clientY);
    const k = cellKey(startCell.x, startCell.y);
    if (occupiedSet.has(k)) return;
    if (activeLayer === 1 && supportMap) {
      const sup = supportMap.get(k);
      if (!sup || !sup.canStack) return;
      strokeAnchorZ = sup.stackZ;
    }

    e.preventDefault();
    activePointerId = e.pointerId;
    try {
      board.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointers
    }

    isDrawing = true;
    strokeCells = [[startCell.x, startCell.y]];
    strokeSet = new Set([k]);
    lastPaintCell = startCell;
    renderStrokePreview();
  });

  board.addEventListener('pointermove', (e) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;

    if (isResizingHandle && resizeBin && resizeHandleKind) {
      const rect = board.getBoundingClientRect();
      const pad = isDense ? 4 : 5;
      const cellW = Math.max(8, (rect.width - pad * 2) / cols);
      const cellH = Math.max(8, (rect.height - pad * 2) / rows);
      const dxCells = roundSymmetric((e.clientX - resizeStartX) / cellW);
      const dyCells = roundSymmetric(-(e.clientY - resizeStartY) / cellH);

      const res = computeResizedBinShape(
        resizeBin,
        resizeHandleKind,
        dxCells,
        dyCells,
        layerBins,
        cols,
        rows,
        activeLayer,
        supportMap,
      );

      if (!res) {
        resizeLastResult = null;
        clearPreviewNodes();
        return;
      }

      const sameAsOrig =
        res.drawerX === resizeBin.drawerX &&
        res.drawerY === resizeBin.drawerY &&
        res.gridX === resizeBin.gridX &&
        res.gridY === resizeBin.gridY &&
        Boolean(res.cells) === isCustomShapeBin(resizeBin) &&
        (!res.cells ||
          JSON.stringify(res.cells) === JSON.stringify(getBinCells(resizeBin)));

      if (sameAsOrig) {
        resizeLastResult = null;
        clearPreviewNodes();
        return;
      }

      resizeLastResult = res;
      renderCellsPreview(res.absCells, resizeBin.id);
      return;
    }

    if (extendPending) {
      const cell = pointerToCell(e.clientX, e.clientY);
      if (cell.x === extendPending.startCell.x && cell.y === extendPending.startCell.y) {
        return;
      }
      const b = extendPending.bin;
      const startCell = extendPending.startCell;
      const origCells = getBinOccupiedDrawerCells(b);
      extendPending = null;
      isExtending = true;
      extendBin = b;
      extendBaseOccupied = buildOccupiedSet(layerBins, cols, rows, b.id, activeLayer);
      extendAdded = false;
      strokeCells = origCells.map(([cx, cy]): CellCoord => [cx, cy]);
      strokeSet = new Set(origCells.map(([cx, cy]) => cellKey(cx, cy)));
      if (activeLayer === 1 && supportMap && origCells.length > 0) {
        const sup = supportMap.get(cellKey(origCells[0][0], origCells[0][1]));
        strokeAnchorZ = sup?.stackZ ?? null;
      } else {
        strokeAnchorZ = null;
      }
      lastPaintCell = startCell;

      try {
        board.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointers
      }

      const initSteps = orthogonalSteps(startCell.x, startCell.y, cell.x, cell.y);
      for (const [sx, sy] of initSteps) {
        const k = cellKey(sx, sy);
        if (strokeSet.has(k)) {
          lastPaintCell = { x: sx, y: sy };
          continue;
        }
        if (canAppendExtendCell(sx, sy)) {
          strokeCells.push([sx, sy]);
          strokeSet.add(k);
          extendAdded = true;
          lastPaintCell = { x: sx, y: sy };
        } else {
          break;
        }
      }
      if (extendAdded) {
        const filled = fillInteriorHoles(strokeCells);
        const useCells = isCellsValidForActiveLayer(filled, b.id) ? filled : strokeCells;
        renderCellsPreview(useCells, b.id);
      }
      return;
    }

    if (isExtending && extendBin) {
      if (!lastPaintCell) return;
      const cell = pointerToCell(e.clientX, e.clientY);
      if (cell.x === lastPaintCell.x && cell.y === lastPaintCell.y) return;

      const steps = orthogonalSteps(lastPaintCell.x, lastPaintCell.y, cell.x, cell.y);
      let changed = false;
      for (const [sx, sy] of steps) {
        const k = cellKey(sx, sy);
        if (strokeSet.has(k)) {
          lastPaintCell = { x: sx, y: sy };
          continue;
        }
        if (canAppendExtendCell(sx, sy)) {
          strokeCells.push([sx, sy]);
          strokeSet.add(k);
          lastPaintCell = { x: sx, y: sy };
          extendAdded = true;
          changed = true;
        } else {
          break;
        }
      }
      if (changed) {
        const filled = fillInteriorHoles(strokeCells);
        const useCells = isCellsValidForActiveLayer(filled, extendBin.id) ? filled : strokeCells;
        renderCellsPreview(useCells, extendBin.id);
      }
      return;
    }

    if (!isDrawing) return;
    if (!lastPaintCell) return;
    const cell = pointerToCell(e.clientX, e.clientY);
    if (cell.x === lastPaintCell.x && cell.y === lastPaintCell.y) return;

    const steps = orthogonalSteps(lastPaintCell.x, lastPaintCell.y, cell.x, cell.y);
    let changed = false;
    for (const [sx, sy] of steps) {
      const k = cellKey(sx, sy);
      if (strokeSet.has(k)) {
        lastPaintCell = { x: sx, y: sy };
        continue;
      }
      if (canAppendPaintCell(sx, sy)) {
        strokeCells.push([sx, sy]);
        strokeSet.add(k);
        lastPaintCell = { x: sx, y: sy };
        changed = true;
      } else {
        break;
      }
    }
    if (changed) {
      renderStrokePreview();
    }
  });

  board.addEventListener('pointerup', (e) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    if (!isDrawing && !isResizingHandle && !isExtending && !extendPending) return;
    finishDrag();
  });

  board.addEventListener('pointercancel', cancelDrag);

  // Render placed bins for activeLayer
  for (const bin of layerBins) {
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const dx = bin.drawerX!;
    const dy = bin.drawerY!;

    const hTag = `${resolveBinHeightU(bin)}U`;

    const hasUpperOverlay =
      activeLayer === 0 &&
      getBinOccupiedDrawerCells(bin).some(([gx, gy]) => topOccupiedSet.has(cellKey(gx, gy)));

    const cleanLabel = (bin.labelText ?? '').trim();
    const safeLabelHtml = cleanLabel
      ? `<span class="tile-label" data-tile-label="${escapeHtml(bin.id)}">${escapeHtml(cleanLabel)}</span>`
      : `<span class="tile-label" data-tile-label="${escapeHtml(bin.id)}" style="display:none"></span>`;

    const effNotches = clampNotchesForBin(bin, bin.notches);

    if (!isCustomShapeBin(bin)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'drawer-bin-tile';
      item.dataset.binId = bin.id;
      if (bin.id === selectedBinId) item.classList.add('selected');
      item.style.gridColumn = `${dx + 1} / span ${bin.gridX}`;
      item.style.gridRow = `${rows - (dy + bin.gridY) + 1} / span ${bin.gridY}`;
      item.style.setProperty('--tile-color', bin.color);
      item.title = `${cleanLabel ? `${cleanLabel} · ` : ''}${bin.gridX}×${bin.gridY} · ${hTag}`;

      const notchHtml = [
        effNotches.north ? '<span class="tile-notch north"></span>' : '',
        effNotches.south ? '<span class="tile-notch south"></span>' : '',
        effNotches.east ? '<span class="tile-notch east"></span>' : '',
        effNotches.west ? '<span class="tile-notch west"></span>' : '',
      ].join('');

      item.innerHTML = `
        ${notchHtml}
        ${hasUpperOverlay ? '<span class="tile-l2-pip" title="Has Layer 2 tray stacked above">L2</span>' : ''}
        ${safeLabelHtml}
        <span class="tile-size">${bin.gridX}×${bin.gridY}</span>
        <span class="tile-meta">${hTag}${bin.quantity > 1 ? ` · ×${bin.quantity}` : ''}</span>
      `;

      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (suppressNextClick) {
          suppressNextClick = false;
          return;
        }
        callbacks.onSelectBin(bin.id);
      });
      item.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        callbacks.onEditBin?.(bin.id);
      });

      board.appendChild(item);
    } else {
      const localCells = getBinCells(bin);
      const localSet = new Set(localCells.map(([cx, cy]) => cellKey(cx, cy)));
      const labelRect = pickLabelInscribedRect(localCells);
      const shapeTag = compactShapeTag(bin);
      const groupButtons: HTMLButtonElement[] = [];

      for (const [cx, cy] of localCells) {
        const hasN = localSet.has(cellKey(cx, cy + 1));
        const hasS = localSet.has(cellKey(cx, cy - 1));
        const hasE = localSet.has(cellKey(cx + 1, cy));
        const hasW = localSet.has(cellKey(cx - 1, cy));

        const longN = !hasN && ((hasW && !localSet.has(cellKey(cx - 1, cy + 1))) || (hasE && !localSet.has(cellKey(cx + 1, cy + 1))));
        const longS = !hasS && ((hasW && !localSet.has(cellKey(cx - 1, cy - 1))) || (hasE && !localSet.has(cellKey(cx + 1, cy - 1))));
        const longE = !hasE && ((hasN && !localSet.has(cellKey(cx + 1, cy + 1))) || (hasS && !localSet.has(cellKey(cx + 1, cy - 1))));
        const longW = !hasW && ((hasN && !localSet.has(cellKey(cx - 1, cy + 1))) || (hasS && !localSet.has(cellKey(cx - 1, cy - 1))));

        const piece = document.createElement('button');
        piece.type = 'button';
        piece.className = 'drawer-bin-cell';
        piece.dataset.binId = bin.id;
        if (bin.id === selectedBinId) piece.classList.add('selected');
        if (hasN) piece.classList.add('join-n');
        if (hasS) piece.classList.add('join-s');
        if (hasE) piece.classList.add('join-e');
        if (hasW) piece.classList.add('join-w');

        piece.style.gridColumn = String(dx + cx + 1);
        piece.style.gridRow = String(rows - (dy + cy));
        piece.style.setProperty('--tile-color', bin.color);
        piece.title = `${cleanLabel ? `${cleanLabel} · ` : ''}${describeBinShape(bin)} · ${hTag}`;

        const notchHtml = [
          longN && effNotches.north ? '<span class="tile-notch north"></span>' : '',
          longS && effNotches.south ? '<span class="tile-notch south"></span>' : '',
          longE && effNotches.east ? '<span class="tile-notch east"></span>' : '',
          longW && effNotches.west ? '<span class="tile-notch west"></span>' : '',
        ].join('');

        piece.innerHTML = notchHtml;

        piece.addEventListener('click', (e) => {
          e.stopPropagation();
          if (suppressNextClick) {
            suppressNextClick = false;
            return;
          }
          callbacks.onSelectBin(bin.id);
        });
        piece.addEventListener('dblclick', (e) => {
          e.stopPropagation();
          callbacks.onEditBin?.(bin.id);
        });
        piece.addEventListener('pointerenter', () => {
          for (const b of groupButtons) b.classList.add('hovered');
        });
        piece.addEventListener('pointerleave', () => {
          for (const b of groupButtons) b.classList.remove('hovered');
        });

        groupButtons.push(piece);
        board.appendChild(piece);
      }

      const labelOverlay = document.createElement('div');
      labelOverlay.className = 'shape-label-overlay';
      labelOverlay.dataset.binId = bin.id;
      labelOverlay.style.gridColumn = `${dx + labelRect.x + 1} / span ${labelRect.w}`;
      labelOverlay.style.gridRow = `${rows - (dy + labelRect.y + labelRect.h) + 1} / span ${labelRect.h}`;
      labelOverlay.innerHTML = `
        ${hasUpperOverlay ? '<span class="tile-l2-pip" title="Has Layer 2 tray stacked above">L2</span>' : ''}
        ${safeLabelHtml}
        <span class="tile-size">${shapeTag}</span>
        <span class="tile-meta">${hTag}${bin.quantity > 1 ? ` ×${bin.quantity}` : ''}</span>
      `;
      board.appendChild(labelOverlay);
    }

    // Render 8-way resize handles around the selected bin's bounding box
    if (bin.id === selectedBinId && callbacks.onResizeBin) {
      const resizeFrame = document.createElement('div');
      resizeFrame.className = 'drawer-resize-frame';
      resizeFrame.dataset.binId = bin.id;
      resizeFrame.style.gridColumn = `${dx + 1} / span ${bin.gridX}`;
      resizeFrame.style.gridRow = `${rows - (dy + bin.gridY) + 1} / span ${bin.gridY}`;

      const handles: Array<{ dir: ResizeHandle; label: string }> = [
        { dir: 'n', label: 'Resize top edge' },
        { dir: 's', label: 'Resize bottom edge' },
        { dir: 'e', label: 'Resize right edge' },
        { dir: 'w', label: 'Resize left edge' },
        { dir: 'nw', label: 'Resize top-left corner' },
        { dir: 'ne', label: 'Resize top-right corner' },
        { dir: 'sw', label: 'Resize bottom-left corner' },
        { dir: 'se', label: 'Resize bottom-right corner' },
      ];
      for (const h of handles) {
        const handleEl = document.createElement('div');
        handleEl.className = `resize-handle handle-${h.dir}`;
        handleEl.dataset.resizeHandle = h.dir;
        handleEl.dataset.binId = bin.id;
        handleEl.title = 'Drag to resize';
        handleEl.setAttribute('aria-label', h.label);
        resizeFrame.appendChild(handleEl);
      }
      board.appendChild(resizeFrame);
    }
  }

  container.appendChild(board);
}
