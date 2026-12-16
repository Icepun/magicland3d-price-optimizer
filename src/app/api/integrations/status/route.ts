import { NextResponse } from "next/server";
import { remotePrisma } from "@/lib/prisma";
import { getOrdersCache } from "@/lib/orders-cache";
import { platformSiparisOzeti, PLATFORM_ADLARI } from "@/lib/baglanti-ozeti";
import { getPublicShopifySettings } from "@/services/shopify-settings";
import { getPublicTrendyolSettings } from "@/services/trendyol-settings";
import { getPublicHepsiburadaSettings } from "@/services/hepsiburada-settings";
import { n11AcikAyarlar } from "@/services/n11-settings";

/**
 * UI tarafı için hangi platformların yapılandırılmış olduğunu döndürür.
 * Ürün listesindeki 'Ürün Seç' butonu bu bilgiye göre aktif/pasif olur.
 */
export async function GET(req: Request) {
  // Ürün seçiciler yalnız durum bilgisi ister. Bağlantılar sayfasına da
  // bütün uygulama ayarlarını veya sipariş satırlarını taşıma.
  const ozet = new URL(req.url).searchParams.get("ozet") === "1";
  const tarihler = ozet ? remotePrisma.appSetting.findMany({
    where: { key: { in: PLATFORM_ADLARI.map((ad) => ad + "LastSyncAt") } },
    select: { key: true, value: true },
  }).catch(() => null) : null;
  const [shopify, trendyol, hepsiburada, n11] = await Promise.all([
    getPublicShopifySettings().catch(() => null),
    getPublicTrendyolSettings().catch(() => null),
    getPublicHepsiburadaSettings().catch(() => null),
    n11AcikAyarlar().catch(() => null),
  ]);

  const bagli = {
    shopify: shopify && Boolean(shopify.shopDomain && shopify.hasStorefrontAccessToken),
    trendyol: trendyol && Boolean(trendyol.sellerId && trendyol.hasApiKey && trendyol.hasApiSecret),
    hepsiburada: hepsiburada && Boolean(hepsiburada.merchantId && hepsiburada.hasSecretKey && hepsiburada.developerUsername),
    n11: n11 && Boolean(n11.anahtarVar && n11.sifreVar),
  };
  const options = { headers: { "Cache-Control": "no-store" } };
  if (!ozet) return NextResponse.json(bagli, options);
  const son = await tarihler;
  const cache = getOrdersCache();
  return NextResponse.json({
    bagli,
    tarihler: son && Object.fromEntries(son.map(({ key, value }) => [key, value])),
    siparis: cache ? platformSiparisOzeti(cache.body) : null,
    hesapAni: cache?.at ?? null,
  }, options);
}
