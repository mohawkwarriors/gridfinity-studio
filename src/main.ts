import './styles/main.css';
import {
  buildProject3mf,
  buildSingleBin3mf,
  splitBinMeshIntoBodyAndLabel,
} from './core/bambu3mfExporter';
import {
  estimateMeshGrams,
  generateBaseplateTileMesh,
  generateSpacerStripMesh,
  planBaseplateTiles,
  planDrawerSpacers,
} from './core/baseplateGenerator';
import {
  BASEPLATE_PREVIEW_COLOR,
  BED_PRESETS,
  BED_PRESET_LIST,
  GF,
  SPACER_PREVIEW_COLOR,
  computeBinHeights,
  computeOuterFootprint,
  createDefaultBin,
  getBaseplateFloorZ,
  pickNextBinColor,
} from './core/constants';
import {
  MAX_DRAWER_CELLS,
  autofillDrawerGrid,
  computeDrawerFit,
  computeMaxBedUnits,
  mmToUnit,
  optimizeDrawerLayout,
  rotateNotchesCW,
  unitToMm,
} from './core/drawerOptimizer';
import { generateBinMesh, mergeMeshes, transformMesh } from './core/geometry';
import {
  HistoryManager,
  applyHistorySnapshot,
  captureHistorySnapshot,
  type HistorySnapshot,
} from './core/history';
import { generateLabelSheetSvg, pickAutoLabelColor } from './core/labelEngine';
import {
  computeBinDrawerZ,
  computeStackValidationIssues,
  findOpenLayerSlot,
  getBinCellsAt,
  getCellSupportMap,
  getLayerBins,
  isLayer2CellsValid,
} from './core/layerUtils';
import { packProjectPartsOntoPlates } from './core/platePacker';
import {
  canHaveSideNotches,
  cellKey,
  clampNotchesForBin,
  describeBinShape,
  getBinCells,
  getBinOccupiedDrawerCells,
  getLabelShelfWall,
  getNotchEligibility,
  isBinInsideDrawer,
  isCustomShapeBin,
  rotateCellsCW,
  rotateLabelSideCW,
  shapeCellsKey,
} from './core/shapeUtils';
import { createInitialState, sanitizeLabelText, sanitizeProjectState } from './core/stateSanitizer';
import { buildBinFilename, meshToBinaryStl, triggerBlobDownload } from './core/stlExporter';
import type {
  AutofillStrategy,
  BaseplateStyle,
  BaseplateTileSpec,
  BedPresetId,
  BinConfig,
  BinMetrics,
  CellCoord,
  DrawerLayer,
  DrawerUnit,
  LabelMode,
  LabelSide,
  LabelWall,
  ProjectPackResult,
  ProjectState,
  SpacerAlignment,
  SpacerStripSpec,
  TriangleMesh,
  WorkflowStep,
} from './core/types';
import { createZipArchive, type ZipEntry } from './core/zipExporter';
import {
  isDrawerCellsFree,
  isDrawerRegionFree,
  renderDrawerGrid,
} from './ui/drawerGrid';
import { ICONS } from './ui/icons';
import { renderSingleShapeGrid } from './ui/singleShapeGrid';
import { Viewport3D, type FloorGridConfig, type SceneMeshItem } from './viewer/viewport3d';

const STORAGE_KEY = 'gridfinity_bin_studio_v1';
const EMPTY_PROJECT_PACK: ProjectPackResult = { plates: [], oversized: [] };

function loadSavedState(): ProjectState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialState();
    return sanitizeProjectState(JSON.parse(raw));
  } catch {
    return createInitialState();
  }
}

function hasAnyNotch(bin: BinConfig): boolean {
  const eff = clampNotchesForBin(bin, bin.notches);
  return eff.north || eff.south || eff.east || eff.west;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function slugifyLabel(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
}

class GridfinityStudioApp {
  private root: HTMLElement;
  private state: ProjectState;
  private viewport: Viewport3D | null = null;
  private history = new HistoryManager<HistorySnapshot>(50);
  private meshCache = new Map<
    string,
    { mesh: TriangleMesh; bodyMesh: TriangleMesh; labelMesh: TriangleMesh | null; metrics: BinMetrics }
  >();
  private baseplateMeshCache = new Map<string, TriangleMesh>();
  private spacerMeshCache = new Map<string, TriangleMesh>();
  private packCacheKey = '';
  private packCacheVal: ProjectPackResult = EMPTY_PROJECT_PACK;
  private toastTimer: number | null = null;
  private labelInputDebounce: number | null = null;
  private lastSceneKey = '';
  private lastUploadSignature = '';

  // Transient UI state (not persisted)
  private advancedOpen = false;
  private scoopAdvancedOpen = false;
  private exportMenuOpen = false;
  private settingsMenuOpen = false;
  private shortcutsOpen = false;
  private autofillMenuOpen = false;
  private focusSelectedBin = false;

  constructor(root: HTMLElement) {
    this.root = root;
    this.state = loadSavedState();
    this.mountShell();
    this.renderUI(true);
  }

  private saveState(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore storage restrictions in sandboxed iframes
    }
  }

  private clearLabelDebounce(): void {
    if (this.labelInputDebounce !== null) {
      window.clearTimeout(this.labelInputDebounce);
      this.labelInputDebounce = null;
    }
  }

  private recordUndo(label: string, coalesceKey?: string): void {
    this.history.record(captureHistorySnapshot(this.state), label, coalesceKey);
  }

  private performUndo(): void {
    this.clearLabelDebounce();
    const res = this.history.undo(captureHistorySnapshot(this.state));
    if (!res) return;
    applyHistorySnapshot(this.state, res.snapshot);
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(`Undid: ${res.label}`);
  }

  private performRedo(): void {
    this.clearLabelDebounce();
    const res = this.history.redo(captureHistorySnapshot(this.state));
    if (!res) return;
    applyHistorySnapshot(this.state, res.snapshot);
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(`Redid: ${res.label}`);
  }

  private getActiveBin(): BinConfig {
    if (this.state.mode === 'single') {
      return this.state.singleBin;
    }
    return this.state.bins.find((b) => b.id === this.state.selectedBinId) ?? this.state.bins[0] ?? this.state.singleBin;
  }

  private clearActiveDrawerLayer(): void {
    const layer = this.state.activeLayer;
    const layerBins = getLayerBins(this.state.bins, layer);
    if (layerBins.length === 0) return;

    this.clearLabelDebounce();
    this.recordUndo(layer === 0 ? 'Clear drawer' : 'Clear Layer 2');
    if (layer === 0) {
      // Clearing bottom layer also removes upper-layer trays that depended on it
      this.state.bins = [];
      this.state.selectedBinId = '';
      this.state.explodeLayers = false;
    } else {
      this.state.bins = getLayerBins(this.state.bins, 0);
      this.state.explodeLayers = false;
      if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
        this.state.selectedBinId = this.state.bins[0]?.id ?? '';
      }
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(layer === 0 ? 'Cleared drawer · Ctrl+Z to undo' : 'Cleared Layer 2 · Ctrl+Z to undo');
  }

  private resetSingleBin(): void {
    this.clearLabelDebounce();
    this.recordUndo('Reset bin');
    this.state.singleBin = createInitialState().singleBin;
    this.saveState();
    this.renderUI(true);
    this.showToast('Reset bin to defaults · Ctrl+Z to undo');
  }

  private resetProjectToDefaults(): void {
    this.clearLabelDebounce();
    this.recordUndo('Reset project');
    const keepMode = this.state.mode;
    const fresh = createInitialState();
    fresh.mode = keepMode;
    this.state = fresh;
    this.focusSelectedBin = false;
    this.packCacheKey = '';
    this.lastUploadSignature = '';
    this.settingsMenuOpen = false;
    this.exportMenuOpen = false;
    this.autofillMenuOpen = false;
    this.saveState();
    this.renderUI(true);
    this.showToast('Reset project to defaults · Ctrl+Z to undo');
  }

  private getDrawerHardware(): {
    tiles: BaseplateTileSpec[];
    spacers: SpacerStripSpec[];
  } {
    if (!this.state.baseplate.enabled) {
      return { tiles: [], spacers: [] };
    }
    const bed = BED_PRESETS[this.state.bedPresetId];
    const floorZ = getBaseplateFloorZ(this.state.baseplate);
    const fit = computeDrawerFit(
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm,
      true,
      floorZ,
    );
    const tiles = planBaseplateTiles(fit.cols, fit.rows, bed);
    const spacers = this.state.baseplate.includeSpacers
      ? planDrawerSpacers(fit, bed, this.state.baseplate.spacerAlignment, this.state.baseplate.style)
      : [];
    return { tiles, spacers };
  }

  private getProjectPackResult(): ProjectPackResult {
    if (this.state.mode !== 'multi') {
      return EMPTY_PROJECT_PACK;
    }
    const { tiles, spacers } = this.state.baseplate.includeInPlates
      ? this.getDrawerHardware()
      : { tiles: [], spacers: [] };
    const key = [
      this.state.bedPresetId,
      this.state.baseplate.enabled ? 1 : 0,
      this.state.baseplate.style,
      this.state.baseplate.includeSpacers ? 1 : 0,
      this.state.baseplate.spacerAlignment,
      this.state.baseplate.includeInPlates ? 1 : 0,
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.bins.map((b) => `${b.id}:${b.gridX}x${b.gridY}:${b.quantity}:${b.labelText}:${b.color}`).join(','),
    ].join('|');

    if (key !== this.packCacheKey) {
      this.packCacheKey = key;
      this.packCacheVal = packProjectPartsOntoPlates(
        this.state.bins,
        BED_PRESETS[this.state.bedPresetId],
        { baseplateTiles: tiles, spacers },
      );
    }
    return this.packCacheVal;
  }

  private getLabelStyleKey(): string {
    const ls = this.state.labelStyle;
    return `${ls.mode}:${ls.align}:${ls.fontSizeMm}:${ls.embossHeightMm}`;
  }

  private getBinGeometryKey(bin: BinConfig): string {
    return [
      this.state.heightSystem,
      bin.gridX,
      bin.gridY,
      shapeCellsKey(bin),
      bin.heightPreset,
      bin.useCustomU ? 1 : 0,
      bin.customU,
      bin.stackable ? 1 : 0,
      bin.notches.north ? 1 : 0,
      bin.notches.south ? 1 : 0,
      bin.notches.east ? 1 : 0,
      bin.notches.west ? 1 : 0,
      bin.dividersX,
      bin.dividersY,
      bin.floorScoop ? 1 : 0,
      bin.floorScoopFull ? 1 : 0,
      bin.floorScoopRadius ?? 12,
      bin.labelShelf ? 1 : 0,
      bin.labelShelfFull ? 1 : 0,
      bin.labelSide ?? 'auto',
      bin.labelText,
      this.getLabelStyleKey(),
    ].join(':');
  }

  private getBinGeometry(bin: BinConfig): {
    mesh: TriangleMesh;
    bodyMesh: TriangleMesh;
    labelMesh: TriangleMesh | null;
    metrics: BinMetrics;
  } {
    const key = this.getBinGeometryKey(bin);
    let cached = this.meshCache.get(key);
    if (!cached) {
      const generated = generateBinMesh(bin, this.state.heightSystem, this.state.labelStyle);
      const { bodyMesh, labelMesh } = splitBinMeshIntoBodyAndLabel(generated.mesh);
      cached = {
        mesh: generated.mesh,
        bodyMesh,
        labelMesh,
        metrics: generated.metrics,
      };
      if (this.meshCache.size > 80) {
        const firstKey = this.meshCache.keys().next().value;
        if (firstKey) this.meshCache.delete(firstKey);
      }
      this.meshCache.set(key, cached);
    }
    return cached;
  }

  private getBaseplateTileMesh(tile: BaseplateTileSpec, style: BaseplateStyle): TriangleMesh {
    const key = `${tile.id}:${style}:${tile.outerNorth ? 1 : 0}${tile.outerSouth ? 1 : 0}${tile.outerEast ? 1 : 0}${tile.outerWest ? 1 : 0}`;
    let cached = this.baseplateMeshCache.get(key);
    if (!cached) {
      cached = generateBaseplateTileMesh(tile, style);
      if (this.baseplateMeshCache.size > 32) {
        const firstKey = this.baseplateMeshCache.keys().next().value;
        if (firstKey) this.baseplateMeshCache.delete(firstKey);
      }
      this.baseplateMeshCache.set(key, cached);
    }
    return cached;
  }

  private getSpacerMesh(spacer: SpacerStripSpec): TriangleMesh {
    const key = `${spacer.widthMm}x${spacer.depthMm}x${spacer.heightMm}`;
    let cached = this.spacerMeshCache.get(key);
    if (!cached) {
      cached = generateSpacerStripMesh(spacer);
      if (this.spacerMeshCache.size > 32) {
        const firstKey = this.spacerMeshCache.keys().next().value;
        if (firstKey) this.spacerMeshCache.delete(firstKey);
      }
      this.spacerMeshCache.set(key, cached);
    }
    return cached;
  }

  private showToast(msg: string): void {
    const el = this.root.querySelector<HTMLElement>('#studio-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('visible');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => el.classList.remove('visible'), 2400);
  }

  private dismissTopbarPopoversInPlace(): void {
    this.exportMenuOpen = false;
    this.settingsMenuOpen = false;
    this.shortcutsOpen = false;
    const mount = this.root.querySelector('#topbar-export-mount');
    if (!mount) return;
    mount.querySelectorAll('.export-popover').forEach((el) => el.remove());
    for (const id of ['btn-export-trigger', 'btn-settings-trigger', 'btn-shortcuts-trigger']) {
      const btn = mount.querySelector<HTMLElement>(`#${id}`);
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('active');
      }
    }
  }

  private dismissAutofillPopoverInPlace(): void {
    this.autofillMenuOpen = false;
    const card = this.root.querySelector('#right-planner');
    if (!card) return;
    card.querySelectorAll('.autofill-popover').forEach((el) => el.remove());
    const trigger = card.querySelector<HTMLElement>('#btn-autofill-menu');
    trigger?.setAttribute('aria-expanded', 'false');
  }

  private closeAllPopovers(restoreTriggerId?: string): void {
    this.dismissTopbarPopoversInPlace();
    this.dismissAutofillPopoverInPlace();
    if (restoreTriggerId) {
      const btn = this.root.querySelector<HTMLElement>(`#${restoreTriggerId}`);
      btn?.focus();
    }
  }

  private mountShell(): void {
    this.root.innerHTML = `
      <div class="studio-shell" id="studio-shell">
        <main class="canvas-stage" aria-label="3D Gridfinity Viewport">
          <canvas id="viewport-canvas"></canvas>
        </main>

        <header class="topbar">
          <div class="brand">
            <h1>Gridfinity Studio</h1>
          </div>

          <div class="topbar-center">
            <div class="pill-segmented" role="group" aria-label="Workspace mode">
              <button id="btn-mode-single" type="button" aria-pressed="true">Single</button>
              <button id="btn-mode-multi" type="button" aria-pressed="false">Multi-Bin</button>
            </div>
          </div>

          <div class="topbar-right" id="topbar-export-mount"></div>
        </header>

        <nav class="workflow-bar" id="workflow-bar" aria-label="Multi-bin workflow" style="display:none"></nav>

        <aside class="floating-card left" id="left-inspector" aria-label="Tray and drawer settings"></aside>
        <aside class="floating-card right" id="right-planner" aria-label="Drawer layout and exports" style="display:none"></aside>

        <input id="input-load-json" type="file" accept=".json" style="display:none" />
      </div>
      <div id="studio-toast" class="toast" role="status" aria-live="polite"></div>
    `;

    const canvas = this.root.querySelector<HTMLCanvasElement>('#viewport-canvas')!;
    this.viewport = new Viewport3D(canvas);
    this.viewport.setOnSelectBin((binId) => {
      if (this.state.mode !== 'multi') return;
      const found = this.state.bins.find((b) => b.id === binId);
      if (!found) return;
      const changedLayer = this.state.activeLayer !== (found.drawerLayer ?? 0);
      if (this.state.selectedBinId === binId && !changedLayer) return;
      this.state.selectedBinId = binId;
      if (this.state.workflowStep === 'plan' || this.state.workflowStep === 'configure') {
        this.state.activeLayer = found.drawerLayer ?? 0;
      }
      this.saveState();
      this.renderUI(false);
    });

    this.root.querySelector('#btn-mode-single')!.addEventListener('click', () => {
      if (this.state.mode === 'single') return;
      this.clearLabelDebounce();
      this.state.mode = 'single';
      this.focusSelectedBin = false;
      this.closeAllPopovers();
      this.saveState();
      this.renderUI(true);
    });

    this.root.querySelector('#btn-mode-multi')!.addEventListener('click', () => {
      if (this.state.mode === 'multi') return;
      this.clearLabelDebounce();
      this.state.mode = 'multi';
      this.closeAllPopovers();
      this.saveState();
      this.renderUI(true);
    });

    // Dismiss floating topbar popovers in-place on outside pointerdown (including 3D canvas orbit)
    document.addEventListener('pointerdown', (e) => {
      const target = e.target as Node;
      if (this.exportMenuOpen || this.settingsMenuOpen || this.shortcutsOpen) {
        const mount = this.root.querySelector('#topbar-export-mount');
        if (mount && !mount.contains(target)) {
          this.dismissTopbarPopoversInPlace();
        }
      }
    });

    // Dismiss in-flow autofill menu on outside click so elements below it never shift between pointerdown and mouseup
    document.addEventListener('click', (e) => {
      if (!this.autofillMenuOpen) return;
      const target = e.target as Node;
      const afWrap = this.root.querySelector('#autofill-split-wrap');
      const afPop = this.root.querySelector('.autofill-popover');
      const insideTrigger = Boolean(afWrap && afWrap.contains(target));
      const insideMenu = Boolean(afPop && afPop.contains(target));
      if (!insideTrigger && !insideMenu) {
        this.dismissAutofillPopoverInPlace();
      }
    });

    // Centralized keyboard shortcuts & Escape popover restoration
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        let restoreId: string | undefined;
        if (this.exportMenuOpen) restoreId = 'btn-export-trigger';
        else if (this.settingsMenuOpen) restoreId = 'btn-settings-trigger';
        else if (this.shortcutsOpen) restoreId = 'btn-shortcuts-trigger';
        else if (this.autofillMenuOpen) restoreId = 'btn-autofill-menu';
        if (restoreId) {
          e.preventDefault();
          this.closeAllPopovers(restoreId);
        }
        return;
      }

      // Never intercept browser find/copy/paste/reload or typing inside inputs
      const editable = isEditableTarget(e.target);
      const mod = e.metaKey || e.ctrlKey;

      if (mod && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (editable) return; // Let native text input undo/redo work when focused in an input
        if (lower === 'z' && !e.shiftKey) {
          e.preventDefault();
          this.performUndo();
          return;
        }
        if ((lower === 'z' && e.shiftKey) || lower === 'y') {
          e.preventDefault();
          this.performRedo();
          return;
        }
        return;
      }

      if (editable || e.altKey) return;

      if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
        e.preventDefault();
        this.shortcutsOpen = !this.shortcutsOpen;
        this.exportMenuOpen = false;
        this.settingsMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
        this.root.querySelector<HTMLElement>('#btn-shortcuts-trigger')?.focus();
        return;
      }

      if (e.shiftKey) return;

      const lower = e.key.toLowerCase();
      if (lower === 'r') {
        if (this.state.mode === 'multi' && this.state.bins.length === 0) return;
        e.preventDefault();
        this.rotateActiveBinCW();
        return;
      }
      if (this.state.mode !== 'multi') return;

      if (lower === 'd') {
        if (this.state.bins.length === 0) return;
        e.preventDefault();
        this.duplicateBin(this.getActiveBin());
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.state.bins.length > 1) {
          e.preventDefault();
          this.deleteBin(this.getActiveBin().id);
        }
      } else if (e.key === '1') {
        e.preventDefault();
        this.setActiveLayer(0);
      } else if (e.key === '2') {
        e.preventDefault();
        this.setActiveLayer(1);
      } else if (lower === 'e') {
        const hasL2 = getLayerBins(this.state.bins, 1).length > 0;
        if (hasL2) {
          e.preventDefault();
          this.state.explodeLayers = !this.state.explodeLayers;
          this.saveState();
          this.renderUI(false);
          this.showToast(this.state.explodeLayers ? 'Exploded 2-layer view' : 'Seated 2-layer stack');
        }
      }
    });

    const loadInput = this.root.querySelector<HTMLInputElement>('#input-load-json')!;
    loadInput.addEventListener('change', async () => {
      const file = loadInput.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Not a valid project object');
        }
        this.recordUndo('Load project');
        this.state = sanitizeProjectState(parsed);
        this.packCacheKey = '';
        this.lastUploadSignature = '';
        this.saveState();
        this.renderUI(true);
        this.showToast(`Loaded ${file.name}`);
      } catch {
        this.showToast('Invalid project JSON file');
      }
      loadInput.value = '';
    });
  }

  private setWorkflowStep(step: WorkflowStep): void {
    if (this.state.workflowStep === step) return;
    const prevWasExport = this.state.workflowStep === 'export';
    const nextIsExport = step === 'export';
    this.state.workflowStep = step;
    if (step !== 'configure') {
      this.focusSelectedBin = false;
    }
    this.autofillMenuOpen = false;
    this.saveState();
    this.renderUI(prevWasExport !== nextIsExport);
  }

  private setActiveLayer(layer: DrawerLayer): void {
    if (this.state.activeLayer === layer) return;
    this.state.activeLayer = layer;
    const layerBins = getLayerBins(this.state.bins, layer);
    if (layerBins.length > 0 && !layerBins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = layerBins[0].id;
    }
    this.saveState();
    this.renderUI(false);
  }

  private mutateActiveBin(mutator: (bin: BinConfig) => void, label = 'Edit tray', refit = false): void {
    this.recordUndo(label);
    const bin = this.getActiveBin();
    mutator(bin);
    if (/^\d+×\d+/.test(bin.name)) {
      const suffix = bin.name.replace(/^\d+×\d+/, '');
      bin.name = `${bin.gridX}×${bin.gridY}${suffix}`;
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(refit);
  }

  private renderUI(refitCamera = false): void {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevFocusId = activeEl && this.root.contains(activeEl) && activeEl.id ? activeEl.id : '';

    const shell = this.root.querySelector<HTMLElement>('#studio-shell')!;
    const singleBtn = this.root.querySelector('#btn-mode-single')!;
    const multiBtn = this.root.querySelector('#btn-mode-multi')!;
    const isSingle = this.state.mode === 'single';

    shell.classList.toggle('has-workflow', !isSingle);
    singleBtn.classList.toggle('active', isSingle);
    singleBtn.setAttribute('aria-pressed', String(isSingle));
    multiBtn.classList.toggle('active', !isSingle);
    multiBtn.setAttribute('aria-pressed', String(!isSingle));

    const packResult = this.getProjectPackResult();
    if (this.state.selectedPlateIndex >= packResult.plates.length) {
      this.state.selectedPlateIndex = Math.max(0, packResult.plates.length - 1);
    }

    this.renderWorkflowBar(packResult);
    this.renderTopbarExport(packResult);
    this.renderLeftCard(packResult);
    this.renderRightCard(packResult);
    this.renderViewport(refitCamera, packResult);

    if (prevFocusId && (!document.activeElement || document.activeElement === document.body)) {
      const nextEl = this.root.querySelector<HTMLElement>(`#${prevFocusId}`);
      if (nextEl && !(nextEl instanceof HTMLButtonElement && nextEl.disabled)) {
        nextEl.focus({ preventScroll: true });
      }
    }
  }

  private renderWorkflowBar(pack: ProjectPackResult): void {
    const bar = this.root.querySelector<HTMLElement>('#workflow-bar')!;
    if (this.state.mode !== 'multi') {
      bar.style.display = 'none';
      bar.innerHTML = '';
      return;
    }
    bar.style.display = 'flex';

    const step = this.state.workflowStep;
    const plateBadge = pack.plates.length > 0 ? `${pack.plates.length}p` : '0p';
    const steps: Array<{ id: WorkflowStep; num: string; title: string; meta: string }> = [
      { id: 'plan', num: '1', title: 'Plan Drawer', meta: `${this.state.drawerCols}×${this.state.drawerRows}` },
      { id: 'configure', num: '2', title: 'Configure Bins', meta: `${this.state.bins.length}` },
      { id: 'export', num: '3', title: 'Arrange & Export', meta: plateBadge },
    ];

    bar.innerHTML = `
      <div class="workflow-pills">
        ${steps
          .map(
            (s) => `
          <button
            type="button"
            class="workflow-step-btn ${step === s.id ? 'active' : ''}"
            data-workflow-step="${s.id}"
            ${step === s.id ? 'aria-current="step"' : ''}
          >
            <span class="wf-num">${s.num}</span>
            <span class="wf-title">${s.title}</span>
            <span class="wf-meta">${s.meta}</span>
          </button>
        `,
          )
          .join('')}
      </div>
    `;

    bar.querySelectorAll<HTMLButtonElement>('[data-workflow-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.setWorkflowStep(btn.dataset.workflowStep as WorkflowStep);
      });
    });
  }

  private renderTopbarExport(pack: ProjectPackResult): void {
    const mount = this.root.querySelector<HTMLElement>('#topbar-export-mount')!;
    const bin = this.getActiveBin();
    const bed = BED_PRESETS[this.state.bedPresetId];
    const plateCount = pack.plates.length;
    const canUndo = this.history.canUndo();
    const canRedo = this.history.canRedo();
    const undoLabel = this.history.peekUndoLabel();
    const redoLabel = this.history.peekRedoLabel();
    const labeledCount = this.state.bins.filter((b) => b.labelText.trim().length > 0).length;

    const shortcutsPopoverHtml = this.shortcutsOpen
      ? `
      <div class="export-popover shortcuts-popover" role="dialog" aria-label="Keyboard shortcuts">
        <div class="export-pop-heading">Keyboard Shortcuts</div>
        <div class="shortcut-list">
          <div class="shortcut-row"><span>Undo</span><kbd>Ctrl/⌘ Z</kbd></div>
          <div class="shortcut-row"><span>Redo</span><kbd>Ctrl/⌘ ⇧ Z</kbd></div>
          <div class="shortcut-row"><span>Rotate tray 90°</span><kbd>R</kbd></div>
          <div class="shortcut-row"><span>Duplicate tray</span><kbd>D</kbd></div>
          <div class="shortcut-row"><span>Delete tray</span><kbd>Del</kbd></div>
          <div class="shortcut-row"><span>Switch Layer 1 / 2</span><kbd>1</kbd> <kbd>2</kbd></div>
          <div class="shortcut-row"><span>Explode 2-layer 3D</span><kbd>E</kbd></div>
          <div class="shortcut-row"><span>Close menu</span><kbd>Esc</kbd></div>
        </div>
      </div>
    `
      : '';

    const settingsPopoverHtml = this.settingsMenuOpen
      ? `
      <div class="export-popover settings-popover" role="dialog" aria-label="Studio settings and project files">
        <div class="export-pop-heading">Height Standard</div>
        <div class="pill-segmented settings-seg">
          <button id="set-sys-trycer" type="button" class="${this.state.heightSystem === 'trycer' ? 'active' : ''}">Trycer</button>
          <button id="set-sys-standard" type="button" class="${this.state.heightSystem === 'standard' ? 'active' : ''}">7mm U</button>
        </div>
        <div class="export-pop-heading" style="margin-top:4px;">Project File</div>
        <div class="project-io-row" style="padding-top:0; border-top:none;">
          <button id="btn-save-json" type="button" class="quiet-outline-btn">${ICONS.save} Save</button>
          <button id="btn-load-json" type="button" class="quiet-outline-btn">${ICONS.upload} Load</button>
        </div>
        <button id="btn-reset-project" type="button" class="quiet-outline-btn danger-outline full-w" style="margin-top:2px;">
          ${ICONS.trash} Reset Project
        </button>
      </div>
    `
      : '';

    const hasBins = this.state.bins.length > 0;
    const singleHasAmsLabel =
      this.state.labelStyle.mode === 'flush' &&
      bin.labelShelf &&
      bin.labelText.trim().length > 0 &&
      !clampNotchesForBin(bin, bin.notches)[getLabelShelfWall(bin)];
    const multiHasAmsLabel =
      this.state.labelStyle.mode === 'flush' &&
      this.state.bins.some(
        (b) =>
          b.labelShelf &&
          b.labelText.trim().length > 0 &&
          !clampNotchesForBin(b, b.notches)[getLabelShelfWall(b)],
      );

    const exportBtnHtml =
      this.state.mode === 'single'
        ? `
          <button id="btn-export-trigger" type="button" class="btn-export" aria-expanded="${this.exportMenuOpen}">
            Export ${ICONS.chevronDown}
          </button>
          ${
            this.exportMenuOpen
              ? `
            <div class="export-popover" role="dialog" aria-label="Export options">
              <div class="export-pop-heading">Bambu Studio / OrcaSlicer</div>
              <button id="pop-export-single-3mf" type="button" class="export-pop-btn primary">
                <span>Bambu Studio Project</span>
                <small>${singleHasAmsLabel ? 'AMS · .3mf' : '.3mf'}</small>
              </button>

              <div class="export-pop-heading" style="margin-top:4px;">Mesh &amp; Label</div>
              <button id="pop-export-single-stl" type="button" class="export-pop-btn">
                <span>Standard Mesh</span>
                <small>${escapeHtml(describeBinShape(bin))} .stl</small>
              </button>
              <button id="pop-export-single-label" type="button" class="export-pop-btn" ${bin.labelText.trim().length === 0 ? 'disabled' : ''}>
                <span>1:1 Printable Label</span>
                <small>${bin.labelText.trim().length > 0 ? '.svg' : 'No label'}</small>
              </button>
            </div>
          `
              : ''
          }
        `
        : `
          <button id="btn-export-trigger" type="button" class="btn-export" aria-expanded="${this.exportMenuOpen}">
            Export ${ICONS.chevronDown}
          </button>
          ${
            this.exportMenuOpen
              ? `
            <div class="export-popover" role="dialog" aria-label="Export options">
              <div class="export-pop-heading">Auto-Arranged Slicer Plates</div>
              <div class="bed-grid-4">
                ${BED_PRESET_LIST.map(
                  (b) => `
                  <button type="button" class="bed-chip ${b.id === this.state.bedPresetId ? 'active' : ''}" data-pop-bed="${b.id}">
                    <span>${b.label}</span>
                    <small>${b.widthMm}×${b.depthMm}</small>
                  </button>
                `,
                ).join('')}
              </div>

              <button id="pop-export-bambu-3mf" type="button" class="export-pop-btn primary" ${plateCount === 0 ? 'disabled' : ''}>
                <span>Bambu Studio</span>
                <small>${plateCount}p${multiHasAmsLabel ? ' · AMS' : ''} · .3mf</small>
              </button>
              <button id="pop-export-plates" type="button" class="export-pop-btn" ${plateCount === 0 ? 'disabled' : ''}>
                <span>${plateCount === 1 ? 'Packed Plate Mesh' : `All ${plateCount} Plates`}</span>
                <small>${plateCount === 1 ? `${bed.widthMm}×${bed.depthMm} .stl` : '.zip'}</small>
              </button>

              <div class="export-pop-heading" style="margin-top:4px;">Individual &amp; Labels</div>
              <button id="pop-export-selected-3mf" type="button" class="export-pop-btn" ${!hasBins ? 'disabled' : ''}>
                <span>Selected Tray (Bambu)</span>
                <small>${hasBins ? `${escapeHtml(describeBinShape(bin))} .3mf` : 'None'}</small>
              </button>
              <button id="pop-export-selected" type="button" class="export-pop-btn" ${!hasBins ? 'disabled' : ''}>
                <span>Selected Tray (STL)</span>
                <small>${hasBins ? `${escapeHtml(describeBinShape(bin))} .stl` : 'None'}</small>
              </button>
              <button id="pop-export-zip" type="button" class="export-pop-btn" ${!hasBins && !this.state.baseplate.enabled ? 'disabled' : ''}>
                <span>All Parts Individually</span>
                <small>.zip</small>
              </button>
              <button id="pop-export-labels" type="button" class="export-pop-btn" ${labeledCount === 0 ? 'disabled' : ''}>
                <span>1:1 Printable Labels</span>
                <small>${labeledCount > 0 ? `${labeledCount} .svg` : 'No labels'}</small>
              </button>
            </div>
          `
              : ''
          }
        `;

    mount.innerHTML = `
      <div class="history-btn-group" role="group" aria-label="History">
        <button id="btn-undo" type="button" class="btn-icon-quiet" ${!canUndo ? 'disabled' : ''} title="${undoLabel ? `Undo: ${escapeHtml(undoLabel)} (Ctrl+Z)` : 'Undo (Ctrl+Z)'}" aria-label="Undo">
          ${ICONS.undo}
        </button>
        <button id="btn-redo" type="button" class="btn-icon-quiet" ${!canRedo ? 'disabled' : ''} title="${redoLabel ? `Redo: ${escapeHtml(redoLabel)} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)'}" aria-label="Redo">
          ${ICONS.redo}
        </button>
      </div>
      <button id="btn-shortcuts-trigger" type="button" class="btn-icon-quiet desktop-only-btn ${this.shortcutsOpen ? 'active' : ''}" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" aria-expanded="${this.shortcutsOpen}">
        ${ICONS.keyboard}
      </button>
      <button id="btn-settings-trigger" type="button" class="btn-icon-quiet ${this.settingsMenuOpen ? 'active' : ''}" title="Height standard & project JSON" aria-label="Settings and project files" aria-expanded="${this.settingsMenuOpen}">
        ${ICONS.more}
      </button>
      ${shortcutsPopoverHtml}
      ${settingsPopoverHtml}
      ${exportBtnHtml}
    `;

    mount.querySelector('#btn-undo')?.addEventListener('click', () => this.performUndo());
    mount.querySelector('#btn-redo')?.addEventListener('click', () => this.performRedo());

    mount.querySelector('#btn-shortcuts-trigger')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.shortcutsOpen = !this.shortcutsOpen;
      this.settingsMenuOpen = false;
      this.exportMenuOpen = false;
      this.renderTopbarExport(pack);
      this.root.querySelector<HTMLElement>('#btn-shortcuts-trigger')?.focus();
    });

    mount.querySelector('#btn-settings-trigger')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.settingsMenuOpen = !this.settingsMenuOpen;
      this.exportMenuOpen = false;
      this.shortcutsOpen = false;
      this.renderTopbarExport(pack);
      this.root.querySelector<HTMLElement>('#btn-settings-trigger')?.focus();
    });

    if (this.settingsMenuOpen) {
      mount.querySelector('#set-sys-trycer')?.addEventListener('click', () => {
        if (this.state.heightSystem === 'trycer') return;
        this.recordUndo('Switch to Trycer heights');
        this.state.heightSystem = 'trycer';
        this.saveState();
        this.renderUI(false);
      });
      mount.querySelector('#set-sys-standard')?.addEventListener('click', () => {
        if (this.state.heightSystem === 'standard') return;
        this.recordUndo('Switch to 7mm U heights');
        this.state.heightSystem = 'standard';
        this.saveState();
        this.renderUI(false);
      });
      mount.querySelector('#btn-save-json')?.addEventListener('click', () => {
        triggerBlobDownload(JSON.stringify(this.state, null, 2), 'gridfinity_project.json', 'application/json');
        this.settingsMenuOpen = false;
        this.renderTopbarExport(pack);
        this.showToast('Saved gridfinity_project.json');
      });
      mount.querySelector('#btn-load-json')?.addEventListener('click', () => {
        this.settingsMenuOpen = false;
        this.renderTopbarExport(pack);
        this.root.querySelector<HTMLInputElement>('#input-load-json')?.click();
      });
      mount.querySelector('#btn-reset-project')?.addEventListener('click', () => {
        this.resetProjectToDefaults();
      });
    }

    mount.querySelector('#btn-export-trigger')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.exportMenuOpen = !this.exportMenuOpen;
      this.settingsMenuOpen = false;
      this.shortcutsOpen = false;
      this.renderTopbarExport(pack);
      this.root.querySelector<HTMLElement>('#btn-export-trigger')?.focus();
    });

    if (this.exportMenuOpen) {
      if (this.state.mode === 'single') {
        mount.querySelector('#pop-export-single-3mf')?.addEventListener('click', () => {
          this.exportSingleBin3mf(bin);
          this.exportMenuOpen = false;
          this.renderTopbarExport(pack);
        });
        mount.querySelector('#pop-export-single-stl')?.addEventListener('click', () => {
          this.exportSingleBin(bin);
          this.exportMenuOpen = false;
          this.renderTopbarExport(pack);
        });
        mount.querySelector('#pop-export-single-label')?.addEventListener('click', () => {
          this.exportLabelSheet([bin]);
          this.exportMenuOpen = false;
          this.renderTopbarExport(pack);
        });
        return;
      }

      mount.querySelector('#pop-export-bambu-3mf')?.addEventListener('click', () => {
        this.exportProjectBambu3mf(pack);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelector('#pop-export-selected-3mf')?.addEventListener('click', () => {
        this.exportSingleBin3mf(bin);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelector('#pop-export-selected')?.addEventListener('click', () => {
        this.exportSingleBin(bin);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelector('#pop-export-zip')?.addEventListener('click', () => {
        this.exportAllIndividualZip();
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelector('#pop-export-labels')?.addEventListener('click', () => {
        this.exportLabelSheet();
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelectorAll<HTMLButtonElement>('[data-pop-bed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.state.bedPresetId = btn.dataset.popBed as BedPresetId;
          this.state.selectedPlateIndex = 0;
          this.packCacheKey = '';
          this.saveState();
          this.renderUI(this.state.workflowStep === 'export');
        });
      });
      mount.querySelector('#pop-export-plates')?.addEventListener('click', () => {
        this.exportPackedPlates(pack);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
    }
  }

  private syncTopbarHistoryButtons(): void {
    const undoBtn = this.root.querySelector<HTMLButtonElement>('#btn-undo');
    const redoBtn = this.root.querySelector<HTMLButtonElement>('#btn-redo');
    const canUndo = this.history.canUndo();
    const canRedo = this.history.canRedo();
    const undoLabel = this.history.peekUndoLabel();
    const redoLabel = this.history.peekRedoLabel();
    if (undoBtn) {
      undoBtn.disabled = !canUndo;
      undoBtn.title = undoLabel ? `Undo: ${undoLabel} (Ctrl+Z)` : 'Undo (Ctrl+Z)';
    }
    if (redoBtn) {
      redoBtn.disabled = !canRedo;
      redoBtn.title = redoLabel ? `Redo: ${redoLabel} (Ctrl+Shift+Z)` : 'Redo (Ctrl+Shift+Z)';
    }
  }

  private renderLeftCard(pack: ProjectPackResult): void {
    const card = this.root.querySelector<HTMLElement>('#left-inspector')!;
    if (this.state.mode === 'single' || this.state.workflowStep === 'configure') {
      this.renderBinInspectorCard(card);
      return;
    }
    if (this.state.workflowStep === 'plan') {
      this.renderDrawerSetupCard(card);
      return;
    }
    this.renderPlatesControlCard(card, pack);
  }

  /**
   * Step 1 Left Card: Physical Drawer Dimensions + Gridfinity Baseplate & Exact-Fit Spacers.
   */
  private renderDrawerSetupCard(card: HTMLElement): void {
    const prevScrollTop = card.scrollTop;
    const unit = this.state.drawerUnit;
    const bp = this.state.baseplate;
    const floorZ = getBaseplateFloorZ(bp);
    const fit = computeDrawerFit(
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm,
      true,
      floorZ,
    );
    const { tiles, spacers } = this.getDrawerHardware();
    const bed = BED_PRESETS[this.state.bedPresetId];

    const dispW = mmToUnit(this.state.drawerWidthMm, unit);
    const dispD = mmToUnit(this.state.drawerDepthMm, unit);
    const dispH = this.state.drawerHeightMm !== null ? mmToUnit(this.state.drawerHeightMm, unit) : '';
    const step = unit === 'in' ? '0.1' : '1';
    const minVal = unit === 'in' ? '1.7' : '42';
    const maxVal = unit === 'in' ? '34' : String(MAX_DRAWER_CELLS * GF.PITCH + 40);

    const slackLabel =
      fit.slackWidthMm >= 0.5 || fit.slackDepthMm >= 0.5
        ? `${mmToUnit(fit.slackWidthMm, unit)}${unit} W · ${mmToUnit(fit.slackDepthMm, unit)}${unit} D slack`
        : 'Exact 42 mm fit (no slack)';

    let heightNote = '';
    if (fit.heightMm !== null) {
      if (this.state.heightSystem === 'trycer') {
        heightNote = fit.fitsTrycerFull
          ? 'Fits Full & 2× Half stacked'
          : fit.fitsTrycerHalf
            ? '<span class="drawer-fit-warn">Half height only</span>'
            : '<span class="drawer-fit-warn">Too shallow (&lt;35.4mm)</span>';
      } else if (fit.maxStandardU !== null) {
        heightNote =
          fit.maxStandardU >= 2
            ? `Max height ≤ ${fit.maxStandardU}U`
            : '<span class="drawer-fit-warn">Too shallow (&lt;2U)</span>';
      }
    }

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Drawer Dimensions</span>
          <div class="pill-segmented mini-unit-seg" role="group" aria-label="Drawer measurement unit">
            <button id="unit-mm" type="button" class="${unit === 'mm' ? 'active' : ''}">mm</button>
            <button id="unit-in" type="button" class="${unit === 'in' ? 'active' : ''}">in</button>
          </div>
        </div>

        <div class="drawer-dims-grid">
          <div class="dim-field">
            <label for="drawer-w-in">Width</label>
            <div class="dim-input-wrap">
              <input id="drawer-w-in" class="drawer-dim-input" type="number" step="${step}" min="${minVal}" max="${maxVal}" value="${dispW}" />
              <span class="dim-unit-sfx">${unit}</span>
            </div>
          </div>
          <div class="dim-field">
            <label for="drawer-d-in">Depth</label>
            <div class="dim-input-wrap">
              <input id="drawer-d-in" class="drawer-dim-input" type="number" step="${step}" min="${minVal}" max="${maxVal}" value="${dispD}" />
              <span class="dim-unit-sfx">${unit}</span>
            </div>
          </div>
          <div class="dim-field">
            <label for="drawer-h-in">Height</label>
            <div class="dim-input-wrap">
              <input id="drawer-h-in" class="drawer-dim-input" type="number" step="${step}" min="0" max="${unit === 'in' ? '12' : '300'}" value="${dispH}" placeholder="Opt." />
              ${dispH !== '' ? `<span class="dim-unit-sfx">${unit}</span>` : ''}
            </div>
          </div>
        </div>

        <div class="drawer-fit-bar" id="drawer-fit-bar">
          <div class="drawer-fit-main">
            <span>${fit.cols} × ${fit.rows} Gridfinity Grid</span>
            <span>${fit.gridWidthMm}×${fit.gridDepthMm} mm</span>
          </div>
          <div class="drawer-fit-sub">
            <span>${slackLabel}</span>
            ${heightNote ? `<span>${heightNote}</span>` : ''}
          </div>
        </div>
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Baseplate &amp; Spacers</span>
          <label class="switch">
            <input id="toggle-baseplate" type="checkbox" aria-label="Enable Gridfinity baseplate" ${bp.enabled ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>

        ${
          bp.enabled
            ? `
          <div class="baseplate-controls">
            <div class="hardware-stat-box" id="hardware-stat-box">
              <span>${ICONS.grid} <strong>${tiles.length}</strong> ${tiles.length === 1 ? 'skeleton tile' : 'auto-split skeleton tiles'} · ${bed.label} (${bed.widthMm}mm)</span>
              <span class="field-meta">${tiles.map((t) => `${t.cols}×${t.rows}`).join(' · ')} · ${GF.BASEPLATE_HEIGHT}mm std</span>
            </div>

            <div class="adv-row">
              <span class="adv-row-label">Exact-Fit Edge Spacers</span>
              <label class="switch">
                <input id="toggle-spacers" type="checkbox" aria-label="Generate exact-fit edge spacers" ${bp.includeSpacers ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            ${
              bp.includeSpacers
                ? `
              <div class="pill-segmented quiet-sub-seg">
                <button id="spacer-align-centered" type="button" class="${bp.spacerAlignment === 'centered' ? 'active' : ''}">Centered (4-side)</button>
                <button id="spacer-align-corner" type="button" class="${bp.spacerAlignment === 'corner' ? 'active' : ''}">Corner (2-side)</button>
              </div>
              <div class="adv-row-sub" id="spacer-summary-note">
                ${
                  spacers.length > 0
                    ? `${spacers.length} spacer strip${spacers.length === 1 ? '' : 's'} sized to leftover drawer slack.`
                    : 'Add ≥ 1.9 mm slack in drawer width/depth to generate edge spacers.'
                }
              </div>
            `
                : ''
            }
          </div>
        `
            : `<p class="muted-helper">Auto-tiles standard 42 mm skeleton baseplates (${GF.BASEPLATE_HEIGHT} mm) to your printer bed and fills leftover drawer slack with snug edge spacers.</p>`
        }
      </div>
    `;

    const setUnit = (nextUnit: DrawerUnit) => {
      if (this.state.drawerUnit === nextUnit) return;
      this.state.drawerUnit = nextUnit;
      this.saveState();
      this.renderLeftCard(this.getProjectPackResult());
      this.renderRightCard(this.getProjectPackResult());
    };
    card.querySelector('#unit-mm')?.addEventListener('click', () => setUnit('mm'));
    card.querySelector('#unit-in')?.addEventListener('click', () => setUnit('in'));

    const wIn = card.querySelector<HTMLInputElement>('#drawer-w-in');
    const dIn = card.querySelector<HTMLInputElement>('#drawer-d-in');
    const hIn = card.querySelector<HTMLInputElement>('#drawer-h-in');
    const commitDims = () => {
      const rawW = Number(wIn?.value);
      const rawD = Number(dIn?.value);
      const rawHStr = hIn?.value.trim() ?? '';
      const rawH = rawHStr.length > 0 ? Number(rawHStr) : null;
      const nextW = Number.isFinite(rawW) && rawW > 0 ? unitToMm(rawW, this.state.drawerUnit) : this.state.drawerWidthMm;
      const nextD = Number.isFinite(rawD) && rawD > 0 ? unitToMm(rawD, this.state.drawerUnit) : this.state.drawerDepthMm;
      const nextH = rawH !== null && Number.isFinite(rawH) && rawH > 0 ? unitToMm(rawH, this.state.drawerUnit) : null;
      this.applyDrawerDimensions(nextW, nextD, nextH);
    };
    wIn?.addEventListener('change', commitDims);
    dIn?.addEventListener('change', commitDims);
    hIn?.addEventListener('change', commitDims);

    card.querySelector<HTMLInputElement>('#toggle-baseplate')?.addEventListener('change', (e) => {
      this.recordUndo('Toggle baseplate');
      this.state.baseplate.enabled = (e.target as HTMLInputElement).checked;
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
    });
    card.querySelector<HTMLInputElement>('#toggle-spacers')?.addEventListener('change', (e) => {
      this.recordUndo('Toggle edge spacers');
      this.state.baseplate.includeSpacers = (e.target as HTMLInputElement).checked;
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
    });
    const setSpacerAlign = (align: SpacerAlignment) => {
      if (this.state.baseplate.spacerAlignment === align) return;
      this.recordUndo('Spacer alignment');
      this.state.baseplate.spacerAlignment = align;
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
    };
    card.querySelector('#spacer-align-centered')?.addEventListener('click', () => setSpacerAlign('centered'));
    card.querySelector('#spacer-align-corner')?.addEventListener('click', () => setSpacerAlign('corner'));

    card.scrollTop = prevScrollTop;
  }

  /**
   * Single-Bin & Step 2 Left Card: Selected Bin Inspector with Uniform Label Input & Color Swatches.
   */
  private renderBinInspectorCard(card: HTMLElement): void {
    const prevScrollTop = card.scrollTop;
    if (this.state.mode === 'multi' && this.state.bins.length === 0) {
      card.innerHTML = `
        <div class="card-section">
          <span class="field-label">No Trays Yet</span>
          <p class="muted-helper">Your drawer is cleared. Draw custom shapes or autofill trays in Plan Drawer.</p>
          <button id="btn-empty-go-plan" type="button" class="btn-step-next" style="margin-top:10px;">
            ${ICONS.arrowLeft}<span>Back to Plan Drawer</span>
          </button>
        </div>
      `;
      card.querySelector('#btn-empty-go-plan')?.addEventListener('click', () => this.setWorkflowStep('plan'));
      return;
    }

    const bin = this.getActiveBin();
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const fullH = computeBinHeights({ ...bin, heightPreset: 'full', useCustomU: false }, this.state.heightSystem);
    const halfH = computeBinHeights({ ...bin, heightPreset: 'half', useCustomU: false }, this.state.heightSystem);
    const customShape = isCustomShapeBin(bin);
    const cellCount = getBinCells(bin).length;

    const notchElig = getNotchEligibility(bin);
    const notchesAllowed = canHaveSideNotches(bin);
    const effectiveNotches = clampNotchesForBin(bin, bin.notches);
    const notchesOn = notchesAllowed && hasAnyNotch(bin);
    const eligibleSides = (['north', 'south', 'east', 'west'] as const).filter((side) => notchElig[side]);
    const allEligibleOn = eligibleSides.length > 0 && eligibleSides.every((side) => effectiveNotches[side]);
    const labelWall = getLabelShelfWall(bin);
    const labelSide: LabelSide = bin.labelSide ?? 'auto';
    const labelWallNames: Record<LabelWall, string> = {
      north: 'Back',
      south: 'Front',
      east: 'Right',
      west: 'Left',
    };
    const labelWallName = labelWallNames[labelWall];
    const autoLabelHex = pickAutoLabelColor(bin.color);
    const autoLabelName = autoLabelHex === '#FFFFFF' ? 'White' : 'Black';
    const labelSuppressed = bin.labelShelf && effectiveNotches[labelWall];
    const activeIdx = this.state.bins.findIndex((b) => b.id === bin.id);
    const isLayer2 = this.state.mode === 'multi' && bin.drawerLayer === 1;

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">${this.state.mode === 'multi' ? `Tray ${activeIdx + 1}/${this.state.bins.length}` : 'Size'}</span>
            <span class="field-meta" style="margin-left:5px;">${outerX.toFixed(0)}×${outerY.toFixed(0)}mm</span>
            ${isLayer2 ? `<span class="layer-pill-tag">L2</span>` : ''}
          </div>
          ${
            this.state.mode === 'multi'
              ? `
            <div class="header-icon-actions">
              <button id="btn-prev-bin" type="button" class="mini-icon-btn" ${this.state.bins.length <= 1 ? 'disabled' : ''} title="Previous tray" aria-label="Previous tray">${ICONS.arrowLeft}</button>
              <button id="btn-next-bin" type="button" class="mini-icon-btn" ${this.state.bins.length <= 1 ? 'disabled' : ''} title="Next tray" aria-label="Next tray">${ICONS.arrowRight}</button>
              <button id="btn-rotate-shape" type="button" class="mini-icon-btn" title="Rotate 90° (R)" aria-label="Rotate tray 90 degrees">${ICONS.rotateCw}</button>
              <button id="btn-dup-selected" type="button" class="mini-icon-btn" title="Duplicate tray (D)" aria-label="Duplicate tray">${ICONS.copy}</button>
              <button id="btn-del-selected" type="button" class="mini-icon-btn danger" ${this.state.bins.length <= 1 ? 'disabled' : ''} title="Delete tray (Del)" aria-label="Delete tray">${ICONS.trash}</button>
            </div>
          `
              : `<button id="btn-reset-single" type="button" class="quiet-link-btn" title="Reset bin to defaults">Reset</button>`
          }
        </div>

        ${
          customShape
            ? `
          <div class="custom-shape-inline">
            <div>
              <span class="custom-shape-badge">${escapeHtml(describeBinShape(bin))}</span>
              <span class="adv-row-sub" style="margin-left:6px;">${cellCount} cells</span>
            </div>
            <button id="btn-fill-rect" type="button" class="quiet-link-btn" title="Expand to full ${bin.gridX}×${bin.gridY} rectangle">Fill ${bin.gridX}×${bin.gridY}</button>
          </div>
        `
            : `
          <div class="size-row">
            <div class="stepper" role="group" aria-label="Width in Gridfinity units">
              <button id="step-gx-dec" type="button" aria-label="Decrease width" ${bin.gridX <= 1 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.gridX}</span>
              <button id="step-gx-inc" type="button" aria-label="Increase width" ${bin.gridX >= 7 ? 'disabled' : ''}>+</button>
            </div>
            <span class="size-x">×</span>
            <div class="stepper" role="group" aria-label="Depth in Gridfinity units">
              <button id="step-gy-dec" type="button" aria-label="Decrease depth" ${bin.gridY <= 1 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.gridY}</span>
              <button id="step-gy-inc" type="button" aria-label="Increase depth" ${bin.gridY >= 7 ? 'disabled' : ''}>+</button>
            </div>
          </div>
        `
        }
      </div>

      <div class="card-section">
        <div class="row-between">
          <label class="field-label" for="bin-label-input">Bin Label</label>
          <span class="field-meta" title="Label placed on ${labelWallName} wall${labelSide === 'auto' ? ' (auto short side)' : ''}">${
            this.state.labelStyle.mode === 'flush'
              ? `${labelWallName} · <span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:${autoLabelHex};margin:0 3px 1px 1px;"></span>${autoLabelName}`
              : this.state.labelStyle.mode === 'recessed'
                ? `${labelWallName} · Recessed`
                : `${labelWallName} · Sticker`
          }</span>
        </div>
        <div class="label-input-row">
          <input
            id="bin-label-input"
            type="text"
            class="studio-text-input"
            maxlength="24"
            placeholder="e.g. M3 BOLTS, AA, PENS"
            value="${escapeHtml(bin.labelText)}"
            autocomplete="off"
          />
          <button id="btn-clear-label" type="button" class="mini-icon-btn" title="Clear label" aria-label="Clear bin label" style="${bin.labelText.trim().length > 0 ? '' : 'display:none'}">×</button>
        </div>
        <div class="notch-diagram-row label-diagram-row">
          <div class="notch-diagram label-diagram" role="group" aria-label="Tap any wall edge to place the bin label">
            <button type="button" data-label-side="north" class="nd-edge nd-north ${bin.labelShelf && labelWall === 'north' ? 'active' : ''} ${effectiveNotches.north ? 'is-notched' : ''}" title="Back wall (+Y)${effectiveNotches.north ? ' — notched' : ''}" aria-label="Place label on Back wall" aria-pressed="${bin.labelShelf && labelWall === 'north'}"></button>
            <button type="button" data-label-side="south" class="nd-edge nd-south ${bin.labelShelf && labelWall === 'south' ? 'active' : ''} ${effectiveNotches.south ? 'is-notched' : ''}" title="Front wall (−Y)${effectiveNotches.south ? ' — notched' : ''}" aria-label="Place label on Front wall" aria-pressed="${bin.labelShelf && labelWall === 'south'}"></button>
            <button type="button" data-label-side="west" class="nd-edge nd-west ${bin.labelShelf && labelWall === 'west' ? 'active' : ''} ${effectiveNotches.west ? 'is-notched' : ''}" title="Left wall (−X)${effectiveNotches.west ? ' — notched' : ''}" aria-label="Place label on Left wall" aria-pressed="${bin.labelShelf && labelWall === 'west'}"></button>
            <button type="button" data-label-side="east" class="nd-edge nd-east ${bin.labelShelf && labelWall === 'east' ? 'active' : ''} ${effectiveNotches.east ? 'is-notched' : ''}" title="Right wall (+X)${effectiveNotches.east ? ' — notched' : ''}" aria-label="Place label on Right wall" aria-pressed="${bin.labelShelf && labelWall === 'east'}"></button>
            <button type="button" data-label-side="auto" class="nd-center ${labelSide === 'auto' && bin.labelShelf ? 'active' : ''}" title="Automatically place label on the short wall" aria-pressed="${labelSide === 'auto'}">${labelSide === 'auto' ? 'Auto · Short' : 'Auto'}</button>
          </div>
        </div>
        <div class="label-mode-seg" role="group" aria-label="Label print style">
          ${(
            [
              ['flush', 'Flush · AMS', 'Flush multi-color AMS inlay (0 mm protrusion, stackable)'],
              ['recessed', 'Recessed', 'Single-color recessed pocket with tactile letters (no AMS needed)'],
              ['flat', 'Sticker', 'Flat blank shelf for printable stickers'],
            ] as Array<[LabelMode, string, string]>
          )
            .map(
              ([modeVal, text, tip]) => `
            <button
              type="button"
              data-label-mode="${modeVal}"
              class="${this.state.labelStyle.mode === modeVal ? 'active' : ''}"
              title="${tip}"
              aria-pressed="${this.state.labelStyle.mode === modeVal}"
            >${text}</button>
          `,
            )
            .join('')}
        </div>
        <div id="label-north-warn" class="inline-note" style="margin-top:6px;${labelSuppressed && bin.labelText.trim().length > 0 ? '' : 'display:none'}">${ICONS.alert}<span>${labelWallName} wall is notched — pick another label side or un-notch ${labelWallName} wall.</span></div>
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Height</span>
          ${this.state.heightSystem === 'standard' ? `<span class="field-meta">7mm U</span>` : ''}
        </div>

        <div class="height-pill-toggle">
          <button id="btn-height-full" type="button" class="${bin.heightPreset === 'full' && !bin.useCustomU ? 'active' : ''}">
            Full ${fullH.totalHeight.toFixed(1)}mm
          </button>
          <button id="btn-height-half" type="button" class="${bin.heightPreset === 'half' && !bin.useCustomU ? 'active' : ''}">
            Half ${halfH.totalHeight.toFixed(1)}mm
          </button>
        </div>

        ${
          this.state.heightSystem === 'standard'
            ? `
          <div class="adv-row" style="margin-top:9px;">
            <span class="adv-row-sub">Custom U (${bin.customU * 7} mm)</span>
            <div class="stepper compact">
              <button id="step-u-dec" type="button" aria-label="Decrease U height" ${bin.customU <= 2 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.customU}U</span>
              <button id="step-u-inc" type="button" aria-label="Increase U height" ${bin.customU >= 12 ? 'disabled' : ''}>+</button>
            </div>
          </div>
        `
            : ''
        }
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Side Notches</span>
          <label class="switch" title="${notchesAllowed ? 'Toggle uniform side notches' : 'Side notches require a 2+ unit wall'}">
            <input id="toggle-notches-master" type="checkbox" aria-label="Toggle side notches" ${notchesOn ? 'checked' : ''} ${notchesAllowed ? '' : 'disabled'} />
            <span class="switch-track"></span>
          </label>
        </div>

        ${
          !notchesAllowed
            ? `<div class="inline-note" style="margin-top:6px;"><span>Side notches require a 2+ unit wall.</span></div>`
            : notchesOn
              ? `
          <div class="notch-diagram-row">
            <div class="notch-diagram" role="group" aria-label="Tap any wall edge to toggle its notch">
              <button id="wall-north" type="button" class="nd-edge nd-north ${effectiveNotches.north ? 'active' : ''}" ${notchElig.north ? '' : 'disabled'} title="${notchElig.north ? 'Back wall (+Y)' : 'Back wall requires 2+ units'}" aria-label="Back wall notch" aria-pressed="${effectiveNotches.north}"></button>
              <button id="wall-south" type="button" class="nd-edge nd-south ${effectiveNotches.south ? 'active' : ''}" ${notchElig.south ? '' : 'disabled'} title="${notchElig.south ? 'Front wall (-Y)' : 'Front wall requires 2+ units'}" aria-label="Front wall notch" aria-pressed="${effectiveNotches.south}"></button>
              <button id="wall-west" type="button" class="nd-edge nd-west ${effectiveNotches.west ? 'active' : ''}" ${notchElig.west ? '' : 'disabled'} title="${notchElig.west ? 'Left wall (-X)' : 'Left wall requires 2+ units'}" aria-label="Left wall notch" aria-pressed="${effectiveNotches.west}"></button>
              <button id="wall-east" type="button" class="nd-edge nd-east ${effectiveNotches.east ? 'active' : ''}" ${notchElig.east ? '' : 'disabled'} title="${notchElig.east ? 'Right wall (+X)' : 'Right wall requires 2+ units'}" aria-label="Right wall notch" aria-pressed="${effectiveNotches.east}"></button>
              <button id="notch-all" type="button" class="nd-center" ${eligibleSides.length <= 2 && allEligibleOn ? 'disabled' : ''} title="${allEligibleOn ? (eligibleSides.length > 2 ? 'Reset to long walls' : 'Tap an edge to toggle') : `Notch all ${eligibleSides.length} eligible walls`}">${allEligibleOn ? (eligibleSides.length > 2 ? `All ${eligibleSides.length}` : 'Tap edge') : eligibleSides.length > 2 ? 'Tap edge' : `All ${eligibleSides.length}`}</button>
            </div>
          </div>
        `
              : ''
        }
      </div>

      <div>
        <button id="btn-accordion-adv" type="button" class="accordion-trigger ${this.advancedOpen ? 'open' : ''}" aria-expanded="${this.advancedOpen}">
          <span>Interior &amp; More</span>
          <span class="accordion-chevron">${ICONS.chevronDown}</span>
        </button>

        ${
          this.advancedOpen
            ? `
          <div class="accordion-body">
            <div class="adv-row">
              <span class="adv-row-label">Stackable Lip</span>
              <label class="switch">
                <input id="toggle-stackable" type="checkbox" aria-label="Toggle stackable lip" ${bin.stackable ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="adv-row">
              <span class="adv-row-label">Dividers</span>
              <div class="dividers-inline">
                <div class="stepper compact" role="group" aria-label="Dividers along X">
                  <button id="step-dx-dec" type="button" aria-label="Decrease X dividers" ${bin.dividersX <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.dividersX}</span>
                  <button id="step-dx-inc" type="button" aria-label="Increase X dividers" ${bin.dividersX >= 6 ? 'disabled' : ''}>+</button>
                </div>
                <span class="size-x" style="font-size:11px;">×</span>
                <div class="stepper compact" role="group" aria-label="Dividers along Y">
                  <button id="step-dy-dec" type="button" aria-label="Decrease Y dividers" ${bin.dividersY <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.dividersY}</span>
                  <button id="step-dy-inc" type="button" aria-label="Increase Y dividers" ${bin.dividersY >= 6 ? 'disabled' : ''}>+</button>
                </div>
              </div>
            </div>

            <div class="adv-feature-group">
              <div class="adv-row">
                <span class="adv-row-label">Floor Scoop</span>
                <label class="switch">
                  <input id="toggle-scoop" type="checkbox" aria-label="Toggle floor scoop" ${bin.floorScoop ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
              ${
                bin.floorScoop
                  ? `
                <button id="btn-scoop-adv" type="button" class="sub-accordion-trigger ${this.scoopAdvancedOpen ? 'open' : ''}" aria-expanded="${this.scoopAdvancedOpen}">
                  <span>Scoop options</span>
                  <span class="sub-accordion-meta">
                    <span id="scoop-adv-meta">${bin.floorScoopFull ? 'Full' : 'Tapered'} · ${bin.floorScoopRadius ?? 12}mm</span>
                    <span class="accordion-chevron">${ICONS.chevronDown}</span>
                  </span>
                </button>
                ${
                  this.scoopAdvancedOpen
                    ? `
                  <div class="sub-accordion-body">
                    <div class="pill-segmented quiet-sub-seg" role="group" aria-label="Scoop span style">
                      <button id="scoop-span-full" type="button" class="${bin.floorScoopFull ? 'active' : ''}">Wall-to-Wall</button>
                      <button id="scoop-span-inset" type="button" class="${!bin.floorScoopFull ? 'active' : ''}">Tapered</button>
                    </div>
                    <div class="scoop-radius-row">
                      <div class="scoop-radius-head">
                        <label for="scoop-radius-slider">Fillet Radius</label>
                        <span id="scoop-radius-val" class="scoop-radius-val">${bin.floorScoopRadius ?? 12} mm</span>
                      </div>
                      <input id="scoop-radius-slider" type="range" class="scoop-radius-slider" min="4" max="18" step="1" value="${bin.floorScoopRadius ?? 12}" aria-label="Floor scoop fillet radius in millimeters" />
                    </div>
                  </div>
                `
                    : ''
                }
              `
                  : ''
              }
            </div>

            <div class="adv-feature-group">
              <div class="adv-row">
                <span class="adv-row-label">Short-Side Label Shelf</span>
                <label class="switch">
                  <input id="toggle-label" type="checkbox" aria-label="Toggle short-side label shelf" ${bin.labelShelf ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
              ${
                bin.labelShelf && !labelSuppressed
                  ? `
                <div class="pill-segmented quiet-sub-seg">
                  <button id="label-span-full" type="button" class="${bin.labelShelfFull ? 'active' : ''}">Wall-to-Wall</button>
                  <button id="label-span-tab" type="button" class="${!bin.labelShelfFull ? 'active' : ''}">Centered Tab</button>
                </div>
              `
                  : ''
              }
            </div>

            ${
              labelSuppressed
                ? `<div class="inline-note">${ICONS.alert}<span>Paused while ${labelWallName} short wall is notched.</span></div>`
                : ''
            }

            ${
              this.state.mode === 'multi'
                ? `
              <div class="adv-row">
                <span class="adv-row-label">Print Copies</span>
                <div class="stepper compact">
                  <button id="step-qty-dec" type="button" aria-label="Decrease print copies" ${bin.quantity <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.quantity}</span>
                  <button id="step-qty-inc" type="button" aria-label="Increase print copies" ${bin.quantity >= 20 ? 'disabled' : ''}>+</button>
                </div>
              </div>
            `
                : ''
            }
          </div>
        `
            : ''
        }
      </div>
    `;

    // Prev / Next bin cycling in Multi-Bin mode & Reset in Single-Bin mode
    card.querySelector('#btn-reset-single')?.addEventListener('click', () => this.resetSingleBin());
    card.querySelector('#btn-prev-bin')?.addEventListener('click', () => this.cycleSelectedBin(-1));
    card.querySelector('#btn-next-bin')?.addEventListener('click', () => this.cycleSelectedBin(1));

    // Bind Size steppers & tray actions
    card.querySelector('#step-gx-dec')?.addEventListener('click', () => this.resizeActiveBin(-1, 0));
    card.querySelector('#step-gx-inc')?.addEventListener('click', () => this.resizeActiveBin(1, 0));
    card.querySelector('#step-gy-dec')?.addEventListener('click', () => this.resizeActiveBin(0, -1));
    card.querySelector('#step-gy-inc')?.addEventListener('click', () => this.resizeActiveBin(0, 1));
    card.querySelector('#btn-rotate-shape')?.addEventListener('click', () => this.rotateActiveBinCW());
    card.querySelector('#btn-fill-rect')?.addEventListener('click', () => this.convertActiveBinToRect());
    card.querySelector('#btn-dup-selected')?.addEventListener('click', () => this.duplicateBin(bin));
    card.querySelector('#btn-del-selected')?.addEventListener('click', () => this.deleteBin(bin.id));

    // Live Bin Label input (strictly preserves input focus, avoids selector injection, and never swallows clicks on blur!)
    const labelInput = card.querySelector<HTMLInputElement>('#bin-label-input');
    const clearLabelBtn = card.querySelector<HTMLButtonElement>('#btn-clear-label');
    const northWarnEl = card.querySelector<HTMLElement>('#label-north-warn');
    labelInput?.addEventListener('input', () => {
      const nextVal = sanitizeLabelText(labelInput.value);
      const target = this.getActiveBin();
      this.recordUndo('Edit bin label', `label:${target.id}`);
      target.labelText = nextVal;
      if (nextVal.length > 0 && !target.labelShelf) {
        target.labelShelf = true;
        target.labelShelfFull = this.state.labelStyle.shelfFull;
        const shelfCheckbox = card.querySelector<HTMLInputElement>('#toggle-label');
        if (shelfCheckbox) shelfCheckbox.checked = true;
        const activeWall = getLabelShelfWall(target);
        card.querySelectorAll<HTMLButtonElement>('.label-diagram [data-label-side]').forEach((btn) => {
          const s = btn.dataset.labelSide;
          const on = s === 'auto' ? (!target.labelSide || target.labelSide === 'auto') : s === activeWall;
          btn.classList.toggle('active', on);
          btn.setAttribute('aria-pressed', String(on));
        });
      }
      this.packCacheKey = '';
      this.saveState();

      if (clearLabelBtn) {
        clearLabelBtn.style.display = nextVal.length > 0 ? '' : 'none';
      }
      if (northWarnEl) {
        const wall = getLabelShelfWall(target);
        northWarnEl.style.display =
          target.labelShelf && clampNotchesForBin(target, target.notches)[wall] && nextVal.length > 0 ? '' : 'none';
      }

      // Safe dataset matching (never interpolates untrusted bin IDs into CSS selectors)
      this.root.querySelectorAll<HTMLElement>('[data-tile-label]').forEach((el) => {
        if (el.dataset.tileLabel !== target.id) return;
        el.textContent = nextVal;
        el.style.display = nextVal.length > 0 ? '' : 'none';
      });
      this.root.querySelectorAll<HTMLElement>('[data-list-label]').forEach((el) => {
        if (el.dataset.listLabel !== target.id) return;
        el.textContent = nextVal || target.name;
      });
      this.syncTopbarHistoryButtons();

      // Debounced 3D mesh refresh (leaves all DOM buttons intact)
      this.clearLabelDebounce();
      this.labelInputDebounce = window.setTimeout(() => {
        this.labelInputDebounce = null;
        this.renderViewport(false, this.getProjectPackResult());
        this.syncTopbarHistoryButtons();
      }, 110);
    });
    labelInput?.addEventListener('blur', () => {
      // Flush pending 3D update & history buttons in-place WITHOUT wiping innerHTML (prevents swallowing next button click!)
      if (this.labelInputDebounce !== null) {
        this.clearLabelDebounce();
        this.renderViewport(false, this.getProjectPackResult());
      }
      this.syncTopbarHistoryButtons();
    });
    clearLabelBtn?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.labelText = '';
      }, 'Clear bin label');
    });

    // Label wall map (Back / Front / Left / Right / Auto)
    card.querySelectorAll<HTMLButtonElement>('[data-label-side]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextSide = btn.dataset.labelSide as LabelSide;
        this.mutateActiveBin((b) => {
          b.labelSide = nextSide;
          if (!b.labelShelf) {
            b.labelShelf = true;
          }
        }, 'Change label side');
      });
    });

    // Label print style picker (Flush · AMS / Recessed / Sticker)
    card.querySelectorAll<HTMLButtonElement>('[data-label-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.labelMode as LabelMode;
        if (this.state.labelStyle.mode === nextMode) return;
        const desc =
          nextMode === 'flush'
            ? 'Flush AMS labels'
            : nextMode === 'recessed'
              ? 'Recessed labels'
              : 'Flat sticker labels';
        this.recordUndo(desc);
        this.state.labelStyle.mode = nextMode;
        this.packCacheKey = '';
        this.saveState();
        this.renderUI(false);
      });
    });

    // Height
    card.querySelector('#btn-height-full')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'full';
        b.useCustomU = false;
      }, 'Set Full height'),
    );
    card.querySelector('#btn-height-half')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'half';
        b.useCustomU = false;
      }, 'Set Half height'),
    );
    card.querySelector('#step-u-dec')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.useCustomU = true;
        b.customU = Math.max(2, b.customU - 1);
      }, 'Adjust height U'),
    );
    card.querySelector('#step-u-inc')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.useCustomU = true;
        b.customU = Math.min(12, b.customU + 1);
      }, 'Adjust height U'),
    );

    // Side notches master toggle + visual edge diagram
    card.querySelector<HTMLInputElement>('#toggle-notches-master')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.mutateActiveBin((b) => {
        if (!checked || !canHaveSideNotches(b)) {
          b.notches = { north: false, south: false, east: false, west: false };
          return;
        }
        const elig = getNotchEligibility(b);
        const preferNS = b.gridX >= b.gridY ? elig.north || elig.south : !(elig.east || elig.west);
        b.notches = clampNotchesForBin(
          b,
          preferNS
            ? { north: true, south: true, east: false, west: false }
            : { north: false, south: false, east: true, west: true },
        );
      }, 'Toggle side notches');
    });

    card.querySelector('#notch-all')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        const elig = getNotchEligibility(b);
        const eff = clampNotchesForBin(b, b.notches);
        const eligSides = (['north', 'south', 'east', 'west'] as const).filter((s) => elig[s]);
        const isAllEligible = eligSides.length > 0 && eligSides.every((s) => eff[s]);
        if (isAllEligible && eligSides.length > 2) {
          b.notches = clampNotchesForBin(
            b,
            b.gridX >= b.gridY
              ? { north: true, south: true, east: false, west: false }
              : { north: false, south: false, east: true, west: true },
          );
        } else {
          b.notches = clampNotchesForBin(b, { north: true, south: true, east: true, west: true });
        }
      }, 'Toggle all wall notches'),
    );
    card.querySelector('#wall-north')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        if (!getNotchEligibility(b).north) return;
        b.notches.north = !b.notches.north;
      }, 'Toggle back notch'),
    );
    card.querySelector('#wall-south')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        if (!getNotchEligibility(b).south) return;
        b.notches.south = !b.notches.south;
      }, 'Toggle front notch'),
    );
    card.querySelector('#wall-east')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        if (!getNotchEligibility(b).east) return;
        b.notches.east = !b.notches.east;
      }, 'Toggle right notch'),
    );
    card.querySelector('#wall-west')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        if (!getNotchEligibility(b).west) return;
        b.notches.west = !b.notches.west;
      }, 'Toggle left notch'),
    );

    // Interior & More accordion
    card.querySelector('#btn-accordion-adv')?.addEventListener('click', () => {
      this.advancedOpen = !this.advancedOpen;
      this.renderBinInspectorCard(card);
      card.querySelector<HTMLElement>('#btn-accordion-adv')?.focus({ preventScroll: true });
    });

    if (this.advancedOpen) {
      card.querySelector<HTMLInputElement>('#toggle-stackable')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.stackable = (e.target as HTMLInputElement).checked), 'Toggle stackable lip');
      });
      card.querySelector('#step-dx-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersX = Math.max(1, b.dividersX - 1)), 'Adjust dividers'),
      );
      card.querySelector('#step-dx-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersX = Math.min(6, b.dividersX + 1)), 'Adjust dividers'),
      );
      card.querySelector('#step-dy-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersY = Math.max(1, b.dividersY - 1)), 'Adjust dividers'),
      );
      card.querySelector('#step-dy-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersY = Math.min(6, b.dividersY + 1)), 'Adjust dividers'),
      );
      card.querySelector<HTMLInputElement>('#toggle-scoop')?.addEventListener('change', (e) => {
        const enabled = (e.target as HTMLInputElement).checked;
        if (!enabled) this.scoopAdvancedOpen = false;
        this.mutateActiveBin((b) => (b.floorScoop = enabled), 'Toggle floor scoop');
      });
      card.querySelector('#btn-scoop-adv')?.addEventListener('click', () => {
        this.scoopAdvancedOpen = !this.scoopAdvancedOpen;
        this.renderBinInspectorCard(card);
        card.querySelector<HTMLElement>('#btn-scoop-adv')?.focus({ preventScroll: true });
      });
      card.querySelector('#scoop-span-full')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.floorScoopFull = true), 'Scoop wall-to-wall'),
      );
      card.querySelector('#scoop-span-inset')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.floorScoopFull = false), 'Scoop tapered'),
      );
      const scoopRadiusSlider = card.querySelector<HTMLInputElement>('#scoop-radius-slider');
      if (scoopRadiusSlider) {
        let radiusUndoRecorded = false;
        scoopRadiusSlider.addEventListener('input', () => {
          const val = Math.max(4, Math.min(18, Math.round(Number(scoopRadiusSlider.value) || 12)));
          const active = this.getActiveBin();
          if (active.floorScoopRadius === val) return;
          if (!radiusUndoRecorded) {
            this.recordUndo('Adjust scoop radius');
            radiusUndoRecorded = true;
          }
          active.floorScoopRadius = val;
          const valEl = card.querySelector('#scoop-radius-val');
          if (valEl) valEl.textContent = `${val} mm`;
          const metaEl = card.querySelector('#scoop-adv-meta');
          if (metaEl) metaEl.textContent = `${active.floorScoopFull ? 'Full' : 'Tapered'} · ${val}mm`;
          this.renderViewport(false, this.getProjectPackResult());
        });
        scoopRadiusSlider.addEventListener('change', () => {
          radiusUndoRecorded = false;
          this.saveState();
        });
      }
      card.querySelector<HTMLInputElement>('#toggle-label')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.labelShelf = (e.target as HTMLInputElement).checked), 'Toggle label shelf');
      });
      card.querySelector('#label-span-full')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.labelShelfFull = true), 'Label shelf wall-to-wall'),
      );
      card.querySelector('#label-span-tab')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.labelShelfFull = false), 'Label shelf centered tab'),
      );
      card.querySelector('#step-qty-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.quantity = Math.max(1, b.quantity - 1)), 'Adjust copies'),
      );
      card.querySelector('#step-qty-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.quantity = Math.min(20, b.quantity + 1)), 'Adjust copies'),
      );
    }
    card.scrollTop = prevScrollTop;
  }

  /**
   * Step 3 Left Card: Auto-Arranged Slicer Plates (Bed size, Include Hardware, Plate Switcher, Plate STL/ZIP Export).
   */
  private renderPlatesControlCard(card: HTMLElement, pack: ProjectPackResult): void {
    const prevScrollTop = card.scrollTop;
    const bed = BED_PRESETS[this.state.bedPresetId];
    const plateCount = pack.plates.length;
    const activePlate = pack.plates[this.state.selectedPlateIndex] ?? null;

    let activePlateGrams = 0;
    if (activePlate) {
      for (const item of activePlate.items) {
        if (item.kind === 'bin' && item.bin) {
          activePlateGrams += this.getBinGeometry(item.bin).metrics.estimatedGrams;
        } else if (item.kind === 'baseplate' && item.tile) {
          activePlateGrams += estimateMeshGrams(this.getBaseplateTileMesh(item.tile, this.state.baseplate.style));
        } else if (item.kind === 'spacer' && item.spacer) {
          activePlateGrams += estimateMeshGrams(this.getSpacerMesh(item.spacer));
        }
      }
    }

    let totalGrams = 0;
    let totalItems = 0;
    for (const p of pack.plates) {
      totalItems += p.items.length;
      for (const item of p.items) {
        if (item.kind === 'bin' && item.bin) {
          totalGrams += this.getBinGeometry(item.bin).metrics.estimatedGrams;
        } else if (item.kind === 'baseplate' && item.tile) {
          totalGrams += estimateMeshGrams(this.getBaseplateTileMesh(item.tile, this.state.baseplate.style));
        } else if (item.kind === 'spacer' && item.spacer) {
          totalGrams += estimateMeshGrams(this.getSpacerMesh(item.spacer));
        }
      }
    }

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Printer Build Plate</span>
          <span class="field-meta">${bed.widthMm}×${bed.depthMm} mm</span>
        </div>

        <div class="bed-grid-4" style="margin-top:9px;">
          ${BED_PRESET_LIST.map(
            (b) => `
            <button type="button" class="bed-chip ${b.id === this.state.bedPresetId ? 'active' : ''}" data-step3-bed="${b.id}">
              <span>${b.label}</span>
              <small>${b.widthMm}×${b.depthMm}</small>
            </button>
          `,
          ).join('')}
        </div>

        ${
          this.state.baseplate.enabled
            ? `
          <div class="adv-row" style="margin-top:10px;">
            <span class="adv-row-label">Pack Baseplate &amp; Spacers</span>
            <label class="switch">
              <input id="toggle-pack-hardware" type="checkbox" aria-label="Include baseplate tiles and edge spacers on print plates" ${this.state.baseplate.includeInPlates ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        `
            : ''
        }

        ${
          this.state.labelStyle.mode === 'flush'
            ? `
          <div class="adv-row" style="margin-top:10px;">
            <span class="adv-row-label">AMS Label Color</span>
            <span class="field-meta" title="Flush AMS labels automatically use Black or White filament based on each bin's color">
              <span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:#FFFFFF;margin-right:2px;"></span><span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:#1E2024;margin-right:4px;"></span>Auto B/W
            </span>
          </div>
        `
            : ''
        }
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Auto-Arranged Plates</span>
          <span class="field-meta">${totalItems} parts · ~${Math.round(totalGrams)}g</span>
        </div>

        ${
          plateCount > 0
            ? `
          <div class="plate-chip-grid">
            ${pack.plates
              .map(
                (p, idx) => `
              <button
                type="button"
                class="plate-chip ${idx === this.state.selectedPlateIndex ? 'active' : ''}"
                data-plate-idx="${idx}"
              >
                <span>Plate ${idx + 1}</span>
                <small>${p.items.length} · ${Math.round(p.utilization * 100)}%</small>
              </button>
            `,
              )
              .join('')}
          </div>
          ${
            activePlate
              ? `
            <div class="drawer-fit-bar" style="margin:8px 0 0;">
              <div class="drawer-fit-main">
                <span>Plate ${this.state.selectedPlateIndex + 1} of ${plateCount}</span>
                <span>~${Math.round(activePlateGrams)}g PLA</span>
              </div>
              <div class="drawer-fit-sub">
                <span>${activePlate.items.length} parts · ${Math.round(activePlate.utilization * 100)}% bed area</span>
              </div>
            </div>
          `
              : ''
          }
        `
            : `<p class="muted-helper">No parts fit on the selected printer bed.</p>`
        }

        ${
          pack.oversized.length > 0
            ? `<div class="inline-note" style="margin-top:8px;">${ICONS.alert}<span>${pack.oversized.length} part${pack.oversized.length > 1 ? 's' : ''} exceed ${bed.widthMm}×${bed.depthMm} mm — choose a larger bed or resize.</span></div>`
            : ''
        }

        <div class="step-cta-stack">
          <button id="btn-step3-export-bambu" type="button" class="btn-export full-w" ${plateCount === 0 ? 'disabled' : ''}>
            ${ICONS.download}
            <span>${plateCount === 1 ? 'Export for Bambu Studio (.3mf)' : `Export ${plateCount} Plates to Bambu (.3mf)`}</span>
          </button>
          <button id="btn-step3-export-plates" type="button" class="quiet-outline-btn full-w" ${plateCount === 0 ? 'disabled' : ''}>
            ${ICONS.download}
            <span>${plateCount === 1 ? 'Export Packed Plate (.stl)' : `Export ${plateCount} Plates (.zip)`}</span>
          </button>
          ${
            plateCount > 1
              ? `<button id="btn-step3-export-active-plate" type="button" class="quiet-outline-btn full-w">Download Plate ${this.state.selectedPlateIndex + 1} Only (.stl)</button>`
              : ''
          }
          <button id="btn-back-to-configure" type="button" class="quiet-outline-btn full-w">${ICONS.arrowLeft} Back to Configure Bins</button>
        </div>
      </div>
    `;

    card.querySelectorAll<HTMLButtonElement>('[data-step3-bed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.bedPresetId = btn.dataset.step3Bed as BedPresetId;
        this.state.selectedPlateIndex = 0;
        this.packCacheKey = '';
        this.saveState();
        this.renderUI(true);
      });
    });

    card.querySelector<HTMLInputElement>('#toggle-pack-hardware')?.addEventListener('change', (e) => {
      this.recordUndo('Toggle hardware in plates');
      this.state.baseplate.includeInPlates = (e.target as HTMLInputElement).checked;
      this.state.selectedPlateIndex = 0;
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
    });

    card.querySelectorAll<HTMLButtonElement>('[data-plate-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.selectedPlateIndex = Number(btn.dataset.plateIdx) || 0;
        this.saveState();
        this.renderUI(false);
      });
    });

    card.querySelector('#btn-step3-export-bambu')?.addEventListener('click', () => this.exportProjectBambu3mf(pack));
    card.querySelector('#btn-step3-export-plates')?.addEventListener('click', () => this.exportPackedPlates(pack));
    card.querySelector('#btn-step3-export-active-plate')?.addEventListener('click', () =>
      this.exportSinglePlate(pack, this.state.selectedPlateIndex),
    );
    card.querySelector('#btn-back-to-configure')?.addEventListener('click', () => this.setWorkflowStep('configure'));

    card.scrollTop = prevScrollTop;
  }

  private renderRightCard(pack: ProjectPackResult): void {
    const card = this.root.querySelector<HTMLElement>('#right-planner')!;
    card.style.display = 'block';

    if (this.state.mode !== 'multi') {
      this.renderRightSingleShapePainter(card);
      return;
    }

    if (this.state.workflowStep === 'plan') {
      this.renderRightDrawerPlanner(card);
    } else if (this.state.workflowStep === 'configure') {
      this.renderRightConfigurePanel(card);
    } else {
      this.renderRightIndividualExports(card, pack);
    }
  }

  /**
   * Single-Bin Right Card: Interactive 7×7 Shape Painter (Freeform Paint / Carve).
   */
  private renderRightSingleShapePainter(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const bin = this.state.singleBin;
    const cellCount = getBinCells(bin).length;
    const shapeLabel = describeBinShape(bin);

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">Bin Shape</span>
            <span class="field-meta" style="margin-left:5px;">${escapeHtml(shapeLabel)} · ${cellCount}u</span>
          </div>
          <div class="header-icon-actions">
            <button id="btn-single-rotate" type="button" class="mini-icon-btn" title="Rotate 90° (R)" aria-label="Rotate bin 90 degrees">${ICONS.rotateCw}</button>
          </div>
        </div>

        <div class="shape-axis-cue" aria-hidden="true">
          <span>${(() => {
            const wall = getLabelShelfWall(bin);
            const isAuto = !bin.labelSide || bin.labelSide === 'auto';
            const tag =
              wall === 'east'
                ? 'Right (+X)'
                : wall === 'west'
                  ? 'Left (−X)'
                  : wall === 'south'
                    ? 'Front (−Y)'
                    : 'Back (+Y)';
            return `Label: ${tag}${isAuto ? ' · Short' : ''}`;
          })()}</span>
          <span>7×7 max</span>
        </div>

        <div id="single-shape-grid-mount"></div>

        <div class="shape-axis-cue bottom" aria-hidden="true">
          <span>Front (−Y · Scoop)</span>
        </div>

        <p class="drawer-hint">Drag to draw L, T, U, or + shapes — or click cells to add &amp; carve.</p>
      </div>
    `;

    const mount = card.querySelector<HTMLElement>('#single-shape-grid-mount')!;
    renderSingleShapeGrid(mount, bin, {
      onApplyShape: (gridX, gridY, cells, actionLabel) =>
        this.applySingleBinShape(gridX, gridY, cells, actionLabel),
      onNotice: (msg) => this.showToast(msg),
    });

    card.querySelector('#btn-single-rotate')?.addEventListener('click', () => this.rotateActiveBinCW());

    card.scrollTop = prevScroll;
  }

  private applySingleBinShape(
    gridX: number,
    gridY: number,
    cells?: CellCoord[],
    actionLabel = 'Draw bin shape',
  ): void {
    const clampedX = Math.max(1, Math.min(7, gridX));
    const clampedY = Math.max(1, Math.min(7, gridY));
    const isCustom = Boolean(cells && cells.length > 0 && cells.length < clampedX * clampedY);
    const nextCells = isCustom ? cells!.map(([cx, cy]): CellCoord => [cx, cy]) : undefined;

    this.mutateActiveBin(
      (b) => {
        b.gridX = clampedX;
        b.gridY = clampedY;
        b.cells = nextCells;
        b.notches = clampNotchesForBin(b, b.notches);
        b.name = `${describeBinShape(b)} Bin`;
      },
      actionLabel,
      true,
    );
  }

  private renderStackIssueBanner(): string {
    const stackIssues = computeStackValidationIssues(
      this.state.bins,
      this.state.drawerCols,
      this.state.drawerRows,
      this.state.heightSystem,
      this.state.drawerHeightMm,
      getBaseplateFloorZ(this.state.baseplate),
    );
    if (stackIssues.length === 0) return '';
    const issue = stackIssues[0];
    const hasSupportFix = issue.kind === 'unsupported' || issue.kind === 'uneven';
    return `
      <div class="inline-note stack-issue-note">
        ${ICONS.alert}
        <span class="inline-note-text">${escapeHtml(issue.message)}</span>
        ${
          hasSupportFix
            ? `<button id="btn-fix-stack-issues" type="button" class="inline-fix-btn">Fix</button>`
            : ''
        }
      </div>
    `;
  }

  private fixStackValidationIssues(): void {
    const cols = this.state.drawerCols;
    const rows = this.state.drawerRows;
    const issues = computeStackValidationIssues(
      this.state.bins,
      cols,
      rows,
      this.state.heightSystem,
      this.state.drawerHeightMm,
      getBaseplateFloorZ(this.state.baseplate),
    ).filter((i) => i.kind === 'unsupported' || i.kind === 'uneven');

    if (issues.length === 0) return;

    this.recordUndo('Fix Layer 2 stack support');
    const sup = getCellSupportMap(this.state.bins, cols, rows, this.state.heightSystem);
    const supportZMap = new Map<string, number>();
    for (const [k, info] of sup) {
      if (info.canStack) supportZMap.set(k, info.stackZ);
    }

    const badIds = new Set(issues.map((i) => i.binId));
    let movedToL1 = 0;
    let repackedL2 = 0;

    if (supportZMap.size > 0) {
      const l1 = getLayerBins(this.state.bins, 0);
      const l2 = getLayerBins(this.state.bins, 1);
      const opt = optimizeDrawerLayout(l2, cols, rows, supportZMap);
      const fixedL2 = opt.bins.map((b) => {
        if (b.drawerX !== null && b.drawerY !== null) {
          if (badIds.has(b.id)) repackedL2++;
          return b;
        }
        // Any still-unplaced L2 bin moves cleanly to Layer 1
        const openL1 = findOpenLayerSlot(l1, cols, rows, b.gridX, b.gridY, 0, this.state.heightSystem, b.id, b.cells);
        movedToL1++;
        return {
          ...b,
          drawerLayer: 0 as DrawerLayer,
          drawerX: openL1 ? openL1.x : null,
          drawerY: openL1 ? openL1.y : null,
        };
      });
      this.state.bins = [...l1, ...fixedL2];
    } else {
      for (const b of this.state.bins) {
        if (!badIds.has(b.id)) continue;
        const openL1 = findOpenLayerSlot(
          this.state.bins,
          cols,
          rows,
          b.gridX,
          b.gridY,
          0,
          this.state.heightSystem,
          b.id,
          b.cells,
        );
        b.drawerLayer = 0;
        b.drawerX = openL1 ? openL1.x : null;
        b.drawerY = openL1 ? openL1.y : null;
        movedToL1++;
      }
      this.state.activeLayer = 0;
    }

    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      movedToL1 > 0
        ? `Moved ${movedToL1} unsupported tray${movedToL1 === 1 ? '' : 's'} to Layer 1`
        : `Repacked ${repackedL2 || issues.length} Layer 2 tray${repackedL2 === 1 ? '' : 's'} onto Half support`,
    );
  }

  /**
   * Step 1 Right Card: 2-Layer Stacked Drawer Planner (Bottom / Top switcher, 2D Grid, Autofill, Optimize).
   */
  private renderRightDrawerPlanner(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const layer = this.state.activeLayer;
    const cols = this.state.drawerCols;
    const rows = this.state.drawerRows;
    const layer1Bins = getLayerBins(this.state.bins, 0);
    const layer2Bins = getLayerBins(this.state.bins, 1);
    const activeLayerBins = layer === 0 ? layer1Bins : layer2Bins;

    const supportMap = getCellSupportMap(this.state.bins, cols, rows, this.state.heightSystem);
    let stackableSupportCells = 0;
    for (const sup of supportMap.values()) {
      if (sup.canStack) stackableSupportCells++;
    }

    const totalCells = layer === 0 ? cols * rows : stackableSupportCells;
    let filledCells = 0;
    for (const b of activeLayerBins) {
      if (!isBinInsideDrawer(b, cols, rows)) continue;
      filledCells += getBinOccupiedDrawerCells(b).length;
    }
    const emptyCells = Math.max(0, totalCells - filledCells);
    const fillPct = totalCells > 0 ? Math.round((filledCells / totalCells) * 100) : 0;

    const placedActive = activeLayerBins.filter((b) => isBinInsideDrawer(b, cols, rows)).length;
    const unplacedActive = activeLayerBins.length - placedActive;
    const stackBannerHtml = this.renderStackIssueBanner();

    const stratLabels: Record<AutofillStrategy, string> = {
      balanced: 'Balanced',
      large: 'Large trays',
      compact: 'Compact',
    };

    card.innerHTML = `
      <div class="card-section drawer-card-body">
        <div class="row-between">
          <div class="pill-segmented layer-seg" role="group" aria-label="Drawer layer">
            <button id="btn-layer-0" type="button" class="${layer === 0 ? 'active' : ''}">
              Layer 1 <small>${layer1Bins.length}</small>
            </button>
            <button id="btn-layer-1" type="button" class="${layer === 1 ? 'active' : ''}">
              Layer 2 <small>${layer2Bins.length}</small>
            </button>
          </div>
          ${
            layer2Bins.length > 0
              ? `
            <button id="btn-explode-layers" type="button" class="soft-chip ${this.state.explodeLayers ? 'active' : ''}" title="Explode Layer 2 vertically in 3D (E)">
              ${ICONS.layers} Explode
            </button>
          `
              : `<span class="drawer-summary-pct">${fillPct}%</span>`
          }
        </div>

        ${
          layer === 1 && stackableSupportCells === 0
            ? `<div class="inline-note">${ICONS.alert}<span>Add stackable Half-height trays on Layer 1 first to unlock Layer 2 stacking.</span></div>`
            : ''
        }

        <div id="drawer-grid-mount"></div>
        <p class="drawer-hint">
          ${
            layer === 0
              ? 'Drag empty cells to draw · Click tray to select'
              : 'Drag highlighted Half-tray cells to stack on Layer 2'
          }
        </p>

        ${
          unplacedActive > 0
            ? `<div class="inline-note">${ICONS.alert}<span>${unplacedActive} tray${unplacedActive > 1 ? 's' : ''} outside drawer — click Optimize.</span></div>`
            : ''
        }

        ${stackBannerHtml}

        <div class="drawer-action-bar">
          <div class="autofill-split-wrap" id="autofill-split-wrap">
            <div class="autofill-split">
              <button id="btn-drawer-autofill" type="button" class="btn-autofill-main" ${layer === 1 && stackableSupportCells === 0 ? 'disabled' : ''} title="Autofill ${layer === 0 ? 'Layer 1' : 'Layer 2'} (${stratLabels[this.state.autofillStrategy]})">
                ${ICONS.sparkles}<span>${emptyCells > 0 ? 'Autofill' : 'Refill'}</span>
              </button>
              <button id="btn-autofill-menu" type="button" class="btn-autofill-caret" aria-label="Autofill options" aria-expanded="${this.autofillMenuOpen}" title="Autofill style: ${stratLabels[this.state.autofillStrategy]}">
                ${ICONS.chevronDown}
              </button>
            </div>
          </div>

          <button id="btn-drawer-optimize" type="button" class="quiet-outline-btn" ${activeLayerBins.length === 0 ? 'disabled' : ''} title="Repack active layer tightly">
            ${ICONS.optimize}<span>Optimize</span>
          </button>

          <button id="btn-drawer-clear" type="button" class="quiet-outline-btn icon-only danger-outline" ${activeLayerBins.length === 0 ? 'disabled' : ''} title="${layer === 0 ? 'Clear all trays from drawer' : 'Clear Layer 2 trays'}" aria-label="${layer === 0 ? 'Clear drawer' : 'Clear Layer 2'}">
            ${ICONS.trash}
          </button>
        </div>

        ${
          this.autofillMenuOpen
            ? `
          <div class="autofill-popover autofill-inline-menu" role="menu" aria-label="Autofill style options">
            <div class="export-pop-heading" role="presentation">Fill Style</div>
            <button type="button" role="menuitem" class="af-menu-item ${this.state.autofillStrategy === 'balanced' ? 'active' : ''}" data-af-strat="balanced">Balanced <small>Mixed</small></button>
            <button type="button" role="menuitem" class="af-menu-item ${this.state.autofillStrategy === 'large' ? 'active' : ''}" data-af-strat="large">Large <small>Fewest</small></button>
            <button type="button" role="menuitem" class="af-menu-item ${this.state.autofillStrategy === 'compact' ? 'active' : ''}" data-af-strat="compact">Compact <small>Small parts</small></button>
            ${
              emptyCells > 0
                ? `<div class="af-menu-sep" role="separator"></div><button id="btn-drawer-refill-all" type="button" role="menuitem" class="af-menu-item">Refill active layer</button>`
                : ''
            }
          </div>
        `
            : ''
        }

        <button id="btn-next-configure" type="button" class="btn-step-next">
          <span>Next: Configure Bins</span>
          ${ICONS.arrowRight}
        </button>
      </div>
    `;

    card.querySelector('#btn-fix-stack-issues')?.addEventListener('click', () => this.fixStackValidationIssues());
    card.querySelector('#btn-layer-0')?.addEventListener('click', () => this.setActiveLayer(0));
    card.querySelector('#btn-layer-1')?.addEventListener('click', () => this.setActiveLayer(1));
    card.querySelector('#btn-explode-layers')?.addEventListener('click', () => {
      this.state.explodeLayers = !this.state.explodeLayers;
      this.saveState();
      this.renderUI(false);
    });

    card.querySelector('#btn-drawer-autofill')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.runDrawerAutofill(emptyCells === 0);
    });
    card.querySelector('#btn-autofill-menu')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.autofillMenuOpen = !this.autofillMenuOpen;
      this.renderRightDrawerPlanner(card);
      card.querySelector<HTMLElement>('#btn-autofill-menu')?.focus({ preventScroll: true });
    });
    card.querySelectorAll<HTMLButtonElement>('[data-af-strat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.autofillStrategy = btn.dataset.afStrat as AutofillStrategy;
        this.autofillMenuOpen = false;
        this.saveState();
        this.renderRightDrawerPlanner(card);
        this.showToast(`Autofill style: ${stratLabels[this.state.autofillStrategy]}`);
      });
    });
    card.querySelector('#btn-drawer-refill-all')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.runDrawerAutofill(true);
    });
    card.querySelector('#btn-drawer-optimize')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.runDrawerOptimize();
    });
    card.querySelector('#btn-drawer-clear')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.clearActiveDrawerLayer();
    });
    card.querySelector('#btn-next-configure')?.addEventListener('click', () => this.setWorkflowStep('configure'));

    const mount = card.querySelector<HTMLElement>('#drawer-grid-mount')!;
    renderDrawerGrid(
      mount,
      cols,
      rows,
      this.state.bins,
      this.state.selectedBinId,
      this.state.heightSystem,
      {
        onSelectBin: (binId) => {
          this.state.selectedBinId = binId;
          this.saveState();
          this.renderUI(false);
        },
        onCreateShapeAt: (x, y, w, h, cells) => {
          this.recordUndo(`Draw ${describeBinShape({ gridX: w, gridY: h, cells })} tray`);
          const cur = this.getActiveBin();
          const color = pickNextBinColor(this.state.bins);
          const shapeLabel = describeBinShape({ gridX: w, gridY: h, cells });

          // Layer 2 bins safely default to Half height in Trycer mode so stacked pair = Full height
          const heightPreset = layer === 1 ? 'half' : cur.heightPreset;
          const useCustomU = layer === 1 ? false : cur.useCustomU;
          const customU = layer === 1 ? GF.STANDARD_HALF_U : cur.customU;

          const next = createDefaultBin({
            name: `${shapeLabel} Tray`,
            gridX: w,
            gridY: h,
            cells,
            heightPreset,
            useCustomU,
            customU,
            stackable: cur.stackable,
            labelShelfFull: this.state.labelStyle.shelfFull,
            color,
            drawerX: x,
            drawerY: y,
            drawerLayer: layer,
          });
          this.state.bins.push(next);
          this.state.selectedBinId = next.id;
          this.packCacheKey = '';
          this.saveState();
          this.renderUI(false);
          this.showToast(`Created ${shapeLabel} tray on Layer ${layer + 1}`);
        },
      },
      {
        activeLayer: layer,
        allBins: this.state.bins,
      },
    );
    card.scrollTop = prevScroll;
  }

  /**
   * Step 2 Right Card: Layer-Grouped Bin Selector + Uniform Label Style Controls.
   */
  private renderRightConfigurePanel(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const ls = this.state.labelStyle;
    const l1Bins = getLayerBins(this.state.bins, 0);
    const l2Bins = getLayerBins(this.state.bins, 1);
    const stackBannerHtml = this.renderStackIssueBanner();

    const renderBinRows = (list: BinConfig[]) =>
      list
        .map((b) => {
          const selected = b.id === this.state.selectedBinId;
          const labelStr = b.labelText.trim() || b.name;
          const hTag =
            this.state.heightSystem === 'trycer'
              ? b.heightPreset === 'full'
                ? 'Full'
                : 'Half'
              : `${b.useCustomU ? b.customU : b.heightPreset === 'full' ? 6 : 3}U`;
          return `
            <div class="bin-list-row ${selected ? 'selected' : ''}">
              <button type="button" class="bin-list-select-btn" data-select-bin-id="${escapeHtml(b.id)}">
                <span class="bin-dot" style="background:${b.color}"></span>
                <span class="bin-list-name" data-list-label="${escapeHtml(b.id)}">${escapeHtml(labelStr)}</span>
                <span class="bin-list-meta">${escapeHtml(describeBinShape(b))} · ${hTag}</span>
              </button>
            </div>
          `;
        })
        .join('');

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Drawer Trays (${this.state.bins.length})</span>
          <button id="btn-focus-selected" type="button" class="soft-chip ${this.focusSelectedBin ? 'active' : ''}" title="Isolate selected tray in 3D">
            ${this.focusSelectedBin ? 'Show Drawer' : 'Focus Tray'}
          </button>
        </div>

        ${stackBannerHtml ? `<div style="margin-top:8px;">${stackBannerHtml}</div>` : ''}

        <div class="bin-selector-list">
          ${l2Bins.length > 0 ? `<div class="list-group-tag">Layer 1 · Bottom (${l1Bins.length})</div>` : ''}
          ${renderBinRows(l1Bins)}
          ${
            l2Bins.length > 0
              ? `<div class="list-group-tag" style="margin-top:6px;">Layer 2 · Top (${l2Bins.length})</div>${renderBinRows(l2Bins)}`
              : ''
          }
        </div>
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">${ICONS.tag} Uniform Label Style</span>
          <span class="field-meta">All trays</span>
        </div>

        <div class="uniform-label-controls">
          <div class="pill-segmented quiet-sub-seg three-col" role="group" aria-label="Uniform label mode">
            <button id="ls-mode-flush" type="button" class="${ls.mode === 'flush' ? 'active' : ''}">Flush · AMS</button>
            <button id="ls-mode-recessed" type="button" class="${ls.mode === 'recessed' ? 'active' : ''}">Recessed</button>
            <button id="ls-mode-flat" type="button" class="${ls.mode === 'flat' ? 'active' : ''}">Sticker</button>
          </div>

          <div class="adv-row">
            <span class="adv-row-label">Alignment</span>
            <div class="pill-segmented mini-unit-seg" role="group" aria-label="Label text alignment">
              <button id="ls-align-center" type="button" class="${ls.align === 'center' ? 'active' : ''}">Center</button>
              <button id="ls-align-left" type="button" class="${ls.align === 'left' ? 'active' : ''}">Left</button>
            </div>
          </div>

          <div class="adv-row">
            <span class="adv-row-label">Text Height</span>
            <div class="stepper compact" role="group" aria-label="Uniform label text size">
              <button id="ls-size-dec" type="button" aria-label="Decrease label text height" ${ls.fontSizeMm <= 4.0 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${ls.fontSizeMm.toFixed(1)}</span>
              <button id="ls-size-inc" type="button" aria-label="Increase label text height" ${ls.fontSizeMm >= 7.0 ? 'disabled' : ''}>+</button>
            </div>
          </div>

          <div class="adv-row">
            <span class="adv-row-label">Shelf Span</span>
            <div class="pill-segmented mini-unit-seg" role="group" aria-label="Uniform shelf span">
              <button id="ls-span-full" type="button" class="${ls.shelfFull ? 'active' : ''}">Full</button>
              <button id="ls-span-tab" type="button" class="${!ls.shelfFull ? 'active' : ''}">Tab</button>
            </div>
          </div>

          ${
            ls.mode === 'flush'
              ? `
            <div class="adv-row">
              <span class="adv-row-label">Label Contrast</span>
              <span class="field-meta" title="Automatically chooses Black or White based on each bin's color">
                <span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:#FFFFFF;margin-right:2px;"></span><span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:#1E2024;margin-right:4px;"></span>Auto B/W
              </span>
            </div>
          `
              : ''
          }

          <button id="btn-apply-labels-all" type="button" class="quiet-outline-btn full-w">
            ${ICONS.check} Apply Label Shelf to All Trays
          </button>
        </div>

        <div class="step-nav-row">
          <button id="btn-back-plan" type="button" class="quiet-outline-btn">${ICONS.arrowLeft} Plan</button>
          <button id="btn-next-export" type="button" class="btn-step-next compact-next">
            <span>Arrange &amp; Export</span>
            ${ICONS.arrowRight}
          </button>
        </div>
      </div>
    `;

    card.querySelector('#btn-fix-stack-issues')?.addEventListener('click', () => this.fixStackValidationIssues());
    card.querySelector('#btn-focus-selected')?.addEventListener('click', () => {
      this.focusSelectedBin = !this.focusSelectedBin;
      this.renderUI(true);
    });

    card.querySelectorAll<HTMLButtonElement>('[data-select-bin-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.selectBinId!;
        const found = this.state.bins.find((b) => b.id === id);
        if (!found) return;
        this.state.selectedBinId = id;
        this.state.activeLayer = found.drawerLayer ?? 0;
        this.saveState();
        this.renderUI(this.focusSelectedBin);
      });
    });

    const updateLabelStyle = (fn: () => void, label: string) => {
      this.recordUndo(label);
      fn();
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
    };

    card.querySelector('#ls-mode-flush')?.addEventListener('click', () => {
      if (this.state.labelStyle.mode === 'flush') return;
      updateLabelStyle(() => (this.state.labelStyle.mode = 'flush'), 'Flush AMS labels');
    });
    card.querySelector('#ls-mode-recessed')?.addEventListener('click', () => {
      if (this.state.labelStyle.mode === 'recessed') return;
      updateLabelStyle(() => (this.state.labelStyle.mode = 'recessed'), 'Recessed labels');
    });
    card.querySelector('#ls-mode-flat')?.addEventListener('click', () => {
      if (this.state.labelStyle.mode === 'flat') return;
      updateLabelStyle(() => (this.state.labelStyle.mode = 'flat'), 'Flat sticker labels');
    });
    card.querySelector('#ls-align-center')?.addEventListener('click', () => {
      if (this.state.labelStyle.align === 'center') return;
      updateLabelStyle(() => (this.state.labelStyle.align = 'center'), 'Center label alignment');
    });
    card.querySelector('#ls-align-left')?.addEventListener('click', () => {
      if (this.state.labelStyle.align === 'left') return;
      updateLabelStyle(() => (this.state.labelStyle.align = 'left'), 'Left label alignment');
    });
    card.querySelector('#ls-size-dec')?.addEventListener('click', () => {
      updateLabelStyle(
        () => (this.state.labelStyle.fontSizeMm = Math.max(4.0, Math.round((this.state.labelStyle.fontSizeMm - 0.4) * 10) / 10)),
        'Decrease label size',
      );
    });
    card.querySelector('#ls-size-inc')?.addEventListener('click', () => {
      updateLabelStyle(
        () => (this.state.labelStyle.fontSizeMm = Math.min(7.0, Math.round((this.state.labelStyle.fontSizeMm + 0.4) * 10) / 10)),
        'Increase label size',
      );
    });
    card.querySelector('#ls-span-full')?.addEventListener('click', () => {
      if (this.state.labelStyle.shelfFull) return;
      updateLabelStyle(() => (this.state.labelStyle.shelfFull = true), 'Full shelf default');
    });
    card.querySelector('#ls-span-tab')?.addEventListener('click', () => {
      if (!this.state.labelStyle.shelfFull) return;
      updateLabelStyle(() => (this.state.labelStyle.shelfFull = false), 'Tab shelf default');
    });
    card.querySelector('#btn-apply-labels-all')?.addEventListener('click', () => {
      this.recordUndo('Apply short-side label shelf to all');
      let applied = 0;
      for (const b of this.state.bins) {
        b.labelShelf = true;
        b.labelShelfFull = this.state.labelStyle.shelfFull;
        if (!clampNotchesForBin(b, b.notches)[getLabelShelfWall(b)]) applied++;
      }
      this.saveState();
      this.renderUI(false);
      this.showToast(`Applied uniform label shelf to ${applied} tray${applied === 1 ? '' : 's'}`);
    });

    card.querySelector('#btn-back-plan')?.addEventListener('click', () => this.setWorkflowStep('plan'));
    card.querySelector('#btn-next-export')?.addEventListener('click', () => this.setWorkflowStep('export'));

    card.scrollTop = prevScroll;
  }

  /**
   * Step 3 Right Card: Individual Part Exports (Full Control) + 1:1 Label Sheet SVG.
   */
  private renderRightIndividualExports(card: HTMLElement, _pack: ProjectPackResult): void {
    const prevScroll = card.scrollTop;
    const { tiles, spacers } = this.getDrawerHardware();
    const labeledCount = this.state.bins.filter((b) => b.labelText.trim().length > 0).length;
    const totalIndividual = this.state.bins.length + tiles.length + spacers.length;

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Individual Exports</span>
          <span class="field-meta">${totalIndividual} files</span>
        </div>
        <p class="muted-helper" style="margin-top:4px;">Download every tray, baseplate tile, or spacer individually for full slicer control.</p>

        <div class="step-cta-stack" style="margin-top:8px;">
          <button id="btn-ind-export-zip" type="button" class="quiet-outline-btn full-w">
            ${ICONS.download} <span>All Parts Individual (.zip)</span>
          </button>
          <button id="btn-ind-export-labels" type="button" class="quiet-outline-btn full-w" ${labeledCount === 0 ? 'disabled' : ''}>
            ${ICONS.tag} <span>1:1 Printable Labels (${labeledCount} .svg)</span>
          </button>
        </div>

        <div class="individual-parts-list">
          <div class="list-group-tag">Trays (${this.state.bins.length})</div>
          ${this.state.bins
            .map((b) => {
              const title = b.labelText.trim() ? `${b.labelText.trim()} · ${describeBinShape(b)}` : `${b.name}`;
              return `
                <div class="ind-part-row">
                  <div class="ind-part-info">
                    <span class="bin-dot" style="background:${b.color}"></span>
                    <span class="ind-part-name">${escapeHtml(title)}</span>
                    ${b.quantity > 1 ? `<span class="ind-part-qty">×${b.quantity}</span>` : ''}
                  </div>
                  <div class="ind-dl-group">
                    <button type="button" class="ind-dl-btn bambu-tag" data-dl-bin-bambu="${escapeHtml(b.id)}" aria-label="Download ${escapeHtml(title)} Bambu 3MF">3MF</button>
                    <button type="button" class="ind-dl-btn" data-dl-bin="${escapeHtml(b.id)}" aria-label="Download ${escapeHtml(title)} STL">STL</button>
                  </div>
                </div>
              `;
            })
            .join('')}

          ${
            tiles.length > 0
              ? `
            <div class="list-group-tag" style="margin-top:8px;">Baseplate Tiles (${tiles.length})</div>
            ${tiles
              .map(
                (t) => `
              <div class="ind-part-row">
                <div class="ind-part-info">
                  <span class="bin-dot" style="background:${BASEPLATE_PREVIEW_COLOR}"></span>
                  <span class="ind-part-name">${escapeHtml(t.label)}</span>
                  <span class="ind-part-qty">${t.widthMm}×${t.depthMm}</span>
                </div>
                <button type="button" class="ind-dl-btn" data-dl-tile="${escapeHtml(t.id)}" aria-label="Download ${escapeHtml(t.label)} STL">STL</button>
              </div>
            `,
              )
              .join('')}
          `
              : ''
          }

          ${
            spacers.length > 0
              ? `
            <div class="list-group-tag" style="margin-top:8px;">Edge Spacers (${spacers.length})</div>
            ${spacers
              .map(
                (s) => `
              <div class="ind-part-row">
                <div class="ind-part-info">
                  <span class="bin-dot" style="background:${SPACER_PREVIEW_COLOR}"></span>
                  <span class="ind-part-name">${escapeHtml(s.label)}</span>
                  <span class="ind-part-qty">${s.widthMm.toFixed(1)}×${s.depthMm.toFixed(1)}</span>
                </div>
                <button type="button" class="ind-dl-btn" data-dl-spacer="${escapeHtml(s.id)}" aria-label="Download ${escapeHtml(s.label)} STL">STL</button>
              </div>
            `,
              )
              .join('')}
          `
              : ''
          }
        </div>
      </div>
    `;

    card.querySelector('#btn-ind-export-zip')?.addEventListener('click', () => this.exportAllIndividualZip());
    card.querySelector('#btn-ind-export-labels')?.addEventListener('click', () => this.exportLabelSheet());

    card.querySelectorAll<HTMLButtonElement>('[data-dl-bin-bambu]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = this.state.bins.find((x) => x.id === btn.dataset.dlBinBambu);
        if (b) this.exportSingleBin3mf(b);
      });
    });
    card.querySelectorAll<HTMLButtonElement>('[data-dl-bin]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = this.state.bins.find((x) => x.id === btn.dataset.dlBin);
        if (b) this.exportSingleBin(b);
      });
    });
    card.querySelectorAll<HTMLButtonElement>('[data-dl-tile]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = tiles.find((x) => x.id === btn.dataset.dlTile);
        if (!t) return;
        const mesh = this.getBaseplateTileMesh(t, this.state.baseplate.style);
        const file = `gridfinity_baseplate_${t.cols}x${t.rows}_${this.state.baseplate.style}.stl`;
        triggerBlobDownload(meshToBinaryStl(mesh, t.label), file, 'model/stl');
        this.showToast(`Exported ${file}`);
      });
    });
    card.querySelectorAll<HTMLButtonElement>('[data-dl-spacer]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = spacers.find((x) => x.id === btn.dataset.dlSpacer);
        if (!s) return;
        const mesh = this.getSpacerMesh(s);
        const file = `gridfinity_spacer_${s.edge}_${s.segmentIndex + 1}.stl`;
        triggerBlobDownload(meshToBinaryStl(mesh, s.label), file, 'model/stl');
        this.showToast(`Exported ${file}`);
      });
    });

    card.scrollTop = prevScroll;
  }

  private cycleSelectedBin(delta: number): void {
    if (this.state.bins.length <= 1) return;
    const idx = this.state.bins.findIndex((b) => b.id === this.state.selectedBinId);
    const nextIdx = (idx + delta + this.state.bins.length) % this.state.bins.length;
    const next = this.state.bins[nextIdx];
    this.state.selectedBinId = next.id;
    this.state.activeLayer = next.drawerLayer ?? 0;
    this.saveState();
    this.renderUI(this.focusSelectedBin);
  }

  private applyDrawerDimensions(widthMm: number, depthMm: number, heightMm: number | null): void {
    const maxDimMm = MAX_DRAWER_CELLS * GF.PITCH + 40;
    const clampedW = Math.round(Math.max(42, Math.min(maxDimMm, widthMm)) * 10) / 10;
    const clampedD = Math.round(Math.max(42, Math.min(maxDimMm, depthMm)) * 10) / 10;
    const clampedH =
      heightMm !== null && Number.isFinite(heightMm) && heightMm > 0
        ? Math.round(Math.max(18, Math.min(300, heightMm)) * 10) / 10
        : null;

    // Guard against no-op edits (prevents recording fake Undo steps and unnecessary re-renders)
    if (
      clampedW === this.state.drawerWidthMm &&
      clampedD === this.state.drawerDepthMm &&
      clampedH === this.state.drawerHeightMm
    ) {
      return;
    }

    this.recordUndo('Resize drawer');
    const floorZ = getBaseplateFloorZ(this.state.baseplate);
    const fit = computeDrawerFit(
      clampedW,
      clampedD,
      clampedH,
      this.getActiveBin().stackable,
      floorZ,
    );
    this.state.drawerWidthMm = fit.widthMm;
    this.state.drawerDepthMm = fit.depthMm;
    this.state.drawerHeightMm = fit.heightMm;
    this.state.drawerCols = fit.cols;
    this.state.drawerRows = fit.rows;
    this.packCacheKey = '';
    this.saveState();

    // Update left card summary stats in-place so the dimension <input> elements stay mounted
    // and Tab/Click between Width -> Depth -> Height never loses focus or leaks keystrokes!
    const leftCard = this.root.querySelector<HTMLElement>('#left-inspector');
    const fitBar = leftCard?.querySelector<HTMLElement>('#drawer-fit-bar');
    if (fitBar) {
      const unit = this.state.drawerUnit;
      const slackLabel =
        fit.slackWidthMm >= 0.5 || fit.slackDepthMm >= 0.5
          ? `${mmToUnit(fit.slackWidthMm, unit)}${unit} W · ${mmToUnit(fit.slackDepthMm, unit)}${unit} D slack`
          : 'Exact 42 mm fit (no slack)';
      let heightNote = '';
      if (fit.heightMm !== null) {
        if (this.state.heightSystem === 'trycer') {
          heightNote = fit.fitsTrycerFull
            ? 'Fits Full & 2× Half stacked'
            : fit.fitsTrycerHalf
              ? '<span class="drawer-fit-warn">Half height only</span>'
              : '<span class="drawer-fit-warn">Too shallow (&lt;35.4mm)</span>';
        } else if (fit.maxStandardU !== null) {
          heightNote =
            fit.maxStandardU >= 2
              ? `Max height ≤ ${fit.maxStandardU}U`
              : '<span class="drawer-fit-warn">Too shallow (&lt;2U)</span>';
        }
      }
      fitBar.innerHTML = `
        <div class="drawer-fit-main">
          <span>${fit.cols} × ${fit.rows} Gridfinity Grid</span>
          <span>${fit.gridWidthMm}×${fit.gridDepthMm} mm</span>
        </div>
        <div class="drawer-fit-sub">
          <span>${slackLabel}</span>
          ${heightNote ? `<span>${heightNote}</span>` : ''}
        </div>
      `;

      const { tiles, spacers } = this.getDrawerHardware();
      const bed = BED_PRESETS[this.state.bedPresetId];
      const hwBox = leftCard?.querySelector<HTMLElement>('#hardware-stat-box');
      if (hwBox) {
        hwBox.innerHTML = `
          <span>${ICONS.grid} <strong>${tiles.length}</strong> ${tiles.length === 1 ? 'tile' : 'auto-split tiles'} for ${bed.label} (${bed.widthMm}mm)</span>
          <span class="field-meta">${tiles.map((t) => `${t.cols}×${t.rows}`).join(' · ')}</span>
        `;
      }
      const spNote = leftCard?.querySelector<HTMLElement>('#spacer-summary-note');
      if (spNote) {
        spNote.textContent =
          spacers.length > 0
            ? `${spacers.length} spacer strip${spacers.length === 1 ? '' : 's'} sized to leftover drawer slack.`
            : 'Add ≥ 1.9 mm slack in drawer width/depth to generate edge spacers.';
      }

      const packResult = this.getProjectPackResult();
      this.renderWorkflowBar(packResult);
      this.syncTopbarHistoryButtons();
      this.renderRightCard(packResult);
      this.renderViewport(true, packResult);
      return;
    }

    this.renderUI(true);
  }

  private runDrawerAutofill(replaceExisting: boolean): void {
    const layer = this.state.activeLayer;
    const active = this.getActiveBin();
    const floorZ = getBaseplateFloorZ(this.state.baseplate);
    const fit = computeDrawerFit(
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm,
      active.stackable,
      floorZ,
    );
    const bed = BED_PRESETS[this.state.bedPresetId];
    const maxBedUnits = computeMaxBedUnits(bed);

    let heightPreset = layer === 1 ? 'half' : active.heightPreset;
    let useCustomU = layer === 1 ? false : active.useCustomU;
    let customU = layer === 1 ? GF.STANDARD_HALF_U : active.customU;
    if (this.state.heightSystem === 'trycer') {
      if (!fit.fitsTrycerFull && heightPreset === 'full') {
        heightPreset = 'half';
      }
      useCustomU = false;
    } else if (fit.maxStandardU !== null && fit.maxStandardU >= 2) {
      const targetU = useCustomU ? customU : heightPreset === 'full' ? GF.STANDARD_FULL_U : GF.STANDARD_HALF_U;
      if (targetU > fit.maxStandardU) {
        useCustomU = true;
        customU = Math.max(2, Math.min(12, fit.maxStandardU));
      }
    }

    const otherLayerBins = getLayerBins(this.state.bins, layer === 0 ? 1 : 0);
    const activeLayerBins = getLayerBins(this.state.bins, layer);

    let supportZMap: Map<string, number> | undefined;
    if (layer === 1) {
      supportZMap = new Map<string, number>();
      const sup = getCellSupportMap(this.state.bins, this.state.drawerCols, this.state.drawerRows, this.state.heightSystem);
      for (const [k, info] of sup) {
        if (info.canStack) supportZMap.set(k, info.stackZ);
      }
      if (supportZMap.size === 0) {
        this.showToast('Add stackable Half trays on Layer 1 first');
        return;
      }
    }

    const res = autofillDrawerGrid(activeLayerBins, this.state.drawerCols, this.state.drawerRows, {
      strategy: this.state.autofillStrategy,
      replaceExisting,
      maxBedUnits,
      heightPreset,
      heightSystem: this.state.heightSystem,
      stackable: active.stackable,
      useCustomU,
      customU,
      targetLayer: layer,
      supportZMap,
    });

    if (res.addedCount === 0 && !replaceExisting) {
      this.showToast(`Layer ${layer + 1} is already 100% full`);
      return;
    }

    this.recordUndo(replaceExisting ? `Refill Layer ${layer + 1}` : `Autofill Layer ${layer + 1}`);
    this.state.bins = layer === 0 ? [...res.bins, ...otherLayerBins] : [...otherLayerBins, ...res.bins];
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId) && this.state.bins.length > 0) {
      this.state.selectedBinId = res.bins[0]?.id ?? this.state.bins[0].id;
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      replaceExisting
        ? `Filled Layer ${layer + 1} with ${res.addedCount} trays`
        : `Added ${res.addedCount} tray${res.addedCount === 1 ? '' : 's'} to Layer ${layer + 1}`,
    );
  }

  private runDrawerOptimize(): void {
    const layer = this.state.activeLayer;
    const otherLayerBins = getLayerBins(this.state.bins, layer === 0 ? 1 : 0);
    const activeLayerBins = getLayerBins(this.state.bins, layer);
    if (activeLayerBins.length === 0) {
      this.showToast(`No trays on Layer ${layer + 1} to optimize`);
      return;
    }

    let supportZMap: Map<string, number> | undefined;
    if (layer === 1) {
      supportZMap = new Map<string, number>();
      const sup = getCellSupportMap(this.state.bins, this.state.drawerCols, this.state.drawerRows, this.state.heightSystem);
      for (const [k, info] of sup) {
        if (info.canStack) supportZMap.set(k, info.stackZ);
      }
    }

    this.recordUndo(`Optimize Layer ${layer + 1}`);
    const res = optimizeDrawerLayout(activeLayerBins, this.state.drawerCols, this.state.drawerRows, supportZMap);
    this.state.bins = layer === 0 ? [...res.bins, ...otherLayerBins] : [...otherLayerBins, ...res.bins];
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);

    const pct = Math.round((res.filledCells / Math.max(1, res.totalCells)) * 100);
    if (res.unplacedCount > 0) {
      this.showToast(`Packed ${res.placedCount} trays on Layer ${layer + 1} (${pct}%) · ${res.unplacedCount} didn't fit`);
    } else {
      this.showToast(`Optimized ${res.placedCount} trays on Layer ${layer + 1} (${pct}% used)`);
    }
  }

  private renderViewport(refitCamera: boolean, pack: ProjectPackResult): void {
    if (!this.viewport) return;

    const activePreview: 'selected' | 'drawer' | 'plates' =
      this.state.mode === 'single'
        ? 'selected'
        : this.state.workflowStep === 'export'
          ? 'plates'
          : this.state.workflowStep === 'configure' && this.focusSelectedBin
            ? 'selected'
            : 'drawer';

    const sceneKey = `${this.state.mode}:${activePreview}:${activePreview === 'plates' ? this.state.bedPresetId : ''}`;
    const shouldRefit = refitCamera || sceneKey !== this.lastSceneKey;
    this.lastSceneKey = sceneKey;

    const activeBin = this.getActiveBin();
    const bp = this.state.baseplate;
    const floorZ = getBaseplateFloorZ(bp);
    const { tiles, spacers } = this.getDrawerHardware();

    let uploadSignature = '';
    if (activePreview === 'selected') {
      uploadSignature = `sel|${activeBin.id}|${this.getBinGeometryKey(activeBin)}|${activeBin.color}`;
    } else if (activePreview === 'plates') {
      const plate = pack.plates[this.state.selectedPlateIndex];
      const plateParts = plate
        ? plate.items
            .map((it) =>
              it.kind === 'bin' && it.bin
                ? `b:${it.id}@${it.x},${it.y},${it.rotated ? 1 : 0}:${this.getBinGeometryKey(it.bin)}:${it.color}`
                : `${it.kind}:${it.id}@${it.x},${it.y},${it.width}x${it.depth},${it.rotated ? 1 : 0}:${bp.style}`,
            )
            .join('|')
        : 'empty';
      uploadSignature = `plt|${this.state.bedPresetId}|${this.state.selectedPlateIndex}|${plateParts}`;
    } else {
      const placedParts = this.state.bins
        .filter((b) => isBinInsideDrawer(b, this.state.drawerCols, this.state.drawerRows))
        .map((b) => `${b.id}@${b.drawerX},${b.drawerY},L${b.drawerLayer}:${this.getBinGeometryKey(b)}:${b.color}`)
        .join('|');
      const bpSig = `${bp.enabled ? 1 : 0}:${bp.style}:${bp.includeSpacers ? 1 : 0}:${bp.spacerAlignment}:${this.state.bedPresetId}`;
      uploadSignature = `drw|${this.state.drawerCols}x${this.state.drawerRows}:${this.state.drawerWidthMm}x${this.state.drawerDepthMm}|${bpSig}|exp:${this.state.explodeLayers ? 1 : 0}|${placedParts}`;
    }

    const needsSceneUpload = shouldRefit || uploadSignature !== this.lastUploadSignature;
    const items: SceneMeshItem[] = [];
    let floor: FloorGridConfig | null = null;

    const buildShadowCells = (
      bin: BinConfig,
      tx: number,
      ty: number,
      rotateZ90 = false,
    ): Array<[number, number]> | undefined => {
      if (!isCustomShapeBin(bin)) return undefined;
      return getBinCells(bin).map(([gx, gy]): [number, number] => {
        const lx = (-bin.gridX / 2 + gx + 0.5) * GF.PITCH;
        const ly = (-bin.gridY / 2 + gy + 0.5) * GF.PITCH;
        return rotateZ90 ? [-ly + tx, lx + ty] : [lx + tx, ly + ty];
      });
    };

    const pushBinSceneItems = (
      id: string,
      bin: BinConfig,
      tx: number,
      ty: number,
      tz: number,
      rotated: boolean,
      selected: boolean,
      castShadow: boolean,
    ) => {
      const { bodyMesh, labelMesh } = this.getBinGeometry(bin);
      const isIdentity = tx === 0 && ty === 0 && tz === 0 && !rotated;
      items.push({
        id,
        binId: bin.id,
        mesh: isIdentity ? bodyMesh : transformMesh(bodyMesh, tx, ty, tz, rotated),
        color: bin.color,
        selected,
        castShadow,
        shadowCells: buildShadowCells(bin, tx, ty, rotated),
      });
      if (labelMesh) {
        const isFlushAms = this.state.labelStyle.mode === 'flush';
        items.push({
          id: `${id}:label`,
          binId: bin.id,
          mesh: isIdentity ? labelMesh : transformMesh(labelMesh, tx, ty, tz, rotated),
          color: isFlushAms ? pickAutoLabelColor(bin.color) : bin.color,
          selected: false,
          castShadow: false,
          pickable: true,
          flushOverlay: isFlushAms,
        });
      }
    };

    if (activePreview === 'selected') {
      if (needsSceneUpload) {
        pushBinSceneItems(activeBin.id, activeBin, 0, 0, 0, false, false, true);
        const spanX = Math.max(activeBin.gridX + 4, 6) * GF.PITCH;
        const spanY = Math.max(activeBin.gridY + 4, 6) * GF.PITCH;
        floor = {
          mode: 'gridfinity',
          widthMm: spanX,
          depthMm: spanY,
          stepMm: GF.PITCH / 2,
          centerOrigin: true,
        };
      }
    } else if (activePreview === 'plates') {
      const bed = BED_PRESETS[this.state.bedPresetId];
      const plate = pack.plates[this.state.selectedPlateIndex];
      if (needsSceneUpload) {
        if (plate) {
          for (const placed of plate.items) {
            const cx = placed.x + placed.width / 2;
            const cy = placed.y + placed.depth / 2;
            if (placed.kind === 'bin' && placed.bin) {
              pushBinSceneItems(
                placed.id,
                placed.bin,
                cx,
                cy,
                0,
                placed.rotated,
                placed.bin.id === this.state.selectedBinId,
                true,
              );
            } else if (placed.kind === 'baseplate' && placed.tile) {
              const mesh = this.getBaseplateTileMesh(placed.tile, bp.style);
              items.push({
                id: placed.id,
                mesh: transformMesh(mesh, cx, cy, 0, placed.rotated),
                color: BASEPLATE_PREVIEW_COLOR,
                castShadow: false,
                pickable: false,
              });
            } else if (placed.kind === 'spacer' && placed.spacer) {
              const mesh = this.getSpacerMesh(placed.spacer);
              items.push({
                id: placed.id,
                mesh: transformMesh(mesh, cx, cy, 0, placed.rotated),
                color: SPACER_PREVIEW_COLOR,
                castShadow: false,
                pickable: false,
              });
            }
          }
        }
        floor = {
          mode: 'bed',
          widthMm: bed.widthMm,
          depthMm: bed.depthMm,
          stepMm: 20,
          marginMm: GF.PACK_MARGIN,
          centerOrigin: false,
        };
      }
    } else {
      const drawerW = this.state.drawerCols * GF.PITCH;
      const drawerD = this.state.drawerRows * GF.PITCH;
      const supportMap = getCellSupportMap(
        this.state.bins,
        this.state.drawerCols,
        this.state.drawerRows,
        this.state.heightSystem,
      );

      if (needsSceneUpload) {
        // 1. Optional baseplate tiles & exact-fit drawer spacers at z = 0
        for (const tile of tiles) {
          const mesh = this.getBaseplateTileMesh(tile, bp.style);
          const cx = (tile.originCol + tile.cols / 2) * GF.PITCH;
          const cy = (tile.originRow + tile.rows / 2) * GF.PITCH;
          items.push({
            id: tile.id,
            mesh: transformMesh(mesh, cx, cy, 0, false),
            color: BASEPLATE_PREVIEW_COLOR,
            castShadow: false,
            pickable: false,
          });
        }
        for (const spacer of spacers) {
          const mesh = this.getSpacerMesh(spacer);
          items.push({
            id: spacer.id,
            mesh: transformMesh(mesh, spacer.drawerCenterX, spacer.drawerCenterY, 0, false),
            color: SPACER_PREVIEW_COLOR,
            castShadow: false,
            pickable: false,
          });
        }

        // 2. Placed Layer 1 & Layer 2 bins seated at exact Gridfinity Z offsets
        for (const bin of this.state.bins) {
          if (!isBinInsideDrawer(bin, this.state.drawerCols, this.state.drawerRows)) continue;
          const cx = (bin.drawerX! + bin.gridX / 2) * GF.PITCH;
          const cy = (bin.drawerY! + bin.gridY / 2) * GF.PITCH;
          const seated = computeBinDrawerZ(
            bin,
            this.state.bins,
            this.state.drawerCols,
            this.state.drawerRows,
            this.state.heightSystem,
            floorZ,
            this.state.explodeLayers,
            supportMap,
          );
          const isL2 = (bin.drawerLayer ?? 0) === 1;
          pushBinSceneItems(
            bin.id,
            bin,
            cx,
            cy,
            seated.z,
            false,
            bin.id === this.state.selectedBinId,
            !isL2 && !bp.enabled,
          );
        }

        floor = {
          mode: 'drawer',
          widthMm: drawerW,
          depthMm: drawerD,
          stepMm: GF.PITCH,
          outerFrame: {
            widthMm: this.state.drawerWidthMm,
            depthMm: this.state.drawerDepthMm,
            align: bp.enabled && bp.includeSpacers ? bp.spacerAlignment : 'centered',
          },
          centerOrigin: false,
        };
      }
    }

    this.viewport.setWireframe(false);
    if (needsSceneUpload && floor) {
      this.lastUploadSignature = uploadSignature;
      this.viewport.setScene(items, floor, shouldRefit);
    } else if (activePreview !== 'selected') {
      this.viewport.setSelectedBinId(this.state.selectedBinId);
    }
  }

  private resizeActiveBin(dX: number, dY: number): void {
    let notice: string | null = null;
    this.mutateActiveBin((b) => {
      const nextX = Math.max(1, Math.min(7, b.gridX + dX));
      const nextY = Math.max(1, Math.min(7, b.gridY + dY));
      const layer = b.drawerLayer ?? 0;

      if (this.state.mode === 'multi' && b.drawerX !== null && b.drawerY !== null) {
        const candidateCells = getBinCellsAt({ gridX: nextX, gridY: nextY }, b.drawerX, b.drawerY);
        const fitsHere =
          layer === 0
            ? isDrawerRegionFree(
                this.state.bins,
                this.state.drawerCols,
                this.state.drawerRows,
                b.drawerX,
                b.drawerY,
                nextX,
                nextY,
                b.id,
                0,
              )
            : isLayer2CellsValid(
                this.state.bins,
                this.state.drawerCols,
                this.state.drawerRows,
                candidateCells,
                this.state.heightSystem,
                b.id,
              ).valid;

        if (!fitsHere) {
          const open = findOpenLayerSlot(
            this.state.bins,
            this.state.drawerCols,
            this.state.drawerRows,
            nextX,
            nextY,
            layer,
            this.state.heightSystem,
            b.id,
          );
          if (open) {
            b.drawerX = open.x;
            b.drawerY = open.y;
            notice = `Moved ${nextX}×${nextY} tray to an open Layer ${layer + 1} slot`;
          } else {
            b.drawerX = null;
            b.drawerY = null;
            notice = `${nextX}×${nextY} tray no longer fits on Layer ${layer + 1} — click Optimize`;
          }
        }
      }
      b.gridX = nextX;
      b.gridY = nextY;
      b.cells = undefined;
      b.notches = clampNotchesForBin(b, b.notches);
    }, 'Resize tray', this.state.mode === 'single');
    if (notice) {
      this.showToast(notice);
    }
  }

  private rotateActiveBinCW(): void {
    const bin = this.getActiveBin();
    const rotated = rotateCellsCW(getBinCells(bin), bin.gridX, bin.gridY);
    const isCustom = rotated.cells.length < rotated.gridX * rotated.gridY;
    const layer = bin.drawerLayer ?? 0;
    let notice: string | null = null;
    let nextX = bin.drawerX;
    let nextY = bin.drawerY;

    if (this.state.mode === 'multi' && bin.drawerX !== null && bin.drawerY !== null) {
      const absAtSame = rotated.cells.map(([cx, cy]): CellCoord => [bin.drawerX! + cx, bin.drawerY! + cy]);
      const fitsHere =
        layer === 0
          ? isDrawerCellsFree(this.state.bins, this.state.drawerCols, this.state.drawerRows, absAtSame, bin.id, 0)
          : isLayer2CellsValid(
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              absAtSame,
              this.state.heightSystem,
              bin.id,
            ).valid;

      if (!fitsHere) {
        const open = findOpenLayerSlot(
          this.state.bins,
          this.state.drawerCols,
          this.state.drawerRows,
          rotated.gridX,
          rotated.gridY,
          layer,
          this.state.heightSystem,
          bin.id,
          rotated.cells,
        );
        if (!open) {
          this.showToast(`Not enough free space on Layer ${layer + 1} to rotate — try Optimize`);
          return;
        }
        nextX = open.x;
        nextY = open.y;
        notice = 'Rotated 90° and moved to an open slot';
      }
    }

    this.recordUndo('Rotate tray 90°');
    const prevDivX = bin.dividersX;
    bin.gridX = rotated.gridX;
    bin.gridY = rotated.gridY;
    bin.cells = isCustom ? rotated.cells : undefined;
    bin.dividersX = bin.dividersY;
    bin.dividersY = prevDivX;
    bin.notches = clampNotchesForBin(bin, rotateNotchesCW(bin.notches));
    bin.labelSide = rotateLabelSideCW(bin.labelSide);
    bin.drawerX = nextX;
    bin.drawerY = nextY;
    bin.name = `${describeBinShape(bin)} Tray`;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(notice ?? `Rotated ${describeBinShape(bin)} 90°`);
  }

  private convertActiveBinToRect(): void {
    const bin = this.getActiveBin();
    if (!isCustomShapeBin(bin)) return;
    const layer = bin.drawerLayer ?? 0;
    let nextX = bin.drawerX;
    let nextY = bin.drawerY;

    if (this.state.mode === 'multi' && bin.drawerX !== null && bin.drawerY !== null) {
      const rectCells = getBinCellsAt({ gridX: bin.gridX, gridY: bin.gridY }, bin.drawerX, bin.drawerY);
      const fitsHere =
        layer === 0
          ? isDrawerRegionFree(
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              bin.drawerX,
              bin.drawerY,
              bin.gridX,
              bin.gridY,
              bin.id,
              0,
            )
          : isLayer2CellsValid(
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              rectCells,
              this.state.heightSystem,
              bin.id,
            ).valid;

      if (!fitsHere) {
        const open = findOpenLayerSlot(
          this.state.bins,
          this.state.drawerCols,
          this.state.drawerRows,
          bin.gridX,
          bin.gridY,
          layer,
          this.state.heightSystem,
          bin.id,
        );
        if (!open) {
          this.showToast(`Corner cells are unavailable — cannot expand to ${bin.gridX}×${bin.gridY}`);
          return;
        }
        nextX = open.x;
        nextY = open.y;
      }
    }

    this.recordUndo('Expand to rectangle');
    bin.cells = undefined;
    bin.drawerX = nextX;
    bin.drawerY = nextY;
    bin.name = `${bin.gridX}×${bin.gridY} Tray`;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(`Expanded to ${bin.gridX}×${bin.gridY} rectangle`);
  }

  private duplicateBin(bin: BinConfig): void {
    const layer = bin.drawerLayer ?? 0;
    const localCells = isCustomShapeBin(bin) ? getBinCells(bin) : undefined;
    const slot = findOpenLayerSlot(
      this.state.bins,
      this.state.drawerCols,
      this.state.drawerRows,
      bin.gridX,
      bin.gridY,
      layer,
      this.state.heightSystem,
      undefined,
      localCells,
    );
    const copy = createDefaultBin({
      ...bin,
      id: `bin-${Math.random().toString(36).slice(2, 8)}`,
      cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
      notches: { ...bin.notches },
      color: pickNextBinColor(this.state.bins),
      drawerX: slot ? slot.x : null,
      drawerY: slot ? slot.y : null,
      drawerLayer: layer,
    });
    this.recordUndo('Duplicate tray');
    this.state.bins.push(copy);
    this.state.selectedBinId = copy.id;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      slot
        ? `Duplicated ${describeBinShape(bin)} tray`
        : `Duplicated ${describeBinShape(bin)} (no free Layer ${layer + 1} slot — click Optimize)`,
    );
  }

  private deleteBin(binId: string): void {
    if (this.state.bins.length <= 1) return;
    this.recordUndo('Delete tray');
    this.state.bins = this.state.bins.filter((b) => b.id !== binId);
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = this.state.bins[0].id;
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
  }

  private exportSingleBin(bin: BinConfig): void {
    let filename = buildBinFilename(bin, this.state.heightSystem);
    const slug = slugifyLabel(bin.labelText);
    if (slug) {
      filename = filename.replace(/\.stl$/, `_${slug}.stl`);
    }
    const { mesh } = this.getBinGeometry(bin);
    const bytes = meshToBinaryStl(mesh, `Gridfinity ${bin.gridX}x${bin.gridY}`);
    triggerBlobDownload(bytes, filename, 'model/stl');
    this.showToast(`Exported ${filename}`);
  }

  private exportSingleBin3mf(bin: BinConfig): void {
    const bed = BED_PRESETS[this.state.bedPresetId];
    let filename = buildBinFilename(bin, this.state.heightSystem).replace(/\.stl$/, '.3mf');
    const slug = slugifyLabel(bin.labelText);
    if (slug) {
      filename = filename.replace(/\.3mf$/, `_${slug}.3mf`);
    }
    const { mesh } = this.getBinGeometry(bin);
    const res = buildSingleBin3mf(bin, mesh, bed, this.state.labelStyle);
    triggerBlobDownload(res.bytes, filename, 'model/3mf');
    const amsNote = res.multiColorObjectCount > 0 ? ` (${res.filamentColors.length} AMS colors)` : '';
    this.showToast(`Exported ${filename} for Bambu Studio${amsNote}`);
  }

  private exportProjectBambu3mf(pack: ProjectPackResult): void {
    if (pack.plates.length === 0) return;
    const bed = BED_PRESETS[this.state.bedPresetId];
    const res = buildProject3mf(
      pack,
      bed,
      this.state.labelStyle,
      {
        getBinMesh: (b) => this.getBinGeometry(b).mesh,
        getTileMesh: (t) => this.getBaseplateTileMesh(t, this.state.baseplate.style),
        getSpacerMesh: (s) => this.getSpacerMesh(s),
      },
      `Gridfinity ${this.state.drawerCols}×${this.state.drawerRows} Drawer`,
    );
    const file = `gridfinity_bambu_${this.state.drawerCols}x${this.state.drawerRows}_${bed.widthMm}x${bed.depthMm}.3mf`;
    triggerBlobDownload(res.bytes, file, 'model/3mf');
    const amsNote =
      res.multiColorObjectCount > 0
        ? ` · ${res.filamentColors.length} AMS colors (${res.multiColorObjectCount} 2-color label${res.multiColorObjectCount === 1 ? '' : 's'})`
        : res.filamentColors.length > 1
          ? ` · ${res.filamentColors.length} filament colors`
          : '';
    this.showToast(
      `Exported ${file} (${res.plateCount} plate${res.plateCount === 1 ? '' : 's'}, ${res.instanceCount} parts${amsNote})`,
    );
  }

  private exportLabelSheet(targetBins?: BinConfig[]): void {
    const bins = targetBins ?? this.state.bins;
    const { svg, labelCount } = generateLabelSheetSvg(bins, this.state.labelStyle);
    if (labelCount === 0) {
      this.showToast('Add text labels to at least one bin first');
      return;
    }
    triggerBlobDownload(svg, 'gridfinity_label_sheet_1to1.svg', 'image/svg+xml');
    this.showToast(`Exported ${labelCount} uniform label${labelCount === 1 ? '' : 's'} in gridfinity_label_sheet_1to1.svg`);
  }

  private exportAllIndividualZip(): void {
    const entries: ZipEntry[] = [];
    const seenNames = new Map<string, number>();

    const uniqueName = (base: string, ext: string): string => {
      const count = (seenNames.get(base) ?? 0) + 1;
      seenNames.set(base, count);
      return count > 1 ? `${base}_${count}.${ext}` : `${base}.${ext}`;
    };

    for (const b of this.state.bins) {
      const { mesh } = this.getBinGeometry(b);
      const stl = meshToBinaryStl(mesh, `Gridfinity ${b.gridX}x${b.gridY}`);
      const baseName = buildBinFilename(b, this.state.heightSystem).replace(/\.stl$/, '');
      const slug = slugifyLabel(b.labelText);
      const qtyTag = b.quantity > 1 ? `_x${b.quantity}` : '';
      const candidate = `${baseName}${slug ? `_${slug}` : ''}${qtyTag}`;
      entries.push({ filename: uniqueName(candidate, 'stl'), data: stl });
    }

    const { tiles, spacers } = this.getDrawerHardware();
    for (const t of tiles) {
      const mesh = this.getBaseplateTileMesh(t, this.state.baseplate.style);
      const stl = meshToBinaryStl(mesh, t.label);
      entries.push({
        filename: uniqueName(`gridfinity_baseplate_${t.cols}x${t.rows}_${this.state.baseplate.style}`, 'stl'),
        data: stl,
      });
    }

    for (const s of spacers) {
      const mesh = this.getSpacerMesh(s);
      const stl = meshToBinaryStl(mesh, s.label);
      entries.push({
        filename: uniqueName(`gridfinity_spacer_${s.edge}_seg${s.segmentIndex + 1}`, 'stl'),
        data: stl,
      });
    }

    const { svg, labelCount } = generateLabelSheetSvg(this.state.bins, this.state.labelStyle);
    if (labelCount > 0) {
      entries.push({
        filename: 'gridfinity_label_sheet_1to1.svg',
        data: new TextEncoder().encode(svg),
      });
    }

    const zip = createZipArchive(entries);
    triggerBlobDownload(zip, 'gridfinity_individual_parts.zip', 'application/zip');
    this.showToast(`Exported ${entries.length} files in gridfinity_individual_parts.zip`);
  }

  private buildPlateStlBytes(pack: ProjectPackResult, plateIdx: number): Uint8Array {
    const bed = BED_PRESETS[this.state.bedPresetId];
    const plate = pack.plates[plateIdx];
    const parts: TriangleMesh[] = [];
    for (const placed of plate.items) {
      const cx = placed.x + placed.width / 2;
      const cy = placed.y + placed.depth / 2;
      if (placed.kind === 'bin' && placed.bin) {
        const { mesh } = this.getBinGeometry(placed.bin);
        parts.push(transformMesh(mesh, cx, cy, 0, placed.rotated));
      } else if (placed.kind === 'baseplate' && placed.tile) {
        const mesh = this.getBaseplateTileMesh(placed.tile, this.state.baseplate.style);
        parts.push(transformMesh(mesh, cx, cy, 0, placed.rotated));
      } else if (placed.kind === 'spacer' && placed.spacer) {
        const mesh = this.getSpacerMesh(placed.spacer);
        parts.push(transformMesh(mesh, cx, cy, 0, placed.rotated));
      }
    }
    const merged = mergeMeshes(parts);
    return meshToBinaryStl(merged, `Gridfinity Plate ${plateIdx + 1} (${bed.widthMm}x${bed.depthMm})`);
  }

  private exportSinglePlate(pack: ProjectPackResult, plateIdx: number): void {
    if (plateIdx < 0 || plateIdx >= pack.plates.length) return;
    const bed = BED_PRESETS[this.state.bedPresetId];
    const stl = this.buildPlateStlBytes(pack, plateIdx);
    const file = `gridfinity_plate${plateIdx + 1}_${bed.id}_${bed.widthMm}x${bed.depthMm}.stl`;
    triggerBlobDownload(stl, file, 'model/stl');
    this.showToast(`Exported ${file}`);
  }

  private exportPackedPlates(pack: ProjectPackResult): void {
    if (pack.plates.length === 0) return;
    const bed = BED_PRESETS[this.state.bedPresetId];

    if (pack.plates.length === 1) {
      this.exportSinglePlate(pack, 0);
    } else {
      const entries: ZipEntry[] = pack.plates.map((_, idx) => ({
        filename: `gridfinity_plate${idx + 1}_${bed.id}_${bed.widthMm}x${bed.depthMm}.stl`,
        data: this.buildPlateStlBytes(pack, idx),
      }));
      const zip = createZipArchive(entries);
      const zipName = `gridfinity_plates_${bed.id}_${bed.widthMm}x${bed.depthMm}.zip`;
      triggerBlobDownload(zip, zipName, 'application/zip');
      this.showToast(`Exported ${entries.length} plates in ${zipName}`);
    }
  }
}

void cellKey;

const appRoot = document.getElementById('app');
if (appRoot) {
  new GridfinityStudioApp(appRoot);
}
