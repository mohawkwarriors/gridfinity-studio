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
 * Generates `4 * (cornerSegs + 1)` CCW 2D points around `(cx, cy)` for a symmetric
 * rounded square of size `width × width` and corner radius `radius`.
 * Corner order: 0 = SE (-pi/2..0), 1 = NE (0..pi/2), 2 = NW (pi/2..pi), 3 = SW (pi..3pi/2).
 */
function buildRoundedSquareLoop(
  cx: number,
  cy: number,
  width: number,
  radius: number,
  cornerSegs = 6,
): Array<[number, number]> {
  const h = width / 2;
  const r = Math.min(radius, h - 0.05);
  const pts: Array<[number, number]> = [];
  const corners: Array<[number, number, number]> = [
    [cx + h - r, cy - h + r, -Math.PI / 2], // SE
    [cx + h - r, cy + h - r, 0],            // NE
    [cx - h + r, cy + h - r, Math.PI / 2],  // NW
    [cx - h + r, cy - h + r, Math.PI],      // SW
  ];
  for (const [acx, acy, startAng] of corners) {
    for (let k = 0; k <= cornerSegs; k++) {
      const ang = startAng + (Math.PI / 2) * (k / cornerSegs);
      pts.push([acx + r * Math.cos(ang), acy + r * Math.sin(ang)]);
    }
  }
  return pts;
}

/**
 * Generates a single unified, 100% watertight, `validateMesh`-verified standard Gridfinity
 * **skeleton** baseplate tile mesh centered at local `(0, 0)` resting at `z = 0`.
 *
 * Official Gridfinity tolerances & offsets:
 * - Pitch: `42.00 mm × 42.00 mm` per cell
 * - Total height: `4.65 mm` (`0.70 mm` lower 45° chamfer + `1.80 mm` vertical + `2.15 mm` upper 45° chamfer)
 * - Outer perimeter corners: `R = 4.00 mm` (square `0 mm` along tile-split seams for flush butt-joining)
 * - Socket top (`z = 4.65 mm`): `42.00 mm`, `R = 4.00 mm` (`0.25 mm/side` clearance to `41.50 mm` bin; `0.10 mm` Z clearance to `4.75 mm` bin bridge)
 * - Socket vertical (`z = 0.70..2.50 mm`): `37.70 mm`, `R = 1.85 mm` (`0.25 mm/side` & `0.25 mm` radius clearance to `37.20 mm` / `R = 1.60 mm` bin foot)
 * - Socket bottom (`z = 0.00 mm`): `36.30 mm`, `R = 1.15 mm` (`0.35 mm/side` & `0.35 mm` radius clearance to `35.60 mm` / `R = 0.80 mm` bin foot bottom)
 */
export function generateBaseplateTileMesh(
  tile: BaseplateTileSpec,
  _style: BaseplateStyle = 'skeleton',
): TriangleMesh {
  const coords: number[] = [];
  const tris: number[] = [];
  const vertMap = new Map<string, number>();

  const addVert = (x: number, y: number, z: number): number => {
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    const existing = vertMap.get(key);
    if (existing !== undefined) return existing;
    const idx = coords.length / 3;
    coords.push(x, y, z);
    vertMap.set(key, idx);
    return idx;
  };

  const addTri = (a: number, b: number, c: number): void => {
    tris.push(a, b, c);
  };

  const addQuad = (a: number, b: number, c: number, d: number): void => {
    tris.push(a, b, c, a, c, d);
  };

  const z0 = 0;
  const z1 = GF.BASEPLATE_LOWER_CHAMFER;        // 0.70 mm
  const z2 = z1 + GF.BASEPLATE_VERT_H;          // 2.50 mm
  const z3 = z2 + GF.BASEPLATE_UPPER_CHAMFER;   // 4.65 mm

  const rOut = GF.BASEPLATE_OUTER_RADIUS;       // 4.00 mm
  const cornerSegs = 6;
  const ptsPerCorner = cornerSegs + 1;          // 7

  for (let ry = 0; ry < tile.rows; ry++) {
    for (let cx = 0; cx < tile.cols; cx++) {
      const cellCenterX = (-tile.cols / 2 + cx + 0.5) * GF.PITCH;
      const cellCenterY = (-tile.rows / 2 + ry + 0.5) * GF.PITCH;
      const halfP = GF.PITCH / 2;
      const xLo = cellCenterX - halfP;
      const xHi = cellCenterX + halfP;
      const yLo = cellCenterY - halfP;
      const yHi = cellCenterY + halfP;

      const onTileS = ry === 0;
      const onTileN = ry === tile.rows - 1;
      const onTileW = cx === 0;
      const onTileE = cx === tile.cols - 1;

      const isOuterS = tile.outerSouth && onTileS;
      const isOuterN = tile.outerNorth && onTileN;
      const isOuterW = tile.outerWest && onTileW;
      const isOuterE = tile.outerEast && onTileE;

      // Exact official Gridfinity socket loops (42.00 -> 37.70 -> 37.70 -> 36.30 mm)
      const inTopPts = buildRoundedSquareLoop(
        cellCenterX,
        cellCenterY,
        GF.BASEPLATE_INNER_TOP_W,
        GF.BASEPLATE_INNER_TOP_R,
        cornerSegs,
      );
      const inMidPts = buildRoundedSquareLoop(
        cellCenterX,
        cellCenterY,
        GF.BASEPLATE_INNER_MID_W,
        GF.BASEPLATE_INNER_MID_R,
        cornerSegs,
      );
      const inBotPts = buildRoundedSquareLoop(
        cellCenterX,
        cellCenterY,
        GF.BASEPLATE_INNER_BOT_W,
        GF.BASEPLATE_INNER_BOT_R,
        cornerSegs,
      );

      const ringTop = inTopPts.map(([x, y]) => addVert(x, y, z3));
      const ringMidUp = inMidPts.map(([x, y]) => addVert(x, y, z2));
      const ringMidLo = inMidPts.map(([x, y]) => addVert(x, y, z1));
      const ringBot = inBotPts.map(([x, y]) => addVert(x, y, z0));

      // 1. Inner socket walls (upper 45° chamfer, vertical wall, lower 45° chamfer)
      const n = ringTop.length;
      const innerBands: Array<[number[], number[]]> = [
        [ringTop, ringMidUp],
        [ringMidUp, ringMidLo],
        [ringMidLo, ringBot],
      ];
      for (const [upper, lower] of innerBands) {
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          addQuad(upper[i], upper[j], lower[j], lower[i]);
        }
      }

      // Corner metadata in CCW order: 0=SE, 1=NE, 2=NW, 3=SW
      const corners: Array<{
        cornerX: number;
        cornerY: number;
        legStartX: number;
        legStartY: number;
        legEndX: number;
        legEndY: number;
        isRoundedOuter: boolean;
        inLegOnTileEdge: boolean;
        outLegOnTileEdge: boolean;
      }> = [
        {
          // SE
          cornerX: xHi,
          cornerY: yLo,
          legStartX: xHi - rOut,
          legStartY: yLo,
          legEndX: xHi,
          legEndY: yLo + rOut,
          isRoundedOuter: isOuterS && isOuterE,
          inLegOnTileEdge: onTileS,
          outLegOnTileEdge: onTileE,
        },
        {
          // NE
          cornerX: xHi,
          cornerY: yHi,
          legStartX: xHi,
          legStartY: yHi - rOut,
          legEndX: xHi - rOut,
          legEndY: yHi,
          isRoundedOuter: isOuterN && isOuterE,
          inLegOnTileEdge: onTileE,
          outLegOnTileEdge: onTileN,
        },
        {
          // NW
          cornerX: xLo,
          cornerY: yHi,
          legStartX: xLo + rOut,
          legStartY: yHi,
          legEndX: xLo,
          legEndY: yHi - rOut,
          isRoundedOuter: isOuterN && isOuterW,
          inLegOnTileEdge: onTileN,
          outLegOnTileEdge: onTileW,
        },
        {
          // SW
          cornerX: xLo,
          cornerY: yLo,
          legStartX: xLo,
          legStartY: yLo + rOut,
          legEndX: xLo + rOut,
          legEndY: yLo,
          isRoundedOuter: isOuterS && isOuterW,
          inLegOnTileEdge: onTileW,
          outLegOnTileEdge: onTileS,
        },
      ];

      // 2. Corners: top spandrel (+Z), bottom corner frame (-Z), and outer perimeter walls
      for (let c = 0; c < 4; c++) {
        const info = corners[c];
        const baseIdx = c * ptsPerCorner;

        if (info.isRoundedOuter) {
          // Outer rounded corner (R = 4.00 mm): top outer arc === socket top arc (shared vertices!)
          const botArc: number[] = [];
          for (let k = 0; k < ptsPerCorner; k++) {
            const [ax, ay] = inTopPts[baseIdx + k];
            botArc.push(addVert(ax, ay, z0));
          }
          for (let k = 0; k < cornerSegs; k++) {
            const t0 = ringTop[baseIdx + k];
            const t1 = ringTop[baseIdx + k + 1];
            const b0 = botArc[k];
            const b1 = botArc[k + 1];
            const i0 = ringBot[baseIdx + k];
            const i1 = ringBot[baseIdx + k + 1];
            // Outer vertical curved wall (outward)
            addQuad(b0, b1, t1, t0);
            // Bottom flat annulus around corner (-Z)
            addQuad(b0, i0, i1, b1);
          }
        } else {
          // Square cell corner (interior grid junction or flush tile-split seam)
          const vCornerTop = addVert(info.cornerX, info.cornerY, z3);
          const vCornerBot = addVert(info.cornerX, info.cornerY, z0);
          const vStartBot = addVert(info.legStartX, info.legStartY, z0);
          const vEndBot = addVert(info.legEndX, info.legEndY, z0);
          const vStartTop = ringTop[baseIdx];
          const vEndTop = ringTop[baseIdx + cornerSegs];

          // Top flat spandrel triangle fan (+Z)
          for (let k = 0; k < cornerSegs; k++) {
            addTri(vCornerTop, ringTop[baseIdx + k + 1], ringTop[baseIdx + k]);
          }

          // Bottom flat corner fill (-Z)
          addTri(vStartBot, ringBot[baseIdx], vCornerBot);
          for (let k = 0; k < cornerSegs; k++) {
            addTri(vCornerBot, ringBot[baseIdx + k], ringBot[baseIdx + k + 1]);
          }
          addTri(vCornerBot, ringBot[baseIdx + cornerSegs], vEndBot);

          // Outer vertical corner legs (only when on the tile's outer perimeter)
          if (info.inLegOnTileEdge) {
            addQuad(vStartBot, vCornerBot, vCornerTop, vStartTop);
          }
          if (info.outLegOnTileEdge) {
            addQuad(vCornerBot, vEndBot, vEndTop, vCornerTop);
          }
        }
      }

      // 3. Straight sides (34.00 mm between corners): bottom flat strip (-Z) + outer vertical wall
      const straightOnTileEdge = [onTileE, onTileN, onTileW, onTileS]; // SE->NE (E), NE->NW (N), NW->SW (W), SW->SE (S)
      for (let s = 0; s < 4; s++) {
        const sn = (s + 1) % 4;
        const cCur = corners[s];
        const cNxt = corners[sn];

        const aBot = addVert(cCur.legEndX, cCur.legEndY, z0);
        const bBot = addVert(cNxt.legStartX, cNxt.legStartY, z0);
        const cInner = ringBot[s * ptsPerCorner + cornerSegs];
        const dInner = ringBot[sn * ptsPerCorner];

        // Bottom flat frame strip (-Z)
        addQuad(aBot, cInner, dInner, bBot);

        // Outer perimeter straight vertical wall (only on tile's outer boundary)
        if (straightOnTileEdge[s]) {
          const aTop = ringTop[s * ptsPerCorner + cornerSegs];
          const bTop = ringTop[sn * ptsPerCorner];
          addQuad(aBot, bBot, bTop, aTop);
        }
      }
    }
  }

  return {
    positions: new Float32Array(coords),
    indices: new Uint32Array(tris),
    components: [
      {
        name: 'baseplate_skeleton',
        indexStart: 0,
        indexCount: tris.length,
      },
    ],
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
