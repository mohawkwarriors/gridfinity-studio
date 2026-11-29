import { describe, expect, it } from 'vitest';
import { FILAMENT_COLORS, pickNextBinColor } from '../src/core/constants';
import { sanitizeProjectState } from '../src/core/stateSanitizer';

describe('Project State Sanitizer', () => {
  it('safely recovers defaults when given null, primitives, or empty objects', () => {
    const fromNull = sanitizeProjectState(null);
    expect(fromNull.mode).toBe('single');
    expect(fromNull.bedPresetId).toBe('medium');
    expect(fromNull.bins.length).toBeGreaterThan(0);

    const fromBroken = sanitizeProjectState({
      mode: 'unknown',
      heightSystem: 'weird',
      previewMode: 'broken',
      bedPresetId: 'nonexistent',
      drawerCols: -5,
      drawerRows: 999,
      selectedPlateIndex: Number.NaN,
      bins: [],
    });
    expect(fromBroken.mode).toBe('single');
    expect(fromBroken.heightSystem).toBe('trycer');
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
    expect(clean.labelStyle.align).toBe('center');
    expect(clean.labelStyle.fontSizeMm).toBe(7);
    expect(clean.labelStyle.embossHeightMm).toBe(0.5);
    expect(sanitizeProjectState({ labelStyle: { mode: 'recessed' } }).labelStyle.mode).toBe('recessed');
    expect(sanitizeProjectState({ labelStyle: { mode: 'embossed' } }).labelStyle.mode).toBe('flush');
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

  it('always assigns default orange to Single-Bin and cycles palette colors for Multi-Bin', () => {
    const clean = sanitizeProjectState({
      mode: 'single',
      singleBin: { gridX: 2, gridY: 2, color: '#54575c' },
      bins: [
        { id: 'b1', gridX: 2, gridY: 2, color: '#54575c' },
        { id: 'b2', gridX: 2, gridY: 1, color: '#54575c' },
        { id: 'b3', gridX: 1, gridY: 2, color: '#54575c' },
      ],
    });

    // Single mode always uses default orange (FILAMENT_COLORS[0])
    expect(clean.singleBin.color).toBe(FILAMENT_COLORS[0]);
    // Multi mode cycles through FILAMENT_COLORS automatically
    expect(clean.bins.map((b) => b.color)).toEqual([
      FILAMENT_COLORS[0],
      FILAMENT_COLORS[1],
      FILAMENT_COLORS[2],
    ]);

    // pickNextBinColor starts at orange and cycles smoothly past the last bin's color
    expect(pickNextBinColor([])).toBe(FILAMENT_COLORS[0]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[0] }])).toBe(FILAMENT_COLORS[1]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[0] }, { color: FILAMENT_COLORS[2] }])).toBe(FILAMENT_COLORS[3]);
    expect(pickNextBinColor([{ color: FILAMENT_COLORS[FILAMENT_COLORS.length - 1] }])).toBe(FILAMENT_COLORS[0]);
  });
});
