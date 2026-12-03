import { describe, expect, it } from 'vitest';
import { createDefaultBin } from '../src/core/constants';
import { autofillDrawerGrid, optimizeDrawerLayout } from '../src/core/drawerOptimizer';
import { generateBinMesh } from '../src/core/geometry';
import { validateMesh } from '../src/core/meshValidator';
import {
  classifyCustomShapeKind,
  describeBinShape,
  fillInteriorHoles,
  rotateCellsCW,
} from '../src/core/shapeUtils';
import { sanitizeProjectState } from '../src/core/stateSanitizer';
import { buildBinFilename } from '../src/core/stlExporter';
import type { CellCoord } from '../src/core/types';
import {
  applyRedrawOverride,
  findOpenDrawerSlot,
  isDrawerCellsFree,
} from '../src/ui/drawerGrid';
import {
  buildPolyominoNotchRects,
  buildPolyominoSvgPath,
} from '../src/ui/polySvg';
import {
  getCenteredSingleOrigin,
  toggleSingleShapeCell,
} from '../src/ui/singleShapeGrid';

describe('Custom Polyomino Gridfinity Trays (L-shapes, T-shapes, U-shapes, Z-shapes, +)', () => {
  it('generates 100% watertight manifold meshes for L-shapes across all 4 rotations', () => {
    let cells: CellCoord[] = [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
    ];
    let gridX = 3;
    let gridY = 2;

    for (let rot = 0; rot < 4; rot++) {
      const bin = createDefaultBin({
        gridX,
        gridY,
        cells,
        heightPreset: rot % 2 === 0 ? 'full' : 'half',
        stackable: true,
        notches: { north: rot === 1, south: true, east: rot === 2, west: false },
      });

      expect(classifyCustomShapeKind(bin)).toBe('L');
      const { mesh, metrics } = generateBinMesh(bin);
      const report = validateMesh(mesh);

      expect(report.isWatertight, `L rot=${rot} watertight`).toBe(true);
      expect(report.openEdges, `L rot=${rot} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `L rot=${rot} nonManifoldEdges`).toBe(0);
      expect(report.degenerateTriangles, `L rot=${rot} degenerateTriangles`).toBe(0);
      expect(report.signedVolumeMm3).toBeGreaterThan(0);
      expect(report.bounds.sizeX).toBeCloseTo(gridX * 42 - 0.5, 2);
      expect(report.bounds.sizeY).toBeCloseTo(gridY * 42 - 0.5, 2);
      expect(report.bounds.maxZ).toBeCloseTo(metrics.totalHeight, 2);

      // Volume of a 4-cell L-shape must be strictly less than a full 3x2 (6-cell) bin
      const fullRect = generateBinMesh(
        createDefaultBin({ gridX, gridY, heightPreset: bin.heightPreset, stackable: true }),
      );
      expect(metrics.volumeCm3).toBeLessThan(fullRect.metrics.volumeCm3);

      const next = rotateCellsCW(cells, gridX, gridY);
      cells = next.cells;
      gridX = next.gridX;
      gridY = next.gridY;
    }
  });

  it('generates watertight manifold meshes for T, U, Z, and Plus (+) shapes with concave corners', () => {
    const shapes: Array<{ name: string; gridX: number; gridY: number; cells: CellCoord[]; kind: string }> = [
      {
        name: 'T-shape',
        gridX: 3,
        gridY: 2,
        cells: [[0, 1], [1, 1], [2, 1], [1, 0]],
        kind: 'T',
      },
      {
        name: 'U-shape',
        gridX: 3,
        gridY: 2,
        cells: [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1]],
        kind: 'U',
      },
      {
        name: 'Z-shape',
        gridX: 3,
        gridY: 2,
        cells: [[0, 1], [1, 1], [1, 0], [2, 0]],
        kind: 'Custom',
      },
      {
        name: 'Plus-shape',
        gridX: 3,
        gridY: 3,
        cells: [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]],
        kind: '+',
      },
    ];

    for (const s of shapes) {
      const bin = createDefaultBin({
        gridX: s.gridX,
        gridY: s.gridY,
        cells: s.cells,
        heightPreset: 'half',
        stackable: true,
        notches: { north: true, south: true, east: true, west: true },
      });

      expect(classifyCustomShapeKind(bin), s.name).toBe(s.kind);
      const { mesh } = generateBinMesh(bin);
      const report = validateMesh(mesh);

      expect(report.isWatertight, `${s.name} watertight`).toBe(true);
      expect(report.openEdges, `${s.name} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `${s.name} nonManifold`).toBe(0);
      expect(report.signedVolumeMm3, `${s.name} positive volume`).toBeGreaterThan(0);
      expect(report.bounds.sizeX).toBeCloseTo(s.gridX * 42 - 0.5, 2);
      expect(report.bounds.sizeY).toBeCloseTo(s.gridY * 42 - 0.5, 2);
    }
  });

  it('clips interior dividers, floor scoop, and back label shelf cleanly inside an L-shape', () => {
    const lBin = createDefaultBin({
      gridX: 3,
      gridY: 2,
      cells: [[0, 0], [1, 0], [2, 0], [0, 1]],
      heightPreset: 'full',
      stackable: true,
      dividersX: 3,
      dividersY: 2,
      floorScoop: true,
      labelShelf: true,
    });

    const { mesh, metrics } = generateBinMesh(lBin);
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    expect(report.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(report.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);
    expect(report.bounds.maxZ).toBeCloseTo(metrics.totalHeight, 2);
    expect(buildBinFilename(lBin)).toContain('l_3x2_4u');
    expect(describeBinShape(lBin)).toBe('L 3×2');
  });

  it('supports interlocking L-shapes in drawer collision checks, Autofill, and 4-way Optimize', () => {
    // L-shape occupying (0,0), (1,0), (0,1) inside a 3x2 drawer
    const l1 = createDefaultBin({
      id: 'l1',
      gridX: 2,
      gridY: 2,
      cells: [[0, 0], [1, 0], [0, 1]],
      drawerX: 0,
      drawerY: 0,
    });
    // Inverted L-shape occupying (1,1), (2,1), (2,0) — nests right into l1's empty crook (1,1)!
    const l2Cells: CellCoord[] = [[0, 1], [1, 1], [1, 0]];
    const l2Abs: CellCoord[] = l2Cells.map(([cx, cy]) => [1 + cx, 0 + cy]);
    expect(isDrawerCellsFree([l1], 3, 2, l2Abs)).toBe(true);

    const slot = findOpenDrawerSlot([l1], 3, 2, 2, 2, undefined, l2Cells);
    expect(slot).toEqual({ x: 1, y: 0 });

    // Autofill fills the empty crook cell (1,1) + column 2 to reach 100% coverage!
    const af = autofillDrawerGrid([l1], 3, 2, {
      strategy: 'balanced',
      replaceExisting: false,
      maxBedUnits: 4,
      heightPreset: 'half',
      stackable: true,
    });
    expect(af.filledCells).toBe(6);
    expect(af.totalCells).toBe(6);

    // Optimize packs two identical L-shapes tightly inside 3x2 by rotating one 180°!
    const l1Copy = createDefaultBin({
      id: 'l2',
      gridX: 2,
      gridY: 2,
      cells: [[0, 0], [1, 0], [0, 1]],
      drawerX: null,
      drawerY: null,
    });
    const opt = optimizeDrawerLayout([l1, l1Copy], 3, 2);
    expect(opt.placedCount).toBe(2);
    expect(opt.unplacedCount).toBe(0);
    expect(opt.filledCells).toBe(6);
  });

  it('fills interior holes and sanitizes custom shape payloads cleanly', () => {
    // 3x3 ring missing center (1,1) -> fillInteriorHoles closes the center cell into 9 cells
    const ring: CellCoord[] = [
      [0, 0], [1, 0], [2, 0],
      [0, 1],         [2, 1],
      [0, 2], [1, 2], [2, 2],
    ];
    expect(fillInteriorHoles(ring)).toHaveLength(9);

    const sanitized = sanitizeProjectState({
      mode: 'multi',
      previewMode: 'selected',
      bins: [
        {
          id: 'my-l',
          gridX: 2,
          gridY: 2,
          cells: [[0, 0], [1, 0], [0, 1]],
          drawerX: 0,
          drawerY: 0,
        },
        {
          id: 'bad-disconnected',
          gridX: 3,
          gridY: 1,
          cells: [[0, 0], [2, 0]], // disconnected -> ignored, falls back to 3x1 rect
          drawerX: 0,
          drawerY: 2,
        },
      ],
    });

    expect(sanitized.previewMode).toBe('drawer');
    expect(sanitized.bins[0].cells).toEqual([[0, 0], [1, 0], [0, 1]]);
    expect(sanitized.bins[1].cells).toBeUndefined();
  });

  it('supports Single-Bin cell carving, extending, connectivity guards, and custom shapes', () => {
    const rect2x2 = createDefaultBin({ gridX: 2, gridY: 2 });
    const { ox, oy } = getCenteredSingleOrigin(rect2x2); // (2, 2) on 7x7

    // Carve top-right cell -> 3-cell L-shape
    const carved = toggleSingleShapeCell(rect2x2, ox + 1, oy + 1);
    expect(carved.ok).toBe(true);
    if (carved.ok) {
      expect(carved.action).toBe('removed');
      expect(carved.gridX).toBe(2);
      expect(carved.gridY).toBe(2);
      expect(carved.cells).toEqual([
        [0, 0],
        [1, 0],
        [0, 1],
      ]);
    }

    // Extend adjacent cell to the right of 2x2 -> 5-cell custom L 3x2
    const extended = toggleSingleShapeCell(rect2x2, ox + 2, oy);
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(extended.action).toBe('added');
      expect(extended.gridX).toBe(3);
      expect(extended.gridY).toBe(2);
      expect(extended.cells).toHaveLength(5);
    }

    // Clicking a disconnected empty cell is safely rejected
    const farClick = toggleSingleShapeCell(rect2x2, 0, 0);
    expect(farClick.ok).toBe(false);

    // Removing the middle bridge of a 3x1 would disconnect it -> safely rejected
    const bar3x1 = createDefaultBin({ gridX: 3, gridY: 1 });
    const barOrigin = getCenteredSingleOrigin(bar3x1);
    const splitAttempt = toggleSingleShapeCell(bar3x1, barOrigin.ox + 1, barOrigin.oy);
    expect(splitAttempt.ok).toBe(false);

    // Removing the sole cell of a 1x1 is safely rejected
    const oneByOne = createDefaultBin({ gridX: 1, gridY: 1 });
    const oneOrigin = getCenteredSingleOrigin(oneByOne);
    expect(toggleSingleShapeCell(oneByOne, oneOrigin.ox, oneOrigin.oy).ok).toBe(false);

    // Common painted polyomino shapes build watertight meshes
    const commonShapes: Array<{ title: string; gridX: number; gridY: number; cells: CellCoord[] }> = [
      { title: 'L-shape (3×2)', gridX: 3, gridY: 2, cells: [[0, 0], [1, 0], [2, 0], [0, 1]] },
      { title: 'T-shape (3×2)', gridX: 3, gridY: 2, cells: [[1, 0], [0, 1], [1, 1], [2, 1]] },
      { title: 'U-shape (3×2)', gridX: 3, gridY: 2, cells: [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1]] },
      { title: 'Plus shape (3×3)', gridX: 3, gridY: 3, cells: [[1, 0], [0, 1], [1, 1], [2, 1], [1, 2]] },
    ];
    for (const shape of commonShapes) {
      const bin = createDefaultBin({
        gridX: shape.gridX,
        gridY: shape.gridY,
        cells: shape.cells,
        heightPreset: 'half',
        stackable: true,
      });
      const { mesh } = generateBinMesh(bin);
      expect(validateMesh(mesh).isWatertight, shape.title).toBe(true);
    }
  });

  it('redraws a bin in-place and carves or deletes overridden neighboring bins on the same layer', () => {
    const binA = createDefaultBin({
      id: 'bin-a',
      name: '2×2 Tray',
      gridX: 2,
      gridY: 2,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    });
    const binB = createDefaultBin({
      id: 'bin-b',
      name: '2×2 Tray',
      gridX: 2,
      gridY: 2,
      notches: { north: true, south: true, east: false, west: false },
      drawerX: 2,
      drawerY: 0,
      drawerLayer: 0,
    });
    const binC = createDefaultBin({
      id: 'bin-c',
      name: '1×1 Tray',
      gridX: 1,
      gridY: 1,
      drawerX: 4,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l2Bin = createDefaultBin({
      id: 'bin-l2',
      name: '2×2 Tray',
      gridX: 2,
      gridY: 2,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 1,
    });

    // 1. Redraw binA into (0,0)-(2,0)-(3,0) -> carves bottom row of binB into L·3 (wait: (2,1),(3,1),(3,0) = L·3? no (2,0) & (3,0) removed -> leaves (2,1),(3,1) = 2x1!)
    // Actually let's redraw binA to cover (0,0),(1,0),(2,0),(0,1),(1,1) -> carves (2,0) from binB turning binB into L·3!
    const res1 = applyRedrawOverride(
      [binA, binB, binC, l2Bin],
      'bin-a',
      [[0, 0], [1, 0], [2, 0], [0, 1], [1, 1]],
      6,
      4,
    )!;
    expect(res1).not.toBeNull();
    expect(res1.deletedBinIds).toEqual([]);
    expect(res1.modifiedBinIds).toEqual(['bin-a', 'bin-b']);

    const nextA = res1.bins.find((b) => b.id === 'bin-a')!;
    expect(nextA).toMatchObject({ drawerX: 0, drawerY: 0, gridX: 3, gridY: 2 });
    expect(nextA.cells).toHaveLength(5);

    const nextB = res1.bins.find((b) => b.id === 'bin-b')!;
    expect(nextB).toMatchObject({ drawerX: 2, drawerY: 0, gridX: 2, gridY: 2 });
    expect(nextB.cells).toEqual([[1, 0], [0, 1], [1, 1]]);
    expect(nextB.name).toBe('L 2×2 Tray');
    // South wall of binB is now 1u, so south notch was automatically clamped off
    expect(nextB.notches.south).toBe(false);
    expect(nextB.notches.north).toBe(true);

    // Layer 2 bin must remain untouched when Layer 1 is redrawn
    expect(res1.bins.find((b) => b.id === 'bin-l2')).toMatchObject({
      drawerX: 0,
      drawerY: 0,
      gridX: 2,
      gridY: 2,
      drawerLayer: 1,
    });

    // 2. Redrawing binA across binC completely deletes binC
    const res2 = applyRedrawOverride(
      res1.bins,
      'bin-a',
      [[2, 0], [3, 0], [4, 0]],
      6,
      4,
    )!;
    expect(res2.deletedBinIds).toEqual(['bin-c']);
    expect(res2.bins.find((b) => b.id === 'bin-c')).toBeUndefined();
    // binB lost (3,0) -> shrinks to 2x1 at (2,1)
    const afterB = res2.bins.find((b) => b.id === 'bin-b')!;
    expect(afterB).toMatchObject({ drawerX: 2, drawerY: 1, gridX: 2, gridY: 1, cells: undefined });
    expect(res2.bins.find((b) => b.id === 'bin-a')).toMatchObject({
      drawerX: 2,
      drawerY: 0,
      gridX: 3,
      gridY: 1,
      cells: undefined,
    });

    // 3. Slicing a 3x1 neighbor through its middle keeps the largest connected component
    const bar = createDefaultBin({
      id: 'bar-1',
      gridX: 3,
      gridY: 1,
      drawerX: 0,
      drawerY: 2,
      drawerLayer: 0,
    });
    const cutter = createDefaultBin({
      id: 'cutter-1',
      gridX: 1,
      gridY: 1,
      drawerX: 1,
      drawerY: 1,
      drawerLayer: 0,
    });
    const res3 = applyRedrawOverride(
      [bar, cutter],
      'cutter-1',
      [[1, 1], [1, 2]],
      6,
      4,
    )!;
    const slicedBar = res3.bins.find((b) => b.id === 'bar-1')!;
    expect(slicedBar.gridX).toBe(1);
    expect(slicedBar.gridY).toBe(1);
    expect(slicedBar.cells).toBeUndefined();
  });

  it('traces clean closed SVG paths with concentric convex/concave arcs and notches for polyominoes', () => {
    // 7u stepped polyomino (missing top-left (0,2) and bottom-right (2,0))
    const stepped7u: CellCoord[] = [
      [0, 0], [1, 0],
      [0, 1], [1, 1], [2, 1],
              [1, 2], [2, 2],
    ];
    const cellW = 36;
    const cellH = 36;
    const gap = 3;
    const boxW = 3 * cellW + 2 * gap;
    const boxH = 3 * cellH + 2 * gap;

    const fillPath = buildPolyominoSvgPath(stepped7u, 3, 3, cellW, cellH, gap, 0, 5, 2.5);
    expect(fillPath.startsWith('M ')).toBe(true);
    expect(fillPath.endsWith(' Z')).toBe(true);

    // 7u stepped shape has 8 exterior corners: 6 convex (sweep=0) and 2 concave (sweep=1)
    const convexArcs = fillPath.match(/A [0-9.]+ [0-9.]+ 0 0 0 /g) ?? [];
    const concaveArcs = fillPath.match(/A [0-9.]+ [0-9.]+ 0 0 1 /g) ?? [];
    expect(convexArcs).toHaveLength(6);
    expect(concaveArcs).toHaveLength(2);

    // Concentric selection stroke (inset=1) stays strictly within [1, box-1]
    const strokePath = buildPolyominoSvgPath(stepped7u, 3, 3, cellW, cellH, gap, 1, 4, 3.5);
    const coords = [...strokePath.matchAll(/[ML] ([0-9.]+) ([0-9.]+)/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    expect(coords.length).toBeGreaterThan(0);
    for (const [x, y] of coords) {
      expect(x).toBeGreaterThanOrEqual(1 - 1e-6);
      expect(x).toBeLessThanOrEqual(boxW - 1 + 1e-6);
      expect(y).toBeGreaterThanOrEqual(1 - 1e-6);
      expect(y).toBeLessThanOrEqual(boxH - 1 + 1e-6);
    }

    // L-shape has 5 convex and 1 concave corner
    const lCells: CellCoord[] = [[0, 0], [1, 0], [0, 1]];
    const lPath = buildPolyominoSvgPath(lCells, 2, 2, cellW, cellH, gap, 0, 5, 2.5);
    expect(lPath.match(/A [0-9.]+ [0-9.]+ 0 0 0 /g)).toHaveLength(5);
    expect(lPath.match(/A [0-9.]+ [0-9.]+ 0 0 1 /g)).toHaveLength(1);

    // Notches only appear on enabled walls of length >= 2u
    const notches = buildPolyominoNotchRects(
      stepped7u,
      3,
      3,
      cellW,
      cellH,
      gap,
      { north: true, south: false, east: true, west: false },
    );
    expect(notches).toHaveLength(2);
    expect(notches.every((r) => r.width > 0 && r.height > 0)).toBe(true);
  });
});
