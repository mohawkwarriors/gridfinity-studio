import { describe, expect, it } from 'vitest';
import { createDefaultBin, GF } from '../src/core/constants';
import {
  evaluateNotchProfile,
  generateBinMesh,
  mergeMeshes,
  transformMesh,
  UNIFORM_NOTCH_SHOULDER,
} from '../src/core/geometry';
import { validateMesh } from '../src/core/meshValidator';

describe('Gridfinity Geometry Engine', () => {
  it('generates exact Trycer Full (66.5 mm) and Half (35.4 mm) stackable dimensions', () => {
    const fullBin = createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full', stackable: true });
    const { mesh: fullMesh, metrics: fullMetrics } = generateBinMesh(fullBin, 'trycer');
    const fullReport = validateMesh(fullMesh);

    expect(fullReport.isWatertight).toBe(true);
    expect(fullReport.openEdges).toBe(0);
    expect(fullReport.nonManifoldEdges).toBe(0);
    expect(fullReport.degenerateTriangles).toBe(0);
    expect(fullReport.signedVolumeMm3).toBeGreaterThan(0);

    expect(fullReport.bounds.sizeX).toBeCloseTo(2 * 42 - 0.5, 2); // 83.5 mm
    expect(fullReport.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2); // 83.5 mm
    expect(fullReport.bounds.minZ).toBeCloseTo(0, 3);
    expect(fullReport.bounds.maxZ).toBeCloseTo(66.5, 2);
    expect(fullMetrics.totalHeight).toBeCloseTo(66.5, 2);

    const halfBin = createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'half', stackable: true });
    const { mesh: halfMesh, metrics: halfMetrics } = generateBinMesh(halfBin, 'trycer');
    const halfReport = validateMesh(halfMesh);

    expect(halfReport.isWatertight).toBe(true);
    expect(halfReport.bounds.maxZ).toBeCloseTo(35.4, 2);
    expect(halfMetrics.totalHeight).toBeCloseTo(35.4, 2);

    // Two stacked half-height bins equal one full-height bin (35.4 + 35.4 - 4.3 = 66.5)
    expect(halfMetrics.totalHeight * 2 - GF.STACK_OVERLAP).toBeCloseTo(fullMetrics.totalHeight, 2);
  });

  it('produces watertight manifold meshes across 1x1, 3x2, 4x1, and 5x4 footprints', () => {
    const sizes: Array<[number, number]> = [
      [1, 1],
      [1, 3],
      [3, 2],
      [4, 1],
      [5, 4],
    ];

    for (const [gx, gy] of sizes) {
      const bin = createDefaultBin({ gridX: gx, gridY: gy, heightPreset: 'half', stackable: true });
      const { mesh } = generateBinMesh(bin, 'trycer');
      const report = validateMesh(mesh);

      expect(report.isWatertight, `${gx}x${gy} watertight`).toBe(true);
      expect(report.bounds.sizeX).toBeCloseTo(gx * 42 - 0.5, 2);
      expect(report.bounds.sizeY).toBeCloseTo(gy * 42 - 0.5, 2);
      expect(report.signedVolumeMm3).toBeGreaterThan(0);
    }
  });

  it('handles side notches on all combinations while preserving corner stacking lip height', () => {
    const bin = createDefaultBin({
      gridX: 4,
      gridY: 1,
      heightPreset: 'half',
      stackable: true,
      notches: { north: true, south: true, east: true, west: true },
    });
    const { mesh } = generateBinMesh(bin, 'trycer');
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    // Corner stacking lip posts still reach full 35.4 mm height
    expect(report.bounds.maxZ).toBeCloseTo(35.4, 2);
  });

  it('supports non-stackable flat rim bins and standard Gridfinity 7mm U heights', () => {
    const flatBin = createDefaultBin({
      gridX: 2,
      gridY: 1,
      heightPreset: 'half',
      stackable: false,
      notches: { north: true, south: true, east: false, west: false },
    });
    const { mesh: flatMesh } = generateBinMesh(flatBin, 'trycer');
    const flatReport = validateMesh(flatMesh);
    expect(flatReport.isWatertight).toBe(true);
    expect(flatReport.bounds.maxZ).toBeCloseTo(35.4 - GF.LIP_HEIGHT, 2);

    const std6U = createDefaultBin({
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: true,
    });
    const { mesh: stdMesh } = generateBinMesh(std6U, 'standard');
    const stdReport = validateMesh(stdMesh);
    expect(stdReport.isWatertight).toBe(true);
    expect(stdReport.bounds.maxZ).toBeCloseTo(6 * 7 + GF.LIP_HEIGHT, 2); // 46.4 mm
  });

  it('produces watertight interior dividers, front floor scoop, and back label shelf without outer protrusion', () => {
    const bin = createDefaultBin({
      gridX: 3,
      gridY: 2,
      heightPreset: 'full',
      stackable: true,
      notches: { north: false, south: true, east: false, west: false },
      dividersX: 3,
      dividersY: 2,
      floorScoop: true,
      labelShelf: true,
    });

    const { mesh, metrics } = generateBinMesh(bin, 'trycer');
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    expect(metrics.labelShelfSuppressed).toBe(false);
    expect(report.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(report.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);
    expect(report.bounds.maxZ).toBeCloseTo(66.5, 2);
  });

  it('auto-suppresses back label shelf when North wall is notched to prevent floating overhangs', () => {
    const bin = createDefaultBin({
      gridX: 2,
      gridY: 2,
      notches: { north: true, south: false, east: false, west: false },
      labelShelf: true,
    });
    const { mesh, metrics } = generateBinMesh(bin, 'trycer');
    const report = validateMesh(mesh);
    expect(report.isWatertight).toBe(true);
    expect(metrics.labelShelfSuppressed).toBe(true);
  });

  it('merges transformed meshes cleanly for multi-bin plate export', () => {
    const b1 = generateBinMesh(createDefaultBin({ gridX: 1, gridY: 1 }), 'trycer').mesh;
    const b2 = generateBinMesh(createDefaultBin({ gridX: 2, gridY: 1 }), 'trycer').mesh;
    const merged = mergeMeshes([
      transformMesh(b1, 30, 30, 0, false),
      transformMesh(b2, 110, 50, 0, true),
    ]);
    const report = validateMesh(merged);
    expect(report.isWatertight).toBe(true);
  });

  it('stays watertight across extreme sizes (1x1 at 2U with 6x6 dividers & all features, and 7x7 max footprint)', () => {
    const tinyExtreme = createDefaultBin({
      gridX: 1,
      gridY: 1,
      useCustomU: true,
      customU: 2,
      stackable: true,
      notches: { north: true, south: true, east: true, west: true },
      dividersX: 6,
      dividersY: 6,
      floorScoop: true,
      labelShelf: true,
    });
    const tinyReport = validateMesh(generateBinMesh(tinyExtreme, 'standard').mesh);
    expect(tinyReport.isWatertight).toBe(true);
    expect(tinyReport.signedVolumeMm3).toBeGreaterThan(0);

    const maxBin = createDefaultBin({
      gridX: 7,
      gridY: 7,
      heightPreset: 'full',
      stackable: true,
      notches: { north: false, south: true, east: false, west: false },
      dividersX: 2,
      dividersY: 2,
    });
    const maxReport = validateMesh(generateBinMesh(maxBin, 'trycer').mesh);
    expect(maxReport.isWatertight).toBe(true);
    expect(maxReport.bounds.sizeX).toBeCloseTo(7 * 42 - 0.5, 2);
    expect(maxReport.bounds.sizeY).toBeCloseTo(7 * 42 - 0.5, 2);
  });

  it('uses adaptive wall subdivision to keep un-notched bins lean while preserving notched curve resolution', () => {
    const solid = generateBinMesh(
      createDefaultBin({ gridX: 3, gridY: 3, notches: { north: false, south: false, east: false, west: false } }),
      'trycer',
    );
    const notched = generateBinMesh(
      createDefaultBin({ gridX: 3, gridY: 3, notches: { north: true, south: true, east: true, west: true } }),
      'trycer',
    );
    expect(validateMesh(solid.mesh).isWatertight).toBe(true);
    expect(validateMesh(notched.mesh).isWatertight).toBe(true);
    expect(solid.metrics.triangleCount).toBeLessThan(notched.metrics.triangleCount * 0.65);
  });

  it('builds watertight wall-to-wall and tapered organic Floor Scoop and Back Label Shelf without outer protrusion', () => {
    const wallFull = createDefaultBin({
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: true,
      floorScoop: true,
      floorScoopFull: true,
      labelShelf: true,
      labelShelfFull: true,
    });
    const fullRes = generateBinMesh(wallFull, 'trycer');
    const fullReport = validateMesh(fullRes.mesh);
    expect(fullReport.isWatertight).toBe(true);
    expect(fullReport.openEdges).toBe(0);
    expect(fullReport.nonManifoldEdges).toBe(0);
    expect(fullReport.degenerateTriangles).toBe(0);
    // Must stay strictly inside outer 83.5 x 83.5 mm footprint (zero corner protrusion!)
    expect(fullReport.bounds.sizeX).toBeCloseTo(2 * 42 - 0.5, 2);
    expect(fullReport.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);

    // Verify wall-to-wall components reach past the inner side wall surface (outerX/2 - wallT = 40.15 mm)
    const innerSideX = (2 * 42 - 0.5) / 2 - GF.WALL_THICKNESS;
    const compSpanX = (compName: string) => {
      const comp = fullRes.mesh.components!.find((c) => c.name === compName)!;
      let minX = Infinity;
      let maxX = -Infinity;
      for (let i = comp.indexStart; i < comp.indexStart + comp.indexCount; i++) {
        const x = fullRes.mesh.positions[fullRes.mesh.indices[i] * 3];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
      return { minX, maxX };
    };
    const scoopSpan = compSpanX('floor_scoop');
    const shelfSpan = compSpanX('label_shelf');
    expect(scoopSpan.minX).toBeLessThan(-innerSideX);
    expect(scoopSpan.maxX).toBeGreaterThan(innerSideX);
    expect(shelfSpan.minX).toBeLessThan(-innerSideX);
    expect(shelfSpan.maxX).toBeGreaterThan(innerSideX);

    // Tapered Floor Scoop & Centered Tab Label Shelf stay watertight and strictly inset
    const taperedBin = createDefaultBin({
      gridX: 3,
      gridY: 2,
      heightPreset: 'half',
      stackable: true,
      notches: { north: false, south: true, east: true, west: true },
      floorScoop: true,
      floorScoopFull: false,
      floorScoopRadius: 10,
      labelShelf: true,
      labelShelfFull: false,
    });
    const tapRes = generateBinMesh(taperedBin, 'trycer');
    const tapReport = validateMesh(tapRes.mesh);
    expect(tapReport.isWatertight).toBe(true);
    expect(tapReport.openEdges).toBe(0);
    expect(tapReport.nonManifoldEdges).toBe(0);
    expect(tapReport.degenerateTriangles).toBe(0);
    expect(tapReport.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(tapReport.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);

    // Configurable circular fillet radii (Small 5mm, Default 12mm, Large 18mm) stay watertight and scale cleanly
    const compMaxZ = (mesh: ReturnType<typeof generateBinMesh>['mesh'], compName: string) => {
      const comp = mesh.components!.find((c) => c.name === compName)!;
      let maxZ = -Infinity;
      for (let i = comp.indexStart; i < comp.indexStart + comp.indexCount; i++) {
        const z = mesh.positions[mesh.indices[i] * 3 + 2];
        if (z > maxZ) maxZ = z;
      }
      return maxZ;
    };
    const rSmall = generateBinMesh(
      createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full', floorScoop: true, floorScoopRadius: 5 }),
      'trycer',
    );
    const rLarge = generateBinMesh(
      createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full', floorScoop: true, floorScoopRadius: 18 }),
      'trycer',
    );
    expect(validateMesh(rSmall.mesh).isWatertight).toBe(true);
    expect(validateMesh(rLarge.mesh).isWatertight).toBe(true);
    expect(validateMesh(rSmall.mesh).degenerateTriangles).toBe(0);
    expect(validateMesh(rLarge.mesh).degenerateTriangles).toBe(0);
    expect(compMaxZ(rLarge.mesh, 'floor_scoop')).toBeGreaterThan(compMaxZ(rSmall.mesh, 'floor_scoop') + 10);
  });

  it('disallows side notches on 1x1 bins and 1-unit-wide walls', () => {
    const oneUnitStraightLen = GF.PITCH - GF.CLEARANCE_XY - 2 * GF.OUTER_RADIUS; // 34.0 mm
    const bodyHeight = GF.TRYCER_HALF_TOTAL - GF.LIP_HEIGHT;
    for (const u of [-15, -5, 0, 5, 15]) {
      const prof = evaluateNotchProfile(u, oneUnitStraightLen, bodyHeight, true, true);
      expect(prof.zRim).toBeCloseTo(bodyHeight, 6);
      expect(prof.lipAlpha).toBeCloseTo(1.0, 6);
      expect(prof.notchRound).toBeCloseTo(0.0, 6);
    }

    const solid1x1 = generateBinMesh(
      createDefaultBin({
        gridX: 1,
        gridY: 1,
        heightPreset: 'half',
        stackable: true,
        notches: { north: false, south: false, east: false, west: false },
      }),
      'trycer',
    );
    const forcedNotch1x1 = generateBinMesh(
      createDefaultBin({
        gridX: 1,
        gridY: 1,
        heightPreset: 'half',
        stackable: true,
        notches: { north: true, south: true, east: true, west: true },
      }),
      'trycer',
    );
    expect(validateMesh(forcedNotch1x1.mesh).isWatertight).toBe(true);
    // Identical triangle count and vertex positions — no notch cut on 1x1!
    expect(forcedNotch1x1.metrics.triangleCount).toBe(solid1x1.metrics.triangleCount);
    expect(forcedNotch1x1.mesh.positions.length).toBe(solid1x1.mesh.positions.length);
  });

  it('aligns side notch shoulders and S-curve slopes uniformly from the outer edge across 2x, 3x, 4x, and 5x bins', () => {
    const lengths = [2, 3, 4, 5].map((units) => units * GF.PITCH - GF.CLEARANCE_XY - 2 * GF.OUTER_RADIUS);
    // Distances measured inward from the outer bin edge (3.75 mm corner arc + shoulder + S-curve)
    const sampleDistancesFromEdge = [8, 12, 13.75, 15, 20, 25, 30, 35, 38];

    for (const bodyHeight of [GF.TRYCER_HALF_TOTAL - GF.LIP_HEIGHT, GF.TRYCER_FULL_TOTAL - GF.LIP_HEIGHT]) {
      for (const distFromOuterEdge of sampleDistancesFromEdge) {
        const expected = evaluateNotchProfile(
          lengths[0] / 2 - (distFromOuterEdge - GF.OUTER_RADIUS),
          lengths[0],
          bodyHeight,
          true,
          true,
        );
        for (const straightLen of lengths.slice(1)) {
          const u = straightLen / 2 - (distFromOuterEdge - GF.OUTER_RADIUS);
          const actual = evaluateNotchProfile(u, straightLen, bodyHeight, true, true);
          expect(actual.zRim).toBeCloseTo(expected.zRim, 6);
          expect(actual.lipAlpha).toBeCloseTo(expected.lipAlpha, 6);
          expect(actual.notchRound).toBeCloseTo(expected.notchRound, 6);
        }
      }

      // Shoulder point (distFromOuterEdge === OUTER_RADIUS + UNIFORM_NOTCH_SHOULDER) must remain full rim height
      const atShoulder = evaluateNotchProfile(
        lengths[0] / 2 - UNIFORM_NOTCH_SHOULDER,
        lengths[0],
        bodyHeight,
        true,
        true,
      );
      expect(atShoulder.zRim).toBeCloseTo(bodyHeight, 6);
      expect(atShoulder.lipAlpha).toBeCloseTo(1.0, 6);
    }

    // All 2x1..4x1 notched bins remain watertight manifolds
    for (const gx of [2, 3, 4]) {
      const { mesh } = generateBinMesh(
        createDefaultBin({
          gridX: gx,
          gridY: 1,
          heightPreset: 'half',
          stackable: true,
          notches: { north: true, south: true, east: false, west: false },
        }),
        'trycer',
      );
      const rep = validateMesh(mesh);
      expect(rep.isWatertight).toBe(true);
      expect(rep.openEdges).toBe(0);
      expect(rep.nonManifoldEdges).toBe(0);
    }
  });
});
