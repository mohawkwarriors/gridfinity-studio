import { describe, expect, it } from 'vitest';
import { FILAMENT_COLORS } from '../src/core/constants';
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
});
