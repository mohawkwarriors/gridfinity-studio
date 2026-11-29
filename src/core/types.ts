export type AppMode = 'single' | 'multi';

export type WorkflowStep = 'plan' | 'configure' | 'export';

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

export type DrawerLayer = 0 | 1;

export type BaseplateStyle = 'skeleton';

export type SpacerAlignment = 'centered' | 'corner';

export interface BaseplateConfig {
  enabled: boolean;
  style: BaseplateStyle;
  includeSpacers: boolean;
  spacerAlignment: SpacerAlignment;
  includeInPlates: boolean;
}

export type LabelWall = 'north' | 'south' | 'east' | 'west';

export type LabelSide = 'auto' | LabelWall;

export type LabelMode = 'flush' | 'recessed' | 'flat';

export type LabelAlign = 'center' | 'left';

export interface LabelStyleConfig {
  mode: LabelMode;
  align: LabelAlign;
  fontSizeMm: number;      // 4.0..7.0 mm nominal cap height
  embossHeightMm: number;  // 0.3..0.5 mm tactile relief height inside recessed pocket
  shelfFull: boolean;      // Uniform shelf span (wall-to-wall vs centered tab)
  /** Split flush 3D labels into a contrasting AMS filament slot in Bambu Studio .3mf exports */
  amsMultiColor: boolean;
  /** Preferred AMS filament hex color for flush label text (e.g. #FFFFFF or #1E2024) */
  amsLabelColor: string;
}

export interface BaseplateTileSpec {
  id: string;
  label: string;
  originCol: number;
  originRow: number;
  cols: number;
  rows: number;
  widthMm: number;
  depthMm: number;
  outerNorth: boolean;
  outerSouth: boolean;
  outerEast: boolean;
  outerWest: boolean;
}

export type SpacerEdge = 'west' | 'east' | 'north' | 'south';

export interface SpacerStripSpec {
  id: string;
  label: string;
  edge: SpacerEdge;
  segmentIndex: number;
  segmentCount: number;
  widthMm: number;   // X extent in drawer coordinates
  depthMm: number;   // Y extent in drawer coordinates
  heightMm: number;  // Z height matching baseplate
  /** World XY center in drawer coordinates (where grid spans [0..cols*42, 0..rows*42]) */
  drawerCenterX: number;
  drawerCenterY: number;
}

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
  floorScoop: boolean;       // Curved front (-Y) circular quarter-fillet floor scoop
  floorScoopFull: boolean;   // True = wall-to-wall touching both ends; false = organically tapered inset
  floorScoopRadius: number;  // Circular fillet radius in mm (4..18, default 12; auto-clamped to bin height/notch)
  labelShelf: boolean;     // Overhanging label tab (auto-skips if target wall is notched)
  labelShelfFull: boolean; // True = wall-to-wall touching both ends; false = centered organic tab
  labelSide: LabelSide;    // 'auto' (short side) or explicit 'north' | 'south' | 'east' | 'west'
  labelText: string;       // Optional uniform bin label text (3D embossed + 1:1 printable SVG sheet)
  quantity: number;        // Multi-bin mode quantity for plate/individual export
  color: string;           // Preview filament swatch color
  // Optional 2D drawer placement (in Gridfinity grid cells, 0-based)
  drawerX: number | null;
  drawerY: number | null;
  drawerLayer: DrawerLayer; // 0 = Bottom layer, 1 = Top stacked layer
}

export type DrawerUnit = 'mm' | 'in';

export type AutofillStrategy = 'balanced' | 'large' | 'compact';

export interface ProjectState {
  mode: AppMode;
  workflowStep: WorkflowStep;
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
  autofillStrategy: AutofillStrategy;
  activeLayer: DrawerLayer;
  explodeLayers: boolean;
  baseplate: BaseplateConfig;
  labelStyle: LabelStyleConfig;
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

export type ProjectPartKind = 'bin' | 'baseplate' | 'spacer';

export interface PlacedProjectItem {
  kind: ProjectPartKind;
  id: string;
  label: string;
  color: string;
  instanceIndex: number;
  bin?: BinConfig;
  tile?: BaseplateTileSpec;
  spacer?: SpacerStripSpec;
  x: number;
  y: number;
  width: number;
  depth: number;
  rotated: boolean;
}

export interface PackedProjectPlate {
  plateIndex: number;
  bed: BedPreset;
  items: PlacedProjectItem[];
  utilization: number;
}

export interface ProjectPackResult {
  plates: PackedProjectPlate[];
  oversized: Array<{ kind: ProjectPartKind; label: string; width: number; depth: number }>;
}
