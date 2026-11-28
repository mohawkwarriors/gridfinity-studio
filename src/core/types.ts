export type AppMode = 'single' | 'multi';

export type HeightSystem = 'trycer' | 'standard';

export type HeightPreset = 'full' | 'half';

export type PreviewMode = 'selected' | 'drawer' | 'plates';

export type BedPresetId = 'small' | 'standard' | 'medium' | 'large';

export interface BedPreset {
  id: BedPresetId;
  label: string;
  widthMm: number;
  depthMm: number;
  examplePrinters: string;
}

export interface NotchSides {
  north: boolean; // +Y back wall
  south: boolean; // -Y front wall
  east: boolean;  // +X right wall
  west: boolean;  // -X left wall
}

export type CellCoord = [number, number];

export type DrawerDrawTool = 'paint' | 'rect';

export interface BinConfig {
  id: string;
  name: string;
  gridX: number;           // 1..7 Gridfinity units (bounding width)
  gridY: number;           // 1..7 Gridfinity units (bounding depth)
  /**
   * Optional occupied local grid cells `[cx, cy]` within `gridX × gridY`.
   * Omitted for standard rectangular bins; populated for L-shapes, T-shapes, U-shapes, etc.
   */
  cells?: CellCoord[];
  heightPreset: HeightPreset;
  customU: number;         // Used in standard U mode when customized (2..12)
  useCustomU: boolean;     // In standard mode, full=6U, half=3U unless custom
  stackable: boolean;      // Gridfinity stacking lip on top
  notches: NotchSides;     // Side finger-scoop cutouts (corners preserved)
  dividersX: number;       // 1..6 compartments along X (1 = no dividers)
  dividersY: number;       // 1..6 compartments along Y (1 = no dividers)
  floorScoop: boolean;     // Curved front (-Y) floor finger scoop
  floorScoopFull: boolean; // True = wall-to-wall touching both ends; false = organically tapered inset
  labelShelf: boolean;     // Back (+Y) overhanging label tab (auto-skips if north wall notched)
  labelShelfFull: boolean; // True = wall-to-wall touching both ends; false = centered organic tab
  quantity: number;        // Multi-bin mode quantity for plate/individual export
  color: string;           // Preview filament swatch color
  // Optional 2D drawer placement (in Gridfinity grid cells, 0-based)
  drawerX: number | null;
  drawerY: number | null;
}

export type DrawerUnit = 'mm' | 'in';

export type AutofillStrategy = 'balanced' | 'large' | 'compact';

export interface ProjectState {
  mode: AppMode;
  heightSystem: HeightSystem;
  previewMode: PreviewMode;
  bedPresetId: BedPresetId;
  selectedPlateIndex: number;
  drawerCols: number;
  drawerRows: number;
  drawerWidthMm: number;
  drawerDepthMm: number;
  drawerHeightMm: number | null;
  drawerUnit: DrawerUnit;
  drawTool: DrawerDrawTool;
  autofillStrategy: AutofillStrategy;
  selectedBinId: string;
  singleBin: BinConfig;
  bins: BinConfig[];
  showWireframe: boolean;
  showStackedPreview: boolean;
}

export interface TriangleMesh {
  /** Flat array of vertex coordinates [x0, y0, z0, x1, y1, z1, ...] in mm */
  positions: Float32Array;
  /** Flat array of triangle vertex indices [i0, i1, i2, ...] */
  indices: Uint32Array;
  /** Per-component solid ranges (for manifold validation of composite parts) */
  components?: Array<{
    name: string;
    indexStart: number;
    indexCount: number;
  }>;
}

export interface BinMetrics {
  outerX: number;
  outerY: number;
  bodyHeight: number;
  totalHeight: number;
  triangleCount: number;
  volumeCm3: number;
  estimatedGrams: number;
  labelShelfSuppressed: boolean;
}

export interface PlacedPlateItem {
  bin: BinConfig;
  instanceIndex: number;
  /** Bottom-left placement in mm on the print bed (0..bedW, 0..bedD) */
  x: number;
  y: number;
  width: number;
  depth: number;
  rotated: boolean;
}

export interface PackedPlate {
  plateIndex: number;
  bed: BedPreset;
  items: PlacedPlateItem[];
  utilization: number; // 0..1
}

export interface PackResult {
  plates: PackedPlate[];
  oversized: Array<{ bin: BinConfig; width: number; depth: number }>;
}
