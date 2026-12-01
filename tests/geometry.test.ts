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
  it('generates exact 7mm U Full (6U = 46.4 mm) and Half (3U = 25.4 mm) stackable dimensions', () => {
    const fullBin = createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full', stackable: true });
    const { mesh: fullMesh, metrics: fullMetrics } = generateBinMesh(fullBin);
    const fullReport = validateMesh(fullMesh);

    expect(fullReport.isWatertight).toBe(true);
    expect(fullReport.openEdges).toBe(0);
    expect(fullReport.nonManifoldEdges).toBe(0);
    expect(fullReport.degenerateTriangles).toBe(0);
    expect(fullReport.signedVolumeMm3).toBeGreaterThan(0);

    expect(fullReport.bounds.sizeX).toBeCloseTo(2 * 42 - 0.5, 2); // 83.5 mm
    expect(fullReport.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2); // 83.5 mm
    expect(fullReport.bounds.minZ).toBeCloseTo(0, 3);
    expect(fullReport.bounds.maxZ).toBeCloseTo(46.4, 2);
    expect(fullMetrics.totalHeight).toBeCloseTo(46.4, 2);

    const halfBin = createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'half', stackable: true });
    const { mesh: halfMesh, metrics: halfMetrics } = generateBinMesh(halfBin);
    const halfReport = validateMesh(halfMesh);

    expect(halfReport.isWatertight).toBe(true);
    expect(halfReport.bounds.maxZ).toBeCloseTo(25.4, 2);
    expect(halfMetrics.totalHeight).toBeCloseTo(25.4, 2);

    // Two stacked 3U bins reach 25.4 + 25.4 - 4.3 = 46.5 mm (within 0.1 mm of 6U)
    expect(halfMetrics.totalHeight * 2 - GF.STACK_OVERLAP).toBeCloseTo(46.5, 2);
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
      const { mesh } = generateBinMesh(bin);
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
    const { mesh } = generateBinMesh(bin);
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    // Corner stacking lip posts still reach full 3U (25.4 mm) height
    expect(report.bounds.maxZ).toBeCloseTo(25.4, 2);
  });

  it('supports non-stackable flat rim bins and custom Gridfinity 7mm U heights', () => {
    const flatBin = createDefaultBin({
      gridX: 2,
      gridY: 1,
      heightPreset: 'half',
      stackable: false,
      notches: { north: true, south: true, east: false, west: false },
    });
    const { mesh: flatMesh } = generateBinMesh(flatBin);
    const flatReport = validateMesh(flatMesh);
    expect(flatReport.isWatertight).toBe(true);
    expect(flatReport.bounds.maxZ).toBeCloseTo(3 * 7, 2); // 21.0 mm

    const std9U = createDefaultBin({
      gridX: 2,
      gridY: 2,
      useCustomU: true,
      customU: 9,
      stackable: true,
    });
    const { mesh: stdMesh } = generateBinMesh(std9U);
    const stdReport = validateMesh(stdMesh);
    expect(stdReport.isWatertight).toBe(true);
    expect(stdReport.bounds.maxZ).toBeCloseTo(9 * 7 + GF.LIP_HEIGHT, 2); // 67.4 mm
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

    const { mesh, metrics } = generateBinMesh(bin);
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    expect(metrics.labelShelfSuppressed).toBe(false);
    expect(report.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(report.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);
    expect(report.bounds.maxZ).toBeCloseTo(46.4, 2);
  });

  it('auto-suppresses back label shelf when North wall is notched to prevent floating overhangs', () => {
    const bin = createDefaultBin({
      gridX: 2,
      gridY: 2,
      notches: { north: true, south: false, east: false, west: false },
      labelShelf: true,
    });
    const { mesh, metrics } = generateBinMesh(bin);
    const report = validateMesh(mesh);
    expect(report.isWatertight).toBe(true);
    expect(metrics.labelShelfSuppressed).toBe(true);
  });

  it('merges transformed meshes cleanly for multi-bin plate export', () => {
    const b1 = generateBinMesh(createDefaultBin({ gridX: 1, gridY: 1 })).mesh;
    const b2 = generateBinMesh(createDefaultBin({ gridX: 2, gridY: 1 })).mesh;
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
    const tinyReport = validateMesh(generateBinMesh(tinyExtreme).mesh);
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
    const maxReport = validateMesh(generateBinMesh(maxBin).mesh);
    expect(maxReport.isWatertight).toBe(true);
    expect(maxReport.bounds.sizeX).toBeCloseTo(7 * 42 - 0.5, 2);
    expect(maxReport.bounds.sizeY).toBeCloseTo(7 * 42 - 0.5, 2);
  });

  it('uses adaptive wall subdivision to keep un-notched bins lean while preserving notched curve resolution', () => {
    const solid = generateBinMesh(
      createDefaultBin({ gridX: 3, gridY: 3, notches: { north: false, south: false, east: false, west: false } }),
    );
    const notched = generateBinMesh(
      createDefaultBin({ gridX: 3, gridY: 3, notches: { north: true, south: true, east: true, west: true } }),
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
    });
    const fullRes = generateBinMesh(wallFull);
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

    // Tapered Floor Scoop & Label Shelf stay watertight and strictly inside outer bounds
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
    });
    const tapRes = generateBinMesh(taperedBin);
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
    );
    const rLarge = generateBinMesh(
      createDefaultBin({ gridX: 2, gridY: 2, heightPreset: 'full', floorScoop: true, floorScoopRadius: 18 }),
    );
    expect(validateMesh(rSmall.mesh).isWatertight).toBe(true);
    expect(validateMesh(rLarge.mesh).isWatertight).toBe(true);
    expect(validateMesh(rSmall.mesh).degenerateTriangles).toBe(0);
    expect(validateMesh(rLarge.mesh).degenerateTriangles).toBe(0);
    expect(compMaxZ(rLarge.mesh, 'floor_scoop')).toBeGreaterThan(compMaxZ(rSmall.mesh, 'floor_scoop') + 10);
  });

  it('disallows side notches on 1x1 bins and 1-unit-wide walls', () => {
    const oneUnitStraightLen = GF.PITCH - GF.CLEARANCE_XY - 2 * GF.OUTER_RADIUS; // 34.0 mm
    const bodyHeight = GF.STANDARD_HALF_U * GF.UNIT_Z;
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
    );
    const forcedNotch1x1 = generateBinMesh(
      createDefaultBin({
        gridX: 1,
        gridY: 1,
        heightPreset: 'half',
        stackable: true,
        notches: { north: true, south: true, east: true, west: true },
      }),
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

    for (const bodyHeight of [GF.STANDARD_HALF_U * GF.UNIT_Z, GF.STANDARD_FULL_U * GF.UNIT_Z]) {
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
      );
      const rep = validateMesh(mesh);
      expect(rep.isWatertight).toBe(true);
      expect(rep.openEdges).toBe(0);
      expect(rep.nonManifoldEdges).toBe(0);
    }
  });

  it('emits interior dividers seated directly on integer cell seams (2x2 div2, 4x2 div2/4, and L-shapes) without vanishing', () => {
    const bin2x2 = createDefaultBin({ gridX: 2, gridY: 2, dividersX: 2, dividersY: 2, labelShelf: false });
    const res2x2 = generateBinMesh(bin2x2);
    const rep2x2 = validateMesh(res2x2.mesh);
    expect(rep2x2.isWatertight).toBe(true);
    const comps2x2 = (res2x2.mesh.components ?? []).map((c) => c.name);
    expect(comps2x2.some((n) => n.startsWith('divider_x'))).toBe(true);
    expect(comps2x2.some((n) => n.startsWith('divider_y'))).toBe(true);

    const bin4x2 = createDefaultBin({ gridX: 4, gridY: 2, dividersX: 4, dividersY: 2, labelShelf: false });
    const res4x2 = generateBinMesh(bin4x2);
    const rep4x2 = validateMesh(res4x2.mesh);
    expect(rep4x2.isWatertight).toBe(true);
    const xDivs = (res4x2.mesh.components ?? []).filter((c) => c.name.startsWith('divider_x'));
    expect(xDivs.length).toBeGreaterThanOrEqual(3);

    // L-shape with cell-seam divider stays strictly inside footprint and watertight
    const lBin = createDefaultBin({
      gridX: 3,
      gridY: 3,
      cells: [[0, 0], [1, 0], [2, 0], [0, 1], [0, 2]],
      dividersX: 3,
      dividersY: 3,
      labelShelf: true,
      labelText: 'PARTS',
    });
    const lRes = generateBinMesh(lBin);
    const lRep = validateMesh(lRes.mesh);
    expect(lRep.isWatertight).toBe(true);
    expect(lRep.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(lRep.bounds.sizeY).toBeCloseTo(3 * 42 - 0.5, 2);
  });

  it('contours dividers flush against the label shelf underside without horizontal or vertical gaps', () => {
    const bin = createDefaultBin({
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      dividersX: 2,
      labelShelf: true,
      labelSide: 'north',
      labelText: 'M8',
    });
    const { mesh, metrics } = generateBinMesh(bin);
    const report = validateMesh(mesh);
    expect(report.isWatertight).toBe(true);
    expect(report.openEdges).toBe(0);
    expect(report.nonManifoldEdges).toBe(0);
    expect(report.degenerateTriangles).toBe(0);

    const shelfComp = mesh.components!.find((c) => c.name === 'label_shelf')!;
    const divComps = mesh.components!.filter((c) => c.name.startsWith('divider_x'));
    expect(shelfComp).toBeDefined();
    expect(divComps.length).toBe(1); // single continuous contoured divider solid

    // Measure actual shelf front edge across the flat center span (away from corner flares) vs wall back
    const wallInnerY = (2 * GF.PITCH - GF.CLEARANCE_XY) / 2 - GF.WALL_THICKNESS;
    let shelfFrontCenterY = Infinity;
    for (let i = shelfComp.indexStart; i < shelfComp.indexStart + shelfComp.indexCount; i++) {
      const vi = mesh.indices[i] * 3;
      const x = mesh.positions[vi];
      const y = mesh.positions[vi + 1];
      if (Math.abs(x) < 32.0 && y < shelfFrontCenterY) {
        shelfFrontCenterY = y;
      }
    }

    // Verify divider maintains full interior height right up to the shelf lip (zero horizontal gap!)
    // and smoothly drops along the curved cove to seal against the back wall without poking out the top.
    const expectedFullTop = metrics.bodyHeight - GF.DIVIDER_TOP_CLEARANCE;
    let maxZAtFrontLip = -Infinity;
    let maxZMidCove = -Infinity;
    let maxZAtWall = -Infinity;
    let maxYReach = -Infinity;
    const midCoveY = (shelfFrontCenterY + wallInnerY) * 0.5;

    for (const comp of divComps) {
      for (let i = comp.indexStart; i < comp.indexStart + comp.indexCount; i++) {
        const vi = mesh.indices[i] * 3;
        const y = mesh.positions[vi + 1];
        const z = mesh.positions[vi + 2];
        if (y > maxYReach) maxYReach = y;
        if (y <= shelfFrontCenterY + 0.35 && y >= shelfFrontCenterY - 1.5 && z > maxZAtFrontLip) {
          maxZAtFrontLip = z;
        }
        if (Math.abs(y - midCoveY) < 1.5 && z > maxZMidCove) {
          maxZMidCove = z;
        }
        if (y >= wallInnerY - 0.1 && z > maxZAtWall) {
          maxZAtWall = z;
        }
      }
    }

    expect(maxYReach).toBeGreaterThan(wallInnerY); // reaches inside back wall
    expect(maxZAtFrontLip).toBeCloseTo(expectedFullTop, 2); // zero horizontal gap before shelf lip
    expect(maxZMidCove).toBeGreaterThan(expectedFullTop - 10.0); // follows curved cove, not chopped flat!
    expect(maxZMidCove).toBeLessThan(expectedFullTop);
    expect(maxZAtWall).toBeGreaterThan(GF.FLOOR_Z + 12.0);
    expect(maxZAtWall).toBeLessThan(expectedFullTop - 10.0);

    // 3U half-height and 4U bins must still emit the contoured divider all the way to the wall (never dropped!)
    for (const customU of [3, 4]) {
      const shallow = createDefaultBin({
        gridX: 2,
        gridY: 2,
        useCustomU: true,
        customU,
        dividersX: 2,
        labelShelf: true,
        labelSide: 'north',
      });
      const sRes = generateBinMesh(shallow);
      const sRep = validateMesh(sRes.mesh);
      expect(sRep.isWatertight, `${customU}U watertight`).toBe(true);
      expect(sRep.degenerateTriangles, `${customU}U degenerate`).toBe(0);
      const sDiv = sRes.mesh.components!.find((c) => c.name.startsWith('divider_x'))!;
      let sMaxY = -Infinity;
      for (let i = sDiv.indexStart; i < sDiv.indexStart + sDiv.indexCount; i++) {
        const y = sRes.mesh.positions[sRes.mesh.indices[i] * 3 + 1];
        if (y > sMaxY) sMaxY = y;
      }
      expect(sMaxY, `${customU}U divider reaches back wall`).toBeGreaterThan(wallInnerY);
    }

    // All 4 label sides with perpendicular + parallel dividers, notched side wall, and recessed pocket stay watertight
    for (const side of ['north', 'south', 'east', 'west'] as const) {
      const notchSide = side === 'west' || side === 'east' ? 'south' : 'west';
      const multi = createDefaultBin({
        gridX: 3,
        gridY: 2,
        heightPreset: 'full',
        notches: {
          north: false,
          south: notchSide === 'south',
          east: false,
          west: notchSide === 'west',
        },
        dividersX: 3,
        dividersY: 2,
        labelShelf: true,
        labelSide: side,
        labelText: 'M8',
      });
      const mRes = generateBinMesh(multi, { mode: 'recessed', embossHeightMm: 0.4 });
      const mRep = validateMesh(mRes.mesh);
      expect(mRep.isWatertight, `${side} recessed watertight`).toBe(true);
      expect(mRep.degenerateTriangles, `${side} recessed degenerate`).toBe(0);
      for (const cv of mRep.componentVolumes ?? []) {
        expect(cv.signedVolumeMm3, `${side}:${cv.name} positive volume`).toBeGreaterThan(0);
      }
    }

    // Parallel divider tucked under label shelf (1x1 with dividersY=4) contours cleanly too
    const parallelBin = createDefaultBin({
      gridX: 1,
      gridY: 1,
      heightPreset: 'full',
      dividersY: 4,
      labelShelf: true,
      labelSide: 'north',
    });
    const pRes = generateBinMesh(parallelBin);
    const pRep = validateMesh(pRes.mesh);
    expect(pRep.isWatertight).toBe(true);
    expect(pRep.degenerateTriangles).toBe(0);
    for (const cv of pRep.componentVolumes ?? []) {
      expect(cv.signedVolumeMm3, `parallel:${cv.name} positive volume`).toBeGreaterThan(0);
    }
  });

  it('maintains positive stacking lip radial clearance across upper base bevel dz = 0.8..4.4 mm', () => {
    const baseFootHalf = GF.PITCH / 2 - GF.CLEARANCE_XY / 2; // 20.75 mm
    const upperFootInset = (dz: number): number => {
      if (dz <= GF.FOOT_Z1) {
        const t = dz / GF.FOOT_Z1;
        return GF.FOOT_INSET_BOTTOM + t * (GF.FOOT_INSET_MID - GF.FOOT_INSET_BOTTOM);
      }
      if (dz <= GF.FOOT_Z2) {
        return GF.FOOT_INSET_MID;
      }
      const t = Math.min(1, (dz - GF.FOOT_Z2) / (GF.FOOT_Z3 - GF.FOOT_Z2));
      return GF.FOOT_INSET_MID + t * (GF.FOOT_INSET_TOP - GF.FOOT_INSET_MID);
    };
    const lowerLipInnerInset = (dz: number): number => {
      // Measured inward from the outer bin wall (41.75 mm)
      if (dz <= GF.LIP_VERT_BOTTOM_Z) {
        return GF.LIP_SHELF_INSET;
      }
      if (dz <= GF.LIP_INNER_BEVEL_Z) {
        return GF.LIP_INNER_BEVEL_INSET;
      }
      const t = Math.min(1, (dz - GF.LIP_INNER_BEVEL_Z) / (GF.LIP_HEIGHT - GF.LIP_INNER_BEVEL_Z));
      return GF.LIP_INNER_BEVEL_INSET + t * (GF.LIP_TOP_FLAT - GF.LIP_INNER_BEVEL_INSET);
    };

    // Upper bin sits at z = bodyHeight + 0.1 mm (STACK_OVERLAP = 4.3, LIP_HEIGHT = 4.4 -> 0.1 mm vertical gap)
    const seatZ = GF.LIP_HEIGHT - GF.STACK_OVERLAP; // 0.1 mm
    for (const dz of [0.8, 1.5, 2.5, 3.0, 3.5, 4.0, 4.3, 4.4]) {
      const upperRadius = baseFootHalf - upperFootInset(dz - seatZ);
      const lipInnerRadius = baseFootHalf - lowerLipInnerInset(dz);
      expect(lipInnerRadius - upperRadius, `clearance at dz=${dz}`).toBeGreaterThan(0.04);
    }
  });

  it('protects Floor Scoop from overshooting shallow 2U notched walls and from colliding with South Label Shelf', () => {
    const shallowNotched = createDefaultBin({
      gridX: 2,
      gridY: 2,
      useCustomU: true,
      customU: 2,
      notches: { north: false, south: true, east: false, west: false },
      floorScoop: true,
      floorScoopRadius: 18,
    });
    const shallowRes = generateBinMesh(shallowNotched);
    const shallowRep = validateMesh(shallowRes.mesh);
    expect(shallowRep.isWatertight).toBe(true);
    expect(shallowRep.bounds.maxZ).toBeLessThanOrEqual(shallowRes.metrics.totalHeight + 0.02);

    const southLabelAndScoop = createDefaultBin({
      gridX: 2,
      gridY: 2,
      heightPreset: 'half',
      labelShelf: true,
      labelSide: 'south',
      labelText: 'FRONT',
      floorScoop: true,
      floorScoopRadius: 18,
    });
    const southRes = generateBinMesh(southLabelAndScoop);
    const southRep = validateMesh(southRes.mesh);
    expect(southRep.isWatertight).toBe(true);
    for (const cv of southRep.componentVolumes ?? []) {
      expect(cv.signedVolumeMm3, `${cv.name} positive volume`).toBeGreaterThan(0);
    }
  });

  it('sanitizes holed, disconnected, and out-of-bounds polyomino cell arrays cleanly without throwing', () => {
    // 3x3 ring with center hole [1,1] missing + disconnected island at [6,6] + out-of-bounds [9,9]
    const dirtyBin = createDefaultBin({
      gridX: 3,
      gridY: 3,
      cells: [
        [0, 0], [1, 0], [2, 0],
        [0, 1],         [2, 1],
        [0, 2], [1, 2], [2, 2],
        [6, 6], [9, 9],
      ],
      labelShelf: true,
      labelText: 'RING',
      floorScoop: true,
      dividersX: 2,
    });
    const res = generateBinMesh(dirtyBin);
    const rep = validateMesh(res.mesh);
    expect(rep.isWatertight).toBe(true);
    expect(rep.signedVolumeMm3).toBeGreaterThan(0);
    for (const cv of rep.componentVolumes ?? []) {
      expect(cv.signedVolumeMm3, `${cv.name} outward winding`).toBeGreaterThan(0);
    }
  });

  it('generates watertight outward-wound floor scoops with smooth G1 corner blends across adjoining walls, 1x1 all-4-wall, tapered, and L-shapes', () => {
    const cases = [
      { name: 'north-only', bin: createDefaultBin({ gridX: 2, gridY: 2, floorScoopSides: { north: true, south: false, east: false, west: false } }), expectedComps: 1 },
      { name: 'east-only', bin: createDefaultBin({ gridX: 3, gridY: 2, floorScoopSides: { north: false, south: false, east: true, west: false } }), expectedComps: 1 },
      { name: 'west-only-tapered', bin: createDefaultBin({ gridX: 2, gridY: 3, floorScoopFull: false, floorScoopSides: { north: false, south: false, east: false, west: true } }), expectedComps: 1 },
      { name: 'adjoining-north-east', bin: createDefaultBin({ gridX: 1, gridY: 2, floorScoopRadius: 12, floorScoopSides: { north: true, south: false, east: true, west: false } }), expectedComps: 1 },
      { name: 'adjoining-south-west-unequal-r', bin: createDefaultBin({ gridX: 2, gridY: 2, notches: { north: false, south: true, east: false, west: false }, floorScoopRadius: 14, floorScoopSides: { north: false, south: true, east: false, west: true } }), expectedComps: 1 },
      { name: 'opposite-north-south', bin: createDefaultBin({ gridX: 2, gridY: 2, floorScoopSides: { north: true, south: true, east: false, west: false } }), expectedComps: 2 },
      { name: 'all-4-walls-1x1', bin: createDefaultBin({ gridX: 1, gridY: 1, floorScoopRadius: 18, floorScoopSides: { north: true, south: true, east: true, west: true } }), expectedComps: 1 },
      {
        name: 'all-4-walls-L-shape',
        bin: createDefaultBin({
          gridX: 3,
          gridY: 3,
          cells: [[0, 0], [1, 0], [2, 0], [0, 1], [0, 2]],
          floorScoopSides: { north: true, south: true, east: true, west: true },
          notches: { north: false, south: true, east: false, west: true },
          labelShelf: true,
          labelSide: 'east',
          labelText: 'PARTS',
        }),
        expectedComps: 1,
      },
    ];

    for (const tc of cases) {
      const res = generateBinMesh(tc.bin);
      const rep = validateMesh(res.mesh);
      expect(rep.isWatertight, `${tc.name} watertight`).toBe(true);
      expect(rep.openEdges, `${tc.name} openEdges`).toBe(0);
      expect(rep.nonManifoldEdges, `${tc.name} nonManifoldEdges`).toBe(0);
      expect(rep.degenerateTriangles, `${tc.name} degenerateTriangles`).toBe(0);
      expect(rep.signedVolumeMm3, `${tc.name} positive volume`).toBeGreaterThan(0);

      const scoopComps = (rep.componentVolumes ?? []).filter((cv) => cv.name.startsWith('floor_scoop'));
      expect(scoopComps.length, `${tc.name} scoop component count`).toBe(tc.expectedComps);
      for (const cv of rep.componentVolumes ?? []) {
        expect(cv.signedVolumeMm3, `${tc.name}:${cv.name} outward winding`).toBeGreaterThan(0);
      }

      // Bounds must remain strictly inside outer bin footprint
      expect(rep.bounds.sizeX).toBeCloseTo(tc.bin.gridX * 42 - 0.5, 2);
      expect(rep.bounds.sizeY).toBeCloseTo(tc.bin.gridY * 42 - 0.5, 2);
    }

    // Verify smooth floor arc in NE corner of adjoining North+East scoop (toe sweeps smoothly inside (innerHx-R, innerHy-R))
    const neRes = generateBinMesh(cases[3].bin);
    const neScoop = neRes.mesh.components!.find((c) => c.name === 'floor_scoop')!;
    const innerHx = (1 * GF.PITCH - GF.CLEARANCE_XY) / 2 - GF.WALL_THICKNESS;
    const innerHy = (2 * GF.PITCH - GF.CLEARANCE_XY) / 2 - GF.WALL_THICKNESS;
    const r = 12;
    let hasRoundedCornerToe = false;
    for (let i = neScoop.indexStart; i < neScoop.indexStart + neScoop.indexCount; i++) {
      const vi = neRes.mesh.indices[i] * 3;
      const x = neRes.mesh.positions[vi];
      const y = neRes.mesh.positions[vi + 1];
      const z = neRes.mesh.positions[vi + 2];
      // Floor toe vertices near GF.FLOOR_Z in the NE quadrant must round smoothly inward past (innerHx - r, innerHy - r)
      if (Math.abs(z - GF.FLOOR_Z) < 0.05 && x < innerHx - r - 0.3 && y < innerHy - r - 0.3) {
        hasRoundedCornerToe = true;
        break;
      }
    }
    expect(hasRoundedCornerToe).toBe(true);
  });
});
