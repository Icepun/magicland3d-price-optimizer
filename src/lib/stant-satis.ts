import { z } from "zod";
import { remotePrisma } from "@/lib/prisma";
import { toDbDate } from "@/lib/sqlite-date";
import { hazirlikPaketlemeMaliyeti, hazirlikPaketlemeOku } from "@/core/ozel-hazirlik";
import { parsePackagingSettings } from "@/core/packaging";
import { STANT_AZAMI_ADET, STANT_AZAMI_FIYAT, type StantDurumu, type StantSatisi } from "@/core/stant-satis";
import { vatRateOf } from "@/core/vat";
import type { StantSatis } from "@/generated/prisma/client";
import { HazirlikHatasi, kalemleriCoz } from "@/lib/ozel-hazirlik";

/**
 * Stant satışı — sunucu tarafı. Kurallar `src/core/stant-satis.ts`'te. Satışın maliyeti burada, satış
 * yazılırken çözülür (cihazın gönderdiği maliyete güvenilmez); fiyat müşterinin gördüğü fiyattır.
 * Her uç tekrar çağrılabilir: bağlantı kopunca cihaz aynı işlemi yeniden gönderir.
 */

const odeme = z.enum(["nakit", "kart"]);
const fiyat = z.number().finite().min(0).max(STANT_AZAMI_FIYAT);
const kimlik = z.string().min(8).max(64).regex(/^[\w-]+$/);

export const SatisEkleSchema = z.object({
  id: kimlik,
  kalemId: z.string().min(1).max(200),
  odeme,
  birimFiyat: fiyat,
  satisAniMs: z.number().finite().positive(),
});
export const SatisDuzenleSchema = z.object({ odeme, birimFiyat: fiyat }).partial();
export const StokSchema = z.object({ kalan: z.number().int().min(0).max(STANT_AZAMI_ADET) });

function satisYaniti(satir: StantSatis): StantSatisi {
  const { listeId, ...s } = satir;
  void listeId;
  return { ...s, odeme: s.odeme === "kart" ? "kart" : "nakit" };
}

export async function stantDurumu(listeId: string): Promise<StantDurumu> {
  const kalemler = await remotePrisma.hazirlikKalemi.findMany({
    where: { listeId },
    select: { id: true, hazirAdet: true },
  });
  const satislar = await remotePrisma.stantSatis.findMany({
    where: { listeId },
    orderBy: [{ satisAniMs: "desc" }, { id: "desc" }],
  });
  return {
    satislar: satislar.map(satisYaniti),
    getirilen: Object.fromEntries(kalemler.map((k) => [k.id, k.hazirAdet])),
  };
}

export async function satisEkle(listeId: string, g: z.infer<typeof SatisEkleSchema>): Promise<StantSatisi> {
  const kalem = await remotePrisma.hazirlikKalemi.findFirst({ where: { id: g.kalemId, listeId } });
  const liste = await remotePrisma.hazirlikListesi.findUnique({ where: { id: listeId } });
  if (!kalem || !liste) throw new HazirlikHatasi("Bu ürün artık listede değil.", 404);
  const { yanit: [cozulen], ayarlar } = await kalemleriCoz([kalem]);
  const paketleme = hazirlikPaketlemeMaliyeti(
    hazirlikPaketlemeOku(liste.paketlemeJson),
    parsePackagingSettings(ayarlar)
  );
  // Aynı kimlik ikinci kez gelirse (yanıtı kaybolmuş istek) yeni satır açılmaz.
  await remotePrisma.$executeRawUnsafe(
    `INSERT INTO "StantSatis" ("id","listeId","kalemId","ad","adet","birimFiyat","odeme","satisAniMs",
       "uretimMaliyeti","filamentMaliyeti","paketlemeMaliyeti","maliyetBiliniyor","kdvOrani","posOrani")
     VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?,?) ON CONFLICT("id") DO NOTHING`,
    g.id, listeId, g.kalemId, cozulen.ad, g.birimFiyat, g.odeme, Math.min(g.satisAniMs, Date.now()),
    cozulen.uretimMaliyeti, cozulen.filamentMaliyeti, paketleme.toplam, cozulen.maliyetBiliniyor ? 1 : 0,
    vatRateOf(ayarlar), liste.posOrani
  );
  const satir = await remotePrisma.stantSatis.findUnique({ where: { id: g.id } });
  if (!satir || satir.listeId !== listeId) throw new HazirlikHatasi("Satış kaydedilemedi.", 409);
  return satisYaniti(satir);
}

/** Satış başka cihazda geri alınmış olabilir → bulunamaması hata değildir. */
export async function satisDuzenle(id: string, g: z.infer<typeof SatisDuzenleSchema>) {
  await remotePrisma.stantSatis.updateMany({ where: { id }, data: g });
}

export async function satisSil(id: string) {
  await remotePrisma.stantSatis.deleteMany({ where: { id } });
}

/** Stantta KALAN adedi elle gir: getirilen = kalan + satılan (tek ifadede, araya giren satış kaybolmaz). */
export async function stantStokYaz(kalemId: string, kalan: number) {
  const n = await remotePrisma.$executeRawUnsafe(
    `UPDATE "HazirlikKalemi" SET "hazirAdet" = ? +
       (SELECT COALESCE(SUM("adet"), 0) FROM "StantSatis" WHERE "kalemId" = "HazirlikKalemi"."id"),
       "updatedAt" = ? WHERE "id" = ?`,
    kalan, toDbDate(new Date()), kalemId
  );
  if (!n) throw new HazirlikHatasi("Bu ürün artık listede değil.", 404);
}
