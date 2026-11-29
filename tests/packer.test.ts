import { describe, expect, it } from 'vitest';
import { BED_PRESETS, createDefaultBin } from '../src/core/constants';
import { packBinsOntoPlates, packProjectPartsOntoPlates } from '../src/core/platePacker';

describe('Print Bed Plate Packer', () => {
  it('packs multiple bins within bed bounds with zero overlaps', () => {
    const bins = [
      createDefaultBin({ id: 'a', gridX: 2, gridY: 2, quantity: 3 }),
      createDefaultBin({ id: 'b', gridX: 4, gridY: 1, quantity: 2 }),
      createDefaultBin({ id: 'c', gridX: 1, gridY: 1, quantity: 4 }),
    ];

    const res = packBinsOntoPlates(bins, BED_PRESETS.medium); // 256 x 256
    expect(res.oversized).toHaveLength(0);
    expect(res.plates.length).toBeGreaterThanOrEqual(1);

    let totalPlaced = 0;
    for (const plate of res.plates) {
      totalPlaced += plate.items.length;
      for (let i = 0; i < plate.items.length; i++) {
        const a = plate.items[i];
        expect(a.x).toBeGreaterThanOrEqual(0);
        expect(a.y).toBeGreaterThanOrEqual(0);
        expect(a.x + a.width).toBeLessThanOrEqual(256 + 1e-4);
        expect(a.y + a.depth).toBeLessThanOrEqual(256 + 1e-4);

        for (let j = i + 1; j < plate.items.length; j++) {
          const b = plate.items[j];
          const separated =
            a.x + a.width <= b.x + 1e-4 ||
            b.x + b.width <= a.x + 1e-4 ||
            a.y + a.depth <= b.y + 1e-4 ||
            b.y + b.depth <= a.y + 1e-4;
          expect(separated).toBe(true);
        }
      }
    }
    expect(totalPlaced).toBe(3 + 2 + 4);
  });

  it('flags oversized bins on Small 180x180 bed while fitting them on Medium 256x256 and deduplicates repeated quantities', () => {
    const bigBin = createDefaultBin({ id: 'big', gridX: 5, gridY: 2, quantity: 4 }); // 209.5 x 83.5 mm

    const smallRes = packBinsOntoPlates([bigBin], BED_PRESETS.small);
    expect(smallRes.oversized).toHaveLength(1);
    expect(smallRes.plates).toHaveLength(0);

    const projSmallRes = packProjectPartsOntoPlates([bigBin], BED_PRESETS.small);
    expect(projSmallRes.oversized).toHaveLength(1);

    const medRes = packBinsOntoPlates([bigBin], BED_PRESETS.medium);
    expect(medRes.oversized).toHaveLength(0);
    expect(medRes.plates.length).toBeGreaterThanOrEqual(1);
  });

  it('packs identical-dimension bins tightly without dropping equal free rectangles', () => {
    // 16 identical 1x1 bins (41.5x41.5 mm) fit comfortably on a single 256x256 Medium bed!
    const bins = [createDefaultBin({ id: 'unit', gridX: 1, gridY: 1, quantity: 16 })];
    const res = packProjectPartsOntoPlates(bins, BED_PRESETS.medium);
    expect(res.oversized).toHaveLength(0);
    expect(res.plates).toHaveLength(1);
    expect(res.plates[0].items).toHaveLength(16);
  });

  it('verifies all four standard bed preset dimensions', () => {
    expect(BED_PRESETS.small).toMatchObject({ widthMm: 180, depthMm: 180 });
    expect(BED_PRESETS.standard).toMatchObject({ widthMm: 220, depthMm: 220 });
    expect(BED_PRESETS.medium).toMatchObject({ widthMm: 256, depthMm: 256 });
    expect(BED_PRESETS.large).toMatchObject({ widthMm: 300, depthMm: 300 });
  });
});
