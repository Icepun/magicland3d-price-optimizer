import { toDbDate } from "@core/sqlite-date";
import { fiyatGecmisiSql } from "@core/price-history";
import { takmaAdYaz } from "@core/product-alias";
import { ayniStokIstegi, stokYazma, type StokKaydi } from "@core/stock-sync";
import { query, execute, writeBatch } from "@/lib/turso";

export interface ProductRow {
  id: string;
  name: string;
  sku: string;
  barcode: string;
  categoryName: string;
  currentSalePrice: number;
  stock: number;
  imageUrl: string | null;
}

/** Aktif + gizlenmemiş ürünler (masaüstü /api/products ile aynı filtre). */
export async function getProducts(): Promise<ProductRow[]> {
  return query<ProductRow>(
    `SELECT id, name, sku, barcode, categoryName, currentSalePrice, stock, imageUrl
       FROM Product
      WHERE isActive = 1 AND hidden = 0
      ORDER BY name COLLATE NOCASE ASC`
  );
}

/** Tek ürünün stoğunu atomik olarak değiştir ve veritabanındaki son değeri döndür. */
export async function adjustProductStock(id: string, delta: number): Promise<number> {
  const operationId = "mobil-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  const istek = { stockDelta: delta };
  const ifadeler = stokYazma(id, operationId, istek);
  const uygula = () => writeBatch([...ifadeler]);
  const sonuc = await uygula().catch(async (e: unknown) => {
    // Eski masaüstüyle uyumluluk. Yalnız tablo kesin olarak yoksa eski atomik yazmayı kullan.
    if (e instanceof Error && /no such table: (?:main\.)?StockOperation\b/i.test(e.message)) {
      return null;
    }
    // Yanıtı kaybolan işlem aynı kimlikle en fazla bir kez daha denenir.
    return uygula();
  });
  if (sonuc === null) {
    const { rows } = await execute<{ stock: number }>(
      `UPDATE Product SET stock = MAX(0, COALESCE(stock, 0) + ?), updatedAt = ? WHERE id = ? RETURNING stock`,
      [delta, toDbDate(new Date()), id],
    );
    if (!rows[0]) throw new Error("Ürün bulunamadı.");
    return rows[0].stock;
  }
  const satir = sonuc[3].rows[0] as unknown as StokKaydi | undefined;
  if (!satir || !ayniStokIstegi(satir, istek)) throw new Error("Stok değişikliği doğrulanamadı.");
  return Number(satir.stock);
}

/** Açılan formun gördüğü adı karşılaştır. Başka cihaz değiştirdiyse o değeri döndür. */
export async function setProductAlias(id: string, alias: string, expectedAlias: string | null) {
  const hedef = alias.trim() || null;
  const [, sonuc] = await writeBatch(takmaAdYaz(id, hedef, expectedAlias));
  const satir = sonuc.rows[0];
  if (!satir) throw new Error("Ürün bulunamadı.");
  const guncel = typeof satir.alias === "string" ? satir.alias || null : null;
  return { alias: guncel, cakisma: guncel !== hedef };
}

export interface PriceChange {
  id: string;
  oldPrice: number;
  newPrice: number;
  changeSource: string;
  changedAt: number | string;
  note: string | null;
}

/** Bir ürünün fiyat değişiklik geçmişi (son 20). */
export async function getPriceHistory(productId: string): Promise<PriceChange[]> {
  const rows = await query<Omit<PriceChange, "changedAt"> & { changedMs: number }>(
    fiyatGecmisiSql(false), [productId, 20]
  );
  return rows.map(({ changedMs, ...row }) => ({ ...row, changedAt: changedMs }));
}

/** Özet sayımlar (Dashboard kartları için). */
export async function getProductCounts(): Promise<{
  total: number;
  outOfStock: number;
}> {
  const [row] = await query<{ total: number; outOfStock: number }>(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN stock <= 0 THEN 1 ELSE 0 END) AS outOfStock
       FROM Product WHERE isActive = 1 AND hidden = 0`
  );
  return { total: row?.total ?? 0, outOfStock: row?.outOfStock ?? 0 };
}
