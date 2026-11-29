import { BASEPLATE_PREVIEW_COLOR, GF, SPACER_PREVIEW_COLOR, computeOuterFootprint } from './constants';
import type {
  BaseplateTileSpec,
  BedPreset,
  BinConfig,
  PackResult,
  PackedPlate,
  PackedProjectPlate,
  PlacedPlateItem,
  PlacedProjectItem,
  ProjectPackResult,
  SpacerStripSpec,
} from './types';

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PlacedBox<T> {
  payload: T;
  x: number;
  y: number;
  width: number;
  depth: number;
  rotated: boolean;
}

class MaxRectsPlate<T> {
  private freeRects: Rect[];
  public items: Array<PlacedBox<T>> = [];

  constructor(usableW: number, usableH: number) {
    this.freeRects = [{ x: 0, y: 0, w: usableW, h: usableH }];
  }

  /**
   * Attempts to place a box of size (w, h) with spacing `gap` using Best Short Side Fit.
   */
  tryPlace(payload: T, w: number, h: number, gap: number, margin: number): boolean {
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
      if (Math.abs(w - h) > 1e-4 && fr.w + 1e-6 >= ph && fr.h + 1e-6 >= pw) {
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
      payload,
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
      if (used.x > fr.x + 1e-6) {
        next.push({ x: fr.x, y: fr.y, w: used.x - fr.x, h: fr.h });
      }
      if (used.x + used.w < fr.x + fr.w - 1e-6) {
        next.push({
          x: used.x + used.w,
          y: fr.y,
          w: fr.x + fr.w - (used.x + used.w),
          h: fr.h,
        });
      }
      if (used.y > fr.y + 1e-6) {
        next.push({ x: fr.x, y: fr.y, w: fr.w, h: used.y - fr.y });
      }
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
        const aInB =
          a.x >= b.x - 1e-6 &&
          a.y >= b.y - 1e-6 &&
          a.x + a.w <= b.x + b.w + 1e-6 &&
          a.y + a.h <= b.y + b.h + 1e-6;
        if (!aInB) continue;
        const bInA =
          b.x >= a.x - 1e-6 &&
          b.y >= a.y - 1e-6 &&
          b.x + b.w <= a.x + a.w + 1e-6 &&
          b.y + b.h <= a.y + a.h + 1e-6;
        // If two free rects are equal, keep the earlier index (i < j) and drop the duplicate
        if (bInA && i < j) continue;
        contained = true;
        break;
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

  queue.sort((a, b) => {
    const areaDiff = b.w * b.h - a.w * a.h;
    if (Math.abs(areaDiff) > 1e-3) return areaDiff;
    return Math.max(b.w, b.h) - Math.max(a.w, a.h);
  });

  const packers: Array<MaxRectsPlate<{ bin: BinConfig; instanceIndex: number }>> = [];

  for (const item of queue) {
    let placed = false;
    for (const p of packers) {
      if (p.tryPlace({ bin: item.bin, instanceIndex: item.instanceIndex }, item.w, item.h, gap, margin)) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      const nextPlate = new MaxRectsPlate<{ bin: BinConfig; instanceIndex: number }>(usableW, usableH);
      if (nextPlate.tryPlace({ bin: item.bin, instanceIndex: item.instanceIndex }, item.w, item.h, gap, margin)) {
        packers.push(nextPlate);
      }
    }
  }

  const bedArea = bed.widthMm * bed.depthMm;
  const plates: PackedPlate[] = packers.map((p, idx) => {
    const items: PlacedPlateItem[] = p.items.map((box) => ({
      bin: box.payload.bin,
      instanceIndex: box.payload.instanceIndex,
      x: box.x,
      y: box.y,
      width: box.width,
      depth: box.depth,
      rotated: box.rotated,
    }));
    const usedArea = items.reduce((acc, it) => acc + it.width * it.depth, 0);
    return {
      plateIndex: idx,
      bed,
      items,
      utilization: Math.min(1, usedArea / bedArea),
    };
  });

  return { plates, oversized };
}

/**
 * Packs all project printable parts (bins across both layers, plus optional baseplate tiles
 * and exact-fit drawer spacers) onto one or more slicer-ready print bed plates.
 */
export function packProjectPartsOntoPlates(
  bins: BinConfig[],
  bed: BedPreset,
  extras: {
    baseplateTiles?: BaseplateTileSpec[];
    spacers?: SpacerStripSpec[];
  } = {},
): ProjectPackResult {
  const margin = GF.PACK_MARGIN;
  const gap = GF.PACK_GAP;
  const maxW = bed.widthMm - 2 * margin;
  const maxD = bed.depthMm - 2 * margin;
  const usableW = maxW + gap;
  const usableH = maxD + gap;

  type Payload = Omit<PlacedProjectItem, 'x' | 'y' | 'width' | 'depth' | 'rotated'>;
  interface QueueEntry {
    payload: Payload;
    w: number;
    h: number;
  }

  const queue: QueueEntry[] = [];
  const oversized: ProjectPackResult['oversized'] = [];

  const enqueue = (payload: Payload, w: number, h: number) => {
    const fitsNormal = w <= maxW + 1e-6 && h <= maxD + 1e-6;
    const fitsRotated = h <= maxW + 1e-6 && w <= maxD + 1e-6;
    if (!fitsNormal && !fitsRotated) {
      oversized.push({ kind: payload.kind, label: payload.label, width: w, depth: h });
      return;
    }
    queue.push({ payload, w, h });
  };

  for (const bin of bins) {
    const { outerX, outerY } = computeOuterFootprint(bin.gridX, bin.gridY);
    const fitsNormal = outerX <= maxW + 1e-6 && outerY <= maxD + 1e-6;
    const fitsRotated = outerY <= maxW + 1e-6 && outerX <= maxD + 1e-6;
    const binLabel = bin.labelText.trim() ? `${bin.labelText.trim()} (${bin.name})` : bin.name;
    if (!fitsNormal && !fitsRotated) {
      oversized.push({ kind: 'bin', label: binLabel, width: outerX, depth: outerY });
      continue;
    }
    const qty = Math.max(1, Math.round(bin.quantity));
    for (let q = 0; q < qty; q++) {
      enqueue(
        {
          kind: 'bin',
          id: `${bin.id}-q${q}`,
          label: binLabel,
          color: bin.color,
          instanceIndex: q,
          bin,
        },
        outerX,
        outerY,
      );
    }
  }

  for (const tile of extras.baseplateTiles ?? []) {
    enqueue(
      {
        kind: 'baseplate',
        id: tile.id,
        label: tile.label,
        color: BASEPLATE_PREVIEW_COLOR,
        instanceIndex: 0,
        tile,
      },
      tile.widthMm,
      tile.depthMm,
    );
  }

  for (const spacer of extras.spacers ?? []) {
    enqueue(
      {
        kind: 'spacer',
        id: spacer.id,
        label: spacer.label,
        color: SPACER_PREVIEW_COLOR,
        instanceIndex: 0,
        spacer,
      },
      spacer.widthMm,
      spacer.depthMm,
    );
  }

  queue.sort((a, b) => {
    const areaDiff = b.w * b.h - a.w * a.h;
    if (Math.abs(areaDiff) > 1e-3) return areaDiff;
    return Math.max(b.w, b.h) - Math.max(a.w, a.h);
  });

  const packers: Array<MaxRectsPlate<Payload>> = [];
  for (const entry of queue) {
    let placed = false;
    for (const p of packers) {
      if (p.tryPlace(entry.payload, entry.w, entry.h, gap, margin)) {
        placed = true;
        break;
      }
    }
    if (!placed) {
      const next = new MaxRectsPlate<Payload>(usableW, usableH);
      if (next.tryPlace(entry.payload, entry.w, entry.h, gap, margin)) {
        packers.push(next);
      }
    }
  }

  const bedArea = bed.widthMm * bed.depthMm;
  const plates: PackedProjectPlate[] = packers.map((p, idx) => {
    const items: PlacedProjectItem[] = p.items.map((box) => ({
      ...box.payload,
      x: box.x,
      y: box.y,
      width: box.width,
      depth: box.depth,
      rotated: box.rotated,
    }));
    const usedArea = items.reduce((acc, it) => acc + it.width * it.depth, 0);
    return {
      plateIndex: idx,
      bed,
      items,
      utilization: Math.min(1, usedArea / bedArea),
    };
  });

  return { plates, oversized };
}
