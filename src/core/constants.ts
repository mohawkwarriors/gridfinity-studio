import type {
  BaseplateConfig,
  BedPreset,
  BedPresetId,
  BinConfig,
  HeightSystem,
  LabelStyleConfig,
} from './types';

/** Official Gridfinity dimensional constants (millimeters) */
export const GF = {
  /** Grid pitch in X and Y */
  PITCH: 42.0,
  /** Total XY clearance per bin (0.25 mm per side) */
  CLEARANCE_XY: 0.5,
  /** Outer corner fillet radius of main bin body */
  OUTER_RADIUS: 3.75,
  /** Standard Gridfinity vertical unit (1U = 7 mm) */
  UNIT_Z: 7.0,

  /**
   * Standard Gridfinity foot profile (z from 0 to 4.75 mm)
   * Foot sits inside each 42x42 grid cell.
   */
  FOOT_Z0: 0.0,
  FOOT_Z1: 0.8,   // Bottom 45° chamfer (0.8 mm)
  FOOT_Z2: 2.6,   // Vertical section (1.8 mm)
  FOOT_Z3: 4.75,  // Upper 45° chamfer (2.15 mm) -> meets 41.5 mm outer cell width

  FOOT_INSET_BOTTOM: 2.95, // 41.5 - 2*2.95 = 35.6 mm
  FOOT_INSET_MID: 2.15,    // 41.5 - 2*2.15 = 37.2 mm
  FOOT_INSET_TOP: 0.0,     // 41.5 mm

  FOOT_RADIUS_BOTTOM: 0.8, // 3.75 - 2.95 = 0.8 mm
  FOOT_RADIUS_MID: 1.6,    // 3.75 - 2.15 = 1.6 mm
  FOOT_RADIUS_TOP: 3.75,

  /**
   * Standard Gridfinity skeleton baseplate socket profile (official 42 mm spec).
   * - Total height: 4.65 mm (0.70 lower 45° + 1.80 vertical + 2.15 upper 45°)
   * - Top opening: 42.00 mm (R 4.00) -> 0.25 mm/side clearance to 41.50 mm bin body & 0.10 mm Z bridge clearance
   * - Vertical wall: 37.70 mm (R 1.85) -> 0.25 mm/side clearance to 37.20 mm (R 1.60) bin foot
   * - Bottom opening: 36.30 mm (R 1.15) -> 0.35 mm/side clearance to 35.60 mm (R 0.80) bin foot bottom
   */
  BASEPLATE_HEIGHT: 4.65,
  BASEPLATE_LOWER_CHAMFER: 0.7,    // z = 0.00 -> 0.70 (opening 36.30 -> 37.70 mm, R 1.15 -> 1.85 mm)
  BASEPLATE_VERT_H: 1.8,           // z = 0.70 -> 2.50 (opening 37.70 mm, R 1.85 mm)
  BASEPLATE_UPPER_CHAMFER: 2.15,   // z = 2.50 -> 4.65 (opening 37.70 -> 42.00 mm, R 1.85 -> 4.00 mm)
  BASEPLATE_OUTER_RADIUS: 4.0,
  BASEPLATE_INNER_TOP_W: 42.0,
  BASEPLATE_INNER_MID_W: 37.7,
  BASEPLATE_INNER_BOT_W: 36.3,
  BASEPLATE_INNER_TOP_R: 4.0,
  BASEPLATE_INNER_MID_R: 1.85,
  BASEPLATE_INNER_BOT_R: 1.15,
  SPACER_MIN_MM: 1.5,
  SPACER_CLEARANCE_MM: 0.4,
  EXPLODE_GAP_MM: 28.0,

  /**
   * Stacking lip profile above body rim (z_body to z_body + 4.4 mm).
   * Designed for >= 0.25 mm/side radial clearance across the foot engagement zone
   * while preserving a 0.40 mm printable top flat and exact 4.3 mm stack overlap
   * so 2x Trycer half-height (35.4 + 35.4 - 4.3 = 66.5 mm) equals 1x full-height.
   */
  LIP_HEIGHT: 4.4,
  STACK_OVERLAP: 4.3,
  LIP_TOP_FLAT: 0.4,
  LIP_INNER_BEVEL_INSET: 1.9,
  LIP_INNER_BEVEL_Z: 2.5, // Matches mating foot vertical band (2.6 mm seated at +0.1 mm) for 0.25 mm/side clearance
  LIP_VERT_BOTTOM_Z: 0.7,
  LIP_SHELF_INSET: 2.6,
  LIP_SUPPORT_CHAMFER_Z: 1.0, // 45° underside from inset 2.6 back to wallT 1.6

  /** Wall and floor thickness */
  WALL_THICKNESS: 1.6,
  FLOOR_Z: 7.0, // 2.25 mm solid floor above the 4.75 mm foot bridge

  /** Trycer Full & Half Height system (MakerWorld #1259420) */
  TRYCER_FULL_TOTAL: 66.5, // body 62.1 + 4.4 lip = 66.5 mm
  TRYCER_HALF_TOTAL: 35.4, // body 31.0 + 4.4 lip = 35.4 mm

  /** Standard Gridfinity U presets */
  STANDARD_FULL_U: 6, // 42.0 mm body (+ 4.4 mm lip = 46.4 mm)
  STANDARD_HALF_U: 3, // 21.0 mm body (+ 4.4 mm lip = 25.4 mm)

  /** Interior options */
  DIVIDER_THICKNESS: 1.2,
  DIVIDER_TOP_CLEARANCE: 1.4, // Below z_body so stacked feet never collide
  LABEL_SHELF_DEPTH: 11.5,
  LABEL_SHELF_THICKNESS: 1.6,
  LABEL_FLUSH_INLAY_DEPTH: 0.6,
  LABEL_POCKET_DEPTH: 0.55,
  LABEL_FONT_SIZE_MM: 5.2,

  /** Print bed packing spacing between bins (mm) */
  PACK_MARGIN: 6.0,
  PACK_GAP: 5.0,
} as const;

export const DEFAULT_BASEPLATE_CONFIG: BaseplateConfig = {
  enabled: false,
  style: 'skeleton',
  includeSpacers: true,
  spacerAlignment: 'centered',
  includeInPlates: true,
};

export const DEFAULT_LABEL_STYLE: LabelStyleConfig = {
  mode: 'flush',
  embossHeightMm: 0.4,
};

export const BASEPLATE_PREVIEW_COLOR = '#cfc7ba';
export const SPACER_PREVIEW_COLOR = '#bdb3a3';

export const BED_PRESETS: Record<BedPresetId, BedPreset> = {
  small: {
    id: 'small',
    label: 'Small',
    widthMm: 180,
    depthMm: 180,
    examplePrinters: 'A1 mini, Prusa MINI',
  },
  standard: {
    id: 'standard',
    label: 'Standard',
    widthMm: 220,
    depthMm: 220,
    examplePrinters: 'Ender 3, MK4 / MK4S',
  },
  medium: {
    id: 'medium',
    label: 'Medium',
    widthMm: 256,
    depthMm: 256,
    examplePrinters: 'Bambu P1S, X1C, A1',
  },
  large: {
    id: 'large',
    label: 'Large',
    widthMm: 300,
    depthMm: 300,
    examplePrinters: 'Voron 2.4 300, K1 Max',
  },
};

export const BED_PRESET_LIST: BedPreset[] = [
  BED_PRESETS.small,
  BED_PRESETS.standard,
  BED_PRESETS.medium,
  BED_PRESETS.large,
];

export const FILAMENT_COLORS = [
  '#d8744e', // Rams Terracotta Orange (Default Single-Bin color)
  '#4f6f86', // Slate Ceramic Blue
  '#6c8468', // Studio Olive Sage
  '#c99746', // Warm Ochre
  '#54575c', // Matte Graphite
  '#9e5b47', // Kiln Rust
  '#4e7a78', // Mineral Teal
  '#8c7e6d', // Warm Travertine
];

/**
 * Cycles through FILAMENT_COLORS for Multi-Bin mode, starting at index 0 (orange)
 * and advancing smoothly past the most recently added bin's color.
 */
export function pickNextBinColor(existingBins: Array<Pick<BinConfig, 'color'>>): string {
  if (existingBins.length === 0) return FILAMENT_COLORS[0];
  const lastColor = (existingBins[existingBins.length - 1].color ?? '').toLowerCase();
  const lastIdx = FILAMENT_COLORS.findIndex((c) => c.toLowerCase() === lastColor);
  const nextIdx = lastIdx >= 0 ? (lastIdx + 1) % FILAMENT_COLORS.length : existingBins.length % FILAMENT_COLORS.length;
  return FILAMENT_COLORS[nextIdx];
}

export function getBaseplateFloorZ(_baseplate?: Pick<BaseplateConfig, 'enabled' | 'style'>): number {
  // Standard skeleton baseplates have open sockets so bins sit directly on the drawer floor (z = 0)
  return 0;
}

export function getBaseplateTotalHeight(_style: BaseplateConfig['style'] = 'skeleton'): number {
  return GF.BASEPLATE_HEIGHT;
}

export function computeBinHeights(
  bin: Pick<BinConfig, 'heightPreset' | 'useCustomU' | 'customU' | 'stackable'>,
  heightSystem: HeightSystem,
): { bodyHeight: number; totalHeight: number } {
  let bodyHeight: number;
  if (heightSystem === 'trycer') {
    const stackableTotal =
      bin.heightPreset === 'full' ? GF.TRYCER_FULL_TOTAL : GF.TRYCER_HALF_TOTAL;
    bodyHeight = stackableTotal - GF.LIP_HEIGHT;
  } else {
    const units = bin.useCustomU
      ? Math.max(2, Math.min(12, Math.round(bin.customU)))
      : bin.heightPreset === 'full'
        ? GF.STANDARD_FULL_U
        : GF.STANDARD_HALF_U;
    bodyHeight = units * GF.UNIT_Z;
  }
  const totalHeight = bin.stackable ? bodyHeight + GF.LIP_HEIGHT : bodyHeight;
  return {
    bodyHeight: Math.round(bodyHeight * 100) / 100,
    totalHeight: Math.round(totalHeight * 100) / 100,
  };
}

export function computeOuterFootprint(gridX: number, gridY: number): { outerX: number; outerY: number } {
  return {
    outerX: gridX * GF.PITCH - GF.CLEARANCE_XY,
    outerY: gridY * GF.PITCH - GF.CLEARANCE_XY,
  };
}

export function createDefaultBin(overrides: Partial<BinConfig> = {}): BinConfig {
  const id = overrides.id ?? `bin-${Math.random().toString(36).slice(2, 8)}`;
  const gridX = overrides.gridX ?? 2;
  const gridY = overrides.gridY ?? 2;
  const explicitSides = overrides.floorScoopSides;
  const hasExplicitSide = Boolean(
    explicitSides &&
    (explicitSides.north || explicitSides.south || explicitSides.east || explicitSides.west),
  );
  const floorScoop = overrides.floorScoop ?? hasExplicitSide;
  const floorScoopSides = explicitSides
    ? {
        north: Boolean(explicitSides.north),
        south: Boolean(explicitSides.south),
        east: Boolean(explicitSides.east),
        west: Boolean(explicitSides.west),
      }
    : floorScoop
      ? { north: false, south: true, east: false, west: false }
      : { north: false, south: false, east: false, west: false };
  return {
    id,
    name: overrides.name ?? `${gridX}×${gridY} Bin`,
    gridX,
    gridY,
    heightPreset: 'full',
    customU: 6,
    useCustomU: false,
    stackable: true,
    notches: { north: false, south: false, east: false, west: false },
    dividersX: 1,
    dividersY: 1,
    floorScoopFull: true,
    floorScoopRadius: 12,
    labelShelf: false,
    labelSide: 'auto',
    labelText: '',
    quantity: 1,
    color: FILAMENT_COLORS[0],
    drawerX: null,
    drawerY: null,
    drawerLayer: 0,
    ...overrides,
    floorScoop,
    floorScoopSides,
  };
}
