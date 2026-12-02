import { describe, expect, it } from 'vitest';
import { createDefaultBin } from '../src/core/constants';
import { autofillDrawerGrid, optimizeDrawerLayout } from '../src/core/drawerOptimizer';
import { generateBinMesh } from '../src/core/geometry';
import { validateMesh } from '../src/core/meshValidator';
import { getCellSupportMap } from '../src/core/layerUtils';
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
  computeResizedBinShape,
  findOpenDrawerSlot,
  isDrawerCellsFree,
} from '../src/ui/drawerGrid';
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

  it('resizes rectangular and custom bins in-place on the drawer grid with collision and Layer 2 guards', () => {
    const rect = createDefaultBin({
      id: 'rect-1',
      gridX: 2,
      gridY: 2,
      drawerX: 1,
      drawerY: 1,
      drawerLayer: 0,
    });
    const obstacle = createDefaultBin({
      id: 'obs-1',
      gridX: 1,
      gridY: 2,
      drawerX: 4,
      drawerY: 1,
      drawerLayer: 0,
    });
    const layerBins = [rect, obstacle];

    // Drag East handle right by +3 -> stops at obstacle at x=4 -> 3x2 at (1,1)
    const eastRes = computeResizedBinShape(rect, 'e', 3, 0, layerBins, 6, 4, 0);
    expect(eastRes).toMatchObject({ drawerX: 1, drawerY: 1, gridX: 3, gridY: 2, cells: undefined });

    // Drag West handle left by -1 -> shifts drawerX to 0, grows to 3x2
    const westRes = computeResizedBinShape(rect, 'w', -1, 0, layerBins, 6, 4, 0);
    expect(westRes).toMatchObject({ drawerX: 0, drawerY: 1, gridX: 3, gridY: 2, cells: undefined });

    // Drag South-West corner inward (+1, +1) -> shrinks to 1x1 at (2,2)
    const shrinkRes = computeResizedBinShape(rect, 'sw', 1, 1, layerBins, 6, 4, 0);
    expect(shrinkRes).toMatchObject({ drawerX: 2, drawerY: 2, gridX: 1, gridY: 1, cells: undefined });

    // Custom L-shape stretches South-East while preserving L cutout, and collapses cleanly to rect when trimmed
    const lBin = createDefaultBin({
      id: 'l-1',
      gridX: 3,
      gridY: 3,
      cells: [
        [0, 0], [1, 0],
        [0, 1], [1, 1], [2, 1],
        [0, 2], [1, 2], [2, 2],
      ],
      drawerX: 1,
      drawerY: 1,
      drawerLayer: 0,
    });
    const lGrowEast = computeResizedBinShape(lBin, 'e', 1, 0, [lBin], 6, 5, 0);
    expect(lGrowEast?.gridX).toBe(4);
    expect(lGrowEast?.gridY).toBe(3);
    expect(lGrowEast?.cells).toHaveLength(10);

    const lTrimEast = computeResizedBinShape(lBin, 'e', -1, 0, [lBin], 6, 5, 0);
    expect(lTrimEast).toMatchObject({ drawerX: 1, drawerY: 1, gridX: 2, gridY: 3, cells: undefined });

    // Layer 2 resizing respects stackable Layer 1 support and allows shrinking an unsupported L2 bin onto valid cells
    const l1Stackable = createDefaultBin({
      id: 'l1-ok',
      gridX: 2,
      gridY: 2,
      heightPreset: 'half',
      stackable: true,
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l1Blocked = createDefaultBin({
      id: 'l1-no',
      gridX: 2,
      gridY: 2,
      heightPreset: 'full',
      stackable: false,
      drawerX: 2,
      drawerY: 0,
      drawerLayer: 0,
    });
    const l2Bin = createDefaultBin({
      id: 'l2-1',
      gridX: 1,
      gridY: 2,
      heightPreset: 'half',
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 1,
    });
    const supMap = getCellSupportMap([l1Stackable, l1Blocked], 4, 2);

    // Growing L2 East by +3 stops at x=1 (2x2) because x=2 is full-height non-stackable
    const l2Grow = computeResizedBinShape(l2Bin, 'e', 3, 0, [l2Bin], 4, 2, 1, supMap);
    expect(l2Grow).toMatchObject({ drawerX: 0, drawerY: 0, gridX: 2, gridY: 2, cells: undefined });

    // Orphaned/overhanging L2 bin spanning x=0..2 shrinks cleanly back onto x=0..1
    const overhangingL2 = createDefaultBin({
      id: 'l2-over',
      gridX: 3,
      gridY: 2,
      heightPreset: 'half',
      drawerX: 0,
      drawerY: 0,
      drawerLayer: 1,
    });
    const l2FixShrink = computeResizedBinShape(overhangingL2, 'e', -1, 0, [overhangingL2], 4, 2, 1, supMap);
    expect(l2FixShrink).toMatchObject({ drawerX: 0, drawerY: 0, gridX: 2, gridY: 2, cells: undefined });
  });
});
