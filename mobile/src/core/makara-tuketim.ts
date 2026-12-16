/** Stok kilidini ilk yazmayla al. İki ifadeyi aynı işlemde, bu sırayla çalıştır.
 * Kalanı aşan tüketimde yalnız gerçekten düşülen miktar geçmişe girer. */
export function makaraTuketimYazilari(
  id: string,
  grams: number,
  usageId: string,
  now: string,
  opts?: { productId?: string | null; productName?: string | null; note?: string | null }
) {
  if (!Number.isFinite(grams) || grams <= 0) throw new Error("Tüketim gramı pozitif olmalı.");
  return [
    {
      sql: `INSERT INTO FilamentUsage (id, spoolId, productId, productName, grams, note, createdAt)
            SELECT ?, id, ?, ?, MIN(remainingGrams, ?), ?, ?
            FROM FilamentSpool WHERE id = ? AND isActive = 1 AND remainingGrams > 0`,
      args: [usageId, opts?.productId ?? null, opts?.productName ?? null, grams, opts?.note ?? null, now, id],
    },
    {
      sql: `UPDATE FilamentSpool SET remainingGrams = MAX(0, remainingGrams - ?),
              openedAt = COALESCE(openedAt, ?), updatedAt = ?
            WHERE id = ? AND isActive = 1 AND remainingGrams > 0`,
      args: [grams, now, now, id],
    },
  ];
}
