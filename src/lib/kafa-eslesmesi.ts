import { prisma } from "@/lib/prisma";
import type { KafaHafizasi, PrinterSlot } from "@/core/printers/slot-assignment";

/**
 * SON KULLANILAN KAFA EŞLEŞMESİ (Snapmaker U1). Dosyadaki renkler çoğu zaman gerçek filamentle
 * tutmuyor (dilimleyicide rastgele renk); hangi rengin hangi kafadan basılacağını kullanıcı bilgisayarda
 * seçiyor. Telefon bu seçimi göremediği için renkleri dilimlendiği sırayla gönderiyordu → yanlış
 * filament riski. Artık bilgisayardan başlatılan baskının seçimi saklanır, telefon aynısını kullanır.
 */
const ANAHTAR = "printers.kafaEslesmeleri";
const TAVAN = 300;

const kayitAdi = (printerId: string, dosya: { id: string; contentMd5: string | null }) =>
  `${printerId}|${dosya.contentMd5 ?? dosya.id}`;

function coz(v: string | null | undefined): Record<string, KafaHafizasi> {
  try {
    const j = JSON.parse(v ?? "{}") as unknown;
    return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, KafaHafizasi>) : {};
  } catch {
    return {};
  }
}

const kafaImzasi = (s: Pick<PrinterSlot, "color" | "type">) => `${s.color.toUpperCase()}|${s.type.trim().toUpperCase()}`;

export async function kafaEslesmesiOku(printerId: string, dosya: { id: string; contentMd5: string | null }): Promise<KafaHafizasi | null> {
  try {
    const satir = await prisma.appSetting.findUnique({ where: { key: ANAHTAR } });
    const k = coz(satir?.value)[kayitAdi(printerId, dosya)];
    return k && Array.isArray(k.map) && k.kafalar && typeof k.kafalar === "object" ? k : null;
  } catch {
    return null;
  }
}

/** Baskı başladıktan sonra çağrılır; hata baskıyı etkilemez. */
export async function kafaEslesmesiYaz(
  printerId: string, dosya: { id: string; contentMd5: string | null }, map: number[], slots: readonly PrinterSlot[],
): Promise<void> {
  try {
    const kafalar: Record<number, string> = {};
    for (const kafa of map) {
      const s = kafa >= 0 ? slots.find((x) => x.slot === kafa) : undefined;
      if (s) kafalar[kafa] = kafaImzasi(s);
    }
    if (!Object.keys(kafalar).length) return;
    const ad = kayitAdi(printerId, dosya);
    const satir = await prisma.appSetting.findUnique({ where: { key: ANAHTAR } });
    const eski = coz(satir?.value);
    if (JSON.stringify(eski[ad]) === JSON.stringify({ map, kafalar })) return;
    delete eski[ad];
    const tumu = Object.entries({ ...eski, [ad]: { map, kafalar } });
    const deger = JSON.stringify(Object.fromEntries(tumu.slice(-TAVAN)));
    await prisma.appSetting.upsert({ where: { key: ANAHTAR }, create: { key: ANAHTAR, value: deger }, update: { value: deger } });
  } catch { /* bir sonraki baskıda yine yazılır */ }
}
