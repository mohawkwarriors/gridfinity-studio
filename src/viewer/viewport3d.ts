import type { TriangleMesh } from '../core/types';

export interface SceneMeshItem {
  id: string;
  binId?: string;
  mesh: TriangleMesh;
  color: string;
  selected?: boolean;
  ghost?: boolean;
  castShadow?: boolean;
  pickable?: boolean;
  /** Optional world-XY centers of occupied 42 mm cells for non-rectangular contact shadows */
  shadowCells?: Array<[number, number]>;
  /** Pulls flush coplanar multi-color inlays cleanly in front of the underlying deck without z-fighting */
  flushOverlay?: boolean;
  /** True for 3D label lettering meshes so baseAo/cavity shadows and selection tinting never darken text */
  isLabel?: boolean;
}

export interface FloorGridConfig {
  mode: 'gridfinity' | 'drawer' | 'bed';
  widthMm: number;
  depthMm: number;
  stepMm: number;
  marginMm?: number;
  outerFrame?: { widthMm: number; depthMm: number; align?: 'centered' | 'corner' };
  centerOrigin: boolean;
}

const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

const COL_GRID = new Float32Array([0.56, 0.49, 0.41, 0.16]);
const COL_BORDER = new Float32Array([0.72, 0.34, 0.18, 0.52]);
const COL_MARGIN = new Float32Array([0.72, 0.34, 0.18, 0.24]);
const COL_EDGE_SELECTED = new Float32Array([0.78, 0.32, 0.16, 0.65]);
const COL_EDGE_GHOST = new Float32Array([0.32, 0.18, 0.12, 0.14]);
const COL_EDGE_WIRE = new Float32Array([0.22, 0.16, 0.12, 0.34]);
const COL_EDGE_NORMAL = new Float32Array([0.28, 0.16, 0.1, 0.11]);

const BG_VERT_SRC = `
  attribute vec2 aQuad;
  varying vec2 vUv;
  void main() {
    vUv = aQuad * 0.5 + 0.5;
    gl_Position = vec4(aQuad, 0.9999, 1.0);
  }
`;

const BG_FRAG_SRC = `
  precision mediump float;
  varying vec2 vUv;
  void main() {
    // Option A seamless warm alabaster studio sweep (#f9f6f0 center -> #ece5d9 edges)
    vec2 d = (vUv - vec2(0.52, 0.48)) * vec2(1.25, 1.15);
    float r = clamp(dot(d, d) * 1.15, 0.0, 1.0);
    vec3 centerCol = vec3(0.976, 0.965, 0.941);
    vec3 edgeCol   = vec3(0.922, 0.896, 0.851);
    gl_FragColor = vec4(mix(centerCol, edgeCol, smoothstep(0.0, 1.0, r)), 1.0);
  }
`;

const SHADOW_VERT_SRC = `
  attribute vec3 aPos;
  attribute vec2 aLocal;
  uniform mat4 uMvp;
  varying vec2 vLocal;
  void main() {
    vLocal = aLocal;
    gl_Position = uMvp * vec4(aPos, 1.0);
  }
`;

const SHADOW_FRAG_SRC = `
  precision mediump float;
  varying vec2 vLocal;
  uniform vec2 uHalfSize;
  uniform float uBlur;
  void main() {
    // Rounded-rectangle SDF soft contact shadow on the studio floor
    float r = min(4.2, min(uHalfSize.x, uHalfSize.y) * 0.95);
    vec2 q = abs(vLocal) - (uHalfSize - vec2(r));
    float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    float tight = 1.0 - smoothstep(-2.0, 4.5, dist);
    float soft  = 1.0 - smoothstep(-2.0, uBlur, dist);
    float alpha = clamp(tight * 0.24 + soft * 0.14, 0.0, 0.34);
    gl_FragColor = vec4(0.28, 0.20, 0.14, alpha);
  }
`;

const VERT_SRC = `
  attribute vec3 aPos;
  attribute vec3 aNorm;
  attribute float aCavity;
  uniform mat4 uMvp;
  uniform mat4 uModel;
  varying vec3 vNorm;
  varying vec3 vWorldPos;
  varying float vCavity;
  void main() {
    vec4 wp = uModel * vec4(aPos, 1.0);
    vWorldPos = wp.xyz;
    vNorm = aNorm;
    vCavity = aCavity;
    gl_Position = uMvp * vec4(aPos, 1.0);
  }
`;

const FRAG_SRC = `
  precision mediump float;
  varying vec3 vNorm;
  varying vec3 vWorldPos;
  varying float vCavity;
  uniform vec3 uColor;
  uniform float uAlpha;
  uniform vec3 uCamPos;
  uniform float uSelected;
  uniform float uIsLabel;
  uniform vec3 uBoxCenter;
  uniform vec3 uBoxHalf;
  void main() {
    vec3 n = normalize(vNorm);
    vec3 viewDir = normalize(uCamPos - vWorldPos);

    // Bright diffused gallery softbox lighting matching Option A's warm matte clay scene
    vec3 keyDir  = normalize(vec3(0.42, -0.58, 0.92));
    vec3 fillDir = normalize(vec3(-0.68, 0.35, 0.65));
    vec3 rimDir  = normalize(vec3(-0.20, 0.82, 0.50));

    // Soft wrap diffuse keeps shaded faces luminous warm terracotta rather than muddy brown
    float key  = clamp((dot(n, keyDir) + 0.18) / 1.18, 0.0, 1.0);
    float fill = clamp((dot(n, fillDir) + 0.25) / 1.25, 0.0, 1.0);
    float rim  = max(dot(n, rimDir), 0.0);
    float hemi = 0.5 + 0.5 * n.z;

    // Smooth continuous interior cavity shading (wall -> circular fillet -> floor -> dividers)
    // driven by exact footprint-tested vCavity so concave exterior crooks stay clean and bright.
    float localZ = vWorldPos.z - (uBoxCenter.z - uBoxHalf.z);
    float binH = uBoxHalf.z * 2.0;
    float isTallBin = step(14.0, binH) * (1.0 - uIsLabel);
    float depthRatio = 1.0 - clamp((localZ - 6.0) / max(18.0, binH - 6.0), 0.0, 1.0);
    float belowRim = 1.0 - smoothstep(binH - 6.0, binH - 1.2, localZ);
    float aboveBottom = smoothstep(-0.35, 0.05, n.z);
    float interiorMask = clamp(vCavity, 0.0, 1.0) * belowRim * aboveBottom * isTallBin;
    float cavityShadow = mix(1.0, 0.56, interiorMask * (0.30 + 0.52 * depthRatio));

    // Gentle matte-clay satin sheen along top bevels, corners & curved interior fillets
    vec3 halfVec = normalize(keyDir + viewDir);
    float spec = pow(max(dot(n, halfVec), 0.0), 22.0) * (uIsLabel > 0.5 ? 0.04 : 0.09);
    float filletAngle = smoothstep(0.12, 0.55, n.z) * (1.0 - smoothstep(0.75, 0.98, n.z));
    vec3 sheenDir = normalize(vec3(0.15, 0.45, 0.88));
    spec += pow(max(dot(n, sheenDir), 0.0), 8.0) * filletAngle * interiorMask * 0.14;

    // Ground contact ambient occlusion applies ONLY to tall bin bodies (never labels or thin plates)
    float baseAo = mix(1.0, mix(0.88, 1.0, clamp(localZ / 18.0, 0.0, 1.0)), isTallBin);

    vec3 base = uColor;
    if (uSelected > 0.5 && uIsLabel < 0.5) {
      base = mix(base, vec3(1.0, 0.97, 0.94), 0.09);
    }

    vec3 warmTint = uIsLabel > 0.5 ? vec3(1.0, 1.0, 1.0) : vec3(1.03, 1.00, 0.97);
    float lightSum = 0.44 + 0.18 * hemi + 0.36 * key + 0.18 * fill + 0.08 * rim;
    vec3 lit = base * warmTint * lightSum * baseAo * cavityShadow + vec3(spec) * vec3(1.0, 0.96, 0.92);

    // Subtle warm bounce light from studio floor on lower exterior walls
    float bounce = (1.0 - clamp(vWorldPos.z / 30.0, 0.0, 1.0)) * (1.0 - interiorMask) * (1.0 - uIsLabel) * 0.05;
    lit += vec3(0.98, 0.94, 0.88) * bounce;

    gl_FragColor = vec4(clamp(lit, 0.0, 1.0), uAlpha);
  }
`;

const LINE_VERT_SRC = `
  attribute vec3 aPos;
  uniform mat4 uMvp;
  varying vec3 vWorldPos;
  void main() {
    vWorldPos = aPos;
    gl_Position = uMvp * vec4(aPos, 1.0);
  }
`;

const LINE_FRAG_SRC = `
  precision mediump float;
  uniform vec4 uLineColor;
  uniform vec2 uFadeCenter;
  uniform float uFadeRadius;
  varying vec3 vWorldPos;
  void main() {
    float alpha = uLineColor.a;
    if (uFadeRadius > 0.0) {
      float d = length(vWorldPos.xy - uFadeCenter) / uFadeRadius;
      alpha *= (1.0 - smoothstep(0.45, 1.0, d));
    }
    gl_FragColor = vec4(uLineColor.rgb, alpha);
  }
`;

interface UploadedItem {
  id: string;
  binId: string;
  mesh: TriangleMesh;
  shadowSig: string;
  posBuf: WebGLBuffer;
  normBuf: WebGLBuffer;
  cavityBuf: WebGLBuffer;
  edgeBuf: WebGLBuffer;
  wireBuf: WebGLBuffer | null;
  shadowPosBuf: WebGLBuffer;
  shadowLocalBuf: WebGLBuffer;
  shadowHalf: [number, number];
  shadowVertCount: number;
  boxCenter: [number, number, number];
  boxHalf: [number, number, number];
  vertCount: number;
  edgeVertCount: number;
  wireVertCount: number;
  color: [number, number, number];
  selected: boolean;
  ghost: boolean;
  castShadow: boolean;
  pickable: boolean;
  flushOverlay: boolean;
  isLabel: boolean;
}

interface BgLocs {
  aQuad: number;
}

interface ShadowLocs {
  uMvp: WebGLUniformLocation | null;
  uHalfSize: WebGLUniformLocation | null;
  uBlur: WebGLUniformLocation | null;
  aPos: number;
  aLocal: number;
}

interface MeshLocs {
  uMvp: WebGLUniformLocation | null;
  uModel: WebGLUniformLocation | null;
  uColor: WebGLUniformLocation | null;
  uAlpha: WebGLUniformLocation | null;
  uCamPos: WebGLUniformLocation | null;
  uSelected: WebGLUniformLocation | null;
  uIsLabel: WebGLUniformLocation | null;
  uBoxCenter: WebGLUniformLocation | null;
  uBoxHalf: WebGLUniformLocation | null;
  aPos: number;
  aNorm: number;
  aCavity: number;
}

interface LineLocs {
  uMvp: WebGLUniformLocation | null;
  uLineColor: WebGLUniformLocation | null;
  uFadeCenter: WebGLUniformLocation | null;
  uFadeRadius: WebGLUniformLocation | null;
  aPos: number;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [0.85, 0.45, 0.31];
  const n = parseInt(clean, 16);
  if (Number.isNaN(n)) return [0.85, 0.45, 0.31];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function buildWireEdges(mesh: TriangleMesh): Float32Array {
  const { positions: srcPos, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  const out = new Float32Array(triCount * 18);
  let ptr = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const ax = srcPos[i0];
    const ay = srcPos[i0 + 1];
    const az = srcPos[i0 + 2];
    const bx = srcPos[i1];
    const by = srcPos[i1 + 1];
    const bz = srcPos[i1 + 2];
    const cx = srcPos[i2];
    const cy = srcPos[i2 + 1];
    const cz = srcPos[i2 + 2];

    out[ptr++] = ax; out[ptr++] = ay; out[ptr++] = az;
    out[ptr++] = bx; out[ptr++] = by; out[ptr++] = bz;
    out[ptr++] = bx; out[ptr++] = by; out[ptr++] = bz;
    out[ptr++] = cx; out[ptr++] = cy; out[ptr++] = cz;
    out[ptr++] = cx; out[ptr++] = cy; out[ptr++] = cz;
    out[ptr++] = ax; out[ptr++] = ay; out[ptr++] = az;
  }

  return out;
}

function buildFlatAndEdgeBuffers(
  mesh: TriangleMesh,
  shadowCells?: Array<[number, number]>,
  isLabel = false,
): {
  positions: Float32Array;
  normals: Float32Array;
  cavities: Float32Array;
  featureEdges: Float32Array;
  bounds: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number };
} {
  const { positions: srcPos, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  const flatPos = new Float32Array(triCount * 9);
  const flatNorm = new Float32Array(triCount * 9);
  const flatCavity = new Float32Array(triCount * 3);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  const vertCount = srcPos.length / 3;
  const canonical = new Uint32Array(vertCount);
  const vMap = new Map<string, number>();
  let nextId = 0;
  for (let v = 0; v < vertCount; v++) {
    const px = srcPos[v * 3];
    const py = srcPos[v * 3 + 1];
    const pz = srcPos[v * 3 + 2];
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
    if (pz < minZ) minZ = pz;
    if (pz > maxZ) maxZ = pz;

    const key = `${Math.round(px * 100)},${Math.round(py * 100)},${Math.round(pz * 100)}`;
    let id = vMap.get(key);
    if (id === undefined) {
      id = nextId++;
      vMap.set(key, id);
    }
    canonical[v] = id;
  }

  const faceNormals = new Float32Array(triCount * 3);
  const faceCavities = new Float32Array(triCount);
  const vertTris: number[][] = Array.from({ length: nextId }, () => []);

  const edgeNormals = new Map<
    string,
    { nx: number; ny: number; nz: number; ax: number; ay: number; az: number; bx: number; by: number; bz: number; sharp: boolean }
  >();

  const hasCustomCells = Boolean(shadowCells && shadowCells.length > 0);
  const isInsideFootprint = (px: number, py: number): boolean => {
    if (hasCustomCells) {
      for (let i = 0; i < shadowCells!.length; i++) {
        const [scx, scy] = shadowCells![i];
        if (Math.abs(px - scx) <= 20.4 && Math.abs(py - scy) <= 20.4) {
          return true;
        }
      }
      return false;
    }
    return px >= minX + 0.8 && px <= maxX - 0.8 && py >= minY + 0.8 && py <= maxY - 0.8;
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3];
    const i1 = indices[t * 3 + 1];
    const i2 = indices[t * 3 + 2];

    const ax = srcPos[i0 * 3];
    const ay = srcPos[i0 * 3 + 1];
    const az = srcPos[i0 * 3 + 2];
    const bx = srcPos[i1 * 3];
    const by = srcPos[i1 * 3 + 1];
    const bz = srcPos[i1 * 3 + 2];
    const cx = srcPos[i2 * 3];
    const cy = srcPos[i2 * 3 + 1];
    const cz = srcPos[i2 * 3 + 2];

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;

    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;

    faceNormals[t * 3] = nx;
    faceNormals[t * 3 + 1] = ny;
    faceNormals[t * 3 + 2] = nz;

    if (!isLabel) {
      const mx = (ax + bx + cx) / 3;
      const my = (ay + by + cy) / 3;
      const mz = (az + bz + cz) / 3;
      if (nz >= 0.82) {
        faceCavities[t] = mz < maxZ - 5.0 ? 1.0 : 0.0;
      } else if (nz <= -0.5) {
        faceCavities[t] = 0.0;
      } else {
        const horizLen = Math.hypot(nx, ny);
        const probeDist = horizLen > 1e-4 ? 2.4 / horizLen : 0;
        faceCavities[t] =
          horizLen > 1e-4 && isInsideFootprint(mx + nx * probeDist, my + ny * probeDist) ? 1.0 : 0.0;
      }
    }

    const c0 = canonical[i0];
    const c1 = canonical[i1];
    const c2 = canonical[i2];
    vertTris[c0].push(t);
    vertTris[c1].push(t);
    vertTris[c2].push(t);

    const base = t * 9;
    flatPos[base] = ax;
    flatPos[base + 1] = ay;
    flatPos[base + 2] = az;
    flatPos[base + 3] = bx;
    flatPos[base + 4] = by;
    flatPos[base + 5] = bz;
    flatPos[base + 6] = cx;
    flatPos[base + 7] = cy;
    flatPos[base + 8] = cz;

    const triEdges: Array<[number, number, number, number, number, number, number, number]> = [
      [c0, c1, ax, ay, az, bx, by, bz],
      [c1, c2, bx, by, bz, cx, cy, cz],
      [c2, c0, cx, cy, cz, ax, ay, az],
    ];

    for (const [u, v, x0, y0, z0, x1, y1, z1] of triEdges) {
      const ek = u < v ? `${u}-${v}` : `${v}-${u}`;
      const prev = edgeNormals.get(ek);
      if (!prev) {
        edgeNormals.set(ek, { nx, ny, nz, ax: x0, ay: y0, az: z0, bx: x1, by: y1, bz: z1, sharp: false });
      } else {
        const dot = prev.nx * nx + prev.ny * ny + prev.nz * nz;
        if (dot < 0.85) {
          prev.sharp = true;
        }
      }
    }
  }

  // Creased smooth vertex normals & cavity weights: average incident faces within ~32° (dot >= 0.85)
  // so organic curves (scoops, bullnose label shelves, corners, notches) shade seamlessly
  // while flat walls and stacking-lip creases remain razor crisp.
  const CREASE_DOT = 0.85;
  for (let t = 0; t < triCount; t++) {
    const fnx = faceNormals[t * 3];
    const fny = faceNormals[t * 3 + 1];
    const fnz = faceNormals[t * 3 + 2];
    const fc = faceCavities[t];
    const base = t * 9;
    const cBase = t * 3;

    for (let k = 0; k < 3; k++) {
      const cid = canonical[indices[t * 3 + k]];
      const adj = vertTris[cid];
      let sx = fnx;
      let sy = fny;
      let sz = fnz;
      let sc = fc;
      let count = 1;
      for (let a = 0; a < adj.length; a++) {
        const ot = adj[a];
        if (ot === t) continue;
        const onx = faceNormals[ot * 3];
        const ony = faceNormals[ot * 3 + 1];
        const onz = faceNormals[ot * 3 + 2];
        if (fnx * onx + fny * ony + fnz * onz >= CREASE_DOT) {
          sx += onx;
          sy += ony;
          sz += onz;
          sc += faceCavities[ot];
          count++;
        }
      }
      const sLen = Math.hypot(sx, sy, sz) || 1;
      flatNorm[base + k * 3] = sx / sLen;
      flatNorm[base + k * 3 + 1] = sy / sLen;
      flatNorm[base + k * 3 + 2] = sz / sLen;
      flatCavity[cBase + k] = sc / count;
    }
  }

  const featureList: number[] = [];
  for (const e of edgeNormals.values()) {
    if (e.sharp) {
      featureList.push(e.ax, e.ay, e.az, e.bx, e.by, e.bz);
    }
  }

  return {
    positions: flatPos,
    normals: flatNorm,
    cavities: flatCavity,
    featureEdges: new Float32Array(featureList),
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
  };
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number],
): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export class Viewport3D {
  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;

  private bgProg: WebGLProgram | null = null;
  private shadowProg: WebGLProgram | null = null;
  private meshProg: WebGLProgram | null = null;
  private lineProg: WebGLProgram | null = null;
  private bgLocs: BgLocs | null = null;
  private shadowLocs: ShadowLocs | null = null;
  private meshLocs: MeshLocs | null = null;
  private lineLocs: LineLocs | null = null;
  private bgQuadBuf: WebGLBuffer | null = null;

  private uploaded: UploadedItem[] = [];
  private rawItems: SceneMeshItem[] = [];
  private lastFloor: FloorGridConfig | null = null;
  private gridBuf: WebGLBuffer | null = null;
  private gridVertCount = 0;
  private borderBuf: WebGLBuffer | null = null;
  private borderVertCount = 0;
  private marginBuf: WebGLBuffer | null = null;
  private marginVertCount = 0;
  private gridFadeCenter: [number, number] = [0, 0];
  private gridFadeRadius = 0;

  private yaw = -0.72;
  private pitch = 0.56;
  private distance = 220;
  private maxDistance = 2400;
  private target: [number, number, number] = [0, 0, 24];
  private wireframe = false;

  private isDragging = false;
  private isPanning = false;
  private lastX = 0;
  private lastY = 0;
  private downButton = -1;
  private dragDistance = 0;
  private activePointers = new Set<number>();
  private pinchStartDist = 0;
  private pinchStartCamDist = 220;
  private onSelectBinCb: ((binId: string) => void) | null = null;

  private rafPending = false;
  private rafId: number | null = null;
  private resizeObserver: ResizeObserver;
  private eventAbort = new AbortController();

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.initContext();
    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }
    this.resize();
  }

  private initContext(): void {
    const gl =
      (this.canvas.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: true }) as WebGLRenderingContext | null) ||
      (this.canvas.getContext('experimental-webgl', { antialias: true }) as WebGLRenderingContext | null);

    if (gl) {
      this.gl = gl;
      this.bgProg = this.createProgram(gl, BG_VERT_SRC, BG_FRAG_SRC);
      this.shadowProg = this.createProgram(gl, SHADOW_VERT_SRC, SHADOW_FRAG_SRC);
      this.meshProg = this.createProgram(gl, VERT_SRC, FRAG_SRC);
      this.lineProg = this.createProgram(gl, LINE_VERT_SRC, LINE_FRAG_SRC);

      if (this.bgProg) {
        this.bgLocs = { aQuad: gl.getAttribLocation(this.bgProg, 'aQuad') };
      }
      if (this.shadowProg) {
        this.shadowLocs = {
          uMvp: gl.getUniformLocation(this.shadowProg, 'uMvp'),
          uHalfSize: gl.getUniformLocation(this.shadowProg, 'uHalfSize'),
          uBlur: gl.getUniformLocation(this.shadowProg, 'uBlur'),
          aPos: gl.getAttribLocation(this.shadowProg, 'aPos'),
          aLocal: gl.getAttribLocation(this.shadowProg, 'aLocal'),
        };
      }
      if (this.meshProg) {
        this.meshLocs = {
          uMvp: gl.getUniformLocation(this.meshProg, 'uMvp'),
          uModel: gl.getUniformLocation(this.meshProg, 'uModel'),
          uColor: gl.getUniformLocation(this.meshProg, 'uColor'),
          uAlpha: gl.getUniformLocation(this.meshProg, 'uAlpha'),
          uCamPos: gl.getUniformLocation(this.meshProg, 'uCamPos'),
          uSelected: gl.getUniformLocation(this.meshProg, 'uSelected'),
          uIsLabel: gl.getUniformLocation(this.meshProg, 'uIsLabel'),
          uBoxCenter: gl.getUniformLocation(this.meshProg, 'uBoxCenter'),
          uBoxHalf: gl.getUniformLocation(this.meshProg, 'uBoxHalf'),
          aPos: gl.getAttribLocation(this.meshProg, 'aPos'),
          aNorm: gl.getAttribLocation(this.meshProg, 'aNorm'),
          aCavity: gl.getAttribLocation(this.meshProg, 'aCavity'),
        };
      }
      if (this.lineProg) {
        this.lineLocs = {
          uMvp: gl.getUniformLocation(this.lineProg, 'uMvp'),
          uLineColor: gl.getUniformLocation(this.lineProg, 'uLineColor'),
          uFadeCenter: gl.getUniformLocation(this.lineProg, 'uFadeCenter'),
          uFadeRadius: gl.getUniformLocation(this.lineProg, 'uFadeRadius'),
          aPos: gl.getAttribLocation(this.lineProg, 'aPos'),
        };
      }

      this.bgQuadBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bgQuadBuf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW,
      );

      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(1.0, 1.0);
    } else {
      this.ctx2d = this.canvas.getContext('2d');
    }
  }

  private createProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram | null {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vs || !fs) return null;
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    // Shaders are no longer needed once linked into the program
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  private bindEvents(): void {
    const c = this.canvas;
    const { signal } = this.eventAbort;

    c.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    c.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        this.uploaded = [];
        this.bgQuadBuf = null;
        this.gridBuf = null;
        this.borderBuf = null;
        this.marginBuf = null;
      },
      { signal },
    );
    c.addEventListener(
      'webglcontextrestored',
      () => {
        this.initContext();
        if (this.lastFloor) {
          this.setScene(this.rawItems, this.lastFloor, false);
        } else {
          this.requestRender();
        }
      },
      { signal },
    );

    c.addEventListener(
      'pointerdown',
      (e) => {
        this.activePointers.add(e.pointerId);
        if (this.activePointers.size >= 2) {
          // Pause single-pointer orbit while multi-touch pinch is active
          this.isDragging = false;
          return;
        }
        try {
          c.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic events without active pointers
        }
        this.isDragging = true;
        this.isPanning = e.button === 2 || e.shiftKey;
        this.downButton = e.button;
        this.dragDistance = 0;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
      },
      { signal },
    );

    c.addEventListener(
      'pointermove',
      (e) => {
        if (!this.isDragging || this.activePointers.size >= 2) return;
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        this.dragDistance += Math.hypot(dx, dy);
        this.lastX = e.clientX;
        this.lastY = e.clientY;

        if (this.isPanning) {
          const panSpeed = this.distance * 0.0014;
          const rightX = Math.cos(this.yaw);
          const rightY = Math.sin(this.yaw);
          const fwdX = -Math.sin(this.yaw) * Math.sin(this.pitch);
          const fwdY = Math.cos(this.yaw) * Math.sin(this.pitch);
          const upZ = Math.cos(this.pitch);
          this.target[0] -= (rightX * dx - fwdX * dy) * panSpeed;
          this.target[1] -= (rightY * dx - fwdY * dy) * panSpeed;
          this.target[2] += upZ * dy * panSpeed;
        } else {
          this.yaw -= dx * 0.0085;
          this.pitch = Math.max(-1.42, Math.min(1.48, this.pitch + dy * 0.0085));
        }
        this.requestRender();
      },
      { signal },
    );

    const endDrag = (e: PointerEvent) => {
      this.activePointers.delete(e.pointerId);
      const wasClick =
        this.isDragging &&
        this.activePointers.size === 0 &&
        this.downButton === 0 &&
        !this.isPanning &&
        this.dragDistance < 5;
      this.isDragging = false;
      this.isPanning = false;
      this.downButton = -1;
      if (wasClick && e.type === 'pointerup' && this.onSelectBinCb) {
        const hitBinId = this.pickBinAtClientPoint(e.clientX, e.clientY);
        if (hitBinId) {
          this.onSelectBinCb(hitBinId);
        }
      }
    };
    c.addEventListener('pointerup', endDrag, { signal });
    c.addEventListener('pointercancel', endDrag, { signal });

    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = Math.exp(e.deltaY * 0.0012);
        this.distance = Math.max(55, Math.min(this.maxDistance, this.distance * factor));
        this.requestRender();
      },
      { passive: false, signal },
    );

    c.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2) {
          this.isDragging = false;
          this.pinchStartDist = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY,
          );
          this.pinchStartCamDist = this.distance;
        }
      },
      { passive: true, signal },
    );
    c.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length === 2 && this.pinchStartDist > 0) {
          const d = Math.hypot(
            e.touches[0].clientX - e.touches[1].clientX,
            e.touches[0].clientY - e.touches[1].clientY,
          );
          this.distance = Math.max(
            55,
            Math.min(this.maxDistance, this.pinchStartCamDist * (this.pinchStartDist / Math.max(10, d))),
          );
          this.requestRender();
        }
      },
      { passive: true, signal },
    );
    const endPinch = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        this.pinchStartDist = 0;
      }
    };
    c.addEventListener('touchend', endPinch, { passive: true, signal });
    c.addEventListener('touchcancel', endPinch, { passive: true, signal });
  }

  resize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(100, Math.floor(rect.width * dpr));
    const h = Math.max(100, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.requestRender();
  }

  setWireframe(enabled: boolean): void {
    if (this.wireframe === enabled) return;
    this.wireframe = enabled;
    this.requestRender();
  }

  private isLabelMeshItem(item: Pick<SceneMeshItem, 'id' | 'isLabel' | 'flushOverlay'>): boolean {
    return Boolean(item.isLabel || item.flushOverlay || item.id.endsWith(':label'));
  }

  setSelectedBinId(binId: string): void {
    let changed = false;
    for (const item of this.rawItems) {
      const nextSel = !item.ghost && !this.isLabelMeshItem(item) && (item.binId ?? item.id) === binId;
      if (Boolean(item.selected) !== nextSel) {
        item.selected = nextSel;
        changed = true;
      }
    }
    for (const u of this.uploaded) {
      const nextSel = !u.ghost && !u.isLabel && u.binId === binId;
      if (u.selected !== nextSel) {
        u.selected = nextSel;
        changed = true;
      }
    }
    if (changed) {
      this.requestRender();
    }
  }

  setOnSelectBin(cb: ((binId: string) => void) | null): void {
    this.onSelectBinCb = cb;
  }

  /**
   * Casts a ray from client coordinates through the active perspective camera
   * and returns the closest hit non-ghost binId (or null).
   */
  private pickBinAtClientPoint(clientX: number, clientY: number): string | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || this.rawItems.length === 0) return null;

    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const tanHalfFov = Math.tan(((36 * Math.PI) / 180) * 0.5);

    const cosP = Math.cos(this.pitch);
    const eye: [number, number, number] = [
      this.target[0] + this.distance * cosP * Math.sin(this.yaw),
      this.target[1] - this.distance * cosP * Math.cos(this.yaw),
      this.target[2] + this.distance * Math.sin(this.pitch),
    ];

    // Forward, right, up camera basis matching mat4LookAt(eye, target, [0,0,1])
    let fx = this.target[0] - eye[0];
    let fy = this.target[1] - eye[1];
    let fz = this.target[2] - eye[2];
    const fLen = Math.hypot(fx, fy, fz) || 1;
    fx /= fLen; fy /= fLen; fz /= fLen;

    // right = normalize(forward x up(0,0,1)) = (fy, -fx, 0)
    let rx = fy;
    let ry = -fx;
    let rz = 0;
    const rLen = Math.hypot(rx, ry) || 1;
    rx /= rLen; ry /= rLen;

    // up = right x forward
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    let dx = fx + rx * (ndcX * aspect * tanHalfFov) + ux * (ndcY * tanHalfFov);
    let dy = fy + ry * (ndcX * aspect * tanHalfFov) + uy * (ndcY * tanHalfFov);
    let dz = fz + rz * (ndcX * aspect * tanHalfFov) + uz * (ndcY * tanHalfFov);
    const dLen = Math.hypot(dx, dy, dz) || 1;
    dx /= dLen; dy /= dLen; dz /= dLen;

    const candidates: Array<{
      binId: string;
      mesh: TriangleMesh;
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      minZ: number;
      maxZ: number;
    }> = [];

    if (this.uploaded.length > 0) {
      for (const u of this.uploaded) {
        if (u.ghost || !u.pickable) continue;
        candidates.push({
          binId: u.binId,
          mesh: u.mesh,
          minX: u.boxCenter[0] - u.boxHalf[0],
          maxX: u.boxCenter[0] + u.boxHalf[0],
          minY: u.boxCenter[1] - u.boxHalf[1],
          maxY: u.boxCenter[1] + u.boxHalf[1],
          minZ: u.boxCenter[2] - u.boxHalf[2],
          maxZ: u.boxCenter[2] + u.boxHalf[2],
        });
      }
    } else {
      // Canvas2D fallback picking directly against rawItems
      for (const item of this.rawItems) {
        if (item.ghost || item.pickable === false) continue;
        const pos = item.mesh.positions;
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
        for (let i = 0; i < pos.length; i += 3) {
          if (pos[i] < minX) minX = pos[i];
          if (pos[i] > maxX) maxX = pos[i];
          if (pos[i + 1] < minY) minY = pos[i + 1];
          if (pos[i + 1] > maxY) maxY = pos[i + 1];
          if (pos[i + 2] < minZ) minZ = pos[i + 2];
          if (pos[i + 2] > maxZ) maxZ = pos[i + 2];
        }
        if (Number.isFinite(minX)) {
          candidates.push({ binId: item.binId ?? item.id, mesh: item.mesh, minX, maxX, minY, maxY, minZ, maxZ });
        }
      }
    }

    let bestT = Infinity;
    let bestBinId: string | null = null;

    for (const u of candidates) {
      // Fast AABB slab reject
      let tMin = 0;
      let tMax = bestT;
      const slabs: Array<[number, number, number, number]> = [
        [eye[0], dx, u.minX, u.maxX],
        [eye[1], dy, u.minY, u.maxY],
        [eye[2], dz, u.minZ, u.maxZ],
      ];
      let hitBox = true;
      for (const [o, d, lo, hi] of slabs) {
        if (Math.abs(d) < 1e-8) {
          if (o < lo || o > hi) { hitBox = false; break; }
        } else {
          let t1 = (lo - o) / d;
          let t2 = (hi - o) / d;
          if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
          if (t1 > tMin) tMin = t1;
          if (t2 < tMax) tMax = t2;
          if (tMin > tMax) { hitBox = false; break; }
        }
      }
      if (!hitBox) continue;

      // Exact Möller–Trumbore ray-triangle hit test (handles concave L-shape crooks accurately!)
      const pos = u.mesh.positions;
      const idx = u.mesh.indices;
      for (let i = 0; i < idx.length; i += 3) {
        const ia = idx[i] * 3;
        const ib = idx[i + 1] * 3;
        const ic = idx[i + 2] * 3;
        const e1x = pos[ib] - pos[ia];
        const e1y = pos[ib + 1] - pos[ia + 1];
        const e1z = pos[ib + 2] - pos[ia + 2];
        const e2x = pos[ic] - pos[ia];
        const e2y = pos[ic + 1] - pos[ia + 1];
        const e2z = pos[ic + 2] - pos[ia + 2];

        const px = dy * e2z - dz * e2y;
        const py = dz * e2x - dx * e2z;
        const pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-7) continue;

        const invDet = 1 / det;
        const tx = eye[0] - pos[ia];
        const ty = eye[1] - pos[ia + 1];
        const tz = eye[2] - pos[ia + 2];
        const uu = (tx * px + ty * py + tz * pz) * invDet;
        if (uu < 0 || uu > 1) continue;

        const qx = ty * e1z - tz * e1y;
        const qy = tz * e1x - tx * e1z;
        const qz = tx * e1y - ty * e1x;
        const vv = (dx * qx + dy * qy + dz * qz) * invDet;
        if (vv < 0 || uu + vv > 1) continue;

        const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
        if (t > 1e-3 && t < bestT) {
          bestT = t;
          bestBinId = u.binId;
        }
      }
    }

    return bestBinId;
  }

  setCameraPreset(preset: 'iso' | 'top' | 'front' | 'side', refit = false): void {
    if (preset === 'iso') {
      this.yaw = -0.72;
      this.pitch = 0.56;
    } else if (preset === 'top') {
      this.yaw = 0;
      this.pitch = 1.46;
    } else if (preset === 'front') {
      this.yaw = 0;
      this.pitch = 0.14;
    } else if (preset === 'side') {
      this.yaw = Math.PI / 2;
      this.pitch = 0.16;
    }
    if (refit && this.lastFloor) {
      this.fitCameraToBounds(this.rawItems, this.lastFloor);
    }
    this.requestRender();
  }

  private deleteUploadedItem(gl: WebGLRenderingContext, u: UploadedItem): void {
    gl.deleteBuffer(u.posBuf);
    gl.deleteBuffer(u.normBuf);
    gl.deleteBuffer(u.cavityBuf);
    gl.deleteBuffer(u.edgeBuf);
    if (u.wireBuf) gl.deleteBuffer(u.wireBuf);
    gl.deleteBuffer(u.shadowPosBuf);
    gl.deleteBuffer(u.shadowLocalBuf);
  }

  private clearUploadedBuffers(): void {
    const gl = this.gl;
    if (!gl) return;
    for (const u of this.uploaded) {
      this.deleteUploadedItem(gl, u);
    }
    this.uploaded = [];
  }

  setScene(items: SceneMeshItem[], floor: FloorGridConfig, refitCamera = false): void {
    this.rawItems = items;
    this.lastFloor = floor;

    if (this.gl) {
      const gl = this.gl;
      // Incremental GPU buffer reuse: keep unchanged meshes on GPU without re-running buildFlatAndEdgeBuffers
      const prevById = new Map<string, UploadedItem>();
      for (const u of this.uploaded) {
        prevById.set(u.id, u);
      }

      const nextUploaded: UploadedItem[] = [];
      const reusedIds = new Set<string>();

      for (const item of items) {
        const isLabel = this.isLabelMeshItem(item);
        const shadowSig = item.shadowCells
          ? item.shadowCells.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(';')
          : '';
        const prev = prevById.get(item.id);
        if (prev && prev.mesh === item.mesh && prev.shadowSig === shadowSig && prev.isLabel === isLabel) {
          prev.binId = item.binId ?? item.id;
          prev.color = hexToRgb(item.color);
          prev.selected = Boolean(item.selected) && !isLabel;
          prev.ghost = Boolean(item.ghost);
          prev.castShadow = item.castShadow !== false;
          prev.pickable = item.pickable !== false;
          prev.flushOverlay = Boolean(item.flushOverlay);
          nextUploaded.push(prev);
          reusedIds.add(item.id);
          continue;
        }

        const built = buildFlatAndEdgeBuffers(item.mesh, item.shadowCells, isLabel);
        const posBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, built.positions, gl.STATIC_DRAW);

        const normBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
        gl.bufferData(gl.ARRAY_BUFFER, built.normals, gl.STATIC_DRAW);

        const cavityBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, cavityBuf);
        gl.bufferData(gl.ARRAY_BUFFER, built.cavities, gl.STATIC_DRAW);

        const edgeBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuf);
        gl.bufferData(gl.ARRAY_BUFFER, built.featureEdges, gl.STATIC_DRAW);

        const { minX, maxX, minY, maxY, minZ, maxZ } = built.bounds;
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        const cz = (minZ + maxZ) / 2;
        const hx = Math.max(1, (maxX - minX) / 2);
        const hy = Math.max(1, (maxY - minY) / 2);
        const hz = Math.max(1, (maxZ - minZ) / 2);

        // Soft studio contact shadow quad(s) on floor z = -0.01 (non-overlapping cells for custom polyominoes)
        const sxOff = -2.2;
        const syOff = 2.8;
        const shadowZ = -0.01;
        let shadowPos: Float32Array;
        let shadowLocal: Float32Array;
        let shadowHalf: [number, number];
        let shadowVertCount: number;

        if (item.shadowCells && item.shadowCells.length > 0) {
          const cellHalf = 21.0;
          const pad = 12.0;
          const cellKeySet = new Set(item.shadowCells.map(([x, y]) => `${Math.round(x / 42)},${Math.round(y / 42)}`));
          const hasNeighbor = (x: number, y: number, dx: number, dy: number) =>
            cellKeySet.has(`${Math.round(x / 42) + dx},${Math.round(y / 42) + dy}`);

          const nCells = item.shadowCells.length;
          shadowPos = new Float32Array(nCells * 18);
          shadowLocal = new Float32Array(nCells * 12);
          let pPtr = 0;
          let lPtr = 0;
          for (const [scx, scy] of item.shadowCells) {
            const bx = scx + sxOff;
            const by = scy + syOff;
            const nL = hasNeighbor(scx, scy, -1, 0);
            const nR = hasNeighbor(scx, scy, 1, 0);
            const nB = hasNeighbor(scx, scy, 0, -1);
            const nT = hasNeighbor(scx, scy, 0, 1);

            // Stop exactly at ±21 mm along shared interior edges so adjacent quads NEVER overlap/double-blend
            const wx0 = bx - (nL ? cellHalf : cellHalf + pad);
            const wx1 = bx + (nR ? cellHalf : cellHalf + pad);
            const wy0 = by - (nB ? cellHalf : cellHalf + pad);
            const wy1 = by + (nT ? cellHalf : cellHalf + pad);

            // Clamp interior local coords to 0 so SDF evaluates distance solely to exposed exterior edges
            const lx0 = nL ? 0 : -(cellHalf + pad);
            const lx1 = nR ? 0 : cellHalf + pad;
            const ly0 = nB ? 0 : -(cellHalf + pad);
            const ly1 = nT ? 0 : cellHalf + pad;

            shadowPos[pPtr++] = wx0; shadowPos[pPtr++] = wy0; shadowPos[pPtr++] = shadowZ;
            shadowPos[pPtr++] = wx1; shadowPos[pPtr++] = wy0; shadowPos[pPtr++] = shadowZ;
            shadowPos[pPtr++] = wx1; shadowPos[pPtr++] = wy1; shadowPos[pPtr++] = shadowZ;
            shadowPos[pPtr++] = wx0; shadowPos[pPtr++] = wy0; shadowPos[pPtr++] = shadowZ;
            shadowPos[pPtr++] = wx1; shadowPos[pPtr++] = wy1; shadowPos[pPtr++] = shadowZ;
            shadowPos[pPtr++] = wx0; shadowPos[pPtr++] = wy1; shadowPos[pPtr++] = shadowZ;

            shadowLocal[lPtr++] = lx0; shadowLocal[lPtr++] = ly0;
            shadowLocal[lPtr++] = lx1; shadowLocal[lPtr++] = ly0;
            shadowLocal[lPtr++] = lx1; shadowLocal[lPtr++] = ly1;
            shadowLocal[lPtr++] = lx0; shadowLocal[lPtr++] = ly0;
            shadowLocal[lPtr++] = lx1; shadowLocal[lPtr++] = ly1;
            shadowLocal[lPtr++] = lx0; shadowLocal[lPtr++] = ly1;
          }
          shadowHalf = [19.6, 19.6];
          shadowVertCount = nCells * 6;
        } else {
          const pad = 18;
          const lx = hx + pad;
          const ly = hy + pad;
          shadowPos = new Float32Array([
            cx + sxOff - lx, cy + syOff - ly, shadowZ,
            cx + sxOff + lx, cy + syOff - ly, shadowZ,
            cx + sxOff + lx, cy + syOff + ly, shadowZ,
            cx + sxOff - lx, cy + syOff - ly, shadowZ,
            cx + sxOff + lx, cy + syOff + ly, shadowZ,
            cx + sxOff - lx, cy + syOff + ly, shadowZ,
          ]);
          shadowLocal = new Float32Array([
            -lx, -ly,
             lx, -ly,
             lx,  ly,
            -lx, -ly,
             lx,  ly,
            -lx,  ly,
          ]);
          shadowHalf = [Math.max(4.5, hx - 1.2), Math.max(4.5, hy - 1.2)];
          shadowVertCount = 6;
        }

        const shadowPosBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, shadowPosBuf);
        gl.bufferData(gl.ARRAY_BUFFER, shadowPos, gl.STATIC_DRAW);

        const shadowLocalBuf = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, shadowLocalBuf);
        gl.bufferData(gl.ARRAY_BUFFER, shadowLocal, gl.STATIC_DRAW);

        nextUploaded.push({
          id: item.id,
          binId: item.binId ?? item.id,
          mesh: item.mesh,
          shadowSig,
          posBuf,
          normBuf,
          cavityBuf,
          edgeBuf,
          wireBuf: null,
          shadowPosBuf,
          shadowLocalBuf,
          shadowHalf,
          shadowVertCount,
          boxCenter: [cx, cy, cz],
          boxHalf: [hx, hy, hz],
          vertCount: built.positions.length / 3,
          edgeVertCount: built.featureEdges.length / 3,
          wireVertCount: 0,
          color: hexToRgb(item.color),
          selected: Boolean(item.selected) && !isLabel,
          ghost: Boolean(item.ghost),
          castShadow: item.castShadow !== false,
          pickable: item.pickable !== false,
          flushOverlay: Boolean(item.flushOverlay),
          isLabel,
        });
      }

      for (const [id, oldU] of prevById) {
        if (!reusedIds.has(id)) {
          this.deleteUploadedItem(gl, oldU);
        }
      }

      // Keep opaque meshes first and transparent ghost overlays last so renderWebGL never sorts per frame
      nextUploaded.sort((a, b) => Number(a.ghost) - Number(b.ghost));
      this.uploaded = nextUploaded;
      this.uploadFloorGrid(floor);
    }

    if (refitCamera) {
      this.fitCameraToBounds(items, floor);
    }
    this.requestRender();
  }

  private ensureWireBuffer(gl: WebGLRenderingContext, item: UploadedItem): void {
    if (item.wireBuf) return;
    const wireEdges = buildWireEdges(item.mesh);
    const wireBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, wireBuf);
    gl.bufferData(gl.ARRAY_BUFFER, wireEdges, gl.STATIC_DRAW);
    item.wireBuf = wireBuf;
    item.wireVertCount = wireEdges.length / 3;
  }

  private fitCameraToBounds(items: SceneMeshItem[], floor: FloorGridConfig): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = 0;
    let maxZ = 40;

    if (floor.mode === 'bed' || floor.mode === 'drawer') {
      const boundW = floor.outerFrame ? Math.max(floor.widthMm, floor.outerFrame.widthMm) : floor.widthMm;
      const boundD = floor.outerFrame ? Math.max(floor.depthMm, floor.outerFrame.depthMm) : floor.depthMm;
      if (floor.centerOrigin) {
        minX = -boundW / 2;
        maxX = boundW / 2;
        minY = -boundD / 2;
        maxY = boundD / 2;
      } else if (floor.outerFrame?.align === 'corner') {
        minX = 0;
        maxX = boundW;
        minY = 0;
        maxY = boundD;
      } else {
        const padX = (boundW - floor.widthMm) / 2;
        const padY = (boundD - floor.depthMm) / 2;
        minX = -padX;
        maxX = floor.widthMm + padX;
        minY = -padY;
        maxY = floor.depthMm + padY;
      }
    }

    for (const item of items) {
      const p = item.mesh.positions;
      for (let i = 0; i < p.length; i += 3) {
        if (p[i] < minX) minX = p[i];
        if (p[i] > maxX) maxX = p[i];
        if (p[i + 1] < minY) minY = p[i + 1];
        if (p[i + 1] > maxY) maxY = p[i + 1];
        if (p[i + 2] > maxZ) maxZ = p[i + 2];
      }
    }

    if (!Number.isFinite(minX)) {
      minX = -60;
      maxX = 60;
      minY = -60;
      maxY = 60;
    }

    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) * 0.45;
    const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    const span = Math.max(diag, 92);

    // Account for canvas aspect ratio and desktop floating side-card lane so models stay framed cleanly
    const rect = this.canvas.getBoundingClientRect();
    const cssW = Math.max(300, rect.width || this.canvas.width || 1200);
    const cssH = Math.max(240, rect.height || this.canvas.height || 800);
    const aspect = cssW / cssH;
    const clearLaneRatio = cssW >= 960 ? Math.max(0.45, (cssW - 588) / cssW) : 0.9;
    const effAspect = Math.max(0.55, aspect * clearLaneRatio);
    const aspectBoost = effAspect < 1.15 ? 1.15 / effAspect : 1.0;

    this.target = [cx, cy, cz];
    this.maxDistance = Math.max(2400, span * 3.5);
    this.distance = Math.min(this.maxDistance, Math.max(165, span * 1.72 * Math.min(1.55, aspectBoost)));
  }

  private uploadFloorGrid(floor: FloorGridConfig): void {
    const gl = this.gl;
    if (!gl) return;

    if (this.gridBuf) gl.deleteBuffer(this.gridBuf);
    if (this.borderBuf) gl.deleteBuffer(this.borderBuf);
    if (this.marginBuf) gl.deleteBuffer(this.marginBuf);

    // For Single Bin studio mode, extend the fine studio grid seamlessly across the floor and fade radially
    const isStudioSweep = floor.mode === 'gridfinity';
    const w = isStudioSweep ? Math.max(floor.widthMm, 420) : floor.widthMm;
    const d = isStudioSweep ? Math.max(floor.depthMm, 420) : floor.depthMm;
    const x0 = floor.centerOrigin ? -w / 2 : 0;
    const x1 = floor.centerOrigin ? w / 2 : w;
    const y0 = floor.centerOrigin ? -d / 2 : 0;
    const y1 = floor.centerOrigin ? d / 2 : d;
    const z = -0.04;

    this.gridFadeCenter = [(x0 + x1) / 2, (y0 + y1) / 2];
    this.gridFadeRadius = isStudioSweep ? Math.min(w, d) * 0.48 : 0;

    const lines: number[] = [];
    for (let x = x0; x <= x1 + 0.01; x += floor.stepMm) {
      lines.push(x, y0, z, x, y1, z);
    }
    for (let y = y0; y <= y1 + 0.01; y += floor.stepMm) {
      lines.push(x0, y, z, x1, y, z);
    }

    this.gridBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(lines), gl.STATIC_DRAW);
    this.gridVertCount = lines.length / 3;

    // Show crisp perimeter border only on Drawer and Print Bed modes (no box frame in Single Bin studio!)
    if (!isStudioSweep) {
      const border = new Float32Array([
        x0, y0, -0.02, x1, y0, -0.02,
        x1, y0, -0.02, x1, y1, -0.02,
        x1, y1, -0.02, x0, y1, -0.02,
        x0, y1, -0.02, x0, y0, -0.02,
      ]);
      this.borderBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.borderBuf);
      gl.bufferData(gl.ARRAY_BUFFER, border, gl.STATIC_DRAW);
      this.borderVertCount = 8;
    } else {
      this.borderBuf = null;
      this.borderVertCount = 0;
    }

    if (floor.marginMm && floor.marginMm > 0) {
      const m = floor.marginMm;
      const margin = new Float32Array([
        x0 + m, y0 + m, -0.02, x1 - m, y0 + m, -0.02,
        x1 - m, y0 + m, -0.02, x1 - m, y1 - m, -0.02,
        x1 - m, y1 - m, -0.02, x0 + m, y1 - m, -0.02,
        x0 + m, y1 - m, -0.02, x0 + m, y0 + m, -0.02,
      ]);
      this.marginBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.marginBuf);
      gl.bufferData(gl.ARRAY_BUFFER, margin, gl.STATIC_DRAW);
      this.marginVertCount = 8;
    } else if (
      floor.outerFrame &&
      (floor.outerFrame.widthMm > floor.widthMm + 0.5 || floor.outerFrame.depthMm > floor.depthMm + 0.5)
    ) {
      // Draw physical drawer walls centered or corner-anchored around the Gridfinity baseplate grid
      const isCorner = floor.outerFrame.align === 'corner';
      const padX = Math.max(0, (floor.outerFrame.widthMm - floor.widthMm) / 2);
      const padY = Math.max(0, (floor.outerFrame.depthMm - floor.depthMm) / 2);
      const ox0 = isCorner ? x0 : x0 - padX;
      const ox1 = isCorner ? x0 + floor.outerFrame.widthMm : x1 + padX;
      const oy0 = isCorner ? y0 : y0 - padY;
      const oy1 = isCorner ? y0 + floor.outerFrame.depthMm : y1 + padY;
      const outer = new Float32Array([
        ox0, oy0, -0.02, ox1, oy0, -0.02,
        ox1, oy0, -0.02, ox1, oy1, -0.02,
        ox1, oy1, -0.02, ox0, oy1, -0.02,
        ox0, oy1, -0.02, ox0, oy0, -0.02,
      ]);
      this.marginBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.marginBuf);
      gl.bufferData(gl.ARRAY_BUFFER, outer, gl.STATIC_DRAW);
      this.marginVertCount = 8;
    } else {
      this.marginBuf = null;
      this.marginVertCount = 0;
    }
  }

  requestRender(): void {
    if (this.rafPending) return;
    this.rafPending = true;
    this.rafId = requestAnimationFrame(() => {
      this.rafPending = false;
      this.rafId = null;
      this.render();
    });
  }

  private getCameraMatrices(): {
    mvp: Float32Array;
    eye: [number, number, number];
  } {
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const farPlane = Math.max(4800, this.distance * 4.5);
    const proj = mat4Perspective((36 * Math.PI) / 180, aspect, 1.0, farPlane);

    const cosP = Math.cos(this.pitch);
    const eye: [number, number, number] = [
      this.target[0] + this.distance * cosP * Math.sin(this.yaw),
      this.target[1] - this.distance * cosP * Math.cos(this.yaw),
      this.target[2] + this.distance * Math.sin(this.pitch),
    ];

    const view = mat4LookAt(eye, this.target, [0, 0, 1]);
    return { mvp: mat4Multiply(proj, view), eye };
  }

  render(): void {
    if (this.gl) {
      this.renderWebGL();
    } else if (this.ctx2d) {
      this.renderCanvas2DFallback();
    }
  }

  private renderWebGL(): void {
    const gl = this.gl!;
    if (
      !this.meshProg || !this.lineProg || !this.bgProg || !this.shadowProg ||
      !this.bgLocs || !this.shadowLocs || !this.meshLocs || !this.lineLocs
    ) {
      return;
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.965, 0.949, 0.922, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // 0. Draw seamless warm alabaster studio paper sweep
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.useProgram(this.bgProg);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bgQuadBuf);
    gl.enableVertexAttribArray(this.bgLocs.aQuad);
    gl.vertexAttribPointer(this.bgLocs.aQuad, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disableVertexAttribArray(this.bgLocs.aQuad);
    gl.enable(gl.DEPTH_TEST);

    const { mvp, eye } = this.getCameraMatrices();

    // 1. Draw subtle warm taupe floor grid & optional bed border (depthMask stays false — always behind solid meshes)
    const ll = this.lineLocs;
    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(ll.uMvp, false, mvp);
    gl.enableVertexAttribArray(ll.aPos);

    if (this.gridBuf && this.gridVertCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
      gl.vertexAttribPointer(ll.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.uniform2fv(ll.uFadeCenter, this.gridFadeCenter);
      gl.uniform1f(ll.uFadeRadius, this.gridFadeRadius);
      gl.uniform4fv(ll.uLineColor, COL_GRID);
      gl.drawArrays(gl.LINES, 0, this.gridVertCount);
    }

    gl.uniform1f(ll.uFadeRadius, 0.0);

    if (this.borderBuf && this.borderVertCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.borderBuf);
      gl.vertexAttribPointer(ll.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.uniform4fv(ll.uLineColor, COL_BORDER);
      gl.drawArrays(gl.LINES, 0, this.borderVertCount);
    }

    if (this.marginBuf && this.marginVertCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.marginBuf);
      gl.vertexAttribPointer(ll.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.uniform4fv(ll.uLineColor, COL_MARGIN);
      gl.drawArrays(gl.LINES, 0, this.marginVertCount);
    }
    gl.disableVertexAttribArray(ll.aPos);

    // 2. Draw soft studio contact shadows on floor beneath opaque bins (depthMask stays false)
    const sl = this.shadowLocs;
    gl.useProgram(this.shadowProg);
    gl.uniformMatrix4fv(sl.uMvp, false, mvp);
    gl.enableVertexAttribArray(sl.aPos);
    gl.enableVertexAttribArray(sl.aLocal);

    for (const item of this.uploaded) {
      if (item.ghost || !item.castShadow) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, item.shadowPosBuf);
      gl.vertexAttribPointer(sl.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, item.shadowLocalBuf);
      gl.vertexAttribPointer(sl.aLocal, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2fv(sl.uHalfSize, item.shadowHalf);
      gl.uniform1f(sl.uBlur, item.shadowVertCount > 6 ? 10.0 : 15.0);
      gl.drawArrays(gl.TRIANGLES, 0, item.shadowVertCount);
    }
    gl.disableVertexAttribArray(sl.aPos);
    gl.disableVertexAttribArray(sl.aLocal);
    gl.depthMask(true);

    // 3. Draw luminous matte-clay solid meshes (outward CCW manifold meshes -> backface culling cuts 50% overdraw)
    const ml = this.meshLocs;
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.useProgram(this.meshProg);
    gl.uniformMatrix4fv(ml.uMvp, false, mvp);
    gl.uniformMatrix4fv(ml.uModel, false, IDENTITY_MAT4);
    gl.uniform3fv(ml.uCamPos, eye);
    gl.enableVertexAttribArray(ml.aPos);
    gl.enableVertexAttribArray(ml.aNorm);
    if (ml.aCavity >= 0) gl.enableVertexAttribArray(ml.aCavity);

    for (const item of this.uploaded) {
      gl.depthMask(!item.ghost);
      if (item.flushOverlay) {
        gl.polygonOffset(-0.8, -1.0);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, item.posBuf);
      gl.vertexAttribPointer(ml.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, item.normBuf);
      gl.vertexAttribPointer(ml.aNorm, 3, gl.FLOAT, false, 0, 0);
      if (ml.aCavity >= 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, item.cavityBuf);
        gl.vertexAttribPointer(ml.aCavity, 1, gl.FLOAT, false, 0, 0);
      }
      gl.uniform3fv(ml.uColor, item.color);
      gl.uniform1f(ml.uAlpha, item.ghost ? 0.44 : 1.0);
      gl.uniform1f(ml.uSelected, item.selected && !item.isLabel ? 1.0 : 0.0);
      gl.uniform1f(ml.uIsLabel, item.isLabel ? 1.0 : 0.0);
      gl.uniform3fv(ml.uBoxCenter, item.boxCenter);
      gl.uniform3fv(ml.uBoxHalf, item.boxHalf);
      gl.drawArrays(gl.TRIANGLES, 0, item.vertCount);
      if (item.flushOverlay) {
        gl.polygonOffset(1.0, 1.0);
      }
    }
    gl.disable(gl.CULL_FACE);
    gl.disableVertexAttribArray(ml.aPos);
    gl.disableVertexAttribArray(ml.aNorm);
    if (ml.aCavity >= 0) gl.disableVertexAttribArray(ml.aCavity);

    // 4. Draw ultra-subtle warm clay feature edges (or lazy-built full wireframe when toggled)
    gl.depthMask(false);
    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(ll.uMvp, false, mvp);
    gl.uniform1f(ll.uFadeRadius, 0.0);
    gl.enableVertexAttribArray(ll.aPos);

    for (const item of this.uploaded) {
      if (item.flushOverlay && !this.wireframe) continue;
      if (this.wireframe) {
        this.ensureWireBuffer(gl, item);
      }
      const buf = this.wireframe ? item.wireBuf : item.edgeBuf;
      const cnt = this.wireframe ? item.wireVertCount : item.edgeVertCount;
      if (!buf || cnt === 0) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.vertexAttribPointer(ll.aPos, 3, gl.FLOAT, false, 0, 0);
      if (item.selected && !item.isLabel) {
        gl.uniform4fv(ll.uLineColor, COL_EDGE_SELECTED);
      } else if (item.ghost) {
        gl.uniform4fv(ll.uLineColor, COL_EDGE_GHOST);
      } else {
        gl.uniform4fv(ll.uLineColor, this.wireframe ? COL_EDGE_WIRE : COL_EDGE_NORMAL);
      }
      gl.drawArrays(gl.LINES, 0, cnt);
    }
    gl.disableVertexAttribArray(ll.aPos);
    gl.depthMask(true);
  }

  private renderCanvas2DFallback(): void {
    const ctx = this.ctx2d!;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const grad = ctx.createRadialGradient(w * 0.52, h * 0.48, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    grad.addColorStop(0, '#f9f6f0');
    grad.addColorStop(1, '#ebe4d8');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const { mvp } = this.getCameraMatrices();
    const project = (x: number, y: number, z: number): [number, number, number] | null => {
      const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
      const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
      const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
      const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
      if (cw <= 0.1) return null;
      return [((cx / cw) * 0.5 + 0.5) * w, (0.5 - (cy / cw) * 0.5) * h, cz / cw];
    };

    const tris: Array<{ depth: number; pts: [number, number][]; fill: string }> = [];
    for (const item of this.rawItems) {
      const [r, g, b] = hexToRgb(item.color);
      const pos = item.mesh.positions;
      const idx = item.mesh.indices;
      for (let i = 0; i < idx.length; i += 3) {
        const i0 = idx[i] * 3;
        const i1 = idx[i + 1] * 3;
        const i2 = idx[i + 2] * 3;
        const p0 = project(pos[i0], pos[i0 + 1], pos[i0 + 2]);
        const p1 = project(pos[i1], pos[i1 + 1], pos[i1 + 2]);
        const p2 = project(pos[i2], pos[i2 + 1], pos[i2 + 2]);
        if (!p0 || !p1 || !p2) continue;
        const cross = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
        if (cross >= 0) continue;

        const ux = pos[i1] - pos[i0];
        const uy = pos[i1 + 1] - pos[i0 + 1];
        const uz = pos[i1 + 2] - pos[i0 + 2];
        const vx = pos[i2] - pos[i0];
        const vy = pos[i2 + 1] - pos[i0 + 1];
        const vz = pos[i2 + 2] - pos[i0 + 2];
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l;
        ny /= l;
        nz /= l;
        const shade = 0.54 + 0.46 * Math.max(0, nx * 0.42 - ny * 0.58 + nz * 0.72);
        const alpha = item.ghost ? 0.42 : 1.0;
        tris.push({
          depth: (p0[2] + p1[2] + p2[2]) / 3,
          pts: [
            [p0[0], p0[1]],
            [p1[0], p1[1]],
            [p2[0], p2[1]],
          ],
          fill: `rgba(${Math.round(r * shade * 255)},${Math.round(g * shade * 255)},${Math.round(b * shade * 255)},${alpha})`,
        });
      }
    }

    tris.sort((a, b) => b.depth - a.depth);
    for (const t of tris) {
      ctx.beginPath();
      ctx.moveTo(t.pts[0][0], t.pts[0][1]);
      ctx.lineTo(t.pts[1][0], t.pts[1][1]);
      ctx.lineTo(t.pts[2][0], t.pts[2][1]);
      ctx.closePath();
      ctx.fillStyle = t.fill;
      ctx.fill();
    }
  }

  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.rafPending = false;
    }
    this.eventAbort.abort();
    this.resizeObserver.disconnect();
    if (this.gl) {
      const gl = this.gl;
      this.clearUploadedBuffers();
      if (this.bgQuadBuf) gl.deleteBuffer(this.bgQuadBuf);
      if (this.gridBuf) gl.deleteBuffer(this.gridBuf);
      if (this.borderBuf) gl.deleteBuffer(this.borderBuf);
      if (this.marginBuf) gl.deleteBuffer(this.marginBuf);
      if (this.bgProg) gl.deleteProgram(this.bgProg);
      if (this.shadowProg) gl.deleteProgram(this.shadowProg);
      if (this.meshProg) gl.deleteProgram(this.meshProg);
      if (this.lineProg) gl.deleteProgram(this.lineProg);
      this.gl = null;
    }
    this.ctx2d = null;
  }
}
