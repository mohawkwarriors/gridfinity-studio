import type {
  BaseplateConfig,
  BinConfig,
  CellCoord,
  DrawerLayer,
  HeightSystem,
  LabelStyleConfig,
  ProjectState,
} from './types';

export interface HistorySnapshot {
  heightSystem: HeightSystem;
  drawerCols: number;
  drawerRows: number;
  drawerWidthMm: number;
  drawerDepthMm: number;
  drawerHeightMm: number | null;
  activeLayer: DrawerLayer;
  baseplate: BaseplateConfig;
  labelStyle: LabelStyleConfig;
  selectedBinId: string;
  singleBin: BinConfig;
  bins: BinConfig[];
}

export function cloneBin(bin: BinConfig): BinConfig {
  return {
    ...bin,
    cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
    notches: { ...bin.notches },
    floorScoopSides: { ...bin.floorScoopSides },
  };
}

export function captureHistorySnapshot(state: ProjectState): HistorySnapshot {
  return {
    heightSystem: state.heightSystem,
    drawerCols: state.drawerCols,
    drawerRows: state.drawerRows,
    drawerWidthMm: state.drawerWidthMm,
    drawerDepthMm: state.drawerDepthMm,
    drawerHeightMm: state.drawerHeightMm,
    activeLayer: state.activeLayer,
    baseplate: { ...state.baseplate },
    labelStyle: { ...state.labelStyle },
    selectedBinId: state.selectedBinId,
    singleBin: cloneBin(state.singleBin),
    bins: state.bins.map(cloneBin),
  };
}

export function applyHistorySnapshot(state: ProjectState, snap: HistorySnapshot): void {
  state.heightSystem = snap.heightSystem;
  state.drawerCols = snap.drawerCols;
  state.drawerRows = snap.drawerRows;
  state.drawerWidthMm = snap.drawerWidthMm;
  state.drawerDepthMm = snap.drawerDepthMm;
  state.drawerHeightMm = snap.drawerHeightMm;
  state.activeLayer = snap.activeLayer;
  state.baseplate = { ...snap.baseplate };
  state.labelStyle = { ...snap.labelStyle };
  state.singleBin = cloneBin(snap.singleBin);
  state.bins = snap.bins.map(cloneBin);
  state.selectedBinId = state.bins.some((b) => b.id === snap.selectedBinId)
    ? snap.selectedBinId
    : state.bins[0]?.id ?? snap.selectedBinId;
}

interface HistoryEntry<T> {
  snapshot: T;
  label: string;
  coalesceKey?: string;
  timestamp: number;
}

/**
 * Bounded Undo/Redo history manager with optional coalescing for rapid edits (e.g., text typing).
 */
export class HistoryManager<T> {
  private undoStack: HistoryEntry<T>[] = [];
  private redoStack: HistoryEntry<T>[] = [];
  private maxSize: number;

  constructor(maxSize = 50) {
    this.maxSize = Math.max(1, maxSize);
  }

  /**
   * Records a pre-mutation snapshot. If `coalesceKey` matches the top undo entry
   * within `coalesceWindowMs`, keeps the earlier pre-edit snapshot so Undo reverts
   * the whole burst in one step.
   */
  record(snapshot: T, label: string, coalesceKey?: string, coalesceWindowMs = 1800): void {
    const now = Date.now();
    this.redoStack = [];

    if (coalesceKey && this.undoStack.length > 0) {
      const top = this.undoStack[this.undoStack.length - 1];
      if (top.coalesceKey === coalesceKey && now - top.timestamp <= coalesceWindowMs) {
        top.timestamp = now;
        top.label = label;
        return;
      }
    }

    this.undoStack.push({ snapshot, label, coalesceKey, timestamp: now });
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
    }
  }

  undo(currentSnapshot: T): { snapshot: T; label: string } | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({
      snapshot: currentSnapshot,
      label: entry.label,
      timestamp: Date.now(),
    });
    if (this.redoStack.length > this.maxSize) {
      this.redoStack.shift();
    }
    return { snapshot: entry.snapshot, label: entry.label };
  }

  redo(currentSnapshot: T): { snapshot: T; label: string } | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({
      snapshot: currentSnapshot,
      label: entry.label,
      timestamp: Date.now(),
    });
    if (this.undoStack.length > this.maxSize) {
      this.undoStack.shift();
    }
    return { snapshot: entry.snapshot, label: entry.label };
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  peekUndoLabel(): string | null {
    return this.undoStack.length > 0 ? this.undoStack[this.undoStack.length - 1].label : null;
  }

  peekRedoLabel(): string | null {
    return this.redoStack.length > 0 ? this.redoStack[this.redoStack.length - 1].label : null;
  }

  get undoCount(): number {
    return this.undoStack.length;
  }

  get redoCount(): number {
    return this.redoStack.length;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}
