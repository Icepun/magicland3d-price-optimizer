import { matchByPriority, uniqueIndex } from "@/core/order-match";
import { siparisKomisyonKesri } from "@/core/order-commission";
import { bustProfitInputCaches } from "@/lib/cache-busting";
import { hbKategoriBulucu, hbKategoriOranlari, type HbKatalogKaydi } from "@/lib/hb-kategori-komisyon";
import { batchWrite } from "@/lib/libsql-batch";
import { prisma } from "@/lib/prisma";
import { nowDbDateSql } from "@/lib/sqlite-date";
import { HepsiburadaClient } from "@/services/hepsiburada-client";
import { getHepsiburadaCredentials } from "@/services/hepsiburada-settings";
import { TrendyolClient, type TrendyolProduct } from "@/services/trendyol-client";
import { getTrendyolCredentials } from "@/services/trendyol-settings";

/**
 * BOŞ KOMİSYONLARI DOLDUR — Berke 25 Ara 2026: "ürün ekleyince elle komisyon girmek zorunda kalıyorum".
 *
 *  - Trendyol oranı ürün bazında kendisi veriyor ama yalnız liste tazelemede yazılıyordu; eşleştirilen ilan
 *    oransız kalıyordu.
 *  - Hepsiburada vermiyor → aynı Hepsiburada kategorisindeki diğer ilanlardan (lib/hb-kategori-komisyon).
 *  - Shopify oranı ayardan, n11 oranı kendi eşitlemesinden gelir; burada işlenmez.
 *
 * YALNIZ BOŞ OLAN YAZILIR: elle girilen ve daha önce gelen oranlara dokunulmaz, o pazaryeri için kullanıcının
 * komisyon kuralı varsa hiç yazılmaz — var olan hiçbir kâr rakamı değişmez.
 */
interface EksikIlan {
  id: string;
  productId: string;
  platform: "trendyol" | "hepsiburada";
  externalId: string | null;
  externalSku: string | null;
  barcode: string | null;
  urunBarkodu: string | null;
}
export interface TamamlananKomisyon {
  urunId: string;
  platform: "trendyol" | "hepsiburada";
  oran: number;
}

/** Bundan az eksikte ürün ürün sorulur; çoğunda bütün liste bir kez gezilir. */
const TEK_TEK_AZAMI = 6;

async function eksikleriOku(urunIdleri?: readonly string[]): Promise<EksikIlan[]> {
  if (urunIdleri && urunIdleri.length === 0) return [];
  const secim = urunIdleri ? ` AND l.productId IN (${urunIdleri.map(() => "?").join(",")})` : "";
  return prisma.$queryRawUnsafe<EksikIlan[]>(
    `SELECT l.id AS id, l.productId AS productId, l.platform AS platform, l.externalId AS externalId,
            l.externalSku AS externalSku, l.barcode AS barcode, p.barcode AS urunBarkodu
       FROM Listing l JOIN Product p ON p.id = l.productId
      WHERE l.commissionRate IS NULL
        AND ((l.platform = 'trendyol' AND p.commissionRate IS NULL) OR l.platform = 'hepsiburada')
        AND NOT EXISTS (SELECT 1 FROM CommissionRule r
                         WHERE r.isActive = 1 AND COALESCE(NULLIF(r.platform, ''), 'trendyol') = l.platform)${secim}`,
    ...(urunIdleri ?? [])
  );
}

async function trendyolUrunleri(eksik: readonly EksikIlan[]): Promise<TrendyolProduct[]> {
  const client = new TrendyolClient(await getTrendyolCredentials());
  const barkodlar = [...new Set(eksik.map((e) => (e.barcode || e.urunBarkodu || "").trim()).filter(Boolean))];
  // Barkodu olmayıp yalnız stok kodu / ilan kimliği olan ancak bütün listede bulunabilir.
  const listeSart = eksik.some((e) => !e.barcode?.trim() && Boolean(e.externalSku?.trim() || e.externalId?.trim()));
  if (!listeSart && eksik.length <= TEK_TEK_AZAMI) {
    const sonuc = await Promise.all(barkodlar.map((barcode) => client.listApprovedProducts({ barcode, size: 10 })));
    return sonuc.flatMap((s) => s.content ?? []);
  }
  const hepsi: TrendyolProduct[] = [];
  for (let page = 0; page < 100; page += 1) {
    const s = await client.listApprovedProducts({ page, size: 100 });
    if (!s.content?.length) break;
    hepsi.push(...s.content);
    if (s.totalPages !== undefined && page >= s.totalPages - 1) break;
  }
  return hepsi;
}

async function trendyolTamamla(eksik: readonly EksikIlan[]) {
  const urunler = (await trendyolUrunleri(eksik)).filter((u) => u.barcode?.trim());
  // Fiyat eşitlemesiyle aynı öncelik: ilan kimliği → ilan barkodu → stok kodu → ürün barkodu.
  const kimlik = uniqueIndex(urunler, (u) => (u.id == null ? null : String(u.id)));
  const barkod = uniqueIndex(urunler, (u) => u.barcode);
  const sku = uniqueIndex(urunler, (u) => u.stockCode);
  return eksik.flatMap((e) => {
    const u = matchByPriority<TrendyolProduct>([[e.barcode, barkod], [e.externalId, kimlik], [e.externalSku, sku], [e.urunBarkodu, barkod]]);
    const oran = siparisKomisyonKesri(u?.commission);
    return oran == null ? [] : [{ ilan: e, oran }];
  });
}

const HB_KATALOG_TTL_MS = 10 * 60_000;
let hbKatalogBellegi: { zaman: number; kayitlar: HbKatalogKaydi[] } | null = null;

async function hbKatalog(): Promise<HbKatalogKaydi[]> {
  if (hbKatalogBellegi && Date.now() - hbKatalogBellegi.zaman < HB_KATALOG_TTL_MS) return hbKatalogBellegi.kayitlar;
  const client = new HepsiburadaClient(await getHepsiburadaCredentials());
  const kayitlar: HbKatalogKaydi[] = [];
  const metin = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  for (let page = 0; page < 60; page += 1) {
    const s = (await client.listCatalogProducts({ page, size: 100 })) as {
      data?: Record<string, unknown>[];
      last?: boolean;
      totalPages?: number;
    };
    const veri = Array.isArray(s?.data) ? s.data : [];
    for (const u of veri) {
      kayitlar.push({ merchantSku: metin(u.merchantSku), barcode: metin(u.barcode), kategori: metin(u.categoryName) });
    }
    if (s?.last === true || veri.length === 0 || (Number.isFinite(Number(s?.totalPages)) && page + 1 >= Number(s.totalPages))) break;
  }
  if (kayitlar.length > 0) hbKatalogBellegi = { zaman: Date.now(), kayitlar };
  return kayitlar;
}

async function hepsiburadaTamamla(eksik: readonly EksikIlan[]) {
  const ornekler = await prisma.listing.findMany({
    where: { platform: "hepsiburada", commissionRate: { not: null } },
    select: { externalSku: true, barcode: true, commissionRate: true },
  });
  if (ornekler.length === 0) return [];
  const kategoriBul = hbKategoriBulucu(await hbKatalog());
  const oranlar = hbKategoriOranlari(ornekler, kategoriBul);
  return eksik.flatMap((e) => {
    const kategori = kategoriBul(e);
    const oran = kategori == null ? undefined : oranlar.get(kategori);
    return oran === undefined ? [] : [{ ilan: e, oran }];
  });
}

/** Verilen ürünlerin (verilmezse hepsinin) boş komisyonlarını doldurur. Biri düşerse öteki pazaryeri yine işler. */
export async function eksikKomisyonlariTamamla(
  urunIdleri?: readonly string[]
): Promise<{ eksik: number; tamamlanan: TamamlananKomisyon[] }> {
  const eksik = await eksikleriOku(urunIdleri);
  if (eksik.length === 0) return { eksik: 0, tamamlanan: [] };
  const ty = eksik.filter((e) => e.platform === "trendyol");
  const hb = eksik.filter((e) => e.platform === "hepsiburada");
  const bos = (ne: string) => (e: unknown) => {
    console.warn(`[komisyon] ${ne} oranı alınamadı:`, e instanceof Error ? e.message : e);
    return [];
  };
  const [tyOran, hbOran] = await Promise.all([
    ty.length ? trendyolTamamla(ty).catch(bos("Trendyol")) : [],
    hb.length ? hepsiburadaTamamla(hb).catch(bos("Hepsiburada")) : [],
  ]);
  // Koşul yazarken de var: oran bu arada elle girildiyse ezilmez.
  const yazma = [
    ...tyOran.map(({ ilan, oran }) => ({
      sql: `UPDATE Product SET commissionRate = ?, commissionSource = 'trendyol', commissionUpdatedAt = ${nowDbDateSql()}, updatedAt = ${nowDbDateSql()} WHERE id = ? AND commissionRate IS NULL`,
      args: [oran, ilan.productId] as unknown[],
    })),
    ...hbOran.map(({ ilan, oran }) => ({
      sql: `UPDATE Listing SET commissionRate = ?, updatedAt = ${nowDbDateSql()} WHERE id = ? AND commissionRate IS NULL`,
      args: [oran, ilan.id] as unknown[],
    })),
  ];
  if (yazma.length > 0) {
    if (!(await batchWrite(yazma))) {
      for (const y of yazma) await prisma.$executeRawUnsafe(y.sql, ...(y.args as never[]));
    }
    bustProfitInputCaches();
  }
  return {
    eksik: eksik.length,
    tamamlanan: [...tyOran, ...hbOran].map(({ ilan, oran }) => ({ urunId: ilan.productId, platform: ilan.platform, oran })),
  };
}
