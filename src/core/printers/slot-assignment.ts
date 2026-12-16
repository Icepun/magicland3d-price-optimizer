export interface PrinterSlot {
  slot: number; color: string; type: string; empty?: boolean;
  amsId?: number; yuva?: number;
}

type Color = { index: number; hex: string };

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/** Gözle uyumlu ağırlıklı renk mesafesi (düşük = benzer). */
function colorDistance(a: string, b: string): number {
  const ra = hexToRgb(a), rb = hexToRgb(b);
  if (!ra || !rb) return Number.MAX_SAFE_INTEGER;
  const rmean = (ra[0] + rb[0]) / 2;
  const dr = ra[0] - rb[0], dg = ra[1] - rb[1], db = ra[2] - rb[2];
  return Math.sqrt((2 + rmean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rmean) / 256) * db * db);
}
function nearestSlotId(hex: string, slots: PrinterSlot[]): number | null {
  const usable = slots.filter((s) => !s.empty && hexToRgb(s.color));
  if (!usable.length) return null;
  let best = usable[0], bestD = colorDistance(hex, usable[0].color);
  for (const s of usable) { const d = colorDistance(hex, s.color); if (d < bestD) { bestD = d; best = s; } }
  return best.slot;
}

// Kalan gram her raporda değişebilir. Onayı yalnız fiziksel yuva veya filament değişince düşür.
export function slotChoice(slot: PrinterSlot) {
  return {
    slot: slot.slot,
    signature: JSON.stringify([slot.amsId, slot.yuva, slot.color.toUpperCase(), slot.type, !!slot.empty]),
  };
}

export type SlotChoices = Partial<Record<number, ReturnType<typeof slotChoice>>>;

/** Otomatik satırlar güncel raporu izler. Elle seçilenler başka bir makaraya kendiliğinden geçmez. */
export function assignSlots(
  colors: Color[], slots: PrinterSlot[], manual: SlotChoices,
  bambu: boolean, fileColors: boolean, manualOnly = false,
) {
  const loaded = slots.filter(s => !s.empty);
  return colors.map((color, i) => {
    const choice = manual[color.index];
    if (choice) {
      const current = slots.find(s => s.slot === choice.slot);
      return { slot: choice.slot, changed: !current || slotChoice(current).signature !== choice.signature };
    }
    // U1 renk benzerliğine göre kafa değiştirmemeli. T indeksi dilimleyicinin seçtiği kafadır.
    if (!bambu) return { slot: color.index, changed: false };
    if (manualOnly || !loaded.length) return { slot: -1, changed: false };
    const nearest = fileColors ? nearestSlotId(color.hex, loaded) : null;
    return { slot: nearest ?? loaded[i % loaded.length].slot, changed: false };
  });
}
