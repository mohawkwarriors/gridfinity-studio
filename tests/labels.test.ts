import { describe, expect, it } from 'vitest';
import { DEFAULT_LABEL_STYLE, GF, createDefaultBin } from '../src/core/constants';
import { generateBinMesh } from '../src/core/geometry';
import { generateLabelSheetSvg } from '../src/core/labelEngine';
import { validateMesh } from '../src/core/meshValidator';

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
      // Custom L-shape bin with multiple north runs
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

    for (const bin of testCases) {
      const { mesh, metrics } = generateBinMesh(bin, 'trycer', DEFAULT_LABEL_STYLE);
      const report = validateMesh(mesh);

      expect(report.isWatertight, `${bin.labelText} watertight`).toBe(true);
      expect(report.openEdges, `${bin.labelText} openEdges`).toBe(0);
      expect(report.nonManifoldEdges, `${bin.labelText} nonManifoldEdges`).toBe(0);
      expect(report.degenerateTriangles, `${bin.labelText} degenerateTriangles`).toBe(0);

      // Embossed text must never exceed bin totalHeight (even on non-stackable flat bins!)
      expect(report.bounds.maxZ).toBeLessThanOrEqual(metrics.totalHeight + 0.01);
      // Must include embossed glyph components
      const glyphComps = (mesh.components ?? []).filter((c) => c.name.startsWith('label_glyph_'));
      expect(glyphComps.length).toBeGreaterThan(0);
    }
  });

  it('skips 3D embossing when labelStyle.mode is flat or north wall is notched', () => {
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
});
