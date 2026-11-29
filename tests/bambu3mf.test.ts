import { describe, expect, it } from 'vitest';
import {
  buildProject3mf,
  buildSingleBin3mf,
  computeBambuPlateCols,
  computeBambuPlateOrigin,
  pickContrastingLabelColor,
  splitBinMeshForAms,
} from '../src/core/bambu3mfExporter';
import {
  generateBaseplateTileMesh,
  generateSpacerStripMesh,
  planBaseplateTiles,
  planDrawerSpacers,
} from '../src/core/baseplateGenerator';
import { BED_PRESETS, DEFAULT_LABEL_STYLE, createDefaultBin } from '../src/core/constants';
import { computeDrawerFit } from '../src/core/drawerOptimizer';
import { generateBinMesh } from '../src/core/geometry';
import { packProjectPartsOntoPlates } from '../src/core/platePacker';
import { crc32 } from '../src/core/zipExporter';

/** Minimal STORE-method ZIP reader to verify generated .3mf binaries end-to-end. */
function readZipEntries(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const map = new Map<string, string>();

  let ptr = 0;
  while (ptr + 30 <= bytes.length) {
    const sig = view.getUint32(ptr, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(ptr + 8, true);
    expect(method).toBe(0); // STORE
    const expectedCrc = view.getUint32(ptr + 14, true);
    const compSize = view.getUint32(ptr + 18, true);
    const nameLen = view.getUint16(ptr + 26, true);
    const extraLen = view.getUint16(ptr + 28, true);
    const name = decoder.decode(bytes.subarray(ptr + 30, ptr + 30 + nameLen));
    const dataStart = ptr + 30 + nameLen + extraLen;
    const payload = bytes.subarray(dataStart, dataStart + compSize);
    expect(crc32(payload)).toBe(expectedCrc);
    map.set(name, decoder.decode(payload));
    ptr = dataStart + compSize;
  }
  return map;
}

describe('Bambu Studio 3MF Exporter', () => {
  it('computes exact Bambu Studio multi-plate grid columns and origins', () => {
    expect(computeBambuPlateCols(1)).toBe(1);
    expect(computeBambuPlateCols(2)).toBe(2);
    expect(computeBambuPlateCols(3)).toBe(2);
    expect(computeBambuPlateCols(4)).toBe(2);
    expect(computeBambuPlateCols(5)).toBe(3);

    expect(computeBambuPlateOrigin(0, 3, 256, 256)).toEqual({ x: 0, y: 0 });
    expect(computeBambuPlateOrigin(1, 3, 256, 256)).toEqual({ x: 256 * 1.2, y: 0 });
    expect(computeBambuPlateOrigin(2, 3, 256, 256)).toEqual({ x: 0, y: -256 * 1.2 });
  });

  it('always picks contrasting Black or White label color based on bin luminance', () => {
    expect(pickContrastingLabelColor('#4F6F86')).toBe('#FFFFFF'); // Slate Blue -> White
    expect(pickContrastingLabelColor('#54575C')).toBe('#FFFFFF'); // Matte Graphite -> White
    expect(pickContrastingLabelColor('#1A1C1E')).toBe('#FFFFFF'); // Near Black -> White
    expect(pickContrastingLabelColor('#D8744E')).toBe('#1E2024'); // Terracotta -> Black
    expect(pickContrastingLabelColor('#C99746')).toBe('#1E2024'); // Warm Ochre -> Black
    expect(pickContrastingLabelColor('#F8F8F8')).toBe('#1E2024'); // Near White -> Black
  });

  it('splits embossed 3D labels into a contrasting AMS filament part with exact triangle conservation', () => {
    const bin = createDefaultBin({
      id: 'bin-ams-1',
      name: 'Fasteners',
      gridX: 2,
      gridY: 2,
      color: '#4f6f86',
      labelShelf: true,
      labelText: 'M3 & M4 "HEX"',
    });
    const { mesh } = generateBinMesh(bin, 'trycer', DEFAULT_LABEL_STYLE);

    const volumes = splitBinMeshForAms(
      mesh,
      'Fasteners',
      bin.color,
      bin.labelText,
      true,
    );
    expect(volumes).toHaveLength(2);
    expect(volumes[0].color).toBe('#4F6F86');
    expect(volumes[1].color).toBe('#FFFFFF');

    const totalSplitTris =
      volumes[0].mesh.indices.length / 3 + volumes[1].mesh.indices.length / 3;
    expect(totalSplitTris).toBe(mesh.indices.length / 3);

    // Every compacted vertex index is strictly in bounds
    for (const vol of volumes) {
      const vertCount = vol.mesh.positions.length / 3;
      for (let i = 0; i < vol.mesh.indices.length; i++) {
        expect(vol.mesh.indices[i]).toBeLessThan(vertCount);
      }
    }

    // Export single bin .3mf and verify archive structure, XML escaping, and AMS slots
    const exported = buildSingleBin3mf(bin, mesh, BED_PRESETS.medium, DEFAULT_LABEL_STYLE);
    expect(exported.plateCount).toBe(1);
    expect(exported.objectCount).toBe(1);
    expect(exported.instanceCount).toBe(1);
    expect(exported.multiColorObjectCount).toBe(1);
    expect(exported.filamentColors).toEqual(['#4F6F86', '#FFFFFF']);

    const files = readZipEntries(exported.bytes);
    expect(files.has('[Content_Types].xml')).toBe(true);
    expect(files.has('_rels/.rels')).toBe(true);
    expect(files.has('3D/3dmodel.model')).toBe(true);
    expect(files.has('3D/_rels/3dmodel.model.rels')).toBe(true);
    expect(files.has('3D/Objects/object_1.model')).toBe(true);
    expect(files.has('Metadata/model_settings.config')).toBe(true);
    expect(files.has('Metadata/project_settings.config')).toBe(true);

    const rootModel = files.get('3D/3dmodel.model')!;
    expect(rootModel).toContain('<metadata name="Application">BambuStudio-');
    expect(rootModel).toContain('<metadata name="BambuStudio:3mfVersion">1</metadata>');
    expect(rootModel).toContain('p:path="/3D/Objects/object_1.model"');
    // XML-escaped title
    expect(rootModel).toContain('M3 &amp; M4 &quot;HEX&quot;');

    const subModel = files.get('3D/Objects/object_1.model')!;
    expect(subModel).toContain('<metadata name="BambuStudio:3mfVersion">1</metadata>');
    expect((subModel.match(/<object id="/g) ?? []).length).toBe(2);

    const modelSettings = files.get('Metadata/model_settings.config')!;
    expect(modelSettings).toContain('<metadata key="plater_id" value="1"/>');
    expect(modelSettings).toContain('<metadata key="extruder" value="1"/>');
    expect(modelSettings).toContain('<metadata key="extruder" value="2"/>');
    expect(modelSettings).toContain('M3 &amp; M4 &quot;HEX&quot;');

    const projectSettings = JSON.parse(files.get('Metadata/project_settings.config')!);
    expect(projectSettings.filament_colour).toEqual(['#4F6F86', '#FFFFFF']);
    expect(projectSettings.filament_type).toEqual(['PLA', 'PLA']);
    expect(projectSettings.enable_support).toBe('0');

    // Recessed mode emits 1 single-color part (tactile pocket + letters, no AMS needed)
    const recessedStyle = { ...DEFAULT_LABEL_STYLE, mode: 'recessed' as const };
    const recessedMesh = generateBinMesh(bin, 'trycer', recessedStyle).mesh;
    const recessedExport = buildSingleBin3mf(bin, recessedMesh, BED_PRESETS.medium, recessedStyle);
    expect(recessedExport.multiColorObjectCount).toBe(0);
    expect(recessedExport.filamentColors).toEqual(['#4F6F86']);

    // Unlabeled bin emits 1 single-color part (no 3D glyphs)
    const unlabeledBin = { ...bin, labelText: '' };
    const unlabeledMesh = generateBinMesh(unlabeledBin, 'trycer', DEFAULT_LABEL_STYLE).mesh;
    const unlabeledExport = buildSingleBin3mf(unlabeledBin, unlabeledMesh, BED_PRESETS.medium, DEFAULT_LABEL_STYLE);
    expect(unlabeledExport.multiColorObjectCount).toBe(0);
    expect(unlabeledExport.filamentColors).toEqual(['#4F6F86']);
  });

  it('exports multi-plate Bambu projects with deduplicated meshes, auto Black+White AMS labels, and exact plate offsets', () => {
    const bed = BED_PRESETS.small; // 180x180 (A1 mini) -> forces multiple plates
    const bins = [
      createDefaultBin({
        id: 'bin-a',
        name: 'Bolts',
        gridX: 2,
        gridY: 2,
        quantity: 3, // repeated 3x -> must deduplicate to 1 sub-model!
        color: '#d8744e', // Terracotta -> auto Black (#1E2024) label
        labelShelf: true,
        labelText: 'BOLTS',
      }),
      createDefaultBin({
        id: 'bin-b',
        name: 'Pencil Tray',
        gridX: 3,
        gridY: 1,
        quantity: 2,
        color: '#54575c', // Graphite -> auto White (#FFFFFF) label on short East wall!
        notches: { north: true, south: true, east: false, west: false },
        labelShelf: true,
        labelText: 'PENS',
      }),
    ];

    const fit = computeDrawerFit(180, 134, 75, true, 0);
    const tiles = planBaseplateTiles(fit.cols, fit.rows, bed);
    const spacers = planDrawerSpacers(fit, bed, 'centered', 'skeleton');
    const pack = packProjectPartsOntoPlates(bins, bed, { baseplateTiles: tiles, spacers });
    expect(pack.plates.length).toBeGreaterThanOrEqual(2);

    const res = buildProject3mf(
      pack,
      bed,
      DEFAULT_LABEL_STYLE,
      {
        getBinMesh: (b) => generateBinMesh(b, 'trycer', DEFAULT_LABEL_STYLE).mesh,
        getTileMesh: (t) => generateBaseplateTileMesh(t, 'skeleton'),
        getSpacerMesh: (s) => generateSpacerStripMesh(s),
      },
      'Drawer 4×3',
    );

    expect(res.plateCount).toBe(pack.plates.length);
    expect(res.instanceCount).toBe(
      pack.plates.reduce((sum, p) => sum + p.items.length, 0),
    );
    // Deduplicated: fewer unique object models than total instances
    expect(res.objectCount).toBeLessThan(res.instanceCount);
    // Both bins have embossed labels: Terracotta gets Black, Graphite (3x1 w/ N/S notches) gets White on short East side!
    expect(res.multiColorObjectCount).toBe(2);
    expect(res.filamentColors).toContain('#D8744E');
    expect(res.filamentColors).toContain('#1E2024');
    expect(res.filamentColors).toContain('#54575C');
    expect(res.filamentColors).toContain('#FFFFFF');

    const files = readZipEntries(res.bytes);
    const modelSettings = files.get('Metadata/model_settings.config')!;
    expect(modelSettings).toContain('<metadata key="plater_id" value="1"/>');
    expect(modelSettings).toContain('<metadata key="plater_id" value="2"/>');
    // Repeated instances of bin-a must emit instance_id 0, 1, 2
    expect(modelSettings).toContain('<metadata key="instance_id" value="0"/>');
    expect(modelSettings).toContain('<metadata key="instance_id" value="1"/>');
    expect(modelSettings).toContain('<metadata key="instance_id" value="2"/>');

    // Plate 2 items must be shifted by Bambu Studio's 1.2x bed width stride (180 * 1.2 = 216 mm)
    const rootModel = files.get('3D/3dmodel.model')!;
    const itemTransforms = [...rootModel.matchAll(/<item [^>]*transform="([^"]+)"/g)].map(
      (m) => m[1].split(' ').map(Number),
    );
    expect(itemTransforms.length).toBe(res.instanceCount);
    const hasPlate2ShiftedItem = itemTransforms.some((t) => t[9] > bed.widthMm * 1.2);
    expect(hasPlate2ShiftedItem).toBe(true);
  });

  it('deduplicates geometrically identical baseplate tiles and spacers while keeping distinct outer-edge tiles separate', () => {
    const bed = BED_PRESETS.small; // 180x180 -> max 4x4 tiles
    // 12x12 drawer splits into 3x3 grid of 4x4 tiles (1 interior, 4 corners, 4 edges -> 9 distinct edge combos)
    // 16x12 drawer splits into 4x3 grid of 4x4 tiles: 2 identical interior tiles, 2 identical North-edge tiles, 2 identical South-edge tiles!
    const fit = computeDrawerFit(16 * 42 + 12, 12 * 42 + 12, 75, true, 0);
    const tiles = planBaseplateTiles(fit.cols, fit.rows, bed);
    const spacers = planDrawerSpacers(fit, bed, 'centered', 'skeleton');
    expect(tiles.length).toBe(12); // 4x3 grid of 4x4 tiles
    const pack = packProjectPartsOntoPlates([], bed, { baseplateTiles: tiles, spacers });

    const res = buildProject3mf(
      pack,
      bed,
      DEFAULT_LABEL_STYLE,
      {
        getBinMesh: (b) => generateBinMesh(b, 'trycer', DEFAULT_LABEL_STYLE).mesh,
        getTileMesh: (t) => generateBaseplateTileMesh(t, 'skeleton'),
        getSpacerMesh: (s) => generateSpacerStripMesh(s),
      },
      'Dedup Hardware Test',
    );

    // 12 tiles have only 9 unique outer-edge bitmasks (4 corners + 4 edges + 1 interior)
    // and symmetric centered spacers share identical WxDxH dimensions -> strictly fewer unique objects than total instances!
    expect(res.instanceCount).toBe(tiles.length + spacers.length);
    expect(res.objectCount).toBeLessThan(tiles.length + spacers.length - 3);
    // Must still keep all 9 distinct tile edge signatures (at least 9 objects for tiles alone!)
    expect(res.objectCount).toBeGreaterThanOrEqual(9);
  });
});
