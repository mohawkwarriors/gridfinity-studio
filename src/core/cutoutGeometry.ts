import { GF } from './constants';
import {
  buildMergedPocketContours,
  buildSafeChamferLoop,
  exactEdt2D,
  extractMarchingSquaresContours,
  isPolygonSimple,
  measurePolygonInsideDeck,
  minDistanceBetweenPolygons,
  pointInPolygon,
  polygonBounds,
  rasterizePolygonIntoMask,
  signedPolygonArea,
  simplifyClosedPolygon,
  smoothPolygonPreserveCorners,
  transformPocketPolygon,
  triangulatePolygonWithHolesCCW,
} from './polygonOps';
import type { CutoutPocket, Point2D, TriangleMesh } from './types';

export interface MeshSink {
  addVertex(x: number, y: number, z: number): number;
  addTri(a: number, b: number, c: number): void;
  addQuad(a: number, b: number, c: number, d: number): void;
}

export interface SolidDeckCutoutResult {
  carvedPocketCount: number;
  skippedPocketCount: number;
}

/**
 * Emits a watertight solid top deck at `z = zDeck` with recessed custom tool pockets
 * directly into the active `'bin_shell'` component of `generateBinMesh`.
 *
 * `outerDeckPts` and `outerDeckVerts` are the exact CCW inner-rim ring (`rings[5]` for
 * stackable bins, `rings[4]` for flat non-stackable bins) at `z = zDeck = bodyHeight`,
 * ensuring exact canonical vertex stitching and zero open/non-manifold edges.
 */
export function buildSolidDeckWithCutouts(
  pockets: CutoutPocket[],
  outerDeckPts: Point2D[],
  outerDeckVerts: number[],
  zDeck: number,
  sink: MeshSink,
): SolidDeckCutoutResult {
  const mergedContours = buildMergedPocketContours(pockets);

  // Filter strictly valid pockets safely inside the bin's inner deck boundary
  interface ValidPocket {
    innerLoop: Point2D[];
    outerRimLoop: Point2D[];
    effectiveChamferMm: number;
    zFloor: number;
  }

  const validCandidates: Array<{
    innerLoop: Point2D[];
    requestedChamferMm: number;
    zFloor: number;
  }> = [];
  let skippedPocketCount = 0;

  for (const c of mergedContours) {
    const deckCheck = measurePolygonInsideDeck(c.innerLoop, outerDeckPts);
    if (!deckCheck.inside || deckCheck.minClearanceMm < 0.8) {
      skippedPocketCount += c.sourcePocketIds.length;
      continue;
    }
    // Enforce pairwise disjointness defensively (SDF clusters are disjoint, cross-cluster check)
    let overlapsPrev = false;
    for (const prev of validCandidates) {
      if (minDistanceBetweenPolygons(c.innerLoop, prev.innerLoop) < 0.35) {
        overlapsPrev = true;
        break;
      }
    }
    if (overlapsPrev) {
      skippedPocketCount += c.sourcePocketIds.length;
      continue;
    }

    const clampedDepth = Math.max(1.5, Math.min(zDeck - GF.FLOOR_Z, c.depthMm));
    const zFloor = Math.max(GF.FLOOR_Z, zDeck - clampedDepth);
    if (zDeck - zFloor < 1.0) {
      skippedPocketCount += c.sourcePocketIds.length;
      continue;
    }

    validCandidates.push({
      innerLoop: c.innerLoop,
      requestedChamferMm: Math.max(0, Math.min(2.0, c.chamferMm)),
      zFloor,
    });
  }

  // Resolve safe top 45° chamfer loops sequentially so sibling chamfer rims never touch
  const resolved: ValidPocket[] = [];
  const chosenOuterLoops: Point2D[][] = [];

  for (let i = 0; i < validCandidates.length; i++) {
    const cand = validCandidates[i];
    const siblingLoops: Point2D[][] = [...chosenOuterLoops];
    for (let j = i + 1; j < validCandidates.length; j++) {
      siblingLoops.push(validCandidates[j].innerLoop);
    }

    // Audit Fix P1-3: clamp chamfer strictly below pocket depth (leaving >= 0.5 mm vertical wall)
    const maxDepthChamfer = Math.max(0, zDeck - cand.zFloor - 0.5);
    const chamfer = buildSafeChamferLoop(
      cand.innerLoop,
      cand.requestedChamferMm,
      maxDepthChamfer,
      outerDeckPts,
      siblingLoops,
      0.85,
      0.4,
    );

    if (chamfer) {
      chosenOuterLoops.push(chamfer.outerLoop);
      resolved.push({
        innerLoop: cand.innerLoop,
        outerRimLoop: chamfer.outerLoop,
        effectiveChamferMm: chamfer.effectiveChamferMm,
        zFloor: cand.zFloor,
      });
    } else {
      chosenOuterLoops.push(cand.innerLoop);
      resolved.push({
        innerLoop: cand.innerLoop,
        outerRimLoop: cand.innerLoop,
        effectiveChamferMm: 0,
        zFloor: cand.zFloor,
      });
    }
  }

  // Allocate top-deck hole vertices and stitch pocket walls/chamfers/floors
  const deckHoles: Array<{ pts: Point2D[]; verts: number[] }> = [];

  for (const pocket of resolved) {
    const rimPts = pocket.outerRimLoop;
    const k = rimPts.length;
    const rimVerts: number[] = new Array(k);
    for (let i = 0; i < k; i++) {
      rimVerts[i] = sink.addVertex(rimPts[i][0], rimPts[i][1], zDeck);
    }
    deckHoles.push({ pts: rimPts, verts: rimVerts });

    let wallTopVerts = rimVerts;
    if (pocket.effectiveChamferMm > 0) {
      const zChamferBot = zDeck - pocket.effectiveChamferMm;
      const innerVerts: number[] = new Array(k);
      for (let i = 0; i < k; i++) {
        innerVerts[i] = sink.addVertex(pocket.innerLoop[i][0], pocket.innerLoop[i][1], zChamferBot);
      }
      // 45° chamfer band: CCW outer rim -> inner pocket rim (outward normal points into pocket & +Z)
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        sink.addQuad(rimVerts[i], rimVerts[j], innerVerts[j], innerVerts[i]);
      }
      wallTopVerts = innerVerts;
    }

    const floorPts = pocket.innerLoop;
    const floorVerts: number[] = new Array(k);
    for (let i = 0; i < k; i++) {
      floorVerts[i] = sink.addVertex(floorPts[i][0], floorPts[i][1], pocket.zFloor);
    }

    // Vertical pocket walls: inward-facing outward normals
    for (let i = 0; i < k; i++) {
      const j = (i + 1) % k;
      sink.addQuad(wallTopVerts[i], wallTopVerts[j], floorVerts[j], floorVerts[i]);
    }

    // Pocket floor cap (normal +Z, CCW)
    triangulatePolygonWithHolesCCW(floorPts, floorVerts, [], (a, b, c) => sink.addTri(a, b, c));
  }

  // Cap the solid top deck at z = zDeck (normal +Z, CCW outer ring minus pocket holes)
  triangulatePolygonWithHolesCCW(outerDeckPts, outerDeckVerts, deckHoles, (a, b, c) =>
    sink.addTri(a, b, c),
  );

  return {
    carvedPocketCount: resolved.length,
    skippedPocketCount,
  };
}

/**
 * Generates a watertight extruded translucent "ghost part" mesh seated inside its pocket
 * (+0.05 mm above pocket floor to prevent WebGL z-fighting) so users can inspect
 * protrusion relative to the bin rim & stacking lip.
 */
export function generateGhostPartMesh(pocket: CutoutPocket, zDeck: number): TriangleMesh | null {
  if (pocket.polygon.length < 3) return null;
  const poly = transformPocketPolygon(pocket); // Guaranteed CCW even when mirrored
  const k = poly.length;
  if (k < 3) return null;

  const clampedDepth = Math.max(1.5, Math.min(zDeck - GF.FLOOR_Z, pocket.depthMm));
  const zPocketFloor = Math.max(GF.FLOOR_Z, zDeck - clampedDepth);
  const zBot = zPocketFloor + 0.05; // Audit Fix P1-9: avoid coplanar z-fighting with pocket floor
  const zTop = zBot + Math.max(2.0, pocket.partHeightMm);

  const coords: number[] = [];
  const indices: number[] = [];
  const addVert = (x: number, y: number, z: number): number => {
    const id = coords.length / 3;
    coords.push(x, y, z);
    return id;
  };

  const botVerts: number[] = new Array(k);
  const topVerts: number[] = new Array(k);
  for (let i = 0; i < k; i++) {
    botVerts[i] = addVert(poly[i][0], poly[i][1], zBot);
    topVerts[i] = addVert(poly[i][0], poly[i][1], zTop);
  }

  // Outer vertical walls (outward normals)
  for (let i = 0; i < k; i++) {
    const j = (i + 1) % k;
    indices.push(botVerts[i], botVerts[j], topVerts[j]);
    indices.push(botVerts[i], topVerts[j], topVerts[i]);
  }

  // Top cap (+Z CCW)
  triangulatePolygonWithHolesCCW(poly, topVerts, [], (a, b, c) => {
    indices.push(a, b, c);
  });

  // Bottom cap (-Z CW = reversed triangle winding)
  triangulatePolygonWithHolesCCW(poly, botVerts, [], (a, b, c) => {
    indices.push(a, c, b);
  });

  return {
    positions: new Float32Array(coords),
    indices: new Uint32Array(indices),
    components: [{ name: `ghost_${pocket.id}`, indexStart: 0, indexCount: indices.length }],
  };
}

export interface TestFitRingResult {
  mesh: TriangleMesh;
  estimatedGrams: number;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  pocketCount: number;
}

/**
 * Generates a 100% watertight 2.0 mm thick fast-print "Test-Fit Ring" gauge plate
 * using the exact resolved pocket contours, clearances, finger notches, and subtle
 * top lead-in chamfer of the full cutout bin (~5 min print, ~5–8 g filament).
 */
export function generateTestFitRingMesh(
  pockets: CutoutPocket[],
  ringHeightMm = 2.0,
  ringWallMm = 5.5,
): TestFitRingResult | null {
  if (!pockets || pockets.length === 0) return null;
  const merged = buildMergedPocketContours(pockets);
  const validHoles = merged.filter(
    (c) => c.innerLoop.length >= 3 && Math.abs(signedPolygonArea(c.innerLoop)) >= 4.0 && isPolygonSimple(c.innerLoop),
  );
  if (validHoles.length === 0) return null;

  // Compute tight overall AABB across all pocket holes
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const h of validHoles) {
    const b = polygonBounds(h.innerLoop);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }

  const pad = ringWallMm + 2.5;
  const spanX = maxX - minX + pad * 2;
  const spanY = maxY - minY + pad * 2;
  const stepMm = Math.max(0.25, Math.max(spanX, spanY) / 1100);
  const width = Math.ceil(spanX / stepMm) + 4;
  const height = Math.ceil(spanY / stepMm) + 4;
  const originX = minX - pad - stepMm * 2;
  const originY = minY - pad - stepMm * 2;

  // Rasterize all pocket interiors and dilate outward by `ringWallMm` via exact EDT
  const mask = new Uint8Array(width * height);
  for (const h of validHoles) {
    rasterizePolygonIntoMask(h.innerLoop, mask, width, height, originX, originY, stepMm);
  }
  const distSq = exactEdt2D(mask, width, height, 1);
  const sdf = new Float32Array(width * height);
  for (let i = 0; i < sdf.length; i++) {
    sdf[i] = ringWallMm - Math.sqrt(distSq[i]) * stepMm;
  }

  const rawOuterLoops = extractMarchingSquaresContours(sdf, width, height, 0, originX, originY, stepMm);
  const outerLoops: Point2D[][] = [];
  for (const loop of rawOuterLoops) {
    if (signedPolygonArea(loop) < 16) continue;
    const smooth = smoothPolygonPreserveCorners(loop, 2, 26, 2.0);
    const simp = simplifyClosedPolygon(smooth, 0.16, 0.35);
    if (simp.length >= 3 && signedPolygonArea(simp) >= 16 && isPolygonSimple(simp)) {
      outerLoops.push(simp);
    }
  }
  if (outerLoops.length === 0) return null;

  // Compute recenter offset so the ring sits centered at (0, 0, 0..ringHeightMm)
  let oMinX = Infinity;
  let oMinY = Infinity;
  let oMaxX = -Infinity;
  let oMaxY = -Infinity;
  for (const o of outerLoops) {
    const b = polygonBounds(o);
    if (b.minX < oMinX) oMinX = b.minX;
    if (b.minY < oMinY) oMinY = b.minY;
    if (b.maxX > oMaxX) oMaxX = b.maxX;
    if (b.maxY > oMaxY) oMaxY = b.maxY;
  }
  const shiftX = -0.5 * (oMinX + oMaxX);
  const shiftY = -0.5 * (oMinY + oMaxY);
  const shiftLoop = (pts: Point2D[]): Point2D[] => pts.map(([x, y]): Point2D => [x + shiftX, y + shiftY]);

  const coords: number[] = [];
  const indices: number[] = [];
  const addVert = (x: number, y: number, z: number): number => {
    const id = coords.length / 3;
    coords.push(x, y, z);
    return id;
  };
  const addQuad = (a: number, b: number, c: number, d: number) => {
    indices.push(a, b, c);
    indices.push(a, c, d);
  };

  let netAreaMm2 = 0;
  let totalCarved = 0;
  const zTop = Math.max(1.2, ringHeightMm);

  for (const rawOuter of outerLoops) {
    const members = validHoles.filter((h) => pointInPolygon(h.innerLoop[0], rawOuter));
    if (members.length === 0) continue;

    const outerPts = shiftLoop(rawOuter);
    const ok = outerPts.length;
    const outerBot: number[] = new Array(ok);
    const outerTop: number[] = new Array(ok);
    for (let i = 0; i < ok; i++) {
      outerBot[i] = addVert(outerPts[i][0], outerPts[i][1], 0);
      outerTop[i] = addVert(outerPts[i][0], outerPts[i][1], zTop);
    }

    // Outer perimeter vertical wall (CCW -> outward normal)
    for (let i = 0; i < ok; i++) {
      const j = (i + 1) % ok;
      addQuad(outerBot[i], outerBot[j], outerTop[j], outerTop[i]);
    }

    netAreaMm2 += Math.abs(signedPolygonArea(outerPts));

    const shiftedHoles = members.map((m) => ({
      innerLoop: shiftLoop(m.innerLoop),
      chamferMm: Math.min(0.6, Math.max(0, m.chamferMm)),
    }));

    const topHoles: Array<{ pts: Point2D[]; verts: number[] }> = [];
    const botHoles: Array<{ pts: Point2D[]; verts: number[] }> = [];
    const chosenTopLoops: Point2D[][] = [];

    for (let hi = 0; hi < shiftedHoles.length; hi++) {
      const hole = shiftedHoles[hi];
      const siblings: Point2D[][] = [...chosenTopLoops];
      for (let hj = hi + 1; hj < shiftedHoles.length; hj++) {
        siblings.push(shiftedHoles[hj].innerLoop);
      }

      const safeChamfer =
        hole.chamferMm > 0
          ? buildSafeChamferLoop(
              hole.innerLoop,
              hole.chamferMm,
              Math.max(0, zTop - 1.2),
              outerPts,
              siblings,
              1.8,
              0.5,
            )
          : null;

      const rimPts = safeChamfer ? safeChamfer.outerLoop : hole.innerLoop;
      const effChamfer = safeChamfer ? safeChamfer.effectiveChamferMm : 0;
      chosenTopLoops.push(rimPts);

      const hk = rimPts.length;
      const topRimVerts: number[] = new Array(hk);
      const botInnerVerts: number[] = new Array(hk);
      for (let i = 0; i < hk; i++) {
        topRimVerts[i] = addVert(rimPts[i][0], rimPts[i][1], zTop);
        botInnerVerts[i] = addVert(hole.innerLoop[i][0], hole.innerLoop[i][1], 0);
      }
      topHoles.push({ pts: rimPts, verts: topRimVerts });
      botHoles.push({ pts: hole.innerLoop, verts: botInnerVerts });

      let wallTopVerts = topRimVerts;
      if (effChamfer > 0) {
        const zChamferBot = zTop - effChamfer;
        const chamferBotVerts: number[] = new Array(hk);
        for (let i = 0; i < hk; i++) {
          chamferBotVerts[i] = addVert(hole.innerLoop[i][0], hole.innerLoop[i][1], zChamferBot);
        }
        for (let i = 0; i < hk; i++) {
          const j = (i + 1) % hk;
          addQuad(topRimVerts[i], topRimVerts[j], chamferBotVerts[j], chamferBotVerts[i]);
        }
        wallTopVerts = chamferBotVerts;
      }

      // Inner vertical gauge wall (inward-facing outward normal into hole)
      for (let i = 0; i < hk; i++) {
        const j = (i + 1) % hk;
        addQuad(wallTopVerts[i], wallTopVerts[j], botInnerVerts[j], botInnerVerts[i]);
      }

      netAreaMm2 -= Math.abs(signedPolygonArea(hole.innerLoop));
      totalCarved++;
    }

    // Top cap (+Z, CCW)
    triangulatePolygonWithHolesCCW(outerPts, outerTop, topHoles, (a, b, c) => {
      indices.push(a, b, c);
    });
    // Bottom cap (-Z, CW = reversed winding)
    triangulatePolygonWithHolesCCW(outerPts, outerBot, botHoles, (a, b, c) => {
      indices.push(a, c, b);
    });
  }

  if (indices.length === 0 || totalCarved === 0) return null;

  const volCm3 = Math.max(0.5, (Math.max(10, netAreaMm2) * zTop) / 1000);
  // 2 mm thin gauge plate is mostly solid walls/top/bottom layers (~1.18 g/cm³ effective PLA density)
  const estimatedGrams = Math.max(1, Math.round(volCm3 * 1.18));

  return {
    mesh: {
      positions: new Float32Array(coords),
      indices: new Uint32Array(indices),
      components: [{ name: 'test_fit_ring', indexStart: 0, indexCount: indices.length }],
    },
    estimatedGrams,
    widthMm: Math.round((oMaxX - oMinX) * 10) / 10,
    depthMm: Math.round((oMaxY - oMinY) * 10) / 10,
    heightMm: zTop,
    pocketCount: totalCarved,
  };
}
