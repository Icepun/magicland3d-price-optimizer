import { bustProductCaches } from "@/lib/cache-busting";
import { vatRateOf } from "@/core/vat";
import { NextRequest, NextResponse } from "next/server";
import { catalogResponse } from "@/lib/catalog-response";
import { prisma } from "@/lib/prisma";
import { findCommissionRule } from "@/core/commission-calculator";
import { withProductCommissionRule, resolveListingCommissionOverride } from "@/core/product-commission";
import { filterCargoRulesByPlatform, filterRulesByPlatform } from "@/core/cargo-calculator";
import { simulatePrice, trendyolMinQty } from "@/core/pricing-engine";
import { packagingScopeInput, resolveProductCost } from "@/core/product-cost";
import { filamentFiyatlariOku } from "@/lib/filament-fiyatlari";
import { ekFilamentleriOku, toplamFilamentGrami } from "@/core/filament-karisimi";
import { maliyetAlanlari } from "@/core/cost-snapshot";
import { simulationPriceBreakpoints } from "@/core/price-target";
import {
  chooseThresholdHint,
  perUnitRatio,
  thresholdCandidatePrices,
} from "@/lib/product-metrics";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { productListKey } from "@/lib/product-list-key";
import { warmupResponse } from "@/lib/route-warmup";
import { swr, swrKayitZamani } from "@/lib/route-cache";
import { komisyonBilinmiyor } from "@/lib/komisyon-bilinmiyor";
import { adRateFor, adRateSnapshot } from "@/lib/ad-rate";
import { jsonError } from "@/lib/api-error";
import { z } from "zod";

const CreateProductSchema = z.object({
  barcode: z.string().min(1),
  sku: z.string().min(1),
  name: z.string().min(1),
  categoryName: z.string().min(1),
  currentSalePrice: z.number().positive(),
  listPrice: z.number().positive().optional(),
  stock: z.number().int().min(0).default(0),
  desi: z.number().min(0).optional(),
  weight: z.number().positive().optional(),
  isActive: z.boolean().default(true),
});

interface PlatformSummary {
  platform: "shopify" | "trendyol" | "hepsiburada" | "n11";
  listingId: string;
  salePrice: number;
  stock: number;
  netProfit: number | null;
  profitMargin: number | null;
  commissionMissing: boolean;
  /** Hiçbir kargo bareni eşleşmedi ve elle kargo da girilmemiş → kargo ₺0 sayıldı. */
  cargoMissing: boolean;
  minOrderQty?: number;
}

/** "Küçük zam, büyük kazanç" önerisi — kural bandı lehe dönen ilk kırılım noktası. */
interface PriceThresholdSummary {
  platform: string;
  currentPrice: number;
  targetPrice: number;
  currentProfit: number;
  targetProfit: number;
  gain: number;
}

// Sarmalanmamış rota GÖVDESİZ 500 döndürür: liste boş gelir, ekranda "Ürünler yüklenemedi"
// yazar ve nedenini kimse göremez. jsonError hatayı okunur bir gövdeye çevirir.
export async function GET(req: NextRequest) {
  try {
    const params = new URL(req.url).searchParams;
    const anahtar = productListKey(params);
    const tazeZorla = params.get("fresh") === "1";
    const TTL = 2 * 60_000;
    // Gövdenin HESAPLANDIĞI an: istemcinin stok tazelemesi buradan devam eder. Önbellekte kayıt
    // varsa swr onu döndürür (bayat olsa da) → an kaydınki; yoksa şimdi hesaplanır.
    let zaman = Date.now();
    let data: Awaited<ReturnType<typeof computeProducts>>;
    if (anahtar !== null) {
      const onceki = tazeZorla ? null : swrKayitZamani(anahtar);
      data = await swr(anahtar, TTL, () => computeProducts(req.url), { tazeZorla });
      const warmed = warmupResponse(req);
      if (warmed) return warmed;
      if (onceki != null) zaman = onceki;
    } else {
      data = await computeProducts(req.url);
    }
    const res = anahtar === null ? NextResponse.json(data) : catalogResponse(req, data);
    res.headers.set("x-liste-zamani", String(zaman));
    // Bayat gövde (arkada tazeleniyor) → istemci kısa süre sonra bir kez daha çeker.
    if (Date.now() - zaman > TTL) res.headers.set("x-liste-bayat", "1");
    // 304 yanıtında gönderilmeyen eski başlık tarayıcıda kalır.
    else if (res.status === 304) res.headers.set("x-liste-bayat", "0");
    return res;
  } catch (error) {
    return jsonError(error);
  }
}

/** `?ayarOnizleme=<JSON>` → yalnız string değerli düz nesne; bozuksa boş (önizleme yok). */
function ayarOnizlemesiOku(ham: string | null): Record<string, string> {
  if (!ham) return {};
  try {
    const v = JSON.parse(ham) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === "string" && e[0].length < 80
      )
    );
  } catch {
    return {};
  }
}

async function computeProducts(urlString: string) {
  await ensureRuntimeSchema();

  const { searchParams } = new URL(urlString);
  const filter = searchParams.get("filter") ?? "active";
  const search = searchParams.get("search");
  const platformFilter = searchParams.get("platform"); // shopify | trendyol
  // Gizli ürünler listelerin dışındadır; hızlı arama (Ctrl+K) ise hepsini ister:
  // satıştan kaldırılmış bir ürünün maliyetine bakmak da bir arama sebebidir.
  const includeHidden = searchParams.get("includeHidden") === "1";

  // TEKİL/ÇOKLU ürün tazeleme: ?ids=a,b,c → SADECE bu ürünler, filtreden bağımsız hesaplanıp döner.
  // Amaç: bir ürünün maliyeti/listing'i değişince TÜM 368 ürünü değil yalnız o ürünü çekmek
  // (minimum DB okuma → donma yok). İstemci sonucu ["products"] cache'ine yamalar.
  const idsParam = searchParams.get("ids");
  const idList = idsParam ? idsParam.split(",").map((s) => s.trim()).filter(Boolean) : null;

  const where: Record<string, unknown> = {};
  // Tüm ürünler düz olarak döner; varyant grubu üyeleri istemci tarafında tek satırda
  // toplanır (her ürün kendi variantGroup bilgisini taşır).

  if (idList) {
    where.id = { in: idList };
  } else if (filter === "hidden") {
    // Sadece gizlenmiş ürünler
    where.hidden = true;
  } else {
    // Diğer tüm görünümler gizli ürünleri hariç tutar
    if (!includeHidden) where.hidden = false;
    if (filter === "active") {
      where.isActive = true;
    } else if (filter === "out-of-stock") {
      where.isActive = true;
      where.stock = 0;
    } else if (filter === "inactive") {
      where.isActive = false;
    } else if (
      filter === "negative-profit" ||
      filter === "missing-cost" ||
      filter === "missing-desi"
    ) {
      where.isActive = true;
    }
  }

  // Yalnız bu bilgisayarda duran yerel görseller (Ayarlar → "görselleri mobil uyumlu yap").
  // O kart 4 ürünü bulmak için 652 KB'lık tam listeyi indiriyordu (9 Eki 2026 ölçümü).
  if (searchParams.get("yerelGorsel") === "1") {
    where.imageUrl = { startsWith: "/api/images/" };
  }

  if (search) {
    where.OR = [
      { name: { contains: search } },
      { barcode: { contains: search } },
      { sku: { contains: search } },
      { categoryName: { contains: search } },
    ];
  }

  // LITE mod (varyant seçici vb.): kâr hesabı YOK → 368 ürün için ağır simülasyon + büyük
  // cache nesnesi oluşmaz. Sadece liste/seçim için gereken küçük alanlar döner.
  if (searchParams.get("lite")) {
    const lite = await prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        alias: true,
        imageUrl: true,
        currentSalePrice: true,
        // Barkod/stok kodu ve varyant etiketi olmadan hızlı arama okuduğu listede
        // barkod eşleşmesi bulamıyor, her tuşta sunucuya sorup uygulamayı bekletiyordu.
        // Satır sayısı aynı, yalnız birkaç küçük kolon eklendi.
        barcode: true,
        sku: true,
        variantLabel: true,
        isActive: true,
        hidden: true,
        variantGroup: { select: { id: true, name: true } },
      },
      orderBy: { name: "asc" },
    });
    return lite;
  }

  // İlişkileri almadan önce SQL'de daralt. Aramanın OR koşulu ve tekil güncellemenin
  // filtreden bağımsız kapsamı korunur. Lite sorgusu yukarıda ayrı çalışıyor.
  const ilanKosulu = platformFilter ? { isActive: true, platform: platformFilter } : { isActive: true };
  if (!idList) {
    if (filter === "missing-desi") where.AND = [{ OR: [{ desi: null }, { desi: { lt: 0 } }] }];
    if (filter === "out-of-stock") where.madeToOrder = false;
    if (platformFilter) where.listings = { some: ilanKosulu };
  }

  const [products, commissionRules, cargoRules, expenseRules, settings, reklamAni] =
    await Promise.all([
      prisma.product.findMany({
        where,
        select: {
          id: true, barcode: true, sku: true, name: true, alias: true, categoryName: true,
          currentSalePrice: true, listPrice: true, stock: true, desi: true, imageUrl: true,
          imageManual: true, isActive: true, hidden: true, madeToOrder: true, source: true,
          variantGroupId: true, variantLabel: true, commissionRate: true,
          cost: { select: {
            ...maliyetAlanlari, totalCost: true, packagingCost: true,
            filamentType: { select: { costPerGram: true } },
          } },
          // Yalnız AKTİF listing'ler: satışı durmuş (pasif) bir listing için kâr/marj
          // hesaplanmaz. Panel (dashboard route) ve mobil zaten böyle davranıyordu; Ürünler
          // ekranı tek istisnaydı → aynı ürün iki yüzeyde farklı kâr gösteriyordu.
          // NOT: sipariş kârı hattı (api/orders) listing'leri FİLTRELEMEZ — eski bir sipariş,
          // ürün sonradan pasifleşse de "eşleşmedi"ye düşmemeli.
          // Yanıta konmayan bu kayıtlardan yalnız kâr hesabının kullandığı alanlar okunur.
          listings: {
            where: ilanKosulu,
            select: {
              id: true,
              platform: true,
              salePrice: true,
              stock: true,
              commissionRate: true,
              commissionFixed: true,
              cargoCost: true,
              dispatchDays: true,
              vatRate: true,
            },
          },
          // _count: grubun TAM varyant sayısı. Liste bir grubun yalnız bir kısmını gösterdiğinde
          // (arama, "Zarar Eden", "Maliyet Eksik" …) grup satırı "5 / 8 varyant" yazabilsin;
          // aksi halde kullanıcı 5 varyantlık bir grup görüyor sanıyordu.
          variantGroup: {
            select: {
              id: true,
              name: true,
              // Sayım listeyle AYNI kapsamı kullanmalı: liste varsayılan olarak gizli/pasif
              // ürünleri elediği için filtresiz `_count`, hiçbir filtre açık değilken bile
              // kalıcı "2 / 3 varyant" rozeti üretiyordu.
              _count: { select: { products: { where: { isActive: true, hidden: false } } } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.commissionRule.findMany({
        where: { isActive: true },
        orderBy: [{ priority: "desc" }, { name: "asc" }],
      }),
      prisma.cargoRule.findMany({ where: { isActive: true } }),
      prisma.expenseRule.findMany({ where: { isActive: true } }),
      prisma.appSetting.findMany({ select: { key: true, value: true } }),
      adRateSnapshot().catch(() => null),
    ]);

  // Prisma ana filamentlerin fiyatlarını zaten getirdi. Ayrı okuma yalnız bunların
  // arasında bulunmayan bir ek filament varsa gerekir.
  let filamentFiyatlari = new Map<string, number>();
  for (const { cost } of products) {
    if (cost?.filamentTypeId && cost.filamentType) {
      filamentFiyatlari.set(cost.filamentTypeId, cost.filamentType.costPerGram);
    }
  }
  if (products.some(({ cost }) => cost?.ekFilamentlerJson &&
      ekFilamentleriOku(cost.ekFilamentlerJson).some(ek => !filamentFiyatlari.has(ek.filamentTypeId)))) {
    const ekFiyatlar = await filamentFiyatlariOku();
    if (ekFiyatlar.size) filamentFiyatlari = ekFiyatlar;
  }
  const reklamOrani = (platform: string) => (reklamAni ? adRateFor(reklamAni, platform, null) : 0);
  const settingsMap = Object.fromEntries(
    settings.map((s) => [s.key, s.value])
  );
  // ÖNİZLEME: kaydedilmemiş ayar değişiklikleri YALNIZ bu hesapta uygulanır — veritabanına
  // yazılmaz, önbelleğe girmez (yukarıda `cacheable`). Maliyet & Paketleme "kaydedersen kaç
  // ürünün kârı ne kadar değişir?" sorusunu Ürünler'le BİREBİR aynı hesapla yanıtlar.
  Object.assign(settingsMap, ayarOnizlemesiOku(searchParams.get("ayarOnizleme")));
  const vatRate = vatRateOf(settingsMap);

  // Filtreleme ve ortak eşik hesabı aynı istek içinde platform başına bir kez yeterli.
  type Girdiler = Parameters<typeof simulatePrice>[0];
  type Kurallar = Pick<Girdiler, "cargoRules" | "expenseRules"> & { esikler?: number[] };
  const platformlar = new Map<string, Kurallar>();
  function kurallar(platform: string) {
    let sonuc = platformlar.get(platform);
    if (!sonuc) {
      sonuc = {
        cargoRules: filterCargoRulesByPlatform(cargoRules as Girdiler["cargoRules"], platform),
        expenseRules: filterRulesByPlatform(expenseRules as Girdiler["expenseRules"], platform),
      };
      platformlar.set(platform, sonuc);
    }
    return sonuc;
  }

  const productsWithProfit = products.map((product) => {

    // Maliyeti güncel ayarlardan yeniden hesapla (zam otomatik yansır)
    const resolved = resolveProductCost(
      product.cost,
      settingsMap,
      product.cost?.filamentType?.costPerGram ?? 0,
      filamentFiyatlari
    );
    if (!idList && filter === "missing-cost" && resolved?.productionCostKnown) return null;
    const productRules = withProductCommissionRule(product, commissionRules);
    const rule = findCommissionRule(productRules, product.currentSalePrice, product.categoryName);
    const productCost = resolved?.productionCost ?? 0;
    const packagingCost = resolved?.packagingCost ?? 0;
    // Paketleme her ürüne otomatik eklendiği için totalCost asla 0 olmuyor → bilinirlik
    // kararı ÜRETİM payına bakmalı (bkz. product-cost.ts productionCostKnown).
    const hasCost = resolved?.productionCostKnown ?? false;
    const filamentMatCost = resolved?.filamentCost ?? 0; // KDV iadesine giren malzeme payı

    // "Ya fiyat şu olsaydı?" sorusunu SORMAK için motoru aynı girdilerle yeniden çağıran yardımcı.
    // Aşağıdaki mevcut kâr hesaplarının girdileriyle BİREBİR aynıdır; formüle dokunmaz, yalnızca
    // farklı bir satış fiyatı verir (eşik önerisi bunu kullanır).
    const simulateAtPrice = (
      platform: string,
      listing: { commissionRate: number | null; commissionFixed: number | null; cargoCost: number | null; dispatchDays?: number | null; vatRate?: number | null } | null,
      price: number
    ) =>
      simulatePrice({
        adRate: reklamOrani(platform),
        salePrice: price,
        productCost,
        packagingCost,
        ...packagingScopeInput(resolved),
        categoryName: product.categoryName,
        desi: product.desi ?? 1,
        commissionRules: productRules,
        cargoRules: kurallar(platform).cargoRules,
        expenseRules: kurallar(platform).expenseRules,
        vatRate,
        ...resolveListingCommissionOverride(
          {
            platform,
            commissionRate: listing?.commissionRate ?? null,
            commissionFixed: listing?.commissionFixed ?? null,
            dispatchDays: listing?.dispatchDays ?? null,
            vatRate: listing?.vatRate ?? null,
          },
          settingsMap
        ),
        cargoCostOverride:
          listing?.cargoCost ?? (platform === "shopify" && price < 150 ? 0 : undefined),
        minOrderQty: platform === "trendyol" ? trendyolMinQty(price) : 1,
        vatableProductCost: filamentMatCost,
      });

    // Her listing için ayrı kâr hesabı (platform-specific override'lar dahil)
    const platformSummaries: PlatformSummary[] = product.listings
      .map((listing) => {
        if (!hasCost) {
          return {
            platform: listing.platform as PlatformSummary["platform"],
            listingId: listing.id,
            salePrice: listing.salePrice,
            stock: listing.stock,
            netProfit: null,
            profitMargin: null,
            commissionMissing: false,
            cargoMissing: false,
          };
        }

        const sim = simulatePrice({
          adRate: reklamOrani(listing.platform),
          salePrice: listing.salePrice,
          productCost,
          packagingCost,
          ...packagingScopeInput(resolved),
          categoryName: product.categoryName,
          desi: product.desi ?? 1,
          commissionRules: productRules,
          cargoRules: kurallar(listing.platform).cargoRules,
          expenseRules: kurallar(listing.platform).expenseRules,
          vatRate,
          ...resolveListingCommissionOverride(listing, settingsMap),
          // Shopify sepet min 150₺ → <150₺ ürün tek başına satılamaz, kargo paylaşılır → katma (0).
          cargoCostOverride:
            listing.cargoCost ??
            (listing.platform === "shopify" && listing.salePrice < 150 ? 0 : undefined),
          // Trendyol min sipariş adedi → kâr N-adetlik sipariş üzerinden (fiyattan otomatik).
          minOrderQty: listing.platform === "trendyol" ? trendyolMinQty(listing.salePrice) : 1,
          vatableProductCost: filamentMatCost,
        });

        // Trendyol/Hepsiburada'da komisyon kaynağı yoksa uyar (override yok + kural eşleşmedi) —
        // ve KÂR YAZILMAZ: komisyon 0 sayılıp şişkin kâr gösteriliyordu (bkz. lib/komisyon-bilinmiyor).
        const commissionMissing = komisyonBilinmiyor(listing, sim);

        // Kargo kaynağı yoksa uyar. Komisyonda bu uyarı VARDI, kargoda YOKTU: hiçbir barem
        // eşleşmediğinde kargo sessizce ₺0 sayılıyor ve kâr 100₺'ye kadar şişik görünüyordu.
        // Shopify'da 150₺ altı kargonun 0 olması BİLİNÇLİ bir kural — o durum uyarı değildir.
        const cargoMissing =
          listing.cargoCost == null &&
          !(listing.platform === "shopify" && listing.salePrice < 150) &&
          !sim.appliedCargoRule &&
          // Trendyol / Hepsiburada kargosu pazaryeri tarifesinden geldiyse eksik değildir.
          !sim.cargoDetail;

        return {
          platform: listing.platform as PlatformSummary["platform"],
          listingId: listing.id,
          salePrice: listing.salePrice,
          stock: listing.stock,
          netProfit: commissionMissing ? null : sim.netProfit,
          profitMargin: commissionMissing ? null : sim.profitMargin,
          commissionMissing,
          cargoMissing,
          minOrderQty: sim.minOrderQty, // Trendyol >1 → liste "×N" rozeti gösterir
        };
      });

    // Rapor metriği tek bir gerçek platform sonucundan gelir; platform kurallarını birbirine
    // karıştırmak TEX kargosunu Shopify ürününe uygulayabiliyordu.
    let currentNetProfit: number | null = null;
    let currentProfitMargin: number | null = null;
    // Kâr hangi platformun hangi fiyatından geldi? Kâr/saat ve eşik önerisi aynı sonucu bölmek /
    // karşılaştırmak zorunda — yoksa iki rakam farklı platformları anlatır.
    let profitBasis: {
      platform: string;
      listing: { commissionRate: number | null; commissionFixed: number | null; cargoCost: number | null; dispatchDays?: number | null; vatRate?: number | null } | null;
      price: number;
      orderQty: number;
    } | null = null;
    if (hasCost) {
      const preferredPlatforms = [
        product.source,
        "shopify",
        "trendyol",
        "hepsiburada",
        "n11",
      ];
      const primary = preferredPlatforms
        .map((platform) => platformSummaries.find((summary) => summary.platform === platform))
        .find((summary) => summary?.netProfit != null);
      if (primary) {
        currentNetProfit = primary.netProfit;
        currentProfitMargin = primary.profitMargin;
        const primaryListing = product.listings.find((l) => l.id === primary.listingId) ?? null;
        profitBasis = {
          platform: primary.platform,
          listing: primaryListing,
          price: primary.salePrice,
          orderQty: primary.minOrderQty ?? 1,
        };
      } else if (!platformSummaries.some((summary) => summary.commissionMissing)) {
        // İlanı olup komisyonu bilinmeyen ürüne ürünün kendi fiyatıyla kâr UYDURULMAZ (bilinmiyor).
        const fallbackPlatform =
          platformFilter === "trendyol" ||
          platformFilter === "hepsiburada" ||
          platformFilter === "n11" ||
          platformFilter === "shopify"
            ? platformFilter
            : product.source === "trendyol" ||
                product.source === "hepsiburada" ||
                product.source === "n11" ||
                product.source === "shopify"
              ? product.source
              : "shopify";
        const sim = simulatePrice({
          adRate: reklamOrani(fallbackPlatform),
          salePrice: product.currentSalePrice,
          productCost,
          packagingCost,
          ...packagingScopeInput(resolved),
          categoryName: product.categoryName,
          desi: product.desi ?? 1,
          commissionRules: productRules,
          cargoRules: kurallar(fallbackPlatform).cargoRules,
          expenseRules: kurallar(fallbackPlatform).expenseRules,
          vatRate,
          ...resolveListingCommissionOverride(
            {
              platform: fallbackPlatform,
              commissionRate: null,
              commissionFixed: null,
            },
            settingsMap
          ),
          cargoCostOverride:
            fallbackPlatform === "shopify" && product.currentSalePrice < 150
              ? 0
              : undefined,
          minOrderQty:
            fallbackPlatform === "trendyol"
              ? trendyolMinQty(product.currentSalePrice)
              : 1,
          vatableProductCost: filamentMatCost,
        });
        currentNetProfit = sim.netProfit;
        currentProfitMargin = sim.profitMargin;
        profitBasis = {
          platform: fallbackPlatform,
          listing: null,
          price: product.currentSalePrice,
          orderQty: sim.minOrderQty,
        };
      }
    }

    // ── Kâr/saat ve kâr/gram ────────────────────────────────────────────────────────────────
    // "Şimdi hangi ürünü basayım?" sorusunun cevabı: darboğaz makine saati. Yeni bir kâr hesabı
    // YOK — yukarıda çıkan net kâr, aynı siparişin baskı süresine / filament gramajına bölünür.
    const profitPerHour = perUnitRatio(
      currentNetProfit,
      product.cost?.printTimeHours,
      profitBasis?.orderQty ?? 1
    );
    const toplamGram = product.cost ? toplamFilamentGrami(product.cost) : null;
    const profitPerGram = perUnitRatio(
      currentNetProfit,
      toplamGram,
      profitBasis?.orderQty ?? 1
    );

    // ── Eşik uyarısı: "küçük zam, büyük kazanç" ────────────────────────────────────────────
    // Komisyon/kargo/adet bantlarının kırılım noktaları motorda zaten biliniyor. Fiyat bir bandın
    // hemen altındaysa, o noktadaki kârı AYNI motorla simüle edip farkı gösteririz.
    let priceThreshold: PriceThresholdSummary | null = null;
    if (currentNetProfit != null && profitBasis) {
      const { platform, listing, price, orderQty } = profitBasis;
      const k = kurallar(platform);
      const esikHesapla = () => simulationPriceBreakpoints(platform, productRules, k.cargoRules, k.expenseRules);
      // Ürüne özel komisyon kuralı diğer ürünlerle paylaşılamaz.
      const breakpoints = productRules === commissionRules ? (k.esikler ??= esikHesapla()) : esikHesapla();
      const candidates = thresholdCandidatePrices(breakpoints, price);
      if (candidates.length > 0) {
        const options = [];
        for (const candidate of candidates) {
          const sim = simulateAtPrice(platform, listing, candidate);
          if (komisyonBilinmiyor({ platform, commissionRate: listing?.commissionRate }, sim)) continue;
          // Trendyol'da fiyat bandı minimum sipariş adedini de değiştirebiliyor. O durumda iki
          // rakam farklı büyüklükte siparişi anlatır (6 adetlik kâr ↔ 1 adetlik kâr) → kıyaslama
          // yanıltıcı olur, aday elenir.
          if (sim.minOrderQty !== orderQty) continue;
          options.push({ price: candidate, profit: sim.netProfit });
        }
        const hint = chooseThresholdHint(price, currentNetProfit, options);
        if (hint) priceThreshold = { platform, currentPrice: price, ...hint };
      }
    }

    // Payload kırpma (694KB→~yarısı): liste + planner yalnızca aşağıdaki alanları kullanıyor.
    // Ham `listings` (client `platforms` özetini kullanır), tam `cost` objesi ve `filamentType`
    // YANITA KONMAZ — sunucu bunları kâr hesabı için kullandı, göndermeye gerek yok.
    return {
      ...product,
      listings: undefined,
      cost: product.cost
        ? {
            totalCost: product.cost.totalCost,
            manualCost: product.cost.manualCost,
            packagingCost: product.cost.packagingCost,
            // Planlayıcı kullanıyor — çoklu filamentte ana + ek filamentlerin toplamı.
            filamentWeight: toplamGram || product.cost.filamentWeight,
            // Üretim Planı: "süre girilmemiş" ile "kâr bilinmiyor"u ayırır.
            printTimeHours: product.cost.printTimeHours ?? null,
          }
        : null,
      // Ham `_count` yerine tek okunur alan: grubun kaç varyantı var (süzülenler dahil).
      variantGroup: product.variantGroup
        ? {
            id: product.variantGroup.id,
            name: product.variantGroup.name,
            variantCount: product.variantGroup._count.products,
          }
        : null,
      appliedCommissionRule: rule
        ? {
            id: rule.id,
            name: rule.name,
            categoryName: rule.categoryName,
            commissionRate: rule.commissionRate,
            fixedCommission: rule.fixedCommission,
          }
        : null,
      currentNetProfit,
      currentProfitMargin,
      /** Net kâr ÷ baskı süresi — makine saati başına kazanç (süre yoksa null). */
      profitPerHour,
      /** Net kâr ÷ filament gramajı — gram başına kazanç (gramaj yoksa null). */
      profitPerGram,
      /**
       * Yukarıdaki iki oran HANGİ platformun fiyatından hesaplandı.
       * ⚠️ Yalnız KAYNAK bilgisi — rakama dokunmaz. Liste bunu küçük bir rozette gösterir;
       * aynı ürünün platformlar arası kârı çok farklı olabildiği için "hangi fiyat?" sorusu
       * ekranda cevapsız kalıyordu.
       */
      profitBasisPlatform: profitBasis?.platform ?? null,
      /** Fiyat bir kural bandının hemen altındaysa: o noktaya çıkmanın kâra etkisi. */
      priceThreshold,
      hasCost,
      // desi = 0 bilerek girilmiş geçerli bir değerdir (çok küçük ürünler) → uyarı verilmez.
      // Sipariş kârı hattı da aynı kuralı uygular; iki ekran farklı uyarı göstermesin.
      missingDesi: product.desi == null || product.desi < 0,
      resolvedTotalCost: resolved?.totalCost ?? null,
      platforms: platformSummaries,
    };
  }).filter(p => p !== null);

  // Kâra BAKARAK karar verilen tek görünüm — bu yüzden hesaptan sonra süzülür.
  // (Diğer süzgeçler yukarıda, simülasyondan ÖNCE uygulandı.)
  // ids modu (tekil/çoklu cache patch) → post-filtre YOK: istenen ürünler filtreden bağımsız aynen döner.
  if (!idList && filter === "negative-profit") {
    return productsWithProfit.filter((p) => {
      if (p.platforms.length > 0) {
        return p.platforms.some((pl) => pl.netProfit !== null && pl.netProfit < 0);
      }
      return p.currentNetProfit !== null && p.currentNetProfit < 0;
    });
  }

  return productsWithProfit;
}

export async function POST(req: NextRequest) {
  try {
    await ensureRuntimeSchema();
    const body = await req.json();
    const data = CreateProductSchema.parse(body);
    const product = await prisma.product.create({ data });
    // Yeni ürün listelerde ve sipariş eşleşmesinde ANINDA görünmeli.
    bustProductCaches();
    return NextResponse.json(product, { status: 201 });
  } catch (error) {
    // Zod hatası 400 + okunur mesaj döner (ör. "Barkod zorunlu") → "Ürün eklenemedi" bilmecesi biter.
    return jsonError(error);
  }
}
