import './styles/main.css';
import {
  buildProject3mf,
  buildSingleBin3mf,
  buildTestFitRing3mf,
  splitBinMeshIntoBodyAndLabel,
} from './core/bambu3mfExporter';
import {
  estimateMeshGrams,
  generateBaseplateTileMesh,
  generateSpacerStripMesh,
  planBaseplateTiles,
  planDrawerSpacers,
} from './core/baseplateGenerator';
import { generateCalibrationMatPdf, getCalibrationMatSpec } from './core/calibrationMat';
import {
  BASEPLATE_PREVIEW_COLOR,
  BED_PRESETS,
  BED_PRESET_LIST,
  FILAMENT_COLORS,
  GF,
  MAX_DRAWER_LAYERS,
  SPACER_PREVIEW_COLOR,
  computeBinHeights,
  computeOuterFootprint,
  createDefaultBin,
  getBaseplateFloorZ,
  pickNextBinColor,
  resolveBinHeightU,
} from './core/constants';
import { generateGhostPartMesh, generateTestFitRingMesh } from './core/cutoutGeometry';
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
import {
  computeBinDeckBoundary2D,
  generateBinMesh,
  getBinGeometryCacheKey,
  mergeMeshes,
  transformMesh,
} from './core/geometry';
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
  createDrawerBinFromSingle,
  findOpenLayerSlot,
  getBinCellsAt,
  getCellSupportMap,
  getLayerBins,
  isLayerCellsValid,
} from './core/layerUtils';
import { packProjectPartsOntoPlates } from './core/platePacker';
import {
  analyzeCutoutFit,
  autoFitBinForCutouts,
  cloneCutouts,
  rotateCutoutsCW,
} from './core/polygonOps';
import {
  canHaveSideNotches,
  clampNotchesForBin,
  describeBinShape,
  getBinCells,
  getBinOccupiedDrawerCells,
  getBinPerimeterRuns,
  getLabelShelfWall,
  getNotchEligibility,
  isBinInsideDrawer,
  isCustomShapeBin,
  resolveLabelShelfSegment,
  rotateCellsCW,
  rotateLabelSegmentKeyCW,
  rotateLabelSideCW,
  type BinWallSegment,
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
  CutoutPocket,
  CutoutWorkflowStep,
  DrawerLayer,
  DrawerUnit,
  LabelMode,
  LabelSide,
  LabelWall,
  ProjectPackResult,
  ProjectState,
  SpacerAlignment,
  SpacerStripSpec,
  TracedPart,
  TriangleMesh,
  WorkflowStep,
} from './core/types';
import { createZipArchive, type ZipEntry } from './core/zipExporter';
import { CutoutArrangeCanvas } from './ui/cutoutCanvas';
import { CutoutCaptureController } from './ui/cutoutCapture';
import {
  applyRedrawOverride,
  isDrawerCellsFree,
  isDrawerRegionFree,
  renderDrawerGrid,
} from './ui/drawerGrid';
import { ICONS } from './ui/icons';
import { renderSingleShapeGrid } from './ui/singleShapeGrid';
import { Viewport3D, type FloorGridConfig, type SceneMeshItem } from './viewer/viewport3d';

const STORAGE_KEY = 'gridfinity_bin_studio_v1';
const EMPTY_PROJECT_PACK: ProjectPackResult = { plates: [], oversized: [] };

function hasCutoutPockets(bin: BinConfig): boolean {
  return Boolean(bin.cutouts && bin.cutouts.length > 0);
}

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

function getEffectiveScoopSides(bin: BinConfig): { north: boolean; south: boolean; east: boolean; west: boolean } {
  if (!bin.floorScoop) {
    return { north: false, south: false, east: false, west: false };
  }
  const s = bin.floorScoopSides;
  if (s && (s.north || s.south || s.east || s.west)) {
    return { north: Boolean(s.north), south: Boolean(s.south), east: Boolean(s.east), west: Boolean(s.west) };
  }
  return { north: false, south: true, east: false, west: false };
}

function hasAnyScoop(bin: BinConfig): boolean {
  const eff = getEffectiveScoopSides(bin);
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
  private redrawBinId: string | null = null;
  private cutoutCapture: CutoutCaptureController;
  private cutoutCanvas: CutoutArrangeCanvas;
  private selectedCutoutPocketId: string | null = null;
  private cutoutNotchStampMode = false;
  private cutoutDefaultNotchRadiusMm = 10;
  private lastModeAndStep = '';

  constructor(root: HTMLElement) {
    this.root = root;
    this.state = loadSavedState();
    this.reconcileLabelWithNotches(this.state.singleBin);
    for (const b of this.state.bins) {
      this.reconcileLabelWithNotches(b);
    }
    this.selectedCutoutPocketId = this.state.cutoutBin.cutouts?.[0]?.id ?? null;

    this.cutoutCapture = new CutoutCaptureController({
      getMatSize: () => this.state.calibrationMatSize,
      getMatScaleFactor: () => this.state.matScaleFactor,
      getPartLibrary: () => this.state.partLibrary,
      onSetMatSize: (size) => {
        this.state.calibrationMatSize = size;
        this.saveState();
        this.renderTopbarExport(this.getProjectPackResult());
      },
      onSetMatScaleFactor: (factor) => {
        this.state.matScaleFactor = Math.round(Math.max(0.85, Math.min(1.15, factor)) * 1000) / 1000;
        this.saveState();
      },
      onSavePartAndArrange: (part) => this.handleSavePartAndArrange(part),
      onUseExistingPart: (part) => this.handleAddPartToCutoutBin(part, true),
      onDeleteLibraryPart: (partId) => this.handleDeleteLibraryPart(partId),
      onNotice: (msg) => this.showToast(msg),
    });

    this.cutoutCanvas = new CutoutArrangeCanvas({
      onSelectPocket: (pocketId) => {
        if (this.selectedCutoutPocketId === pocketId) return;
        this.selectedCutoutPocketId = pocketId;
        this.renderUI(false);
      },
      onBeginMutation: (label) => this.recordUndo(label),
      onLivePocketChange: (pocket) => this.syncCutoutPocketLiveReadouts(pocket),
      onCommitMutation: () => {
        this.packCacheKey = '';
        this.saveState();
        this.renderUI(false);
      },
      onToggleNotchMode: (active) => {
        this.cutoutNotchStampMode = active;
        this.cutoutCanvas.update(
          this.state.cutoutBin,
          this.selectedCutoutPocketId,
          this.cutoutNotchStampMode,
          this.cutoutDefaultNotchRadiusMm,
        );
        this.syncCutoutNotchButtonInLeftCard();
      },
      onRotateSelected90: () => this.rotateSelectedCutoutPocket(90),
      onMirrorSelected: () => this.mirrorSelectedCutoutPocket(),
      onAutoFitRect: () => this.autoFitCutoutBin(false),
      onAutoFitPolyomino: () => this.autoFitCutoutBin(true),
      onAutoSizeHeight: () => this.autoSizeCutoutBinHeight(),
      onNotice: (msg) => this.showToast(msg),
    });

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
    this.redrawBinId = null;
    this.reconcileSelectedCutoutPocket();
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
    this.redrawBinId = null;
    this.reconcileSelectedCutoutPocket();
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(`Redid: ${res.label}`);
  }

  private getActiveBin(): BinConfig {
    if (this.state.mode === 'single') {
      return this.state.singleBin;
    }
    if (this.state.mode === 'cutout') {
      return this.state.cutoutBin;
    }
    return this.state.bins.find((b) => b.id === this.state.selectedBinId) ?? this.state.bins[0] ?? this.state.singleBin;
  }

  private clearActiveDrawerLayer(): void {
    const layer = this.state.activeLayer;
    const layerBins = getLayerBins(this.state.bins, layer);
    if (layerBins.length === 0) return;

    this.clearLabelDebounce();
    this.redrawBinId = null;
    this.recordUndo(layer === 0 ? 'Clear drawer' : `Clear Layer ${layer + 1}`);
    if (layer === 0) {
      // Clearing bottom layer also removes upper-layer trays that depended on it
      this.state.bins = [];
      this.state.selectedBinId = '';
      this.state.explodeLayers = false;
      this.state.editingDrawerBinId = null;
    } else {
      // Clearing an upper layer removes trays on that layer and any layers stacked above it
      this.state.bins = this.state.bins.filter((b) => (b.drawerLayer ?? 0) < layer);
      this.state.explodeLayers = false;
      if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
        this.state.selectedBinId = this.state.bins[0]?.id ?? '';
      }
      if (this.state.editingDrawerBinId && !this.state.bins.some((b) => b.id === this.state.editingDrawerBinId)) {
        this.state.editingDrawerBinId = null;
      }
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      layer === 0
        ? 'Cleared Layer 1 · Ctrl+Z to undo'
        : `Cleared Layer ${layer + 1} · Ctrl+Z to undo`,
    );
  }

  private resetSingleBin(): void {
    this.clearLabelDebounce();
    this.recordUndo('Reset bin');
    if (this.state.mode === 'cutout') {
      this.state.cutoutBin = createInitialState().cutoutBin;
      this.selectedCutoutPocketId = null;
      this.state.editingDrawerBinId = null;
      this.cutoutNotchStampMode = false;
      this.saveState();
      this.renderUI(true);
      this.showToast('Reset cutout bin to defaults · Ctrl+Z to undo');
      return;
    }
    if (this.state.mode === 'multi') {
      const target = this.getActiveBin();
      const defaults = createInitialState().singleBin;
      target.heightPreset = defaults.heightPreset;
      target.customU = defaults.customU;
      target.useCustomU = defaults.useCustomU;
      target.stackable = defaults.stackable;
      target.notches = { ...defaults.notches };
      target.dividersX = defaults.dividersX;
      target.dividersY = defaults.dividersY;
      target.floorScoop = defaults.floorScoop;
      target.floorScoopSides = { ...defaults.floorScoopSides };
      target.floorScoopFull = defaults.floorScoopFull;
      target.floorScoopRadius = defaults.floorScoopRadius;
      target.labelShelf = defaults.labelShelf;
      target.labelSide = defaults.labelSide;
      target.labelSegmentKey = undefined;
      target.labelText = defaults.labelText;
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(false);
      this.showToast('Reset tray options to defaults · Ctrl+Z to undo');
      return;
    }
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
    this.redrawBinId = null;
    this.selectedCutoutPocketId = null;
    this.cutoutNotchStampMode = false;
    this.cutoutCapture.clearTransientPhotos();
    this.packCacheKey = '';
    this.hardwareCacheKey = '';
    this.lastUploadSignature = '';
    this.settingsMenuOpen = false;
    this.exportMenuOpen = false;
    this.autofillMenuOpen = false;
    this.saveState();
    this.renderUI(true);
    this.showToast('Reset project to defaults · Ctrl+Z to undo');
  }

  private hardwareCacheKey = '';
  private hardwareCacheVal: { tiles: BaseplateTileSpec[]; spacers: SpacerStripSpec[] } = {
    tiles: [],
    spacers: [],
  };
  private transformedMeshCache = new Map<string, TriangleMesh>();
  private partGramsCache = new Map<string, number>();
  private scoopSliderRafId: number | null = null;

  private getDrawerHardware(): {
    tiles: BaseplateTileSpec[];
    spacers: SpacerStripSpec[];
  } {
    if (!this.state.baseplate.enabled) {
      return { tiles: [], spacers: [] };
    }
    const key = [
      this.state.bedPresetId,
      this.state.baseplate.style,
      this.state.baseplate.includeSpacers ? 1 : 0,
      this.state.baseplate.spacerAlignment,
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm ?? 'n',
    ].join('|');
    if (key === this.hardwareCacheKey) {
      return this.hardwareCacheVal;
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
    this.hardwareCacheKey = key;
    this.hardwareCacheVal = { tiles, spacers };
    return this.hardwareCacheVal;
  }

  private getCachedMeshGrams(cacheKey: string, mesh: TriangleMesh): number {
    let g = this.partGramsCache.get(cacheKey);
    if (g === undefined) {
      g = estimateMeshGrams(mesh);
      if (this.partGramsCache.size > 64) {
        const first = this.partGramsCache.keys().next().value;
        if (first) this.partGramsCache.delete(first);
      }
      this.partGramsCache.set(cacheKey, g);
    }
    return g;
  }

  private getTransformedCachedMesh(
    baseKey: string,
    mesh: TriangleMesh,
    tx: number,
    ty: number,
    tz: number,
    rotated: boolean,
  ): TriangleMesh {
    if (tx === 0 && ty === 0 && tz === 0 && !rotated) return mesh;
    const key = `${baseKey}@${tx.toFixed(2)},${ty.toFixed(2)},${tz.toFixed(2)},${rotated ? 1 : 0}`;
    let cached = this.transformedMeshCache.get(key);
    if (!cached) {
      cached = transformMesh(mesh, tx, ty, tz, rotated);
      if (this.transformedMeshCache.size > 120) {
        const first = this.transformedMeshCache.keys().next().value;
        if (first) this.transformedMeshCache.delete(first);
      }
      this.transformedMeshCache.set(key, cached);
    }
    return cached;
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

  private getBinGeometryKey(bin: BinConfig): string {
    return getBinGeometryCacheKey(bin, this.state.labelStyle);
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
      const generated = generateBinMesh(bin, this.state.labelStyle);
      const { bodyMesh, labelMesh } = splitBinMeshIntoBodyAndLabel(generated.mesh);
      cached = {
        mesh: generated.mesh,
        bodyMesh,
        labelMesh,
        metrics: generated.metrics,
      };
      if (this.meshCache.size >= 64) {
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

  private attachFloatingScrollOverlay(shell: HTMLElement, scrollEl: HTMLElement): void {
    const rail = shell.querySelector<HTMLElement>('.floating-scroll-rail');
    const thumb = shell.querySelector<HTMLElement>('.floating-scroll-thumb');
    if (!rail || !thumb) return;

    let hideTimer: number | null = null;
    let rafId: number | null = null;

    const sync = () => {
      rafId = null;
      const { scrollTop, scrollHeight, clientHeight } = scrollEl;
      const maxScroll = scrollHeight - clientHeight;
      if (maxScroll <= 1 || clientHeight <= 0) {
        shell.classList.remove('has-scroll', 'is-scrolling');
        rail.style.display = 'none';
        return;
      }
      rail.style.display = '';
      shell.classList.add('has-scroll');
      const trackH = rail.clientHeight;
      if (trackH <= 0) return;
      const thumbH = Math.max(28, Math.min(trackH, (clientHeight / scrollHeight) * trackH));
      const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
      const top = ratio * (trackH - thumbH);
      thumb.style.height = `${thumbH}px`;
      thumb.style.transform = `translateY(${top}px)`;
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(sync);
    };

    scrollEl.addEventListener(
      'scroll',
      () => {
        sync();
        shell.classList.add('is-scrolling');
        if (hideTimer !== null) window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(() => {
          shell.classList.remove('is-scrolling');
          hideTimer = null;
        }, 800);
      },
      { passive: true },
    );

    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      thumb.setPointerCapture(e.pointerId);
      shell.classList.add('is-dragging');
      const startY = e.clientY;
      const startScroll = scrollEl.scrollTop;
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const trackTravel = Math.max(1, rail.clientHeight - thumb.offsetHeight);

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        scrollEl.scrollTop = startScroll + (dy / trackTravel) * maxScroll;
      };
      const onEnd = () => {
        shell.classList.remove('is-dragging');
        thumb.removeEventListener('pointermove', onMove);
        thumb.removeEventListener('pointerup', onEnd);
        thumb.removeEventListener('pointercancel', onEnd);
      };
      thumb.addEventListener('pointermove', onMove);
      thumb.addEventListener('pointerup', onEnd);
      thumb.addEventListener('pointercancel', onEnd);
    });

    rail.addEventListener('pointerdown', (e) => {
      if (e.target === thumb) return;
      e.preventDefault();
      const rect = rail.getBoundingClientRect();
      const thumbH = thumb.offsetHeight || 28;
      const travel = Math.max(1, rect.height - thumbH);
      const clickOffset = Math.min(travel, Math.max(0, e.clientY - rect.top - thumbH / 2));
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      scrollEl.scrollTop = (clickOffset / travel) * maxScroll;
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(scheduleSync);
      ro.observe(shell);
      ro.observe(scrollEl);
    }
    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(scheduleSync);
      mo.observe(scrollEl, { childList: true, subtree: true });
    }
    window.addEventListener('resize', scheduleSync, { passive: true });
    scheduleSync();
  }

  private mountShell(): void {
    this.root.innerHTML = `
      <div class="studio-shell" id="studio-shell">
        <header class="topbar">
          <div class="brand">
            <h1>Gridfinity Studio</h1>
          </div>

          <div class="topbar-center">
            <div class="pill-segmented" role="group" aria-label="Workspace mode">
              <button id="btn-mode-single" type="button" aria-pressed="true">Single</button>
              <button id="btn-mode-cutout" type="button" aria-pressed="false">Cutout</button>
              <button id="btn-mode-multi" type="button" aria-pressed="false">Multi-Bin</button>
            </div>
          </div>

          <div class="topbar-right" id="topbar-export-mount"></div>
        </header>

        <nav class="workflow-bar" id="workflow-bar" aria-label="Multi-bin workflow" style="display:none"></nav>

        <main class="canvas-stage" id="canvas-stage" aria-label="3D Gridfinity Viewport">
          <canvas id="viewport-canvas"></canvas>
          <div class="camera-preset-pill" role="group" aria-label="3D camera views">
            <button id="cam-preset-iso" type="button" title="Isometric 3D view" aria-label="Iso (Isometric 3D view)">${ICONS.iso}<span>Iso</span></button>
            <button id="cam-preset-top" type="button" title="Top-down view" aria-label="Top view">${ICONS.top}<span>Top</span></button>
            <button id="cam-preset-front" type="button" title="Front view" aria-label="Front view">${ICONS.front}<span>Front</span></button>
          </div>
        </main>

        <section class="cutout-stage" id="cutout-stage" aria-label="Custom cutout workspace" style="display:none"></section>

        <aside class="floating-card left" id="left-inspector-shell" aria-label="Tray and drawer settings">
          <div class="floating-card-scroll" id="left-inspector"></div>
          <div class="floating-scroll-rail" aria-hidden="true">
            <div class="floating-scroll-thumb"></div>
          </div>
        </aside>
        <aside class="floating-card right" id="right-planner-shell" aria-label="Drawer layout and exports" style="display:none">
          <div class="floating-card-scroll" id="right-planner"></div>
          <div class="floating-scroll-rail" aria-hidden="true">
            <div class="floating-scroll-thumb"></div>
          </div>
        </aside>

        <input id="input-load-json" type="file" accept=".json" style="display:none" />
      </div>
      <div id="studio-toast" class="toast" role="status" aria-live="polite"></div>
    `;

    this.attachFloatingScrollOverlay(
      this.root.querySelector<HTMLElement>('#left-inspector-shell')!,
      this.root.querySelector<HTMLElement>('#left-inspector')!,
    );
    this.attachFloatingScrollOverlay(
      this.root.querySelector<HTMLElement>('#right-planner-shell')!,
      this.root.querySelector<HTMLElement>('#right-planner')!,
    );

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

    this.root.querySelector('#cam-preset-iso')?.addEventListener('click', () => this.viewport?.setCameraPreset('iso'));
    this.root.querySelector('#cam-preset-top')?.addEventListener('click', () => this.viewport?.setCameraPreset('top'));
    this.root.querySelector('#cam-preset-front')?.addEventListener('click', () => this.viewport?.setCameraPreset('front'));

    this.root.querySelector('#btn-mode-single')!.addEventListener('click', () => {
      if (this.state.mode === 'single') return;
      this.clearLabelDebounce();
      this.state.mode = 'single';
      this.closeAllPopovers();
      this.saveState();
      this.renderUI(true);
    });

    this.root.querySelector('#btn-mode-cutout')!.addEventListener('click', () => {
      if (this.state.mode === 'cutout') return;
      this.clearLabelDebounce();
      this.state.mode = 'cutout';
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
        } else if (this.redrawBinId) {
          e.preventDefault();
          this.redrawBinId = null;
          this.renderUI(false);
        } else if (this.state.mode === 'cutout' && this.cutoutNotchStampMode) {
          e.preventDefault();
          this.cutoutNotchStampMode = false;
          this.cutoutCanvas.update(
            this.state.cutoutBin,
            this.selectedCutoutPocketId,
            false,
            this.cutoutDefaultNotchRadiusMm,
          );
          this.syncCutoutNotchButtonInLeftCard();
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

      // Do not fire canvas/tray hotkeys while a menu/popover is open or outside editing steps
      if (this.exportMenuOpen || this.settingsMenuOpen || this.shortcutsOpen || this.autofillMenuOpen) return;
      if (this.state.mode === 'multi' && (this.state.workflowStep === 'plan' || this.state.workflowStep === 'export')) return;
      if (this.state.mode === 'cutout' && this.state.cutoutStep !== 'arrange') return;

      const lower = e.key.toLowerCase();
      if (this.state.mode === 'cutout') {
        if (lower === 'r' && this.selectedCutoutPocketId) {
          e.preventDefault();
          this.rotateSelectedCutoutPocket(e.shiftKey ? 270 : 90);
        } else if (!e.shiftKey && (e.key === 'Delete' || e.key === 'Backspace') && this.selectedCutoutPocketId) {
          e.preventDefault();
          this.deleteCutoutPocket(this.selectedCutoutPocketId);
        }
        return;
      }

      if (e.shiftKey) return;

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
        if (this.state.bins.length > 0) {
          e.preventDefault();
          this.deleteBin(this.getActiveBin().id);
        }
      } else if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < this.state.layerCount) {
          e.preventDefault();
          this.setActiveLayer(idx);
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
        this.redrawBinId = null;
        this.cutoutNotchStampMode = false;
        this.reconcileSelectedCutoutPocket();
        this.packCacheKey = '';
        this.hardwareCacheKey = '';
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

  private setCutoutStep(step: CutoutWorkflowStep): void {
    if (this.state.cutoutStep === step) return;
    this.state.cutoutStep = step;
    this.cutoutNotchStampMode = false;
    this.saveState();
    this.renderUI(step === 'preview');
  }

  private setWorkflowStep(step: WorkflowStep): void {
    if (this.state.workflowStep === step) return;
    const prevWasExport = this.state.workflowStep === 'export';
    const nextIsExport = step === 'export';
    this.state.workflowStep = step;
    this.redrawBinId = null;
    this.autofillMenuOpen = false;
    this.saveState();
    this.renderUI(prevWasExport !== nextIsExport);
  }

  private setActiveLayer(layer: DrawerLayer): void {
    const clamped = Math.max(0, Math.min(this.state.layerCount - 1, Math.round(layer)));
    if (this.state.activeLayer === clamped) return;
    this.state.activeLayer = clamped;
    this.redrawBinId = null;
    const layerBins = getLayerBins(this.state.bins, clamped);
    if (layerBins.length > 0 && !layerBins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = layerBins[0].id;
    }
    this.saveState();
    this.renderUI(false);
  }

  private addDrawerLayer(): void {
    if (this.state.layerCount >= MAX_DRAWER_LAYERS) return;
    const nextCount = this.state.layerCount + 1;
    this.recordUndo(`Add Layer ${nextCount}`);
    this.state.layerCount = nextCount;
    this.state.activeLayer = nextCount - 1;
    this.redrawBinId = null;
    this.autofillMenuOpen = false;
    this.saveState();
    this.renderUI(false);
    this.showToast(`Added Layer ${nextCount}`);
  }

  private removeTopDrawerLayer(): void {
    if (this.state.layerCount <= 1) return;
    const removedLayerNum = this.state.layerCount;
    const nextCount = this.state.layerCount - 1;
    const removedBinsCount = this.state.bins.filter((b) => (b.drawerLayer ?? 0) >= nextCount).length;

    this.clearLabelDebounce();
    this.recordUndo(`Remove Layer ${removedLayerNum}`);
    this.state.layerCount = nextCount;
    this.state.bins = this.state.bins.filter((b) => (b.drawerLayer ?? 0) < nextCount);
    this.state.activeLayer = Math.min(this.state.activeLayer, nextCount - 1);
    this.redrawBinId = null;
    this.autofillMenuOpen = false;
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
      const activeBins = getLayerBins(this.state.bins, this.state.activeLayer);
      this.state.selectedBinId = activeBins[0]?.id ?? this.state.bins[0]?.id ?? '';
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      removedBinsCount > 0
        ? `Removed Layer ${removedLayerNum} (${removedBinsCount} tray${removedBinsCount === 1 ? '' : 's'}) · Ctrl+Z to undo`
        : `Removed Layer ${removedLayerNum}`,
    );
  }

  private isLabelSegmentNotched(
    seg: BinWallSegment,
    effectiveNotches: { north: boolean; south: boolean; east: boolean; west: boolean },
  ): boolean {
    return Boolean(effectiveNotches[seg.wall] && seg.unitLen >= 2);
  }

  private pickBestUnnotchedLabelSeg(bin: BinConfig): BinWallSegment | null {
    const effectiveNotches = clampNotchesForBin(bin, bin.notches);
    const runs = getBinPerimeterRuns(bin);
    const openRuns = runs.filter((r) => !this.isLabelSegmentNotched(r, effectiveNotches));
    if (openRuns.length === 0) return null;

    const autoSeg = resolveLabelShelfSegment({ ...bin, labelSide: 'auto', labelSegmentKey: undefined });
    if (autoSeg && !this.isLabelSegmentNotched(autoSeg, effectiveNotches)) {
      return autoSeg;
    }

    const shortWalls: LabelWall[] =
      bin.gridX > bin.gridY ? ['east', 'west', 'north', 'south'] : ['north', 'south', 'east', 'west'];
    const wallRank = (w: LabelWall) => shortWalls.indexOf(w);
    const outwardCoord = (s: BinWallSegment): number => {
      if (s.wall === 'north') return s.startGridV[1];
      if (s.wall === 'south') return -s.startGridV[1];
      if (s.wall === 'east') return s.startGridV[0];
      return -s.startGridV[0];
    };

    return [...openRuns].sort((a, b) => {
      if (wallRank(a.wall) !== wallRank(b.wall)) return wallRank(a.wall) - wallRank(b.wall);
      if (b.unitLen !== a.unitLen) return b.unitLen - a.unitLen;
      return outwardCoord(b) - outwardCoord(a);
    })[0];
  }

  private reconcileLabelWithNotches(bin: BinConfig): void {
    const effectiveNotches = clampNotchesForBin(bin, bin.notches);
    const activeSeg = resolveLabelShelfSegment(bin);
    if (activeSeg && !this.isLabelSegmentNotched(activeSeg, effectiveNotches)) return;

    const fallback = this.pickBestUnnotchedLabelSeg(bin);
    if (!fallback) {
      bin.labelShelf = false;
      return;
    }

    const autoSeg = resolveLabelShelfSegment({ ...bin, labelSide: 'auto', labelSegmentKey: undefined });
    if (autoSeg && autoSeg.key === fallback.key) {
      bin.labelSide = 'auto';
      bin.labelSegmentKey = undefined;
    } else {
      bin.labelSide = fallback.wall;
      bin.labelSegmentKey = fallback.key;
    }
  }

  private mutateActiveBin(mutator: (bin: BinConfig) => void, label = 'Edit tray', refit = false): void {
    this.recordUndo(label);
    const bin = this.getActiveBin();
    mutator(bin);
    this.reconcileLabelWithNotches(bin);
    if (/^\d+×\d+/.test(bin.name)) {
      const suffix = bin.name.replace(/^\d+×\d+/, '');
      bin.name = `${bin.gridX}×${bin.gridY}${suffix}`;
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(refit);
  }

  private renderUI(refitCamera = false): void {
    const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
    const prevFocusId = activeEl && this.root.contains(activeEl) && activeEl.id ? activeEl.id : '';
    let prevFocusSelector = '';
    if (!prevFocusId && activeEl && this.root.contains(activeEl)) {
      const attrNames = [
        'data-label-mode',
        'data-label-segment',
        'data-notch-side',
        'data-scoop-side',
        'data-plate-idx',
        'data-cutout-step',
        'data-mat-size',
        'data-part-id',
        'data-pocket-id',
        'data-select-pocket',
        'data-cutout-color',
        'data-add-lib-part',
      ];
      for (const attr of attrNames) {
        const val = activeEl.getAttribute(attr);
        if (val) {
          prevFocusSelector = `[${attr}="${CSS.escape(val)}"]`;
          break;
        }
      }
    }

    const shell = this.root.querySelector<HTMLElement>('#studio-shell')!;
    const canvasStage = this.root.querySelector<HTMLElement>('#canvas-stage')!;
    const cutoutStage = this.root.querySelector<HTMLElement>('#cutout-stage')!;
    const leftShell = this.root.querySelector<HTMLElement>('#left-inspector-shell')!;
    const leftScroll = this.root.querySelector<HTMLElement>('#left-inspector')!;
    const rightScroll = this.root.querySelector<HTMLElement>('#right-planner')!;

    const singleBtn = this.root.querySelector('#btn-mode-single')!;
    const cutoutBtn = this.root.querySelector('#btn-mode-cutout')!;
    const multiBtn = this.root.querySelector('#btn-mode-multi')!;

    const isSingle = this.state.mode === 'single';
    const isCutout = this.state.mode === 'cutout';
    const isMulti = this.state.mode === 'multi';

    const modeStepKey = `${this.state.mode}:${isMulti ? this.state.workflowStep : isCutout ? this.state.cutoutStep : ''}`;
    if (modeStepKey !== this.lastModeAndStep) {
      this.lastModeAndStep = modeStepKey;
      leftScroll.scrollTop = 0;
      rightScroll.scrollTop = 0;
      if (window.scrollY > 0) {
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      this.cutoutNotchStampMode = false;
    }

    shell.classList.toggle('has-workflow', !isSingle);
    shell.classList.toggle('mode-cutout', isCutout);
    singleBtn.classList.toggle('active', isSingle);
    singleBtn.setAttribute('aria-pressed', String(isSingle));
    cutoutBtn.classList.toggle('active', isCutout);
    cutoutBtn.setAttribute('aria-pressed', String(isCutout));
    multiBtn.classList.toggle('active', isMulti);
    multiBtn.setAttribute('aria-pressed', String(isMulti));

    this.reconcileSelectedCutoutPocket();

    const packResult = this.getProjectPackResult();
    if (this.state.selectedPlateIndex >= packResult.plates.length) {
      this.state.selectedPlateIndex = Math.max(0, packResult.plates.length - 1);
    }

    this.renderWorkflowBar(packResult);
    this.renderTopbarExport(packResult);

    // Coordinate 3D canvas stage vs 2D Cutout workspace stage BEFORE measuring viewport
    const showCaptureStage = isCutout && this.state.cutoutStep === 'capture';
    const showArrangeStage = isCutout && this.state.cutoutStep === 'arrange';
    const show3dStage = !showCaptureStage && !showArrangeStage;

    const leftCard = this.root.querySelector<HTMLElement>('#left-inspector')!;
    const rightShell = this.root.querySelector<HTMLElement>('#right-planner-shell')!;
    const rightCard = this.root.querySelector<HTMLElement>('#right-planner')!;
    let canvasJustRevealed = false;
    if (showCaptureStage) {
      this.cutoutCanvas.unmount();
      canvasStage.style.display = 'none';
      cutoutStage.style.display = 'flex';
      cutoutStage.setAttribute('role', 'main');
      cutoutStage.classList.add('with-sidebars', 'is-capture');
      cutoutStage.classList.remove('is-arrange');
      leftShell.style.display = '';
      rightShell.style.display = '';
      this.cutoutCapture.mount(cutoutStage, leftCard, rightCard);
    } else if (showArrangeStage) {
      this.cutoutCapture.unmount();
      canvasStage.style.display = 'none';
      cutoutStage.style.display = 'flex';
      cutoutStage.setAttribute('role', 'main');
      cutoutStage.classList.add('with-sidebars', 'is-arrange');
      cutoutStage.classList.remove('is-capture');
      leftShell.style.display = '';
      this.cutoutCanvas.mount(
        cutoutStage,
        this.state.cutoutBin,
        this.selectedCutoutPocketId,
        this.cutoutNotchStampMode,
      );
      this.cutoutCanvas.update(
        this.state.cutoutBin,
        this.selectedCutoutPocketId,
        this.cutoutNotchStampMode,
        this.cutoutDefaultNotchRadiusMm,
      );
    } else {
      this.cutoutCapture.unmount();
      this.cutoutCanvas.unmount();
      cutoutStage.style.display = 'none';
      cutoutStage.removeAttribute('role');
      cutoutStage.classList.remove('with-sidebars', 'is-capture', 'is-arrange');
      leftShell.style.display = '';
      canvasJustRevealed = canvasStage.style.display === 'none';
      canvasStage.style.display = '';
      if (canvasJustRevealed) {
        this.viewport?.resize();
      }
    }

    this.renderLeftCard(packResult);
    this.renderRightCard(packResult);
    if (show3dStage) {
      this.renderViewport(refitCamera || canvasJustRevealed, packResult);
    }

    if ((prevFocusId || prevFocusSelector) && (!document.activeElement || document.activeElement === document.body)) {
      const nextEl = prevFocusId
        ? this.root.querySelector<HTMLElement>(`#${CSS.escape(prevFocusId)}`)
        : this.root.querySelector<HTMLElement>(prevFocusSelector);
      if (nextEl && !(nextEl instanceof HTMLButtonElement && nextEl.disabled)) {
        nextEl.focus({ preventScroll: true });
      }
    }
  }

  private renderWorkflowBar(pack: ProjectPackResult): void {
    const bar = this.root.querySelector<HTMLElement>('#workflow-bar')!;
    if (this.state.mode === 'single') {
      bar.style.display = 'none';
      bar.innerHTML = '';
      return;
    }

    bar.style.display = 'flex';

    if (this.state.mode === 'cutout') {
      bar.setAttribute('aria-label', 'Custom cutout workflow');
      const step = this.state.cutoutStep;
      const pocketCount = this.state.cutoutBin.cutouts?.length ?? 0;
      const steps: Array<{ id: CutoutWorkflowStep; num: string; title: string; meta: string }> = [
        { id: 'capture', num: '1', title: 'Capture', meta: `${this.state.partLibrary.length}` },
        { id: 'arrange', num: '2', title: 'Arrange', meta: `${pocketCount}` },
        { id: 'preview', num: '3', title: '3D & Export', meta: describeBinShape(this.state.cutoutBin) },
      ];

      bar.innerHTML = `
        <div class="workflow-pills">
          ${steps
            .map(
              (s) => `
            <button
              type="button"
              class="workflow-step-btn ${step === s.id ? 'active' : ''}"
              data-cutout-step="${s.id}"
              ${step === s.id ? 'aria-current="step"' : ''}
            >
              <span class="wf-num">${s.num}</span>
              <span class="wf-title">${s.title}</span>
              <span class="wf-meta">${escapeHtml(s.meta)}</span>
            </button>
          `,
            )
            .join('')}
        </div>
      `;

      bar.querySelectorAll<HTMLButtonElement>('[data-cutout-step]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.setCutoutStep(btn.dataset.cutoutStep as CutoutWorkflowStep);
        });
      });
      return;
    }

    bar.setAttribute('aria-label', 'Multi-bin workflow');
    const step = this.state.workflowStep;
    const plateBadge = pack.plates.length > 0 ? `${pack.plates.length}p` : '0p';
    const steps: Array<{ id: WorkflowStep; num: string; title: string; meta: string }> = [
      { id: 'plan', num: '1', title: 'Drawer Size', meta: `${this.state.drawerCols}×${this.state.drawerRows}` },
      { id: 'configure', num: '2', title: 'Design Bins', meta: `${this.state.bins.length}` },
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
    const labeledCount = this.state.bins.filter(
      (b) => !hasCutoutPockets(b) && b.labelText.trim().length > 0,
    ).length;

    const shortcutsPopoverHtml = this.shortcutsOpen
      ? `
      <div class="export-popover shortcuts-popover" role="dialog" aria-label="Keyboard shortcuts">
        <div class="export-pop-heading">Keyboard Shortcuts</div>
        <div class="shortcut-list">
          <div class="shortcut-row"><span>Undo</span><kbd>Ctrl/⌘ Z</kbd></div>
          <div class="shortcut-row"><span>Redo</span><kbd>Ctrl/⌘ ⇧ Z</kbd></div>
          <div class="shortcut-row"><span>Rotate tray / cutout 90°</span><kbd>R</kbd></div>
          <div class="shortcut-row"><span>Duplicate tray</span><kbd>D</kbd></div>
          <div class="shortcut-row"><span>Delete tray / cutout</span><kbd>Del</kbd></div>
          <div class="shortcut-row"><span>Switch layers</span><kbd>1</kbd>–<kbd>3</kbd></div>
          <div class="shortcut-row"><span>Close menu / tool</span><kbd>Esc</kbd></div>
        </div>
      </div>
    `
      : '';

    const settingsPopoverHtml = this.settingsMenuOpen
      ? `
      <div class="export-popover settings-popover" role="dialog" aria-label="Project file settings">
        <div class="export-pop-heading">Project File</div>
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
    const hasActiveAmsLabel = (target: BinConfig): boolean => {
      if (hasCutoutPockets(target)) return false;
      if (this.state.labelStyle.mode !== 'flush' || !target.labelShelf || target.labelText.trim().length === 0) {
        return false;
      }
      const { bodyHeight } = computeBinHeights(target);
      if (bodyHeight - GF.FLOOR_Z <= 12) return false;
      const seg = resolveLabelShelfSegment(target);
      if (!seg) return false;
      const eff = clampNotchesForBin(target, target.notches);
      return !(eff[seg.wall] && seg.unitLen >= 2);
    };
    const singleHasAmsLabel = hasActiveAmsLabel(bin);
    const multiHasAmsLabel = this.state.bins.some((b) => hasActiveAmsLabel(b));
    const singleHasLabel = !hasCutoutPockets(bin) && bin.labelText.trim().length > 0;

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
              <button id="pop-export-single-label" type="button" class="export-pop-btn" ${!singleHasLabel ? 'disabled' : ''}>
                <span>1:1 Printable Label</span>
                <small>${singleHasLabel ? '.svg' : 'No label'}</small>
              </button>
            </div>
          `
              : ''
          }
        `
        : this.state.mode === 'cutout'
          ? `
          <button id="btn-export-trigger" type="button" class="btn-export" aria-expanded="${this.exportMenuOpen}">
            Export ${ICONS.chevronDown}
          </button>
          ${
            this.exportMenuOpen
              ? `
            <div class="export-popover" role="dialog" aria-label="Cutout export options">
              <div class="export-pop-heading">Custom Cutout Bin</div>
              <button id="pop-export-cutout-3mf" type="button" class="export-pop-btn primary">
                <span>Bambu Studio Project</span>
                <small>${escapeHtml(describeBinShape(bin))} .3mf</small>
              </button>
              <button id="pop-export-cutout-stl" type="button" class="export-pop-btn">
                <span>Watertight Mesh</span>
                <small>${escapeHtml(describeBinShape(bin))} .stl</small>
              </button>
              <button id="pop-export-cutout-testfit" type="button" class="export-pop-btn" ${!hasCutoutPockets(this.state.cutoutBin) ? 'disabled' : ''}>
                <span>2 mm Test-Fit Ring</span>
                <small>~5 min · .3mf</small>
              </button>

              <div class="export-pop-heading" style="margin-top:4px;">Calibration Mat</div>
              <button id="pop-export-cutout-mat" type="button" class="export-pop-btn">
                <span>1:1 Calibration Mat</span>
                <small>${escapeHtml(getCalibrationMatSpec(this.state.calibrationMatSize).shortLabel)} .pdf</small>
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
      <button id="btn-settings-trigger" type="button" class="btn-icon-quiet ${this.settingsMenuOpen ? 'active' : ''}" title="Project JSON & reset" aria-label="Project files and reset" aria-expanded="${this.settingsMenuOpen}">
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
      this.renderTopbarExport(this.getProjectPackResult());
      this.root.querySelector<HTMLElement>('#btn-shortcuts-trigger')?.focus();
    });

    mount.querySelector('#btn-settings-trigger')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.settingsMenuOpen = !this.settingsMenuOpen;
      this.exportMenuOpen = false;
      this.shortcutsOpen = false;
      this.renderTopbarExport(this.getProjectPackResult());
      this.root.querySelector<HTMLElement>('#btn-settings-trigger')?.focus();
    });

    if (this.settingsMenuOpen) {
      mount.querySelector('#btn-save-json')?.addEventListener('click', () => {
        triggerBlobDownload(JSON.stringify(this.state, null, 2), 'gridfinity_project.json', 'application/json');
        this.settingsMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
        this.showToast('Saved gridfinity_project.json');
      });
      mount.querySelector('#btn-load-json')?.addEventListener('click', () => {
        this.settingsMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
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
      this.renderTopbarExport(this.getProjectPackResult());
      this.root.querySelector<HTMLElement>('#btn-export-trigger')?.focus();
    });

    if (this.exportMenuOpen) {
      if (this.state.mode === 'single') {
        mount.querySelector('#pop-export-single-3mf')?.addEventListener('click', () => {
          this.exportSingleBin3mf(this.getActiveBin());
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        mount.querySelector('#pop-export-single-stl')?.addEventListener('click', () => {
          this.exportSingleBin(this.getActiveBin());
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        mount.querySelector('#pop-export-single-label')?.addEventListener('click', () => {
          this.exportLabelSheet([this.getActiveBin()]);
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        return;
      }

      if (this.state.mode === 'cutout') {
        mount.querySelector('#pop-export-cutout-3mf')?.addEventListener('click', () => {
          this.exportSingleBin3mf(this.state.cutoutBin);
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        mount.querySelector('#pop-export-cutout-stl')?.addEventListener('click', () => {
          this.exportSingleBin(this.state.cutoutBin);
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        mount.querySelector('#pop-export-cutout-testfit')?.addEventListener('click', () => {
          this.exportCutoutTestFitRing(this.state.cutoutBin);
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
        });
        mount.querySelector('#pop-export-cutout-mat')?.addEventListener('click', () => {
          const matSize = this.state.calibrationMatSize;
          const bytes = generateCalibrationMatPdf(matSize);
          const fname = `gridfinity_calibration_mat_${matSize}.pdf`;
          triggerBlobDownload(bytes, fname, 'application/pdf');
          this.exportMenuOpen = false;
          this.renderTopbarExport(this.getProjectPackResult());
          this.showToast(`Downloaded ${fname}`);
        });
        return;
      }

      mount.querySelector('#pop-export-bambu-3mf')?.addEventListener('click', () => {
        const freshPack = this.getProjectPackResult();
        this.exportProjectBambu3mf(freshPack);
        this.exportMenuOpen = false;
        this.renderTopbarExport(freshPack);
      });
      mount.querySelector('#pop-export-selected-3mf')?.addEventListener('click', () => {
        this.exportSingleBin3mf(this.getActiveBin());
        this.exportMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
      });
      mount.querySelector('#pop-export-selected')?.addEventListener('click', () => {
        this.exportSingleBin(this.getActiveBin());
        this.exportMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
      });
      mount.querySelector('#pop-export-zip')?.addEventListener('click', () => {
        this.exportAllIndividualZip();
        this.exportMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
      });
      mount.querySelector('#pop-export-labels')?.addEventListener('click', () => {
        this.exportLabelSheet();
        this.exportMenuOpen = false;
        this.renderTopbarExport(this.getProjectPackResult());
      });
      mount.querySelectorAll<HTMLButtonElement>('[data-pop-bed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.state.bedPresetId = btn.dataset.popBed as BedPresetId;
          this.state.selectedPlateIndex = 0;
          this.packCacheKey = '';
          this.hardwareCacheKey = '';
          this.saveState();
          this.renderUI(this.state.workflowStep === 'export');
        });
      });
      mount.querySelector('#pop-export-plates')?.addEventListener('click', () => {
        const freshPack = this.getProjectPackResult();
        this.exportPackedPlates(freshPack);
        this.exportMenuOpen = false;
        this.renderTopbarExport(freshPack);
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
    if (this.state.mode === 'cutout') {
      if (this.state.cutoutStep === 'capture') {
        return;
      }
      if (this.state.cutoutStep === 'arrange') {
        this.renderCutoutArrangeLeftCard(card);
        return;
      }
      this.renderCutoutPreviewLeftCard(card);
      return;
    }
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
    if (fit.heightMm !== null && fit.maxStandardU !== null) {
      heightNote =
        fit.maxStandardU >= 2
          ? `Max height ≤ ${fit.maxStandardU}U`
          : '<span class="drawer-fit-warn">Too shallow (&lt;2U)</span>';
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

      <div class="card-section" style="padding-top:12px;">
        <button id="btn-step1-next" type="button" class="btn-step-next">
          <span>Next: Design Bins</span>
          ${ICONS.arrowRight}
        </button>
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
    card.querySelector('#btn-step1-next')?.addEventListener('click', () => this.setWorkflowStep('configure'));

    card.scrollTop = prevScrollTop;
  }

  /**
   * Renders an interactive top-down SVG map matching the bin's exact geometry (rectangular or custom polyomino),
   * where every straight exterior wall portion can be clicked individually to place the label shelf.
   */
  private buildLabelShapeMapHtml(
    bin: BinConfig,
    activeSeg: BinWallSegment | null,
    effectiveNotches: { north: boolean; south: boolean; east: boolean; west: boolean },
    isAuto: boolean,
  ): string {
    const runs = getBinPerimeterRuns(bin);
    const cells = getBinCells(bin);
    const gridX = Math.max(1, bin.gridX);
    const gridY = Math.max(1, bin.gridY);
    const cellPx = Math.min(136 / gridX, 74 / gridY, 34);
    const pad = 12;
    const shapeW = gridX * cellPx;
    const shapeH = gridY * cellPx;
    const svgW = Math.max(112, shapeW + pad * 2);
    const svgH = Math.max(64, shapeH + pad * 2);
    const ox = (svgW - shapeW) / 2;
    const oy = (svgH - shapeH) / 2;

    const toSvg = ([gx, gy]: [number, number]): [number, number] => [
      ox + gx * cellPx,
      oy + (gridY - gy) * cellPx,
    ];

    const polyPoints = runs
      .map((r) => {
        const [x, y] = toSvg(r.startGridV);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const cellRects = cells
      .map(([cx, cy]) => {
        const x = ox + cx * cellPx;
        const y = oy + (gridY - cy - 1) * cellPx;
        return `<rect class="lm-grid-line" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cellPx.toFixed(1)}" height="${cellPx.toFixed(1)}" fill="none" />`;
      })
      .join('');

    const wallTitles: Record<LabelWall, string> = {
      north: 'Back wall (+Y)',
      south: 'Front wall (−Y)',
      east: 'Right wall (+X)',
      west: 'Left wall (−X)',
    };

    const openRuns = runs.filter((seg) => !this.isLabelSegmentNotched(seg, effectiveNotches));
    const hasOpenWalls = openRuns.length > 0;

    const segHtml = openRuns
      .map((seg) => {
        const [x0, y0] = toSvg(seg.startGridV);
        const [x1, y1] = toSvg(seg.endGridV);
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const trim = Math.min(len * 0.24, Math.max(4.5, cellPx * 0.22));
        const bx0 = x0 + ux * trim;
        const by0 = y0 + uy * trim;
        const bx1 = x1 - ux * trim;
        const by1 = y1 - uy * trim;
        const isActive = Boolean(bin.labelShelf && activeSeg && activeSeg.key === seg.key);
        const tip = `${wallTitles[seg.wall]} (${seg.unitLen}u)`;
        return `
          <g
            class="lm-seg ${isActive ? 'active' : ''}"
            data-label-segment="${escapeHtml(seg.key)}"
            data-label-side="${seg.wall}"
            role="button"
            tabindex="0"
            aria-pressed="${isActive}"
            aria-label="Place label on ${escapeHtml(tip)}"
          >
            <title>${escapeHtml(tip)}</title>
            <line x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" stroke="transparent" stroke-width="18" stroke-linecap="round" />
            <line class="lm-bar" x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" />
          </g>
        `;
      })
      .join('');

    return `
      <div class="label-shape-map-wrap">
        <svg class="label-shape-map" viewBox="0 0 ${svgW.toFixed(1)} ${svgH.toFixed(1)}" role="group" aria-label="Tap any available wall portion to place the bin label">
          <polygon class="lm-poly" points="${polyPoints}" />
          ${cellRects}
          ${segHtml}
        </svg>
        ${
          hasOpenWalls
            ? `<button type="button" data-label-auto="true" class="lm-auto-btn ${isAuto && bin.labelShelf ? 'active' : ''}" title="Automatically place label on the best short-side wall portion" aria-pressed="${isAuto}">${isAuto ? 'Auto · Short' : 'Reset to Auto'}</button>`
            : `<button type="button" class="lm-auto-btn" disabled title="Remove a side notch to place a bin label">All walls notched</button>`
        }
      </div>
    `;
  }

  /**
   * Builds a geometry-accurate interactive SVG map of the bin's exterior walls for Side Notches.
   * Segments >= 2u toggle that cardinal wall's notch; 1u segments render muted/disabled.
   */
  private buildNotchShapeMapHtml(
    bin: BinConfig,
    effectiveNotches: { north: boolean; south: boolean; east: boolean; west: boolean },
    eligibleSides: LabelWall[],
    allEligibleOn: boolean,
  ): string {
    const runs = getBinPerimeterRuns(bin);
    const cells = getBinCells(bin);
    const gridX = Math.max(1, bin.gridX);
    const gridY = Math.max(1, bin.gridY);
    const cellPx = Math.min(136 / gridX, 74 / gridY, 34);
    const pad = 12;
    const shapeW = gridX * cellPx;
    const shapeH = gridY * cellPx;
    const svgW = Math.max(112, shapeW + pad * 2);
    const svgH = Math.max(64, shapeH + pad * 2);
    const ox = (svgW - shapeW) / 2;
    const oy = (svgH - shapeH) / 2;

    const toSvg = ([gx, gy]: [number, number]): [number, number] => [
      ox + gx * cellPx,
      oy + (gridY - gy) * cellPx,
    ];

    const polyPoints = runs
      .map((r) => {
        const [x, y] = toSvg(r.startGridV);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const cellRects = cells
      .map(([cx, cy]) => {
        const x = ox + cx * cellPx;
        const y = oy + (gridY - cy - 1) * cellPx;
        return `<rect class="lm-grid-line" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cellPx.toFixed(1)}" height="${cellPx.toFixed(1)}" fill="none" />`;
      })
      .join('');

    const wallTitles: Record<LabelWall, string> = {
      north: 'Back wall (+Y)',
      south: 'Front wall (−Y)',
      east: 'Right wall (+X)',
      west: 'Left wall (−X)',
    };

    const segHtml = runs
      .map((seg) => {
        const [x0, y0] = toSvg(seg.startGridV);
        const [x1, y1] = toSvg(seg.endGridV);
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const trim = Math.min(len * 0.24, Math.max(4.5, cellPx * 0.22));
        const bx0 = x0 + ux * trim;
        const by0 = y0 + uy * trim;
        const bx1 = x1 - ux * trim;
        const by1 = y1 - uy * trim;
        const eligible = seg.unitLen >= 2;
        const isActive = Boolean(eligible && effectiveNotches[seg.wall]);
        const tip = eligible
          ? `${wallTitles[seg.wall]} (${seg.unitLen}u) — click to ${isActive ? 'remove' : 'add'} notch`
          : `${wallTitles[seg.wall]} (1u) — requires 2+ units`;
        return `
          <g
            class="lm-seg nm-seg ${isActive ? 'active' : ''} ${eligible ? '' : 'disabled'}"
            ${eligible ? `data-notch-side="${seg.wall}" role="button" tabindex="0" aria-pressed="${isActive}"` : 'aria-disabled="true"'}
            aria-label="${escapeHtml(tip)}"
          >
            <title>${escapeHtml(tip)}</title>
            ${eligible ? `<line x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" stroke="transparent" stroke-width="18" stroke-linecap="round" />` : ''}
            <line class="lm-bar" x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" />
          </g>
        `;
      })
      .join('');

    const showToggleAllBtn = eligibleSides.length > 1;
    const toggleAllLabel = allEligibleOn && eligibleSides.length > 2 ? 'Long Walls' : `All ${eligibleSides.length} Eligible`;
    const toggleAllTitle =
      allEligibleOn && eligibleSides.length > 2
        ? 'Reset notches to long walls only'
        : `Notch all ${eligibleSides.length} eligible walls`;

    return `
      <div class="label-shape-map-wrap notch-shape-map-wrap">
        <svg class="label-shape-map notch-shape-map" viewBox="0 0 ${svgW.toFixed(1)} ${svgH.toFixed(1)}" role="group" aria-label="Tap any 2+ unit wall edge to toggle its side notch">
          <polygon class="lm-poly" points="${polyPoints}" />
          ${cellRects}
          ${segHtml}
        </svg>
        ${
          showToggleAllBtn
            ? `<button id="notch-all" type="button" class="lm-auto-btn ${allEligibleOn ? 'active' : ''}" ${eligibleSides.length <= 2 && allEligibleOn ? 'disabled' : ''} title="${toggleAllTitle}">${toggleAllLabel}</button>`
            : ''
        }
      </div>
    `;
  }

  /**
   * Builds a geometry-accurate interactive SVG map of the bin's exterior walls for Floor Scoop.
   * Every cardinal wall can be toggled independently on or off.
   */
  private buildScoopShapeMapHtml(
    bin: BinConfig,
    effectiveScoops: { north: boolean; south: boolean; east: boolean; west: boolean },
    allScoopOn: boolean,
  ): string {
    const runs = getBinPerimeterRuns(bin);
    const cells = getBinCells(bin);
    const gridX = Math.max(1, bin.gridX);
    const gridY = Math.max(1, bin.gridY);
    const cellPx = Math.min(136 / gridX, 74 / gridY, 34);
    const pad = 12;
    const shapeW = gridX * cellPx;
    const shapeH = gridY * cellPx;
    const svgW = Math.max(112, shapeW + pad * 2);
    const svgH = Math.max(64, shapeH + pad * 2);
    const ox = (svgW - shapeW) / 2;
    const oy = (svgH - shapeH) / 2;

    const toSvg = ([gx, gy]: [number, number]): [number, number] => [
      ox + gx * cellPx,
      oy + (gridY - gy) * cellPx,
    ];

    const polyPoints = runs
      .map((r) => {
        const [x, y] = toSvg(r.startGridV);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const cellRects = cells
      .map(([cx, cy]) => {
        const x = ox + cx * cellPx;
        const y = oy + (gridY - cy - 1) * cellPx;
        return `<rect class="lm-grid-line" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cellPx.toFixed(1)}" height="${cellPx.toFixed(1)}" fill="none" />`;
      })
      .join('');

    const wallTitles: Record<LabelWall, string> = {
      north: 'Back wall (+Y)',
      south: 'Front wall (−Y)',
      east: 'Right wall (+X)',
      west: 'Left wall (−X)',
    };

    const segHtml = runs
      .map((seg) => {
        const [x0, y0] = toSvg(seg.startGridV);
        const [x1, y1] = toSvg(seg.endGridV);
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len = Math.hypot(dx, dy) || 1;
        const ux = dx / len;
        const uy = dy / len;
        const trim = Math.min(len * 0.24, Math.max(4.5, cellPx * 0.22));
        const bx0 = x0 + ux * trim;
        const by0 = y0 + uy * trim;
        const bx1 = x1 - ux * trim;
        const by1 = y1 - uy * trim;
        const isActive = Boolean(effectiveScoops[seg.wall]);
        const tip = `${wallTitles[seg.wall]} (${seg.unitLen}u) — click to ${isActive ? 'remove' : 'add'} floor scoop`;
        return `
          <g
            class="lm-seg sc-seg ${isActive ? 'active' : ''}"
            data-scoop-side="${seg.wall}"
            role="button"
            tabindex="0"
            aria-pressed="${isActive}"
            aria-label="${escapeHtml(tip)}"
          >
            <title>${escapeHtml(tip)}</title>
            <line x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" stroke="transparent" stroke-width="18" stroke-linecap="round" />
            <line class="lm-bar" x1="${bx0.toFixed(1)}" y1="${by0.toFixed(1)}" x2="${bx1.toFixed(1)}" y2="${by1.toFixed(1)}" />
          </g>
        `;
      })
      .join('');

    const toggleAllLabel = allScoopOn ? 'Front Only' : 'All 4 Walls';
    const toggleAllTitle = allScoopOn
      ? 'Reset floor scoop to front wall only'
      : 'Add floor scoop to all 4 walls';

    return `
      <div class="label-shape-map-wrap scoop-shape-map-wrap">
        <svg class="label-shape-map scoop-shape-map" viewBox="0 0 ${svgW.toFixed(1)} ${svgH.toFixed(1)}" role="group" aria-label="Tap any wall edge to toggle its floor scoop">
          <polygon class="lm-poly" points="${polyPoints}" />
          ${cellRects}
          ${segHtml}
        </svg>
        <button id="scoop-all" type="button" class="lm-auto-btn ${allScoopOn ? 'active' : ''}" title="${toggleAllTitle}">${toggleAllLabel}</button>
      </div>
    `;
  }

  /**
   * Single-Bin & Step 2 Left Card: Selected Bin Inspector with Uniform Label Input.
   */
  private renderBinInspectorCard(card: HTMLElement): void {
    const prevScrollTop = card.scrollTop;
    if (this.state.mode === 'multi' && this.state.bins.length === 0) {
      card.innerHTML = `
        <div class="card-section">
          <span class="field-label">No Bins Yet</span>
          <p class="muted-helper" style="margin-top:6px;">Drag cells on the 2D drawer grid or click <strong>Autofill</strong> on the right to add your first bin.</p>
        </div>
      `;
      return;
    }

    const bin = this.getActiveBin();
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const fullH = computeBinHeights({ ...bin, heightPreset: 'full', useCustomU: false });
    const halfH = computeBinHeights({ ...bin, heightPreset: 'half', useCustomU: false });
    const activeHeights = computeBinHeights(bin);
    const activeU = resolveBinHeightU(bin);
    const customShape = isCustomShapeBin(bin);
    const cellCount = getBinCells(bin).length;

    if (hasCutoutPockets(bin)) {
      const pockets = bin.cutouts ?? [];
      card.innerHTML = `
        <div class="card-section">
          <div class="row-between">
            <div>
              <span class="field-label">Custom Cutout Tray</span>
              <span class="field-meta" style="margin-left:5px;">${escapeHtml(describeBinShape(bin))} · ${outerX.toFixed(0)}×${outerY.toFixed(0)}mm</span>
            </div>
            <span class="capture-badge is-3d">${pockets.length} part${pockets.length === 1 ? '' : 's'}</span>
          </div>
          <div class="cutout-summary-chips" style="margin-top:8px;">
            ${pockets.map((p) => `<span class="cutout-mini-chip">${escapeHtml(p.name)}</span>`).join('')}
          </div>
          <p class="muted-helper" style="margin-top:8px;">
            Solid-deck custom cutout tray — dividers, floor scoops, side notches, and label shelves are suppressed to protect precision pockets.
          </p>
          <button id="btn-edit-in-cutout-tab" type="button" class="btn-step-next" style="margin-top:10px;">
            ${ICONS.cutout}
            <span>Edit in Cutout Tab</span>
            ${ICONS.arrowRight}
          </button>
        </div>

        <div class="card-section">
          <div class="row-between">
            <span class="field-label">Height</span>
            <span class="field-meta">7mm U</span>
          </div>
          <div class="height-pill-toggle">
            <button id="btn-height-full" type="button" class="${activeU === GF.STANDARD_FULL_U ? 'active' : ''}">
              6U · ${fullH.totalHeight.toFixed(1)}mm
            </button>
            <button id="btn-height-half" type="button" class="${activeU === GF.STANDARD_HALF_U ? 'active' : ''}">
              3U · ${halfH.totalHeight.toFixed(1)}mm
            </button>
          </div>
          <div class="adv-row" style="margin-top:9px;">
            <span class="adv-row-sub">Custom U (${activeHeights.totalHeight.toFixed(1)} mm)</span>
            <div class="stepper compact">
              <button id="step-u-dec" type="button" aria-label="Decrease U height" ${activeU <= 2 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${activeU}U</span>
              <button id="step-u-inc" type="button" aria-label="Increase U height" ${activeU >= 12 ? 'disabled' : ''}>+</button>
            </div>
          </div>
          <div class="adv-row" style="margin-top:10px;">
            <span class="adv-row-label">Stackable Lip</span>
            <label class="switch">
              <input id="toggle-stackable" type="checkbox" aria-label="Toggle stackable lip" ${bin.stackable ? 'checked' : ''} />
              <span class="switch-track"></span>
            </label>
          </div>
        </div>
      `;

      card.querySelector('#btn-edit-in-cutout-tab')?.addEventListener('click', () => {
        this.openBinInCutoutTab(bin);
      });
      card.querySelector('#btn-height-full')?.addEventListener('click', () => {
        this.mutateActiveBin((b) => {
          b.heightPreset = 'full';
          b.useCustomU = false;
          b.customU = GF.STANDARD_FULL_U;
        }, 'Set 6U height');
      });
      card.querySelector('#btn-height-half')?.addEventListener('click', () => {
        this.mutateActiveBin((b) => {
          b.heightPreset = 'half';
          b.useCustomU = false;
          b.customU = GF.STANDARD_HALF_U;
        }, 'Set 3U height');
      });
      card.querySelector('#step-u-dec')?.addEventListener('click', () => {
        this.mutateActiveBin((b) => {
          const next = Math.max(2, resolveBinHeightU(b) - 1);
          b.customU = next;
          b.useCustomU = true;
        }, 'Adjust height');
      });
      card.querySelector('#step-u-inc')?.addEventListener('click', () => {
        this.mutateActiveBin((b) => {
          const next = Math.min(12, resolveBinHeightU(b) + 1);
          b.customU = next;
          b.useCustomU = true;
        }, 'Adjust height');
      });
      card.querySelector<HTMLInputElement>('#toggle-stackable')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.stackable = (e.target as HTMLInputElement).checked), 'Toggle stackable lip');
      });
      card.scrollTop = prevScrollTop;
      return;
    }

    const notchElig = getNotchEligibility(bin);
    const notchesAllowed = canHaveSideNotches(bin);
    const effectiveNotches = clampNotchesForBin(bin, bin.notches);
    const notchesOn = notchesAllowed && hasAnyNotch(bin);
    const eligibleSides = (['north', 'south', 'east', 'west'] as const).filter((side) => notchElig[side]);
    const allEligibleOn = eligibleSides.length > 0 && eligibleSides.every((side) => effectiveNotches[side]);
    const bestAutoLabelSeg = this.pickBestUnnotchedLabelSeg(bin);
    const hasOpenLabelWalls = bestAutoLabelSeg !== null;
    const activeLabelSeg = resolveLabelShelfSegment(bin);
    const labelWall = activeLabelSeg ? activeLabelSeg.wall : getLabelShelfWall(bin);
    const labelSide: LabelSide = bin.labelSide ?? 'auto';
    const isLabelAuto = Boolean(
      hasOpenLabelWalls &&
      activeLabelSeg &&
      bestAutoLabelSeg &&
      activeLabelSeg.key === bestAutoLabelSeg.key &&
      (labelSide === 'auto' || bin.labelSegmentKey === bestAutoLabelSeg.key),
    );
    const labelWallNames: Record<LabelWall, string> = {
      north: 'Back',
      south: 'Front',
      east: 'Right',
      west: 'Left',
    };
    const labelWallName = labelWallNames[labelWall];
    const autoLabelHex = pickAutoLabelColor(bin.color);
    const autoLabelName = autoLabelHex === '#FFFFFF' ? 'White' : 'Black';
    const labelOn = Boolean(bin.labelShelf && hasOpenLabelWalls);
    const labelHeightSuppressed = Boolean(labelOn && activeHeights.bodyHeight - GF.FLOOR_Z <= 12);
    const labelMapHtml = labelOn
      ? this.buildLabelShapeMapHtml(bin, activeLabelSeg, effectiveNotches, isLabelAuto)
      : '';
    const notchMapHtml = notchesOn
      ? this.buildNotchShapeMapHtml(bin, effectiveNotches, eligibleSides, allEligibleOn)
      : '';
    const effectiveScoops = getEffectiveScoopSides(bin);
    const scoopOn = hasAnyScoop(bin);
    const allScoopOn =
      effectiveScoops.north && effectiveScoops.south && effectiveScoops.east && effectiveScoops.west;
    const scoopMapHtml = scoopOn
      ? this.buildScoopShapeMapHtml(bin, effectiveScoops, allScoopOn)
      : '';
    const scoopSpanText = bin.floorScoopFull ? 'Wall-to-Wall' : 'Tapered';

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">Size</span>
            <span class="field-meta" style="margin-left:5px;">${outerX.toFixed(0)}×${outerY.toFixed(0)}mm</span>
          </div>
          <button id="btn-reset-single" type="button" class="quiet-link-btn" title="Reset bin to defaults">Reset</button>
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
          <div class="label-header-group">
            <label class="field-label" for="${labelOn ? 'bin-label-input' : 'toggle-label'}">Bin Label</label>
            <span id="bin-label-meta" class="field-meta ${labelOn ? '' : 'is-off'}" title="${
              !hasOpenLabelWalls
                ? 'All walls are notched — remove a side notch to add a label'
                : labelOn
                  ? `Label shelf on ${labelWallName} wall${activeLabelSeg ? ` (${activeLabelSeg.unitLen}u)` : ''}${isLabelAuto ? ' · auto short side' : ''}`
                  : 'Label shelf off — toggle on to add a label'
            }">${
              !hasOpenLabelWalls
                ? 'All notched'
                : !labelOn
                  ? 'Off'
                  : this.state.labelStyle.mode === 'flush'
                    ? `${labelWallName} · <span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:${autoLabelHex};margin:0 3px 1px 1px;"></span>${autoLabelName}`
                    : `${labelWallName} · Recessed`
            }</span>
          </div>
          <label class="switch" title="${
            !hasOpenLabelWalls
              ? 'All walls are notched — remove a side notch to enable label shelf'
              : labelOn
                ? 'Hide label shelf (keeps label text)'
                : 'Enable label shelf'
          }">
            <input id="toggle-label" type="checkbox" aria-label="Toggle label shelf" ${labelOn ? 'checked' : ''} ${hasOpenLabelWalls ? '' : 'disabled'} />
            <span class="switch-track"></span>
          </label>
        </div>
        ${
          labelOn
            ? `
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
          ${labelMapHtml}
          <div class="label-mode-seg" role="group" aria-label="Label print style (project-wide)" title="Applies to all bins in this project">
            ${(
              [
                ['flush', 'Flush · AMS', 'Project-wide: flush multi-color AMS inlay (0 mm protrusion, stackable)'],
                ['recessed', 'Recessed', 'Project-wide: single-color recessed pocket with tactile letters (no AMS needed)'],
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
          ${
            labelHeightSuppressed
              ? `<div class="inline-note" style="margin-top:6px;">${ICONS.alert}<span>Bin is too shallow (2U) for a label shelf — use 3U+ height.</span></div>`
              : ''
          }
        `
            : ''
        }
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Height</span>
          <span class="field-meta">7mm U</span>
        </div>

        <div class="height-pill-toggle">
          <button id="btn-height-full" type="button" class="${activeU === GF.STANDARD_FULL_U ? 'active' : ''}">
            6U · ${fullH.totalHeight.toFixed(1)}mm
          </button>
          <button id="btn-height-half" type="button" class="${activeU === GF.STANDARD_HALF_U ? 'active' : ''}">
            3U · ${halfH.totalHeight.toFixed(1)}mm
          </button>
        </div>

        <div class="adv-row" style="margin-top:9px;">
          <span class="adv-row-sub">Custom U (${activeHeights.totalHeight.toFixed(1)} mm)</span>
          <div class="stepper compact">
            <button id="step-u-dec" type="button" aria-label="Decrease U height" ${activeU <= 2 ? 'disabled' : ''}>−</button>
            <span class="stepper-val">${activeU}U</span>
            <button id="step-u-inc" type="button" aria-label="Increase U height" ${activeU >= 12 ? 'disabled' : ''}>+</button>
          </div>
        </div>
      </div>

      <div class="card-section">
        <div class="row-between">
          <div class="label-header-group">
            <label class="field-label" for="toggle-notches-master">Side Notches</label>
            ${
              !notchesAllowed
                ? `<span class="field-meta is-off" title="Side notches require a 2+ unit wall">Needs 2u+</span>`
                : !notchesOn
                  ? `<span class="field-meta is-off">Off</span>`
                  : ''
            }
          </div>
          <label class="switch" title="${notchesAllowed ? 'Toggle uniform side notches' : 'Side notches require a 2+ unit wall'}">
            <input id="toggle-notches-master" type="checkbox" aria-label="Toggle side notches" ${notchesOn ? 'checked' : ''} ${notchesAllowed ? '' : 'disabled'} />
            <span class="switch-track"></span>
          </label>
        </div>
        ${notchesOn ? notchMapHtml : ''}
      </div>

      <div class="card-section">
        <div class="row-between">
          <div class="label-header-group">
            <label class="field-label" for="toggle-scoop">Floor Scoop</label>
            ${!scoopOn ? `<span class="field-meta is-off">Off</span>` : ''}
          </div>
          <label class="switch" title="Toggle curved floor scoop">
            <input id="toggle-scoop" type="checkbox" aria-label="Toggle floor scoop" ${scoopOn ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
        ${
          scoopOn
            ? `
          ${scoopMapHtml}
          <button id="btn-scoop-adv" type="button" class="sub-accordion-trigger ${this.scoopAdvancedOpen ? 'open' : ''}" aria-expanded="${this.scoopAdvancedOpen}" style="margin-top:4px;">
            <span>Scoop options</span>
            <span class="sub-accordion-meta">
              <span id="scoop-adv-meta">${scoopSpanText} · ${bin.floorScoopRadius ?? 12}mm</span>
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
          </div>
        `
            : ''
        }
      </div>
    `;

    card.querySelector('#btn-reset-single')?.addEventListener('click', () => this.resetSingleBin());

    // Bind Size steppers
    card.querySelector('#step-gx-dec')?.addEventListener('click', () => this.resizeActiveBin(-1, 0));
    card.querySelector('#step-gx-inc')?.addEventListener('click', () => this.resizeActiveBin(1, 0));
    card.querySelector('#step-gy-dec')?.addEventListener('click', () => this.resizeActiveBin(0, -1));
    card.querySelector('#step-gy-inc')?.addEventListener('click', () => this.resizeActiveBin(0, 1));
    card.querySelector('#btn-fill-rect')?.addEventListener('click', () => this.convertActiveBinToRect());

    // Label Shelf toggle (promoted into Bin Label header; preserves labelText when toggled off)
    card.querySelector<HTMLInputElement>('#toggle-label')?.addEventListener('change', (e) => {
      this.mutateActiveBin((b) => (b.labelShelf = (e.target as HTMLInputElement).checked), 'Toggle label shelf');
    });

    // Live Bin Label input (strictly preserves input focus, avoids selector injection, and never swallows clicks on blur!)
    const labelInput = card.querySelector<HTMLInputElement>('#bin-label-input');
    const clearLabelBtn = card.querySelector<HTMLButtonElement>('#btn-clear-label');
    labelInput?.addEventListener('input', () => {
      const nextVal = sanitizeLabelText(labelInput.value);
      const target = this.getActiveBin();
      this.recordUndo('Edit bin label', `label:${target.id}`);
      target.labelText = nextVal;
      const bestAutoSeg = this.pickBestUnnotchedLabelSeg(target);
      if (nextVal.length > 0 && !target.labelShelf && bestAutoSeg) {
        this.reconcileLabelWithNotches(target);
        target.labelShelf = true;
        const shelfCheckbox = card.querySelector<HTMLInputElement>('#toggle-label');
        if (shelfCheckbox) shelfCheckbox.checked = true;
        const activeSeg = resolveLabelShelfSegment(target);
        const wName = labelWallNames[activeSeg ? activeSeg.wall : getLabelShelfWall(target)];
        const metaEl = card.querySelector<HTMLElement>('#bin-label-meta');
        if (metaEl) {
          metaEl.classList.remove('is-off');
          const autoHex = pickAutoLabelColor(target.color);
          const autoName = autoHex === '#FFFFFF' ? 'White' : 'Black';
          metaEl.innerHTML =
            this.state.labelStyle.mode === 'flush'
              ? `${wName} · <span class="ams-swatch-chip" style="display:inline-block;vertical-align:middle;background:${autoHex};margin:0 3px 1px 1px;"></span>${autoName}`
              : `${wName} · Recessed`;
        }
        card.querySelectorAll<SVGElement>('[data-label-segment]').forEach((segEl) => {
          const on = Boolean(activeSeg && segEl.dataset.labelSegment === activeSeg.key);
          segEl.classList.toggle('active', on);
          segEl.setAttribute('aria-pressed', String(on));
        });
        const autoBtn = card.querySelector<HTMLButtonElement>('[data-label-auto]');
        if (autoBtn) {
          const isAuto = Boolean(
            activeSeg &&
            activeSeg.key === bestAutoSeg.key &&
            (!target.labelSide || target.labelSide === 'auto' || target.labelSegmentKey === bestAutoSeg.key),
          );
          autoBtn.classList.toggle('active', isAuto);
          autoBtn.setAttribute('aria-pressed', String(isAuto));
        }
      }
      this.packCacheKey = '';
      this.saveState();

      if (clearLabelBtn) {
        clearLabelBtn.style.display = nextVal.length > 0 ? '' : 'none';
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

    // Shape-accurate Label Wall Map: tap any individual wall portion or reset to Auto · Short
    card.querySelectorAll<SVGElement>('[data-label-segment]').forEach((segEl) => {
      const selectSegment = () => {
        const nextSegKey = segEl.dataset.labelSegment;
        const nextSide = segEl.dataset.labelSide as LabelSide;
        if (!nextSegKey || !nextSide) return;
        this.mutateActiveBin((b) => {
          b.labelSide = nextSide;
          b.labelSegmentKey = nextSegKey;
          b.labelShelf = true;
        }, 'Move label wall');
      };
      segEl.addEventListener('click', selectSegment);
      segEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectSegment();
        }
      });
    });
    card.querySelector<HTMLButtonElement>('[data-label-auto]')?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.labelSide = 'auto';
        b.labelSegmentKey = undefined;
        b.labelShelf = true;
      }, 'Auto short-side label');
    });

    // Label print style picker (Flush · AMS / Recessed — project-wide)
    card.querySelectorAll<HTMLButtonElement>('[data-label-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.labelMode as LabelMode;
        if (this.state.labelStyle.mode === nextMode) return;
        const desc = nextMode === 'flush' ? 'Flush AMS labels' : 'Recessed labels';
        this.recordUndo(desc);
        this.state.labelStyle.mode = nextMode;
        this.packCacheKey = '';
        this.saveState();
        this.renderUI(false);
      });
    });

    // Height (7mm U standard)
    card.querySelector('#btn-height-full')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'full';
        b.useCustomU = false;
        b.customU = GF.STANDARD_FULL_U;
      }, 'Set 6U height'),
    );
    card.querySelector('#btn-height-half')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'half';
        b.useCustomU = false;
        b.customU = GF.STANDARD_HALF_U;
      }, 'Set 3U height'),
    );
    card.querySelector('#step-u-dec')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        const nextU = Math.max(2, resolveBinHeightU(b) - 1);
        b.customU = nextU;
        if (nextU === GF.STANDARD_FULL_U) {
          b.heightPreset = 'full';
          b.useCustomU = false;
        } else if (nextU === GF.STANDARD_HALF_U) {
          b.heightPreset = 'half';
          b.useCustomU = false;
        } else {
          b.useCustomU = true;
        }
      }, 'Adjust height U'),
    );
    card.querySelector('#step-u-inc')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        const nextU = Math.min(12, resolveBinHeightU(b) + 1);
        b.customU = nextU;
        if (nextU === GF.STANDARD_FULL_U) {
          b.heightPreset = 'full';
          b.useCustomU = false;
        } else if (nextU === GF.STANDARD_HALF_U) {
          b.heightPreset = 'half';
          b.useCustomU = false;
        } else {
          b.useCustomU = true;
        }
      }, 'Adjust height U'),
    );

    // Side notches master toggle + geometry-accurate SVG map with sibling-side hover sync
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

    const notchSegEls = Array.from(card.querySelectorAll<SVGElement>('[data-notch-side]'));
    notchSegEls.forEach((segEl) => {
      const side = segEl.dataset.notchSide as LabelWall;
      const toggleSide = () => {
        this.mutateActiveBin((b) => {
          if (!getNotchEligibility(b)[side]) return;
          b.notches[side] = !b.notches[side];
        }, `Toggle ${labelWallNames[side].toLowerCase()} notch`);
      };
      segEl.addEventListener('click', toggleSide);
      segEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleSide();
        }
      });
      segEl.addEventListener('pointerenter', () => {
        for (const el of notchSegEls) {
          if (el.dataset.notchSide === side) el.classList.add('sibling-hover');
        }
      });
      segEl.addEventListener('pointerleave', () => {
        for (const el of notchSegEls) el.classList.remove('sibling-hover');
      });
    });

    // Floor Scoop master toggle + geometry-accurate SVG wall map + options
    card.querySelector<HTMLInputElement>('#toggle-scoop')?.addEventListener('change', (e) => {
      const enabled = (e.target as HTMLInputElement).checked;
      if (!enabled) this.scoopAdvancedOpen = false;
      this.mutateActiveBin((b) => {
        b.floorScoop = enabled;
        if (!enabled) {
          b.floorScoopSides = { north: false, south: false, east: false, west: false };
        } else {
          const eff = getEffectiveScoopSides(b);
          b.floorScoopSides =
            eff.north || eff.south || eff.east || eff.west
              ? eff
              : { north: false, south: true, east: false, west: false };
        }
      }, 'Toggle floor scoop');
    });

    card.querySelector('#scoop-all')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        const eff = getEffectiveScoopSides(b);
        const isAll = eff.north && eff.south && eff.east && eff.west;
        b.floorScoop = true;
        b.floorScoopSides = isAll
          ? { north: false, south: true, east: false, west: false }
          : { north: true, south: true, east: true, west: true };
      }, 'Toggle all floor scoop walls'),
    );

    const scoopSegEls = Array.from(card.querySelectorAll<SVGElement>('[data-scoop-side]'));
    scoopSegEls.forEach((segEl) => {
      const side = segEl.dataset.scoopSide as LabelWall;
      const toggleSide = () => {
        this.mutateActiveBin((b) => {
          const next = getEffectiveScoopSides(b);
          next[side] = !next[side];
          const anyOn = next.north || next.south || next.east || next.west;
          b.floorScoopSides = next;
          b.floorScoop = anyOn;
          if (!anyOn) this.scoopAdvancedOpen = false;
        }, `Toggle ${labelWallNames[side].toLowerCase()} floor scoop`);
      };
      segEl.addEventListener('click', toggleSide);
      segEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleSide();
        }
      });
      segEl.addEventListener('pointerenter', () => {
        for (const el of scoopSegEls) {
          if (el.dataset.scoopSide === side) el.classList.add('sibling-hover');
        }
      });
      segEl.addEventListener('pointerleave', () => {
        for (const el of scoopSegEls) el.classList.remove('sibling-hover');
      });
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
        if (metaEl) metaEl.textContent = `${active.floorScoopFull ? 'Wall-to-Wall' : 'Tapered'} · ${val}mm`;
        if (this.scoopSliderRafId === null) {
          this.scoopSliderRafId = requestAnimationFrame(() => {
            this.scoopSliderRafId = null;
            this.renderViewport(false, this.getProjectPackResult());
          });
        }
      });
      scoopRadiusSlider.addEventListener('change', () => {
        radiusUndoRecorded = false;
        this.saveState();
      });
    }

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

    const getItemGrams = (item: ProjectPackResult['plates'][number]['items'][number]): number => {
      if (item.kind === 'bin' && item.bin) {
        return this.getBinGeometry(item.bin).metrics.estimatedGrams;
      }
      if (item.kind === 'baseplate' && item.tile) {
        const key = `bp:${item.tile.cols}x${item.tile.rows}:${this.state.baseplate.style}:${item.tile.outerNorth ? 1 : 0}${item.tile.outerSouth ? 1 : 0}${item.tile.outerEast ? 1 : 0}${item.tile.outerWest ? 1 : 0}`;
        return this.getCachedMeshGrams(key, this.getBaseplateTileMesh(item.tile, this.state.baseplate.style));
      }
      if (item.kind === 'spacer' && item.spacer) {
        const key = `sp:${item.spacer.widthMm.toFixed(1)}x${item.spacer.depthMm.toFixed(1)}x${item.spacer.heightMm.toFixed(1)}`;
        return this.getCachedMeshGrams(key, this.getSpacerMesh(item.spacer));
      }
      return 0;
    };

    let activePlateGrams = 0;
    if (activePlate) {
      for (const item of activePlate.items) {
        activePlateGrams += getItemGrams(item);
      }
    }

    let totalGrams = 0;
    let totalItems = 0;
    for (const p of pack.plates) {
      totalItems += p.items.length;
      for (const item of p.items) {
        totalGrams += getItemGrams(item);
      }
    }

    const hasActiveFlushLabel =
      this.state.labelStyle.mode === 'flush' &&
      this.state.bins.some(
        (b) =>
          !hasCutoutPockets(b) &&
          b.labelShelf &&
          b.labelText.trim().length > 0 &&
          !this.getBinGeometry(b).metrics.labelShelfSuppressed,
      );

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
          hasActiveFlushLabel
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
          <button id="btn-back-to-configure" type="button" class="quiet-outline-btn full-w">${ICONS.arrowLeft} Back to Design Bins</button>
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

    card
      .querySelector('#btn-step3-export-bambu')
      ?.addEventListener('click', () => this.exportProjectBambu3mf(this.getProjectPackResult()));
    card
      .querySelector('#btn-step3-export-plates')
      ?.addEventListener('click', () => this.exportPackedPlates(this.getProjectPackResult()));
    card
      .querySelector('#btn-step3-export-active-plate')
      ?.addEventListener('click', () =>
        this.exportSinglePlate(this.getProjectPackResult(), this.state.selectedPlateIndex),
      );
    card.querySelector('#btn-back-to-configure')?.addEventListener('click', () => this.setWorkflowStep('configure'));

    card.scrollTop = prevScrollTop;
  }

  private renderRightCard(pack: ProjectPackResult): void {
    const shell = this.root.querySelector<HTMLElement>('#right-planner-shell')!;
    const card = this.root.querySelector<HTMLElement>('#right-planner')!;

    if (this.state.mode === 'cutout') {
      shell.style.display = '';
      if (this.state.cutoutStep === 'capture') {
        return;
      }
      if (this.state.cutoutStep === 'arrange') {
        this.renderCutoutArrangeRightCard(card);
      } else {
        this.renderCutoutPreviewRightCard(card);
      }
      return;
    }

    if (this.state.mode !== 'multi') {
      shell.style.display = '';
      this.renderRightSingleShapePainter(card);
      return;
    }

    if (this.state.workflowStep === 'plan') {
      shell.style.display = 'none';
      card.innerHTML = '';
      return;
    }

    shell.style.display = '';
    if (this.state.workflowStep === 'configure') {
      this.renderRightDrawerPlanner(card);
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
    const resolvedLabelSeg = bin.labelShelf ? resolveLabelShelfSegment(bin) : null;
    const labelCue = (() => {
      if (!bin.labelShelf) return 'Label: Off';
      const wall = resolvedLabelSeg?.wall ?? getLabelShelfWall(bin);
      const isAuto = !bin.labelSegmentKey && (!bin.labelSide || bin.labelSide === 'auto');
      const tag =
        wall === 'east'
          ? 'Right (+X)'
          : wall === 'west'
            ? 'Left (−X)'
            : wall === 'south'
              ? 'Front (−Y)'
              : 'Back (+Y)';
      return `Label: ${tag}${isAuto ? ' · Auto' : ''}`;
    })();

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">Bin Shape</span>
            <span class="field-meta" style="margin-left:5px;">${bin.gridX}×${bin.gridY} · ${cellCount}u</span>
          </div>
          <div class="header-icon-actions">
            <button id="btn-single-rotate" type="button" class="mini-icon-btn" title="Rotate 90° (R)" aria-label="Rotate bin 90 degrees">${ICONS.rotateCw}</button>
          </div>
        </div>

        <div class="shape-axis-cue" aria-hidden="true">
          <span>${labelCue}</span>
          <span>7×7 max</span>
        </div>

        <div id="single-shape-grid-mount"></div>

        <div class="shape-axis-cue bottom" aria-hidden="true">
          <span>${getEffectiveScoopSides(bin).south ? 'Front (−Y · Scoop)' : 'Front (−Y)'}</span>
        </div>

        <p class="drawer-hint">Drag to draw L, T, U, or + shapes — or click cells to add &amp; carve.</p>
      </div>

      <div class="card-section single-bridge-section">
        <span class="field-label">Build a Set</span>
        <p class="muted-helper" style="margin-top:4px;">Carry this bin—with all heights, scoops, notches, dividers, and labels—into Multi-Bin mode.</p>
        <button id="btn-send-to-drawer" type="button" class="btn-step-next" style="margin-top:10px;">
          ${ICONS.grid}
          <span>Add to Drawer Set</span>
          ${ICONS.arrowRight}
        </button>
      </div>
    `;

    const mount = card.querySelector<HTMLElement>('#single-shape-grid-mount')!;
    renderSingleShapeGrid(mount, bin, {
      onApplyShape: (gridX, gridY, cells, actionLabel) =>
        this.applySingleBinShape(gridX, gridY, cells, actionLabel),
      onNotice: (msg) => this.showToast(msg),
    });

    card.querySelector('#btn-single-rotate')?.addEventListener('click', () => this.rotateActiveBinCW());
    card.querySelector('#btn-send-to-drawer')?.addEventListener('click', () => this.sendSingleBinToDrawer());

    card.scrollTop = prevScroll;
  }

  private sendSingleBinToDrawer(): void {
    this.recordUndo('Add single bin to drawer');
    const res = createDrawerBinFromSingle(
      this.state.singleBin,
      this.state.bins,
      this.state.drawerCols,
      this.state.drawerRows,
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      MAX_DRAWER_CELLS,
    );

    this.state.drawerCols = res.nextCols;
    this.state.drawerRows = res.nextRows;
    this.state.drawerWidthMm = res.nextWidthMm;
    this.state.drawerDepthMm = res.nextDepthMm;
    this.state.bins.push(res.bin);
    this.state.selectedBinId = res.bin.id;
    this.state.mode = 'multi';
    this.state.workflowStep = 'configure';
    this.state.activeLayer = 0;
    this.state.previewMode = 'drawer';
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(true);

    const shapeLabel = describeBinShape(res.bin);
    const uLabel = `${resolveBinHeightU(res.bin)}U`;
    if (!res.placed) {
      this.showToast(`Added ${shapeLabel} · ${uLabel} to Drawer — expand drawer or resize to fit`);
    } else if (res.expandedDrawer) {
      this.showToast(`Added ${shapeLabel} · ${uLabel} (expanded drawer to ${res.nextCols}×${res.nextRows})`);
    } else {
      this.showToast(`Added ${shapeLabel} · ${uLabel} to Drawer`);
    }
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
        if (b.labelSegmentKey) {
          const validKeys = new Set(getBinPerimeterRuns(b).map((r) => r.key));
          if (!validKeys.has(b.labelSegmentKey)) {
            b.labelSegmentKey = undefined;
          }
        }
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
      this.state.drawerHeightMm,
      getBaseplateFloorZ(this.state.baseplate),
    ).filter((i) => i.kind === 'unsupported' || i.kind === 'uneven');

    if (issues.length === 0) return;

    this.recordUndo('Fix stacked layer support');
    const badIds = new Set(issues.map((i) => i.binId));
    let movedToL1 = 0;
    let repackedUpper = 0;

    const maxLayer = this.state.bins.reduce((m, b) => Math.max(m, b.drawerLayer ?? 0), 0);
    let nextBins = getLayerBins(this.state.bins, 0).slice();

    for (let targetLayer = 1; targetLayer <= maxLayer; targetLayer++) {
      const layerBins = getLayerBins(this.state.bins, targetLayer);
      if (layerBins.length === 0) continue;

      const sup = getCellSupportMap(nextBins, cols, rows, targetLayer);
      const supportZMap = new Map<string, number>();
      for (const [k, info] of sup) {
        if (info.canStack) supportZMap.set(k, info.stackZ);
      }

      if (supportZMap.size > 0) {
        const opt = optimizeDrawerLayout(layerBins, cols, rows, supportZMap);
        for (const b of opt.bins) {
          if (b.drawerX !== null && b.drawerY !== null) {
            if (badIds.has(b.id)) repackedUpper++;
            nextBins.push(b);
          } else {
            const openL1 = findOpenLayerSlot(nextBins, cols, rows, b.gridX, b.gridY, 0, b.id, b.cells);
            movedToL1++;
            nextBins.push({
              ...b,
              cutouts: cloneCutouts(b.cutouts),
              drawerLayer: 0,
              drawerX: openL1 ? openL1.x : null,
              drawerY: openL1 ? openL1.y : null,
            });
          }
        }
      } else {
        for (const b of layerBins) {
          if (!badIds.has(b.id)) {
            nextBins.push(b);
            continue;
          }
          const openL1 = findOpenLayerSlot(nextBins, cols, rows, b.gridX, b.gridY, 0, b.id, b.cells);
          movedToL1++;
          nextBins.push({
            ...b,
            cutouts: cloneCutouts(b.cutouts),
            drawerLayer: 0,
            drawerX: openL1 ? openL1.x : null,
            drawerY: openL1 ? openL1.y : null,
          });
        }
      }
    }

    this.state.bins = nextBins;
    if (movedToL1 > 0 && getLayerBins(this.state.bins, this.state.activeLayer).length === 0) {
      this.state.activeLayer = 0;
    }

    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      movedToL1 > 0
        ? `Moved ${movedToL1} unsupported tray${movedToL1 === 1 ? '' : 's'} to Layer 1`
        : `Repacked ${repackedUpper || issues.length} stacked tray${repackedUpper === 1 ? '' : 's'} onto stackable support`,
    );
  }

  /**
   * Step 2 Right Card: Multi-Layer Stacked Drawer Planner (dynamic Layer switcher, 2D Grid, Fill & Clear).
   */
  private renderRightDrawerPlanner(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const layerCount = Math.max(1, Math.min(MAX_DRAWER_LAYERS, this.state.layerCount));
    const layer = Math.max(0, Math.min(layerCount - 1, this.state.activeLayer));
    const cols = this.state.drawerCols;
    const rows = this.state.drawerRows;
    const activeLayerBins = getLayerBins(this.state.bins, layer);

    const supportMap = layer > 0 ? getCellSupportMap(this.state.bins, cols, rows, layer) : new Map();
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

    const placedActive = activeLayerBins.filter((b) => isBinInsideDrawer(b, cols, rows)).length;
    const unplacedActive = activeLayerBins.length - placedActive;
    const stackBannerHtml = this.renderStackIssueBanner();
    const selectedOnLayer = activeLayerBins.find((b) => b.id === this.state.selectedBinId) ?? null;

    const stratLabels: Record<AutofillStrategy, string> = {
      balanced: 'Balanced',
      large: 'Large trays',
      compact: 'Compact',
    };

    const layerButtonsHtml = Array.from({ length: layerCount }, (_, idx) => {
      const label = layerCount >= 3 ? `L${idx + 1}` : `Layer ${idx + 1}`;
      return `
        <button id="btn-layer-${idx}" data-layer-idx="${idx}" type="button" class="${layer === idx ? 'active' : ''}" title="Layer ${idx + 1}" aria-label="Layer ${idx + 1}">
          ${label}
        </button>
      `;
    }).join('');

    card.innerHTML = `
      <div class="card-section drawer-card-body">
        <div class="row-between">
          <div class="layer-controls">
            <div class="pill-segmented layer-seg ${layerCount >= 2 ? 'compact-layers' : ''}" role="group" aria-label="Drawer layer">
              ${layerButtonsHtml}
            </div>
            <div class="layer-stepper" role="group" aria-label="Add or remove stacked layers">
              <button id="btn-layer-remove" type="button" ${layerCount <= 1 ? 'disabled' : ''} title="${layerCount <= 1 ? 'Minimum 1 layer' : `Remove Layer ${layerCount}`}" aria-label="Remove top layer">−</button>
              <button id="btn-layer-add" type="button" ${layerCount >= MAX_DRAWER_LAYERS ? 'disabled' : ''} title="${layerCount >= MAX_DRAWER_LAYERS ? `Maximum ${MAX_DRAWER_LAYERS} layers` : `Add Layer ${layerCount + 1}`}" aria-label="Add stacked layer">+</button>
            </div>
          </div>
          <button
            id="btn-del-selected"
            type="button"
            class="quiet-outline-btn danger-outline drawer-del-tray-btn"
            ${selectedOnLayer ? '' : 'disabled'}
            title="${selectedOnLayer ? 'Delete selected tray (Del)' : 'Select a tray to delete'}"
            aria-label="Delete selected tray"
          >
            ${ICONS.trash}<span>Delete</span>
          </button>
        </div>

        <div id="drawer-grid-mount"></div>
        <div class="drawer-status-slot">
          ${
            layer > 0 && stackableSupportCells === 0
              ? `<div class="inline-note drawer-status-note" role="status">${ICONS.alert}<span class="inline-note-text">Add stackable trays (≤10U) on Layer ${layer} first to unlock Layer ${layer + 1} stacking.</span></div>`
              : `<p class="drawer-hint">${
                  layer === 0
                    ? 'Drag empty cells to draw · Drag a bin to redraw over neighbors'
                    : 'Drag stackable cells to stack · Drag a bin to redraw'
                }</p>`
          }
        </div>

        ${
          unplacedActive > 0
            ? `<div class="inline-note">${ICONS.alert}<span>${unplacedActive} tray${unplacedActive > 1 ? 's' : ''} outside drawer — expand drawer or redraw to fit.</span></div>`
            : ''
        }

        ${stackBannerHtml}

        <div class="drawer-action-bar">
          <div class="autofill-split-wrap" id="autofill-split-wrap">
            <div class="autofill-split">
              <button id="btn-drawer-autofill" type="button" class="btn-autofill-main" ${layer > 0 && stackableSupportCells === 0 ? 'disabled' : ''} title="Fill Layer ${layer + 1} (${stratLabels[this.state.autofillStrategy]})">
                ${ICONS.sparkles}<span>Fill</span>
              </button>
              <button id="btn-autofill-menu" type="button" class="btn-autofill-caret" aria-label="Fill options" aria-expanded="${this.autofillMenuOpen}" title="Fill style: ${stratLabels[this.state.autofillStrategy]}">
                ${ICONS.chevronDown}
              </button>
            </div>
          </div>

          <button id="btn-drawer-clear" type="button" class="quiet-outline-btn danger-outline" ${activeLayerBins.length === 0 ? 'disabled' : ''} title="Clear Layer ${layer + 1} trays" aria-label="Clear Layer">
            ${ICONS.trash}<span>Clear Layer</span>
          </button>
        </div>

        ${
          this.autofillMenuOpen
            ? `
          <div class="autofill-popover autofill-inline-menu" role="menu" aria-label="Fill style options">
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

        <div class="step-nav-row">
          <button id="btn-back-plan" type="button" class="quiet-outline-btn">${ICONS.arrowLeft} Drawer</button>
          <button id="btn-next-export" type="button" class="btn-step-next compact-next">
            <span>Arrange &amp; Export</span>
            ${ICONS.arrowRight}
          </button>
        </div>
      </div>
    `;

    card.querySelector('#btn-fix-stack-issues')?.addEventListener('click', () => this.fixStackValidationIssues());
    card.querySelectorAll<HTMLButtonElement>('[data-layer-idx]').forEach((btn) => {
      btn.addEventListener('click', () => this.setActiveLayer(Number(btn.dataset.layerIdx)));
    });
    card.querySelector('#btn-layer-add')?.addEventListener('click', () => this.addDrawerLayer());
    card.querySelector('#btn-layer-remove')?.addEventListener('click', () => this.removeTopDrawerLayer());

    if (selectedOnLayer) {
      card.querySelector('#btn-del-selected')?.addEventListener('click', () => this.deleteBin(selectedOnLayer.id));
    }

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
        this.showToast(`Fill style: ${stratLabels[this.state.autofillStrategy]}`);
      });
    });
    card.querySelector('#btn-drawer-refill-all')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.runDrawerAutofill(true);
    });
    card.querySelector('#btn-drawer-clear')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.clearActiveDrawerLayer();
    });
    card.querySelector('#btn-back-plan')?.addEventListener('click', () => this.setWorkflowStep('plan'));
    card.querySelector('#btn-next-export')?.addEventListener('click', () => this.setWorkflowStep('export'));

    const mount = card.querySelector<HTMLElement>('#drawer-grid-mount')!;
    renderDrawerGrid(
      mount,
      cols,
      rows,
      this.state.bins,
      this.state.selectedBinId,
      {
        onSelectBin: (binId) => {
          this.state.selectedBinId = binId;
          this.redrawBinId = null;
          this.saveState();
          this.renderUI(false);
        },
        onCreateShapeAt: (x, y, w, h, cells) => {
          this.recordUndo(`Draw ${describeBinShape({ gridX: w, gridY: h, cells })} tray`);
          const cur = this.getActiveBin();
          const color = pickNextBinColor(this.state.bins);
          const shapeLabel = describeBinShape({ gridX: w, gridY: h, cells });

          // Upper layer bins safely default to 3U so stacked trays fit cleanly in standard drawers
          const heightPreset = layer > 0 ? 'half' : cur.heightPreset;
          const useCustomU = layer > 0 ? false : cur.useCustomU;
          const customU = layer > 0 ? GF.STANDARD_HALF_U : cur.customU;

          const next = createDefaultBin({
            name: `${shapeLabel} Tray`,
            gridX: w,
            gridY: h,
            cells,
            heightPreset,
            useCustomU,
            customU,
            stackable: cur.stackable,
            color,
            drawerX: x,
            drawerY: y,
            drawerLayer: layer,
          });
          this.state.bins.push(next);
          this.state.selectedBinId = next.id;
          this.redrawBinId = null;
          this.packCacheKey = '';
          this.saveState();
          this.renderUI(false);
          this.showToast(`Created ${shapeLabel} tray on Layer ${layer + 1}`);
        },
        onRedrawBin: (binId, absCells) => {
          const bin = this.state.bins.find((b) => b.id === binId);
          if (!bin) return;
          const prevKey = getBinOccupiedDrawerCells(bin)
            .map(([cx, cy]) => `${cx},${cy}`)
            .sort()
            .join(';');
          const nextKey = absCells
            .map(([cx, cy]) => `${cx},${cy}`)
            .sort()
            .join(';');
          if (prevKey === nextKey) {
            if (this.redrawBinId) {
              this.redrawBinId = null;
              this.renderUI(false);
            }
            return;
          }

          this.recordUndo('Redraw tray');
          const res = applyRedrawOverride(this.state.bins, binId, absCells, cols, rows);
          if (!res) {
            this.redrawBinId = null;
            this.renderUI(false);
            return;
          }

          this.state.bins = res.bins;
          for (const modId of res.modifiedBinIds) {
            const modBin = this.state.bins.find((b) => b.id === modId);
            if (modBin) this.reconcileLabelWithNotches(modBin);
          }
          this.state.selectedBinId = binId;
          this.redrawBinId = null;
          this.packCacheKey = '';
          this.saveState();
          this.renderUI(false);

          const neighborChanges =
            res.modifiedBinIds.filter((id) => id !== binId).length + res.deletedBinIds.length;
          if (neighborChanges > 0) {
            this.showToast(
              `Redrew tray · updated ${neighborChanges} overlapping neighbor${neighborChanges === 1 ? '' : 's'}`,
            );
          }
        },
      },
      {
        activeLayer: layer,
        allBins: this.state.bins,
        redrawBinId: this.redrawBinId,
      },
    );
    card.scrollTop = prevScroll;
  }

  /**
   * Step 3 Right Card: Individual Part Exports (Full Control) + 1:1 Label Sheet SVG.
   */
  private renderRightIndividualExports(card: HTMLElement, _pack: ProjectPackResult): void {
    const prevScroll = card.scrollTop;
    const { tiles, spacers } = this.getDrawerHardware();
    const labeledCount = this.state.bins.filter(
      (b) => !hasCutoutPockets(b) && b.labelText.trim().length > 0,
    ).length;
    const totalIndividual = this.state.bins.length + tiles.length + spacers.length;

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Individual Exports</span>
          <span class="field-meta">${totalIndividual} files</span>
        </div>
        <p class="muted-helper" style="margin-top:4px;">${
          this.state.baseplate.enabled
            ? 'Download every tray, baseplate tile, or spacer individually for full slicer control.'
            : 'Download every tray individually for full slicer control.'
        }</p>

        <div class="step-cta-stack" style="margin-top:8px;">
          <button id="btn-ind-export-zip" type="button" class="quiet-outline-btn full-w" ${totalIndividual === 0 ? 'disabled' : ''}>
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
              const title =
                !hasCutoutPockets(b) && b.labelText.trim()
                  ? `${b.labelText.trim()} · ${describeBinShape(b)}`
                  : `${b.name}`;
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
        const file = `gridfinity_spacer_${s.edge}_seg${s.segmentIndex + 1}.stl`;
        triggerBlobDownload(meshToBinaryStl(mesh, s.label), file, 'model/stl');
        this.showToast(`Exported ${file}`);
      });
    });

    card.scrollTop = prevScroll;
  }

  private applyDrawerDimensions(widthMm: number, depthMm: number, heightMm: number | null): void {
    const maxDimMm = MAX_DRAWER_CELLS * GF.PITCH + 40;
    const clampedW = Math.round(Math.max(42, Math.min(maxDimMm, widthMm)) * 10) / 10;
    const clampedD = Math.round(Math.max(42, Math.min(maxDimMm, depthMm)) * 10) / 10;
    const clampedH =
      heightMm !== null && Number.isFinite(heightMm) && heightMm > 0
        ? Math.round(Math.max(18, Math.min(300, heightMm)) * 10) / 10
        : null;

    const syncDimInputs = () => {
      const unit = this.state.drawerUnit;
      const leftCard = this.root.querySelector<HTMLElement>('#left-inspector');
      const wInput = leftCard?.querySelector<HTMLInputElement>('#drawer-w-input');
      const dInput = leftCard?.querySelector<HTMLInputElement>('#drawer-d-input');
      const hInput = leftCard?.querySelector<HTMLInputElement>('#drawer-h-input');
      if (wInput && document.activeElement !== wInput) wInput.value = String(mmToUnit(this.state.drawerWidthMm, unit));
      if (dInput && document.activeElement !== dInput) dInput.value = String(mmToUnit(this.state.drawerDepthMm, unit));
      if (hInput && document.activeElement !== hInput) {
        hInput.value = this.state.drawerHeightMm !== null ? String(mmToUnit(this.state.drawerHeightMm, unit)) : '';
      }
    };

    // Guard against no-op edits (prevents recording fake Undo steps and unnecessary re-renders)
    if (
      clampedW === this.state.drawerWidthMm &&
      clampedD === this.state.drawerDepthMm &&
      clampedH === this.state.drawerHeightMm
    ) {
      syncDimInputs();
      return;
    }

    this.recordUndo('Resize drawer');
    const floorZ = getBaseplateFloorZ(this.state.baseplate);
    const fit = computeDrawerFit(clampedW, clampedD, clampedH, true, floorZ);
    this.state.drawerWidthMm = fit.widthMm;
    this.state.drawerDepthMm = fit.depthMm;
    this.state.drawerHeightMm = fit.heightMm;
    this.state.drawerCols = fit.cols;
    this.state.drawerRows = fit.rows;
    this.hardwareCacheKey = '';
    this.packCacheKey = '';
    this.saveState();
    syncDimInputs();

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
      if (fit.heightMm !== null && fit.maxStandardU !== null) {
        heightNote =
          fit.maxStandardU >= 2
            ? `Max height ≤ ${fit.maxStandardU}U`
            : '<span class="drawer-fit-warn">Too shallow (&lt;2U)</span>';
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
      this.renderTopbarExport(packResult);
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

    const heightPreset = layer > 0 ? 'half' : active.heightPreset;
    let useCustomU = layer > 0 ? false : active.useCustomU;
    let customU = layer > 0 ? GF.STANDARD_HALF_U : active.customU;
    if (fit.maxStandardU !== null && fit.maxStandardU >= 2) {
      const targetU = useCustomU ? customU : heightPreset === 'full' ? GF.STANDARD_FULL_U : GF.STANDARD_HALF_U;
      if (targetU > fit.maxStandardU) {
        useCustomU = true;
        customU = Math.max(2, Math.min(12, fit.maxStandardU));
      }
    }

    const otherLayerBins = this.state.bins.filter((b) => (b.drawerLayer ?? 0) !== layer);
    const activeLayerBins = getLayerBins(this.state.bins, layer);

    let supportZMap: Map<string, number> | undefined;
    if (layer > 0) {
      supportZMap = new Map<string, number>();
      const sup = getCellSupportMap(this.state.bins, this.state.drawerCols, this.state.drawerRows, layer);
      for (const [k, info] of sup) {
        if (info.canStack) supportZMap.set(k, info.stackZ);
      }
      if (supportZMap.size === 0) {
        this.showToast(`Add stackable trays on Layer ${layer} first`);
        return;
      }
    }

    const res = autofillDrawerGrid(activeLayerBins, this.state.drawerCols, this.state.drawerRows, {
      strategy: this.state.autofillStrategy,
      replaceExisting,
      maxBedUnits,
      heightPreset,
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

    this.recordUndo(replaceExisting ? `Refill Layer ${layer + 1}` : `Fill Layer ${layer + 1}`);
    this.state.bins = [...otherLayerBins, ...res.bins].sort(
      (a, b) => (a.drawerLayer ?? 0) - (b.drawerLayer ?? 0),
    );
    if (res.bins.length > 0 && !res.bins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = res.bins[0].id;
    } else if (!this.state.bins.some((b) => b.id === this.state.selectedBinId) && this.state.bins.length > 0) {
      this.state.selectedBinId = this.state.bins[0].id;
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

  private renderViewport(refitCamera: boolean, pack: ProjectPackResult): void {
    if (!this.viewport) return;
    if (this.state.mode === 'cutout' && this.state.cutoutStep !== 'preview') return;

    const activePreview: 'selected' | 'drawer' | 'plates' =
      this.state.mode === 'single' || this.state.mode === 'cutout'
        ? 'selected'
        : this.state.workflowStep === 'export'
          ? 'plates'
          : 'drawer';
    const showDrawerBins = this.state.workflowStep !== 'plan';

    const sceneKey = `${this.state.mode}:${activePreview}:${activePreview === 'plates' ? this.state.bedPresetId : ''}`;
    const shouldRefit = refitCamera || sceneKey !== this.lastSceneKey;
    this.lastSceneKey = sceneKey;

    const activeBin = this.getActiveBin();
    const bp = this.state.baseplate;
    const floorZ = getBaseplateFloorZ(bp);
    const { tiles, spacers } = this.getDrawerHardware();

    let uploadSignature = '';
    if (activePreview === 'selected') {
      const ghostFlag = this.state.mode === 'cutout' && this.state.showGhostParts ? 1 : 0;
      uploadSignature = `sel|${activeBin.id}|${this.getBinGeometryKey(activeBin)}|${activeBin.color}|g:${ghostFlag}`;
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
      const placedParts = showDrawerBins
        ? this.state.bins
            .filter((b) => isBinInsideDrawer(b, this.state.drawerCols, this.state.drawerRows))
            .map((b) => `${b.id}@${b.drawerX},${b.drawerY},L${b.drawerLayer}:${this.getBinGeometryKey(b)}:${b.color}`)
            .join('|')
        : 'no-bins';
      const bpSig = `${bp.enabled ? 1 : 0}:${bp.style}:${bp.includeSpacers ? 1 : 0}:${bp.spacerAlignment}:${this.state.bedPresetId}`;
      uploadSignature = `drw|${this.state.drawerCols}x${this.state.drawerRows}:${this.state.drawerWidthMm}x${this.state.drawerDepthMm}|${bpSig}|bins:${showDrawerBins ? 1 : 0}|${placedParts}`;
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
      const geomKey = this.getBinGeometryKey(bin);
      const { bodyMesh, labelMesh } = this.getBinGeometry(bin);
      items.push({
        id,
        binId: bin.id,
        mesh: this.getTransformedCachedMesh(`body:${geomKey}`, bodyMesh, tx, ty, tz, rotated),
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
          mesh: this.getTransformedCachedMesh(`lbl:${geomKey}`, labelMesh, tx, ty, tz, rotated),
          color: isFlushAms ? pickAutoLabelColor(bin.color) : bin.color,
          selected: false,
          castShadow: false,
          pickable: true,
          flushOverlay: isFlushAms,
          isLabel: true,
        });
      }
    };

    if (activePreview === 'selected') {
      if (needsSceneUpload) {
        pushBinSceneItems(activeBin.id, activeBin, 0, 0, 0, false, false, true);
        if (this.state.mode === 'cutout' && this.state.showGhostParts && activeBin.cutouts?.length) {
          const zDeck = computeBinHeights(activeBin).bodyHeight;
          for (const pocket of activeBin.cutouts) {
            const ghostMesh = generateGhostPartMesh(pocket, zDeck);
            if (ghostMesh) {
              items.push({
                id: `ghost:${pocket.id}`,
                mesh: ghostMesh,
                color: '#3a4a5c',
                ghost: true,
                castShadow: false,
                pickable: false,
              });
            }
          }
        }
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
              const tileKey = `bp:${placed.tile.cols}x${placed.tile.rows}:${bp.style}:${placed.tile.outerNorth ? 1 : 0}${placed.tile.outerSouth ? 1 : 0}${placed.tile.outerEast ? 1 : 0}${placed.tile.outerWest ? 1 : 0}`;
              items.push({
                id: placed.id,
                mesh: this.getTransformedCachedMesh(tileKey, mesh, cx, cy, 0, placed.rotated),
                color: BASEPLATE_PREVIEW_COLOR,
                castShadow: false,
                pickable: false,
              });
            } else if (placed.kind === 'spacer' && placed.spacer) {
              const mesh = this.getSpacerMesh(placed.spacer);
              const spKey = `sp:${placed.spacer.widthMm.toFixed(1)}x${placed.spacer.depthMm.toFixed(1)}x${placed.spacer.heightMm.toFixed(1)}`;
              items.push({
                id: placed.id,
                mesh: this.getTransformedCachedMesh(spKey, mesh, cx, cy, 0, placed.rotated),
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
      const supportMapsByLayer = new Map<number, ReturnType<typeof getCellSupportMap>>();
      const getSupportForLayer = (targetLayer: number) => {
        let cached = supportMapsByLayer.get(targetLayer);
        if (!cached) {
          cached = getCellSupportMap(
            this.state.bins,
            this.state.drawerCols,
            this.state.drawerRows,
            targetLayer,
          );
          supportMapsByLayer.set(targetLayer, cached);
        }
        return cached;
      };

      if (needsSceneUpload) {
        // 1. Optional baseplate tiles & exact-fit drawer spacers at z = 0
        for (const tile of tiles) {
          const mesh = this.getBaseplateTileMesh(tile, bp.style);
          const cx = (tile.originCol + tile.cols / 2) * GF.PITCH;
          const cy = (tile.originRow + tile.rows / 2) * GF.PITCH;
          const tileKey = `bp:${tile.cols}x${tile.rows}:${bp.style}:${tile.outerNorth ? 1 : 0}${tile.outerSouth ? 1 : 0}${tile.outerEast ? 1 : 0}${tile.outerWest ? 1 : 0}`;
          items.push({
            id: tile.id,
            mesh: this.getTransformedCachedMesh(tileKey, mesh, cx, cy, 0, false),
            color: BASEPLATE_PREVIEW_COLOR,
            castShadow: false,
            pickable: false,
          });
        }
        for (const spacer of spacers) {
          const mesh = this.getSpacerMesh(spacer);
          const spKey = `sp:${spacer.widthMm.toFixed(1)}x${spacer.depthMm.toFixed(1)}x${spacer.heightMm.toFixed(1)}`;
          items.push({
            id: spacer.id,
            mesh: this.getTransformedCachedMesh(spKey, mesh, spacer.drawerCenterX, spacer.drawerCenterY, 0, false),
            color: SPACER_PREVIEW_COLOR,
            castShadow: false,
            pickable: false,
          });
        }

        // 2. Placed stacked drawer bins (shown in Step 2 Design Bins, hidden in Step 1 Drawer Size)
        if (showDrawerBins) {
          for (const bin of this.state.bins) {
            if (!isBinInsideDrawer(bin, this.state.drawerCols, this.state.drawerRows)) continue;
            const cx = (bin.drawerX! + bin.gridX / 2) * GF.PITCH;
            const cy = (bin.drawerY! + bin.gridY / 2) * GF.PITCH;
            const binLayer = bin.drawerLayer ?? 0;
            const seated = computeBinDrawerZ(
              bin,
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              floorZ,
              false,
              binLayer > 0 ? getSupportForLayer(binLayer) : undefined,
            );
            const isUpperLayer = binLayer > 0;
            pushBinSceneItems(
              bin.id,
              bin,
              cx,
              cy,
              seated.z,
              false,
              bin.id === this.state.selectedBinId,
              !isUpperLayer && !bp.enabled,
            );
          }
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
          showDrawerFrame: bp.enabled,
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
            : isLayerCellsValid(
                this.state.bins,
                this.state.drawerCols,
                this.state.drawerRows,
                candidateCells,
                layer,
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
            b.id,
          );
          if (open) {
            b.drawerX = open.x;
            b.drawerY = open.y;
            notice = `Moved ${nextX}×${nextY} tray to an open Layer ${layer + 1} slot`;
          } else {
            b.drawerX = null;
            b.drawerY = null;
            notice = `${nextX}×${nextY} tray no longer fits on Layer ${layer + 1} — expand drawer or resize`;
          }
        }
      }
      b.gridX = nextX;
      b.gridY = nextY;
      b.cells = undefined;
      b.notches = clampNotchesForBin(b, b.notches);
      b.labelSegmentKey = undefined;
    }, 'Resize tray', this.state.mode === 'single' || this.state.mode === 'cutout');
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
          : isLayerCellsValid(
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              absAtSame,
              layer,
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
          bin.id,
          rotated.cells,
        );
        if (!open) {
          this.showToast(`Not enough free space on Layer ${layer + 1} to rotate`);
          return;
        }
        nextX = open.x;
        nextY = open.y;
        notice = 'Rotated 90° and moved to an open slot';
      }
    }

    this.recordUndo('Rotate tray 90°');
    const prevGridX = bin.gridX;
    const prevDivX = bin.dividersX;
    bin.gridX = rotated.gridX;
    bin.gridY = rotated.gridY;
    bin.cells = isCustom ? rotated.cells : undefined;
    if (bin.cutouts && bin.cutouts.length > 0) {
      bin.cutouts = rotateCutoutsCW(bin.cutouts);
    }
    bin.dividersX = bin.dividersY;
    bin.dividersY = prevDivX;
    bin.notches = clampNotchesForBin(bin, rotateNotchesCW(bin.notches));
    bin.floorScoopSides = rotateNotchesCW(getEffectiveScoopSides(bin));
    bin.labelSide = rotateLabelSideCW(bin.labelSide);
    bin.labelSegmentKey = rotateLabelSegmentKeyCW(bin.labelSegmentKey, prevGridX);
    this.reconcileLabelWithNotches(bin);
    bin.drawerX = nextX;
    bin.drawerY = nextY;
    if (!hasCutoutPockets(bin) || /^\d+×\d+/.test(bin.name)) {
      bin.name = `${describeBinShape(bin)} Tray`;
    }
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
          : isLayerCellsValid(
              this.state.bins,
              this.state.drawerCols,
              this.state.drawerRows,
              rectCells,
              layer,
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
    bin.labelSegmentKey = undefined;
    bin.notches = clampNotchesForBin(bin, bin.notches);
    this.reconcileLabelWithNotches(bin);
    bin.drawerX = nextX;
    bin.drawerY = nextY;
    if (!hasCutoutPockets(bin) || /^\d+×\d+/.test(bin.name)) {
      bin.name = `${bin.gridX}×${bin.gridY} Tray`;
    }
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
      undefined,
      localCells,
    );
    const copy = createDefaultBin({
      ...bin,
      id: `bin-${Math.random().toString(36).slice(2, 8)}`,
      cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
      cutouts: cloneCutouts(bin.cutouts),
      notches: { ...bin.notches },
      floorScoopSides: { ...getEffectiveScoopSides(bin) },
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
        : `Duplicated ${describeBinShape(bin)} (no free Layer ${layer + 1} slot)`,
    );
  }

  private deleteBin(binId: string): void {
    if (this.state.bins.length === 0) return;
    if (this.redrawBinId === binId) this.redrawBinId = null;
    this.recordUndo('Delete tray');
    if (this.state.editingDrawerBinId === binId) this.state.editingDrawerBinId = null;
    this.state.bins = this.state.bins.filter((b) => b.id !== binId);
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = this.state.bins[0]?.id ?? '';
    }
    if (this.state.bins.length === 0) {
      this.state.explodeLayers = false;
    }
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
  }

  private exportSingleBin(bin: BinConfig): void {
    let filename = buildBinFilename(bin);
    const slug = hasCutoutPockets(bin) ? '' : slugifyLabel(bin.labelText);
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
    let filename = buildBinFilename(bin).replace(/\.stl$/, '.3mf');
    const slug = hasCutoutPockets(bin) ? '' : slugifyLabel(bin.labelText);
    if (slug) {
      filename = filename.replace(/\.3mf$/, `_${slug}.3mf`);
    }
    const { mesh } = this.getBinGeometry(bin);
    const res = buildSingleBin3mf(bin, mesh, bed, this.state.labelStyle);
    triggerBlobDownload(res.bytes, filename, 'model/3mf');
    const amsNote = res.multiColorObjectCount > 0 ? ` (${res.filamentColors.length} AMS colors)` : '';
    this.showToast(`Exported ${filename} for Bambu Studio${amsNote}`);
  }

  private exportCutoutTestFitRing(bin: BinConfig): void {
    const pockets = bin.cutouts ?? [];
    if (pockets.length === 0) {
      this.showToast('Add at least one traced part first');
      return;
    }
    const ring = generateTestFitRingMesh(pockets, 2.0, 5.5);
    if (!ring) {
      this.showToast('Could not generate test-fit ring for current pockets');
      return;
    }
    const bed = BED_PRESETS[this.state.bedPresetId];
    const baseSlug = slugifyLabel(bin.name || pockets[0].name || 'cutout') || 'cutout';
    const filename = `gridfinity_testfit_2mm_${baseSlug}.3mf`;
    const res = buildTestFitRing3mf(bin.name || pockets[0].name || 'Cutout', bin.color, ring.mesh, bed);
    triggerBlobDownload(res.bytes, filename, 'model/3mf');
    this.showToast(`Exported 2 mm test-fit ring (~${ring.estimatedGrams}g · ~5 min print)`);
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
      const baseName = buildBinFilename(b).replace(/\.stl$/, '');
      const slug = hasCutoutPockets(b) ? '' : slugifyLabel(b.labelText);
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

    if (entries.length === 0) {
      this.showToast('No parts to export');
      return;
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

  // ---------------------------------------------------------------------------
  // Custom Cutout Workspace Helpers & Step 2 / Step 3 Cards
  // ---------------------------------------------------------------------------

  private reconcileSelectedCutoutPocket(): void {
    const pockets = this.state.cutoutBin.cutouts ?? [];
    if (pockets.length === 0) {
      this.selectedCutoutPocketId = null;
      return;
    }
    if (!this.selectedCutoutPocketId || !pockets.some((p) => p.id === this.selectedCutoutPocketId)) {
      this.selectedCutoutPocketId = pockets[0].id;
    }
  }

  private getSelectedCutoutPocket(): CutoutPocket | null {
    const pockets = this.state.cutoutBin.cutouts ?? [];
    if (pockets.length === 0) return null;
    return pockets.find((p) => p.id === this.selectedCutoutPocketId) ?? pockets[0] ?? null;
  }

  private handleSavePartAndArrange(part: TracedPart): void {
    this.recordUndo(`Save traced part "${part.name}"`);
    this.state.partLibrary = [part, ...this.state.partLibrary].slice(0, 32);
    this.addPartToCutoutBinInternal(part, true);
    this.saveState();
    this.renderUI(false);
    this.showToast(`Saved "${part.name}" (${part.widthMm.toFixed(0)}×${part.depthMm.toFixed(0)}×${part.heightMm.toFixed(0)} mm)`);
  }

  private handleAddPartToCutoutBin(part: TracedPart, navigateToArrange: boolean): void {
    this.recordUndo(`Add "${part.name}" to cutout bin`);
    this.addPartToCutoutBinInternal(part, navigateToArrange);
    this.saveState();
    this.renderUI(false);
    this.showToast(`Added "${part.name}" to cutout bin`);
  }

  private addPartToCutoutBinInternal(part: TracedPart, navigateToArrange: boolean): void {
    const bin = this.state.cutoutBin;
    const existing = bin.cutouts ?? [];
    if (existing.length >= 16) {
      this.showToast('Maximum 16 pockets per cutout bin');
      return;
    }

    // Offset subsequent pockets slightly so they don't stack directly on top of each other
    const offsetStep = existing.length * 14;
    const defaultDepth = Math.max(4, Math.min(80, Math.round(part.heightMm * 10) / 10));
    const pocket: CutoutPocket = {
      id: `pkt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      partId: part.id,
      name: part.name,
      polygon: part.polygon.map(([x, y]) => [x, y]),
      partHeightMm: part.heightMm,
      x: existing.length === 0 ? 0 : offsetStep,
      y: 0,
      rotationDeg: 0,
      mirrored: false,
      clearanceMm: 0.8,
      depthMm: defaultDepth,
      chamferMm: 1.0,
      fingerNotches: [],
    };
    bin.cutouts = [...existing, pocket];
    this.selectedCutoutPocketId = pocket.id;

    // Auto-fit rectangle & height if this is the first pocket on an empty cutout bin
    if (bin.cutouts.length === 1) {
      const fitted = autoFitBinForCutouts(bin, 'rect', computeBinDeckBoundary2D);
      bin.gridX = fitted.gridX;
      bin.gridY = fitted.gridY;
      bin.cells = fitted.cells;
      bin.cutouts = fitted.cutouts;
      bin.useCustomU = true;
      bin.customU = Math.max(3, fitted.suggestedU);
      bin.name = `${part.name} Bin`;
    }

    if (navigateToArrange) {
      this.state.cutoutStep = 'arrange';
    }
    this.packCacheKey = '';
  }

  private handleDeleteLibraryPart(partId: string): void {
    this.recordUndo('Delete saved part');
    this.state.partLibrary = this.state.partLibrary.filter((p) => p.id !== partId);
    this.saveState();
    this.renderUI(false);
    this.showToast('Removed part from library');
  }

  private rotateSelectedCutoutPocket(deltaDeg: number): void {
    const pocket = this.getSelectedCutoutPocket();
    if (!pocket) return;
    this.recordUndo('Rotate cutout pocket');
    pocket.rotationDeg = (((pocket.rotationDeg + deltaDeg) % 360) + 360) % 360;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
  }

  private mirrorSelectedCutoutPocket(): void {
    const pocket = this.getSelectedCutoutPocket();
    if (!pocket) return;
    this.recordUndo('Mirror cutout pocket');
    pocket.mirrored = !pocket.mirrored;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
  }

  private deleteCutoutPocket(pocketId: string): void {
    const bin = this.state.cutoutBin;
    if (!bin.cutouts || bin.cutouts.length === 0) return;
    this.recordUndo('Remove cutout pocket');
    bin.cutouts = bin.cutouts.filter((p) => p.id !== pocketId);
    if (bin.cutouts.length === 0) bin.cutouts = undefined;
    this.reconcileSelectedCutoutPocket();
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast('Removed pocket from bin');
  }

  private autoFitCutoutBin(polyomino: boolean): void {
    const bin = this.state.cutoutBin;
    if (!bin.cutouts || bin.cutouts.length === 0) return;
    this.recordUndo(polyomino ? 'Auto-fit L/T/U cutout bin' : 'Auto-fit rectangular cutout bin');
    const fitted = autoFitBinForCutouts(bin, polyomino ? 'polyomino' : 'rect', computeBinDeckBoundary2D);
    bin.gridX = fitted.gridX;
    bin.gridY = fitted.gridY;
    bin.cells = fitted.cells;
    bin.cutouts = fitted.cutouts;
    bin.useCustomU = true;
    bin.customU = Math.max(2, fitted.suggestedU);
    this.reconcileSelectedCutoutPocket();
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(false);
    this.showToast(
      fitted.fits
        ? `Auto-fit to ${describeBinShape(bin)} · ${bin.customU}U`
        : `Expanded to ${describeBinShape(bin)} (part exceeds max 7×7 bin)`,
    );
  }

  private autoSizeCutoutBinHeight(): void {
    const bin = this.state.cutoutBin;
    const pockets = bin.cutouts ?? [];
    if (pockets.length === 0) return;
    const maxNeeded = pockets.reduce((m, p) => Math.max(m, p.depthMm, p.partHeightMm), 10);
    const targetU = Math.max(2, Math.min(12, Math.ceil((maxNeeded + GF.FLOOR_Z + 1.0) / GF.UNIT_Z)));
    this.recordUndo('Auto-size bin height');
    bin.useCustomU = true;
    bin.customU = targetU;
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(this.state.cutoutStep === 'preview');
    this.showToast(`Set bin height to ${targetU}U (${computeBinHeights(bin).totalHeight.toFixed(1)} mm)`);
  }

  private openBinInCutoutTab(bin: BinConfig): void {
    this.clearLabelDebounce();
    this.recordUndo('Edit cutout bin');
    this.state.cutoutBin = createDefaultBin({
      ...bin,
      id: 'cutout-bin',
      cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
      cutouts: cloneCutouts(bin.cutouts),
      notches: { ...bin.notches },
      floorScoopSides: { ...getEffectiveScoopSides(bin) },
      drawerX: null,
      drawerY: null,
      drawerLayer: 0,
    });
    this.state.editingDrawerBinId = this.state.mode === 'multi' ? bin.id : null;
    this.selectedCutoutPocketId = this.state.cutoutBin.cutouts?.[0]?.id ?? null;
    this.state.mode = 'cutout';
    this.state.cutoutStep = 'arrange';
    this.saveState();
    this.renderUI(false);
  }

  private sendCutoutBinToDrawer(forceNew = false): void {
    const source = this.state.cutoutBin;
    const targetId = forceNew ? null : this.state.editingDrawerBinId;
    const existingIdx = targetId ? this.state.bins.findIndex((b) => b.id === targetId) : -1;

    if (existingIdx >= 0) {
      const existing = this.state.bins[existingIdx];
      this.recordUndo('Update cutout bin in drawer');
      const updated = createDefaultBin({
        ...source,
        id: existing.id,
        name: source.name || existing.name,
        cells: source.cells ? source.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
        cutouts: cloneCutouts(source.cutouts),
        notches: { north: false, south: false, east: false, west: false },
        floorScoop: false,
        floorScoopSides: { north: false, south: false, east: false, west: false },
        labelShelf: false,
        drawerLayer: existing.drawerLayer ?? 0,
        drawerX: existing.drawerX,
        drawerY: existing.drawerY,
      });

      // Verify updated shape still fits at existing drawer coordinates, otherwise find an open slot
      const layer = updated.drawerLayer ?? 0;
      const otherBins = this.state.bins.filter((b) => b.id !== existing.id);
      if (updated.drawerX !== null && updated.drawerY !== null) {
        const absCells = getBinCellsAt(updated, updated.drawerX, updated.drawerY);
        const fits =
          layer === 0
            ? isDrawerCellsFree(otherBins, this.state.drawerCols, this.state.drawerRows, absCells, undefined, 0)
            : isLayerCellsValid(this.state.bins, this.state.drawerCols, this.state.drawerRows, absCells, layer, existing.id).valid;
        if (!fits) {
          const slot = findOpenLayerSlot(
            otherBins,
            this.state.drawerCols,
            this.state.drawerRows,
            updated.gridX,
            updated.gridY,
            layer,
            undefined,
            updated.cells,
          );
          updated.drawerX = slot ? slot.x : null;
          updated.drawerY = slot ? slot.y : null;
        }
      }

      this.state.bins[existingIdx] = updated;
      this.state.selectedBinId = updated.id;
      this.state.editingDrawerBinId = null;
      this.state.mode = 'multi';
      this.state.workflowStep = 'configure';
      this.state.activeLayer = layer;
      this.state.previewMode = 'drawer';
      this.packCacheKey = '';
      this.saveState();
      this.renderUI(true);
      this.showToast(`Updated ${describeBinShape(updated)} cutout tray in Drawer`);
      return;
    }

    this.recordUndo('Add cutout bin to drawer');
    const res = createDrawerBinFromSingle(
      source,
      this.state.bins,
      this.state.drawerCols,
      this.state.drawerRows,
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      MAX_DRAWER_CELLS,
    );
    this.state.drawerCols = res.nextCols;
    this.state.drawerRows = res.nextRows;
    this.state.drawerWidthMm = res.nextWidthMm;
    this.state.drawerDepthMm = res.nextDepthMm;
    this.state.bins.push(res.bin);
    this.state.selectedBinId = res.bin.id;
    this.state.editingDrawerBinId = null;
    this.state.mode = 'multi';
    this.state.workflowStep = 'configure';
    this.state.activeLayer = 0;
    this.state.previewMode = 'drawer';
    this.packCacheKey = '';
    this.saveState();
    this.renderUI(true);
    this.showToast(`Added ${describeBinShape(res.bin)} cutout tray to Multi-Bin Drawer`);
  }

  private syncCutoutPocketLiveReadouts(pocket: CutoutPocket): void {
    const posEl = this.root.querySelector<HTMLElement>('#cutout-pos-meta');
    if (posEl) posEl.textContent = `${pocket.x.toFixed(1)}, ${pocket.y.toFixed(1)} mm · ${Math.round(pocket.rotationDeg)}°`;
    const rotSlider = this.root.querySelector<HTMLInputElement>('#cutout-rot-slider');
    if (rotSlider && document.activeElement !== rotSlider) {
      rotSlider.value = String(Math.round(pocket.rotationDeg));
    }
    const rotVal = this.root.querySelector<HTMLElement>('#cutout-rot-val');
    if (rotVal) rotVal.textContent = `${Math.round(pocket.rotationDeg)}°`;
  }

  private syncCutoutNotchButtonInLeftCard(): void {
    const btn = this.root.querySelector<HTMLButtonElement>('#btn-left-notch-mode');
    if (btn) {
      btn.classList.toggle('active', this.cutoutNotchStampMode);
      btn.setAttribute('aria-pressed', String(this.cutoutNotchStampMode));
      btn.innerHTML = `${ICONS.notch}<span>${this.cutoutNotchStampMode ? 'Done Stamping Notches' : 'Stamp Finger Notches'}</span>`;
    }
  }

  private renderCutoutArrangeLeftCard(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const bin = this.state.cutoutBin;
    const pocket = this.getSelectedCutoutPocket();
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const activeHeights = computeBinHeights(bin);
    const activeU = resolveBinHeightU(bin);
    const maxSafeDepth = Math.max(3, Math.round((activeHeights.bodyHeight - GF.FLOOR_Z - 0.8) * 10) / 10);
    const customShape = isCustomShapeBin(bin);

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">Bin Footprint</span>
            <span class="field-meta" style="margin-left:5px;">${outerX.toFixed(0)}×${outerY.toFixed(0)}mm</span>
          </div>
          <button id="btn-reset-single" type="button" class="quiet-link-btn" title="Reset cutout bin">Reset</button>
        </div>

        ${
          customShape
            ? `
          <div class="custom-shape-inline">
            <div>
              <span class="custom-shape-badge">${escapeHtml(describeBinShape(bin))}</span>
              <span class="adv-row-sub" style="margin-left:6px;">${getBinCells(bin).length} cells</span>
            </div>
            <button id="btn-fill-rect" type="button" class="quiet-link-btn">Fill ${bin.gridX}×${bin.gridY}</button>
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

        <div class="adv-row" style="margin-top:9px;">
          <span class="adv-row-sub">Height (${activeHeights.totalHeight.toFixed(1)} mm)</span>
          <div class="stepper compact">
            <button id="step-u-dec" type="button" aria-label="Decrease U height" ${activeU <= 2 ? 'disabled' : ''}>−</button>
            <span class="stepper-val">${activeU}U</span>
            <button id="step-u-inc" type="button" aria-label="Increase U height" ${activeU >= 12 ? 'disabled' : ''}>+</button>
          </div>
        </div>

        <div class="adv-row" style="margin-top:8px;">
          <span class="adv-row-label">Stackable Lip</span>
          <label class="switch">
            <input id="toggle-cutout-stackable" type="checkbox" aria-label="Toggle stackable lip" ${bin.stackable ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>
      </div>

      ${
        pocket
          ? `
        <div class="card-section">
          <div class="row-between">
            <span class="field-label">${escapeHtml(pocket.name)}</span>
            <span id="cutout-pos-meta" class="field-meta">${pocket.x.toFixed(1)}, ${pocket.y.toFixed(1)} mm · ${Math.round(pocket.rotationDeg)}°</span>
          </div>

          <div class="capture-slider-group">
            <div class="scoop-radius-head">
              <label for="cutout-clearance-slider">XY Clearance</label>
              <span id="cutout-clearance-val" class="scoop-radius-val">${pocket.clearanceMm.toFixed(2)} mm</span>
            </div>
            <input id="cutout-clearance-slider" type="range" class="scoop-radius-slider" min="0.2" max="2.5" step="0.1" value="${pocket.clearanceMm}" aria-label="XY pocket clearance in millimeters" />
          </div>

          <div class="capture-slider-group">
            <div class="scoop-radius-head">
              <label for="cutout-depth-slider">Pocket Depth</label>
              <span id="cutout-depth-val" class="scoop-radius-val">${pocket.depthMm.toFixed(1)} mm</span>
            </div>
            <input id="cutout-depth-slider" type="range" class="scoop-radius-slider" min="3" max="${Math.max(20, Math.min(80, Math.ceil(maxSafeDepth + 12)))}" step="0.5" value="${pocket.depthMm}" aria-label="Pocket depth in millimeters" />
            ${
              pocket.depthMm > maxSafeDepth
                ? `<div class="inline-note" style="margin-top:5px;">${ICONS.alert}<span>Clamped to ${maxSafeDepth.toFixed(1)} mm floor — click Auto U for deeper pocket.</span></div>`
                : ''
            }
          </div>

          <div class="capture-slider-group">
            <div class="scoop-radius-head">
              <label for="cutout-chamfer-slider">45° Lead-In Chamfer</label>
              <span id="cutout-chamfer-val" class="scoop-radius-val">${pocket.chamferMm.toFixed(1)} mm</span>
            </div>
            <input id="cutout-chamfer-slider" type="range" class="scoop-radius-slider" min="0" max="2.0" step="0.2" value="${pocket.chamferMm}" aria-label="Top 45 degree lead-in chamfer in millimeters" />
          </div>

          <div class="capture-slider-group">
            <div class="scoop-radius-head">
              <label for="cutout-rot-slider">Rotation</label>
              <span id="cutout-rot-val" class="scoop-radius-val">${Math.round(pocket.rotationDeg)}°</span>
            </div>
            <input id="cutout-rot-slider" type="range" class="scoop-radius-slider" min="0" max="355" step="5" value="${Math.round(pocket.rotationDeg)}" aria-label="Cutout rotation angle in degrees" />
          </div>

          <div class="capture-slider-group">
            <div class="scoop-radius-head">
              <label for="cutout-notch-rad-slider">Finger Notch Radius</label>
              <span id="cutout-notch-rad-val" class="scoop-radius-val">${this.cutoutDefaultNotchRadiusMm} mm</span>
            </div>
            <input id="cutout-notch-rad-slider" type="range" class="scoop-radius-slider" min="6" max="16" step="1" value="${this.cutoutDefaultNotchRadiusMm}" aria-label="Finger notch radius in millimeters" />
          </div>

          <button id="btn-left-notch-mode" type="button" class="quiet-outline-btn full-w ${this.cutoutNotchStampMode ? 'active' : ''}" aria-pressed="${this.cutoutNotchStampMode}" style="margin-top:8px;">
            ${ICONS.notch}<span>${this.cutoutNotchStampMode ? 'Done Stamping Notches' : 'Stamp Finger Notches'}</span>
          </button>

          ${
            pocket.fingerNotches.length > 0
              ? `
            <div class="row-between" style="margin-top:7px;">
              <span class="adv-row-sub">${pocket.fingerNotches.length} finger notch${pocket.fingerNotches.length === 1 ? '' : 'es'}</span>
              <button id="btn-clear-notches" type="button" class="quiet-link-btn">Clear notches</button>
            </div>
          `
              : ''
          }
        </div>
      `
          : `
        <div class="card-section">
          <span class="field-label">No Cutout Selected</span>
          <p class="muted-helper" style="margin-top:6px;">Select a traced part on the 2D board or add one from your Saved Parts list to adjust clearance, depth, chamfer, and finger notches.</p>
        </div>
      `
      }
    `;

    card.querySelector('#btn-reset-single')?.addEventListener('click', () => this.resetSingleBin());
    card.querySelector('#step-gx-dec')?.addEventListener('click', () => this.resizeActiveBin(-1, 0));
    card.querySelector('#step-gx-inc')?.addEventListener('click', () => this.resizeActiveBin(1, 0));
    card.querySelector('#step-gy-dec')?.addEventListener('click', () => this.resizeActiveBin(0, -1));
    card.querySelector('#step-gy-inc')?.addEventListener('click', () => this.resizeActiveBin(0, 1));
    card.querySelector('#btn-fill-rect')?.addEventListener('click', () => this.convertActiveBinToRect());

    card.querySelector('#step-u-dec')?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.customU = Math.max(2, resolveBinHeightU(b) - 1);
        b.useCustomU = true;
      }, 'Adjust height');
    });
    card.querySelector('#step-u-inc')?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.customU = Math.min(12, resolveBinHeightU(b) + 1);
        b.useCustomU = true;
      }, 'Adjust height');
    });
    card.querySelector<HTMLInputElement>('#toggle-cutout-stackable')?.addEventListener('change', (e) => {
      this.mutateActiveBin((b) => (b.stackable = (e.target as HTMLInputElement).checked), 'Toggle stackable lip');
    });

    if (pocket) {
      const bindPocketSlider = (
        id: string,
        valId: string,
        undoLabel: string,
        format: (v: number) => string,
        apply: (p: CutoutPocket, v: number) => void,
      ) => {
        const slider = card.querySelector<HTMLInputElement>(`#${id}`);
        const valEl = card.querySelector<HTMLElement>(`#${valId}`);
        if (!slider) return;
        let recorded = false;
        slider.addEventListener('input', () => {
          const v = Number(slider.value);
          if (!Number.isFinite(v)) return;
          if (!recorded) {
            this.recordUndo(undoLabel, `${id}:${pocket.id}`);
            recorded = true;
          }
          apply(pocket, v);
          if (valEl) valEl.textContent = format(v);
          this.cutoutCanvas.update(
            this.state.cutoutBin,
            this.selectedCutoutPocketId,
            this.cutoutNotchStampMode,
            this.cutoutDefaultNotchRadiusMm,
          );
          if (id === 'cutout-rot-slider') this.syncCutoutPocketLiveReadouts(pocket);
        });
        slider.addEventListener('change', () => {
          recorded = false;
          this.packCacheKey = '';
          this.saveState();
          this.syncTopbarHistoryButtons();
          // Update right-card pocket summary & diagnostics cleanly without replacing the focused left-card slider DOM
          const rightCard = this.root.querySelector<HTMLElement>('#right-planner');
          if (rightCard) {
            this.renderCutoutArrangeRightCard(rightCard);
          }
        });
      };

      bindPocketSlider('cutout-clearance-slider', 'cutout-clearance-val', 'Adjust clearance', (v) => `${v.toFixed(2)} mm`, (p, v) => {
        p.clearanceMm = Math.round(v * 100) / 100;
      });
      bindPocketSlider('cutout-depth-slider', 'cutout-depth-val', 'Adjust pocket depth', (v) => `${v.toFixed(1)} mm`, (p, v) => {
        p.depthMm = Math.round(v * 10) / 10;
      });
      bindPocketSlider('cutout-chamfer-slider', 'cutout-chamfer-val', 'Adjust chamfer', (v) => `${v.toFixed(1)} mm`, (p, v) => {
        p.chamferMm = Math.round(v * 10) / 10;
      });
      bindPocketSlider('cutout-rot-slider', 'cutout-rot-val', 'Rotate cutout', (v) => `${Math.round(v)}°`, (p, v) => {
        p.rotationDeg = ((Math.round(v) % 360) + 360) % 360;
      });

      const notchRadSlider = card.querySelector<HTMLInputElement>('#cutout-notch-rad-slider');
      const notchRadVal = card.querySelector<HTMLElement>('#cutout-notch-rad-val');
      notchRadSlider?.addEventListener('input', () => {
        this.cutoutDefaultNotchRadiusMm = Number(notchRadSlider.value) || 10;
        if (notchRadVal) notchRadVal.textContent = `${this.cutoutDefaultNotchRadiusMm} mm`;
        this.cutoutCanvas.update(
          this.state.cutoutBin,
          this.selectedCutoutPocketId,
          this.cutoutNotchStampMode,
          this.cutoutDefaultNotchRadiusMm,
        );
      });

      card.querySelector('#btn-left-notch-mode')?.addEventListener('click', () => {
        this.cutoutNotchStampMode = !this.cutoutNotchStampMode;
        this.cutoutCanvas.update(
          this.state.cutoutBin,
          this.selectedCutoutPocketId,
          this.cutoutNotchStampMode,
          this.cutoutDefaultNotchRadiusMm,
        );
        this.syncCutoutNotchButtonInLeftCard();
      });

      card.querySelector('#btn-clear-notches')?.addEventListener('click', () => {
        this.recordUndo('Clear finger notches');
        pocket.fingerNotches = [];
        this.packCacheKey = '';
        this.saveState();
        this.renderUI(false);
      });
    }

    card.scrollTop = prevScroll;
  }

  private renderCutoutArrangeRightCard(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const bin = this.state.cutoutBin;
    const pockets = bin.cutouts ?? [];
    const deckPoly = computeBinDeckBoundary2D(bin);
    const issues = pockets.length > 0 ? analyzeCutoutFit(bin, deckPoly) : [];
    const errCount = issues.filter((i) => i.severity === 'error').length;

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Placed Cutouts</span>
          <span class="field-meta">${pockets.length} / 16</span>
        </div>

        ${
          pockets.length > 0
            ? `
          <div class="cutout-pocket-list">
            ${pockets
              .map(
                (p) => `
              <div class="cutout-pocket-row ${p.id === this.selectedCutoutPocketId ? 'active' : ''}" data-pocket-id="${p.id}">
                <button type="button" class="cutout-pocket-select" data-select-pocket="${p.id}">
                  <span class="cutout-pocket-name">${escapeHtml(p.name)}</span>
                  <small>${p.depthMm.toFixed(0)}mm deep · +${p.clearanceMm.toFixed(1)}mm</small>
                </button>
                <button type="button" class="mini-icon-btn" data-remove-pocket="${p.id}" aria-label="Remove ${escapeHtml(p.name)}">
                  ${ICONS.trash}
                </button>
              </div>
            `,
              )
              .join('')}
          </div>
        `
            : `<p class="muted-helper" style="margin-top:6px;">No parts placed yet. Capture a tool in Step 1 or click a saved part below.</p>`
        }

        ${
          issues.length > 0
            ? `
          <div class="inline-note ${errCount > 0 ? 'capture-note-err' : ''}" style="margin-top:8px;">
            ${ICONS.alert}
            <span class="inline-note-text">${escapeHtml(issues[0].message)}</span>
          </div>
        `
            : pockets.length > 0
              ? `<div class="cutout-fit-ok">${ICONS.check}<span>All pockets fit safely inside the bin rim.</span></div>`
              : ''
        }

        <div class="step-cta-stack" style="margin-top:10px;">
          <button id="btn-cutout-to-preview" type="button" class="btn-step-next" ${pockets.length === 0 ? 'disabled' : ''}>
            <span>Preview in 3D &amp; Export</span>
            ${ICONS.arrowRight}
          </button>
          <button id="btn-cutout-back-capture" type="button" class="quiet-outline-btn full-w">
            ${ICONS.arrowLeft}<span>Capture Another Part</span>
          </button>
        </div>
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Bin Shape (L / T / U)</span>
          <span class="field-meta">${escapeHtml(describeBinShape(bin))}</span>
        </div>
        <div id="cutout-shape-grid-mount" style="margin-top:6px;"></div>
        <p class="drawer-hint">Carve empty corners to make L/T/U cutout trays that hug drawer edges.</p>
      </div>

      ${
        this.state.partLibrary.length > 0
          ? `
        <div class="card-section">
          <div class="row-between">
            <span class="field-label">Add from Saved Parts</span>
            <span class="field-meta">${this.state.partLibrary.length}</span>
          </div>
          <div class="cutout-lib-chips">
            ${this.state.partLibrary
              .map(
                (pt) => `
              <button type="button" class="quiet-outline-btn cutout-lib-add-btn" data-add-lib-part="${pt.id}">
                ${ICONS.plus}<span>${escapeHtml(pt.name)}</span>
              </button>
            `,
              )
              .join('')}
          </div>
        </div>
      `
          : ''
      }
    `;

    card.querySelectorAll<HTMLButtonElement>('[data-select-pocket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedCutoutPocketId = btn.dataset.selectPocket ?? null;
        this.renderUI(false);
      });
    });
    card.querySelectorAll<HTMLButtonElement>('[data-remove-pocket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.dataset.removePocket) this.deleteCutoutPocket(btn.dataset.removePocket);
      });
    });
    card.querySelector('#btn-cutout-to-preview')?.addEventListener('click', () => this.setCutoutStep('preview'));
    card.querySelector('#btn-cutout-back-capture')?.addEventListener('click', () => this.setCutoutStep('capture'));

    card.querySelectorAll<HTMLButtonElement>('[data-add-lib-part]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pt = this.state.partLibrary.find((p) => p.id === btn.dataset.addLibPart);
        if (pt) this.handleAddPartToCutoutBin(pt, false);
      });
    });

    const shapeMount = card.querySelector<HTMLElement>('#cutout-shape-grid-mount');
    if (shapeMount) {
      renderSingleShapeGrid(shapeMount, bin, {
        onApplyShape: (gx, gy, cells, actionLabel) => {
          const clampedX = Math.max(1, Math.min(7, gx));
          const clampedY = Math.max(1, Math.min(7, gy));
          const isCustom = Boolean(cells && cells.length > 0 && cells.length < clampedX * clampedY);
          const nextCells = isCustom ? cells!.map(([cx, cy]): CellCoord => [cx, cy]) : undefined;
          this.mutateActiveBin(
            (b) => {
              b.gridX = clampedX;
              b.gridY = clampedY;
              b.cells = nextCells;
            },
            actionLabel,
            false,
          );
        },
        onNotice: (msg) => this.showToast(msg),
      });
    }

    card.scrollTop = prevScroll;
  }

  private renderCutoutPreviewLeftCard(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const bin = this.state.cutoutBin;
    const pockets = bin.cutouts ?? [];
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const heights = computeBinHeights(bin);
    const activeU = resolveBinHeightU(bin);
    const { metrics } = this.getBinGeometry(bin);
    const deckPoly = computeBinDeckBoundary2D(bin);
    const issues = pockets.length > 0 ? analyzeCutoutFit(bin, deckPoly) : [];

    // Check if any tool sticks out above the stackable rim
    let maxProtrusionMm = 0;
    for (const p of pockets) {
      const clampedDepth = Math.min(p.depthMm, Math.max(2, heights.bodyHeight - GF.FLOOR_Z - 0.8));
      const toolTopZ = heights.bodyHeight - clampedDepth + p.partHeightMm;
      const prot = toolTopZ - heights.bodyHeight;
      if (prot > maxProtrusionMm) maxProtrusionMm = prot;
    }

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">${escapeHtml(bin.name || 'Custom Cutout Bin')}</span>
            <span class="field-meta" style="margin-left:5px;">${escapeHtml(describeBinShape(bin))}</span>
          </div>
          <span class="field-meta">~${Math.round(metrics.estimatedGrams)}g</span>
        </div>
        <div class="drawer-fit-bar" style="margin-top:8px;">
          <div class="drawer-fit-main">
            <span>${outerX.toFixed(1)} × ${outerY.toFixed(1)} × ${heights.totalHeight.toFixed(1)} mm</span>
            <span>${activeU}U</span>
          </div>
          <div class="drawer-fit-sub">
            <span>${pockets.length} custom pocket${pockets.length === 1 ? '' : 's'} · Watertight solid deck</span>
          </div>
        </div>
      </div>

      <div class="card-section">
        <div class="adv-row">
          <span class="adv-row-label">${ICONS.ghost} Ghost Tool Preview</span>
          <label class="switch">
            <input id="toggle-ghost-parts" type="checkbox" aria-label="Toggle translucent ghost tool preview" ${this.state.showGhostParts ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="adv-row" style="margin-top:10px;">
          <span class="adv-row-label">Stackable Lip</span>
          <label class="switch">
            <input id="toggle-preview-stackable" type="checkbox" aria-label="Toggle stackable lip" ${bin.stackable ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="adv-row" style="margin-top:10px;">
          <span class="adv-row-sub">Bin Height (${heights.totalHeight.toFixed(1)} mm)</span>
          <div class="stepper compact">
            <button id="step-prev-u-dec" type="button" aria-label="Decrease U height" ${activeU <= 2 ? 'disabled' : ''}>−</button>
            <span class="stepper-val">${activeU}U</span>
            <button id="step-prev-u-inc" type="button" aria-label="Increase U height" ${activeU >= 12 ? 'disabled' : ''}>+</button>
          </div>
        </div>

        ${
          maxProtrusionMm > 1.0 && bin.stackable
            ? `
          <div class="inline-note" style="margin-top:8px;">
            ${ICONS.alert}
            <span class="inline-note-text">Tool rises ~${maxProtrusionMm.toFixed(1)} mm above deck — increase height or disable stackable lip if stacking bins on top.</span>
          </div>
        `
            : ''
        }

        ${
          issues.length > 0
            ? `
          <div class="inline-note ${issues.some((i) => i.severity === 'error') ? 'capture-note-err' : ''}" style="margin-top:8px;">
            ${ICONS.alert}
            <span class="inline-note-text">${escapeHtml(issues[0].message)}</span>
          </div>
        `
            : ''
        }
      </div>

      <div class="card-section">
        <span class="field-label">Filament Color</span>
        <div class="cutout-swatch-row" role="group" aria-label="Bin filament preview color">
          ${FILAMENT_COLORS.map(
            (hex) => `
            <button
              type="button"
              class="cutout-color-swatch ${bin.color.toLowerCase() === hex.toLowerCase() ? 'active' : ''}"
              data-cutout-color="${hex}"
              style="background:${hex}"
              aria-label="Select filament color ${hex}"
              aria-pressed="${bin.color.toLowerCase() === hex.toLowerCase()}"
            ></button>
          `,
          ).join('')}
        </div>
      </div>
    `;

    card.querySelector<HTMLInputElement>('#toggle-ghost-parts')?.addEventListener('change', (e) => {
      this.state.showGhostParts = (e.target as HTMLInputElement).checked;
      this.saveState();
      this.renderViewport(false, this.getProjectPackResult());
    });
    card.querySelector<HTMLInputElement>('#toggle-preview-stackable')?.addEventListener('change', (e) => {
      this.mutateActiveBin((b) => (b.stackable = (e.target as HTMLInputElement).checked), 'Toggle stackable lip');
    });
    card.querySelector('#step-prev-u-dec')?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.customU = Math.max(2, resolveBinHeightU(b) - 1);
        b.useCustomU = true;
      }, 'Adjust height');
    });
    card.querySelector('#step-prev-u-inc')?.addEventListener('click', () => {
      this.mutateActiveBin((b) => {
        b.customU = Math.min(12, resolveBinHeightU(b) + 1);
        b.useCustomU = true;
      }, 'Adjust height');
    });
    card.querySelectorAll<HTMLButtonElement>('[data-cutout-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hex = btn.dataset.cutoutColor;
        if (!hex) return;
        this.mutateActiveBin((b) => (b.color = hex), 'Change bin color');
      });
    });

    card.scrollTop = prevScroll;
  }

  private renderCutoutPreviewRightCard(card: HTMLElement): void {
    const prevScroll = card.scrollTop;
    const bin = this.state.cutoutBin;
    const pockets = bin.cutouts ?? [];
    const isEditingDrawer = Boolean(
      this.state.editingDrawerBinId && this.state.bins.some((b) => b.id === this.state.editingDrawerBinId),
    );

    card.innerHTML = `
      <div class="card-section">
        <span class="field-label">Export Printable Model</span>
        <p class="muted-helper" style="margin-top:4px;">
          100% watertight solid-deck mesh with 45° lead-in chamfers and Gridfinity base feet. Recommended: 15% gyroid infill, 3 wall loops.
        </p>

        <div class="step-cta-stack" style="margin-top:10px;">
          <button id="btn-cutout-export-3mf" type="button" class="btn-export full-w">
            ${ICONS.download}<span>Download Bambu Studio (.3mf)</span>
          </button>
          <button id="btn-cutout-export-stl" type="button" class="quiet-outline-btn full-w">
            ${ICONS.download}<span>Download Standard Mesh (.stl)</span>
          </button>
          <button
            id="btn-cutout-export-testfit"
            type="button"
            class="quiet-outline-btn full-w"
            ${pockets.length === 0 ? 'disabled' : ''}
            title="Export a fast 2 mm outline ring (~5 min print) to verify physical tool fit before printing the full bin"
          >
            ${ICONS.ruler}<span>Export 2 mm Test-Fit Ring (.3mf)</span>
          </button>
        </div>
      </div>

      <div class="card-section">
        <span class="field-label">Multi-Bin Drawer Set</span>
        <p class="muted-helper" style="margin-top:4px;">
          ${
            isEditingDrawer
              ? 'Save your pocket edits directly back into your Multi-Bin drawer layout.'
              : 'Send this custom cutout tray into your Multi-Bin drawer alongside standard bins & baseplates.'
          }
        </p>
        <div class="step-cta-stack" style="margin-top:10px;">
          <button id="btn-cutout-send-drawer" type="button" class="btn-step-next">
            ${ICONS.grid}
            <span>${isEditingDrawer ? 'Update Drawer Bin' : 'Add to Multi-Bin Drawer'}</span>
            ${ICONS.arrowRight}
          </button>
          ${
            isEditingDrawer
              ? `<button id="btn-cutout-save-new-drawer" type="button" class="quiet-outline-btn full-w">${ICONS.plus}<span>Save as New Drawer Bin</span></button>`
              : ''
          }
          <button id="btn-cutout-back-arrange" type="button" class="quiet-outline-btn full-w">
            ${ICONS.arrowLeft}<span>Back to 2D Arrange</span>
          </button>
        </div>
      </div>
    `;

    card.querySelector('#btn-cutout-export-3mf')?.addEventListener('click', () => this.exportSingleBin3mf(bin));
    card.querySelector('#btn-cutout-export-stl')?.addEventListener('click', () => this.exportSingleBin(bin));
    card.querySelector('#btn-cutout-export-testfit')?.addEventListener('click', () => this.exportCutoutTestFitRing(bin));
    card.querySelector('#btn-cutout-send-drawer')?.addEventListener('click', () => this.sendCutoutBinToDrawer(false));
    card.querySelector('#btn-cutout-save-new-drawer')?.addEventListener('click', () => this.sendCutoutBinToDrawer(true));
    card.querySelector('#btn-cutout-back-arrange')?.addEventListener('click', () => this.setCutoutStep('arrange'));

    card.scrollTop = prevScroll;
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new GridfinityStudioApp(appRoot);
}
