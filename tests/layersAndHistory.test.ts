import { describe, expect, it } from 'vitest';
import { GF, MAX_DRAWER_LAYERS, createDefaultBin } from '../src/core/constants';
import { autofillDrawerGrid, optimizeDrawerLayout } from '../src/core/drawerOptimizer';
import {
  HistoryManager,
  applyHistorySnapshot,
  captureHistorySnapshot,
} from '../src/core/history';
import {
  computeBinDrawerZ,
  computeStackValidationIssues,
  createDrawerBinFromSingle,
  getCellSupportMap,
  isLayer2CellsValid,
  isLayerCellsValid,
} from '../src/core/layerUtils';
import { createInitialState, sanitizeProjectState } from '../src/core/stateSanitizer';

describe('2-Layer Stacked Drawer Planning & Undo/Redo History', () => {
  it('validates Layer 2 support strictly on stackable <=10U Layer 1 trays with uniform Z', () => {
    const l1Tall = createDefaultBin({
      id: 'l1-tall',
      gridX: 2,
      gridY: 2,
      useCustomU: true,
      customU: 12,
      stackable: true,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l1Half = createDefaultBin({
      id: 'l1-half',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half', // 3U: 21.0 + 4.4 = 25.4 mm
      stackable: true,
      drawerX: 2,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l1FlatHalf = createDefaultBin({
      id: 'l1-flat',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half',
      stackable: false,
      drawerX: 4,
      drawerY: 0,
      drawerLayer: 0,
    });

    const bins = [l1Tall, l1Half, l1FlatHalf];
    // Over stackable 3U tray -> valid with exact stackZ (25.4 - 4.3 = 21.1 mm)
    const validRes = isLayer2CellsValid(bins, 6, 4, [[2, 0], [3, 0], [2, 1], [3, 1]]);
    expect(validRes.valid).toBe(true);
    expect(validRes.stackZ).toBeCloseTo(GF.STANDARD_HALF_U * GF.UNIT_Z + GF.LIP_HEIGHT - GF.STACK_OVERLAP, 2);

    // Over 12U tray (>10U) -> blocked
    const tallRes = isLayer2CellsValid(bins, 6, 4, [[0, 0], [1, 0]]);
    expect(tallRes.valid).toBe(false);
    expect(tallRes.reason).toBe('unsupported');

    // Over non-stackable Half tray -> blocked
    const flatRes = isLayer2CellsValid(bins, 6, 4, [[4, 0]]);
    expect(flatRes.valid).toBe(false);

    // Over empty floor -> blocked
    const emptyRes = isLayer2CellsValid(bins, 6, 4, [[0, 3]]);
    expect(emptyRes.valid).toBe(false);
  });

  it('computes exact Layer 2 seated Z, exploded Z, and drawer height clearance warnings', () => {
    const l1 = createDefaultBin({
      id: 'l1',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half', // 3U -> 25.4 mm
      stackable: true,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l2 = createDefaultBin({
      id: 'l2',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half', // 3U -> 25.4 mm
      stackable: true,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 1,
    });
    const bins = [l1, l2];

    const seated = computeBinDrawerZ(l2, bins, 6, 4, 0, false);
    expect(seated.supported).toBe(true);
    expect(seated.z).toBeCloseTo(21.1, 2); // 21.1 + 25.4 = 46.5 mm (~6U)

    const exploded = computeBinDrawerZ(l2, bins, 6, 4, 2.0, true);
    expect(exploded.z).toBeCloseTo(21.1 + 2.0 + GF.EXPLODE_GAP_MM, 2);

    // Fits inside 47 mm drawer with skeleton baseplate, fails inside 42 mm drawer
    expect(computeStackValidationIssues(bins, 6, 4, 47, 0).length).toBe(0);
    const issues = computeStackValidationIssues(bins, 6, 4, 42, 0);
    expect(issues.some((i) => i.kind === 'too_tall')).toBe(true);

    // Orphaned L2 bin never produces NaN
    const orphanSeated = computeBinDrawerZ(l2, [l2], 6, 4, 0, false);
    expect(Number.isFinite(orphanSeated.z)).toBe(true);
    expect(orphanSeated.supported).toBe(false);
  });

  it('autofills and optimizes Layer 2 strictly within supported Layer 1 cells', () => {
    const l1Unstackable = createDefaultBin({
      id: 'l1-unstackable',
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: false,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l1Half = createDefaultBin({
      id: 'l1-half',
      gridX: 3,
      gridY: 2,
      heightPreset: 'half',
      stackable: true,
      drawerX: 2,
      drawerY: 0,
      drawerLayer: 0,
    });
    const sup = getCellSupportMap([l1Unstackable, l1Half], 6, 4);
    const supportZMap = new Map<string, number>();
    for (const [k, v] of sup) {
      if (v.canStack) supportZMap.set(k, v.stackZ);
    }

    const filled = autofillDrawerGrid([], 6, 4, {
      strategy: 'balanced',
      replaceExisting: true,
      maxBedUnits: 5,
      heightPreset: 'half',
      stackable: true,
      targetLayer: 1,
      supportZMap,
    });

    expect(filled.addedCount).toBeGreaterThan(0);
    expect(filled.filledCells).toBe(6); // Exact 3x2 supported region
    expect(filled.bins.every((b) => b.drawerLayer === 1 && (b.drawerX ?? 0) >= 2)).toBe(true);

    const opt = optimizeDrawerLayout(filled.bins, 6, 4, supportZMap);
    expect(opt.placedCount).toBe(filled.bins.length);
    expect(opt.unplacedCount).toBe(0);
  });

  it('supports multi-step Undo/Redo with text-typing coalescing', () => {
    const state = createInitialState();
    const b1 = createDefaultBin({ id: 'bin-test-1', drawerX: 0, drawerY: 0 });
    state.bins = [b1];
    state.selectedBinId = b1.id;
    const history = new HistoryManager<ReturnType<typeof captureHistorySnapshot>>(50);

    // 1. Coalesced typing burst ("M" -> "M3" -> "M3 ") collapses to 1 undo entry
    history.record(captureHistorySnapshot(state), 'Edit label', 'label:bin-test-1');
    state.bins[0].labelText = 'M';
    history.record(captureHistorySnapshot(state), 'Edit label', 'label:bin-test-1');
    state.bins[0].labelText = 'M3';
    expect(history.undoCount).toBe(1);

    // 2. Separate non-coalesced action
    history.record(captureHistorySnapshot(state), 'Enable baseplate');
    state.baseplate.enabled = true;
    expect(history.undoCount).toBe(2);

    // Undo baseplate
    const u1 = history.undo(captureHistorySnapshot(state));
    expect(u1).not.toBeNull();
    applyHistorySnapshot(state, u1!.snapshot);
    expect(state.baseplate.enabled).toBe(false);
    expect(state.bins[0].labelText).toBe('M3');

    // Undo whole typing burst in one step
    const u2 = history.undo(captureHistorySnapshot(state));
    expect(u2).not.toBeNull();
    applyHistorySnapshot(state, u2!.snapshot);
    expect(state.bins[0].labelText).toBe('');

    // Redo both steps cleanly
    const r1 = history.redo(captureHistorySnapshot(state));
    applyHistorySnapshot(state, r1!.snapshot);
    expect(state.bins[0].labelText).toBe('M3');
    const r2 = history.redo(captureHistorySnapshot(state));
    applyHistorySnapshot(state, r2!.snapshot);
    expect(state.baseplate.enabled).toBe(true);
  });

  it('sends a configured Single-Bin design into Multi-Bin drawer with full fidelity and auto-expands if oversized', () => {
    const customSingle = createDefaultBin({
      id: 'single-main',
      gridX: 3,
      gridY: 2,
      cells: [[0, 0], [1, 0], [2, 0], [0, 1]],
      useCustomU: true,
      customU: 5,
      stackable: false,
      notches: { north: false, south: true, east: false, west: false },
      dividersX: 2,
      dividersY: 1,
      floorScoop: true,
      floorScoopSides: { north: false, south: true, east: false, west: false },
      floorScoopFull: false,
      floorScoopRadius: 14,
      labelShelf: true,
      labelSide: 'east',
      labelText: 'M3 HEX',
      color: '#d8744e',
    });

    const existing = [
      createDefaultBin({
        id: 'existing-1',
        gridX: 2,
        gridY: 2,
        drawerX: 0,
        drawerY: 0,
        color: '#d8744e',
      }),
    ];

    const res = createDrawerBinFromSingle(customSingle, existing, 6, 4, 6 * GF.PITCH, 4 * GF.PITCH);
    expect(res.placed).toBe(true);
    expect(res.expandedDrawer).toBe(false);
    expect(res.bin.id).not.toBe(customSingle.id);
    expect(res.bin.drawerLayer).toBe(0);
    expect(res.bin.drawerX).not.toBeNull();
    expect(res.bin.drawerY).not.toBeNull();
    expect(res.bin.cells).toEqual(customSingle.cells);
    expect(res.bin.cells).not.toBe(customSingle.cells);
    expect(res.bin.useCustomU).toBe(true);
    expect(res.bin.customU).toBe(5);
    expect(res.bin.stackable).toBe(false);
    expect(res.bin.dividersX).toBe(2);
    expect(res.bin.floorScoop).toBe(true);
    expect(res.bin.floorScoopFull).toBe(false);
    expect(res.bin.floorScoopRadius).toBe(14);
    expect(res.bin.labelShelf).toBe(true);
    expect(res.bin.labelSide).toBe('east');
    expect(res.bin.labelText).toBe('M3 HEX');
    expect(res.bin.name).toBe('M3 HEX');
    // Color cycles away from colliding last existing bin color
    expect(res.bin.color).not.toBe('#d8744e');

    // Oversized single bin auto-expands the drawer to fit
    const wideSingle = createDefaultBin({ id: 'single-wide', gridX: 7, gridY: 2 });
    const expanded = createDrawerBinFromSingle(wideSingle, existing, 5, 4, 5 * GF.PITCH, 4 * GF.PITCH);
    expect(expanded.expandedDrawer).toBe(true);
    expect(expanded.nextCols).toBe(7);
    expect(expanded.nextRows).toBe(4);
    expect(expanded.nextWidthMm).toBeCloseTo(7 * GF.PITCH, 2);
    expect(expanded.placed).toBe(true);

    // Full drawer leaves new bin cleanly unplaced (drawerX/Y = null)
    const fullDrawerBin = createDefaultBin({ id: 'full-cover', gridX: 2, gridY: 2, drawerX: 0, drawerY: 0 });
    const unplaced = createDrawerBinFromSingle(
      createDefaultBin({ gridX: 2, gridY: 2 }),
      [fullDrawerBin],
      2,
      2,
      2 * GF.PITCH,
      2 * GF.PITCH,
    );
    expect(unplaced.placed).toBe(false);
    expect(unplaced.bin.drawerX).toBeNull();
    expect(unplaced.bin.drawerY).toBeNull();
  });

  it('defaults to 1 layer and supports dynamic multi-layer stacking (Layer 1 -> 2 -> 3) with Undo/Redo', () => {
    const initial = createInitialState();
    expect(initial.layerCount).toBe(1);
    expect(initial.activeLayer).toBe(0);

    // Sanitizing a saved project with bins on Layer 3 automatically expands layerCount to >= 3
    const sanitized = sanitizeProjectState({
      layerCount: 1,
      activeLayer: 2,
      bins: [
        { id: 'b1', gridX: 2, gridY: 2, heightPreset: 'half', stackable: true, drawerX: 0, drawerY: 0, drawerLayer: 0 },
        { id: 'b2', gridX: 2, gridY: 2, heightPreset: 'half', stackable: true, drawerX: 0, drawerY: 0, drawerLayer: 1 },
        { id: 'b3', gridX: 2, gridY: 2, heightPreset: 'half', stackable: true, drawerX: 0, drawerY: 0, drawerLayer: 2 },
      ],
    });
    expect(sanitized.layerCount).toBe(3);
    expect(sanitized.activeLayer).toBe(2);

    // Cumulative Z for 3 stacked 3U trays (each step = 25.4 - 4.3 = 21.1 mm)
    const l3 = sanitized.bins[2];
    const seatedL3 = computeBinDrawerZ(l3, sanitized.bins, 6, 4, 0, false);
    expect(seatedL3.supported).toBe(true);
    expect(seatedL3.z).toBeCloseTo(42.2, 2);

    // Layer 3 cell validation checks Layer 2 support
    const validL3 = isLayerCellsValid(sanitized.bins, 6, 4, [[0, 0], [1, 0]], 2, l3.id);
    expect(validL3.valid).toBe(true);
    expect(validL3.stackZ).toBeCloseTo(42.2, 2);
    const invalidL3 = isLayerCellsValid(sanitized.bins, 6, 4, [[4, 0]], 2);
    expect(invalidL3.valid).toBe(false);
    expect(invalidL3.reason).toBe('unsupported');

    // Layer cap is strictly 3 layers; higher persisted layer counts or Layer 4 bins are clamped cleanly
    expect(MAX_DRAWER_LAYERS).toBe(3);
    const clamped = sanitizeProjectState({
      layerCount: 5,
      activeLayer: 3,
      bins: [
        { id: 'b1', gridX: 2, gridY: 2, heightPreset: 'half', stackable: true, drawerX: 0, drawerY: 0, drawerLayer: 0 },
        { id: 'b4', gridX: 2, gridY: 2, heightPreset: 'half', stackable: true, drawerX: 2, drawerY: 0, drawerLayer: 3 },
      ],
    });
    expect(clamped.layerCount).toBe(3);
    expect(clamped.activeLayer).toBe(0);
    expect(clamped.bins.find((b) => b.id === 'b4')?.drawerLayer).toBe(0);

    // Undo/Redo preserves layerCount changes
    const history = new HistoryManager<ReturnType<typeof captureHistorySnapshot>>(20);
    const state = createInitialState();
    history.record(captureHistorySnapshot(state), 'Add Layer 2');
    state.layerCount = 2;
    state.activeLayer = 1;
    const undone = history.undo(captureHistorySnapshot(state));
    expect(undone).not.toBeNull();
    applyHistorySnapshot(state, undone!.snapshot);
    expect(state.layerCount).toBe(1);
    expect(state.activeLayer).toBe(0);
  });
});
