import { batch, query } from "@/lib/turso";
import { maliyetDurumu, type MaliyetDurumu, type MaliyetAlanlari } from "@core/cost-snapshot";
import type { Platform } from "@/lib/platforms";

export interface ProductCostRow {
  costMode: string;
  manualCost: number | null;
  totalCost: number | null;
  packagingCost: number | null;
  filamentTypeId: string | null;
  filamentWeight: number | null;
  /** Çoklu filament — ana filamente EK türler (JSON). Masaüstü v50 öncesiyse hiç gelmez. */
  ekFilamentlerJson?: string | null;
  printTimeHours: number | null;
  wasteRate: number | null;
  packagingOptionId: string | null;
  nylonLevel: string | null;
  tapeUsed: number | null;
  costPerGram: number;
}

export interface ListingRow {
  id: string;
  platform: Platform;
  salePrice: number;
  stock: number;
  commissionRate: number | null;
  commissionFixed: number | null;
  cargoCost: number | null;
  externalId: string | null;
  externalSku: string | null;
  barcode: string | null; // platform-bazlı listing barkodu (Trendyol/HB) — sipariş eşleştirmede masaüstü byKey ile birebir
  /** SQLite 0/1. UI listeleri yalnız aktif listing'i hesaba katar; sipariş eşleştirmesi HEPSİNİ kullanır. */
  isActive?: number | boolean | null;
  /** Kargoya verme süresi (gün) ve ilanın satış KDV oranı (%) — Hepsiburada (masaüstü şeması v59). */
  dispatchDays?: number | null;
  vatRate?: number | null;
}

export interface ProductDetail {
  id: string;
  name: string;
  alias: string | null;
  sku: string;
  barcode: string;
  categoryName: string;
  currentSalePrice: number;
  stock: number;
  desi: number | null;
  imageUrl: string | null;
  source: string;
  madeToOrder: number; // 1 = sipariş üzerine üretilir (stoklanmaz → planner/stok-uyarısı dışı)
  commissionRate: number | null;
  variantGroupId: string | null;
  variantLabel: string | null;
  variantGroupName?: string | null;
  cost: ProductCostRow | null;
  listings: ListingRow[];
}

export interface VariantMember {
  maliyet: MaliyetDurumu;
  id: string;
  name: string;
  variantLabel: string | null;
  imageUrl: string | null;
  stock: number;
  currentSalePrice: number;
}
export interface VariantGroupInfo {
  id: string;
  name: string;
  members: VariantMember[];
}

export async function getProductDetail(id: string): Promise<ProductDetail | null> {
  try {
    return await urunDetayiniOku(id, true);
  } catch (e) {
    // Masaüstü henüz çoklu filament sürümüne geçmediyse kolon yok → eski sorguyla devam.
    if (!/no such column/i.test(e instanceof Error ? e.message : String(e))) throw e;
    return urunDetayiniOku(id, false);
  }
}

async function urunDetayiniOku(id: string, ekFilamentli: boolean): Promise<ProductDetail | null> {
  const [pRes, cRes, lRes] = await batch([
    {
      sql: `SELECT id, name, alias, sku, barcode, categoryName, currentSalePrice, stock,
                   desi, imageUrl, source, madeToOrder, commissionRate, variantGroupId, variantLabel
              FROM Product WHERE id = ?`,
      args: [id],
    },
    {
      sql: `SELECT pc.costMode, pc.manualCost, pc.totalCost, pc.packagingCost, pc.filamentTypeId,
                   pc.filamentWeight, pc.printTimeHours, pc.wasteRate,
                   pc.packagingOptionId, pc.nylonLevel, pc.tapeUsed,
                   ${ekFilamentli ? "pc.ekFilamentlerJson," : ""}
                   COALESCE(ft.costPerGram, 0) AS costPerGram
              FROM ProductCost pc
              LEFT JOIN FilamentType ft ON ft.id = pc.filamentTypeId
             WHERE pc.productId = ?`,
      args: [id],
    },
    {
      // Kolonlar ADLA SEÇİLMEZ: dispatchDays/vatRate masaüstü şeması v59 ile geldi; telefon önce
      // güncellenirse adla seçim "no such column" ile sorguyu düşürürdü. Tablo küçük kolonlu.
      sql: `SELECT * FROM Listing WHERE productId = ? AND isActive = 1`,
      args: [id],
    },
  ]);

  const product = pRes.rows[0] as unknown as ProductDetail | undefined;
  if (!product) return null;

  return {
    ...product,
    cost: (cRes.rows[0] as unknown as ProductCostRow) ?? null,
    listings: lRes.rows as unknown as ListingRow[],
  };
}

/** Bir varyant grubunun üyelerini getir (renk/beden kardeş ürünler). */
export async function getVariantGroup(groupId: string): Promise<VariantGroupInfo | null> {
  const g = await query<{ id: string; name: string }>(
    `SELECT id, name FROM VariantGroup WHERE id = ?`,
    [groupId]
  ).catch(() => [] as { id: string; name: string }[]);
  if (!g.length) return null;
  type Uye = Omit<VariantMember, "maliyet"> & { desi: number | null } &
    Omit<MaliyetAlanlari, "tapeUsed"> & { tapeUsed: number | null };
  const oku = (ek: boolean) => query<Uye>(
    `SELECT p.id, p.name, p.variantLabel, p.imageUrl, p.stock, p.currentSalePrice, p.desi,
            c.costMode, c.manualCost, c.filamentTypeId, c.filamentWeight, c.printTimeHours,
            c.wasteRate, c.packagingOptionId, c.nylonLevel, c.tapeUsed,
            ${ek ? "c.ekFilamentlerJson" : "NULL AS ekFilamentlerJson"}
       FROM Product p LEFT JOIN ProductCost c ON c.productId = p.id
      WHERE p.variantGroupId = ?
      ORDER BY p.variantLabel COLLATE NOCASE, p.name COLLATE NOCASE`,
    [groupId]
  );
  const rows = await oku(true).catch(error => {
    if (!/no such column.*ekFilamentlerJson/i.test(String(error))) throw error;
    return oku(false);
  });
  const members = rows.map(row => {
    const { id, name, variantLabel, imageUrl, stock, currentSalePrice, desi } = row;
    return { id, name, variantLabel, imageUrl, stock, currentSalePrice,
      maliyet: maliyetDurumu({ id, desi, cost: row.costMode == null ? null : row }) };
  });
  return { id: g[0].id, name: g[0].name, members };
}
