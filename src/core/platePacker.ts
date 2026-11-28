import { GF, computeOuterFootprint } from './constants';
import type { BedPreset, BinConfig, PackResult, PackedPlate, PlacedPlateItem } from './types';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

class MaxRectsPlate {
  private freeRects: Rect[];
  public items: PlacedPlateItem[] = [];

  constructor(usableW: number, usableH: number) {
    this.freeRects = [{ x: 0, y: 0, w: usableW, h: usableH }];
  }

  /**
   * Attempts to place a box of size (w, h) with spacing `gap` using Best Short Side Fit.
   */
  tryPlace(
    bin: BinConfig,
    instanceIndex: number,
    w: number,
    h: number,
    gap: number,
    margin: number,
  ): boolean {
    const pw = w + gap;
    const ph = h + gap;

    let bestScore1 = Infinity;
    let bestScore2 = Infinity;
    let bestRect: Rect | null = null;
    let bestRotated = false;

    for (const fr of this.freeRects) {
      // Unrotated
      if (fr.w + 1e-6 >= pw && fr.h + 1e-6 >= ph) {
        const leftoverH = Math.abs(fr.w - pw);
        const leftoverV = Math.abs(fr.h - ph);
        const shortSide = Math.min(leftoverH, leftoverV);
        const longSide = Math.max(leftoverH, leftoverV);
        if (shortSide < bestScore1 || (shortSide === bestScore1 && longSide < bestScore2)) {
          bestScore1 = shortSide;
          bestScore2 = longSide;
          bestRect = { x: fr.x, y: fr.y, w: pw, h: ph };
          bestRotated = false;
        }
      }
      // Rotated 90°
      if (w !== h && fr.w + 1e-6 >= ph && fr.h + 1e-6 >= pw) {
        const leftoverH = Math.abs(fr.w - ph);
        const leftoverV = Math.abs(fr.h - pw);
        const shortSide = Math.min(leftoverH, leftoverV);
        const longSide = Math.max(leftoverH, leftoverV);
        if (shortSide < bestScore1 || (shortSide === bestScore1 && longSide < bestScore2)) {
          bestScore1 = shortSide;
          bestScore2 = longSide;
          bestRect = { x: fr.x, y: fr.y, w: ph, h: pw };
          bestRotated = true;
        }
      }
    }

    if (!bestRect) return false;

    const placedW = bestRotated ? h : w;
    const placedD = bestRotated ? w : h;

    this.items.push({
      bin,
      instanceIndex,
      x: margin + bestRect.x,
      y: margin + bestRect.y,
      width: placedW,
      depth: placedD,
      rotated: bestRotated,
    });

    this.splitFreeRects(bestRect);
    this.pruneFreeRects();
    return true;
  }

  private splitFreeRects(used: Rect): void {
    const next: Rect[] = [];
    for (const fr of this.freeRects) {
      if (!rectsOverlap(fr, used)) {
        next.push(fr);
        continue;
      }
      // Split left
      if (used.x > fr.x + 1e-6) {
        next.push({ x: fr.x, y: fr.y, w: used.x - fr.x, h: fr.h });
      }
      // Split right
      if (used.x + used.w < fr.x + fr.w - 1e-6) {
        next.push({
          x: used.x + used.w,
          y: fr.y,
          w: fr.x + fr.w - (used.x + used.w),
          h: fr.h,
        });
      }
      // Split bottom
      if (used.y > fr.y + 1e-6) {
        next.push({ x: fr.x, y: fr.y, w: fr.w, h: used.y - fr.y });
      }
      // Split top
      if (used.y + used.h < fr.y + fr.h - 1e-6) {
        next.push({
          x: fr.x,
          y: used.y + used.h,
          w: fr.w,
          h: fr.y + fr.h - (used.y + used.h),
        });
      }
    }
    this.freeRects = next;
  }

  private pruneFreeRects(): void {
    const pruned: Rect[] = [];
    for (let i = 0; i < this.freeRects.length; i++) {
      let contained = false;
      const a = this.freeRects[i];
      for (let j = 0; j < this.freeRects.length; j++) {
        if (i === j) continue;
        const b = this.freeRects[j];
        if (
          a.x >= b.x - 1e-6 &&
          a.y >= b.y - 1e-6 &&
          a.x + a.w <= b.x + b.w + 1e-6 &&
          a.y + a.h <= b.y + b.h + 1e-6
        ) {
          contained = true;
          break;
        }
      }
      if (!contained) pruned.push(a);
    }
    this.freeRects = pruned;
  }
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return !(
    a.x >= b.x + b.w - 1e-6 ||
    a.x + a.w <= b.x + 1e-6 ||
    a.y >= b.y + b.h - 1e-6 ||
    a.y + a.h <= b.y + 1e-6
  );
}

/**
 * Packs all bin instances (respecting each bin's `quantity`) onto one or more
 * print bed plates of the given BedPreset size.
 */
export function packBinsOntoPlates(bins: BinConfig[], bed: BedPreset): PackResult {
  const margin = GF.PACK_MARGIN;
  const gap = GF.PACK_GAP;
  // Adding `gap` to usable area lets the last item on each row/col sit flush with `margin`
  const usableW = bed.widthMm - 2 * margin + gap;
  const usableH = bed.depthMm - 2 * margin + gap;

  interface QueueItem {
    bin: BinConfig;
    instanceIndex: number;
    w: number;
    h: number;
  }

  const queue: QueueItem[] = [];
  const oversized: PackResult['oversized'] = [];

  for (const bin of bins) {
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const fitsNormal = outerX <= bed.widthMm - 2 * margin + 1e-6 && outerY <= bed.depthMm - 2 * margin + 1e-6;
    const fitsRotated = outerY <= bed.widthMm - 2 * margin + 1e-6 && outerX <= bed.depthMm - 2 * margin + 1e-6;

    if (!fitsNormal && !fitsRotated) {
      oversized.push({ bin, width: outerX, depth: outerY });
      continue;
    }

    const qty = Math.max(1, Math.round(bin.quantity));
    for (let q = 0; q < qty; q++) {
      queue.push({ bin, instanceIndex: q, w: outerX, h: outerY });
    }
  }

  // Sort largest area / longest side first for optimal packing density
  queue.sort((a, b) => {
    const areaDiff = b.w * b.h - a.w * a.h;
    if (Math.abs(areaDiff) > 1e-3) return areaDiff;
    return Math.max(b.w, b.h) - Math.max(a.w, a.h);
  });

  const packers: MaxRectsPlate[] = [];

  for (const item of queue) {
    let placed = false;
    for (const p of packers) {
      if (p.tryPlace(item.bin, item.instanceIndex, item.w, item.h, gap, margin)) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      const nextPlate = new MaxRectsPlate(usableW, usableH);
      const ok = nextPlate.tryPlace(item.bin, item.instanceIndex, item.w, item.h, gap, margin);
      if (ok) {
        packers.push(nextPlate);
      }
    }
  }

  const bedArea = bed.widthMm * bed.depthMm;
  const plates: PackedPlate[] = packers.map((p, idx) => {
    const usedArea = p.items.reduce((acc, it) => acc + it.width * it.depth, 0);
    return {
      plateIndex: idx,
      bed,
      items: p.items,
      utilization: Math.min(1, usedArea / bedArea),
    };
  });

  return { plates, oversized };
}
