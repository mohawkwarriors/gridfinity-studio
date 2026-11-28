import {
  cellKey,
  clampNotchesForBin,
  compactShapeTag,
  describeBinShape,
  fillInteriorHoles,
  getBinCells,
  isConnected4,
  normalizeShapeCells,
  pickLabelAnchorCell,
} from '../core/shapeUtils';
import type { BinConfig, CellCoord, DrawerDrawTool } from '../core/types';

export const SINGLE_SHAPE_GRID_SIZE = 7;

export interface SingleShapePreset {
  id: 'L' | 'T' | 'U' | 'plus';
  label: string;
  title: string;
  gridX: number;
  gridY: number;
  cells: CellCoord[];
}

export const SINGLE_SHAPE_PRESETS: SingleShapePreset[] = [
  {
    id: 'L',
    label: 'L',
    title: 'L-shape (3×2)',
    gridX: 3,
    gridY: 2,
    cells: [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
    ],
  },
  {
    id: 'T',
    label: 'T',
    title: 'T-shape (3×2)',
    gridX: 3,
    gridY: 2,
    cells: [
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
    ],
  },
  {
    id: 'U',
    label: 'U',
    title: 'U-shape (3×2)',
    gridX: 3,
    gridY: 2,
    cells: [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [2, 1],
    ],
  },
  {
    id: 'plus',
    label: '+',
    title: 'Plus shape (3×3)',
    gridX: 3,
    gridY: 3,
    cells: [
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 1],
      [1, 2],
    ],
  },
];

export type SingleCellToggleResult =
  | {
      ok: true;
      action: 'added' | 'removed';
      gridX: number;
      gridY: number;
      cells?: CellCoord[];
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Returns the centered `(offsetX, offsetY)` origin of a bin on the 7×7 Single-Bin canvas.
 */
export function getCenteredSingleOrigin(
  bin: Pick<BinConfig, 'gridX' | 'gridY'>,
  gridSize = SINGLE_SHAPE_GRID_SIZE,
): { ox: number; oy: number } {
  return {
    ox: Math.floor((gridSize - bin.gridX) / 2),
    oy: Math.floor((gridSize - bin.gridY) / 2),
  };
}

/**
 * Pure helper for single-clicking a cell on the Single-Bin shape canvas:
 * - Clicking an occupied cell carves it out (if >= 1 cell remains and stays 4-connected).
 * - Clicking an adjacent empty cell extends the bin (filling any enclosed hole).
 */
export function toggleSingleShapeCell(
  bin: Pick<BinConfig, 'gridX' | 'gridY' | 'cells'>,
  boardX: number,
  boardY: number,
  gridSize = SINGLE_SHAPE_GRID_SIZE,
): SingleCellToggleResult {
  if (boardX < 0 || boardY < 0 || boardX >= gridSize || boardY >= gridSize) {
    return { ok: false, reason: 'Out of 7×7 bounds' };
  }

  const { ox, oy } = getCenteredSingleOrigin(bin, gridSize);
  const absCells: CellCoord[] = getBinCells(bin).map(([cx, cy]) => [ox + cx, oy + cy]);
  const set = new Set(absCells.map(([x, y]) => cellKey(x, y)));
  const targetKey = cellKey(boardX, boardY);

  if (set.has(targetKey)) {
    if (absCells.length <= 1) {
      return { ok: false, reason: 'A bin needs at least 1 grid cell' };
    }
    const nextCells = absCells.filter(([x, y]) => cellKey(x, y) !== targetKey);
    if (!isConnected4(nextCells)) {
      return { ok: false, reason: 'Keep cells connected in one shape — or drag to draw a new shape' };
    }
    const norm = normalizeShapeCells(nextCells);
    const isCustom = norm.cells.length < norm.gridX * norm.gridY;
    return {
      ok: true,
      action: 'removed',
      gridX: norm.gridX,
      gridY: norm.gridY,
      cells: isCustom ? norm.cells : undefined,
    };
  }

  const adjacent =
    set.has(cellKey(boardX + 1, boardY)) ||
    set.has(cellKey(boardX - 1, boardY)) ||
    set.has(cellKey(boardX, boardY + 1)) ||
    set.has(cellKey(boardX, boardY - 1));

  if (!adjacent) {
    return { ok: false, reason: 'Click an adjacent cell to extend, or drag to draw a new shape' };
  }

  const filled = fillInteriorHoles([...absCells, [boardX, boardY]]);
  const norm = normalizeShapeCells(filled);
  if (norm.gridX > 7 || norm.gridY > 7) {
    return { ok: false, reason: 'Maximum bin size is 7×7 units' };
  }
  const isCustom = norm.cells.length < norm.gridX * norm.gridY;
  return {
    ok: true,
    action: 'added',
    gridX: norm.gridX,
    gridY: norm.gridY,
    cells: isCustom ? norm.cells : undefined,
  };
}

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

export interface SingleShapeGridCallbacks {
  onApplyShape: (gridX: number, gridY: number, cells?: CellCoord[], actionLabel?: string) => void;
  onNotice?: (message: string) => void;
}

/**
 * Renders an interactive 7×7 Gridfinity shape canvas for Single-Bin mode supporting:
 * - Click-and-drag freeform polyomino painting (L, T, U, Z, +) in `paint` mode
 * - Single-click cell adding & carving in `paint` mode
 * - Click-and-drag rectangular box sizing (1×1..7×7) in `rect` mode
 */
export function renderSingleShapeGrid(
  container: HTMLElement,
  bin: BinConfig,
  drawTool: DrawerDrawTool,
  callbacks: SingleShapeGridCallbacks,
): void {
  container.innerHTML = '';

  const size = SINGLE_SHAPE_GRID_SIZE;
  const board = document.createElement('div');
  board.className = 'drawer-board dense single-shape-board';
  board.style.gridTemplateColumns = `repeat(${size}, 1fr)`;
  board.style.gridTemplateRows = `repeat(${size}, 1fr)`;
  board.style.aspectRatio = '1 / 1';
  board.setAttribute('role', 'application');
  board.setAttribute('aria-label', 'Single bin 7 by 7 shape drawing grid');

  const { ox, oy } = getCenteredSingleOrigin(bin, size);
  const localCells = getBinCells(bin);
  const absCells: CellCoord[] = localCells.map(([cx, cy]) => [ox + cx, oy + cy]);
  const occupiedSet = new Set(absCells.map(([x, y]) => cellKey(x, y)));
  const effNotches = clampNotchesForBin(bin, bin.notches);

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
    board.classList.remove('drawing-active');
  };

  const pointerToCell = (clientX: number, clientY: number): { x: number; y: number } => {
    const rect = board.getBoundingClientRect();
    const pad = 4;
    const innerW = Math.max(1, rect.width - pad * 2);
    const innerH = Math.max(1, rect.height - pad * 2);
    const relX = Math.max(0, Math.min(0.9999, (clientX - rect.left - pad) / innerW));
    const relY = Math.max(0, Math.min(0.9999, (clientY - rect.top - pad) / innerH));
    const x = Math.floor(relX * size);
    const visualRow = Math.floor(relY * size);
    const y = size - 1 - visualRow;
    return { x, y };
  };

  const renderStrokePreview = () => {
    clearPreviewNodes();
    if (!activeMode) return;

    if (activeMode === 'rect' && dragStart && dragEnd) {
      board.classList.add('drawing-active');
      const x0 = Math.min(dragStart.x, dragEnd.x);
      const y0 = Math.min(dragStart.y, dragEnd.y);
      const w = Math.abs(dragEnd.x - dragStart.x) + 1;
      const h = Math.abs(dragEnd.y - dragStart.y) + 1;

      const previewEl = document.createElement('div');
      previewEl.className = 'drawer-drag-preview';
      previewEl.style.gridColumn = `${x0 + 1} / span ${w}`;
      previewEl.style.gridRow = `${size - (y0 + h) + 1} / span ${h}`;
      previewEl.textContent = `${w}×${h}`;
      board.appendChild(previewEl);
      previewNodes.push(previewEl);
      return;
    }

    if (activeMode === 'paint' && strokeCells.length > 1) {
      board.classList.add('drawing-active');
      const filled = fillInteriorHoles(strokeCells);
      const filledSet = new Set(filled.map(([x, y]) => cellKey(x, y)));
      const norm = normalizeShapeCells(filled);
      const isCustom = norm.cells.length < norm.gridX * norm.gridY;
      const previewLabel = describeBinShape({
        gridX: norm.gridX,
        gridY: norm.gridY,
        cells: isCustom ? norm.cells : undefined,
      });
      const anchorLocal = pickLabelAnchorCell(norm.cells);
      const anchorAbsKey = cellKey(norm.minX + anchorLocal[0], norm.minY + anchorLocal[1]);

      for (const [cx, cy] of filled) {
        const el = document.createElement('div');
        el.className = 'drawer-drag-cell';
        if (filledSet.has(cellKey(cx, cy + 1))) el.classList.add('join-n');
        if (filledSet.has(cellKey(cx, cy - 1))) el.classList.add('join-s');
        if (filledSet.has(cellKey(cx + 1, cy))) el.classList.add('join-e');
        if (filledSet.has(cellKey(cx - 1, cy))) el.classList.add('join-w');
        el.style.gridColumn = String(cx + 1);
        el.style.gridRow = String(size - cy);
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
    const mode = activeMode;
    const start = dragStart;
    const end = dragEnd;
    const painted = strokeCells.slice();
    cancelDrag();

    if (!mode || !start) return;

    if (mode === 'rect' && end) {
      const w = Math.max(1, Math.min(7, Math.abs(end.x - start.x) + 1));
      const h = Math.max(1, Math.min(7, Math.abs(end.y - start.y) + 1));
      callbacks.onApplyShape(w, h, undefined, `Draw ${w}×${h} box`);
      return;
    }

    if (mode === 'paint') {
      // Single click (no multi-cell drag): add adjacent cell or carve occupied cell
      if (painted.length <= 1) {
        const res = toggleSingleShapeCell(bin, start.x, start.y, size);
        if (res.ok) {
          callbacks.onApplyShape(
            res.gridX,
            res.gridY,
            res.cells,
            res.action === 'added' ? 'Extend bin shape' : 'Carve bin shape',
          );
        } else {
          callbacks.onNotice?.(res.reason);
        }
        return;
      }

      const filled = fillInteriorHoles(painted);
      const norm = normalizeShapeCells(filled);
      const isCustom = norm.cells.length < norm.gridX * norm.gridY;
      callbacks.onApplyShape(
        norm.gridX,
        norm.gridY,
        isCustom ? norm.cells : undefined,
        `Draw ${describeBinShape({ gridX: norm.gridX, gridY: norm.gridY, cells: isCustom ? norm.cells : undefined })}`,
      );
    }
  };

  // Background 7×7 grid cells
  for (let visualRow = 0; visualRow < size; visualRow++) {
    const y = size - 1 - visualRow;
    for (let x = 0; x < size; x++) {
      const cellEl = document.createElement('div');
      cellEl.className = 'drawer-cell';
      cellEl.dataset.cellX = String(x);
      cellEl.dataset.cellY = String(y);
      cellEl.style.gridColumn = String(x + 1);
      cellEl.style.gridRow = String(visualRow + 1);
      board.appendChild(cellEl);
    }
  }

  // Render active single bin cells seamlessly joined
  const anchorLocal = pickLabelAnchorCell(localCells);
  const anchorAbsKey = cellKey(ox + anchorLocal[0], oy + anchorLocal[1]);
  const shapeTag = compactShapeTag(bin);

  for (const [ax, ay] of absCells) {
    const hasN = occupiedSet.has(cellKey(ax, ay + 1));
    const hasS = occupiedSet.has(cellKey(ax, ay - 1));
    const hasE = occupiedSet.has(cellKey(ax + 1, ay));
    const hasW = occupiedSet.has(cellKey(ax - 1, ay));

    const piece = document.createElement('div');
    piece.className = 'drawer-bin-cell single-shape-piece selected';
    piece.dataset.cellX = String(ax);
    piece.dataset.cellY = String(ay);
    if (hasN) piece.classList.add('join-n');
    if (hasS) piece.classList.add('join-s');
    if (hasE) piece.classList.add('join-e');
    if (hasW) piece.classList.add('join-w');
    piece.style.gridColumn = String(ax + 1);
    piece.style.gridRow = String(size - ay);
    piece.style.setProperty('--tile-color', bin.color);

    const notchHtml = [
      !hasN && effNotches.north ? '<span class="tile-notch north"></span>' : '',
      !hasS && effNotches.south ? '<span class="tile-notch south"></span>' : '',
      !hasE && effNotches.east ? '<span class="tile-notch east"></span>' : '',
      !hasW && effNotches.west ? '<span class="tile-notch west"></span>' : '',
    ].join('');

    const isAnchor = cellKey(ax, ay) === anchorAbsKey;
    piece.innerHTML = `
      ${notchHtml}
      ${isAnchor ? `<span class="tile-size">${shapeTag}</span>` : ''}
    `;
    board.appendChild(piece);
  }

  board.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const cell = pointerToCell(e.clientX, e.clientY);
    activeMode = drawTool;
    activePointerId = e.pointerId;
    dragStart = cell;
    dragEnd = cell;
    strokeCells = [[cell.x, cell.y]];
    strokeSet = new Set([cellKey(cell.x, cell.y)]);
    lastPaintCell = cell;
    try {
      board.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer events without active capture target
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
        if (sx < 0 || sy < 0 || sx >= size || sy >= size) break;
        const k = cellKey(sx, sy);
        if (!strokeSet.has(k)) {
          strokeCells.push([sx, sy]);
          strokeSet.add(k);
          changed = true;
        }
        lastPaintCell = { x: sx, y: sy };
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

  container.appendChild(board);
}
