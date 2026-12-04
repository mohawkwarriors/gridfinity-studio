export type AppMode = 'single' | 'cutout' | 'multi';

export type WorkflowStep = 'plan' | 'configure' | 'export';

export type CutoutWorkflowStep = 'capture' | 'arrange' | 'preview';

export type CalibrationMatSize = 'letter' | 'a4' | 'legal' | 'tabloid' | 'a3' | 'a2';

export type Point2D = [number, number];

export interface FingerNotchSpec {
  id: string;
  /** Position in part-local mm coordinates (centered on part origin) */
  x: number;
  y: number;
  /** Circular recess radius in mm (6..18, default 10) */
  radiusMm: number;
}

/** Reserved schema stub for Milestone 2 stepped multi-depth sub-pockets */
export interface CutoutSubPocket {
  id: string;
  polygon: Point2D[];
  depthMm: number;
}

export interface TracedPart {
  id: string;
  name: string;
  /** Simplified CCW outer contour in mm, centered at bounding-box midpoint */
  polygon: Point2D[];
  widthMm: number;
  depthMm: number;
  /** Auto-measured from multi-view Visual Hull (or user-entered for 1-photo / SVG) */
  heightMm: number;
  sourceKind: 'multiview' | 'single-photo' | 'svg';
  viewCount?: number;
  rmsErrorMm?: number;
}

export interface CutoutPocket {
  id: string;
  partId: string;
  name: string;
  /** Self-contained CCW outer contour snapshot in part-local mm */
  polygon: Point2D[];
  /** Physical part height/thickness in mm (for protrusion display & ghost preview) */
  partHeightMm: number;
  /** Placement center in bin-centered mm coordinates */
  x: number;
  y: number;
  /** Rotation in degrees CCW */
  rotationDeg: number;
  mirrored: boolean;
  /** Outward XY clearance in mm (0.2..3.0, default 0.8) */
  clearanceMm: number;
  /** Pocket depth measured downward from top deck zDeck (3..80, clamped above GF.FLOOR_Z) */
  depthMm: number;
  /** Top 45° lead-in chamfer width in mm (0..2.0, default 1.0) */
  chamferMm: number;
  /** Finger/thumb grab recesses in part-local mm */
  fingerNotches: FingerNotchSpec[];
  /** Optional Milestone 2 stepped sub-pockets */
  subPockets?: CutoutSubPocket[];
}

export interface CutoutFitIssue {
  pocketId: string;
  kind: 'out_of_bounds' | 'thin_wall' | 'pocket_overlap' | 'depth_clamped';
  severity: 'error' | 'warning';
  message: string;
  /** Optional clearance gap in mm for display */
  clearanceMm?: number;
}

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

export type DrawerLayer = number;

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

export type LabelMode = 'flush' | 'recessed';

export interface LabelStyleConfig {
  mode: LabelMode;
  embossHeightMm: number;  // 0.3..0.5 mm tactile relief height inside recessed pocket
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
  /**
   * Optional custom-fitted tool cutout pockets carved into a solid top deck at zDeck = bodyHeight.
   * When populated (length > 0), dividers, floor scoops, side notches, and label shelves are suppressed.
   */
  cutouts?: CutoutPocket[];
  heightPreset: HeightPreset;
  customU: number;         // Custom Gridfinity 7mm U height (2..12)
  useCustomU: boolean;     // When false, full=6U and half=3U; when true, uses customU
  stackable: boolean;      // Gridfinity stacking lip on top
  notches: NotchSides;     // Side finger-scoop cutouts (corners preserved)
  dividersX: number;       // 1..6 compartments along X (1 = no dividers)
  dividersY: number;       // 1..6 compartments along Y (1 = no dividers)
  floorScoop: boolean;       // Curved circular quarter-fillet floor scoop enabled
  floorScoopSides: NotchSides; // Which cardinal walls have a floor scoop
  floorScoopFull: boolean;   // True = wall-to-wall touching both ends; false = organically tapered inset
  floorScoopRadius: number;  // Circular fillet radius in mm (4..18, default 12; auto-clamped to bin height/notch)
  labelShelf: boolean;     // Overhanging full-width label tab (auto-skips if target wall is notched)
  labelSide: LabelSide;       // 'auto' (short side) or explicit 'north' | 'south' | 'east' | 'west'
  /** Optional specific exterior straight-run key (e.g. "east:3,1-3,2") for complex polyomino shapes */
  labelSegmentKey?: string;
  labelText: string;          // Optional uniform bin label text (3D flush/recessed + 1:1 printable SVG sheet)
  quantity: number;        // Multi-bin mode quantity for plate/individual export
  color: string;           // Preview filament swatch color
  // Optional 2D drawer placement (in Gridfinity grid cells, 0-based)
  drawerX: number | null;
  drawerY: number | null;
  drawerLayer: DrawerLayer; // 0-based stacked drawer layer (0 = Layer 1, 1 = Layer 2, ...)
}

export type DrawerUnit = 'mm' | 'in';

export type AutofillStrategy = 'balanced' | 'large' | 'compact';

export interface ProjectState {
  mode: AppMode;
  workflowStep: WorkflowStep;
  cutoutStep: CutoutWorkflowStep;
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
  layerCount: number;
  activeLayer: DrawerLayer;
  explodeLayers: boolean;
  baseplate: BaseplateConfig;
  labelStyle: LabelStyleConfig;
  selectedBinId: string;
  singleBin: BinConfig;
  cutoutBin: BinConfig;
  editingDrawerBinId: string | null;
  partLibrary: TracedPart[];
  calibrationMatSize: CalibrationMatSize;
  matScaleFactor: number;
  showGhostParts: boolean;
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
