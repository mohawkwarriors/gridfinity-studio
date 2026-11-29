import {
  BED_PRESETS,
  DEFAULT_BASEPLATE_CONFIG,
  DEFAULT_LABEL_STYLE,
  FILAMENT_COLORS,
  GF,
  createDefaultBin,
} from './constants';
import { MAX_DRAWER_CELLS, computeDrawerFit } from './drawerOptimizer';
import {
  clampNotchesForBin,
  getBinPerimeterRuns,
  sanitizePolyominoCells,
} from './shapeUtils';
import type {
  AppMode,
  AutofillStrategy,
  BaseplateConfig,
  BedPresetId,
  BinConfig,
  CellCoord,
  DrawerLayer,
  DrawerUnit,
  HeightPreset,
  HeightSystem,
  LabelSide,
  LabelStyleConfig,
  NotchSides,
  PreviewMode,
  ProjectState,
  WorkflowStep,
} from './types';

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.max(min, Math.min(max, n)) * 10) / 10;
}

function sanitizeColor(val: unknown, fallback: string): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (trimmed.toLowerCase() === '#d95d39') return FILAMENT_COLORS[0];
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeNotches(raw: unknown): NotchSides {
  if (!raw || typeof raw !== 'object') {
    return { north: false, south: false, east: false, west: false };
  }
  const obj = raw as Partial<NotchSides>;
  return {
    north: Boolean(obj.north),
    south: Boolean(obj.south),
    east: Boolean(obj.east),
    west: Boolean(obj.west),
  };
}

function sanitizeBaseplate(raw: unknown): BaseplateConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_BASEPLATE_CONFIG };
  const obj = raw as Partial<BaseplateConfig>;
  return {
    enabled: Boolean(obj.enabled),
    style: 'skeleton',
    includeSpacers: typeof obj.includeSpacers === 'boolean' ? obj.includeSpacers : DEFAULT_BASEPLATE_CONFIG.includeSpacers,
    spacerAlignment: obj.spacerAlignment === 'corner' ? 'corner' : 'centered',
    includeInPlates: typeof obj.includeInPlates === 'boolean' ? obj.includeInPlates : DEFAULT_BASEPLATE_CONFIG.includeInPlates,
  };
}

function sanitizeLabelStyle(raw: unknown): LabelStyleConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_LABEL_STYLE };
  const obj = raw as Partial<LabelStyleConfig>;
  return {
    // Legacy 'flat' (removed Sticker mode) coerces cleanly to 'flush'
    mode: obj.mode === 'recessed' ? 'recessed' : 'flush',
    embossHeightMm: clampFloat(obj.embossHeightMm, 0.3, 0.5, DEFAULT_LABEL_STYLE.embossHeightMm),
  };
}

export function sanitizeLabelText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Collapse whitespace first (preserving tabs/newlines as spaces), then strip remaining control chars
  return raw
    .replace(/\s+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 24);
}

function sanitizeCells(raw: unknown): { cells?: CellCoord[]; gridX?: number; gridY?: number } {
  if (!Array.isArray(raw) || raw.length === 0) return {};
  const parsed: CellCoord[] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = Number(item[0]);
    const y = Number(item[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    parsed.push([Math.round(x), Math.round(y)]);
  }
  if (parsed.length === 0) return {};
  const clean = sanitizePolyominoCells(parsed, 7);
  if (clean.cells.length >= clean.gridX * clean.gridY) {
    return { gridX: clean.gridX, gridY: clean.gridY };
  }
  return {
    cells: clean.cells,
    gridX: clean.gridX,
    gridY: clean.gridY,
  };
}

function sanitizeBin(
  raw: unknown,
  fallback: BinConfig,
  usedIds?: Set<string>,
  drawerBounds?: { cols: number; rows: number },
): BinConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Partial<BinConfig>) : {};
  const shapeInfo = sanitizeCells(obj.cells);
  const gridX = shapeInfo.gridX ?? clampInt(obj.gridX, 1, 7, fallback.gridX);
  const gridY = shapeInfo.gridY ?? clampInt(obj.gridY, 1, 7, fallback.gridY);

  const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
  let id = /^[A-Za-z0-9_-]{1,64}$/.test(rawId) ? rawId : fallback.id;
  if (usedIds) {
    while (usedIds.has(id)) {
      id = `bin-${Math.random().toString(36).slice(2, 8)}`;
    }
    usedIds.add(id);
  }

  const heightPreset: HeightPreset = obj.heightPreset === 'half' ? 'half' : obj.heightPreset === 'full' ? 'full' : fallback.heightPreset;
  let drawerX =
    obj.drawerX === null || obj.drawerX === undefined
      ? null
      : Number.isFinite(Number(obj.drawerX)) && Number(obj.drawerX) >= 0
        ? Math.round(Number(obj.drawerX))
        : null;
  let drawerY =
    obj.drawerY === null || obj.drawerY === undefined
      ? null
      : Number.isFinite(Number(obj.drawerY)) && Number(obj.drawerY) >= 0
        ? Math.round(Number(obj.drawerY))
        : null;
  if (
    drawerBounds &&
    drawerX !== null &&
    drawerY !== null &&
    (drawerX + gridX > drawerBounds.cols || drawerY + gridY > drawerBounds.rows)
  ) {
    drawerX = null;
    drawerY = null;
  }
  const drawerLayer: DrawerLayer = obj.drawerLayer === 1 ? 1 : 0;

  const validLabelSide: LabelSide =
    obj.labelSide === 'auto' ||
    obj.labelSide === 'north' ||
    obj.labelSide === 'south' ||
    obj.labelSide === 'east' ||
    obj.labelSide === 'west'
      ? (obj.labelSide as LabelSide)
      : (fallback.labelSide ?? 'auto');

  const rawSegKey =
    typeof obj.labelSegmentKey === 'string' &&
    /^(north|south|east|west):\d+,\d+-\d+,\d+$/.test(obj.labelSegmentKey)
      ? obj.labelSegmentKey
      : fallback.labelSegmentKey;
  const perimeterRuns = getBinPerimeterRuns({ gridX, gridY, cells: shapeInfo.cells });
  const matchedSeg = rawSegKey ? perimeterRuns.find((r) => r.key === rawSegKey) : undefined;
  const labelSegmentKey =
    matchedSeg && (validLabelSide === 'auto' || matchedSeg.wall === validLabelSide)
      ? matchedSeg.key
      : undefined;

  const rawScoopBool = typeof obj.floorScoop === 'boolean' ? obj.floorScoop : fallback.floorScoop;
  const rawScoopSides =
    obj.floorScoopSides !== undefined
      ? sanitizeNotches(obj.floorScoopSides)
      : rawScoopBool
        ? { north: false, south: true, east: false, west: false }
        : { north: false, south: false, east: false, west: false };
  const hasAnyScoopSide =
    rawScoopSides.north || rawScoopSides.south || rawScoopSides.east || rawScoopSides.west;
  const floorScoop = rawScoopBool && hasAnyScoopSide;
  const floorScoopSides = floorScoop
    ? rawScoopSides
    : { north: false, south: false, east: false, west: false };

  return createDefaultBin({
    id,
    name: typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim().slice(0, 64) : `${gridX}×${gridY} Bin`,
    gridX,
    gridY,
    cells: shapeInfo.cells,
    heightPreset,
    customU: clampInt(obj.customU, 2, 12, fallback.customU),
    useCustomU: typeof obj.useCustomU === 'boolean' ? obj.useCustomU : fallback.useCustomU,
    stackable: typeof obj.stackable === 'boolean' ? obj.stackable : fallback.stackable,
    notches: clampNotchesForBin(
      { gridX, gridY, cells: shapeInfo.cells },
      obj.notches !== undefined ? sanitizeNotches(obj.notches) : { ...fallback.notches },
    ),
    dividersX: clampInt(obj.dividersX, 1, 6, fallback.dividersX),
    dividersY: clampInt(obj.dividersY, 1, 6, fallback.dividersY),
    floorScoop,
    floorScoopSides,
    floorScoopFull: typeof obj.floorScoopFull === 'boolean' ? obj.floorScoopFull : fallback.floorScoopFull,
    floorScoopRadius: clampInt(obj.floorScoopRadius, 4, 18, fallback.floorScoopRadius),
    labelShelf: typeof obj.labelShelf === 'boolean' ? obj.labelShelf : fallback.labelShelf,
    labelSide: validLabelSide,
    labelSegmentKey,
    labelText: sanitizeLabelText(obj.labelText ?? fallback.labelText),
    quantity: clampInt(obj.quantity, 1, 20, fallback.quantity),
    color: sanitizeColor(obj.color, fallback.color),
    drawerX: drawerX !== null && drawerY !== null ? drawerX : null,
    drawerY: drawerX !== null && drawerY !== null ? drawerY : null,
    drawerLayer,
  });
}

export function createInitialState(): ProjectState {
  const starterBins: BinConfig[] = [
    createDefaultBin({
      id: 'bin-starter-1',
      name: '2×2 Full Storage',
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: true,
      notches: { north: false, south: false, east: false, west: false },
      color: FILAMENT_COLORS[0],
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    }),
    createDefaultBin({
      id: 'bin-starter-2',
      name: '4×1 Pencil Box',
      gridX: 4,
      gridY: 1,
      heightPreset: 'half',
      stackable: true,
      notches: { north: false, south: false, east: false, west: false },
      labelShelf: false,
      color: FILAMENT_COLORS[1],
      drawerX: 2,
      drawerY: 0,
      drawerLayer: 0,
    }),
    createDefaultBin({
      id: 'bin-starter-3',
      name: '2×2 Half Parts',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half',
      stackable: true,
      notches: { north: false, south: false, east: false, west: false },
      labelShelf: false,
      dividersX: 2,
      dividersY: 1,
      floorScoop: true,
      color: FILAMENT_COLORS[2],
      drawerX: 2,
      drawerY: 1,
      drawerLayer: 0,
    }),
  ];

  return {
    mode: 'single',
    workflowStep: 'plan',
    heightSystem: 'trycer',
    previewMode: 'drawer',
    bedPresetId: 'medium',
    selectedPlateIndex: 0,
    drawerCols: 6,
    drawerRows: 4,
    drawerWidthMm: 6 * GF.PITCH,
    drawerDepthMm: 4 * GF.PITCH,
    drawerHeightMm: null,
    drawerUnit: 'mm',
    autofillStrategy: 'balanced',
    activeLayer: 0,
    explodeLayers: false,
    baseplate: { ...DEFAULT_BASEPLATE_CONFIG },
    labelStyle: { ...DEFAULT_LABEL_STYLE },
    selectedBinId: starterBins[0].id,
    singleBin: createDefaultBin({
      id: 'single-main',
      name: '2×2 Bin',
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: true,
      notches: { north: false, south: false, east: false, west: false },
      color: FILAMENT_COLORS[0],
    }),
    bins: starterBins,
    showWireframe: false,
    showStackedPreview: false,
  };
}

/**
 * Validates and clamps untrusted ProjectState payloads (from localStorage or imported JSON)
 * so corrupted or hand-edited files can never crash the studio.
 */
export function sanitizeProjectState(raw: unknown): ProjectState {
  const fallback = createInitialState();
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Partial<ProjectState>;

  const mode: AppMode = obj.mode === 'multi' ? 'multi' : 'single';
  const workflowStep: WorkflowStep =
    obj.workflowStep === 'configure' || obj.workflowStep === 'export' ? obj.workflowStep : 'plan';
  const heightSystem: HeightSystem = obj.heightSystem === 'standard' ? 'standard' : 'trycer';
  const previewMode: PreviewMode = obj.previewMode === 'plates' ? 'plates' : 'drawer';
  const bedPresetId: BedPresetId =
    typeof obj.bedPresetId === 'string' && obj.bedPresetId in BED_PRESETS
      ? (obj.bedPresetId as BedPresetId)
      : fallback.bedPresetId;
  const drawerUnit: DrawerUnit = obj.drawerUnit === 'in' ? 'in' : 'mm';
  const autofillStrategy: AutofillStrategy =
    obj.autofillStrategy === 'large' || obj.autofillStrategy === 'compact'
      ? obj.autofillStrategy
      : 'balanced';
  const activeLayer: DrawerLayer = obj.activeLayer === 1 ? 1 : 0;

  const legacyCols = clampInt(obj.drawerCols, 1, MAX_DRAWER_CELLS, fallback.drawerCols);
  const legacyRows = clampInt(obj.drawerRows, 1, MAX_DRAWER_CELLS, fallback.drawerRows);
  const maxDimMm = MAX_DRAWER_CELLS * GF.PITCH + 40;
  const drawerWidthMm =
    obj.drawerWidthMm !== undefined
      ? clampFloat(obj.drawerWidthMm, 42, maxDimMm, legacyCols * GF.PITCH)
      : legacyCols * GF.PITCH;
  const drawerDepthMm =
    obj.drawerDepthMm !== undefined
      ? clampFloat(obj.drawerDepthMm, 42, maxDimMm, legacyRows * GF.PITCH)
      : legacyRows * GF.PITCH;
  const drawerHeightMm =
    obj.drawerHeightMm === null || obj.drawerHeightMm === undefined
      ? null
      : Number.isFinite(Number(obj.drawerHeightMm)) && Number(obj.drawerHeightMm) > 0
        ? clampFloat(obj.drawerHeightMm, 18, 300, 70)
        : null;

  const fit = computeDrawerFit(drawerWidthMm, drawerDepthMm, drawerHeightMm);

  const usedIds = new Set<string>();
  const drawerBounds = { cols: fit.cols, rows: fit.rows };
  const bins =
    Array.isArray(obj.bins) && obj.bins.length > 0
      ? obj.bins.map((b, idx) => {
          const cycledColor = FILAMENT_COLORS[idx % FILAMENT_COLORS.length];
          return sanitizeBin(
            b,
            createDefaultBin({
              id: `bin-${idx + 1}`,
              color: cycledColor,
            }),
            usedIds,
            drawerBounds,
          );
        })
      : fallback.bins;

  const selectedBinId =
    typeof obj.selectedBinId === 'string' && bins.some((b) => b.id === obj.selectedBinId)
      ? obj.selectedBinId
      : bins[0].id;

  const cleanSingleBin = sanitizeBin(obj.singleBin, fallback.singleBin);

  return {
    mode,
    workflowStep,
    heightSystem,
    previewMode,
    bedPresetId,
    selectedPlateIndex: clampInt(obj.selectedPlateIndex, 0, 999, 0),
    drawerCols: fit.cols,
    drawerRows: fit.rows,
    drawerWidthMm: fit.widthMm,
    drawerDepthMm: fit.depthMm,
    drawerHeightMm: fit.heightMm,
    drawerUnit,
    autofillStrategy,
    activeLayer,
    explodeLayers: Boolean(obj.explodeLayers),
    baseplate: sanitizeBaseplate(obj.baseplate),
    labelStyle: sanitizeLabelStyle(obj.labelStyle),
    selectedBinId,
    singleBin: cleanSingleBin,
    bins,
    showWireframe: Boolean(obj.showWireframe),
    showStackedPreview: Boolean(obj.showStackedPreview),
  };
}
