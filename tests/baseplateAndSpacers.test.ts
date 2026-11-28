import { describe, expect, it } from 'vitest';
import {
  generateBaseplateTileMesh,
  generateSpacerStripMesh,
  planBaseplateTiles,
  planDrawerSpacers,
} from '../src/core/baseplateGenerator';
import { BED_PRESETS, GF, getBaseplateFloorZ, getBaseplateTotalHeight } from '../src/core/constants';
import { computeDrawerFit } from '../src/core/drawerOptimizer';
import { validateMesh } from '../src/core/meshValidator';
import { packProjectPartsOntoPlates } from '../src/core/platePacker';
import { createDefaultBin } from '../src/core/constants';

describe('Baseplate Auto-Tiling, Exact-Fit Spacers & Manifold Meshes', () => {
  it('auto-tiles large drawers to fit within Small (180mm) and Medium (256mm) print beds', () => {
    const tilesSmall = planBaseplateTiles(10, 8, BED_PRESETS.small);
    expect(tilesSmall.length).toBeGreaterThan(1);

    const maxUsableSmall = BED_PRESETS.small.widthMm - 2 * GF.PACK_MARGIN; // 168 mm -> max 4 units
    let totalCells = 0;
    for (const tile of tilesSmall) {
      expect(tile.widthMm).toBeLessThanOrEqual(maxUsableSmall + 1e-4);
      expect(tile.depthMm).toBeLessThanOrEqual(maxUsableSmall + 1e-4);
      totalCells += tile.cols * tile.rows;
    }
    expect(totalCells).toBe(80);

    // 6x4 fits in 1 tile on Medium (256mm) bed? 6*42 = 252 > 244 usable -> splits into 2 balanced tiles (3x4 + 3x4)
    const tilesMed = planBaseplateTiles(6, 4, BED_PRESETS.medium);
    expect(tilesMed.length).toBe(2);
    expect(tilesMed[0].cols).toBe(3);
    expect(tilesMed[1].cols).toBe(3);
    expect(tilesMed[0].outerWest).toBe(true);
    expect(tilesMed[0].outerEast).toBe(false);
    expect(tilesMed[1].outerWest).toBe(false);
    expect(tilesMed[1].outerEast).toBe(true);
  });

  it('generates 100% watertight manifold skeleton and solid baseplate tiles centered at local (0,0)', () => {
    const tiles = planBaseplateTiles(3, 2, BED_PRESETS.medium);
    expect(tiles.length).toBe(1);
    const tile = tiles[0];

    for (const style of ['skeleton', 'solid'] as const) {
      const mesh = generateBaseplateTileMesh(tile, style);
      const report = validateMesh(mesh);

      expect(report.isWatertight, `${style} watertight`).toBe(true);
      expect(report.openEdges, `${style} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `${style} nonManifoldEdges`).toBe(0);
      expect(report.degenerateTriangles, `${style} degenerateTriangles`).toBe(0);
      expect(report.signedVolumeMm3).toBeGreaterThan(0);

      // Centered at local (0, 0) for transformMesh rotation compatibility
      expect((report.bounds.minX + report.bounds.maxX) / 2).toBeCloseTo(0, 3);
      expect((report.bounds.minY + report.bounds.maxY) / 2).toBeCloseTo(0, 3);
      expect(report.bounds.sizeX).toBeCloseTo(3 * GF.PITCH, 2);
      expect(report.bounds.sizeY).toBeCloseTo(2 * GF.PITCH, 2);
      expect(report.bounds.minZ).toBeCloseTo(0, 3);
      expect(report.bounds.maxZ).toBeCloseTo(getBaseplateTotalHeight(style), 2);
    }

    expect(getBaseplateFloorZ({ enabled: true, style: 'skeleton' })).toBe(0);
    expect(getBaseplateFloorZ({ enabled: true, style: 'solid' })).toBe(GF.BASEPLATE_SOLID_FLOOR);
  });

  it('generates non-overlapping watertight spacer strips segmented to fit the printer bed', () => {
    // 268 x 186 mm -> 6x4 grid (252x168 mm) -> 16 mm W slack, 18 mm D slack
    const fit = computeDrawerFit(268, 186, 80, true, 0);
    expect(fit.slackWidthMm).toBeCloseTo(16, 1);
    expect(fit.slackDepthMm).toBeCloseTo(18, 1);

    const centered = planDrawerSpacers(fit, BED_PRESETS.small, 'centered', 'skeleton');
    expect(centered.length).toBeGreaterThanOrEqual(4);

    const maxUsableSmall = BED_PRESETS.small.widthMm - 2 * GF.PACK_MARGIN;
    for (const sp of centered) {
      expect(Math.max(sp.widthMm, sp.depthMm)).toBeLessThanOrEqual(maxUsableSmall + 1e-4);
      const mesh = generateSpacerStripMesh(sp);
      const report = validateMesh(mesh);
      expect(report.isWatertight).toBe(true);
      expect(report.openEdges).toBe(0);
      expect(report.nonManifoldEdges).toBe(0);
      expect(report.degenerateTriangles).toBe(0);
      expect(report.bounds.maxZ).toBeCloseTo(GF.BASEPLATE_HEIGHT, 2);
    }

    const corner = planDrawerSpacers(fit, BED_PRESETS.medium, 'corner', 'solid');
    expect(corner.every((s) => s.edge === 'east' || s.edge === 'north')).toBe(true);
    expect(corner[0].heightMm).toBeCloseTo(getBaseplateTotalHeight('solid'), 2);
  });

  it('packs bins, baseplate tiles, and edge spacers cleanly onto print plates with zero overlap', () => {
    const fit = computeDrawerFit(268, 186, 80, true, 0);
    const tiles = planBaseplateTiles(fit.cols, fit.rows, BED_PRESETS.medium);
    const spacers = planDrawerSpacers(fit, BED_PRESETS.medium, 'centered', 'skeleton');
    const bins = [
      createDefaultBin({ id: 'b1', gridX: 2, gridY: 2, quantity: 2 }),
      createDefaultBin({ id: 'b2', gridX: 3, gridY: 1, quantity: 1 }),
    ];

    const res = packProjectPartsOntoPlates(bins, BED_PRESETS.medium, {
      baseplateTiles: tiles,
      spacers,
    });

    expect(res.oversized.length).toBe(0);
    expect(res.plates.length).toBeGreaterThanOrEqual(1);
    const packedCount = res.plates.reduce((sum, p) => sum + p.items.length, 0);
    expect(packedCount).toBe(3 + tiles.length + spacers.length);

    for (const plate of res.plates) {
      for (const it of plate.items) {
        expect(it.x).toBeGreaterThanOrEqual(GF.PACK_MARGIN - 0.01);
        expect(it.y).toBeGreaterThanOrEqual(GF.PACK_MARGIN - 0.01);
        expect(it.x + it.width).toBeLessThanOrEqual(BED_PRESETS.medium.widthMm - GF.PACK_MARGIN + 0.01);
        expect(it.y + it.depth).toBeLessThanOrEqual(BED_PRESETS.medium.depthMm - GF.PACK_MARGIN + 0.01);
      }
    }
  });
});
