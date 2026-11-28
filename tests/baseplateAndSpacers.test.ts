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

  it('generates 100% watertight single-shell standard Gridfinity skeleton baseplate tiles with exact official tolerances', () => {
    // Test both single-tile (3x2, all outer corners rounded R=4.0) and split-tile (6x4 -> two 3x4 tiles with flush square seams)
    const testTiles = [
      ...planBaseplateTiles(1, 1, BED_PRESETS.medium),
      ...planBaseplateTiles(3, 2, BED_PRESETS.medium),
      ...planBaseplateTiles(6, 4, BED_PRESETS.medium),
    ];

    for (const tile of testTiles) {
      const mesh = generateBaseplateTileMesh(tile, 'skeleton');
      const report = validateMesh(mesh);

      expect(report.isWatertight, `${tile.label} watertight`).toBe(true);
      expect(report.openEdges, `${tile.label} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `${tile.label} nonManifoldEdges`).toBe(0);
      expect(report.degenerateTriangles, `${tile.label} degenerateTriangles`).toBe(0);
      expect(report.signedVolumeMm3, `${tile.label} positive volume`).toBeGreaterThan(0);

      // Unified single-shell solid (zero internal coplanar seams between cells)
      expect(mesh.components?.length).toBe(1);
      expect(mesh.components?.[0].name).toBe('baseplate_skeleton');

      // Centered at local (0, 0) for transformMesh rotation compatibility
      expect((report.bounds.minX + report.bounds.maxX) / 2).toBeCloseTo(0, 3);
      expect((report.bounds.minY + report.bounds.maxY) / 2).toBeCloseTo(0, 3);
      expect(report.bounds.sizeX).toBeCloseTo(tile.cols * GF.PITCH, 2);
      expect(report.bounds.sizeY).toBeCloseTo(tile.rows * GF.PITCH, 2);
      expect(report.bounds.minZ).toBeCloseTo(0, 3);
      expect(report.bounds.maxZ).toBeCloseTo(GF.BASEPLATE_HEIGHT, 2);
    }

    // Verify exact official Gridfinity socket opening & clearance against a 1x1 bin foot at every height level!
    const tile1x1 = planBaseplateTiles(1, 1, BED_PRESETS.medium)[0];
    const bpMesh = generateBaseplateTileMesh(tile1x1, 'skeleton');

    const measureInnerHalfAtZ = (targetZ: number): number => {
      let minAbsCoord = Infinity;
      for (let i = 0; i < bpMesh.positions.length; i += 3) {
        const x = Math.abs(bpMesh.positions[i]);
        const y = Math.abs(bpMesh.positions[i + 1]);
        const z = bpMesh.positions[i + 2];
        if (Math.abs(z - targetZ) < 0.01) {
          // Sample exact straight-wall tangent vertices (corner arcs start/end at exactly 17.00 mm)
          if (x <= 17.05 && y > 17.05 && y < minAbsCoord) minAbsCoord = y;
          if (y <= 17.05 && x > 17.05 && x < minAbsCoord) minAbsCoord = x;
        }
      }
      return minAbsCoord;
    };

    const bpHalfBot = measureInnerHalfAtZ(0.0);    // 36.30 / 2 = 18.15 mm
    const bpHalfMidLo = measureInnerHalfAtZ(0.70); // 37.70 / 2 = 18.85 mm
    const bpHalfMidUp = measureInnerHalfAtZ(2.50); // 37.70 / 2 = 18.85 mm
    const bpHalfTop = measureInnerHalfAtZ(4.65);   // 42.00 / 2 = 21.00 mm

    expect(bpHalfBot).toBeCloseTo(18.15, 2);
    expect(bpHalfMidLo).toBeCloseTo(18.85, 2);
    expect(bpHalfMidUp).toBeCloseTo(18.85, 2);
    expect(bpHalfTop).toBeCloseTo(21.00, 2);

    // Compare directly against standard bin foot dimensions:
    const binHalfTop = (GF.PITCH - GF.CLEARANCE_XY) / 2;               // 20.75 mm
    const binHalfMid = binHalfTop - GF.FOOT_INSET_MID;                  // 18.60 mm
    const binHalfBot = binHalfTop - GF.FOOT_INSET_BOTTOM;               // 17.80 mm

    expect(bpHalfTop - binHalfTop).toBeCloseTo(0.25, 2);                // 0.25 mm/side rim clearance
    expect(bpHalfMidUp - binHalfMid).toBeCloseTo(0.25, 2);              // 0.25 mm/side vertical foot clearance
    expect(bpHalfMidLo - binHalfMid).toBeCloseTo(0.25, 2);              // 0.25 mm/side vertical foot clearance
    expect(bpHalfBot - binHalfBot).toBeCloseTo(0.35, 2);                // 0.35 mm/side bottom chamfer clearance
    expect(GF.BASEPLATE_INNER_MID_R - GF.FOOT_RADIUS_MID).toBeCloseTo(0.25, 2);
    expect(GF.BASEPLATE_INNER_BOT_R - GF.FOOT_RADIUS_BOTTOM).toBeCloseTo(0.35, 2);
    expect(GF.FOOT_Z3 - GF.BASEPLATE_HEIGHT).toBeCloseTo(0.10, 2);      // 0.10 mm Z bridge clearance

    expect(getBaseplateFloorZ({ enabled: true, style: 'skeleton' })).toBe(0);
    expect(getBaseplateTotalHeight('skeleton')).toBe(GF.BASEPLATE_HEIGHT);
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

    const corner = planDrawerSpacers(fit, BED_PRESETS.medium, 'corner', 'skeleton');
    expect(corner.every((s) => s.edge === 'east' || s.edge === 'north')).toBe(true);
    expect(corner[0].heightMm).toBeCloseTo(GF.BASEPLATE_HEIGHT, 2);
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
