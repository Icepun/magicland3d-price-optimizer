import { dbEpochMs, nowDbDateSql } from "./sqlite-date";

export type Stok = { id: string; stock: number };
export type StokImleci = { ms: number; id: string };
export type StokSayfasi = { now: number; items: Stok[]; next: StokImleci | null };
export type StokSatiri = { id: string; stock: number | bigint; ms: number | bigint };
const SAYFA = 1000;
export const STOK_ZAMANI = dbEpochMs("updatedAt");

/** Tarih biçimi karışık olabilir. Aynı milisaniyedeki ürünleri kimliğe göre ayır.
 * Bir fazla satır, son sayfa tam doluyken boş bir ağ isteğini önler. */
export function stokSorgusu(since: number, until: number, after?: StokImleci) {
  return {
    sql: `SELECT id, stock, ${STOK_ZAMANI} AS ms FROM Product
          WHERE ${STOK_ZAMANI} BETWEEN ? AND ?
          ${after ? `AND (${STOK_ZAMANI}, id) > (?, ?)` : ""}
          ORDER BY ${STOK_ZAMANI}, id LIMIT ${SAYFA + 1}`,
    args: after ? [after.ms, until, after.ms, after.id] : [since, until],
  };
}

export function stokSayfasi(rows: StokSatiri[], now: number): StokSayfasi {
  const son = rows[SAYFA - 1];
  return {
    now,
    items: rows.slice(0, SAYFA).map(r => ({ id: r.id, stock: Number(r.stock) })),
    next: rows.length > SAYFA ? { id: son.id, ms: Number(son.ms) } : null,
  };
}

/** Yarım bir turda çağıran ne stoğu ne de son okuma anını değiştirir. */
export async function stoklariTopla(oku: (after?: StokImleci, until?: number) => Promise<StokSayfasi>) {
  const urunler = new Map<string, Stok>();
  let until: number | undefined;
  let after: StokImleci | undefined;
  for (;;) {
    const { now, items, next } = await oku(after, until);
    if (!Number.isSafeInteger(now) || now <= 0 || (until !== undefined && until !== now) || !Array.isArray(items)) {
      throw new Error("Stok sayfası eksik.");
    }
    until = now;
    for (const s of items) {
      if (!s?.id || !Number.isSafeInteger(s.stock)) throw new Error("Geçersiz stok satırı.");
      urunler.set(s.id, s);
    }
    if (next === null) return { now, items: Array.from(urunler.values()) };
    if (!next?.id || !Number.isSafeInteger(next.ms) || next.ms > now ||
      next.id !== items.at(-1)?.id || (after && (after.ms > next.ms || (after.ms === next.ms && after.id >= next.id)))) {
      throw new Error("Stok sayfası ilerlemedi.");
    }
    after = next;
  }
}

export type StokIstegi = { stockDelta: number } | { stock: number; expectedStock?: number };

/** Eski istemci yalnız "set" yazar. Yeni istemcinin karşılaştırdığı adet de işlem kimliğine
 * bağlı kalır. Reddedilmiş işlem aynı kimlikle sonradan başarıya dönüşemez. */
function islemTuru(istek: StokIstegi): string {
  if ("stockDelta" in istek) return "delta";
  return istek.expectedStock === undefined ? "set" : "set:" + istek.expectedStock;
}

export function stokCakisti(kayit: StokKaydi): boolean {
  return kayit.kind?.startsWith("conflict:") === true;
}
export type StokKaydi = { stock: number | bigint; kind: string | null; amount: number | bigint | null };

export function stokSonucu(id: string, operationId: string) {
  return {
    sql: `SELECT p.stock, o.kind, o.amount FROM Product p
          LEFT JOIN StockOperation o ON o.id = ? AND o.productId = p.id
            AND (o.applied = 1 OR o.kind LIKE 'conflict:%')
          WHERE p.id = ?`,
    args: [operationId, id],
  };
}

/** Dört ifade AYNI yazma işleminde yürütülmeli. İşlem kimliği tekil. Bir daha geldiğinde
 * stok değişmez, arada başka cihazın değiştirmiş olabileceği güncel değer okunur. */
export function stokYazma(id: string, operationId: string, istek: StokIstegi) {
  const fark = "stockDelta" in istek;
  const miktar = fark ? istek.stockDelta : istek.stock;
  const tur = islemTuru(istek);
  const beklenen = fark ? null : istek.expectedStock ?? null;
  return [
    {
      sql: `INSERT INTO StockOperation (id, productId, kind, amount, createdAtMs)
            SELECT ?, id, CASE WHEN ? IS NULL OR COALESCE(stock, 0) = ? THEN ? ELSE ? END,
                   ?, ${nowDbDateSql("epoch-ms")} FROM Product WHERE id = ?
            ON CONFLICT(id) DO NOTHING`,
      args: [operationId, beklenen, beklenen, tur, "conflict:" + tur, miktar, id],
    },
    {
      sql: `UPDATE Product SET stock = ${fark ? "MAX(0, COALESCE(stock, 0) + ?)" : "?"}, updatedAt = ${nowDbDateSql()}
            WHERE id = ? AND EXISTS (SELECT 1 FROM StockOperation
              WHERE id = ? AND applied = 0 AND productId = ? AND kind = ? AND amount = ?)`,
      args: [miktar, id, operationId, id, tur, miktar],
    },
    {
      sql: "UPDATE StockOperation SET applied = 1 WHERE id = ? AND applied = 0 AND productId = ? AND kind = ? AND amount = ?",
      args: [operationId, id, tur, miktar],
    },
    stokSonucu(id, operationId),
  ];
}

export function ayniStokIstegi(kayit: StokKaydi, istek: StokIstegi) {
  return kayit.kind === islemTuru(istek) &&
    Number(kayit.amount) === ("stockDelta" in istek ? istek.stockDelta : istek.stock);
}
