import { describe, expect, it } from 'vitest';
import { GF, createDefaultBin } from '../src/core/constants';
import { autofillDrawerGrid, optimizeDrawerLayout } from '../src/core/drawerOptimizer';
import {
  HistoryManager,
  applyHistorySnapshot,
  captureHistorySnapshot,
} from '../src/core/history';
import {
  computeBinDrawerZ,
  computeStackValidationIssues,
  getCellSupportMap,
  isLayer2CellsValid,
} from '../src/core/layerUtils';
import { createInitialState } from '../src/core/stateSanitizer';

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
    const history = new HistoryManager<ReturnType<typeof captureHistorySnapshot>>(50);

    // 1. Coalesced typing burst ("M" -> "M3" -> "M3 ") collapses to 1 undo entry
    history.record(captureHistorySnapshot(state), 'Edit label', 'label:bin-starter-1');
    state.bins[0].labelText = 'M';
    history.record(captureHistorySnapshot(state), 'Edit label', 'label:bin-starter-1');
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
});
