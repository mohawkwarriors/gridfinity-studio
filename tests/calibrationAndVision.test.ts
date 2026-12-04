import { describe, expect, it } from 'vitest';
import {
  CALIBRATION_MAT_PRESETS,
  FIDUCIAL_CODES_4X4,
  MM_TO_PT,
  generateCalibrationMatPdf,
  generateCalibrationMatSvg,
  getCalibrationMatSpec,
  popcount16,
  rotateCode4x4CW,
  sampleAnalyticalMatGray,
  type CalibrationMatSpec,
} from '../src/core/calibrationMat';
import { detectFiducials, rgbaToGrayscale } from '../src/core/fiducialDetector';
import { projectWorldPointToImage, solveMultiViewPoses } from '../src/core/multiViewPose';
import { reconstructPartFromViews, type CapturePhotoInput } from '../src/core/visualHullTracer';

interface SyntheticBox3D {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  rgb: [number, number, number];
}

/**
 * Deterministic synthetic projective 3D pinhole camera renderer.
 * Ray-casts from a real 3D camera pose `(camPos -> lookAt)` onto the right-handed Y-up
 * calibration mat + 3D tool boxes with directional desk-lamp lighting, dark cast shadow
 * on Z=0, camera PSF blur, and mild sensor noise.
 */
function renderSyntheticPhoto(
  spec: CalibrationMatSpec,
  boxes: SyntheticBox3D[],
  camPos: [number, number, number],
  lookAt: [number, number, number],
  width = 640,
  height = 480,
  focalPx = 560,
  options: {
    castShadow?: boolean;
    lampGradient?: boolean;
    psfBlur?: boolean;
    noiseAmp?: number;
  } = {},
): CapturePhotoInput {
  const cx = width * 0.5;
  const cy = height * 0.5;

  // Build right-handed camera basis: +z_c forward, +x_c right, +y_c down (image space)
  let fx = lookAt[0] - camPos[0];
  let fy = lookAt[1] - camPos[1];
  let fz = lookAt[2] - camPos[2];
  const fl = Math.hypot(fx, fy, fz);
  fx /= fl;
  fy /= fl;
  fz /= fl;

  // Choose world up hint (0, 1, 0) when looking near-vertical so +x_c aligns right and -y_c aligns +Y
  let ux = 0;
  let uy = 1;
  let uz = 0;
  if (Math.abs(fx * ux + fy * uy + fz * uz) > 0.96) {
    ux = 0;
    uy = 0;
    uz = 1;
  }
  // right = forward × up_hint
  let rx = fy * uz - fz * uy;
  let ry = fz * ux - fx * uz;
  let rz = fx * uy - fy * ux;
  const rl = Math.hypot(rx, ry, rz);
  rx /= rl;
  ry /= rl;
  rz /= rl;
  // down = forward × right
  const dx = fy * rz - fz * ry;
  const dy = fz * rx - fx * rz;
  const dz = fx * ry - fy * rx;

  // Light direction for synthetic cast shadow onto Z=0
  const lightDir: [number, number, number] = [0.32, 0.24, 0.92];
  const raw = new Float32Array(width * height * 3);

  const rayHitsBox = (
    ox: number,
    oy: number,
    oz: number,
    vx: number,
    vy: number,
    vz: number,
    b: SyntheticBox3D,
  ): number => {
    let tmin = 0.001;
    let tmax = 1e9;
    const invX = Math.abs(vx) > 1e-9 ? 1 / vx : 1e12;
    const invY = Math.abs(vy) > 1e-9 ? 1 / vy : 1e12;
    const invZ = Math.abs(vz) > 1e-9 ? 1 / vz : 1e12;

    const tx1 = (b.minX - ox) * invX;
    const tx2 = (b.maxX - ox) * invX;
    tmin = Math.max(tmin, Math.min(tx1, tx2));
    tmax = Math.min(tmax, Math.max(tx1, tx2));

    const ty1 = (b.minY - oy) * invY;
    const ty2 = (b.maxY - oy) * invY;
    tmin = Math.max(tmin, Math.min(ty1, ty2));
    tmax = Math.min(tmax, Math.max(ty1, ty2));

    const tz1 = (b.minZ - oz) * invZ;
    const tz2 = (b.maxZ - oz) * invZ;
    tmin = Math.max(tmin, Math.min(tz1, tz2));
    tmax = Math.min(tmax, Math.max(tz1, tz2));

    return tmax >= tmin && tmin > 0 ? tmin : Infinity;
  };

  for (let py = 0; py < height; py++) {
    const yn = (py + 0.5 - cy) / focalPx;
    for (let px = 0; px < width; px++) {
      const xn = (px + 0.5 - cx) / focalPx;
      // Ray direction in world coordinates
      let vx = fx + xn * rx + yn * dx;
      let vy = fy + xn * ry + yn * dy;
      let vz = fz + xn * rz + yn * dz;
      const vl = Math.hypot(vx, vy, vz);
      vx /= vl;
      vy /= vl;
      vz /= vl;

      let bestT = Infinity;
      let hitRgb: [number, number, number] | null = null;
      for (let i = 0; i < boxes.length; i++) {
        const t = rayHitsBox(camPos[0], camPos[1], camPos[2], vx, vy, vz, boxes[i]);
        if (t < bestT) {
          bestT = t;
          hitRgb = boxes[i].rgb;
        }
      }

      // Intersect Z = 0 mat plane
      const tMat = vz < -1e-6 ? -camPos[2] / vz : Infinity;
      let r = 55;
      let g = 50;
      let b = 46;

      if (hitRgb && bestT < tMat) {
        r = hitRgb[0];
        g = hitRgb[1];
        b = hitRgb[2];
      } else if (Number.isFinite(tMat) && tMat > 0) {
        const wx = camPos[0] + tMat * vx;
        const wy = camPos[1] + tMat * vy;
        let lum = sampleAnalyticalMatGray(spec, wx, wy, true);

        // Directional desk lamp gradient (up to 22% across mat)
        if (options.lampGradient) {
          const grad = 0.88 + 0.16 * (wx / spec.widthMm) - 0.08 * (wy / spec.heightMm);
          lum *= grad;
        }

        // Cast shadow on Z=0 (multiplies mat reflectance by 0.62 — preserves lattice!)
        if (options.castShadow) {
          let inShadow = false;
          for (let i = 0; i < boxes.length; i++) {
            const st = rayHitsBox(wx, wy, 0.05, lightDir[0], lightDir[1], lightDir[2], boxes[i]);
            if (Number.isFinite(st)) {
              inShadow = true;
              break;
            }
          }
          if (inShadow) lum *= 0.62;
        }

        const v255 = Math.max(0, Math.min(255, lum * 255));
        r = v255;
        g = v255;
        b = v255;
      }

      const off = (py * width + px) * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }

  // Optional 3×3 Gaussian-like camera PSF blur + deterministic sensor noise
  const rgba = new Uint8ClampedArray(width * height * 4);
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff - 0.5;
  };
  const noiseAmp = options.noiseAmp ?? 0;

  for (let y = 0; y < height; y++) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(width - 1, x + 1);
      const p4 = (y * width + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        let val: number;
        if (options.psfBlur) {
          val =
            (raw[(ym * width + xm) * 3 + ch] +
              2 * raw[(ym * width + x) * 3 + ch] +
              raw[(ym * width + xp) * 3 + ch] +
              2 * raw[(y * width + xm) * 3 + ch] +
              4 * raw[(y * width + x) * 3 + ch] +
              2 * raw[(y * width + xp) * 3 + ch] +
              raw[(yp * width + xm) * 3 + ch] +
              2 * raw[(yp * width + x) * 3 + ch] +
              raw[(yp * width + xp) * 3 + ch]) /
            16;
        } else {
          val = raw[(y * width + x) * 3 + ch];
        }
        if (noiseAmp > 0) val += nextRand() * noiseAmp;
        rgba[p4 + ch] = Math.max(0, Math.min(255, Math.round(val)));
      }
      rgba[p4 + 3] = 255;
    }
  }

  return {
    id: `photo-${Math.round(camPos[0])}-${Math.round(camPos[1])}`,
    name: `cam(${Math.round(camPos[0])},${Math.round(camPos[1])})`,
    width,
    height,
    rgba,
    enabled: true,
  };
}

describe('Calibration Mat, Fiducial Detector & Multi-View Visual Hull Metrology', () => {
  it('verifies all 12 fiducial codes have rotational Hamming distance >= 5 and exact PDF/SVG exports', () => {
    const allRots: number[][] = FIDUCIAL_CODES_4X4.map((c) => {
      const r1 = rotateCode4x4CW(c);
      const r2 = rotateCode4x4CW(r1);
      const r3 = rotateCode4x4CW(r2);
      return [c, r1, r2, r3];
    });
    for (let i = 0; i < allRots.length; i++) {
      for (let a = 0; a < 4; a++) {
        for (let b = a + 1; b < 4; b++) {
          expect(popcount16(allRots[i][a] ^ allRots[i][b])).toBeGreaterThanOrEqual(5);
        }
      }
      for (let j = i + 1; j < allRots.length; j++) {
        for (let a = 0; a < 4; a++) {
          for (let b = 0; b < 4; b++) {
            expect(popcount16(allRots[i][a] ^ allRots[j][b])).toBeGreaterThanOrEqual(5);
          }
        }
      }
    }

    // Verify exact 1:1 MediaBox, WinAnsi ASCII text, and zero marker overlap across ALL 6 paper sizes
    for (const preset of CALIBRATION_MAT_PRESETS) {
      const spec = getCalibrationMatSpec(preset.size);
      const wPt = Number((spec.widthMm * MM_TO_PT).toFixed(3));
      const hPt = Number((spec.heightMm * MM_TO_PT).toFixed(3));

      // Every marker sits completely outside the inner capture zone and below/above verification bar
      expect(spec.verificationBarY).toBeGreaterThanOrEqual(spec.marginMm + spec.markerSizeMm + 3.0);
      expect(spec.captureMinY).toBeGreaterThanOrEqual(spec.verificationBarY + 6.0);

      const pdf = new TextDecoder().decode(generateCalibrationMatPdf(preset.size));
      expect(pdf.startsWith('%PDF-1.4')).toBe(true);
      expect(pdf).toContain(`/MediaBox [0 0 ${wPt} ${hPt}]`);
      expect(pdf).toContain('/Encoding /WinAnsiEncoding');
      expect(pdf).toContain('%%EOF');
      expect(pdf).toContain('(GRIDFINITY STUDIO - 1:1 MAT) Tj');
      for (const m of pdf.matchAll(/\(([^)]*)\)\s*Tj/g)) {
        expect(/^[\x20-\x7e]+$/.test(m[1])).toBe(true);
      }

      const svg = generateCalibrationMatSvg(preset.size);
      expect(svg).toContain(`width="${spec.widthMm}mm"`);
      expect(svg).toContain(`height="${spec.heightMm}mm"`);
      const expectedRightBayX = (spec.widthMm / 2 + spec.markerSizeMm * 0.5 + spec.quietZoneMm + 0.5).toFixed(2);
      expect(svg).toContain(`x="${expectedRightBayX}"`);
    }
  });

  it('recovers right-handed 3D poses, eliminates 36 mm height parallax, measures depth, and rejects shadows across 4 views', () => {
    const spec = getCalibrationMatSpec('letter');
    const center: [number, number, number] = [spec.widthMm / 2, spec.heightMm / 2, 0];

    // Chunky 72 × 68 × 36 mm tape measure (yellow-black body) sitting centered on mat
    const tapeBox: SyntheticBox3D = {
      minX: center[0] - 36,
      maxX: center[0] + 36,
      minY: center[1] - 34,
      maxY: center[1] + 34,
      minZ: 0,
      maxZ: 36,
      rgb: [224, 178, 34],
    };

    // 4 views: overhead, pure-pitch (0° azimuth), 45° diagonal, and opposite side (~215° azimuth)
    const camPoses: Array<[number, number, number]> = [
      [center[0], center[1], 390],
      [center[0], center[1] - 250, 340],       // Pure pitch along Y (tests Zhang singularity fix!)
      [center[0] + 190, center[1] + 190, 340], // 45° diagonal (tests Zhang eq 2 singularity fix!)
      [center[0] - 210, center[1] + 130, 340], // Opposite azimuth
    ];

    const photos = camPoses.map((cp) =>
      renderSyntheticPhoto(spec, [tapeBox], cp, center, 800, 600, 700, {
        castShadow: true,
        lampGradient: true,
        psfBlur: true,
        noiseAmp: 4,
      }),
    );

    // Verify all 4 views detect fiducials and solve right-handed poses with < 0.7 mm RMS
    const detections = photos.map((p) => ({
      width: p.width,
      height: p.height,
      markers: detectFiducials(rgbaToGrayscale(p.rgba, p.width, p.height), p.width, p.height, spec),
    }));
    for (const d of detections) {
      expect(d.markers.length).toBeGreaterThanOrEqual(8);
    }

    const calib = solveMultiViewPoses(detections, spec);
    expect(calib.validCount).toBe(4);
    expect(calib.use3DVisualHull).toBe(true);
    for (const p of calib.poses) {
      expect(p).not.toBeNull();
      expect(p!.cameraCenterMm[2]).toBeGreaterThan(250); // Right-handed C_z > 0
      expect(p!.rmsErrorMm).toBeLessThan(0.7);
      // Verify known point projection matches sanity
      const projCenter = projectWorldPointToImage(p!, center[0], center[1], 0);
      expect(projCenter).not.toBeNull();
    }

    // Reconstruct 3D Visual Hull
    const recon = reconstructPartFromViews(photos, spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.7,
      matScaleFactor: 1.0,
    });

    expect(recon.mode).toBe('multiview');
    expect(recon.polygon.length).toBeGreaterThanOrEqual(4);
    // True dimensions: 72 × 68 × 36 mm (single overhead photo at 390mm would bloat 36mm box by ~10% -> 79×75mm!)
    expect(Math.abs(recon.widthMm - 72)).toBeLessThan(2.0);
    expect(Math.abs(recon.depthMm - 68)).toBeLessThan(2.0);
    expect(Math.abs(recon.heightMm - 36)).toBeLessThan(3.0);
  });

  it('preserves thin 2 mm caliper jaw tips and shiny silver chrome silhouettes via SAT-pruned carving', () => {
    const spec = getCalibrationMatSpec('letter');
    const cx = spec.widthMm / 2;
    const cy = spec.heightMm / 2;

    // L-shaped silver stainless steel caliper: thin 2 mm jaw + 5 mm beam + 16 mm LCD head
    const caliperParts: SyntheticBox3D[] = [
      // Main beam: 120 × 16 × 5 mm (shiny light silver [205, 208, 212]!)
      { minX: cx - 60, maxX: cx + 60, minY: cy - 8, maxY: cy + 8, minZ: 0, maxZ: 5, rgb: [205, 208, 212] },
      // Thin jaw: 20 × 54 × 2 mm
      { minX: cx - 55, maxX: cx - 35, minY: cy + 8, maxY: cy + 62, minZ: 0, maxZ: 2, rgb: [195, 198, 202] },
      // LCD housing bump: 42 × 28 × 16 mm (dark matte bezel)
      { minX: cx - 35, maxX: cx + 7, minY: cy - 14, maxY: cy + 14, minZ: 0, maxZ: 16, rgb: [42, 46, 52] },
    ];

    const center: [number, number, number] = [cx, cy + 12, 0];
    const photos = [
      renderSyntheticPhoto(spec, caliperParts, [cx, cy + 12, 390], center, 800, 600, 700, { psfBlur: true }),
      renderSyntheticPhoto(spec, caliperParts, [cx, cy - 235, 340], center, 800, 600, 700, { psfBlur: true }),
      renderSyntheticPhoto(spec, caliperParts, [cx + 215, cy + 165, 340], center, 800, 600, 700, { psfBlur: true }),
      renderSyntheticPhoto(spec, caliperParts, [cx - 215, cy + 165, 340], center, 800, 600, 700, { psfBlur: true }),
    ];

    const recon = reconstructPartFromViews(photos, spec, {
      sensitivity: 0.55,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });

    expect(recon.mode).toBe('multiview');
    // Total span: X = 120 mm, Y = 76 mm (-14 to +62 including 2 mm thin jaw tip!), height = 16 mm
    expect(Math.abs(recon.widthMm - 120)).toBeLessThan(3.0);
    expect(Math.abs(recon.depthMm - 76)).toBeLessThan(3.5);
    expect(Math.abs(recon.heightMm - 16)).toBeLessThan(3.0);
  });

  it('flags a bumped/moved object photo and supports single-photo Ruler Lock rescaling', () => {
    const spec = getCalibrationMatSpec('letter');
    const cx = spec.widthMm / 2;
    const cy = spec.heightMm / 2;
    const center: [number, number, number] = [cx, cy, 0];

    const normalBox: SyntheticBox3D = {
      minX: cx - 30,
      maxX: cx + 30,
      minY: cy - 20,
      maxY: cy + 20,
      minZ: 0,
      maxZ: 14,
      rgb: [55, 80, 120],
    };
    const shiftedBox: SyntheticBox3D = {
      ...normalBox,
      minX: normalBox.minX + 42,
      maxX: normalBox.maxX + 42,
    };

    const p0 = renderSyntheticPhoto(spec, [normalBox], [cx, cy, 390], center, 640, 480, 560);
    const p1 = renderSyntheticPhoto(spec, [normalBox], [cx + 200, cy, 340], center, 640, 480, 560);
    const p2Moved = renderSyntheticPhoto(spec, [shiftedBox], [cx - 200, cy, 340], center, 640, 480, 560);
    p2Moved.name = 'Moved Shot';

    const reconMoved = reconstructPartFromViews([p0, p1, p2Moved], spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(reconMoved.views[2].suspectMoved).toBe(true);

    // Single-photo Ruler Lock test: exact rescaling when printed mat scaled 95%
    const singleRaw = reconstructPartFromViews([p0], spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(singleRaw.mode).toBe('single-photo');
    const rulerMult = 60.0 / singleRaw.widthMm;
    const singleLocked = reconstructPartFromViews([p0], spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
      rulerScaleMultiplier: rulerMult,
    });
    expect(Math.abs(singleLocked.widthMm - 60.0)).toBeLessThan(0.2);
  });

  it('recovers accurate Z thickness on elongated L-shaped tools with both 4 views and 3 views (no longitudinal ridge spire)', () => {
    const spec = getCalibrationMatSpec('letter');
    const midX = spec.widthMm * 0.5;
    const midY = spec.heightMm * 0.5;
    const caliperBoxes: SyntheticBox3D[] = [
      { minX: midX - 72, maxX: midX + 76, minY: midY - 26, maxY: midY - 10, minZ: 0, maxZ: 16, rgb: [62, 68, 76] },
      { minX: midX - 72, maxX: midX - 46, minY: midY - 26, maxY: midY + 38, minZ: 0, maxZ: 18, rgb: [52, 58, 66] },
    ];
    const target: [number, number, number] = [midX, midY, 8];
    const pOverhead = renderSyntheticPhoto(spec, caliperBoxes, [midX, midY, 400], target, 640, 480, 560);
    const pFront = renderSyntheticPhoto(spec, caliperBoxes, [midX, midY - 220, 340], target, 640, 480, 560);
    const pRight = renderSyntheticPhoto(spec, caliperBoxes, [midX + 210, midY + 130, 330], target, 640, 480, 560);
    const pLeft = renderSyntheticPhoto(spec, caliperBoxes, [midX - 210, midY + 120, 330], target, 640, 480, 560);

    const recon4 = reconstructPartFromViews([pOverhead, pFront, pRight, pLeft], spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(Math.abs(recon4.widthMm - 148)).toBeLessThan(2.0);
    expect(Math.abs(recon4.depthMm - 64)).toBeLessThan(2.0);
    expect(Math.abs(recon4.heightMm - 18)).toBeLessThan(2.5);
    // High-res carving + corner-preserving smoothing + CAD regularization collapses 60+ pixel staircases into clean straight CAD edges
    expect(recon4.polygon.length).toBeGreaterThanOrEqual(6);
    expect(recon4.polygon.length).toBeLessThanOrEqual(16);

    const recon3 = reconstructPartFromViews([pOverhead, pFront, pRight], spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(Math.abs(recon3.heightMm - 18)).toBeLessThan(3.0);
  });

  it('accurately calibrates and reconstructs a large tool on a Tabloid (11x17") mat', () => {
    // Large 140 × 240 × 24 mm tool on Tabloid (279.4 × 431.8 mm, 20 mm markers, 0.5 mm step)
    const tabSpec = getCalibrationMatSpec('tabloid');
    const tMidX = tabSpec.widthMm * 0.5;
    const tMidY = tabSpec.heightMm * 0.5;
    const tabTool: SyntheticBox3D[] = [
      {
        minX: tMidX - 70,
        maxX: tMidX + 70,
        minY: tMidY - 120,
        maxY: tMidY + 120,
        minZ: 0,
        maxZ: 24,
        rgb: [46, 108, 162],
      },
    ];
    const tTarget: [number, number, number] = [tMidX, tMidY, 10];
    const tabPhotos = (
      [
        [tMidX, tMidY, 640],
        [tMidX, tMidY - 360, 560],
        [tMidX + 330, tMidY + 210, 560],
        [tMidX - 330, tMidY + 210, 560],
      ] as Array<[number, number, number]>
    ).map((cp) =>
      renderSyntheticPhoto(tabSpec, tabTool, cp, tTarget, 1000, 750, 850, {
        castShadow: true,
        lampGradient: true,
        psfBlur: true,
        noiseAmp: 3,
      }),
    );

    const reconTab = reconstructPartFromViews(tabPhotos, tabSpec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(reconTab.mode).toBe('multiview');
    expect(reconTab.stepMm).toBe(0.5);
    expect(Math.abs(reconTab.widthMm - 140)).toBeLessThan(2.5);
    expect(Math.abs(reconTab.depthMm - 240)).toBeLessThan(2.5);
    expect(Math.abs(reconTab.heightMm - 24)).toBeLessThan(3.0);
  }, 15_000);

  it('accurately calibrates and reconstructs an XL tool on an A2 (420x594 mm) mat', () => {
    // XL 220 × 320 × 28 mm tool on A2 (420 × 594 mm, 26 mm markers, adaptive 0.75 mm step)
    const a2Spec = getCalibrationMatSpec('a2');
    const aMidX = a2Spec.widthMm * 0.5;
    const aMidY = a2Spec.heightMm * 0.5;
    const a2Tool: SyntheticBox3D[] = [
      {
        minX: aMidX - 110,
        maxX: aMidX + 110,
        minY: aMidY - 160,
        maxY: aMidY + 160,
        minZ: 0,
        maxZ: 28,
        rgb: [198, 92, 42],
      },
    ];
    const aTarget: [number, number, number] = [aMidX, aMidY, 12];
    const a2Photos = (
      [
        [aMidX, aMidY, 900],
        [aMidX, aMidY - 490, 780],
        [aMidX + 460, aMidY + 300, 780],
        [aMidX - 460, aMidY + 300, 780],
      ] as Array<[number, number, number]>
    ).map((cp) =>
      renderSyntheticPhoto(a2Spec, a2Tool, cp, aTarget, 1000, 750, 850, {
        castShadow: true,
        lampGradient: true,
        psfBlur: true,
        noiseAmp: 3,
      }),
    );

    const reconA2 = reconstructPartFromViews(a2Photos, a2Spec, {
      sensitivity: 0.5,
      shadowSuppression: 0.65,
      matScaleFactor: 1.0,
    });
    expect(reconA2.mode).toBe('multiview');
    expect(reconA2.stepMm).toBe(0.75);
    expect(Math.abs(reconA2.widthMm - 220)).toBeLessThan(3.0);
    expect(Math.abs(reconA2.depthMm - 320)).toBeLessThan(3.0);
    expect(Math.abs(reconA2.heightMm - 28)).toBeLessThan(3.5);
  }, 15_000);
});
