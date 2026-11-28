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
import { findOpenDrawerSlot, isDrawerCellsFree } from '../src/ui/drawerGrid';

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
      const { mesh, metrics } = generateBinMesh(bin, 'trycer');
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
        'trycer',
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
      const { mesh } = generateBinMesh(bin, 'trycer');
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

    const { mesh, metrics } = generateBinMesh(lBin, 'trycer');
    const report = validateMesh(mesh);

    expect(report.isWatertight).toBe(true);
    expect(report.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(report.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);
    expect(report.bounds.maxZ).toBeCloseTo(metrics.totalHeight, 2);
    expect(buildBinFilename(lBin, 'trycer')).toContain('l_3x2_4u');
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
      heightSystem: 'trycer',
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
      drawTool: 'paint',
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
    expect(sanitized.drawTool).toBe('paint');
    expect(sanitized.bins[0].cells).toEqual([[0, 0], [1, 0], [0, 1]]);
    expect(sanitized.bins[1].cells).toBeUndefined();
  });
});
