import { dbEpochMs } from "./sqlite-date";

// Aynı ifade, masaüstündeki indeks ve iki cihazın sorgularında birebir kullanılmalı.
// SQLite sayı ve metin olarak tutulan tarihleri aksi halde ayrı gruplarda sıralar.
export const FIYAT_ZAMANI = dbEpochMs("changedAt");

/** Bağlama sırası ürün kimliği, varsa alt zaman sınırı (ms) ve satır sayısı. */
export function fiyatGecmisiSql(donemli: boolean): string {
  return `SELECT id, productId, oldPrice, newPrice, changeSource, ${FIYAT_ZAMANI} AS changedMs, note
    FROM PriceHistory
    WHERE productId = ? AND ${FIYAT_ZAMANI} ${donemli ? ">= ?" : "IS NOT NULL"}
    ORDER BY ${FIYAT_ZAMANI} DESC, id DESC LIMIT ?`;
}
