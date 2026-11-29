import { describe, expect, it } from 'vitest';
import { BED_PRESETS, createDefaultBin } from '../src/core/constants';
import {
  autofillDrawerGrid,
  computeDrawerFit,
  computeMaxBedUnits,
  mmToUnit,
  optimizeDrawerLayout,
  unitToMm,
} from '../src/core/drawerOptimizer';
import { packBinsOntoPlates } from '../src/core/platePacker';

describe('Drawer Dimensions, Autofill & Layout Optimizer', () => {
  it('computes exact Gridfinity grid counts, slack, and height clearances from mm and inches', () => {
    const fitMm = computeDrawerFit(400, 300, 50, true);
    expect(fitMm.cols).toBe(9);
    expect(fitMm.rows).toBe(7);
    expect(fitMm.gridWidthMm).toBe(378);
    expect(fitMm.gridDepthMm).toBe(294);
    expect(fitMm.slackWidthMm).toBeCloseTo(22, 1);
    expect(fitMm.slackDepthMm).toBeCloseTo(6, 1);
    expect(fitMm.fitsTrycerFull).toBe(false);
    expect(fitMm.fitsTrycerHalf).toBe(true);
    expect(fitMm.recommendedPreset).toBe('half');
    expect(fitMm.maxStandardU).toBe(6); // (50 - 4.4) / 7 = 6.51 -> 6U

    const wInMm = unitToMm(16, 'in');
    const dInMm = unitToMm(12, 'in');
    const fitIn = computeDrawerFit(wInMm, dInMm, 70, true);
    expect(fitIn.cols).toBe(9);
    expect(fitIn.rows).toBe(7);
    expect(fitIn.fitsTrycerFull).toBe(true);
    expect(mmToUnit(254, 'in')).toBeCloseTo(10, 2);
  });

  it('caps autofilled bin sizes to fit each of the four standard print beds', () => {
    expect(computeMaxBedUnits(BED_PRESETS.small)).toBe(4);
    expect(computeMaxBedUnits(BED_PRESETS.standard)).toBe(4);
    expect(computeMaxBedUnits(BED_PRESETS.medium)).toBe(5);
    expect(computeMaxBedUnits(BED_PRESETS.large)).toBe(6);

    // Every autofilled bin on a large 11x8 drawer must fit onto a Small 180x180 bed with zero oversized bins
    const res = autofillDrawerGrid([], 11, 8, {
      strategy: 'large',
      replaceExisting: true,
      maxBedUnits: computeMaxBedUnits(BED_PRESETS.small),
      heightPreset: 'half',
      heightSystem: 'trycer',
      stackable: true,
    });
    expect(res.filledCells).toBe(88);
    const pack = packBinsOntoPlates(res.bins, BED_PRESETS.small);
    expect(pack.oversized).toHaveLength(0);
  });

  it('achieves 100% non-overlapping coverage across balanced, large, and compact strategies', () => {
    const strategies = ['balanced', 'large', 'compact'] as const;
    for (const strategy of strategies) {
      const cols = 7;
      const rows = 5;
      const res = autofillDrawerGrid([], cols, rows, {
        strategy,
        replaceExisting: true,
        maxBedUnits: 5,
        heightPreset: 'full',
        heightSystem: 'trycer',
        stackable: true,
      });

      expect(res.filledCells, `${strategy} 100% coverage`).toBe(cols * rows);

      // Verify zero overlaps and exact cell coverage
      const occ = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
      for (const b of res.bins) {
        expect(b.drawerX).not.toBeNull();
        expect(b.drawerY).not.toBeNull();
        for (let dy = 0; dy < b.gridY; dy++) {
          for (let dx = 0; dx < b.gridX; dx++) {
            const x = b.drawerX! + dx;
            const y = b.drawerY! + dy;
            expect(x).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThan(cols);
            expect(y).toBeGreaterThanOrEqual(0);
            expect(y).toBeLessThan(rows);
            expect(occ[y][x], `${strategy} overlap at ${x},${y}`).toBe(false);
            occ[y][x] = true;
          }
        }
      }
    }

    // Large strategy should produce strictly fewer bins than compact strategy on the same drawer
    const largeRes = autofillDrawerGrid([], 8, 6, {
      strategy: 'large',
      replaceExisting: true,
      maxBedUnits: 5,
      heightPreset: 'full',
      heightSystem: 'trycer',
      stackable: true,
    });
    const compactRes = autofillDrawerGrid([], 8, 6, {
      strategy: 'compact',
      replaceExisting: true,
      maxBedUnits: 5,
      heightPreset: 'full',
      heightSystem: 'trycer',
      stackable: true,
    });
    expect(largeRes.bins.length).toBeLessThan(compactRes.bins.length);
  });

  it('preserves existing bins when filling empty space and avoids 1-wide slivers on 5-wide drawers', () => {
    const existing = [
      createDefaultBin({ id: 'keep-1', gridX: 2, gridY: 2, drawerX: 0, drawerY: 0 }),
    ];
    const filled = autofillDrawerGrid(existing, 5, 4, {
      strategy: 'balanced',
      replaceExisting: false,
      maxBedUnits: 5,
      heightPreset: 'half',
      heightSystem: 'trycer',
      stackable: true,
    });

    expect(filled.filledCells).toBe(20);
    expect(filled.bins[0]).toMatchObject({ id: 'keep-1', gridX: 2, gridY: 2, drawerX: 0, drawerY: 0 });
    // Remainder-aware balanced fill on a 5x4 drawer with a 2x2 placed at (0,0) leaves a 3x2 + 5x2 open area -> zero 1x1 bins needed!
    const tinyBins = filled.bins.filter((b) => b.gridX === 1 && b.gridY === 1);
    expect(tinyBins).toHaveLength(0);
  });

  it('optimizes fragmented & unplaced bins tightly with 90° rotation when helpful', () => {
    // 4x3 drawer with 3 bins including an unplaced 1x4 bin that only fits when rotated to 4x1
    const bins = [
      createDefaultBin({ id: 'b1', gridX: 2, gridY: 2, drawerX: 1, drawerY: 1 }),
      createDefaultBin({ id: 'b2', gridX: 2, gridY: 2, drawerX: null, drawerY: null }),
      createDefaultBin({
        id: 'b3',
        gridX: 1,
        gridY: 4,
        notches: { north: false, south: false, east: true, west: true },
        drawerX: null,
        drawerY: null,
      }),
    ];

    const opt = optimizeDrawerLayout(bins, 4, 3);
    expect(opt.placedCount).toBe(3);
    expect(opt.unplacedCount).toBe(0);
    expect(opt.filledCells).toBe(12);

    const rotatedBin = opt.bins.find((b) => b.id === 'b3')!;
    expect(rotatedBin.gridX).toBe(4);
    expect(rotatedBin.gridY).toBe(1);
    // East/West notches rotated 90° CW become South/North notches on the long walls!
    expect(rotatedBin.notches).toEqual({ north: true, south: true, east: false, west: false });
  });

  it('rotates labelSide & labelSegmentKey and preserves custom user names when optimizeDrawerLayout rotates a bin', () => {
    const bins = [
      createDefaultBin({ id: 'b1', gridX: 2, gridY: 2, drawerX: 0, drawerY: 0 }),
      createDefaultBin({ id: 'b2', gridX: 2, gridY: 2, drawerX: 2, drawerY: 0 }),
      createDefaultBin({
        id: 'b3',
        name: 'My Favorite Wrenches',
        gridX: 1,
        gridY: 4,
        labelSide: 'east',
        labelSegmentKey: 'east:1,0-1,4',
        drawerX: null,
        drawerY: null,
      }),
    ];
    const opt = optimizeDrawerLayout(bins, 4, 3);
    const rotated = opt.bins.find((b) => b.id === 'b3')!;
    expect(rotated.gridX).toBe(4);
    expect(rotated.gridY).toBe(1);
    expect(rotated.name).toBe('My Favorite Wrenches');
    expect(rotated.labelSide).toBe('south');
    expect(rotated.labelSegmentKey).toBe('south:0,0-4,0');
  });

  it('never overlaps an existing Layer 2 bin during autofill even if one of its cells is unsupported', () => {
    // Support map covers x=0..3, y=0..1 EXCEPT (0,0) (e.g., Layer 1 bin underneath became Full height)
    const supportZMap = new Map<string, number>();
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 4; x++) {
        if (x === 0 && y === 0) continue;
        supportZMap.set(`${x},${y}`, 31.1);
      }
    }
    const existingL2 = [
      createDefaultBin({
        id: 'l2-existing',
        gridX: 2,
        gridY: 1,
        drawerX: 0,
        drawerY: 0,
        drawerLayer: 1,
        heightPreset: 'half',
      }),
    ];

    const res = autofillDrawerGrid(existingL2, 4, 2, {
      strategy: 'balanced',
      replaceExisting: false,
      maxBedUnits: 4,
      heightPreset: 'half',
      heightSystem: 'trycer',
      stackable: true,
      targetLayer: 1,
      supportZMap,
    });

    // Cell (1,0) is occupied by existingL2 — NO newly added bin may overlap (1,0)!
    const newBins = res.bins.filter((b) => b.id !== 'l2-existing');
    for (const nb of newBins) {
      for (let dy = 0; dy < nb.gridY; dy++) {
        for (let dx = 0; dx < nb.gridX; dx++) {
          const cx = nb.drawerX! + dx;
          const cy = nb.drawerY! + dy;
          expect(!(cx === 1 && cy === 0), 'must not overlap existing Layer 2 bin at (1,0)').toBe(true);
        }
      }
    }
  });
});
