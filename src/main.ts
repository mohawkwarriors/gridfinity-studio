import './styles/main.css';
import {
  BED_PRESETS,
  BED_PRESET_LIST,
  FILAMENT_COLORS,
  GF,
  computeBinHeights,
  computeOuterFootprint,
  createDefaultBin,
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
import { packBinsOntoPlates } from './core/platePacker';
import {
  describeBinShape,
  getBinCells,
  getBinOccupiedDrawerCells,
  isBinInsideDrawer,
  isCustomShapeBin,
  rotateCellsCW,
  shapeCellsKey,
} from './core/shapeUtils';
import { createInitialState, sanitizeProjectState } from './core/stateSanitizer';
import { buildBinFilename, meshToBinaryStl, triggerBlobDownload } from './core/stlExporter';
import type {
  AutofillStrategy,
  BedPresetId,
  BinConfig,
  BinMetrics,
  CellCoord,
  DrawerUnit,
  PackResult,
  ProjectState,
  TriangleMesh,
} from './core/types';
import { createZipArchive, type ZipEntry } from './core/zipExporter';
import {
  findOpenDrawerSlot,
  isDrawerCellsFree,
  isDrawerRegionFree,
  renderDrawerGrid,
} from './ui/drawerGrid';
import { ICONS } from './ui/icons';
import { Viewport3D, type FloorGridConfig, type SceneMeshItem } from './viewer/viewport3d';

const STORAGE_KEY = 'gridfinity_bin_studio_v1';
const EMPTY_PACK: PackResult = { plates: [], oversized: [] };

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
  return bin.notches.north || bin.notches.south || bin.notches.east || bin.notches.west;
}

class GridfinityStudioApp {
  private root: HTMLElement;
  private state: ProjectState;
  private viewport: Viewport3D | null = null;
  private meshCache = new Map<string, { mesh: TriangleMesh; metrics: BinMetrics }>();
  private packCacheKey = '';
  private packCacheVal: PackResult = EMPTY_PACK;
  private toastTimer: number | null = null;
  private lastSceneKey = '';
  private lastUploadSignature = '';
  private undoBinsSnapshot: BinConfig[] | null = null;
  private advancedOpen = false;
  private exportMenuOpen = false;
  private settingsMenuOpen = false;
  private drawerDimsOpen = false;
  private autofillMenuOpen = false;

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

  private getActiveBin(): BinConfig {
    if (this.state.mode === 'single') {
      return this.state.singleBin;
    }
    return this.state.bins.find((b) => b.id === this.state.selectedBinId) ?? this.state.bins[0];
  }

  private getPackResult(): PackResult {
    if (this.state.mode !== 'multi') {
      return EMPTY_PACK;
    }
    const key = `${this.state.bedPresetId}|${this.state.bins
      .map((b) => `${b.id}:${b.gridX}x${b.gridY}:${b.quantity}`)
      .join(',')}`;
    if (key !== this.packCacheKey) {
      this.packCacheKey = key;
      this.packCacheVal = packBinsOntoPlates(this.state.bins, BED_PRESETS[this.state.bedPresetId]);
    }
    return this.packCacheVal;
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
      bin.labelShelf ? 1 : 0,
      bin.labelShelfFull ? 1 : 0,
    ].join(':');
  }

  private getBinGeometry(bin: BinConfig): { mesh: TriangleMesh; metrics: BinMetrics } {
    const key = this.getBinGeometryKey(bin);
    let cached = this.meshCache.get(key);
    if (!cached) {
      cached = generateBinMesh(bin, this.state.heightSystem);
      if (this.meshCache.size > 60) {
        const firstKey = this.meshCache.keys().next().value;
        if (firstKey) this.meshCache.delete(firstKey);
      }
      this.meshCache.set(key, cached);
    }
    return cached;
  }

  private showToast(msg: string): void {
    const el = this.root.querySelector<HTMLElement>('#studio-toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('visible');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => el.classList.remove('visible'), 2300);
  }

  private mountShell(): void {
    this.root.innerHTML = `
      <div class="studio-shell">
        <div class="canvas-stage">
          <canvas id="viewport-canvas"></canvas>
        </div>

        <header class="topbar">
          <div class="brand">
            <h1>Gridfinity Studio</h1>
          </div>

          <div class="topbar-center">
            <div class="pill-segmented" role="tablist" aria-label="Workspace mode">
              <button id="btn-mode-single" type="button" role="tab" aria-selected="true">Single</button>
              <button id="btn-mode-multi" type="button" role="tab" aria-selected="false">Multi-Bin</button>
            </div>
          </div>

          <div class="topbar-right" id="topbar-export-mount"></div>
        </header>

        <aside class="floating-card left" id="left-inspector"></aside>
        <aside class="floating-card right" id="right-planner" style="display:none"></aside>

        <input id="input-load-json" type="file" accept=".json" style="display:none" />
      </div>
      <div id="studio-toast" class="toast" role="status" aria-live="polite"></div>
    `;

    const canvas = this.root.querySelector<HTMLCanvasElement>('#viewport-canvas')!;
    this.viewport = new Viewport3D(canvas);
    this.viewport.setOnSelectBin((binId) => {
      if (this.state.mode !== 'multi') return;
      if (!this.state.bins.some((b) => b.id === binId)) return;
      if (this.state.selectedBinId === binId) return;
      this.state.selectedBinId = binId;
      this.saveState();
      this.renderUI(false);
    });

    this.root.querySelector('#btn-mode-single')!.addEventListener('click', () => {
      if (this.state.mode === 'single') return;
      this.state.mode = 'single';
      this.exportMenuOpen = false;
      this.settingsMenuOpen = false;
      this.autofillMenuOpen = false;
      this.saveState();
      this.renderUI(true);
    });

    this.root.querySelector('#btn-mode-multi')!.addEventListener('click', () => {
      if (this.state.mode === 'multi') return;
      this.state.mode = 'multi';
      if (this.state.previewMode === 'selected') {
        this.state.previewMode = 'drawer';
      }
      this.exportMenuOpen = false;
      this.settingsMenuOpen = false;
      this.autofillMenuOpen = false;
      this.saveState();
      this.renderUI(true);
    });

    // Close open popovers on outside click or Escape key
    document.addEventListener('click', (e) => {
      const target = e.target as Node;
      let topChanged = false;
      if (this.exportMenuOpen || this.settingsMenuOpen) {
        const mount = this.root.querySelector('#topbar-export-mount');
        if (mount && !mount.contains(target)) {
          this.exportMenuOpen = false;
          this.settingsMenuOpen = false;
          topChanged = true;
        }
      }
      if (topChanged) {
        this.renderTopbarExport(this.getPackResult());
      }
      if (this.autofillMenuOpen) {
        const afWrap = this.root.querySelector('#autofill-split-wrap');
        if (!afWrap || !afWrap.contains(target)) {
          this.autofillMenuOpen = false;
          this.renderRightPlanner();
        }
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (this.exportMenuOpen || this.settingsMenuOpen) {
        this.exportMenuOpen = false;
        this.settingsMenuOpen = false;
        this.renderTopbarExport(this.getPackResult());
      }
      if (this.autofillMenuOpen) {
        this.autofillMenuOpen = false;
        this.renderRightPlanner();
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

  private mutateActiveBin(mutator: (bin: BinConfig) => void, refit = false): void {
    const bin = this.getActiveBin();
    mutator(bin);
    if (/^\d+×\d+/.test(bin.name)) {
      const suffix = bin.name.replace(/^\d+×\d+/, '');
      bin.name = `${bin.gridX}×${bin.gridY}${suffix}`;
    }
    this.saveState();
    this.renderUI(refit);
  }

  private renderUI(refitCamera = false): void {
    const singleBtn = this.root.querySelector('#btn-mode-single')!;
    const multiBtn = this.root.querySelector('#btn-mode-multi')!;
    const isSingle = this.state.mode === 'single';
    singleBtn.classList.toggle('active', isSingle);
    singleBtn.setAttribute('aria-selected', String(isSingle));
    multiBtn.classList.toggle('active', !isSingle);
    multiBtn.setAttribute('aria-selected', String(!isSingle));

    const packResult = this.getPackResult();
    if (this.state.selectedPlateIndex >= packResult.plates.length) {
      this.state.selectedPlateIndex = Math.max(0, packResult.plates.length - 1);
    }

    this.renderTopbarExport(packResult);
    this.renderLeftInspector();
    this.renderRightPlanner();
    this.renderViewport(refitCamera);
  }

  private renderTopbarExport(pack: PackResult): void {
    const mount = this.root.querySelector<HTMLElement>('#topbar-export-mount')!;
    const bin = this.getActiveBin();
    const bed = BED_PRESETS[this.state.bedPresetId];
    const plateCount = pack.plates.length;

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
      </div>
    `
      : '';

    const exportBtnHtml =
      this.state.mode === 'single'
        ? `<button id="btn-export-primary" type="button" class="btn-export">Export STL</button>`
        : `
          <button id="btn-export-trigger" type="button" class="btn-export" aria-expanded="${this.exportMenuOpen}">
            Export STL ${ICONS.chevronDown}
          </button>
          ${
            this.exportMenuOpen
              ? `
            <div class="export-popover" role="dialog" aria-label="Export options">
              <div class="export-pop-heading">Individual STLs</div>
              <button id="pop-export-selected" type="button" class="export-pop-btn">
                <span>Selected Tray</span>
                <small>${describeBinShape(bin)} .stl</small>
              </button>
              <button id="pop-export-zip" type="button" class="export-pop-btn">
                <span>All Trays</span>
                <small>${this.state.bins.length} files .zip</small>
              </button>

              <div class="export-pop-heading" style="margin-top:4px;">Print Bed Plates</div>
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

              <button id="pop-export-plates" type="button" class="export-pop-btn primary" ${plateCount === 0 ? 'disabled' : ''}>
                <span>${plateCount === 1 ? 'Export Packed Plate' : `Export ${plateCount} Plates`}</span>
                <small>${plateCount === 1 ? `${bed.widthMm}×${bed.depthMm} .stl` : '.zip'}</small>
              </button>
            </div>
          `
              : ''
          }
        `;

    mount.innerHTML = `
      <button id="btn-settings-trigger" type="button" class="btn-icon-quiet ${this.settingsMenuOpen ? 'active' : ''}" title="Height standard & project JSON" aria-label="Settings and project files" aria-expanded="${this.settingsMenuOpen}">
        ${ICONS.more}
      </button>
      ${settingsPopoverHtml}
      ${exportBtnHtml}
    `;

    mount.querySelector('#btn-settings-trigger')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.settingsMenuOpen = !this.settingsMenuOpen;
      this.exportMenuOpen = false;
      this.renderTopbarExport(pack);
    });

    if (this.settingsMenuOpen) {
      mount.querySelector('#set-sys-trycer')?.addEventListener('click', () => {
        this.state.heightSystem = 'trycer';
        this.saveState();
        this.renderUI(false);
      });
      mount.querySelector('#set-sys-standard')?.addEventListener('click', () => {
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
    }

    if (this.state.mode === 'single') {
      mount.querySelector('#btn-export-primary')!.addEventListener('click', () => this.exportSingleBin(bin));
      return;
    }

    mount.querySelector('#btn-export-trigger')!.addEventListener('click', (e) => {
      e.stopPropagation();
      this.exportMenuOpen = !this.exportMenuOpen;
      this.settingsMenuOpen = false;
      this.renderTopbarExport(pack);
    });

    if (this.exportMenuOpen) {
      mount.querySelector('#pop-export-selected')?.addEventListener('click', () => {
        this.exportSingleBin(bin);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelector('#pop-export-zip')?.addEventListener('click', () => {
        this.exportIndividualZip();
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
      mount.querySelectorAll<HTMLButtonElement>('[data-pop-bed]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.state.bedPresetId = btn.dataset.popBed as BedPresetId;
          this.state.selectedPlateIndex = 0;
          this.saveState();
          this.renderUI(this.state.previewMode === 'plates');
        });
      });
      mount.querySelector('#pop-export-plates')?.addEventListener('click', () => {
        this.exportPackedPlates(pack);
        this.exportMenuOpen = false;
        this.renderTopbarExport(pack);
      });
    }
  }

  private renderLeftInspector(): void {
    const card = this.root.querySelector<HTMLElement>('#left-inspector')!;
    const prevScrollTop = card.scrollTop;
    const bin = this.getActiveBin();
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const fullH = computeBinHeights({ ...bin, heightPreset: 'full', useCustomU: false }, this.state.heightSystem);
    const halfH = computeBinHeights({ ...bin, heightPreset: 'half', useCustomU: false }, this.state.heightSystem);
    const customShape = isCustomShapeBin(bin);
    const cellCount = getBinCells(bin).length;

    const notchesOn = hasAnyNotch(bin);
    const isAll4 = bin.notches.north && bin.notches.south && bin.notches.east && bin.notches.west;
    const labelSuppressed = bin.labelShelf && bin.notches.north;

    card.innerHTML = `
      <div class="card-section">
        <div class="row-between">
          <div>
            <span class="field-label">${this.state.mode === 'multi' ? 'Tray' : 'Size'}</span>
            <span class="field-meta" style="margin-left:6px;">${outerX.toFixed(0)}×${outerY.toFixed(0)} mm</span>
          </div>
          ${
            this.state.mode === 'multi'
              ? `
            <div class="header-icon-actions">
              <button id="btn-rotate-shape" type="button" class="mini-icon-btn" title="Rotate 90°">${ICONS.rotateCw}</button>
              <button id="btn-dup-selected" type="button" class="mini-icon-btn" title="Duplicate tray">${ICONS.copy}</button>
              <button id="btn-del-selected" type="button" class="mini-icon-btn danger" ${this.state.bins.length <= 1 ? 'disabled' : ''} title="Delete tray">${ICONS.trash}</button>
            </div>
          `
              : ''
          }
        </div>

        ${
          customShape
            ? `
          <div class="custom-shape-inline">
            <div>
              <span class="custom-shape-badge">${describeBinShape(bin)}</span>
              <span class="adv-row-sub" style="margin-left:6px;">${cellCount} cells</span>
            </div>
            <button id="btn-fill-rect" type="button" class="quiet-link-btn" title="Expand to full ${bin.gridX}×${bin.gridY} rectangle">Fill ${bin.gridX}×${bin.gridY}</button>
          </div>
        `
            : `
          <div class="size-row">
            <div class="stepper" aria-label="Width in Gridfinity units">
              <button id="step-gx-dec" type="button" ${bin.gridX <= 1 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.gridX}</span>
              <button id="step-gx-inc" type="button" ${bin.gridX >= 7 ? 'disabled' : ''}>+</button>
            </div>
            <span class="size-x">×</span>
            <div class="stepper" aria-label="Depth in Gridfinity units">
              <button id="step-gy-dec" type="button" ${bin.gridY <= 1 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.gridY}</span>
              <button id="step-gy-inc" type="button" ${bin.gridY >= 7 ? 'disabled' : ''}>+</button>
            </div>
          </div>
        `
        }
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
              <button id="step-u-dec" type="button" ${bin.customU <= 2 ? 'disabled' : ''}>−</button>
              <span class="stepper-val">${bin.customU}U</span>
              <button id="step-u-inc" type="button" ${bin.customU >= 12 ? 'disabled' : ''}>+</button>
            </div>
          </div>
        `
            : ''
        }
      </div>

      <div class="card-section">
        <div class="row-between">
          <span class="field-label">Side Notches</span>
          <label class="switch" aria-label="Toggle side notches">
            <input id="toggle-notches-master" type="checkbox" ${notchesOn ? 'checked' : ''} />
            <span class="switch-track"></span>
          </label>
        </div>

        ${
          notchesOn
            ? `
          <div class="notch-diagram-row">
            <div class="notch-diagram" role="group" aria-label="Tap any wall edge to toggle its notch">
              <button id="wall-north" type="button" class="nd-edge nd-north ${bin.notches.north ? 'active' : ''}" title="Back wall (+Y)" aria-pressed="${bin.notches.north}"></button>
              <button id="wall-south" type="button" class="nd-edge nd-south ${bin.notches.south ? 'active' : ''}" title="Front wall (-Y)" aria-pressed="${bin.notches.south}"></button>
              <button id="wall-west" type="button" class="nd-edge nd-west ${bin.notches.west ? 'active' : ''}" title="Left wall (-X)" aria-pressed="${bin.notches.west}"></button>
              <button id="wall-east" type="button" class="nd-edge nd-east ${bin.notches.east ? 'active' : ''}" title="Right wall (+X)" aria-pressed="${bin.notches.east}"></button>
              <button id="notch-all" type="button" class="nd-center" title="${isAll4 ? 'Reset to long walls' : 'Notch all 4 walls'}">${isAll4 ? 'All 4' : 'Tap edge'}</button>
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
                <input id="toggle-stackable" type="checkbox" ${bin.stackable ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="adv-row">
              <span class="adv-row-label">Dividers</span>
              <div class="dividers-inline">
                <div class="stepper compact" aria-label="Dividers X">
                  <button id="step-dx-dec" type="button" ${bin.dividersX <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.dividersX}</span>
                  <button id="step-dx-inc" type="button" ${bin.dividersX >= 6 ? 'disabled' : ''}>+</button>
                </div>
                <span class="size-x" style="font-size:11px;">×</span>
                <div class="stepper compact" aria-label="Dividers Y">
                  <button id="step-dy-dec" type="button" ${bin.dividersY <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.dividersY}</span>
                  <button id="step-dy-inc" type="button" ${bin.dividersY >= 6 ? 'disabled' : ''}>+</button>
                </div>
              </div>
            </div>

            <div class="adv-feature-group">
              <div class="adv-row">
                <span class="adv-row-label">Floor Scoop</span>
                <label class="switch">
                  <input id="toggle-scoop" type="checkbox" ${bin.floorScoop ? 'checked' : ''} />
                  <span class="switch-track"></span>
                </label>
              </div>
              ${
                bin.floorScoop
                  ? `
                <div class="pill-segmented quiet-sub-seg">
                  <button id="scoop-span-full" type="button" class="${bin.floorScoopFull ? 'active' : ''}">Wall-to-Wall</button>
                  <button id="scoop-span-inset" type="button" class="${!bin.floorScoopFull ? 'active' : ''}">Tapered</button>
                </div>
              `
                  : ''
              }
            </div>

            <div class="adv-feature-group">
              <div class="adv-row">
                <span class="adv-row-label">Label Shelf</span>
                <label class="switch">
                  <input id="toggle-label" type="checkbox" ${bin.labelShelf ? 'checked' : ''} />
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
                ? `<div class="inline-note">${ICONS.alert}<span>Paused while Back wall is notched.</span></div>`
                : ''
            }

            ${
              this.state.mode === 'multi'
                ? `
              <div class="adv-row">
                <span class="adv-row-label">Print Copies</span>
                <div class="stepper compact">
                  <button id="step-qty-dec" type="button" ${bin.quantity <= 1 ? 'disabled' : ''}>−</button>
                  <span class="stepper-val">${bin.quantity}</span>
                  <button id="step-qty-inc" type="button" ${bin.quantity >= 20 ? 'disabled' : ''}>+</button>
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

    // Bind Size steppers & tray actions
    card.querySelector('#step-gx-dec')?.addEventListener('click', () => this.resizeActiveBin(-1, 0));
    card.querySelector('#step-gx-inc')?.addEventListener('click', () => this.resizeActiveBin(1, 0));
    card.querySelector('#step-gy-dec')?.addEventListener('click', () => this.resizeActiveBin(0, -1));
    card.querySelector('#step-gy-inc')?.addEventListener('click', () => this.resizeActiveBin(0, 1));
    card.querySelector('#btn-rotate-shape')?.addEventListener('click', () => this.rotateActiveBinCW());
    card.querySelector('#btn-fill-rect')?.addEventListener('click', () => this.convertActiveBinToRect());
    card.querySelector('#btn-dup-selected')?.addEventListener('click', () => this.duplicateBin(bin));
    card.querySelector('#btn-del-selected')?.addEventListener('click', () => this.deleteBin(bin.id));

    // Height
    card.querySelector('#btn-height-full')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'full';
        b.useCustomU = false;
      }),
    );
    card.querySelector('#btn-height-half')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.heightPreset = 'half';
        b.useCustomU = false;
      }),
    );
    card.querySelector('#step-u-dec')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.useCustomU = true;
        b.customU = Math.max(2, b.customU - 1);
      }),
    );
    card.querySelector('#step-u-inc')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        b.useCustomU = true;
        b.customU = Math.min(12, b.customU + 1);
      }),
    );

    // Side notches master toggle + visual edge diagram
    card.querySelector<HTMLInputElement>('#toggle-notches-master')?.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      this.mutateActiveBin((b) => {
        if (!checked) {
          b.notches = { north: false, south: false, east: false, west: false };
        } else if (b.gridX >= b.gridY) {
          b.notches = { north: true, south: true, east: false, west: false };
        } else {
          b.notches = { north: false, south: false, east: true, west: true };
        }
      });
    });

    card.querySelector('#notch-all')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => {
        if (b.notches.north && b.notches.south && b.notches.east && b.notches.west) {
          b.notches =
            b.gridX >= b.gridY
              ? { north: true, south: true, east: false, west: false }
              : { north: false, south: false, east: true, west: true };
        } else {
          b.notches = { north: true, south: true, east: true, west: true };
        }
      }),
    );
    card.querySelector('#wall-north')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => (b.notches.north = !b.notches.north)),
    );
    card.querySelector('#wall-south')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => (b.notches.south = !b.notches.south)),
    );
    card.querySelector('#wall-east')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => (b.notches.east = !b.notches.east)),
    );
    card.querySelector('#wall-west')?.addEventListener('click', () =>
      this.mutateActiveBin((b) => (b.notches.west = !b.notches.west)),
    );

    // Interior & More accordion
    card.querySelector('#btn-accordion-adv')?.addEventListener('click', () => {
      this.advancedOpen = !this.advancedOpen;
      this.renderLeftInspector();
    });

    if (this.advancedOpen) {
      card.querySelector<HTMLInputElement>('#toggle-stackable')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.stackable = (e.target as HTMLInputElement).checked));
      });
      card.querySelector('#step-dx-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersX = Math.max(1, b.dividersX - 1))),
      );
      card.querySelector('#step-dx-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersX = Math.min(6, b.dividersX + 1))),
      );
      card.querySelector('#step-dy-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersY = Math.max(1, b.dividersY - 1))),
      );
      card.querySelector('#step-dy-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.dividersY = Math.min(6, b.dividersY + 1))),
      );
      card.querySelector<HTMLInputElement>('#toggle-scoop')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.floorScoop = (e.target as HTMLInputElement).checked));
      });
      card.querySelector('#scoop-span-full')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.floorScoopFull = true)),
      );
      card.querySelector('#scoop-span-inset')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.floorScoopFull = false)),
      );
      card.querySelector<HTMLInputElement>('#toggle-label')?.addEventListener('change', (e) => {
        this.mutateActiveBin((b) => (b.labelShelf = (e.target as HTMLInputElement).checked));
      });
      card.querySelector('#label-span-full')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.labelShelfFull = true)),
      );
      card.querySelector('#label-span-tab')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.labelShelfFull = false)),
      );
      card.querySelector('#step-qty-dec')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.quantity = Math.max(1, b.quantity - 1))),
      );
      card.querySelector('#step-qty-inc')?.addEventListener('click', () =>
        this.mutateActiveBin((b) => (b.quantity = Math.min(20, b.quantity + 1))),
      );
    }
    card.scrollTop = prevScrollTop;
  }

  private countPlacedDrawerCells(): number {
    let filled = 0;
    for (const bin of this.state.bins) {
      if (!isBinInsideDrawer(bin, this.state.drawerCols, this.state.drawerRows)) continue;
      filled += getBinOccupiedDrawerCells(bin).length;
    }
    return filled;
  }

  private cloneBinsSnapshot(): BinConfig[] {
    return this.state.bins.map((b) => ({
      ...b,
      cells: b.cells ? b.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
      notches: { ...b.notches },
    }));
  }

  private applyDrawerDimensions(widthMm: number, depthMm: number, heightMm: number | null): void {
    const maxDimMm = MAX_DRAWER_CELLS * GF.PITCH + 40;
    const clampedW = Math.round(Math.max(42, Math.min(maxDimMm, widthMm)) * 10) / 10;
    const clampedD = Math.round(Math.max(42, Math.min(maxDimMm, depthMm)) * 10) / 10;
    const clampedH =
      heightMm !== null && Number.isFinite(heightMm) && heightMm > 0
        ? Math.round(Math.max(18, Math.min(300, heightMm)) * 10) / 10
        : null;

    const fit = computeDrawerFit(clampedW, clampedD, clampedH, this.getActiveBin().stackable);
    this.state.drawerWidthMm = fit.widthMm;
    this.state.drawerDepthMm = fit.depthMm;
    this.state.drawerHeightMm = fit.heightMm;
    this.state.drawerCols = fit.cols;
    this.state.drawerRows = fit.rows;
    this.saveState();
    this.renderUI(this.state.previewMode === 'drawer');
  }

  private runDrawerAutofill(replaceExisting: boolean): void {
    const active = this.getActiveBin();
    const fit = computeDrawerFit(
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm,
      active.stackable,
    );
    const bed = BED_PRESETS[this.state.bedPresetId];
    const maxBedUnits = computeMaxBedUnits(bed);

    // Choose height preset automatically respecting optional drawer height clearance
    let heightPreset = active.heightPreset;
    let useCustomU = active.useCustomU;
    let customU = active.customU;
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

    const snapshot = this.cloneBinsSnapshot();
    const res = autofillDrawerGrid(this.state.bins, this.state.drawerCols, this.state.drawerRows, {
      strategy: this.state.autofillStrategy,
      replaceExisting,
      maxBedUnits,
      heightPreset,
      heightSystem: this.state.heightSystem,
      stackable: active.stackable,
      useCustomU,
      customU,
    });

    if (res.addedCount === 0 && !replaceExisting) {
      this.showToast('Drawer is already 100% full');
      return;
    }

    this.undoBinsSnapshot = snapshot;
    this.state.bins = res.bins;
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId) && this.state.bins.length > 0) {
      this.state.selectedBinId = this.state.bins[0].id;
    }
    this.saveState();
    this.renderUI(this.state.previewMode === 'drawer');
    this.showToast(
      replaceExisting
        ? `Filled ${this.state.drawerCols}×${this.state.drawerRows} drawer with ${res.addedCount} trays (100%)`
        : `Added ${res.addedCount} tray${res.addedCount === 1 ? '' : 's'} · 100% drawer coverage`,
    );
  }

  private runDrawerOptimize(): void {
    const snapshot = this.cloneBinsSnapshot();
    const res = optimizeDrawerLayout(this.state.bins, this.state.drawerCols, this.state.drawerRows);
    this.undoBinsSnapshot = snapshot;
    this.state.bins = res.bins;
    this.saveState();
    this.renderUI(this.state.previewMode === 'drawer');
    const pct = Math.round((res.filledCells / Math.max(1, res.totalCells)) * 100);
    if (res.unplacedCount > 0) {
      this.showToast(`Packed ${res.placedCount} trays (${pct}%) · ${res.unplacedCount} didn't fit`);
    } else {
      this.showToast(`Optimized ${res.placedCount} trays tightly (${pct}% used)`);
    }
  }

  private undoDrawerLayout(): void {
    if (!this.undoBinsSnapshot || this.undoBinsSnapshot.length === 0) return;
    this.state.bins = this.undoBinsSnapshot;
    this.undoBinsSnapshot = null;
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = this.state.bins[0].id;
    }
    this.saveState();
    this.renderUI(this.state.previewMode === 'drawer');
    this.showToast('Restored previous drawer layout');
  }

  private renderRightPlanner(): void {
    const card = this.root.querySelector<HTMLElement>('#right-planner')!;
    if (this.state.mode !== 'multi') {
      card.style.display = 'none';
      return;
    }
    card.style.display = 'block';
    const prevScroll = card.scrollTop;

    const unit = this.state.drawerUnit;
    const active = this.getActiveBin();
    const fit = computeDrawerFit(
      this.state.drawerWidthMm,
      this.state.drawerDepthMm,
      this.state.drawerHeightMm,
      active.stackable,
    );
    const totalCells = fit.cols * fit.rows;
    const filledCells = this.countPlacedDrawerCells();
    const emptyCells = Math.max(0, totalCells - filledCells);
    const fillPct = Math.round((filledCells / Math.max(1, totalCells)) * 100);

    const placedCount = this.state.bins.filter((b) => isBinInsideDrawer(b, fit.cols, fit.rows)).length;
    const unplacedCount = this.state.bins.length - placedCount;

    const dispW = mmToUnit(this.state.drawerWidthMm, unit);
    const dispD = mmToUnit(this.state.drawerDepthMm, unit);
    const dispH = this.state.drawerHeightMm !== null ? mmToUnit(this.state.drawerHeightMm, unit) : '';
    const step = unit === 'in' ? '0.1' : '1';
    const minVal = unit === 'in' ? '1.7' : '42';
    const maxVal = unit === 'in' ? '34' : String(MAX_DRAWER_CELLS * GF.PITCH + 40);

    const slackText =
      fit.slackWidthMm >= 0.5 || fit.slackDepthMm >= 0.5
        ? `${mmToUnit(fit.slackWidthMm, unit)}${unit} W · ${mmToUnit(fit.slackDepthMm, unit)}${unit} D slack`
        : '';

    let heightNote = '';
    if (fit.heightMm !== null) {
      if (this.state.heightSystem === 'trycer') {
        if (fit.fitsTrycerFull) {
          heightNote = `Full &amp; Half`;
        } else if (fit.fitsTrycerHalf) {
          heightNote = `<span class="drawer-fit-warn">Half only</span>`;
        } else {
          heightNote = `<span class="drawer-fit-warn">&lt;35.4mm</span>`;
        }
      } else if (fit.maxStandardU !== null) {
        heightNote =
          fit.maxStandardU >= 2
            ? `≤ ${fit.maxStandardU}U`
            : `<span class="drawer-fit-warn">&lt;2U</span>`;
      }
    }

    const subBits = [`${fit.cols}×${fit.rows} grid`, slackText, heightNote].filter(Boolean).join(' · ');
    const stratLabels: Record<AutofillStrategy, string> = {
      balanced: 'Balanced',
      large: 'Large trays',
      compact: 'Compact',
    };

    card.innerHTML = `
      <div class="card-section drawer-card-body">
        <button id="btn-toggle-drawer-dims" type="button" class="drawer-summary-bar ${this.drawerDimsOpen ? 'open' : ''}" aria-expanded="${this.drawerDimsOpen}" title="Edit physical drawer dimensions">
          <div class="drawer-summary-main">
            <span class="drawer-summary-size">${dispW} × ${dispD} ${unit}</span>
            <span class="drawer-summary-pct">${fillPct}%</span>
          </div>
          <div class="drawer-summary-sub">
            <span>${subBits}</span>
            <span class="drawer-edit-tag">${ICONS.sliders} ${this.drawerDimsOpen ? 'Done' : 'Size'}</span>
          </div>
        </button>

        ${
          this.drawerDimsOpen
            ? `
          <div class="drawer-dims-drawer">
            <div class="row-between" style="margin-bottom:6px;">
              <span class="adv-row-sub">Physical drawer size</span>
              <div class="pill-segmented" style="padding:2px;" aria-label="Drawer measurement unit">
                <button id="unit-mm" type="button" style="padding:2px 7px; font-size:10.5px;" class="${unit === 'mm' ? 'active' : ''}">mm</button>
                <button id="unit-in" type="button" style="padding:2px 7px; font-size:10.5px;" class="${unit === 'in' ? 'active' : ''}">in</button>
              </div>
            </div>
            <div class="drawer-dims-grid" style="margin-top:0;">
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
          </div>
        `
            : ''
        }

        <div id="drawer-grid-mount"></div>
        <p class="drawer-hint">Drag empty cells to draw · Click tray to edit</p>

        ${
          unplacedCount > 0
            ? `<div class="inline-note" style="margin-top:6px;">${ICONS.alert}<span>${unplacedCount} tray${unplacedCount > 1 ? 's' : ''} outside drawer — click Optimize.</span></div>`
            : ''
        }

        <div class="drawer-action-bar">
          <div class="autofill-split-wrap" id="autofill-split-wrap">
            <div class="autofill-split">
              <button id="btn-drawer-autofill" type="button" class="btn-autofill-main" title="Autofill (${stratLabels[this.state.autofillStrategy]})">
                ${ICONS.sparkles}<span>${emptyCells > 0 ? 'Autofill' : 'Refill'}</span>
              </button>
              <button id="btn-autofill-menu" type="button" class="btn-autofill-caret" aria-label="Autofill options" aria-expanded="${this.autofillMenuOpen}" title="Autofill style: ${stratLabels[this.state.autofillStrategy]}">
                ${ICONS.chevronDown}
              </button>
            </div>
            ${
              this.autofillMenuOpen
                ? `
              <div class="autofill-popover" role="menu">
                <div class="export-pop-heading">Fill Style</div>
                <button type="button" class="af-menu-item ${this.state.autofillStrategy === 'balanced' ? 'active' : ''}" data-af-strat="balanced">Balanced <small>Mixed</small></button>
                <button type="button" class="af-menu-item ${this.state.autofillStrategy === 'large' ? 'active' : ''}" data-af-strat="large">Large <small>Fewest</small></button>
                <button type="button" class="af-menu-item ${this.state.autofillStrategy === 'compact' ? 'active' : ''}" data-af-strat="compact">Compact <small>Small parts</small></button>
                ${
                  emptyCells > 0
                    ? `<div class="af-menu-sep"></div><button id="btn-drawer-refill-all" type="button" class="af-menu-item">Refill entire drawer</button>`
                    : ''
                }
              </div>
            `
                : ''
            }
          </div>

          <button id="btn-drawer-optimize" type="button" class="quiet-outline-btn" title="Repack existing trays tightly">
            ${ICONS.optimize}<span>Optimize</span>
          </button>

          ${
            this.undoBinsSnapshot
              ? `<button id="btn-drawer-undo" type="button" class="quiet-outline-btn icon-only" title="Undo last layout change" aria-label="Undo">${ICONS.undo}</button>`
              : ''
          }
        </div>
      </div>
    `;

    card.querySelector('#btn-toggle-drawer-dims')?.addEventListener('click', () => {
      this.drawerDimsOpen = !this.drawerDimsOpen;
      this.autofillMenuOpen = false;
      this.renderRightPlanner();
    });

    if (this.drawerDimsOpen) {
      const setUnit = (nextUnit: DrawerUnit) => {
        if (this.state.drawerUnit === nextUnit) return;
        this.state.drawerUnit = nextUnit;
        this.saveState();
        this.renderRightPlanner();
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
    }

    card.querySelector('#btn-drawer-autofill')?.addEventListener('click', () => {
      this.autofillMenuOpen = false;
      this.runDrawerAutofill(emptyCells === 0);
    });
    card.querySelector('#btn-autofill-menu')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.autofillMenuOpen = !this.autofillMenuOpen;
      this.renderRightPlanner();
    });
    card.querySelectorAll<HTMLButtonElement>('[data-af-strat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.autofillStrategy = btn.dataset.afStrat as AutofillStrategy;
        this.autofillMenuOpen = false;
        this.saveState();
        this.renderRightPlanner();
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
    card.querySelector('#btn-drawer-undo')?.addEventListener('click', () => {
      this.undoDrawerLayout();
    });

    const mount = card.querySelector<HTMLElement>('#drawer-grid-mount')!;
    renderDrawerGrid(
      mount,
      this.state.drawerCols,
      this.state.drawerRows,
      this.state.bins,
      this.state.selectedBinId,
      this.state.heightSystem,
      'paint',
      {
        onSelectBin: (binId) => {
          this.state.selectedBinId = binId;
          this.saveState();
          this.renderUI(false);
        },
        onCreateShapeAt: (x, y, w, h, cells) => {
          this.undoBinsSnapshot = this.cloneBinsSnapshot();
          const cur = this.getActiveBin();
          const color = FILAMENT_COLORS[this.state.bins.length % FILAMENT_COLORS.length];
          const shapeLabel = describeBinShape({ gridX: w, gridY: h, cells });
          const next = createDefaultBin({
            name: `${shapeLabel} Tray`,
            gridX: w,
            gridY: h,
            cells,
            heightPreset: cur.heightPreset,
            useCustomU: cur.useCustomU,
            customU: cur.customU,
            stackable: cur.stackable,
            color,
            drawerX: x,
            drawerY: y,
          });
          this.state.bins.push(next);
          this.state.selectedBinId = next.id;
          this.saveState();
          this.renderUI(false);
          this.showToast(`Created ${shapeLabel} tray`);
        },
      },
    );
    card.scrollTop = prevScroll;
  }

  private renderViewport(refitCamera: boolean): void {
    if (!this.viewport) return;

    const activePreview = this.state.mode === 'single' ? 'selected' : 'drawer';
    const sceneKey = `${this.state.mode}:${activePreview}`;
    const shouldRefit = refitCamera || sceneKey !== this.lastSceneKey;
    this.lastSceneKey = sceneKey;

    const activeBin = this.getActiveBin();

    // Build a lightweight scene upload signature so selection-only clicks in Drawer
    // update highlight uniforms in-place instead of rebuilding & re-uploading every WebGL buffer.
    let uploadSignature = '';
    if (activePreview === 'selected') {
      uploadSignature = `sel|${activeBin.id}|${this.getBinGeometryKey(activeBin)}|${activeBin.color}`;
    } else {
      const placedParts = this.state.bins
        .filter((b) => isBinInsideDrawer(b, this.state.drawerCols, this.state.drawerRows))
        .map((b) => `${b.id}@${b.drawerX},${b.drawerY}:${this.getBinGeometryKey(b)}:${b.color}`)
        .join('|');
      uploadSignature = `drw|${this.state.drawerCols}x${this.state.drawerRows}:${this.state.drawerWidthMm}x${this.state.drawerDepthMm}|${placedParts}`;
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

    if (activePreview === 'selected') {
      const { mesh } = this.getBinGeometry(activeBin);
      if (needsSceneUpload) {
        items.push({
          id: activeBin.id,
          binId: activeBin.id,
          mesh,
          color: activeBin.color,
          selected: false,
          shadowCells: buildShadowCells(activeBin, 0, 0, false),
        });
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
    } else {
      const drawerW = this.state.drawerCols * GF.PITCH;
      const drawerD = this.state.drawerRows * GF.PITCH;

      for (const bin of this.state.bins) {
        if (!isBinInsideDrawer(bin, this.state.drawerCols, this.state.drawerRows)) continue;
        const { mesh } = this.getBinGeometry(bin);
        if (needsSceneUpload) {
          const cx = (bin.drawerX! + bin.gridX / 2) * GF.PITCH;
          const cy = (bin.drawerY! + bin.gridY / 2) * GF.PITCH;
          items.push({
            id: bin.id,
            binId: bin.id,
            mesh: transformMesh(mesh, cx, cy, 0, false),
            color: bin.color,
            selected: bin.id === this.state.selectedBinId,
            shadowCells: buildShadowCells(bin, cx, cy, false),
          });
        }
      }

      if (needsSceneUpload) {
        floor = {
          mode: 'drawer',
          widthMm: drawerW,
          depthMm: drawerD,
          stepMm: GF.PITCH,
          outerFrame: { widthMm: this.state.drawerWidthMm, depthMm: this.state.drawerDepthMm },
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
      if (this.state.mode === 'multi' && b.drawerX !== null && b.drawerY !== null) {
        if (!isDrawerRegionFree(this.state.bins, this.state.drawerCols, this.state.drawerRows, b.drawerX, b.drawerY, nextX, nextY, b.id)) {
          const open = findOpenDrawerSlot(this.state.bins, this.state.drawerCols, this.state.drawerRows, nextX, nextY, b.id);
          if (open) {
            b.drawerX = open.x;
            b.drawerY = open.y;
            notice = `Moved ${nextX}×${nextY} tray to an open drawer slot`;
          } else {
            b.drawerX = null;
            b.drawerY = null;
            notice = `${nextX}×${nextY} tray no longer fits in drawer — click Optimize to repack`;
          }
        }
      }
      b.gridX = nextX;
      b.gridY = nextY;
      b.cells = undefined;
    }, this.state.mode === 'single');
    if (notice) {
      this.showToast(notice);
    }
  }

  private rotateActiveBinCW(): void {
    const bin = this.getActiveBin();
    const rotated = rotateCellsCW(getBinCells(bin), bin.gridX, bin.gridY);
    const isCustom = rotated.cells.length < rotated.gridX * rotated.gridY;
    let notice: string | null = null;

    if (this.state.mode === 'multi' && bin.drawerX !== null && bin.drawerY !== null) {
      const absAtSame = rotated.cells.map(([cx, cy]): CellCoord => [bin.drawerX! + cx, bin.drawerY! + cy]);
      if (!isDrawerCellsFree(this.state.bins, this.state.drawerCols, this.state.drawerRows, absAtSame, bin.id)) {
        const open = findOpenDrawerSlot(
          this.state.bins,
          this.state.drawerCols,
          this.state.drawerRows,
          rotated.gridX,
          rotated.gridY,
          bin.id,
          rotated.cells,
        );
        if (!open) {
          this.showToast('Not enough free space to rotate here — try Optimize');
          return;
        }
        bin.drawerX = open.x;
        bin.drawerY = open.y;
        notice = 'Rotated 90° and moved to an open slot';
      }
    }

    this.undoBinsSnapshot = this.state.mode === 'multi' ? this.cloneBinsSnapshot() : this.undoBinsSnapshot;
    const prevDivX = bin.dividersX;
    bin.gridX = rotated.gridX;
    bin.gridY = rotated.gridY;
    bin.cells = isCustom ? rotated.cells : undefined;
    bin.dividersX = bin.dividersY;
    bin.dividersY = prevDivX;
    bin.notches = rotateNotchesCW(bin.notches);
    bin.name = `${describeBinShape(bin)} Tray`;
    this.saveState();
    this.renderUI(false);
    this.showToast(notice ?? `Rotated ${describeBinShape(bin)} 90°`);
  }

  private convertActiveBinToRect(): void {
    const bin = this.getActiveBin();
    if (!isCustomShapeBin(bin)) return;
    if (this.state.mode === 'multi' && bin.drawerX !== null && bin.drawerY !== null) {
      if (
        !isDrawerRegionFree(
          this.state.bins,
          this.state.drawerCols,
          this.state.drawerRows,
          bin.drawerX,
          bin.drawerY,
          bin.gridX,
          bin.gridY,
          bin.id,
        )
      ) {
        const open = findOpenDrawerSlot(
          this.state.bins,
          this.state.drawerCols,
          this.state.drawerRows,
          bin.gridX,
          bin.gridY,
          bin.id,
        );
        if (!open) {
          this.showToast(`Corner cells are occupied — cannot expand to ${bin.gridX}×${bin.gridY}`);
          return;
        }
        bin.drawerX = open.x;
        bin.drawerY = open.y;
      }
    }
    this.undoBinsSnapshot = this.state.mode === 'multi' ? this.cloneBinsSnapshot() : this.undoBinsSnapshot;
    bin.cells = undefined;
    bin.name = `${bin.gridX}×${bin.gridY} Tray`;
    this.saveState();
    this.renderUI(false);
    this.showToast(`Expanded to ${bin.gridX}×${bin.gridY} rectangle`);
  }

  private duplicateBin(bin: BinConfig): void {
    const localCells = isCustomShapeBin(bin) ? getBinCells(bin) : undefined;
    const slot = findOpenDrawerSlot(
      this.state.bins,
      this.state.drawerCols,
      this.state.drawerRows,
      bin.gridX,
      bin.gridY,
      undefined,
      localCells,
    );
    const copy = createDefaultBin({
      ...bin,
      id: `bin-${Math.random().toString(36).slice(2, 8)}`,
      cells: bin.cells ? bin.cells.map(([cx, cy]): CellCoord => [cx, cy]) : undefined,
      notches: { ...bin.notches },
      color: FILAMENT_COLORS[this.state.bins.length % FILAMENT_COLORS.length],
      drawerX: slot ? slot.x : null,
      drawerY: slot ? slot.y : null,
    });
    this.undoBinsSnapshot = this.cloneBinsSnapshot();
    this.state.bins.push(copy);
    this.state.selectedBinId = copy.id;
    this.saveState();
    this.renderUI(false);
    this.showToast(
      slot
        ? `Duplicated ${describeBinShape(bin)} tray`
        : `Duplicated ${describeBinShape(bin)} (no free slot — click Optimize)`,
    );
  }

  private deleteBin(binId: string): void {
    if (this.state.bins.length <= 1) return;
    this.undoBinsSnapshot = this.cloneBinsSnapshot();
    this.state.bins = this.state.bins.filter((b) => b.id !== binId);
    if (!this.state.bins.some((b) => b.id === this.state.selectedBinId)) {
      this.state.selectedBinId = this.state.bins[0].id;
    }
    this.saveState();
    this.renderUI(false);
  }

  private exportSingleBin(bin: BinConfig): void {
    const filename = buildBinFilename(bin, this.state.heightSystem);
    const { mesh } = this.getBinGeometry(bin);
    const bytes = meshToBinaryStl(mesh, `Gridfinity ${bin.gridX}x${bin.gridY}`);
    triggerBlobDownload(bytes, filename, 'model/stl');
    this.showToast(`Exported ${filename}`);
  }

  private exportIndividualZip(): void {
    const entries: ZipEntry[] = [];
    const seenNames = new Map<string, number>();

    for (const b of this.state.bins) {
      const { mesh } = this.getBinGeometry(b);
      const stl = meshToBinaryStl(mesh, `Gridfinity ${b.gridX}x${b.gridY}`);
      const baseName = buildBinFilename(b, this.state.heightSystem).replace(/\.stl$/, '');
      const qtyTag = b.quantity > 1 ? `_x${b.quantity}` : '';
      const candidate = `${baseName}${qtyTag}`;
      const count = (seenNames.get(candidate) ?? 0) + 1;
      seenNames.set(candidate, count);
      const finalName = count > 1 ? `${candidate}_${count}.stl` : `${candidate}.stl`;
      entries.push({ filename: finalName, data: stl });
    }

    const zip = createZipArchive(entries);
    triggerBlobDownload(zip, 'gridfinity_individual_bins.zip', 'application/zip');
    this.showToast(`Exported ${entries.length} STLs in gridfinity_individual_bins.zip`);
  }

  private exportPackedPlates(pack: PackResult): void {
    if (pack.plates.length === 0) return;
    const bed = BED_PRESETS[this.state.bedPresetId];

    const buildPlateStl = (plateIdx: number): Uint8Array => {
      const plate = pack.plates[plateIdx];
      const parts = plate.items.map((placed) => {
        const { mesh } = this.getBinGeometry(placed.bin);
        const cx = placed.x + placed.width / 2;
        const cy = placed.y + placed.depth / 2;
        return transformMesh(mesh, cx, cy, 0, placed.rotated);
      });
      const merged = mergeMeshes(parts);
      return meshToBinaryStl(merged, `Gridfinity Plate ${plateIdx + 1} (${bed.widthMm}x${bed.depthMm})`);
    };

    if (pack.plates.length === 1) {
      const stl = buildPlateStl(0);
      const plateFile = `gridfinity_plate1_${bed.id}_${bed.widthMm}x${bed.depthMm}.stl`;
      triggerBlobDownload(stl, plateFile, 'model/stl');
      this.showToast(`Exported ${plateFile}`);
    } else {
      const entries: ZipEntry[] = pack.plates.map((_, idx) => ({
        filename: `gridfinity_plate${idx + 1}_${bed.id}_${bed.widthMm}x${bed.depthMm}.stl`,
        data: buildPlateStl(idx),
      }));
      const zip = createZipArchive(entries);
      const zipName = `gridfinity_plates_${bed.id}_${bed.widthMm}x${bed.depthMm}.zip`;
      triggerBlobDownload(zip, zipName, 'application/zip');
      this.showToast(`Exported ${entries.length} plates in ${zipName}`);
    }
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new GridfinityStudioApp(appRoot);
}
