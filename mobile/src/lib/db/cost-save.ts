import { ekFilamentleriYaz, type EkFilament } from "@core/filament-karisimi";
import { execute, query, writeBatch } from "@/lib/turso";
import { maliyetAlanlari, type MaliyetDurumu } from "@core/cost-snapshot";

export interface FilamentType {
  id: string;
  name: string;
  costPerGram: number;
}

export async function getFilamentTypes(): Promise<FilamentType[]> {
  return query<FilamentType>(
    `SELECT id, name, costPerGram FROM FilamentType WHERE isActive = 1 ORDER BY name ASC`
  );
}

function newId(): string {
  return (
    "c" +
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 10) +
    Math.random().toString(36).slice(2, 6)
  );
}

export interface CostInput {
  mode?: "detailed" | "manual"; // varsayılan detailed
  manualCost?: number | null; // manuel modda tek toplam maliyet
  filamentTypeId: string | null;
  filamentWeight: number;
  printTimeHours: number;
  wasteRate: number; // kesir (0.05 = %5)
  packagingOptionId: string | null;
  nylonLevel: "none" | "low" | "medium" | "high";
  tapeUsed: boolean;
  /** Çoklu filament — ana filamente EK türler. Verilmezse kayıttaki ekler KORUNUR. */
  ekFilamentler?: EkFilament[];
}

/** ProductCost upsert (detailed VEYA manual mod) — masaüstü PATCH /api/products/[id] cost ile aynı alanlar. */
export async function saveProductCost(productId: string, c: CostInput): Promise<void> {
  const now = new Date().toISOString();
  const mode = c.mode ?? "detailed";
  await execute(
    `INSERT INTO ProductCost
       (id, productId, costMode, manualCost, filamentTypeId, filamentWeight, printTimeHours,
        wasteRate, packagingOptionId, nylonLevel, tapeUsed, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(productId) DO UPDATE SET
       costMode      = excluded.costMode,
       manualCost    = excluded.manualCost,
       filamentTypeId = excluded.filamentTypeId,
       filamentWeight = excluded.filamentWeight,
       printTimeHours = excluded.printTimeHours,
       wasteRate      = excluded.wasteRate,
       packagingOptionId = excluded.packagingOptionId,
       nylonLevel     = excluded.nylonLevel,
       tapeUsed       = excluded.tapeUsed,
       totalCost      = NULL,
       updatedAt      = excluded.updatedAt`,
    [
      newId(),
      productId,
      mode,
      c.manualCost ?? null,
      c.filamentTypeId,
      c.filamentWeight,
      c.printTimeHours,
      c.wasteRate,
      c.packagingOptionId,
      c.nylonLevel,
      c.tapeUsed ? 1 : 0,
      now,
    ]
  );
}

/** Ürün desi'sini güncelle (Trendyol kargo hesabı için). */
export async function setProductDesi(productId: string, desi: number | null): Promise<void> {
  await execute(`UPDATE Product SET desi = ?, updatedAt = ? WHERE id = ?`, [
    desi,
    new Date().toISOString(),
    productId,
  ]);
}

export class MaliyetCakismasi extends Error {
  constructor() { super("Maliyet, desi veya varyant grubu değişti. Güncel bilgileri kontrol edin."); }
}

/** Tek yazma işleminde önce tüm üyeler doğrulanır. Yalnız kaynak ürünün desisi yazılır.
 * SQLite changes() bir önceki UPDATE'in sonucudur. Koşul tutmazsa hiçbir maliyet yazılmaz. */
export async function saveProductCostBatch(
  productId: string,
  c: CostInput,
  desi: number | null,
  alsoProductIds: string[],
  expected: MaliyetDurumu[],
): Promise<MaliyetDurumu[]> {
  const ids = new Set([productId, ...alsoProductIds]);
  if (expected.length !== ids.size || expected.some(e => !ids.delete(e.id)) || !expected.length) {
    throw new MaliyetCakismasi();
  }
  const now = new Date().toISOString();
  const mode = c.mode ?? "detailed";
  const grup = alsoProductIds.length > 0;
  const yaz = async (ekKolonu: boolean) => {
    const ekYaz = ekKolonu && c.ekFilamentler !== undefined;
    const alanlar = Object.keys(maliyetAlanlari).filter(k => ekKolonu || k !== "ekFilamentlerJson");
    const ayni = alanlar.map(k => `pc."${k}" IS json_extract(e.value, '$.cost.${k}')`).join(" AND ");
    const kosul = grup ? `AND variantGroupId IS NOT NULL
      AND (SELECT COUNT(*) FROM Product m WHERE m.variantGroupId = Product.variantGroupId) = ?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) e JOIN Product m ON m.id = json_extract(e.value, '$.id')
                      WHERE m.variantGroupId IS NOT Product.variantGroupId)` : "";
    const json = JSON.stringify(expected);
    const kayitlar = expected.map(e => ({ pid: e.id, id: newId() }));
    const [kontrol] = await writeBatch([{
      sql: `UPDATE Product SET desi = ?, updatedAt = ? WHERE id = ? AND desi IS ?
        ${kosul}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(?) e
          LEFT JOIN Product p ON p.id = json_extract(e.value, '$.id')
          LEFT JOIN ProductCost pc ON pc.productId = p.id
          WHERE p.id IS NULL OR (pc.productId IS NULL) <> (json_type(e.value, '$.cost') = 'null')
            OR (pc.productId IS NOT NULL AND NOT (${ayni}))
        ) RETURNING id`,
      args: [desi, now, productId, expected.find(e => e.id === productId)!.desi,
        ...(grup ? [expected.length, json] : []), json],
    }, {
      sql: `INSERT INTO ProductCost
            (id, productId, costMode, manualCost, filamentTypeId, filamentWeight, printTimeHours,
             wasteRate, packagingOptionId, nylonLevel, tapeUsed, updatedAt${ekYaz ? ", ekFilamentlerJson" : ""})
          SELECT json_extract(value, '$.id'), json_extract(value, '$.pid'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${ekYaz ? ", ?" : ""}
            FROM json_each(?) WHERE changes() = 1
          ON CONFLICT(productId) DO UPDATE SET
            costMode      = excluded.costMode,
            manualCost    = excluded.manualCost,
            filamentTypeId = excluded.filamentTypeId,
            filamentWeight = excluded.filamentWeight,
            printTimeHours = excluded.printTimeHours,
            wasteRate      = excluded.wasteRate,
            packagingOptionId = excluded.packagingOptionId,
            nylonLevel     = excluded.nylonLevel,
            tapeUsed       = excluded.tapeUsed,${ekYaz ? "\n            ekFilamentlerJson = excluded.ekFilamentlerJson," : ""}
            totalCost      = NULL,
            updatedAt      = excluded.updatedAt`,
      args: [mode, c.manualCost ?? null, c.filamentTypeId, c.filamentWeight, c.printTimeHours,
        c.wasteRate, c.packagingOptionId, c.nylonLevel, c.tapeUsed ? 1 : 0, now,
        ...(ekYaz ? [ekFilamentleriYaz(c.ekFilamentler ?? [])] : []), JSON.stringify(kayitlar)],
    }]);
    if (kontrol.rows[0]?.id !== productId) throw new MaliyetCakismasi();
    return expected.map(e => ({
      id: e.id, desi: e.id === productId ? desi : e.desi,
      cost: {
        costMode: mode, manualCost: c.manualCost ?? null, filamentTypeId: c.filamentTypeId,
        filamentWeight: c.filamentWeight, printTimeHours: c.printTimeHours, wasteRate: c.wasteRate,
        packagingOptionId: c.packagingOptionId, nylonLevel: c.nylonLevel, tapeUsed: c.tapeUsed,
        ekFilamentlerJson: ekYaz ? ekFilamentleriYaz(c.ekFilamentler ?? []) : e.cost?.ekFilamentlerJson ?? null,
      },
    }));
  };
  try {
    return await yaz(true);
  } catch (e) {
    // Masaüstü henüz çoklu filament sürümüne geçmediyse kolon yok → eski biçimle kaydet.
    if (!/no such column/i.test(e instanceof Error ? e.message : String(e))) throw e;
    return yaz(false);
  }
}
