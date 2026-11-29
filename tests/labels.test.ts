import { describe, expect, it } from 'vitest';
import { DEFAULT_LABEL_STYLE, GF, createDefaultBin } from '../src/core/constants';
import { generateBinMesh } from '../src/core/geometry';
import {
  computePrintableLabelWidthMm,
  generateLabelSheetSvg,
  pickAutoLabelColor,
} from '../src/core/labelEngine';
import { validateMesh } from '../src/core/meshValidator';
import { getLabelShelfWall, rotateLabelSideCW } from '../src/core/shapeUtils';

describe('Uniform 3D Embossed Labels & 1:1 Printable SVG Label Sheet', () => {
  it('generates watertight 3D embossed lettering within stacking clearance on Full, Half, 3U, and L-shaped bins', () => {
    const testCases = [
      createDefaultBin({
        gridX: 2,
        gridY: 2,
        heightPreset: 'full',
        stackable: true,
        labelShelf: true,
        labelShelfFull: true,
        labelText: 'M3 BOLTS',
      }),
      createDefaultBin({
        gridX: 3,
        gridY: 1,
        heightPreset: 'half',
        stackable: false,
        labelShelf: true,
        labelShelfFull: false,
        labelText: 'HEX BITS 1/4"',
      }),
      createDefaultBin({
        gridX: 1,
        gridY: 1,
        heightPreset: 'half',
        stackable: true,
        labelShelf: true,
        labelShelfFull: true,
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
        labelShelfFull: true,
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
      labelShelfFull: true,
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
    const tall1x4 = createDefaultBin({ gridX: 1, gridY: 4, labelShelfFull: true });
    expect(computePrintableLabelWidthMm(wide4x1)).toBeCloseTo(computePrintableLabelWidthMm(tall1x4), 4);

    // Auto Black/White label color contrasts with every bin swatch
    expect(pickAutoLabelColor('#FFFFFF')).toBe('#1E2024');
    expect(pickAutoLabelColor('#000000')).toBe('#FFFFFF');
    expect(pickAutoLabelColor('#c99746')).toBe('#1E2024');
    expect(pickAutoLabelColor('#54575c')).toBe('#FFFFFF');
  });

  it('skips 3D embossing when labelStyle.mode is flat or the short label wall is notched', () => {
    const bin = createDefaultBin({
      gridX: 2,
      gridY: 2,
      labelShelf: true,
      labelText: 'SCREWS',
    });

    const flatRes = generateBinMesh(bin, 'trycer', { ...DEFAULT_LABEL_STYLE, mode: 'flat' });
    const flatGlyphs = (flatRes.mesh.components ?? []).filter((c) => c.name.startsWith('label_glyph_'));
    expect(flatGlyphs.length).toBe(0);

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
        labelShelfFull: true,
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
      createDefaultBin({ gridX: 4, gridY: 1, labelSide: 'north', labelShelfFull: true }),
    );
    const shortWidth = computePrintableLabelWidthMm(
      createDefaultBin({ gridX: 4, gridY: 1, labelSide: 'west', labelShelfFull: true }),
    );
    expect(longWidth).toBeGreaterThan(shortWidth + 100);

    // Explicit side rotates CW cleanly while 'auto' stays 'auto'
    expect(rotateLabelSideCW('auto')).toBe('auto');
    expect(rotateLabelSideCW('north')).toBe('east');
    expect(rotateLabelSideCW('east')).toBe('south');
    expect(rotateLabelSideCW('south')).toBe('west');
    expect(rotateLabelSideCW('west')).toBe('north');
  });
});
