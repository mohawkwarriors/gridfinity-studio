import { describe, expect, it } from 'vitest';
import { FILAMENT_COLORS, pickNextBinColor } from '../src/core/constants';
import { sanitizeProjectState } from '../src/core/stateSanitizer';

describe('Project State Sanitizer', () => {
  it('safely recovers defaults when given null, primitives, or empty objects', () => {
    const fromNull = sanitizeProjectState(null);
    expect(fromNull.mode).toBe('single');
    expect(fromNull.bedPresetId).toBe('medium');
    expect(fromNull.bins.length).toBeGreaterThan(0);
    expect(fromNull.singleBin.labelShelf).toBe(false);
    expect(fromNull.singleBin.notches).toEqual({ north: false, south: false, east: false, west: false });
    for (const b of fromNull.bins) {
      expect(b.labelShelf).toBe(false);
      expect(b.notches).toEqual({ north: false, south: false, east: false, west: false });
    }

    const fromBroken = sanitizeProjectState({
      mode: 'unknown',
      heightSystem: 'trycer',
      previewMode: 'broken',
      bedPresetId: 'nonexistent',
      drawerCols: -5,
      drawerRows: 999,
      selectedPlateIndex: Number.NaN,
      bins: [],
    });
    expect(fromBroken.mode).toBe('single');
    expect('heightSystem' in fromBroken).toBe(false);
    expect(fromBroken.previewMode).toBe('drawer');
    expect(fromBroken.bedPresetId).toBe('medium');
    expect(fromBroken.drawerCols).toBe(1);
    expect(fromBroken.drawerRows).toBe(20);
    expect(fromBroken.drawerUnit).toBe('mm');
    expect(fromBroken.autofillStrategy).toBe('balanced');
    expect(fromBroken.selectedPlateIndex).toBe(0);
    expect(fromBroken.bins.length).toBeGreaterThan(0);
  });

  it('clamps out-of-range bin fields, deduplicates IDs, and migrates legacy terracotta swatch', () => {
    const clean = sanitizeProjectState({
      mode: 'multi',
      bedPresetId: 'large',
      selectedBinId: 'missing-id',
      singleBin: {
        gridX: 99,
        gridY: 0,
        customU: 50,
        dividersX: -2,
        dividersY: 99,
        quantity: 0,
        color: '#d95d39',
        notches: null,
      },
      bins: [
        { id: 'dup', gridX: 2, gridY: 2, color: '#D95D39', drawerX: 0, drawerY: null },
        { id: 'dup', gridX: 3, gridY: 1, color: 'not-a-hex', quantity: 50, notches: { north: 1, south: 0 } },
      ],
    });

    expect(clean.mode).toBe('multi');
    expect(clean.bedPresetId).toBe('large');
    expect(clean.singleBin.gridX).toBe(7);
    expect(clean.singleBin.gridY).toBe(1);
    expect(clean.singleBin.customU).toBe(12);
    expect(clean.singleBin.dividersX).toBe(1);
    expect(clean.singleBin.dividersY).toBe(6);
    expect(clean.singleBin.quantity).toBe(1);
    expect(clean.singleBin.color).toBe(FILAMENT_COLORS[0]);
    expect(clean.singleBin.notches).toEqual({ north: false, south: false, east: false, west: false });

    expect(clean.bins).toHaveLength(2);
    expect(clean.bins[0].id).not.toBe(clean.bins[1].id);
    expect(clean.bins[0].color).toBe(FILAMENT_COLORS[0]);
    expect(clean.bins[0].drawerX).toBeNull();
    expect(clean.bins[0].drawerY).toBeNull();
    expect(clean.bins[1].color).toBe(FILAMENT_COLORS[1]);
    expect(clean.bins[1].quantity).toBe(20);
    expect(clean.bins[1].notches).toEqual({ north: true, south: false, east: false, west: false });
    expect(clean.selectedBinId).toBe(clean.bins[0].id);
  });

  it('rejects CSS/XSS metacharacters in bin.id and clamps v2 baseplate, layer, and label fields', () => {
    const clean = sanitizeProjectState({
      mode: 'multi',
      workflowStep: 'bogus',
      activeLayer: 99,
      baseplate: { enabled: 1, style: 'unknown', includeSpacers: false, spacerAlignment: 'weird' },
      labelStyle: { mode: 'bad', align: 'right', fontSizeMm: 99, embossHeightMm: 5.0 },
      bins: [
        {
          id: '"><img src=x onerror=alert(1)>',
          gridX: 2,
          gridY: 2,
          drawerLayer: 7,
          labelText: '  M3\tBOLTS\n\u0007  ',
        },
      ],
    });

    expect(clean.workflowStep).toBe('plan');
    expect(clean.activeLayer).toBe(0);
    expect(clean.baseplate.enabled).toBe(true);
    expect(clean.baseplate.style).toBe('skeleton');
    expect(clean.baseplate.includeSpacers).toBe(false);
    expect(clean.baseplate.spacerAlignment).toBe('centered');
    expect(clean.labelStyle.mode).toBe('flush');
    expect(clean.labelStyle.embossHeightMm).toBe(0.5);
    expect(sanitizeProjectState({ labelStyle: { mode: 'recessed', embossHeightMm: 0.4 } }).labelStyle).toEqual({
      mode: 'recessed',
      embossHeightMm: 0.4,
    });
    expect(sanitizeProjectState({ labelStyle: { mode: 'embossed' } }).labelStyle.mode).toBe('flush');
    expect(sanitizeProjectState({ labelStyle: { mode: 'flat' } }).labelStyle.mode).toBe('flush');
    expect(clean.bins[0].id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(clean.bins[0].drawerLayer).toBe(0);
    expect(clean.bins[0].labelText).toBe('M3 BOLTS');
  });

  it('strips side notches from 1x1 bins and 1-unit-wide walls during sanitization', () => {
    const clean = sanitizeProjectState({
      mode: 'multi',
      singleBin: {
        gridX: 1,
        gridY: 1,
        notches: { north: true, south: true, east: true, west: true },
      },
      bins: [
        {
          id: 'b-1x1',
          gridX: 1,
          gridY: 1,
          notches: { north: true, south: true, east: true, west: true },
        },
        {
          id: 'b-4x1',
          gridX: 4,
          gridY: 1,
          notches: { north: true, south: true, east: true, west: true },
        },
        {
          id: 'b-1x3',
          gridX: 1,
          gridY: 3,
          notches: { north: true, south: true, east: true, west: true },
        },
      ],
    });

    expect(clean.singleBin.notches).toEqual({ north: false, south: false, east: false, west: false });
    expect(clean.bins[0].notches).toEqual({ north: false, south: false, east: false, west: false });
    expect(clean.bins[1].notches).toEqual({ north: true, south: true, east: false, west: false });
    expect(clean.bins[2].notches).toEqual({ north: false, south: false, east: true, west: true });
  });

  it('preserves valid saved filament hex colors while falling back to cycled palette for missing/invalid colors', () => {
    const clean = sanitizeProjectState({
      mode: 'single',
      singleBin: { gridX: 2, gridY: 2, color: '#54575c' },
      bins: [
        { id: 'b1', gridX: 2, gridY: 2, color: '#54575c' },
        { id: 'b2', gridX: 2, gridY: 1, color: 'not-a-color' },
        { id: 'b3', gridX: 1, gridY: 2 },
      ],
    });

    expect(clean.singleBin.color).toBe('#54575c');
    expect(clean.bins.map((b) => b.color)).toEqual([
      '#54575c',
      FILAMENT_COLORS[1],
      FILAMENT_COLORS[2],
    ]);

    // pickNextBinColor starts at orange and cycles smoothly past the last bin's color
    expect(pickNextBinColor([])).toBe(FILAMENT_COLORS[0]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[0] }])).toBe(FILAMENT_COLORS[1]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[0] }, { color: FILAMENT_COLORS[2] }])).toBe(FILAMENT_COLORS[3]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[FILAMENT_COLORS.length - 1] }])).toBe(FILAMENT_COLORS[0]);
  });

  it('unplaces out-of-bounds drawer coordinates and strips invalid labelSegmentKey values during sanitization', () => {
    const clean = sanitizeProjectState({
      mode: 'multi',
      drawerWidthMm: 168, // 4 cols
      drawerDepthMm: 126, // 3 rows
      bins: [
        {
          id: 'oob-bin',
          gridX: 2,
          gridY: 2,
          drawerX: 10,
          drawerY: 10,
          labelSegmentKey: 'north:9,9-12,9',
        },
        {
          id: 'valid-bin',
          gridX: 2,
          gridY: 2,
          drawerX: 1,
          drawerY: 1,
          labelSegmentKey: 'north:2,2-0,2',
        },
      ],
    });

    expect(clean.bins[0].drawerX).toBeNull();
    expect(clean.bins[0].drawerY).toBeNull();
    expect(clean.bins[0].labelSegmentKey).toBeUndefined();
    expect(clean.bins[1].drawerX).toBe(1);
    expect(clean.bins[1].drawerY).toBe(1);
    expect(clean.bins[1].labelSegmentKey).toBe('north:2,2-0,2');
  });

  it('migrates legacy floorScoop boolean to south wall and normalizes explicit floorScoopSides', () => {
    const clean = sanitizeProjectState({
      mode: 'multi',
      singleBin: { gridX: 2, gridY: 2, floorScoop: true },
      bins: [
        {
          id: 'scoop-ew',
          gridX: 2,
          gridY: 2,
          floorScoop: true,
          floorScoopSides: { north: false, south: false, east: true, west: true },
        },
        {
          id: 'scoop-empty',
          gridX: 2,
          gridY: 2,
          floorScoop: true,
          floorScoopSides: { north: false, south: false, east: false, west: false },
        },
      ],
    });

    expect(clean.singleBin.floorScoop).toBe(true);
    expect(clean.singleBin.floorScoopSides).toEqual({ north: false, south: true, east: false, west: false });
    expect(clean.bins[0].floorScoop).toBe(true);
    expect(clean.bins[0].floorScoopSides).toEqual({ north: false, south: false, east: true, west: true });
    expect(clean.bins[1].floorScoop).toBe(false);
    expect(clean.bins[1].floorScoopSides).toEqual({ north: false, south: false, east: false, west: false });
  });
});
