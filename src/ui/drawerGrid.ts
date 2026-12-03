import { GF, resolveBinHeightU } from '../core/constants';
import { getCellSupportMap, type CellSupportInfo } from '../core/layerUtils';
import { cloneCutouts, translateCutouts } from '../core/polygonOps';
import {
  cellKey,
  clampNotchesForBin,
  compactShapeTag,
  describeBinShape,
  fillInteriorHoles,
  getBinCells,
  getBinOccupiedDrawerCells,
  getBinPerimeterRuns,
  isBinInsideDrawer,
  isConnected4,
  isCustomShapeBin,
  keepLargestConnected4,
  normalizeShapeCells,
  pickLabelInscribedRect,
} from '../core/shapeUtils';
import type { BinConfig, CellCoord, DrawerLayer } from '../core/types';
import {
  createPolyominoSvgShell,
  measureBoardGrid,
  populatePolyominoSvg,
  type BoardGridMetrics,
} from './polySvg';

export interface RedrawOverrideResult {
  bins: BinConfig[];
  modifiedBinIds: string[];
  deletedBinIds: string[];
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
  onRedrawBin?: (binId: string, absCells: CellCoord[]) => void;
}

export interface DrawerGridLayerOptions {
  activeLayer?: DrawerLayer;
  allBins?: BinConfig[];
  redrawBinId?: string | null;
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

const AUTO_BIN_NAME_RE = /^\d+×\d+(\s+(Bin|Tray|Storage|Parts|Full|Half))?$/i;
const AUTO_SHAPE_NAME_RE = /^(L|T|U|\+|Custom|[0-9]+u)\b.*\b(Bin|Tray)$/i;

function updateAutoBinName(bin: BinConfig): void {
  const trimmed = bin.name.trim();
  if (AUTO_BIN_NAME_RE.test(trimmed) || AUTO_SHAPE_NAME_RE.test(trimmed)) {
    bin.name = `${describeBinShape(bin)} Tray`;
  }
}

/**
 * Replaces `targetBinId`'s footprint with `newAbsCells` and carves/deletes any
 * overlapping cells from neighboring bins on the same layer.
 */
export function applyRedrawOverride(
  allBins: BinConfig[],
  targetBinId: string,
  newAbsCells: CellCoord[],
  cols: number,
  rows: number,
): RedrawOverrideResult | null {
  const target = allBins.find((b) => b.id === targetBinId);
  if (!target) return null;
  if (newAbsCells.length === 0 || !isConnected4(newAbsCells)) return null;

  for (const [x, y] of newAbsCells) {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return null;
  }

  const cleanNew = normalizeShapeCells(newAbsCells);
  if (cleanNew.gridX > 7 || cleanNew.gridY > 7) return null;

  const targetLayer = target.drawerLayer ?? 0;
  const overrideSet = new Set(newAbsCells.map(([x, y]) => cellKey(x, y)));
  const isTargetCustom = cleanNew.cells.length < cleanNew.gridX * cleanNew.gridY;

  const modifiedBinIds: string[] = [];
  const deletedBinIds: string[] = [];
  const nextBins: BinConfig[] = [];

  for (const b of allBins) {
    if (b.id === targetBinId) {
      let nextCutouts = cloneCutouts(b.cutouts);
      if (nextCutouts && b.drawerX !== null && b.drawerY !== null) {
        const prevCenterX = b.drawerX + b.gridX / 2;
        const prevCenterY = b.drawerY + b.gridY / 2;
        const nextCenterX = cleanNew.minX + cleanNew.gridX / 2;
        const nextCenterY = cleanNew.minY + cleanNew.gridY / 2;
        const dxMm = (prevCenterX - nextCenterX) * GF.PITCH;
        const dyMm = (prevCenterY - nextCenterY) * GF.PITCH;
        nextCutouts = translateCutouts(nextCutouts, dxMm, dyMm);
      }
      const updated: BinConfig = {
        ...b,
        drawerX: cleanNew.minX,
        drawerY: cleanNew.minY,
        gridX: cleanNew.gridX,
        gridY: cleanNew.gridY,
        cells: isTargetCustom ? cleanNew.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
        cutouts: nextCutouts,
        notches: { ...b.notches },
        floorScoopSides: { ...b.floorScoopSides },
      };
      updated.notches = clampNotchesForBin(updated, updated.notches);
      if (updated.labelSegmentKey) {
        const validKeys = new Set(getBinPerimeterRuns(updated).map((r) => r.key));
        if (!validKeys.has(updated.labelSegmentKey)) {
          updated.labelSegmentKey = undefined;
        }
      }
      updateAutoBinName(updated);
      nextBins.push(updated);
      modifiedBinIds.push(updated.id);
      continue;
    }

    if ((b.drawerLayer ?? 0) !== targetLayer || !isBinInsideDrawer(b, cols, rows)) {
      nextBins.push(b);
      continue;
    }

    const origAbs = getBinOccupiedDrawerCells(b);
    const remaining = origAbs.filter(([x, y]) => !overrideSet.has(cellKey(x, y)));

    if (remaining.length === origAbs.length) {
      nextBins.push(b);
      continue;
    }

    // Protect neighboring custom-cutout bins from being silently carved by redraw overrides
    if (b.cutouts && b.cutouts.length > 0) {
      return null;
    }

    if (remaining.length === 0) {
      deletedBinIds.push(b.id);
      continue;
    }

    const kept = isConnected4(remaining) ? remaining : keepLargestConnected4(remaining);
    const norm = normalizeShapeCells(kept);
    const isCustom = norm.cells.length < norm.gridX * norm.gridY;
    const updated: BinConfig = {
      ...b,
      drawerX: norm.minX,
      drawerY: norm.minY,
      gridX: norm.gridX,
      gridY: norm.gridY,
      cells: isCustom ? norm.cells : undefined,
      cutouts: cloneCutouts(b.cutouts),
      notches: { ...b.notches },
      floorScoopSides: { ...b.floorScoopSides },
    };
    updated.notches = clampNotchesForBin(updated, updated.notches);
    if (updated.labelSegmentKey) {
      const validKeys = new Set(getBinPerimeterRuns(updated).map((r) => r.key));
      if (!validKeys.has(updated.labelSegmentKey)) {
        updated.labelSegmentKey = undefined;
      }
    }
    updateAutoBinName(updated);
    nextBins.push(updated);
    modifiedBinIds.push(updated.id);
  }

  return { bins: nextBins, modifiedBinIds, deletedBinIds };
}

const boardResizeObservers = new WeakMap<HTMLElement, ResizeObserver>();

/**
 * Renders an interactive 2D Gridfinity drawer layout supporting 2-layer stacked planning,
 * click-and-drag freeform polyomino painting (L/T/U/Z/+), drag-to-redraw with neighbor overriding,
 * and uniform bin labels.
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
  boardResizeObservers.get(container)?.disconnect();
  boardResizeObservers.delete(container);
  container.innerHTML = '';

  const activeLayer: DrawerLayer = layerOpts.activeLayer ?? 0;
  const allBins = layerOpts.allBins ?? bins;
  const layerBins = allBins.filter((b) => (b.drawerLayer ?? 0) === activeLayer);
  const belowBins = activeLayer > 0 ? allBins.filter((b) => (b.drawerLayer ?? 0) === activeLayer - 1) : [];
  const aboveBins = allBins.filter((b) => (b.drawerLayer ?? 0) === activeLayer + 1);
  const redrawModeBin = layerOpts.redrawBinId
    ? layerBins.find((b) => b.id === layerOpts.redrawBinId) ?? null
    : null;

  const supportMap: Map<string, CellSupportInfo> | null =
    activeLayer > 0 ? getCellSupportMap(allBins, cols, rows, activeLayer) : null;
  const aboveOccupiedSet = buildOccupiedSet(aboveBins, cols, rows);

  const isDense = cols > 8 || rows > 6;
  const padPx = isDense ? 4 : 5;
  const gapPx = isDense ? 2 : 3;

  const board = document.createElement('div');
  board.className = isDense ? 'drawer-board dense' : 'drawer-board';
  if (activeLayer > 0) board.classList.add('layer-top-mode');
  if (redrawModeBin) board.classList.add('redraw-mode');
  board.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  board.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  board.style.aspectRatio = `${cols} / ${rows}`;

  const occupiedSet = buildOccupiedSet(layerBins, cols, rows);
  const coveredSet = buildOccupiedSet(layerBins, cols, rows, redrawModeBin?.id, activeLayer);

  const polyRenderers: Array<(metrics: BoardGridMetrics) => void> = [];
  const getMetrics = (): BoardGridMetrics => measureBoardGrid(board, cols, rows, padPx, gapPx);

  const isCellsValidForActiveLayer = (
    cells: CellCoord[],
    allowNeighborOverride = false,
    ignoreBinId?: string,
  ): boolean => {
    if (cells.length === 0) return false;
    for (const [x, y] of cells) {
      if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    }
    if (!allowNeighborOverride && !isDrawerCellsFree(layerBins, cols, rows, cells, ignoreBinId, activeLayer)) {
      return false;
    }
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

  // Drag-to-paint and drag-to-redraw state
  let isDrawing = false;
  let redrawPending: { bin: BinConfig; startCell: { x: number; y: number }; pointerId: number } | null = null;
  let isRedrawing = false;
  let redrawTargetBin: BinConfig | null = null;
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
    board
      .querySelectorAll('.is-resizing, .will-override')
      .forEach((el) => el.classList.remove('is-resizing', 'will-override'));
    board.classList.remove('resizing-active');
  };

  const pointerToCell = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = board.getBoundingClientRect();
    const innerW = Math.max(1, rect.width - padPx * 2);
    const innerH = Math.max(1, rect.height - padPx * 2);
    const relX = Math.max(0, Math.min(0.9999, (clientX - rect.left - padPx) / innerW));
    const relY = Math.max(0, Math.min(0.9999, (clientY - rect.top - padPx) / innerH));
    const x = Math.floor(relX * cols);
    const visualRow = Math.floor(relY * rows);
    const y = rows - 1 - visualRow;
    return { x, y };
  };

  const renderCellsPreview = (rawCells: CellCoord[], dimBinId?: string) => {
    clearPreviewNodes();
    if (rawCells.length === 0) return;

    const previewSet = new Set(rawCells.map(([x, y]) => cellKey(x, y)));

    if (dimBinId) {
      board.classList.add('resizing-active');
      const affectedIds = new Set<string>();
      for (const other of layerBins) {
        if (other.id === dimBinId || !isBinInsideDrawer(other, cols, rows)) continue;
        if (getBinOccupiedDrawerCells(other).some(([gx, gy]) => previewSet.has(cellKey(gx, gy)))) {
          affectedIds.add(other.id);
        }
      }
      board.querySelectorAll<Element>('[data-bin-id]').forEach((el) => {
        const id = el.getAttribute('data-bin-id');
        if (!id) return;
        if (id === dimBinId) el.classList.add('is-resizing');
        else if (affectedIds.has(id)) el.classList.add('will-override');
      });
    }

    const norm = normalizeShapeCells(rawCells);
    const isCustom = norm.cells.length < norm.gridX * norm.gridY;
    const previewLabel = describeBinShape({
      gridX: norm.gridX,
      gridY: norm.gridY,
      cells: isCustom ? norm.cells : undefined,
    });
    const previewRect = pickLabelInscribedRect(norm.cells);

    const previewWrap = document.createElement('div');
    previewWrap.className = 'drawer-drag-poly';
    previewWrap.style.gridColumn = `${norm.minX + 1} / span ${norm.gridX}`;
    previewWrap.style.gridRow = `${rows - (norm.minY + norm.gridY) + 1} / span ${norm.gridY}`;
    const previewSvg = createPolyominoSvgShell('is-preview');
    populatePolyominoSvg(previewSvg, {
      localCells: norm.cells,
      gridX: norm.gridX,
      gridY: norm.gridY,
      metrics: getMetrics(),
      variant: 'preview',
    });
    previewWrap.appendChild(previewSvg);
    board.appendChild(previewWrap);
    previewNodes.push(previewWrap);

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
    if ((!isDrawing && !isRedrawing) || strokeCells.length === 0) {
      clearPreviewNodes();
      return;
    }
    const filled = fillInteriorHoles(strokeCells);
    const previewCells = isRedrawing
      ? (isCellsValidForActiveLayer(filled, true) ? filled : strokeCells)
      : filled;
    renderCellsPreview(previewCells, redrawTargetBin?.id);
  };

  const canAppendCell = (x: number, y: number, allowOverride: boolean): boolean => {
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    const k = cellKey(x, y);
    if (!allowOverride && occupiedSet.has(k)) return false;
    if (strokeSet.has(k)) return true;

    if (activeLayer > 0 && supportMap) {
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
    redrawPending = null;
    isRedrawing = false;
    redrawTargetBin = null;
    activePointerId = null;
    strokeCells = [];
    strokeSet.clear();
    strokeAnchorZ = null;
    lastPaintCell = null;
    clearPreviewNodes();
  };

  const finishDrag = () => {
    if (isRedrawing) {
      const targetBin = redrawTargetBin;
      const raw = strokeCells.slice();
      cancelDrag();
      if (!targetBin || raw.length === 0 || !callbacks.onRedrawBin) return;
      suppressNextClick = true;

      const filled = fillInteriorHoles(raw);
      const useCells = isCellsValidForActiveLayer(filled, true) ? filled : raw;
      if (!isCellsValidForActiveLayer(useCells, true)) return;

      const norm = normalizeShapeCells(useCells);
      if (norm.gridX > 7 || norm.gridY > 7) return;
      callbacks.onRedrawBin(targetBin.id, useCells);
      return;
    }

    if (redrawPending) {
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
      const k = cellKey(x, y);
      if (coveredSet.has(k)) cell.classList.add('is-covered');
      if (activeLayer > 0 && supportMap) {
        const sup = supportMap.get(k);
        if (sup && sup.canStack) {
          cell.classList.add('stackable-support');
          cell.title = `Stackable Layer ${activeLayer} support — drag to draw a Layer ${activeLayer + 1} tray`;
        } else {
          cell.classList.add('blocked-support');
          cell.title = sup
            ? `Blocked — Layer ${activeLayer} tray below is too tall or non-stackable`
            : `No Layer ${activeLayer} tray underneath`;
        }
      }
      cell.dataset.x = String(x);
      cell.dataset.y = String(y);
      cell.style.gridColumn = String(x + 1);
      cell.style.gridRow = String(visualRow + 1);
      board.appendChild(cell);
    }
  }

  // On upper layers, render muted ghost silhouettes of the layer directly beneath for spatial orientation
  if (activeLayer > 0) {
    for (const b of belowBins) {
      if (!isBinInsideDrawer(b, cols, rows)) continue;
      const dx = b.drawerX!;
      const dy = b.drawerY!;
      const sup = supportMap?.get(cellKey(dx + getBinCells(b)[0][0], dy + getBinCells(b)[0][1]));
      const stackable = Boolean(sup?.canStack);
      for (const [cx, cy] of getBinCells(b)) {
        const gx = dx + cx;
        const gy = dy + cy;
        const ghost = document.createElement('div');
        ghost.className = stackable ? 'drawer-underlay-cell stackable' : 'drawer-underlay-cell blocked';
        if (coveredSet.has(cellKey(gx, gy))) ghost.classList.add('is-covered');
        ghost.style.gridColumn = String(gx + 1);
        ghost.style.gridRow = String(rows - gy);
        ghost.style.setProperty('--underlay-color', b.color);
        board.appendChild(ghost);
      }
    }
  }

  board.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    suppressNextClick = false;
    const targetEl = e.target as Element;
    const startCell = pointerToCell(e.clientX, e.clientY);
    const k = cellKey(startCell.x, startCell.y);

    // 1. Explicit Redraw Mode (triggered from Redraw button): click/drag anywhere to redraw redrawModeBin
    if (redrawModeBin && callbacks.onRedrawBin) {
      if (activeLayer > 0 && supportMap) {
        const sup = supportMap.get(k);
        if (!sup || !sup.canStack) return;
        strokeAnchorZ = sup.stackZ;
      } else {
        strokeAnchorZ = null;
      }

      e.preventDefault();
      e.stopPropagation();
      activePointerId = e.pointerId;
      try {
        board.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointers
      }

      isRedrawing = true;
      redrawTargetBin = redrawModeBin;
      strokeCells = [[startCell.x, startCell.y]];
      strokeSet = new Set([k]);
      lastPaintCell = startCell;
      renderStrokePreview();
      return;
    }

    // 2. Dragging directly from any placed bin on the active layer redraws it (single click still selects)
    const binEl = targetEl.closest('.drawer-bin-tile, .drawer-poly-hit');
    if (binEl) {
      const binId = binEl.getAttribute('data-bin-id');
      if (binId && callbacks.onRedrawBin) {
        const targetBin = layerBins.find((b) => b.id === binId);
        if (targetBin && isBinInsideDrawer(targetBin, cols, rows)) {
          redrawPending = {
            bin: targetBin,
            startCell,
            pointerId: e.pointerId,
          };
          activePointerId = e.pointerId;
        }
      }
      return;
    }

    // 3. Draw a brand new bin starting on an empty cell
    if (occupiedSet.has(k)) return;
    if (activeLayer > 0 && supportMap) {
      const sup = supportMap.get(k);
      if (!sup || !sup.canStack) return;
      strokeAnchorZ = sup.stackZ;
    } else {
      strokeAnchorZ = null;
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

    if (redrawPending) {
      const cell = pointerToCell(e.clientX, e.clientY);
      if (cell.x === redrawPending.startCell.x && cell.y === redrawPending.startCell.y) {
        return;
      }
      const b = redrawPending.bin;
      const startCell = redrawPending.startCell;
      const startKey = cellKey(startCell.x, startCell.y);
      redrawPending = null;

      if (activeLayer > 0 && supportMap) {
        const sup = supportMap.get(startKey);
        if (!sup || !sup.canStack) {
          cancelDrag();
          return;
        }
        strokeAnchorZ = sup.stackZ;
      } else {
        strokeAnchorZ = null;
      }

      isRedrawing = true;
      redrawTargetBin = b;
      strokeCells = [[startCell.x, startCell.y]];
      strokeSet = new Set([startKey]);
      lastPaintCell = startCell;

      try {
        board.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointers
      }

      const initSteps = orthogonalSteps(startCell.x, startCell.y, cell.x, cell.y);
      for (const [sx, sy] of initSteps) {
        const sk = cellKey(sx, sy);
        if (strokeSet.has(sk)) {
          lastPaintCell = { x: sx, y: sy };
          continue;
        }
        if (canAppendCell(sx, sy, true)) {
          strokeCells.push([sx, sy]);
          strokeSet.add(sk);
          lastPaintCell = { x: sx, y: sy };
        } else {
          break;
        }
      }
      renderStrokePreview();
      return;
    }

    if (!isDrawing && !isRedrawing) return;
    if (!lastPaintCell) return;
    const cell = pointerToCell(e.clientX, e.clientY);
    if (cell.x === lastPaintCell.x && cell.y === lastPaintCell.y) return;

    const allowOverride = isRedrawing;
    const steps = orthogonalSteps(lastPaintCell.x, lastPaintCell.y, cell.x, cell.y);
    let changed = false;
    for (const [sx, sy] of steps) {
      const k = cellKey(sx, sy);
      if (strokeSet.has(k)) {
        lastPaintCell = { x: sx, y: sy };
        continue;
      }
      if (canAppendCell(sx, sy, allowOverride)) {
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
    if (!isDrawing && !isRedrawing && !redrawPending) return;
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
      aboveOccupiedSet.size > 0 &&
      getBinOccupiedDrawerCells(bin).some(([gx, gy]) => aboveOccupiedSet.has(cellKey(gx, gy)));

    const cleanLabel = (bin.labelText ?? '').trim();
    const safeLabelHtml = cleanLabel
      ? `<span class="tile-label" data-tile-label="${escapeHtml(bin.id)}">${escapeHtml(cleanLabel)}</span>`
      : `<span class="tile-label" data-tile-label="${escapeHtml(bin.id)}" style="display:none"></span>`;

    const effNotches = clampNotchesForBin(bin, bin.notches);
    const isSelected = bin.id === selectedBinId;
    const isRedrawTarget = Boolean(redrawModeBin && redrawModeBin.id === bin.id);

    if (!isCustomShapeBin(bin)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'drawer-bin-tile';
      item.dataset.binId = bin.id;
      if (isSelected) item.classList.add('selected');
      if (isRedrawTarget) item.classList.add('redraw-target');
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
      const labelRect = pickLabelInscribedRect(localCells);
      const shapeTag = compactShapeTag(bin);
      const titleText = `${cleanLabel ? `${cleanLabel} · ` : ''}${describeBinShape(bin)} · ${hTag}`;

      const polyWrap = document.createElement('div');
      polyWrap.className = 'drawer-poly-bin';
      polyWrap.dataset.binId = bin.id;
      if (isSelected) polyWrap.classList.add('selected');
      if (isRedrawTarget) polyWrap.classList.add('redraw-target');
      polyWrap.style.gridColumn = `${dx + 1} / span ${bin.gridX}`;
      polyWrap.style.gridRow = `${rows - (dy + bin.gridY) + 1} / span ${bin.gridY}`;
      polyWrap.style.setProperty('--tile-color', bin.color);

      const svg = createPolyominoSvgShell();
      svg.addEventListener('click', (e) => {
        if (!(e.target as Element).closest('.drawer-poly-hit')) return;
        e.stopPropagation();
        if (suppressNextClick) {
          suppressNextClick = false;
          return;
        }
        callbacks.onSelectBin(bin.id);
      });
      svg.addEventListener('dblclick', (e) => {
        if (!(e.target as Element).closest('.drawer-poly-hit')) return;
        e.stopPropagation();
        callbacks.onEditBin?.(bin.id);
      });
      svg.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          callbacks.onSelectBin(bin.id);
        }
      });

      polyWrap.appendChild(svg);
      board.appendChild(polyWrap);

      polyRenderers.push((metrics) => {
        populatePolyominoSvg(svg, {
          localCells,
          gridX: bin.gridX,
          gridY: bin.gridY,
          metrics,
          variant: 'bin',
          selected: isSelected,
          redrawTarget: isRedrawTarget,
          binId: bin.id,
          title: titleText,
          interactive: true,
          effNotches,
        });
      });

      const labelOverlay = document.createElement('div');
      labelOverlay.className = 'shape-label-overlay';
      labelOverlay.dataset.binId = bin.id;
      if (isRedrawTarget) labelOverlay.classList.add('redraw-target');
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
  }

  container.appendChild(board);

  if (polyRenderers.length > 0) {
    const syncAllPolys = () => {
      const m = getMetrics();
      for (const render of polyRenderers) render(m);
    };
    syncAllPolys();

    if (typeof ResizeObserver !== 'undefined') {
      let lastW = 0;
      let lastH = 0;
      const ro = new ResizeObserver(() => {
        const rect = board.getBoundingClientRect();
        if (Math.abs(rect.width - lastW) < 0.5 && Math.abs(rect.height - lastH) < 0.5) return;
        lastW = rect.width;
        lastH = rect.height;
        syncAllPolys();
      });
      ro.observe(board);
      boardResizeObservers.set(container, ro);
    }
  }
}
