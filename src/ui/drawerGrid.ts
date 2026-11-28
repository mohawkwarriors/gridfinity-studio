import {
  cellKey,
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
import type { BinConfig, CellCoord, DrawerDrawTool, HeightSystem } from '../core/types';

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

/**
 * Builds a fast lookup set of all drawer grid cells occupied by placed bins.
 */
function buildOccupiedSet(bins: BinConfig[], cols: number, rows: number, ignoreBinId?: string): Set<string> {
  const occupied = new Set<string>();
  for (const b of bins) {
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
): boolean {
  if (cells.length === 0) return false;
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId);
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
): boolean {
  if (x < 0 || y < 0 || x + w > cols || y + h > rows) return false;
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId);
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
): { x: number; y: number } | null {
  const occupied = buildOccupiedSet(bins, cols, rows, ignoreBinId);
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
 * Renders an interactive 2D Gridfinity drawer layout supporting click-and-drag
 * freeform polyomino painting (L-shapes, T-shapes, U-shapes, etc.) and box drawing.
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
): void {
  container.innerHTML = '';

  const isDense = cols > 8 || rows > 6;
  const board = document.createElement('div');
  board.className = isDense ? 'drawer-board dense' : 'drawer-board';
  board.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  board.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
  board.style.aspectRatio = `${cols} / ${rows}`;

  const occupiedSet = buildOccupiedSet(bins, cols, rows);

  // Drag-to-create state
  let activeMode: DrawerDrawTool | null = null;
  let activePointerId: number | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let dragEnd: { x: number; y: number } | null = null;
  let strokeCells: CellCoord[] = [];
  let strokeSet = new Set<string>();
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

  const renderStrokePreview = () => {
    clearPreviewNodes();
    if (!activeMode) return;

    if (activeMode === 'rect' && dragStart && dragEnd) {
      const x0 = Math.min(dragStart.x, dragEnd.x);
      const y0 = Math.min(dragStart.y, dragEnd.y);
      const w = Math.min(7, Math.abs(dragEnd.x - dragStart.x) + 1);
      const h = Math.min(7, Math.abs(dragEnd.y - dragStart.y) + 1);
      const valid = isDrawerRegionFree(bins, cols, rows, x0, y0, w, h);

      const previewEl = document.createElement('div');
      previewEl.className = valid ? 'drawer-drag-preview' : 'drawer-drag-preview invalid';
      previewEl.style.gridColumn = `${x0 + 1} / span ${w}`;
      previewEl.style.gridRow = `${rows - (y0 + h) + 1} / span ${h}`;
      previewEl.textContent = valid ? `${w}×${h}` : 'Overlap';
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
          el.innerHTML = `<span class="drag-cell-tag">${previewLabel}</span>`;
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

    // Must keep bounding box within 7×7 Gridfinity max bin span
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

    // Must be 4-adjacent to at least one existing stroke cell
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
      const valid = isDrawerRegionFree(bins, cols, rows, x0, y0, w, h);
      cancelDrag();
      if (valid) {
        callbacks.onCreateShapeAt(x0, y0, w, h, undefined);
      }
      return;
    }

    if (activeMode === 'paint' && strokeCells.length > 0) {
      const raw = strokeCells.slice();
      cancelDrag();

      // Fill any enclosed interior holes if all hole cells are free
      const filled = fillInteriorHoles(raw);
      const useCells = isDrawerCellsFree(bins, cols, rows, filled) ? filled : raw;
      if (!isDrawerCellsFree(bins, cols, rows, useCells)) return;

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

  // Base empty cells (row 0 = bottom / South front of drawer, matching 3D +Y North / -Y South)
  for (let visualRow = 0; visualRow < rows; visualRow++) {
    const y = rows - 1 - visualRow;
    for (let x = 0; x < cols; x++) {
      const cell = document.createElement('div');
      cell.className = 'drawer-cell';
      cell.dataset.x = String(x);
      cell.dataset.y = String(y);
      cell.style.gridColumn = String(x + 1);
      cell.style.gridRow = String(visualRow + 1);
      board.appendChild(cell);
    }
  }

  board.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.drawer-bin-tile, .drawer-bin-cell')) return;
    const startCell = pointerToCell(e.clientX, e.clientY);
    if (occupiedSet.has(cellKey(startCell.x, startCell.y))) return;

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
      strokeSet = new Set([cellKey(startCell.x, startCell.y)]);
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

  // Render placed bins (rectangular bins as single tile; custom polyominoes as fused per-cell silhouettes)
  for (const bin of bins) {
    if (!isBinInsideDrawer(bin, cols, rows)) continue;
    const dx = bin.drawerX!;
    const dy = bin.drawerY!;

    const hTag =
      heightSystem === 'trycer'
        ? bin.heightPreset === 'full'
          ? 'F'
          : 'H'
        : `${bin.useCustomU ? bin.customU : bin.heightPreset === 'full' ? 6 : 3}U`;

    if (!isCustomShapeBin(bin)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'drawer-bin-tile';
      item.dataset.binId = bin.id;
      if (bin.id === selectedBinId) item.classList.add('selected');
      item.style.gridColumn = `${dx + 1} / span ${bin.gridX}`;
      item.style.gridRow = `${rows - (dy + bin.gridY) + 1} / span ${bin.gridY}`;
      item.style.setProperty('--tile-color', bin.color);

      const notchHtml = [
        bin.notches.north ? '<span class="tile-notch north"></span>' : '',
        bin.notches.south ? '<span class="tile-notch south"></span>' : '',
        bin.notches.east ? '<span class="tile-notch east"></span>' : '',
        bin.notches.west ? '<span class="tile-notch west"></span>' : '',
      ].join('');

      item.innerHTML = `
        ${notchHtml}
        <span class="tile-size">${bin.gridX}×${bin.gridY}</span>
        <span class="tile-meta">${hTag}${bin.quantity > 1 ? ` · ×${bin.quantity}` : ''}</span>
      `;

      item.addEventListener('click', (e) => {
        e.stopPropagation();
        callbacks.onSelectBin(bin.id);
      });

      board.appendChild(item);
    } else {
      // Custom polyomino (L-shape, T-shape, U-shape, etc.) rendered as seamless fused cell pieces
      // so empty interior-crook cells remain completely unobstructed for drawing interlocking trays!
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
        piece.title = `${describeBinShape(bin)} · ${hTag}`;

        const notchHtml = [
          !hasN && bin.notches.north ? '<span class="tile-notch north"></span>' : '',
          !hasS && bin.notches.south ? '<span class="tile-notch south"></span>' : '',
          !hasE && bin.notches.east ? '<span class="tile-notch east"></span>' : '',
          !hasW && bin.notches.west ? '<span class="tile-notch west"></span>' : '',
        ].join('');

        const isAnchor = cellKey(cx, cy) === anchorKey;
        piece.innerHTML = `
          ${notchHtml}
          ${
            isAnchor
              ? `<span class="tile-size">${shapeTag}</span><span class="tile-meta">${hTag}</span>`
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
