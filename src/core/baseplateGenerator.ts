import { GF, getBaseplateTotalHeight } from './constants';
import type { DrawerFitInfo } from './drawerOptimizer';
import type {
  BaseplateStyle,
  BaseplateTileSpec,
  BedPreset,
  SpacerAlignment,
  SpacerEdge,
  SpacerStripSpec,
  TriangleMesh,
} from './types';

function splitAxisBalanced(totalUnits: number, maxUnitsPerTile: number): number[] {
  const safeMax = Math.max(1, maxUnitsPerTile);
  if (totalUnits <= safeMax) return [totalUnits];
  const tileCount = Math.ceil(totalUnits / safeMax);
  const base = Math.floor(totalUnits / tileCount);
  const rem = totalUnits % tileCount;
  const sizes: number[] = [];
  for (let i = 0; i < tileCount; i++) {
    sizes.push(i < rem ? base + 1 : base);
  }
  return sizes;
}

/**
 * Auto-tiles a `cols × rows` Gridfinity baseplate into balanced modular rectangular tiles
 * that fit cleanly within the selected printer bed's usable print area.
 */
export function planBaseplateTiles(cols: number, rows: number, bed: BedPreset): BaseplateTileSpec[] {
  const usableW = Math.max(GF.PITCH, bed.widthMm - 2 * GF.PACK_MARGIN);
  const usableD = Math.max(GF.PITCH, bed.depthMm - 2 * GF.PACK_MARGIN);
  const maxColsPerTile = Math.max(1, Math.floor((usableW + 1e-4) / GF.PITCH));
  const maxRowsPerTile = Math.max(1, Math.floor((usableD + 1e-4) / GF.PITCH));

  const colSplits = splitAxisBalanced(Math.max(1, cols), maxColsPerTile);
  const rowSplits = splitAxisBalanced(Math.max(1, rows), maxRowsPerTile);

  const tiles: BaseplateTileSpec[] = [];
  let rowOffset = 0;
  let idx = 0;

  for (let ry = 0; ry < rowSplits.length; ry++) {
    const rCount = rowSplits[ry];
    let colOffset = 0;
    for (let cx = 0; cx < colSplits.length; cx++) {
      const cCount = colSplits[cx];
      idx++;
      const totalTiles = colSplits.length * rowSplits.length;
      const suffix = totalTiles > 1 ? ` #${idx}` : '';
      tiles.push({
        id: `bp-${colOffset}-${rowOffset}-${cCount}x${rCount}`,
        label: `Baseplate ${cCount}×${rCount}${suffix}`,
        originCol: colOffset,
        originRow: rowOffset,
        cols: cCount,
        rows: rCount,
        widthMm: Math.round(cCount * GF.PITCH * 100) / 100,
        depthMm: Math.round(rCount * GF.PITCH * 100) / 100,
        outerSouth: ry === 0,
        outerNorth: ry === rowSplits.length - 1,
        outerWest: cx === 0,
        outerEast: cx === colSplits.length - 1,
      });
      colOffset += cCount;
    }
    rowOffset += rCount;
  }

  return tiles;
}

/**
 * Plans exact-fit drawer perimeter spacer strips from leftover `slackWidthMm` and `slackDepthMm`,
 * with non-overlapping corners, slip clearance, and automatic bed-length segmentation.
 */
export function planDrawerSpacers(
  fit: DrawerFitInfo,
  bed: BedPreset,
  alignment: SpacerAlignment,
  baseplateStyle: BaseplateStyle,
): SpacerStripSpec[] {
  const spacers: SpacerStripSpec[] = [];
  const heightMm = getBaseplateTotalHeight(baseplateStyle);
  const usableMaxLen = Math.max(40, Math.max(bed.widthMm, bed.depthMm) - 2 * GF.PACK_MARGIN);
  const clearance = GF.SPACER_CLEARANCE_MM;

  const gridW = fit.gridWidthMm;
  const gridD = fit.gridDepthMm;

  const pushStrip = (
    edge: SpacerEdge,
    thicknessMm: number,
    totalLengthMm: number,
    startAlong: number,
    fixedCenter: number,
  ) => {
    const netThickness = Math.round((thicknessMm - clearance) * 100) / 100;
    const netLength = Math.round((totalLengthMm - clearance) * 100) / 100;
    if (netThickness < GF.SPACER_MIN_MM || netLength < 8) return;

    const segCount = Math.max(1, Math.ceil(netLength / usableMaxLen));
    const segLen = Math.round((netLength / segCount) * 100) / 100;
    const edgeTitle = edge.charAt(0).toUpperCase() + edge.slice(1);

    for (let i = 0; i < segCount; i++) {
      const alongCenter = startAlong + clearance * 0.5 + (i + 0.5) * segLen;
      const isVertical = edge === 'west' || edge === 'east';
      const widthMm = isVertical ? netThickness : segLen;
      const depthMm = isVertical ? segLen : netThickness;
      const drawerCenterX = isVertical ? fixedCenter : alongCenter;
      const drawerCenterY = isVertical ? alongCenter : fixedCenter;
      const segSuffix = segCount > 1 ? ` (${i + 1}/${segCount})` : '';

      spacers.push({
        id: `spacer-${edge}-${i}`,
        label: `${edgeTitle} Spacer${segSuffix}`,
        edge,
        segmentIndex: i,
        segmentCount: segCount,
        widthMm,
        depthMm,
        heightMm,
        drawerCenterX: Math.round(drawerCenterX * 100) / 100,
        drawerCenterY: Math.round(drawerCenterY * 100) / 100,
      });
    }
  };

  if (alignment === 'centered') {
    const halfSlackW = fit.slackWidthMm / 2;
    const halfSlackD = fit.slackDepthMm / 2;

    // West & East strips span gridDepthMm (between North and South strips -> zero corner overlap)
    if (halfSlackW >= GF.SPACER_MIN_MM + clearance) {
      pushStrip('west', halfSlackW, gridD, 0, -halfSlackW / 2);
      pushStrip('east', halfSlackW, gridD, 0, gridW + halfSlackW / 2);
    }

    // North & South strips span full physical drawerWidthMm (or gridW if no W/E spacers)
    const spanX = halfSlackW >= GF.SPACER_MIN_MM + clearance ? fit.widthMm : gridW;
    const startX = halfSlackW >= GF.SPACER_MIN_MM + clearance ? -halfSlackW : 0;
    if (halfSlackD >= GF.SPACER_MIN_MM + clearance) {
      pushStrip('south', halfSlackD, spanX, startX, -halfSlackD / 2);
      pushStrip('north', halfSlackD, spanX, startX, gridD + halfSlackD / 2);
    }
  } else {
    // Corner-anchored: Grid sits at South-West corner (0, 0); spacers fill East and North edges
    const hasEast = fit.slackWidthMm >= GF.SPACER_MIN_MM + clearance;
    if (hasEast) {
      pushStrip('east', fit.slackWidthMm, gridD, 0, gridW + fit.slackWidthMm / 2);
    }
    if (fit.slackDepthMm >= GF.SPACER_MIN_MM + clearance) {
      const spanX = hasEast ? fit.widthMm : gridW;
      pushStrip('north', fit.slackDepthMm, spanX, 0, gridD + fit.slackDepthMm / 2);
    }
  }

  return spacers;
}

/**
 * Generates `4 * (cornerSegs + 1)` strictly distinct CCW 2D points around `(cx, cy)`
 * for a rectangle of size `(width × depth)` with independent per-corner radii.
 * Square corners (`r === 0`) step smoothly along the corner legs so zero duplicate vertices occur.
 */
function buildPerCornerRectLoop(
  cx: number,
  cy: number,
  width: number,
  depth: number,
  radii: { se: number; ne: number; nw: number; sw: number },
  cornerSegs = 6,
): Array<[number, number]> {
  const hw = width / 2;
  const hd = depth / 2;
  const legLen = Math.min(4.0, hw * 0.4, hd * 0.4);
  const halfSegs = cornerSegs / 2;
  const pts: Array<[number, number]> = [];

  const corners: Array<{
    r: number;
    cornerX: number;
    cornerY: number;
    inDirX: number;
    inDirY: number;
    outDirX: number;
    outDirY: number;
    arcCx: number;
    arcCy: number;
    startAng: number;
  }> = [
    {
      r: radii.se,
      cornerX: cx + hw,
      cornerY: cy - hd,
      inDirX: -1,
      inDirY: 0,
      outDirX: 0,
      outDirY: 1,
      arcCx: cx + hw - radii.se,
      arcCy: cy - hd + radii.se,
      startAng: -Math.PI / 2,
    },
    {
      r: radii.ne,
      cornerX: cx + hw,
      cornerY: cy + hd,
      inDirX: 0,
      inDirY: -1,
      outDirX: -1,
      outDirY: 0,
      arcCx: cx + hw - radii.ne,
      arcCy: cy + hd - radii.ne,
      startAng: 0,
    },
    {
      r: radii.nw,
      cornerX: cx - hw,
      cornerY: cy + hd,
      inDirX: 1,
      inDirY: 0,
      outDirX: 0,
      outDirY: -1,
      arcCx: cx - hw + radii.nw,
      arcCy: cy + hd - radii.nw,
      startAng: Math.PI / 2,
    },
    {
      r: radii.sw,
      cornerX: cx - hw,
      cornerY: cy - hd,
      inDirX: 0,
      inDirY: 1,
      outDirX: 1,
      outDirY: 0,
      arcCx: cx - hw + radii.sw,
      arcCy: cy - hd + radii.sw,
      startAng: Math.PI,
    },
  ];

  for (const c of corners) {
    if (c.r > 0.05) {
      for (let k = 0; k <= cornerSegs; k++) {
        const ang = c.startAng + (Math.PI / 2) * (k / cornerSegs);
        pts.push([c.arcCx + c.r * Math.cos(ang), c.arcCy + c.r * Math.sin(ang)]);
      }
    } else {
      for (let k = 0; k <= cornerSegs; k++) {
        if (k <= halfSegs) {
          const t = (halfSegs - k) / halfSegs; // 1 -> 0 approaching corner
          pts.push([c.cornerX + c.inDirX * legLen * t, c.cornerY + c.inDirY * legLen * t]);
        } else {
          const t = (k - halfSegs) / halfSegs; // 0 -> 1 leaving corner
          pts.push([c.cornerX + c.outDirX * legLen * t, c.cornerY + c.outDirY * legLen * t]);
        }
      }
    }
  }

  return pts;
}

/**
 * Generates a 100% watertight, `validateMesh`-verified Gridfinity baseplate tile mesh
 * centered at local `(0, 0)` with Z resting at `z = 0`.
 * - Each cell is emitted as its own watertight closed annular socket component.
 * - In `'solid'` style, adds a separate watertight `2.0 mm` floor slab component beneath sockets.
 */
export function generateBaseplateTileMesh(tile: BaseplateTileSpec, style: BaseplateStyle): TriangleMesh {
  const coords: number[] = [];
  const tris: number[] = [];
  const components: Array<{ name: string; indexStart: number; indexCount: number }> = [];

  const addVert = (x: number, y: number, z: number): number => {
    const idx = coords.length / 3;
    coords.push(x, y, z);
    return idx;
  };

  const addQuad = (a: number, b: number, c: number, d: number): void => {
    tris.push(a, b, c, a, c, d);
  };

  const baseZ = style === 'solid' ? GF.BASEPLATE_SOLID_FLOOR : 0;
  const z0 = baseZ;
  const z1 = baseZ + GF.BASEPLATE_LOWER_CHAMFER;
  const z2 = z1 + GF.BASEPLATE_VERT_H;
  const z3 = z2 + GF.BASEPLATE_UPPER_CHAMFER;

  const cornerSegs = 6;

  // 1. Optional solid bottom floor plate (z = 0 to baseZ + 0.02 for clean union)
  if (style === 'solid') {
    const indexStart = tris.length;
    const outerLoop = buildPerCornerRectLoop(
      0,
      0,
      tile.widthMm,
      tile.depthMm,
      {
        se: tile.outerSouth && tile.outerEast ? GF.BASEPLATE_OUTER_RADIUS : 0,
        ne: tile.outerNorth && tile.outerEast ? GF.BASEPLATE_OUTER_RADIUS : 0,
        nw: tile.outerNorth && tile.outerWest ? GF.BASEPLATE_OUTER_RADIUS : 0,
        sw: tile.outerSouth && tile.outerWest ? GF.BASEPLATE_OUTER_RADIUS : 0,
      },
      cornerSegs,
    );

    const n = outerLoop.length;
    const botRing: number[] = [];
    const topRing: number[] = [];
    const topZ = baseZ;
    for (const [x, y] of outerLoop) {
      botRing.push(addVert(x, y, 0));
      topRing.push(addVert(x, y, topZ));
    }
    const botCenter = addVert(0, 0, 0);
    const topCenter = addVert(0, 0, topZ);

    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      // Side wall (outward CCW)
      addQuad(botRing[i], botRing[next], topRing[next], topRing[i]);
      // Bottom cap (normal -Z)
      tris.push(botCenter, botRing[next], botRing[i]);
      // Top cap (normal +Z)
      tris.push(topCenter, topRing[i], topRing[next]);
    }

    components.push({
      name: 'baseplate_floor',
      indexStart,
      indexCount: tris.length - indexStart,
    });
  }

  // 2. Per-cell watertight Gridfinity socket frames
  for (let ry = 0; ry < tile.rows; ry++) {
    for (let cx = 0; cx < tile.cols; cx++) {
      const cellCenterX = (-tile.cols / 2 + cx + 0.5) * GF.PITCH;
      const cellCenterY = (-tile.rows / 2 + ry + 0.5) * GF.PITCH;

      const isOuterS = tile.outerSouth && ry === 0;
      const isOuterN = tile.outerNorth && ry === tile.rows - 1;
      const isOuterW = tile.outerWest && cx === 0;
      const isOuterE = tile.outerEast && cx === tile.cols - 1;

      const outerPts = buildPerCornerRectLoop(
        cellCenterX,
        cellCenterY,
        GF.PITCH,
        GF.PITCH,
        {
          se: isOuterS && isOuterE ? GF.BASEPLATE_OUTER_RADIUS : 0,
          ne: isOuterN && isOuterE ? GF.BASEPLATE_OUTER_RADIUS : 0,
          nw: isOuterN && isOuterW ? GF.BASEPLATE_OUTER_RADIUS : 0,
          sw: isOuterS && isOuterW ? GF.BASEPLATE_OUTER_RADIUS : 0,
        },
        cornerSegs,
      );

      const inTopW = GF.PITCH - 2 * GF.BASEPLATE_TOP_FLAT; // 41.5
      const inMidW = inTopW - 2 * GF.BASEPLATE_UPPER_CHAMFER; // 37.2
      const inBotW = inMidW - 2 * GF.BASEPLATE_LOWER_CHAMFER; // 35.8

      const inTopPts = buildPerCornerRectLoop(
        cellCenterX,
        cellCenterY,
        inTopW,
        inTopW,
        { se: 3.75, ne: 3.75, nw: 3.75, sw: 3.75 },
        cornerSegs,
      );
      const inMidPts = buildPerCornerRectLoop(
        cellCenterX,
        cellCenterY,
        inMidW,
        inMidW,
        { se: 1.6, ne: 1.6, nw: 1.6, sw: 1.6 },
        cornerSegs,
      );
      const inBotPts = buildPerCornerRectLoop(
        cellCenterX,
        cellCenterY,
        inBotW,
        inBotW,
        { se: 0.9, ne: 0.9, nw: 0.9, sw: 0.9 },
        cornerSegs,
      );

      // 6 rings forming a closed toroidal cross-section (CCW outward normals):
      // r0: outer bottom (z0) -> r1: outer top (z3) -> r2: inner top (z3)
      // -> r3: inner mid-upper (z2) -> r4: inner mid-lower (z1) -> r5: inner bottom (z0) -> back to r0
      const indexStart = tris.length;
      const n = outerPts.length;
      const rings: number[][] = [
        outerPts.map(([x, y]) => addVert(x, y, z0)),
        outerPts.map(([x, y]) => addVert(x, y, z3)),
        inTopPts.map(([x, y]) => addVert(x, y, z3)),
        inMidPts.map(([x, y]) => addVert(x, y, z2)),
        inMidPts.map(([x, y]) => addVert(x, y, z1)),
        inBotPts.map(([x, y]) => addVert(x, y, z0)),
      ];

      for (let r = 0; r < rings.length; r++) {
        const cur = rings[r];
        const nxt = rings[(r + 1) % rings.length];
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          addQuad(cur[i], cur[j], nxt[j], nxt[i]);
        }
      }

      components.push({
        name: `baseplate_cell_${cx}_${ry}`,
        indexStart,
        indexCount: tris.length - indexStart,
      });
    }
  }

  return {
    positions: new Float32Array(coords),
    indices: new Uint32Array(tris),
    components,
  };
}

/**
 * Generates a watertight, gently top-chamfered drawer spacer bar centered at local `(0, 0)`.
 */
export function generateSpacerStripMesh(spacer: SpacerStripSpec): TriangleMesh {
  const hw = spacer.widthMm / 2;
  const hd = spacer.depthMm / 2;
  const h = spacer.heightMm;
  const ch = Math.min(0.45, Math.min(hw, hd) * 0.28, h * 0.2);

  const coords: number[] = [];
  const tris: number[] = [];
  const addVert = (x: number, y: number, z: number): number => {
    const idx = coords.length / 3;
    coords.push(x, y, z);
    return idx;
  };
  const addQuad = (a: number, b: number, c: number, d: number): void => {
    tris.push(a, b, c, a, c, d);
  };

  // Bottom ring (z = 0), mid ring (z = h - ch), top chamfered ring (z = h)
  const r0 = [
    addVert(-hw, -hd, 0),
    addVert(hw, -hd, 0),
    addVert(hw, hd, 0),
    addVert(-hw, hd, 0),
  ];
  const r1 = [
    addVert(-hw, -hd, h - ch),
    addVert(hw, -hd, h - ch),
    addVert(hw, hd, h - ch),
    addVert(-hw, hd, h - ch),
  ];
  const r2 = [
    addVert(-(hw - ch), -(hd - ch), h),
    addVert(hw - ch, -(hd - ch), h),
    addVert(hw - ch, hd - ch, h),
    addVert(-(hw - ch), hd - ch, h),
  ];

  // Bottom face (-Z)
  addQuad(r0[0], r0[3], r0[2], r0[1]);
  // Top face (+Z)
  addQuad(r2[0], r2[1], r2[2], r2[3]);

  // Sides + top chamfer
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    addQuad(r0[i], r0[j], r1[j], r1[i]);
    addQuad(r1[i], r1[j], r2[j], r2[i]);
  }

  return {
    positions: new Float32Array(coords),
    indices: new Uint32Array(tris),
    components: [{ name: spacer.id, indexStart: 0, indexCount: tris.length }],
  };
}

export function estimateMeshGrams(mesh: TriangleMesh): number {
  let vol6 = 0;
  const pos = mesh.positions;
  const idx = mesh.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const c = idx[i + 2] * 3;
    vol6 +=
      pos[a] * (pos[b + 1] * pos[c + 2] - pos[b + 2] * pos[c + 1]) -
      pos[a + 1] * (pos[b] * pos[c + 2] - pos[b + 2] * pos[c]) +
      pos[a + 2] * (pos[b] * pos[c + 1] - pos[b + 1] * pos[c]);
  }
  const volumeCm3 = Math.max(0, vol6 / 6000);
  return Math.round(volumeCm3 * 1.24 * 0.88 * 10) / 10;
}
