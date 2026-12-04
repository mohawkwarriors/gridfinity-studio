import { pickAutoLabelColor } from './labelEngine';
import { describeBinShape } from './shapeUtils';
import type {
  BaseplateTileSpec,
  BedPreset,
  BinConfig,
  LabelStyleConfig,
  ProjectPackResult,
  SpacerStripSpec,
  TriangleMesh,
} from './types';
import { createZipArchive, type ZipEntry } from './zipExporter';

/** Bambu Studio's logical spacing ratio between adjacent build plates (PartPlate.cpp: 1/5). */
export const BAMBU_PLATE_GAP_RATIO = 0.2;
const BAMBU_APP_VERSION = '01.10.01.50';
const MAX_AMS_SLOTS = 16;

const OBJECT_UUID_SUFFIX = '-61cb-4c03-9d28-80fed5dfa1dc';
const SUB_OBJECT_UUID_SUFFIX = '-81cb-4c03-9d28-80fed5dfa1dc';
const COMPONENT_UUID_SUFFIX = '-b206-40ff-9872-83e8017abed1';
const BUILD_UUID = '2c7c17d8-22b5-4d84-8835-1976022ea369';
const BUILD_UUID_SUFFIX = '-b1ec-4553-aec9-835e5b724bb4';

export interface Bambu3mfObjectVolume {
  name: string;
  mesh: TriangleMesh;
  color: string;
}

export interface Bambu3mfObjectSpec {
  /** Deduplication key so repeated bins/tiles/spacers share one sub-model file. */
  key: string;
  name: string;
  volumes: Bambu3mfObjectVolume[];
}

export interface Bambu3mfPlacedInstance {
  objectKey: string;
  /** Local center X in mm within the plate [0..bedWidthMm] */
  localCenterX: number;
  /** Local center Y in mm within the plate [0..bedDepthMm] */
  localCenterY: number;
  /** True if rotated 90° CCW around Z (matching platePacker & transformMesh) */
  rotated: boolean;
}

export interface Bambu3mfPlateSpec {
  name: string;
  instances: Bambu3mfPlacedInstance[];
}

export interface Bambu3mfExportOptions {
  title?: string;
  bedWidthMm: number;
  bedDepthMm: number;
  objects: Bambu3mfObjectSpec[];
  plates: Bambu3mfPlateSpec[];
  filamentPalette?: string[];
}

export interface Bambu3mfExportResult {
  bytes: Uint8Array;
  plateCount: number;
  objectCount: number;
  instanceCount: number;
  filamentColors: string[];
  multiColorObjectCount: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-6) return '0';
  return Number(n.toFixed(4)).toString();
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, '0');
}

function normalizeHexColor(hex: string, fallback = '#D8744E'): string {
  const clean = (hex ?? '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(clean)) {
    return clean.toUpperCase();
  }
  return fallback.toUpperCase();
}

function parseRgb(hex: string): [number, number, number] {
  const norm = normalizeHexColor(hex);
  return [
    parseInt(norm.slice(1, 3), 16),
    parseInt(norm.slice(3, 5), 16),
    parseInt(norm.slice(5, 7), 16),
  ];
}

/**
 * Always picks a contrasting Black (#1E2024) or White (#FFFFFF) label color
 * based on the bin body's relative luminance.
 */
export function pickContrastingLabelColor(bodyColor: string): '#FFFFFF' | '#1E2024' {
  return pickAutoLabelColor(normalizeHexColor(bodyColor));
}

/**
 * Exact Bambu Studio multi-plate column count formula (PartPlate.hpp: compute_colum_count).
 */
export function computeBambuPlateCols(plateCount: number): number {
  const count = Math.max(1, Math.floor(plateCount));
  const val = Math.sqrt(count);
  const rounded = Math.round(val);
  return val > rounded ? rounded + 1 : rounded;
}

/**
 * Exact Bambu Studio world origin (mm) for 0-based `plateIndex` (PartPlate.cpp: compute_origin).
 */
export function computeBambuPlateOrigin(
  plateIndex: number,
  plateCount: number,
  bedWidthMm: number,
  bedDepthMm: number,
): { x: number; y: number } {
  const cols = computeBambuPlateCols(plateCount);
  const row = Math.floor(plateIndex / cols);
  const col = plateIndex % cols;
  const strideX = bedWidthMm * (1 + BAMBU_PLATE_GAP_RATIO);
  const strideY = bedDepthMm * (1 + BAMBU_PLATE_GAP_RATIO);
  return {
    x: col === 0 ? 0 : col * strideX,
    y: row === 0 ? 0 : -row * strideY,
  };
}

/**
 * Extracts and compacts a sub-mesh from a list of `[indexStart, indexCount]` ranges.
 */
function extractSubMeshByRanges(
  mesh: TriangleMesh,
  ranges: Array<{ indexStart: number; indexCount: number }>,
): TriangleMesh {
  let totalIndices = 0;
  for (const r of ranges) {
    totalIndices += r.indexCount;
  }
  if (totalIndices === 0) {
    return { positions: new Float32Array(0), indices: new Uint32Array(0) };
  }

  const origVertCount = Math.floor(mesh.positions.length / 3);
  const remap = new Int32Array(origVertCount).fill(-1);
  const outIndices = new Uint32Array(totalIndices);
  const outPosList: number[] = [];

  let writeIdx = 0;
  let nextVert = 0;
  for (const r of ranges) {
    const end = Math.min(mesh.indices.length, r.indexStart + r.indexCount);
    for (let i = r.indexStart; i < end; i++) {
      const origV = mesh.indices[i];
      let mapped = remap[origV];
      if (mapped === -1) {
        mapped = nextVert++;
        remap[origV] = mapped;
        const pOff = origV * 3;
        outPosList.push(mesh.positions[pOff], mesh.positions[pOff + 1], mesh.positions[pOff + 2]);
      }
      outIndices[writeIdx++] = mapped;
    }
  }

  return {
    positions: new Float32Array(outPosList),
    indices: writeIdx === totalIndices ? outIndices : outIndices.subarray(0, writeIdx),
  };
}

/**
 * Splits a bin mesh into compacted `bodyMesh` and `labelMesh` (`label_glyph_*` components)
 * so both the 3D viewport and Bambu Studio `.3mf` exports can color labels independently.
 */
export function splitBinMeshIntoBodyAndLabel(mesh: TriangleMesh): {
  bodyMesh: TriangleMesh;
  labelMesh: TriangleMesh | null;
} {
  if (!mesh.components || mesh.components.length === 0) {
    return { bodyMesh: mesh, labelMesh: null };
  }

  const glyphRanges: Array<{ indexStart: number; indexCount: number }> = [];
  const bodyRanges: Array<{ indexStart: number; indexCount: number }> = [];

  for (const comp of mesh.components) {
    if (comp.indexCount <= 0) continue;
    if (comp.name.startsWith('label_glyph_')) {
      glyphRanges.push(comp);
    } else {
      bodyRanges.push(comp);
    }
  }

  if (glyphRanges.length === 0 || bodyRanges.length === 0) {
    return { bodyMesh: mesh, labelMesh: null };
  }

  const bodyMesh = extractSubMeshByRanges(mesh, bodyRanges);
  const labelMesh = extractSubMeshByRanges(mesh, glyphRanges);
  if (labelMesh.indices.length === 0 || bodyMesh.indices.length === 0) {
    return { bodyMesh: mesh, labelMesh: null };
  }

  return { bodyMesh, labelMesh };
}

/**
 * Splits a Gridfinity bin mesh into separate Bambu Studio volumes so embossed 3D labels
 * (`label_glyph_*`) always print in contrasting Black or White based on the bin's color.
 */
export function splitBinMeshForAms(
  mesh: TriangleMesh,
  binName: string,
  bodyColor: string,
  labelText: string,
  amsMultiColor = true,
): Bambu3mfObjectVolume[] {
  const safeBodyColor = normalizeHexColor(bodyColor);

  if (!amsMultiColor) {
    return [{ name: binName, mesh, color: safeBodyColor }];
  }

  const { bodyMesh, labelMesh } = splitBinMeshIntoBodyAndLabel(mesh);
  if (!labelMesh) {
    return [{ name: binName, mesh, color: safeBodyColor }];
  }

  const cleanLabel = labelText.trim();
  const labelColor = pickContrastingLabelColor(safeBodyColor);

  return [
    { name: `${binName} — Body`, mesh: bodyMesh, color: safeBodyColor },
    {
      name: cleanLabel ? `${binName} — Label (${cleanLabel})` : `${binName} — Label`,
      mesh: labelMesh,
      color: labelColor,
    },
  ];
}

function serializeSubModelXml(
  volumes: Array<{ volId: number; mesh: TriangleMesh; uuid: string }>,
): string {
  const chunks: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n',
    ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n',
    ' <resources>\n',
  ];

  for (const vol of volumes) {
    const { positions, indices } = vol.mesh;
    const vertCount = Math.floor(positions.length / 3);
    const triCount = Math.floor(indices.length / 3);

    chunks.push(`  <object id="${vol.volId}" p:UUID="${vol.uuid}" type="model">\n`);
    chunks.push('   <mesh>\n');
    chunks.push('    <vertices>\n');
    for (let v = 0; v < vertCount; v++) {
      const o = v * 3;
      chunks.push(
        `     <vertex x="${fmtNum(positions[o])}" y="${fmtNum(positions[o + 1])}" z="${fmtNum(positions[o + 2])}"/>\n`,
      );
    }
    chunks.push('    </vertices>\n');
    chunks.push('    <triangles>\n');
    for (let t = 0; t < triCount; t++) {
      const o = t * 3;
      chunks.push(`     <triangle v1="${indices[o]}" v2="${indices[o + 1]}" v3="${indices[o + 2]}"/>\n`);
    }
    chunks.push('    </triangles>\n');
    chunks.push('   </mesh>\n');
    chunks.push('  </object>\n');
  }

  chunks.push(' </resources>\n');
  chunks.push(' <build/>\n');
  chunks.push('</model>\n');
  return chunks.join('');
}

function buildItemTransform(tx: number, ty: number, tz: number, rotated: boolean): string {
  const sx = fmtNum(tx);
  const sy = fmtNum(ty);
  const sz = fmtNum(tz);
  // Matches transformMesh(x' = -y + tx, y' = x + ty) in 3MF row-vector / Bambu column-major 4x3 layout
  return rotated ? `0 1 0 -1 0 0 0 0 1 ${sx} ${sy} ${sz}` : `1 0 0 0 1 0 0 0 1 ${sx} ${sy} ${sz}`;
}

/**
 * Generates a native Bambu Studio / OrcaSlicer multi-plate `.3mf` project archive
 * (3MF Core + Production Extension + Bambu `Metadata/model_settings.config` + `Metadata/project_settings.config`).
 */
export function buildBambu3mfArchive(options: Bambu3mfExportOptions): Bambu3mfExportResult {
  const encoder = new TextEncoder();
  const title = options.title?.trim() || 'Gridfinity Studio Project';
  const today = new Date().toISOString().slice(0, 10);

  // Build deduplicated 1-based AMS filament slot palette (max 16 AMS slots)
  const filamentColors: string[] = [];
  const colorToSlot = new Map<string, number>();

  const registerColor = (rawHex: string): number => {
    const hex = normalizeHexColor(rawHex);
    const existing = colorToSlot.get(hex);
    if (existing !== undefined) return existing;

    if (filamentColors.length < MAX_AMS_SLOTS) {
      filamentColors.push(hex);
      const slot = filamentColors.length; // 1-based extruder slot
      colorToSlot.set(hex, slot);
      return slot;
    }

    // Fallback to nearest existing AMS color if > 16 unique colors
    const [r, g, b] = parseRgb(hex);
    let bestSlot = 1;
    let bestDist = Infinity;
    for (let i = 0; i < filamentColors.length; i++) {
      const [cr, cg, cb] = parseRgb(filamentColors[i]);
      const d = Math.hypot(cr - r, cg - g, cb - b);
      if (d < bestDist) {
        bestDist = d;
        bestSlot = i + 1;
      }
    }
    return bestSlot;
  };

  if (options.filamentPalette) {
    for (const c of options.filamentPalette) {
      registerColor(c);
    }
  }

  // Filter objects that are actually referenced by at least one plate instance
  const referencedKeys = new Set<string>();
  for (const plate of options.plates) {
    for (const inst of plate.instances) {
      referencedKeys.add(inst.objectKey);
    }
  }

  const activeObjects = options.objects.filter(
    (obj) => referencedKeys.has(obj.key) && obj.volumes.some((v) => v.mesh.indices.length > 0),
  );

  interface PreparedVolume {
    volId: number;
    name: string;
    mesh: TriangleMesh;
    extruderSlot: number;
    triCount: number;
    uuid: string;
  }

  interface PreparedObject {
    key: string;
    name: string;
    modelIndex: number;
    subPath: string; // "/3D/Objects/object_N.model"
    zipPath: string; // "3D/Objects/object_N.model"
    assemblyId: number;
    assemblyUuid: string;
    primaryExtruderSlot: number;
    totalFaces: number;
    volumes: PreparedVolume[];
  }

  let nextId = 1;
  const preparedObjects: PreparedObject[] = [];
  const objectByKey = new Map<string, PreparedObject>();
  let multiColorObjectCount = 0;

  for (let idx = 0; idx < activeObjects.length; idx++) {
    const spec = activeObjects[idx];
    const modelIndex = idx + 1;
    const validVolumes = spec.volumes.filter((v) => v.mesh.indices.length > 0);
    const preparedVolumes: PreparedVolume[] = [];
    const distinctSlots = new Set<number>();
    let totalFaces = 0;

    for (const v of validVolumes) {
      const volId = nextId++;
      const slot = registerColor(v.color);
      distinctSlots.add(slot);
      const triCount = Math.floor(v.mesh.indices.length / 3);
      totalFaces += triCount;
      preparedVolumes.push({
        volId,
        name: v.name,
        mesh: v.mesh,
        extruderSlot: slot,
        triCount,
        uuid: `${hex8(volId)}${SUB_OBJECT_UUID_SUFFIX}`,
      });
    }

    if (distinctSlots.size > 1) {
      multiColorObjectCount++;
    }

    const assemblyId = nextId++;
    const zipPath = `3D/Objects/object_${modelIndex}.model`;
    const prep: PreparedObject = {
      key: spec.key,
      name: spec.name,
      modelIndex,
      subPath: `/${zipPath}`,
      zipPath,
      assemblyId,
      assemblyUuid: `${hex8(modelIndex)}${OBJECT_UUID_SUFFIX}`,
      primaryExtruderSlot: preparedVolumes[0].extruderSlot,
      totalFaces,
      volumes: preparedVolumes,
    };

    preparedObjects.push(prep);
    objectByKey.set(spec.key, prep);
  }

  if (filamentColors.length === 0) {
    registerColor('#D8744E');
  }

  // Assign per-object instance indices and world transforms across all plates
  const instanceCounterByObj = new Map<number, number>();
  let nextIdentifyId = 1;

  interface PreparedBuildItem {
    assemblyId: number;
    instanceIdx: number;
    identifyId: number;
    plateIndex: number;
    transform: string;
    itemUuid: string;
  }

  const allBuildItems: PreparedBuildItem[] = [];
  const nonEmptyPlates = options.plates.filter((p) =>
    p.instances.some((inst) => objectByKey.has(inst.objectKey)),
  );
  const totalPlates = Math.max(1, nonEmptyPlates.length);

  interface PreparedPlate {
    platerId: number;
    name: string;
    instances: PreparedBuildItem[];
  }
  const preparedPlates: PreparedPlate[] = [];

  for (let pIdx = 0; pIdx < nonEmptyPlates.length; pIdx++) {
    const plate = nonEmptyPlates[pIdx];
    const origin = computeBambuPlateOrigin(pIdx, totalPlates, options.bedWidthMm, options.bedDepthMm);
    const plateItems: PreparedBuildItem[] = [];

    for (const inst of plate.instances) {
      const obj = objectByKey.get(inst.objectKey);
      if (!obj) continue;
      const instIdx = instanceCounterByObj.get(obj.assemblyId) ?? 0;
      instanceCounterByObj.set(obj.assemblyId, instIdx + 1);
      const identifyId = nextIdentifyId++;

      const worldX = origin.x + inst.localCenterX;
      const worldY = origin.y + inst.localCenterY;
      const item: PreparedBuildItem = {
        assemblyId: obj.assemblyId,
        instanceIdx: instIdx,
        identifyId,
        plateIndex: pIdx,
        transform: buildItemTransform(worldX, worldY, 0, inst.rotated),
        itemUuid: `${hex8(identifyId)}${BUILD_UUID_SUFFIX}`,
      };
      plateItems.push(item);
      allBuildItems.push(item);
    }

    preparedPlates.push({
      platerId: pIdx + 1,
      name: plate.name || `Plate ${pIdx + 1}`,
      instances: plateItems,
    });
  }

  // 1. [Content_Types].xml
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n',
    ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n',
    ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n',
    ' <Default Extension="png" ContentType="image/png"/>\n',
    ' <Default Extension="gcode" ContentType="text/x.gcode"/>\n',
    ' <Default Extension="config" ContentType="text/plain"/>\n',
    '</Types>\n',
  ].join('');

  // 2. _rels/.rels
  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n',
    ' <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n',
    '</Relationships>\n',
  ].join('');

  // 3. 3D/_rels/3dmodel.model.rels
  const modelRelsLines = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n',
  ];
  for (let i = 0; i < preparedObjects.length; i++) {
    modelRelsLines.push(
      ` <Relationship Target="${escapeXml(preparedObjects[i].subPath)}" Id="rel-${i + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n`,
    );
  }
  modelRelsLines.push('</Relationships>\n');
  const modelRelsXml = modelRelsLines.join('');

  // 4. 3D/3dmodel.model (root assembly + build items)
  const rootModelLines = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n',
    ` <metadata name="Application">BambuStudio-${BAMBU_APP_VERSION}</metadata>\n`,
    ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n',
    ` <metadata name="Title">${escapeXml(title)}</metadata>\n`,
    ' <metadata name="Designer">Gridfinity Studio</metadata>\n',
    ` <metadata name="CreationDate">${today}</metadata>\n`,
    ` <metadata name="ModificationDate">${today}</metadata>\n`,
    ' <resources>\n',
  ];

  for (const obj of preparedObjects) {
    rootModelLines.push(`  <object id="${obj.assemblyId}" p:UUID="${obj.assemblyUuid}" type="model">\n`);
    rootModelLines.push('   <components>\n');
    for (let vIdx = 0; vIdx < obj.volumes.length; vIdx++) {
      const vol = obj.volumes[vIdx];
      const compUuid = `${hex8(vIdx + (obj.modelIndex << 16))}${COMPONENT_UUID_SUFFIX}`;
      rootModelLines.push(
        `    <component p:path="${escapeXml(obj.subPath)}" objectid="${vol.volId}" p:UUID="${compUuid}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`,
      );
    }
    rootModelLines.push('   </components>\n');
    rootModelLines.push('  </object>\n');
  }

  rootModelLines.push(' </resources>\n');
  if (allBuildItems.length === 0) {
    rootModelLines.push(' <build/>\n');
  } else {
    rootModelLines.push(` <build p:UUID="${BUILD_UUID}">\n`);
    for (const item of allBuildItems) {
      rootModelLines.push(
        `  <item objectid="${item.assemblyId}" p:UUID="${item.itemUuid}" transform="${item.transform}" printable="1"/>\n`,
      );
    }
    rootModelLines.push(' </build>\n');
  }
  rootModelLines.push('</model>\n');
  const rootModelXml = rootModelLines.join('');

  // 5. Metadata/model_settings.config (object names, AMS extruder slots, multi-plate mapping, assemble)
  const modelSettingsLines = [
    '<?xml version="1.0" encoding="UTF-8"?>\n',
    '<config>\n',
  ];

  for (const obj of preparedObjects) {
    modelSettingsLines.push(`  <object id="${obj.assemblyId}">\n`);
    modelSettingsLines.push(`    <metadata key="name" value="${escapeXml(obj.name)}"/>\n`);
    modelSettingsLines.push(`    <metadata key="extruder" value="${obj.primaryExtruderSlot}"/>\n`);
    modelSettingsLines.push(`    <metadata face_count="${obj.totalFaces}"/>\n`);
    for (const vol of obj.volumes) {
      modelSettingsLines.push(`    <part id="${vol.volId}" subtype="normal_part">\n`);
      modelSettingsLines.push(`      <metadata key="name" value="${escapeXml(vol.name)}"/>\n`);
      modelSettingsLines.push('      <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>\n');
      modelSettingsLines.push(`      <metadata key="extruder" value="${vol.extruderSlot}"/>\n`);
      modelSettingsLines.push(
        `      <mesh_stat face_count="${vol.triCount}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/>\n`,
      );
      modelSettingsLines.push('    </part>\n');
    }
    modelSettingsLines.push('  </object>\n');
  }

  for (const plate of preparedPlates) {
    modelSettingsLines.push('  <plate>\n');
    modelSettingsLines.push(`    <metadata key="plater_id" value="${plate.platerId}"/>\n`);
    modelSettingsLines.push(`    <metadata key="plater_name" value="${escapeXml(plate.name)}"/>\n`);
    modelSettingsLines.push('    <metadata key="locked" value="false"/>\n');
    for (const inst of plate.instances) {
      modelSettingsLines.push('    <model_instance>\n');
      modelSettingsLines.push(`      <metadata key="object_id" value="${inst.assemblyId}"/>\n`);
      modelSettingsLines.push(`      <metadata key="instance_id" value="${inst.instanceIdx}"/>\n`);
      modelSettingsLines.push(`      <metadata key="identify_id" value="${inst.identifyId}"/>\n`);
      modelSettingsLines.push('    </model_instance>\n');
    }
    modelSettingsLines.push('  </plate>\n');
  }

  modelSettingsLines.push('  <assemble>\n');
  for (const item of allBuildItems) {
    modelSettingsLines.push(
      `   <assemble_item object_id="${item.assemblyId}" instance_id="${item.instanceIdx}" transform="1 0 0 0 1 0 0 0 1 0 0 0" offset="0 0 0" />\n`,
    );
  }
  modelSettingsLines.push('  </assemble>\n');
  modelSettingsLines.push('</config>\n');
  const modelSettingsXml = modelSettingsLines.join('');

  // 6. Metadata/project_settings.config (AMS filament color slots + support-free Gridfinity default)
  const slotCount = filamentColors.length;
  const projectSettingsJson = JSON.stringify(
    {
      version: BAMBU_APP_VERSION,
      filament_colour: filamentColors,
      filament_type: Array.from({ length: slotCount }, () => 'PLA'),
      filament_density: Array.from({ length: slotCount }, () => '1.24'),
      filament_diameter: Array.from({ length: slotCount }, () => '1.75'),
      enable_support: '0',
    },
    null,
    2,
  );

  // Pack all ZIP entries
  const entries: ZipEntry[] = [
    { filename: '[Content_Types].xml', data: encoder.encode(contentTypesXml) },
    { filename: '_rels/.rels', data: encoder.encode(rootRelsXml) },
    { filename: '3D/3dmodel.model', data: encoder.encode(rootModelXml) },
    { filename: '3D/_rels/3dmodel.model.rels', data: encoder.encode(modelRelsXml) },
  ];

  for (const obj of preparedObjects) {
    const subXml = serializeSubModelXml(obj.volumes);
    entries.push({ filename: obj.zipPath, data: encoder.encode(subXml) });
  }

  entries.push(
    { filename: 'Metadata/model_settings.config', data: encoder.encode(modelSettingsXml) },
    { filename: 'Metadata/project_settings.config', data: encoder.encode(projectSettingsJson) },
  );

  return {
    bytes: createZipArchive(entries),
    plateCount: preparedPlates.length,
    objectCount: preparedObjects.length,
    instanceCount: allBuildItems.length,
    filamentColors,
    multiColorObjectCount,
  };
}

/**
 * Convenience helper to export a single Gridfinity bin as a Bambu Studio `.3mf`
 * centered on Plate 1, preserving filament color and AMS two-color embossed label.
 */
export function buildSingleBin3mf(
  bin: BinConfig,
  mesh: TriangleMesh,
  bed: BedPreset,
  labelStyle: LabelStyleConfig,
): Bambu3mfExportResult {
  const cleanLabel = bin.cutouts && bin.cutouts.length > 0 ? '' : bin.labelText.trim();
  const displayName = cleanLabel ? `${cleanLabel} (${describeBinShape(bin)})` : `${bin.name} (${describeBinShape(bin)})`;
  const volumes = splitBinMeshForAms(
    mesh,
    displayName,
    bin.color,
    cleanLabel,
    labelStyle.mode === 'flush',
  );

  return buildBambu3mfArchive({
    title: `Gridfinity ${displayName}`,
    bedWidthMm: bed.widthMm,
    bedDepthMm: bed.depthMm,
    objects: [{ key: `bin:${bin.id}`, name: displayName, volumes }],
    plates: [
      {
        name: 'Plate 1',
        instances: [
          {
            objectKey: `bin:${bin.id}`,
            localCenterX: bed.widthMm / 2,
            localCenterY: bed.depthMm / 2,
            rotated: false,
          },
        ],
      },
    ],
  });
}

/**
 * Exports a 2 mm fast-print cutout Test-Fit Ring gauge centered on Plate 1 as a `.3mf`.
 */
export function buildTestFitRing3mf(
  name: string,
  color: string,
  mesh: TriangleMesh,
  bed: BedPreset,
): Bambu3mfExportResult {
  const displayName = `${name.trim() || 'Cutout'} 2mm Test-Fit Ring`;
  const volumes = splitBinMeshForAms(mesh, displayName, color, '', false);

  return buildBambu3mfArchive({
    title: displayName,
    bedWidthMm: bed.widthMm,
    bedDepthMm: bed.depthMm,
    objects: [{ key: 'test-fit-ring', name: displayName, volumes }],
    plates: [
      {
        name: 'Plate 1',
        instances: [
          {
            objectKey: 'test-fit-ring',
            localCenterX: bed.widthMm / 2,
            localCenterY: bed.depthMm / 2,
            rotated: false,
          },
        ],
      },
    ],
  });
}

export interface Project3mfMeshResolvers {
  getBinMesh: (bin: BinConfig) => TriangleMesh;
  getTileMesh: (tile: BaseplateTileSpec) => TriangleMesh;
  getSpacerMesh: (spacer: SpacerStripSpec) => TriangleMesh;
}

/**
 * Exports an entire multi-plate auto-arranged Gridfinity project (bins, baseplate tiles,
 * edge spacers) into a single native Bambu Studio `.3mf` project file with preserved colors,
 * per-plate arrangement, deduplicated meshes, and automatic Black/White AMS flush labels.
 */
export function buildProject3mf(
  pack: ProjectPackResult,
  bed: BedPreset,
  labelStyle: LabelStyleConfig,
  resolvers: Project3mfMeshResolvers,
  title = 'Gridfinity Drawer Project',
): Bambu3mfExportResult {
  const objectsByKey = new Map<string, Bambu3mfObjectSpec>();
  const plates: Bambu3mfPlateSpec[] = [];
  const useAmsLabels = labelStyle.mode === 'flush';

  for (let pIdx = 0; pIdx < pack.plates.length; pIdx++) {
    const packedPlate = pack.plates[pIdx];
    const plateInstances: Bambu3mfPlacedInstance[] = [];

    for (const placed of packedPlate.items) {
      let objKey = '';
      if (placed.kind === 'bin' && placed.bin) {
        const bin = placed.bin;
        objKey = `bin:${bin.id}`;
        if (!objectsByKey.has(objKey)) {
          const cleanLabel = bin.cutouts && bin.cutouts.length > 0 ? '' : bin.labelText.trim();
          const name = cleanLabel
            ? `${cleanLabel} (${describeBinShape(bin)})`
            : `${bin.name} (${describeBinShape(bin)})`;
          const mesh = resolvers.getBinMesh(bin);
          const volumes = splitBinMeshForAms(
            mesh,
            name,
            bin.color,
            cleanLabel,
            useAmsLabels,
          );
          objectsByKey.set(objKey, { key: objKey, name, volumes });
        }
      } else if (placed.kind === 'baseplate' && placed.tile) {
        const tile = placed.tile;
        const cornerSig = `${tile.outerNorth ? 1 : 0}${tile.outerSouth ? 1 : 0}${tile.outerEast ? 1 : 0}${tile.outerWest ? 1 : 0}`;
        objKey = `baseplate:${tile.cols}x${tile.rows}:${cornerSig}:${normalizeHexColor(placed.color)}`;
        if (!objectsByKey.has(objKey)) {
          const mesh = resolvers.getTileMesh(tile);
          objectsByKey.set(objKey, {
            key: objKey,
            name: tile.label,
            volumes: [{ name: tile.label, mesh, color: placed.color }],
          });
        }
      } else if (placed.kind === 'spacer' && placed.spacer) {
        const spacer = placed.spacer;
        objKey = `spacer:${spacer.widthMm.toFixed(2)}x${spacer.depthMm.toFixed(2)}x${spacer.heightMm.toFixed(2)}:${normalizeHexColor(placed.color)}`;
        if (!objectsByKey.has(objKey)) {
          const mesh = resolvers.getSpacerMesh(spacer);
          objectsByKey.set(objKey, {
            key: objKey,
            name: spacer.label,
            volumes: [{ name: spacer.label, mesh, color: placed.color }],
          });
        }
      } else {
        continue;
      }

      plateInstances.push({
        objectKey: objKey,
        localCenterX: placed.x + placed.width / 2,
        localCenterY: placed.y + placed.depth / 2,
        rotated: placed.rotated,
      });
    }

    plates.push({
      name: `Plate ${pIdx + 1}`,
      instances: plateInstances,
    });
  }

  return buildBambu3mfArchive({
    title,
    bedWidthMm: bed.widthMm,
    bedDepthMm: bed.depthMm,
    objects: Array.from(objectsByKey.values()),
    plates,
  });
}
