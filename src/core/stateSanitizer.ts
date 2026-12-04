import {
  BED_PRESETS,
  DEFAULT_BASEPLATE_CONFIG,
  DEFAULT_LABEL_STYLE,
  FILAMENT_COLORS,
  GF,
  MAX_DRAWER_LAYERS,
  createDefaultBin,
} from './constants';
import { MAX_DRAWER_CELLS, computeDrawerFit } from './drawerOptimizer';
import { ensureCCW, polygonBounds, signedPolygonArea } from './polygonOps';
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
  CalibrationMatSize,
  CellCoord,
  CutoutPocket,
  CutoutSubPocket,
  CutoutWorkflowStep,
  DrawerLayer,
  DrawerUnit,
  FingerNotchSpec,
  HeightPreset,
  LabelSide,
  LabelStyleConfig,
  NotchSides,
  Point2D,
  PreviewMode,
  ProjectState,
  TracedPart,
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

function clampCoordMm(val: unknown, limit = 350): number | null {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.max(-limit, Math.min(limit, n)) * 100) / 100;
}

function sanitizeSafeName(raw: unknown, fallback: string, maxLen = 48): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw
    .replace(/[<>"'`]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return clean.length > 0 ? clean : fallback;
}

function sanitizePolygon2D(raw: unknown, maxVerts = 200): Point2D[] | null {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const pts: Point2D[] = [];
  const cap = Math.min(raw.length, maxVerts);
  for (let i = 0; i < cap; i++) {
    const item = raw[i];
    if (!Array.isArray(item) || item.length < 2) continue;
    const x = clampCoordMm(item[0], 350);
    const y = clampCoordMm(item[1], 350);
    if (x === null || y === null) continue;
    if (pts.length > 0) {
      const prev = pts[pts.length - 1];
      if ((x - prev[0]) ** 2 + (y - prev[1]) ** 2 < 1e-4) continue;
    }
    pts.push([x, y]);
  }
  if (pts.length < 3) return null;
  const ccw = ensureCCW(pts);
  if (Math.abs(signedPolygonArea(ccw)) < 1.0) return null;
  return ccw;
}

function sanitizeFingerNotches(raw: unknown): FingerNotchSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: FingerNotchSpec[] = [];
  const cap = Math.min(raw.length, 8);
  for (let i = 0; i < cap; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<FingerNotchSpec>;
    const x = clampCoordMm(obj.x, 350);
    const y = clampCoordMm(obj.y, 350);
    if (x === null || y === null) continue;
    const rawId = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `fn-${i + 1}`;
    out.push({
      id: rawId,
      x,
      y,
      radiusMm: clampFloat(obj.radiusMm, 6, 18, 10),
    });
  }
  return out;
}

function sanitizeSubPockets(raw: unknown): CutoutSubPocket[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: CutoutSubPocket[] = [];
  const cap = Math.min(raw.length, 6);
  for (let i = 0; i < cap; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<CutoutSubPocket>;
    const poly = sanitizePolygon2D(obj.polygon, 160);
    if (!poly) continue;
    const rawId = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `sp-${i + 1}`;
    out.push({
      id: rawId,
      polygon: poly,
      depthMm: clampFloat(obj.depthMm, 2, 80, 12),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeCutouts(raw: unknown): CutoutPocket[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: CutoutPocket[] = [];
  const usedIds = new Set<string>();
  const cap = Math.min(raw.length, 16);
  for (let i = 0; i < cap; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<CutoutPocket>;
    const poly = sanitizePolygon2D(obj.polygon, 200);
    if (!poly) continue;
    const rawId = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `pkt-${i + 1}`;
    let id = rawId;
    while (usedIds.has(id)) {
      id = `pkt-${Math.random().toString(36).slice(2, 8)}`;
    }
    usedIds.add(id);

    const rawPartId = typeof obj.partId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.partId.trim())
      ? obj.partId.trim()
      : id;
    const x = clampCoordMm(obj.x, 350) ?? 0;
    const y = clampCoordMm(obj.y, 350) ?? 0;
    const rawRot = Number(obj.rotationDeg);
    const rotationDeg = Number.isFinite(rawRot) ? Math.round((((rawRot % 360) + 360) % 360) * 10) / 10 : 0;

    out.push({
      id,
      partId: rawPartId,
      name: sanitizeSafeName(obj.name, `Part ${i + 1}`, 48),
      polygon: poly,
      partHeightMm: clampFloat(obj.partHeightMm, 2, 120, 16),
      x,
      y,
      rotationDeg,
      mirrored: Boolean(obj.mirrored),
      clearanceMm: Math.round(Math.max(0.2, Math.min(3.0, Number.isFinite(Number(obj.clearanceMm)) ? Number(obj.clearanceMm) : 0.8)) * 100) / 100,
      depthMm: clampFloat(obj.depthMm, 3, 80, 16),
      chamferMm: Math.round(Math.max(0, Math.min(2.0, Number.isFinite(Number(obj.chamferMm)) ? Number(obj.chamferMm) : 1.0)) * 100) / 100,
      fingerNotches: sanitizeFingerNotches(obj.fingerNotches),
      subPockets: sanitizeSubPockets(obj.subPockets),
    });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePartLibrary(raw: unknown): TracedPart[] {
  if (!Array.isArray(raw)) return [];
  const out: TracedPart[] = [];
  const usedIds = new Set<string>();
  const cap = Math.min(raw.length, 32);
  for (let i = 0; i < cap; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<TracedPart>;
    const poly = sanitizePolygon2D(obj.polygon, 200);
    if (!poly) continue;
    const b = polygonBounds(poly);
    const rawId = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `part-${i + 1}`;
    let id = rawId;
    while (usedIds.has(id)) {
      id = `part-${Math.random().toString(36).slice(2, 8)}`;
    }
    usedIds.add(id);

    const sourceKind: TracedPart['sourceKind'] =
      obj.sourceKind === 'multiview' || obj.sourceKind === 'svg' ? obj.sourceKind : 'single-photo';

    out.push({
      id,
      name: sanitizeSafeName(obj.name, `Traced Part ${i + 1}`, 48),
      polygon: poly,
      widthMm: Math.round(Math.max(2, b.width) * 10) / 10,
      depthMm: Math.round(Math.max(2, b.height) * 10) / 10,
      heightMm: clampFloat(obj.heightMm, 2, 120, 16),
      sourceKind,
      viewCount: typeof obj.viewCount === 'number' && Number.isFinite(obj.viewCount)
        ? clampInt(obj.viewCount, 1, 12, 1)
        : undefined,
      rmsErrorMm: typeof obj.rmsErrorMm === 'number' && Number.isFinite(obj.rmsErrorMm)
        ? Math.round(Math.max(0, Math.min(20, obj.rmsErrorMm)) * 100) / 100
        : undefined,
    });
  }
  return out;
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
  const rawLayer = Number(obj.drawerLayer);
  const drawerLayer: DrawerLayer =
    Number.isInteger(rawLayer) && rawLayer >= 0 && rawLayer < MAX_DRAWER_LAYERS
      ? rawLayer
      : (fallback.drawerLayer ?? 0);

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

  const cutouts = sanitizeCutouts(obj.cutouts);

  return createDefaultBin({
    id,
    name: sanitizeSafeName(obj.name, `${gridX}×${gridY} Bin`, 64),
    gridX,
    gridY,
    cells: shapeInfo.cells,
    cutouts,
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
  return {
    mode: 'single',
    workflowStep: 'plan',
    cutoutStep: 'capture',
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
    layerCount: 1,
    activeLayer: 0,
    explodeLayers: false,
    baseplate: { ...DEFAULT_BASEPLATE_CONFIG },
    labelStyle: { ...DEFAULT_LABEL_STYLE },
    selectedBinId: '',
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
    cutoutBin: createDefaultBin({
      id: 'cutout-main',
      name: 'Custom Cutout Tray',
      gridX: 4,
      gridY: 2,
      heightPreset: 'half',
      customU: 4,
      useCustomU: true,
      stackable: true,
      notches: { north: false, south: false, east: false, west: false },
      color: FILAMENT_COLORS[1],
    }),
    partLibrary: [],
    editingDrawerBinId: null,
    calibrationMatSize: 'letter',
    matScaleFactor: 1.0,
    showGhostParts: true,
    bins: [],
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

  const mode: AppMode =
    obj.mode === 'multi' ? 'multi' : obj.mode === 'cutout' ? 'cutout' : 'single';
  const workflowStep: WorkflowStep =
    obj.workflowStep === 'configure' || obj.workflowStep === 'export' ? obj.workflowStep : 'plan';
  const cutoutStep: CutoutWorkflowStep =
    obj.cutoutStep === 'arrange' || obj.cutoutStep === 'preview' ? obj.cutoutStep : 'capture';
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
  const validMatSizes: readonly CalibrationMatSize[] = ['letter', 'a4', 'legal', 'tabloid', 'a3', 'a2'];
  const calibrationMatSize: CalibrationMatSize =
    typeof obj.calibrationMatSize === 'string' &&
    (validMatSizes as readonly string[]).includes(obj.calibrationMatSize)
      ? (obj.calibrationMatSize as CalibrationMatSize)
      : 'letter';
  const rawScale = Number(obj.matScaleFactor);
  const matScaleFactor =
    Number.isFinite(rawScale) && rawScale > 0
      ? Math.round(Math.max(0.85, Math.min(1.15, rawScale)) * 1000) / 1000
      : 1.0;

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
      : [];

  const maxBinLayer = bins.reduce((m, b) => Math.max(m, b.drawerLayer ?? 0), 0);
  const minLayers = Math.max(1, maxBinLayer + 1);
  const layerCount = clampInt(obj.layerCount, minLayers, MAX_DRAWER_LAYERS, minLayers);
  const rawActiveLayer = Number(obj.activeLayer);
  const activeLayer: DrawerLayer =
    Number.isInteger(rawActiveLayer) && rawActiveLayer >= 0 && rawActiveLayer < layerCount
      ? rawActiveLayer
      : 0;

  const selectedBinId =
    typeof obj.selectedBinId === 'string' && bins.some((b) => b.id === obj.selectedBinId)
      ? obj.selectedBinId
      : (bins[0]?.id ?? '');

  const editingDrawerBinId =
    typeof obj.editingDrawerBinId === 'string' && bins.some((b) => b.id === obj.editingDrawerBinId)
      ? obj.editingDrawerBinId
      : null;

  const cleanSingleBin = sanitizeBin(obj.singleBin, fallback.singleBin);
  const cleanCutoutBin = sanitizeBin(obj.cutoutBin, fallback.cutoutBin);
  const partLibrary = sanitizePartLibrary(obj.partLibrary);

  return {
    mode,
    workflowStep,
    cutoutStep,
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
    layerCount,
    activeLayer,
    explodeLayers: false,
    baseplate: sanitizeBaseplate(obj.baseplate),
    labelStyle: sanitizeLabelStyle(obj.labelStyle),
    selectedBinId,
    singleBin: cleanSingleBin,
    cutoutBin: cleanCutoutBin,
    editingDrawerBinId,
    partLibrary,
    calibrationMatSize,
    matScaleFactor,
    showGhostParts: typeof obj.showGhostParts === 'boolean' ? obj.showGhostParts : true,
    bins,
    showWireframe: Boolean(obj.showWireframe),
    showStackedPreview: Boolean(obj.showStackedPreview),
  };
}
