import { execute, query } from "@/lib/turso";
import { toplamFilamentGrami } from "@core/filament-karisimi";
import { hazirlikSiraYaz, type HazirlikIs } from "@core/hazirlik-plan";
import { toDbDate } from "@core/sqlite-date";
import { VARSAYILAN_HAZIRLIK_PAKETLEME, VARSAYILAN_POS_ORANI } from "@core/ozel-hazirlik";

export interface StantKalemi extends HazirlikIs {
  productId: string | null;
  imageUrl: string | null;
  fiyat: number | null;
  stok: number | null;
}
type Satir = Omit<StantKalemi, "gram"> & {
  filamentWeight: number | null;
  ekFilamentlerJson: string | null;
};
const yeniId = () => "c" + Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2, 6);

export const stantListeleri = () => query<{ id: string; ad: string }>(
  'SELECT id, ad FROM HazirlikListesi ORDER BY createdAt DESC, id'
);

export async function stantKalemleri(listeId: string): Promise<StantKalemi[]> {
  const satirlar = await query<Satir>(
    `SELECT k.id, k.productId, k.gerekenAdet, k.hazirAdet,
       COALESCE(p.name || CASE WHEN COALESCE(p.variantLabel,'') = '' THEN '' ELSE ' · ' || p.variantLabel END, k.ad) ad,
       p.stock stok, COALESCE(k.satisFiyati, p.currentSalePrice) fiyat,
       CASE WHEN k.productId IS NULL THEN k.printTimeHours ELSE c.printTimeHours END saat,
       CASE WHEN k.productId IS NULL THEN k.filamentWeight ELSE c.filamentWeight END filamentWeight,
       c.ekFilamentlerJson, COALESCE(p.imageUrl, k.imageUrl) imageUrl
     FROM HazirlikKalemi k LEFT JOIN Product p ON p.id=k.productId
     LEFT JOIN ProductCost c ON c.productId=p.id
     WHERE k.listeId=? ORDER BY k.sira, k.createdAt, k.id`, [listeId]
  );
  return satirlar.map(({ filamentWeight, ekFilamentlerJson, ...k }) => ({
    ...k, gram: toplamFilamentGrami({ filamentWeight, ekFilamentlerJson }) || null,
  }));
}

function adetKontrol(...adetler: number[]) {
  if (!adetler.every(n => Number.isInteger(n) && n >= 0 && n <= 100_000)) {
    throw new Error("Adet 0 ile 100.000 arasında bir tam sayı olmalı.");
  }
}

export async function stantAdetKaydet(listeId: string, once: StantKalemi, gereken: number, hazir: number) {
  adetKontrol(gereken, hazir);
  const r = await execute(
    `UPDATE HazirlikKalemi SET gerekenAdet=?, hazirAdet=?, updatedAt=?
     WHERE listeId=? AND id=? AND gerekenAdet=? AND hazirAdet=?`,
    [gereken, hazir, toDbDate(new Date()), listeId, once.id, once.gerekenAdet, once.hazirAdet]
  );
  if (r.rowsAffected !== 1) throw new Error("Ürün veya adetler değişti. Güncel listeyi kontrol et.");
}

export async function stantSiraKaydet(listeId: string, eski: string[], yeni: string[]) {
  const { sql, args } = hazirlikSiraYaz(listeId, eski, yeni);
  const r = await execute(sql, args);
  if (r.rowsAffected !== eski.length) throw new Error("Sıra başka bir cihazda değişti. Listeyi yenile.");
}

export async function stantOlustur(ad: string) {
  if (!ad.trim() || ad.trim().length > 120) throw new Error("1–120 karakterlik bir ad gir.");
  const id = yeniId();
  const now = toDbDate(new Date());
  await execute(`INSERT INTO HazirlikListesi (id, ad, posOrani, paketlemeJson, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?)`, [id, ad.trim(), VARSAYILAN_POS_ORANI, JSON.stringify(VARSAYILAN_HAZIRLIK_PAKETLEME),
    now, now]);
  return id;
}

export async function stantUrunEkle(listeId: string, urun: string, adet: number) {
  adetKontrol(adet);
  const now = toDbDate(new Date());
  const sonuc = await execute(
    `INSERT INTO HazirlikKalemi (id, listeId, productId, ad, gerekenAdet, hazirAdet, sira, createdAt, updatedAt)
     SELECT ?, l.id, p.id, p.name, ?, 0,
       (SELECT COALESCE(MAX(sira),0)+1 FROM HazirlikKalemi WHERE listeId=l.id), ?, ?
     FROM HazirlikListesi l JOIN Product p ON p.id=? WHERE l.id=?
       AND NOT EXISTS (SELECT 1 FROM HazirlikKalemi WHERE listeId=l.id AND productId=p.id)`,
    [yeniId(), adet, now, now, urun, listeId]
  );
  if (!sonuc.rowsAffected) throw new Error("Ürün zaten listede veya liste değişti.");
}
