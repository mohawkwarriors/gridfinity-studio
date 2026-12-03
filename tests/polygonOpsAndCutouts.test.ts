import { describe, expect, it } from 'vitest';
import { buildSingleBin3mf } from '../src/core/bambu3mfExporter';
import { BED_PRESETS, DEFAULT_LABEL_STYLE, createDefaultBin } from '../src/core/constants';
import { generateGhostPartMesh } from '../src/core/cutoutGeometry';
import { optimizeDrawerLayout } from '../src/core/drawerOptimizer';
import { computeBinDeckBoundary2D, generateBinMesh, getBinGeometryCacheKey } from '../src/core/geometry';
import { validateMesh } from '../src/core/meshValidator';
import {
  analyzeCutoutFit,
  autoFitBinForCutouts,
  buildMergedPocketContours,
  exactEdt2D,
  isPolygonSimple,
  polygonBounds,
  rotateCutoutsCW,
  transformPocketPolygon,
  triangulatePolygonWithHolesCCW,
} from '../src/core/polygonOps';
import { buildBinFilename, meshToBinaryStl } from '../src/core/stlExporter';
import type { BinConfig, CutoutPocket, Point2D } from '../src/core/types';
import { applyRedrawOverride } from '../src/ui/drawerGrid';

function makeRectPoly(w: number, h: number): Point2D[] {
  const hw = w / 2;
  const hh = h / 2;
  return [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
}

/** Realistic L-shaped digital caliper silhouette (centered, CCW, ~150 × 62 mm) */
function makeCaliperPoly(): Point2D[] {
  return [
    [-75, -10],
    [75, -10],
    [75, 6],
    [-35, 6],
    [-35, 32],
    [-55, 32],
    [-55, 10],
    [-75, 10],
  ];
}

function makePocket(overrides: Partial<CutoutPocket> = {}): CutoutPocket {
  return {
    id: overrides.id ?? 'pkt-1',
    partId: overrides.partId ?? 'part-1',
    name: overrides.name ?? 'Test Tool',
    polygon: overrides.polygon ?? makeRectPoly(50, 24),
    partHeightMm: overrides.partHeightMm ?? 16,
    x: overrides.x ?? 0,
    y: overrides.y ?? 0,
    rotationDeg: overrides.rotationDeg ?? 0,
    mirrored: overrides.mirrored ?? false,
    clearanceMm: overrides.clearanceMm ?? 0.8,
    depthMm: overrides.depthMm ?? 16,
    chamferMm: overrides.chamferMm ?? 1.0,
    fingerNotches: overrides.fingerNotches ?? [],
  };
}

function assertWatertightManifold(bin: BinConfig, expectCarvedPockets = true) {
  const { mesh, metrics } = generateBinMesh(bin, DEFAULT_LABEL_STYLE);
  const report = validateMesh(mesh);
  expect(report.hasNaNs).toBe(false);
  expect(report.isWatertight).toBe(true);
  expect(report.isManifold).toBe(true);
  expect(report.openEdges).toBe(0);
  expect(report.nonManifoldEdges).toBe(0);
  expect(report.degenerateTriangles).toBe(0);
  expect(report.signedVolumeMm3).toBeGreaterThan(1000);
  if (expectCarvedPockets && bin.cutouts && bin.cutouts.length > 0) {
    // Verify pocket floor vertices exist cleanly between GF.FLOOR_Z (7.0) and bodyHeight - 1.0
    let hasPocketFloorVert = false;
    for (let i = 2; i < mesh.positions.length; i += 3) {
      const z = mesh.positions[i];
      if (z >= 6.99 && z <= metrics.bodyHeight - 1.0) {
        hasPocketFloorVert = true;
        break;
      }
    }
    expect(hasPocketFloorVert).toBe(true);
  }
  return { mesh, metrics, report };
}

describe('polygonOps & solid-deck cutout geometry', () => {
  it('computes exact 2D Euclidean distance transform accurately', () => {
    const w = 9;
    const h = 9;
    const mask = new Uint8Array(w * h);
    mask[4 * w + 4] = 1; // Single center pixel (4, 4)
    const distSq = exactEdt2D(mask, w, h, 1);
    expect(distSq[4 * w + 4]).toBe(0);
    expect(distSq[4 * w + 7]).toBe(9);
    expect(distSq[1 * w + 0]).toBe(25); // dx=4, dy=3 -> 25
  });

  it('produces strictly simple CCW contours with morphological closing + overlapping finger notches', () => {
    const caliper = makePocket({
      polygon: makeCaliperPoly(),
      clearanceMm: 0.9,
      fingerNotches: [
        { id: 'fn-1', x: 10, y: -10, radiusMm: 10 },
        { id: 'fn-2', x: 10, y: 6, radiusMm: 10 },
        { id: 'fn-3', x: 14, y: 6, radiusMm: 9 }, // Intentionally overlapping notch!
      ],
    });
    const contours = buildMergedPocketContours([caliper]);
    expect(contours.length).toBe(1);
    expect(isPolygonSimple(contours[0].innerLoop)).toBe(true);
    const b = polygonBounds(contours[0].innerLoop);
    // Original caliper is 150 mm wide + 2 * 0.9 mm clearance ≈ 151.8 mm
    expect(b.width).toBeGreaterThan(151.0);
    expect(b.width).toBeLessThan(153.0);
  });

  it('triangulates multiple holes sharing the same visible outer corner without crossing bridges', () => {
    // Outer square [0..100]×[0..100] with two stacked holes whose rightmost edges both point at (100,100) / right edge
    const outer: Point2D[] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ];
    const outerVerts = [0, 1, 2, 3];
    const holeA: Point2D[] = [
      [20, 60],
      [45, 60],
      [45, 85],
      [20, 85],
    ];
    const holeB: Point2D[] = [
      [55, 60],
      [80, 60],
      [80, 85],
      [55, 85],
    ];
    const tris: Array<[number, number, number]> = [];
    triangulatePolygonWithHolesCCW(
      outer,
      outerVerts,
      [
        { pts: holeA, verts: [4, 5, 6, 7] },
        { pts: holeB, verts: [8, 9, 10, 11] },
      ],
      (a, b, c) => tris.push([a, b, c]),
    );
    // Outer (4) + 2 holes (4+4) + 2 bridges -> 4 + 8 + 2*2 - 2 = 14 triangles
    expect(tris.length).toBe(14);
    // Verify total area equals 100*100 - 2*(25*25) = 8750
    const allPts = [...outer, ...holeA, ...holeB];
    let area = 0;
    for (const [a, b, c] of tris) {
      const pa = allPts[a];
      const pb = allPts[b];
      const pc = allPts[c];
      const triArea = 0.5 * ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]));
      expect(triArea).toBeGreaterThan(0);
      area += triArea;
    }
    expect(area).toBeCloseTo(8750, 4);
  });

  it('generates watertight manifold solid-deck cutout bins for both stackable and flat non-stackable bins', () => {
    const pocket = makePocket({
      polygon: makeRectPoly(48, 28),
      depthMm: 18,
      chamferMm: 1.0,
      fingerNotches: [
        { id: 'fn-1', x: 0, y: -14, radiusMm: 9 },
        { id: 'fn-2', x: 0, y: 14, radiusMm: 9 },
      ],
    });

    const stackableBin = createDefaultBin({
      gridX: 3,
      gridY: 2,
      useCustomU: true,
      customU: 5,
      stackable: true,
      notches: { north: true, south: true, east: false, west: false }, // Must be safely suppressed!
      dividersX: 3,
      floorScoop: true,
      labelShelf: true,
      labelText: 'IGNORED',
      cutouts: [pocket],
    });
    const resStack = assertWatertightManifold(stackableBin);
    expect(resStack.metrics.labelShelfSuppressed).toBe(true);
    // Solid-deck 15%-infill weight estimate should be realistic (< 250g, not ~450g solid)
    expect(resStack.metrics.estimatedGrams).toBeGreaterThan(45);
    expect(resStack.metrics.estimatedGrams).toBeLessThan(240);

    const flatBin = createDefaultBin({
      gridX: 3,
      gridY: 2,
      useCustomU: true,
      customU: 4,
      stackable: false,
      cutouts: [pocket],
    });
    const resFlat = assertWatertightManifold(flatBin);
    // Non-stackable flat deck sits flush at bodyHeight = 4*7 = 28 mm
    expect(resFlat.report.bounds.maxZ).toBeCloseTo(28.0, 2);
  });

  it('generates watertight manifold meshes with 6 pockets and tight binary-searched chamfers', () => {
    const pockets: CutoutPocket[] = [];
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 3; c++) {
        pockets.push(
          makePocket({
            id: `p-${r}-${c}`,
            x: (c - 1) * 38,
            y: (r - 0.5) * 32,
            polygon: makeRectPoly(28, 22),
            depthMm: 12 + c * 3,
            chamferMm: 1.2,
          }),
        );
      }
    }
    const bin = createDefaultBin({
      gridX: 4,
      gridY: 2,
      useCustomU: true,
      customU: 5,
      stackable: true,
      cutouts: pockets,
    });
    assertWatertightManifold(bin);
  });

  it('auto-fits an L-shaped caliper into a tight L-shaped polyomino bin and generates a watertight mesh', () => {
    const caliperPocket = makePocket({
      id: 'caliper',
      name: 'Digital Calipers',
      polygon: makeCaliperPoly(),
      partHeightMm: 16,
      depthMm: 16,
      chamferMm: 1.0,
      fingerNotches: [{ id: 'fn-1', x: 25, y: 0, radiusMm: 10 }],
    });

    const seedBin = createDefaultBin({
      gridX: 4,
      gridY: 2,
      useCustomU: true,
      customU: 4,
      stackable: true,
      cutouts: [caliperPocket],
    });

    const fitPoly = autoFitBinForCutouts(seedBin, 'polyomino', computeBinDeckBoundary2D);
    expect(fitPoly.fits).toBe(true);
    expect(fitPoly.cells).toBeDefined();
    // An L-shaped caliper should require strictly fewer cells than its full bounding rectangle
    expect(fitPoly.cells!.length).toBeLessThan(fitPoly.gridX * fitPoly.gridY);

    const polyBin = createDefaultBin({
      ...seedBin,
      gridX: fitPoly.gridX,
      gridY: fitPoly.gridY,
      cells: fitPoly.cells,
      customU: fitPoly.suggestedU,
      useCustomU: true,
      cutouts: fitPoly.cutouts,
    });
    const { mesh } = assertWatertightManifold(polyBin);

    // Export binary STL & Bambu 3MF cleanly
    const stl = meshToBinaryStl(mesh, 'Calipers');
    expect(stl.byteLength).toBe(84 + (mesh.indices.length / 3) * 50);
    expect(buildBinFilename(polyBin)).toContain('_cutout.stl');
    expect(buildBinFilename(polyBin)).not.toContain('_div');

    const threeMf = buildSingleBin3mf(polyBin, mesh, BED_PRESETS.medium, DEFAULT_LABEL_STYLE);
    expect(threeMf.bytes.byteLength).toBeGreaterThan(200);
  });

  it('safely handles overlapping different-depth pockets, over-deep clamping, and out-of-bounds rejection', () => {
    const overlapping = createDefaultBin({
      gridX: 3,
      gridY: 2,
      useCustomU: true,
      customU: 3, // bodyHeight = 21 mm, max depth = 14 mm
      stackable: true,
      cutouts: [
        makePocket({ id: 'a', x: -10, y: 0, polygon: makeRectPoly(30, 20), depthMm: 35 }), // Over-deep!
        makePocket({ id: 'b', x: 10, y: 0, polygon: makeRectPoly(30, 20), depthMm: 10 }), // Overlaps 'a' with different depth!
        makePocket({ id: 'oob', x: 120, y: 0, polygon: makeRectPoly(30, 20), depthMm: 12 }), // Out of bounds!
      ],
    });
    assertWatertightManifold(overlapping);
    const issues = analyzeCutoutFit(overlapping, computeBinDeckBoundary2D(overlapping));
    expect(issues.some((i) => i.kind === 'depth_clamped')).toBe(true);
    expect(issues.some((i) => i.kind === 'pocket_overlap')).toBe(true);
    expect(issues.some((i) => i.kind === 'out_of_bounds')).toBe(true);
  });

  it('preserves CCW winding on mirrored ghost meshes and 4x CW rotation round-trips identically', () => {
    const p = makePocket({
      x: 14.5,
      y: -8.25,
      rotationDeg: 30,
      mirrored: true,
      fingerNotches: [{ id: 'fn-1', x: 10, y: 4, radiusMm: 9 }],
    });
    const poly = transformPocketPolygon(p);
    expect(isPolygonSimple(poly)).toBe(true);

    const ghost = generateGhostPartMesh(p, 28)!;
    expect(ghost).not.toBeNull();
    const ghostReport = validateMesh(ghost);
    expect(ghostReport.isWatertight).toBe(true);
    expect(ghostReport.isManifold).toBe(true);
    expect(ghostReport.signedVolumeMm3).toBeGreaterThan(100);
    // Ghost bottom sits +0.05 mm above zPocketFloor (28 - 16 = 12) to avoid z-fighting
    expect(ghostReport.bounds.minZ).toBeCloseTo(12.05, 2);

    // 4× 90° CW rotation returns to exact starting state and leaves part-local notches untouched
    let rot = [p];
    for (let i = 0; i < 4; i++) rot = rotateCutoutsCW(rot)!;
    expect(rot[0].x).toBeCloseTo(p.x, 2);
    expect(rot[0].y).toBeCloseTo(p.y, 2);
    expect(rot[0].rotationDeg).toBeCloseTo(p.rotationDeg, 2);
    expect(rot[0].fingerNotches[0].x).toBe(10);
    expect(rot[0].fingerNotches[0].y).toBe(4);
  });

  it('rotates cutouts in optimizeDrawerLayout, protects them in applyRedrawOverride, and invalidates cache keys', () => {
    const cutoutBin = createDefaultBin({
      id: 'cut-1',
      name: 'Calipers Tray',
      gridX: 4,
      gridY: 2,
      drawerX: 0,
      drawerY: 0,
      cutouts: [makePocket({ x: 18, y: -5, rotationDeg: 0 })],
    });
    const key1 = getBinGeometryCacheKey(cutoutBin);
    const movedBin = { ...cutoutBin, cutouts: [{ ...cutoutBin.cutouts![0], x: 22 }] };
    expect(getBinGeometryCacheKey(movedBin)).not.toBe(key1);

    // Force optimizeDrawerLayout to rotate 4×2 into a 2×4 drawer!
    const opt = optimizeDrawerLayout([cutoutBin], 2, 4);
    expect(opt.placedCount).toBe(1);
    expect(opt.bins[0].gridX).toBe(2);
    expect(opt.bins[0].gridY).toBe(4);
    // 1 CW turn: (18, -5) -> (-5, -18), rotationDeg 0 -> 270
    expect(opt.bins[0].cutouts![0].x).toBeCloseTo(-5, 1);
    expect(opt.bins[0].cutouts![0].y).toBeCloseTo(-18, 1);
    expect(opt.bins[0].cutouts![0].rotationDeg).toBe(270);

    // Neighbor redraw attempting to carve into a cutout bin is safely blocked
    const neighbor = createDefaultBin({ id: 'n-1', gridX: 2, gridY: 2, drawerX: 4, drawerY: 0 });
    const blocked = applyRedrawOverride(
      [cutoutBin, neighbor],
      'n-1',
      [
        [3, 0],
        [4, 0],
      ],
      6,
      4,
    );
    expect(blocked).toBeNull();
  });
});
