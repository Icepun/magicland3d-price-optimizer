import { normalizeMatchKey } from "@/core/order-match";
import { prisma } from "@/lib/prisma";
import { swr } from "@/lib/route-cache";
import { FINANCIAL_SETTING_KEYS } from "@/lib/pricing-inputs";

/** Aylık hesap ürün kimliğini biliyor. Canlı siparişlerde eşleştirme alanları da gerekir. */
export const profitProductSelect = {
  id: true,
  name: true,
  categoryName: true,
  desi: true,
  commissionRate: true,
  cost: {
    select: {
      costMode: true,
      manualCost: true,
      totalCost: true,
      packagingCost: true,
      filamentWeight: true,
      ekFilamentlerJson: true,
      printTimeHours: true,
      wasteRate: true,
      packagingOptionId: true,
      nylonLevel: true,
      tapeUsed: true,
      filamentType: { select: { costPerGram: true } },
    },
  },
  listings: {
    select: { platform: true, commissionRate: true, commissionFixed: true, cargoCost: true },
  },
} as const;

const orderProductSelect = {
  ...profitProductSelect,
  barcode: true,
  sku: true,
  stock: true,
  madeToOrder: true,
  imageUrl: true,
  listings: {
    select: {
      ...profitProductSelect.listings.select,
      barcode: true,
      externalId: true,
      externalSku: true,
    },
  },
} as const;

export async function readOrderSettings(
  keys: Iterable<string> = FINANCIAL_SETTING_KEYS
): Promise<Record<string, string | undefined>> {
  const rows = await prisma.appSetting.findMany({
    where: { key: { in: [...keys] } },
    select: { key: true, value: true },
  });
  return Object.fromEntries(rows.map(row => [row.key, row.value]));
}

/** Aynı koda bağlı bütün ürünleri koru. Hangi türün öncelikli olduğuna order-match karar verir. */
type Adaylar = Map<string, string | string[]>;
type KatalogSatiri = { id: string; name: string; barcode: string; sku: string; ilanKodlari: string };
const katalogDizinleri = new WeakMap<readonly KatalogSatiri[], { kod: Adaylar; ad: Adaylar }>();
const KATALOG_MS = 5 * 60_000;

function katalogDizini(katalog: readonly KatalogSatiri[]) {
  const hazir = katalogDizinleri.get(katalog);
  if (hazir) return hazir;
  const kod: Adaylar = new Map();
  const ad: Adaylar = new Map();
  const ekle = (dizin: Adaylar, raw: string | null | undefined, id: string) => {
    const key = normalizeMatchKey(raw);
    if (!key) return;
    const onceki = dizin.get(key);
    if (onceki === undefined) dizin.set(key, id);
    else if (typeof onceki === "string") {
      if (onceki !== id) dizin.set(key, [onceki, id]);
    } else if (onceki[onceki.length - 1] !== id) {
      // Bir ürünün tüm ilanları art arda işlenir.
      onceki.push(id);
    }
  };
  for (const p of katalog) {
    ekle(ad, p.name, p.id);
    ekle(kod, p.barcode, p.id);
    ekle(kod, p.sku, p.id);
    const ilanlar: (string | null)[][] = JSON.parse(p.ilanKodlari);
    for (const ilan of ilanlar) for (const alan of ilan) ekle(kod, alan, p.id);
  }
  const dizin = { kod, ad };
  katalogDizinleri.set(katalog, dizin);
  return dizin;
}

/**
 * Türkçe I ve boşluk farkları için masaüstünün yerel kataloğunu iki okuma da kullanır.
 * Dizin yalnızca aday kimlikleri verir. Güncel birebir eşleşmeler ve asıl kayıtlar
 * çağıranın bağlantısından okunur. Bildirim için uzak kataloğun tamamını indirme.
 */
export async function readOrderProductIds(
  db: Pick<typeof prisma, "$queryRaw">,
  keys: string[],
  linkedIds: ReadonlySet<string>,
  shopifyNames: ReadonlySet<string>,
) {
  const ids = new Set(linkedIds);
  if (!keys.length && !shopifyNames.size) return [...ids];
  // Ürün başına tek dar satır. İlan ilişkisini binlerce ayrı Prisma nesnesine
  // dönüştürmeden yalnız üç anahtarı al. İlanı olmayan ürün için sonuç "[]".
  const catalog = await swr("order-name-index:v3", KATALOG_MS, () =>
    prisma.$queryRaw<KatalogSatiri[]>`
      SELECT p.id, p.name, p.barcode, p.sku,
        (SELECT json_group_array(json_array(l.externalId, l.externalSku, l.barcode))
           FROM Listing l WHERE l.productId = p.id) AS ilanKodlari
      FROM Product p
    `, { bayatSiniriMs: KATALOG_MS }
  );
  const dizin = katalogDizini(catalog);
  const ekle = (dizin: Adaylar, degerler: Iterable<string>) => {
    for (const raw of degerler) {
      const aday = dizin.get(normalizeMatchKey(raw));
      if (typeof aday === "string") ids.add(aday);
      else if (aday) for (const id of aday) ids.add(id);
    }
  };
  ekle(dizin.kod, keys);
  ekle(dizin.ad, shopifyNames);

  // Her dal kendi indeksini kullanabilir. İki JSON parametresiyle büyük siparişler de
  // tek sorguya sığar. İndeks bayatsa yeni birebir kayıtları ve çakışmaları da getir.
  const exact = await db.$queryRaw<Array<{ id: string }>>`
    WITH wanted AS (SELECT value FROM json_each(${JSON.stringify(keys)}))
    SELECT id FROM Product WHERE barcode IN wanted
    UNION SELECT id FROM Product WHERE sku IN wanted
    UNION SELECT productId FROM Listing WHERE externalId IN wanted
    UNION SELECT productId FROM Listing WHERE externalSku IN wanted
    UNION SELECT productId FROM Listing WHERE barcode IN wanted
    UNION SELECT id FROM Product WHERE name IN (SELECT value FROM json_each(${JSON.stringify([...shopifyNames])}))
  `;
  for (const row of exact) ids.add(row.id);
  return [...ids];
}

export async function readOrderProducts(
  keys: string[],
  linkedIds: ReadonlySet<string>,
  shopifyNames: ReadonlySet<string> = new Set()
) {
  const ids = await readOrderProductIds(prisma, keys, linkedIds, shopifyNames);
  if (!ids.length) return [];
  return prisma.product.findMany({
    where: { id: { in: ids } },
    select: orderProductSelect,
  });
}
