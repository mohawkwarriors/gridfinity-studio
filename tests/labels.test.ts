import { describe, expect, it } from 'vitest';
import { DEFAULT_LABEL_STYLE, GF, createDefaultBin } from '../src/core/constants';
import { generateBinMesh } from '../src/core/geometry';
import {
  computePrintableLabelWidthMm,
  generateLabelSheetSvg,
  pickAutoLabelColor,
} from '../src/core/labelEngine';
import { validateMesh } from '../src/core/meshValidator';
import {
  getBinPerimeterRuns,
  getLabelShelfWall,
  resolveLabelShelfSegment,
  rotateLabelSegmentKeyCW,
  rotateLabelSideCW,
} from '../src/core/shapeUtils';

describe('Uniform 3D Embossed Labels & 1:1 Printable SVG Label Sheet', () => {
  it('generates watertight 3D embossed lettering within stacking clearance on Full, Half, 3U, and L-shaped bins', () => {
    const testCases = [
      createDefaultBin({
        gridX: 2,
        gridY: 2,
        heightPreset: 'full',
        stackable: true,
        labelShelf: true,
        labelText: 'M3 BOLTS',
      }),
      createDefaultBin({
        gridX: 3,
        gridY: 1,
        heightPreset: 'half',
        stackable: false,
        labelShelf: true,
        labelText: 'HEX BITS 1/4"',
      }),
      createDefaultBin({
        gridX: 1,
        gridY: 1,
        heightPreset: 'half',
        stackable: true,
        labelShelf: true,
        labelText: 'AA BATTERIES',
      }),
      // Custom L-shape bin with multiple runs
      createDefaultBin({
        gridX: 3,
        gridY: 2,
        cells: [[0, 0], [1, 0], [2, 0], [0, 1]],
        heightPreset: 'full',
        stackable: true,
        labelShelf: true,
        labelText: 'SOCKETS',
      }),
    ];

    for (const mode of ['flush', 'recessed'] as const) {
      for (const bin of testCases) {
        const { mesh, metrics } = generateBinMesh(bin, 'trycer', { ...DEFAULT_LABEL_STYLE, mode });
        const report = validateMesh(mesh);

        expect(report.isWatertight, `${mode}:${bin.labelText} watertight`).toBe(true);
        expect(report.openEdges, `${mode}:${bin.labelText} openEdges`).toBe(0);
        expect(report.nonManifoldEdges, `${mode}:${bin.labelText} nonManifoldEdges`).toBe(0);
        expect(report.degenerateTriangles, `${mode}:${bin.labelText} degenerateTriangles`).toBe(0);
        expect(report.signedVolumeMm3, `${mode}:${bin.labelText} positive volume`).toBeGreaterThan(0);

        // Neither flush nor recessed labels may ever protrude above bodyHeight (100% stackable)
        expect(report.bounds.maxZ).toBeLessThanOrEqual(metrics.totalHeight + 0.01);
        const glyphComps = (mesh.components ?? []).filter((c) => c.name.startsWith('label_glyph_'));
        expect(glyphComps.length).toBeGreaterThan(0);
        let glyphMaxZ = -Infinity;
        for (const comp of glyphComps) {
          for (let i = comp.indexStart; i < comp.indexStart + comp.indexCount; i++) {
            const z = mesh.positions[mesh.indices[i] * 3 + 2];
            if (z > glyphMaxZ) glyphMaxZ = z;
          }
        }
        if (mode === 'flush') {
          expect(glyphMaxZ).toBeCloseTo(metrics.bodyHeight, 2);
        } else {
          expect(glyphMaxZ).toBeLessThan(metrics.bodyHeight - 0.05);
        }
      }
    }
  });

  it('always places the label shelf and embossed text on the short side (East for wide bins, North for square/tall bins)', () => {
    expect(getLabelShelfWall({ gridX: 4, gridY: 1 })).toBe('east');
    expect(getLabelShelfWall({ gridX: 3, gridY: 2 })).toBe('east');
    expect(getLabelShelfWall({ gridX: 2, gridY: 2 })).toBe('north');
    expect(getLabelShelfWall({ gridX: 1, gridY: 4 })).toBe('north');

    // Wide 4x1 bin with North/South notches STILL renders its short-side East label shelf & text!
    const wide4x1 = createDefaultBin({
      gridX: 4,
      gridY: 1,
      heightPreset: 'half',
      stackable: true,
      notches: { north: true, south: true, east: false, west: false },
      labelShelf: true,
      labelText: 'PENCILS',
    });
    const wideRes = generateBinMesh(wide4x1, 'trycer', DEFAULT_LABEL_STYLE);
    expect(wideRes.metrics.labelShelfSuppressed).toBe(false);
    expect(validateMesh(wideRes.mesh).isWatertight).toBe(true);

    // Verify label_shelf vertices sit near the East (+X) inner wall (+83.75 - 1.6 = +82.15 mm)
    const shelfComp = wideRes.mesh.components!.find((c) => c.name === 'label_shelf')!;
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = shelfComp.indexStart; i < shelfComp.indexStart + shelfComp.indexCount; i++) {
      const x = wideRes.mesh.positions[wideRes.mesh.indices[i] * 3];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
    const outerHalfX = (4 * GF.PITCH - GF.CLEARANCE_XY) / 2;
    expect(maxX).toBeGreaterThan(outerHalfX - GF.WALL_THICKNESS - 0.5);
    expect(minX).toBeGreaterThan(outerHalfX - GF.WALL_THICKNESS - GF.LABEL_SHELF_DEPTH - 4.0);

    // Printable label width uses the short side (1u for both 4x1 and 1x4!)
    const tall1x4 = createDefaultBin({ gridX: 1, gridY: 4 });
    expect(computePrintableLabelWidthMm(wide4x1)).toBeCloseTo(computePrintableLabelWidthMm(tall1x4), 4);

    // Auto Black/White label color contrasts with every bin swatch
    expect(pickAutoLabelColor('#FFFFFF')).toBe('#1E2024');
    expect(pickAutoLabelColor('#000000')).toBe('#FFFFFF');
    expect(pickAutoLabelColor('#c99746')).toBe('#1E2024');
    expect(pickAutoLabelColor('#54575c')).toBe('#FFFFFF');
  });

  it('skips 3D label glyphs when labelText is empty or the short label wall is notched', () => {
    const bin = createDefaultBin({
      gridX: 2,
      gridY: 2,
      labelShelf: true,
      labelText: 'SCREWS',
    });

    const blankRes = generateBinMesh({ ...bin, labelText: '' }, 'trycer', DEFAULT_LABEL_STYLE);
    const blankGlyphs = (blankRes.mesh.components ?? []).filter((c) => c.name.startsWith('label_glyph_'));
    expect(blankGlyphs.length).toBe(0);

    const notchedRes = generateBinMesh(
      { ...bin, notches: { north: true, south: false, east: false, west: false } },
      'trycer',
      DEFAULT_LABEL_STYLE,
    );
    expect(notchedRes.metrics.labelShelfSuppressed).toBe(true);
    const notchedGlyphs = (notchedRes.mesh.components ?? []).filter((c) => c.name.startsWith('label_glyph_'));
    expect(notchedGlyphs.length).toBe(0);
  });

  it('exports exact-mm 1:1 printable SVG label sheet with XML escaping for untrusted input', () => {
    const bins = [
      createDefaultBin({ gridX: 2, gridY: 2, labelText: 'M3 & M4 <PRO>', quantity: 2 }),
      createDefaultBin({ gridX: 1, gridY: 2, labelText: 'PENS', quantity: 1 }),
      createDefaultBin({ gridX: 2, gridY: 1, labelText: '' }),
    ];

    const { svg, labelCount } = generateLabelSheetSvg(bins, DEFAULT_LABEL_STYLE);
    expect(labelCount).toBe(3); // 2 copies + 1 copy, unlabeled skipped
    expect(svg).toContain('width="190mm"');
    expect(svg).toContain(`height="${GF.LABEL_SHELF_DEPTH}"`);
    expect(svg).toContain('M3 &amp; M4 &lt;PRO&gt;');
    expect(svg).not.toContain('<PRO>');
  });

  it('supports choosing any of the 4 walls (north, south, east, west) with watertight geometry and matching SVG width', () => {
    const outerHalfX = (3 * GF.PITCH - GF.CLEARANCE_XY) / 2;
    const outerHalfY = (2 * GF.PITCH - GF.CLEARANCE_XY) / 2;

    for (const side of ['north', 'south', 'east', 'west'] as const) {
      const bin = createDefaultBin({
        gridX: 3,
        gridY: 2,
        heightPreset: 'full',
        stackable: true,
        labelShelf: true,
        labelSide: side,
        labelText: 'M4 NUTS',
      });
      expect(getLabelShelfWall(bin)).toBe(side);

      const { mesh, metrics } = generateBinMesh(bin, 'trycer', DEFAULT_LABEL_STYLE);
      const report = validateMesh(mesh);
      expect(report.isWatertight, `${side} watertight`).toBe(true);
      expect(report.openEdges, `${side} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `${side} nonManifoldEdges`).toBe(0);
      expect(report.signedVolumeMm3, `${side} positive signed volume`).toBeGreaterThan(0);
      expect(metrics.labelShelfSuppressed).toBe(false);

      const recessedRes = generateBinMesh(bin, 'trycer', { ...DEFAULT_LABEL_STYLE, mode: 'recessed' });
      const recessedReport = validateMesh(recessedRes.mesh);
      expect(recessedReport.isWatertight, `${side} recessed watertight`).toBe(true);
      expect(recessedReport.openEdges, `${side} recessed openEdges`).toBe(0);
      expect(recessedReport.nonManifoldEdges, `${side} recessed nonManifoldEdges`).toBe(0);
      expect(recessedReport.degenerateTriangles, `${side} recessed degenerateTriangles`).toBe(0);
      expect(recessedReport.signedVolumeMm3, `${side} recessed positive signed volume`).toBeGreaterThan(0);

      // Verify the recessed pocket floor actually drops across the middle of the shelf (never burying text!)
      const recShelf = recessedRes.mesh.components!.find((c) => c.name === 'label_shelf')!;
      const expectedPocketZ = recessedRes.metrics.bodyHeight - GF.LABEL_POCKET_DEPTH;
      let midPocketFloorVerts = 0;
      for (let i = recShelf.indexStart; i < recShelf.indexStart + recShelf.indexCount; i++) {
        const vi = recessedRes.mesh.indices[i] * 3;
        const alongCoord = side === 'east' || side === 'west' ? recessedRes.mesh.positions[vi + 1] : recessedRes.mesh.positions[vi];
        const z = recessedRes.mesh.positions[vi + 2];
        if (Math.abs(alongCoord) < 25 && Math.abs(z - expectedPocketZ) < 0.02) midPocketFloorVerts++;
      }
      expect(midPocketFloorVerts, `${side} mid-shelf recessed pocket floor vertices`).toBeGreaterThan(0);

      const shelfComp = mesh.components!.find((c) => c.name === 'label_shelf')!;
      const glyphComps = mesh.components!.filter((c) => c.name.startsWith('label_glyph_'));
      expect(shelfComp, `${side} shelf exists`).toBeDefined();
      expect(glyphComps.length, `${side} glyphs exist`).toBeGreaterThan(0);

      // Measure shelf bounding box to confirm exact wall placement
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = shelfComp.indexStart; i < shelfComp.indexStart + shelfComp.indexCount; i++) {
        const vi = mesh.indices[i] * 3;
        const x = mesh.positions[vi];
        const y = mesh.positions[vi + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      if (side === 'north') {
        expect(maxY).toBeGreaterThan(outerHalfY - GF.WALL_THICKNESS - 0.5);
        expect(minY).toBeGreaterThan(0);
      } else if (side === 'south') {
        expect(minY).toBeLessThan(-outerHalfY + GF.WALL_THICKNESS + 0.5);
        expect(maxY).toBeLessThan(0);
      } else if (side === 'east') {
        expect(maxX).toBeGreaterThan(outerHalfX - GF.WALL_THICKNESS - 0.5);
        expect(minX).toBeGreaterThan(0);
      } else {
        expect(minX).toBeLessThan(-outerHalfX + GF.WALL_THICKNESS + 0.5);
        expect(maxX).toBeLessThan(0);
      }
    }

    // Printable strip width switches cleanly between long wall (north/south) and short wall (east/west) on a 4x1 bin
    const longWidth = computePrintableLabelWidthMm(
      createDefaultBin({ gridX: 4, gridY: 1, labelSide: 'north' }),
    );
    const shortWidth = computePrintableLabelWidthMm(
      createDefaultBin({ gridX: 4, gridY: 1, labelSide: 'west' }),
    );
    expect(longWidth).toBeGreaterThan(shortWidth + 100);

    // Explicit side rotates CW cleanly while 'auto' stays 'auto'
    expect(rotateLabelSideCW('auto')).toBe('auto');
    expect(rotateLabelSideCW('north')).toBe('east');
    expect(rotateLabelSideCW('east')).toBe('south');
    expect(rotateLabelSideCW('south')).toBe('west');
    expect(rotateLabelSideCW('west')).toBe('north');
  });

  it('places only ONE label shelf on complex multi-segment shapes and lets users target any individual portion', () => {
    // 7-cell 3x3 stepped shape with two distinct East segments (a 2u main wall and a 1u protruding tab)
    const steppedCells: Array<[number, number]> = [
      [0, 0], [1, 0],
      [0, 1], [1, 1], [2, 1],
      [0, 2], [1, 2],
    ];
    const baseBin = createDefaultBin({
      gridX: 3,
      gridY: 3,
      cells: steppedCells,
      heightPreset: 'full',
      stackable: true,
      labelShelf: true,
      labelSide: 'east',
      labelText: 'M3',
    });

    const runs = getBinPerimeterRuns(baseBin);
    const eastRuns = runs.filter((r) => r.wall === 'east');
    expect(eastRuns.length).toBeGreaterThanOrEqual(2);
    const tabEast = eastRuns.find((r) => r.startGridV[0] === 3 && r.unitLen === 1)!;
    const innerEast = eastRuns.find((r) => r.startGridV[0] === 2)!;
    expect(tabEast).toBeDefined();
    expect(innerEast).toBeDefined();

    // Selecting the tab East segment emits strictly 1 label_shelf (never duplicates on other East segments!)
    const tabBin = { ...baseBin, labelSegmentKey: tabEast.key };
    expect(resolveLabelShelfSegment(tabBin)?.key).toBe(tabEast.key);
    const tabRes = generateBinMesh(tabBin, 'trycer', DEFAULT_LABEL_STYLE);
    const tabShelves = (tabRes.mesh.components ?? []).filter((c) => c.name.startsWith('label_shelf'));
    expect(tabShelves).toHaveLength(1);
    expect(validateMesh(tabRes.mesh).isWatertight).toBe(true);
    expect(validateMesh(tabRes.mesh).degenerateTriangles).toBe(0);

    // Switching to another East segment moves the single shelf cleanly to that portion
    const innerBin = { ...baseBin, labelSegmentKey: innerEast.key };
    expect(resolveLabelShelfSegment(innerBin)?.key).toBe(innerEast.key);
    const innerRes = generateBinMesh(innerBin, 'trycer', { ...DEFAULT_LABEL_STYLE, mode: 'recessed' });
    const innerShelves = (innerRes.mesh.components ?? []).filter((c) => c.name.startsWith('label_shelf'));
    expect(innerShelves).toHaveLength(1);
    expect(validateMesh(innerRes.mesh).isWatertight).toBe(true);
    expect(validateMesh(innerRes.mesh).degenerateTriangles).toBe(0);

    // 1u tab East segment is NOT suppressed when East side notches exist elsewhere
    const notchedTabRes = generateBinMesh(
      { ...tabBin, notches: { north: false, south: false, east: true, west: false } },
      'trycer',
      DEFAULT_LABEL_STYLE,
    );
    expect(notchedTabRes.metrics.labelShelfSuppressed).toBe(false);

    // Rotating 90° CW maps labelSegmentKey onto the rotated South tab segment
    const rotatedKey = rotateLabelSegmentKeyCW(tabEast.key, 3);
    expect(rotatedKey).toBe('south:1,0-2,0');
  });

  it('handles 24-char labels, Unicode symbols (×/—), 2U height suppression, adjacent notched walls, and wide 7u SVG pages', () => {
    // 24-char string + Unicode × on a narrow 1u bin stays strictly inside outer walls and watertight
    const long1u = createDefaultBin({
      gridX: 1,
      gridY: 1,
      heightPreset: 'half',
      labelShelf: true,
      labelText: 'M3×10 STAINLESS BOLTS 24',
    });
    const longRes = generateBinMesh(long1u, 'trycer', DEFAULT_LABEL_STYLE);
    const longRep = validateMesh(longRes.mesh);
    expect(longRep.isWatertight).toBe(true);
    expect(longRep.bounds.sizeX).toBeCloseTo(42 - 0.5, 2);
    expect(longRep.bounds.sizeY).toBeCloseTo(42 - 0.5, 2);

    // 2U Standard bin is too shallow for a label shelf and reports labelShelfSuppressed === true
    const shallow2U = createDefaultBin({
      gridX: 2,
      gridY: 2,
      useCustomU: true,
      customU: 2,
      labelShelf: true,
      labelText: 'SHALLOW',
    });
    const shallowRes = generateBinMesh(shallow2U, 'standard', DEFAULT_LABEL_STYLE);
    expect(shallowRes.metrics.labelShelfSuppressed).toBe(true);
    expect(validateMesh(shallowRes.mesh).isWatertight).toBe(true);

    // Adjacent notched North & South walls do not produce floating corners on an East label shelf
    const adjNotch = createDefaultBin({
      gridX: 3,
      gridY: 2,
      heightPreset: 'full',
      notches: { north: true, south: true, east: false, west: false },
      labelShelf: true,
      labelSide: 'east',
      labelText: 'WRENCHES',
    });
    const adjRes = generateBinMesh(adjNotch, 'trycer', DEFAULT_LABEL_STYLE);
    const adjRep = validateMesh(adjRes.mesh);
    expect(adjRep.isWatertight).toBe(true);
    expect(adjRep.bounds.sizeX).toBeCloseTo(3 * 42 - 0.5, 2);
    expect(adjRep.bounds.sizeY).toBeCloseTo(2 * 42 - 0.5, 2);

    // Wide 7u bin dynamically expands the SVG page width instead of clipping the strip
    const wide7u = createDefaultBin({ gridX: 7, gridY: 1, labelSide: 'north', labelText: 'LONG SCREWDRIVERS' });
    const { svg } = generateLabelSheetSvg([wide7u], DEFAULT_LABEL_STYLE);
    const widthMatch = svg.match(/width="(\d+(?:\.\d+)?)mm"/);
    expect(widthMatch).not.toBeNull();
    expect(Number(widthMatch![1])).toBeGreaterThan(280);
  });
});
