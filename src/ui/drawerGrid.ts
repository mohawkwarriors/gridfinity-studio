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
  isCustomShapeBin,
  normalizeShapeCells,
  pickLabelAnchorCell,
} from '../core/shapeUtils';
import type { BinConfig, CellCoord, DrawerDrawTool, DrawerLayer, HeightSystem } from '../core/types';

export interface DrawerGridCallbacks {
  onSelectBin: (binId: string) => void;
  onCreateShapeAt: (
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

/**
 * Renders an interactive 2D Gridfinity drawer layout supporting 2-layer stacked planning,
 * click-and-drag freeform polyomino painting (L/T/U/Z/+), box drawing, and uniform bin labels.
 */
export function renderDrawerGrid(
  container: HTMLElement,
  cols: number,
  rows: number,
  bins: BinConfig[],
  selectedBinId: string,
  heightSystem: HeightSystem,
  drawTool: DrawerDrawTool,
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
    activeLayer === 1 ? getCellSupportMap(allBins, cols, rows, heightSystem) : null;
  const topOccupiedSet = buildOccupiedSet(topBins, cols, rows);

  const isDense = cols > 8 || rows > 6;
  const board = document.createElement('div');
  board.className = isDense ? 'drawer-board dense' : 'drawer-board';
  if (activeLayer === 1) board.classList.add('layer-top-mode');
  board.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  board.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  board.style.aspectRatio = `${cols} / ${rows}`;

  const occupiedSet = buildOccupiedSet(layerBins, cols, rows);

  const isCellsValidForActiveLayer = (cells: CellCoord[]): boolean => {
    if (!isDrawerCellsFree(layerBins, cols, rows, cells)) return false;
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

  // Drag-to-create state
  let activeMode: DrawerDrawTool | null = null;
  let activePointerId: number | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let dragEnd: { x: number; y: number } | null = null;
  let strokeCells: CellCoord[] = [];
  let strokeSet = new Set<string>();
  let strokeAnchorZ: number | null = null;
  let lastPaintCell: { x: number; y: number } | null = null;
  let previewNodes: HTMLElement[] = [];

  const clearPreviewNodes = () => {
    for (const node of previewNodes) node.remove();
    previewNodes = [];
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

  const buildRectCells = (x0: number, y0: number, w: number, h: number): CellCoord[] => {
    const out: CellCoord[] = [];
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) out.push([x0 + dx, y0 + dy]);
    }
    return out;
  };

  const renderStrokePreview = () => {
    clearPreviewNodes();
    if (!activeMode) return;

    if (activeMode === 'rect' && dragStart && dragEnd) {
      const x0 = Math.min(dragStart.x, dragEnd.x);
      const y0 = Math.min(dragStart.y, dragEnd.y);
      const w = Math.min(7, Math.abs(dragEnd.x - dragStart.x) + 1);
      const h = Math.min(7, Math.abs(dragEnd.y - dragStart.y) + 1);
      const rectCells = buildRectCells(x0, y0, w, h);
      const valid = isCellsValidForActiveLayer(rectCells);

      const previewEl = document.createElement('div');
      previewEl.className = valid ? 'drawer-drag-preview' : 'drawer-drag-preview invalid';
      previewEl.style.gridColumn = `${x0 + 1} / span ${w}`;
      previewEl.style.gridRow = `${rows - (y0 + h) + 1} / span ${h}`;
      previewEl.textContent = valid ? `${w}×${h}` : activeLayer === 1 ? 'Need L1 Half' : 'Overlap';
      board.appendChild(previewEl);
      previewNodes.push(previewEl);
      return;
    }

    if (activeMode === 'paint' && strokeCells.length > 0) {
      const norm = normalizeShapeCells(strokeCells);
      const isCustom = norm.cells.length < norm.gridX * norm.gridY;
      const previewLabel = describeBinShape({
        gridX: norm.gridX,
        gridY: norm.gridY,
        cells: isCustom ? norm.cells : undefined,
      });
      const anchorLocal = pickLabelAnchorCell(norm.cells);
      const anchorAbsKey = cellKey(norm.minX + anchorLocal[0], norm.minY + anchorLocal[1]);

      for (const [cx, cy] of strokeCells) {
        const el = document.createElement('div');
        el.className = 'drawer-drag-cell';
        if (strokeSet.has(cellKey(cx, cy + 1))) el.classList.add('join-n');
        if (strokeSet.has(cellKey(cx, cy - 1))) el.classList.add('join-s');
        if (strokeSet.has(cellKey(cx + 1, cy))) el.classList.add('join-e');
        if (strokeSet.has(cellKey(cx - 1, cy))) el.classList.add('join-w');
        el.style.gridColumn = String(cx + 1);
        el.style.gridRow = String(rows - cy);
        if (cellKey(cx, cy) === anchorAbsKey) {
          const span = document.createElement('span');
          span.className = 'drag-cell-tag';
          span.textContent = previewLabel;
          el.appendChild(span);
        }
        board.appendChild(el);
        previewNodes.push(el);
      }
    }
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

  const cancelDrag = () => {
    activeMode = null;
    activePointerId = null;
    dragStart = null;
    dragEnd = null;
    strokeCells = [];
    strokeSet.clear();
    strokeAnchorZ = null;
    lastPaintCell = null;
    clearPreviewNodes();
  };

  const finishDrag = () => {
    if (!activeMode) {
      cancelDrag();
      return;
    }

    if (activeMode === 'rect' && dragStart && dragEnd) {
      const x0 = Math.min(dragStart.x, dragEnd.x);
      const y0 = Math.min(dragStart.y, dragEnd.y);
      const w = Math.min(7, Math.abs(dragEnd.x - dragStart.x) + 1);
      const h = Math.min(7, Math.abs(dragEnd.y - dragStart.y) + 1);
      const valid = isCellsValidForActiveLayer(buildRectCells(x0, y0, w, h));
      cancelDrag();
      if (valid) {
        callbacks.onCreateShapeAt(x0, y0, w, h, undefined);
      }
      return;
    }

    if (activeMode === 'paint' && strokeCells.length > 0) {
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
      return;
    }

    cancelDrag();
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
    if ((e.target as HTMLElement).closest('.drawer-bin-tile, .drawer-bin-cell')) return;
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

    activeMode = e.shiftKey ? 'rect' : drawTool;
    dragStart = startCell;
    dragEnd = startCell;

    if (activeMode === 'paint') {
      strokeCells = [[startCell.x, startCell.y]];
      strokeSet = new Set([k]);
      lastPaintCell = startCell;
    }
    renderStrokePreview();
  });

  board.addEventListener('pointermove', (e) => {
    if (!activeMode || (activePointerId !== null && e.pointerId !== activePointerId)) return;
    const cell = pointerToCell(e.clientX, e.clientY);

    if (activeMode === 'rect') {
      if (!dragEnd || dragEnd.x !== cell.x || dragEnd.y !== cell.y) {
        dragEnd = cell;
        renderStrokePreview();
      }
      return;
    }

    if (activeMode === 'paint' && lastPaintCell) {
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
    }
  });

  board.addEventListener('pointerup', (e) => {
    if (!activeMode || (activePointerId !== null && e.pointerId !== activePointerId)) return;
    finishDrag();
  });

  board.addEventListener('pointercancel', cancelDrag);

  // Render placed bins for activeLayer
  for (const bin of layerBins) {
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const dx = bin.drawerX!;
    const dy = bin.drawerY!;

    const hTag =
      heightSystem === 'trycer'
        ? bin.heightPreset === 'full'
          ? 'F'
          : 'H'
        : `${bin.useCustomU ? bin.customU : bin.heightPreset === 'full' ? 6 : 3}U`;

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
        callbacks.onSelectBin(bin.id);
      });

      board.appendChild(item);
    } else {
      const localCells = getBinCells(bin);
      const localSet = new Set(localCells.map(([cx, cy]) => cellKey(cx, cy)));
      const anchor = pickLabelAnchorCell(localCells);
      const anchorKey = cellKey(anchor[0], anchor[1]);
      const shapeTag = compactShapeTag(bin);
      const groupButtons: HTMLButtonElement[] = [];

      for (const [cx, cy] of localCells) {
        const hasN = localSet.has(cellKey(cx, cy + 1));
        const hasS = localSet.has(cellKey(cx, cy - 1));
        const hasE = localSet.has(cellKey(cx + 1, cy));
        const hasW = localSet.has(cellKey(cx - 1, cy));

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
          !hasN && effNotches.north ? '<span class="tile-notch north"></span>' : '',
          !hasS && effNotches.south ? '<span class="tile-notch south"></span>' : '',
          !hasE && effNotches.east ? '<span class="tile-notch east"></span>' : '',
          !hasW && effNotches.west ? '<span class="tile-notch west"></span>' : '',
        ].join('');

        const isAnchor = cellKey(cx, cy) === anchorKey;
        piece.innerHTML = `
          ${notchHtml}
          ${isAnchor && hasUpperOverlay ? '<span class="tile-l2-pip" title="Has Layer 2 tray stacked above">L2</span>' : ''}
          ${
            isAnchor
              ? `${safeLabelHtml}<span class="tile-size">${shapeTag}</span><span class="tile-meta">${hTag}</span>`
              : ''
          }
        `;

        piece.addEventListener('click', (e) => {
          e.stopPropagation();
          callbacks.onSelectBin(bin.id);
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
    }
  }

  container.appendChild(board);
}
