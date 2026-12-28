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

/** Bilgisayardan en son seçilen kafalar ve o sırada takılı filamentler. */
export interface KafaHafizasi { map: number[]; kafalar: Record<number, string> }

/** Bu mesafenin altındaki iki renk gözle aynı sayılır (siyah ↔ koyu gri, gri ↔ açık gri). */
const YAKIN_RENK = 110;

/**
 * Kullanıcının renk ekranını görmediği başlatma (telefon): hangi renk hangi kafadan basılacak?
 * 1) Bilgisayarda bu dosya için seçilen kafalar, filamentler değişmediyse. 2) Her renge açıkça uyan
 * ayrı bir kafa varsa o. Aksi hâlde null: tahminle basmaktansa başlatma reddedilir.
 */
export function guvenliKafaEslemesi(
  renkler: readonly { index: number; hex: string; type?: string }[],
  slots: readonly PrinterSlot[],
  hafiza: KafaHafizasi | null,
): number[] | null {
  if (!renkler.length) return null;
  const imza = (s: PrinterSlot) => `${s.color.toUpperCase()}|${s.type.trim().toUpperCase()}`;
  const kafa = (n: number | undefined) => slots.find((s) => s.slot === n && !s.empty);
  const dizi = (hedef: (index: number) => number) => {
    const map = Array.from({ length: Math.max(...renkler.map((r) => r.index)) + 1 }, () => -1);
    for (const r of renkler) map[r.index] = hedef(r.index);
    return map;
  };
  if (hafiza) {
    const gecerli = renkler.every((r) => {
      const s = kafa(hafiza.map[r.index]);
      return !!s && hafiza.kafalar[s.slot] === imza(s);
    });
    if (gecerli) return dizi((i) => hafiza.map[i]);
  }
  const tur = (t?: string) => (t ?? "").trim().toUpperCase().split(/[\s-]/)[0];
  const sec = (i: number, kullanilan: number[]): { toplam: number; secim: number[] } | null => {
    if (i === renkler.length) return { toplam: 0, secim: [] };
    let enIyi: { toplam: number; secim: number[] } | null = null;
    for (const s of slots) {
      if (s.empty || kullanilan.includes(s.slot)) continue;
      if (tur(renkler[i].type) && tur(s.type) && tur(renkler[i].type) !== tur(s.type)) continue;
      const d = colorDistance(renkler[i].hex, s.color);
      if (d > YAKIN_RENK) continue;
      const kalan = sec(i + 1, [...kullanilan, s.slot]);
      if (kalan && (!enIyi || kalan.toplam + d < enIyi.toplam)) enIyi = { toplam: kalan.toplam + d, secim: [s.slot, ...kalan.secim] };
    }
    return enIyi;
  };
  const uyan = renkler.length <= slots.length ? sec(0, []) : null;
  return uyan ? dizi((i) => uyan.secim[renkler.findIndex((r) => r.index === i)]) : null;
}
