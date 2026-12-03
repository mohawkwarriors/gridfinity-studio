import { GF } from './constants';
import {
  buildMergedPocketContours,
  buildSafeChamferLoop,
  measurePolygonInsideDeck,
  minDistanceBetweenPolygons,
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
