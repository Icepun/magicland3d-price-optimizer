import path from "node:path";
import { BaglantiAyariHatasi } from "@/lib/baglanti-ayari";
import { ayarDosyasiOku, ayarDosyasiYaz } from "@/lib/ayar-dosyasi";
import { encryptSecret, maskSecret, tryDecryptSecret } from "@/lib/crypto";
import { ortaklaOku, ortagaYaz, type KimlikTanimi } from "@/lib/ortak-kimlik-deposu";

/**
 * Shopify auth — Storefront API (GraphQL).
 *
 * Headless kanalında üretilen "Özel Erişim Belirteci" (shpat_...) ile
 * /api/{version}/graphql.json endpoint'ine direkt erişim. OAuth gerektirmez,
 * Basic dahil tüm Shopify planlarında çalışır.
 *
 * Kapsamlar (Storefront API izinleri ekranından açık olmalı):
 *   - unauthenticated_read_product_listings
 *   - unauthenticated_read_product_inventory
 *
 * NOT: Storefront API sadece "active" (yayında, müşteriye görünür) ürünleri
 * döndürür. Draft/archived ürünler dahil değildir.
 */
export interface ShopifyCredentials {
  shopDomain: string;
  apiVersion: string;
  storefrontAccessToken: string;
  /** Yeni dev dashboard: Client ID + Secret → client_credentials → Admin API (siparişler). Opsiyonel. */
  clientId?: string;
  clientSecret?: string;
}

interface StoredShopifySettings {
  shopDomain?: string;
  apiVersion?: string;
  storefrontAccessToken?: string;
  clientId?: string;
  clientSecret?: string;
}

const DEFAULT_API_VERSION = "2024-10";

function getSettingsFilePath() {
  return (
    process.env.SHOPIFY_SETTINGS_FILE ||
    path.join(process.cwd(), "data", "shopify-settings.json")
  );
}

/** Bütün cihazlarda ortak kopya (bkz. lib/ortak-kimlik-deposu). */
export const SHOPIFY_KIMLIK: KimlikTanimi = {
  ad: "shopify",
  dosyaYolu: getSettingsFilePath,
  gizli: ["storefrontAccessToken", "clientSecret"],
  acik: ["shopDomain", "apiVersion", "clientId"],
};

async function readStoredSettings(): Promise<StoredShopifySettings> {
  // Yalnız dosya yoksa boş; bozuksa yedek, o da yoksa HATA (anahtarlar boş dosyanın üstüne yazılmasın).
  // Ortak kayıt varsa o geçerli (başka bilgisayarda girilen bilgi burada da çalışsın).
  return ortaklaOku(SHOPIFY_KIMLIK, await ayarDosyasiOku<StoredShopifySettings>(getSettingsFilePath()));
}

async function writeStoredSettings(settings: StoredShopifySettings) {
  // Geçici dosya + yeniden adlandırma: yazarken çökme yarım dosya bırakmaz; önceki iyi kopya yedekte.
  await ayarDosyasiYaz(getSettingsFilePath(), settings);
  await ortagaYaz(SHOPIFY_KIMLIK, settings);
}

export async function getShopifyCredentials(): Promise<ShopifyCredentials> {
  const settings = await readStoredSettings();
  const shopDomain = settings.shopDomain?.trim() ? magazaAdi(settings.shopDomain) : "";
  const apiVersion = settings.apiVersion?.trim() || DEFAULT_API_VERSION;
  const storefrontAccessToken = tryDecryptSecret(settings.storefrontAccessToken);
  const clientId = settings.clientId?.trim() || undefined;
  const clientSecret = tryDecryptSecret(settings.clientSecret) || undefined;

  if (!shopDomain) {
    throw new Error("Shopify mağaza alan adı eksik");
  }
  if (!storefrontAccessToken) {
    throw new Error(
      "Shopify Storefront API token eksik. Headless kanalı → Storefront API → Özel Erişim Belirteci'ni kopyalayıp buraya yapıştır."
    );
  }

  return { shopDomain, apiVersion, storefrontAccessToken, clientId, clientSecret };
}

export async function getPublicShopifySettings() {
  const settings = await readStoredSettings();
  const storefrontAccessToken = tryDecryptSecret(settings.storefrontAccessToken);
  const clientSecret = tryDecryptSecret(settings.clientSecret);

  return {
    shopDomain: settings.shopDomain ?? "",
    apiVersion: settings.apiVersion ?? DEFAULT_API_VERSION,
    hasStorefrontAccessToken: Boolean(storefrontAccessToken),
    storefrontAccessTokenMasked: maskSecret(storefrontAccessToken),
    clientId: settings.clientId ?? "",
    hasClientSecret: Boolean(clientSecret),
    clientSecretMasked: maskSecret(clientSecret),
  };
}

function magazaAdi(value: string): string {
  const domain = value.trim().replace(/^https:\/\//i, "").replace(/\/$/, "").toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new BaglantiAyariHatasi("Mağaza alan adını gir. Örneğin magaza.myshopify.com");
  }
  return domain;
}

export async function saveShopifySettings(input: {
  shopDomain: string;
  apiVersion?: string;
  storefrontAccessToken?: string;
  clientId?: string;
  clientSecret?: string;
}) {
  const current = await readStoredSettings();
  const shopDomain = magazaAdi(input.shopDomain);
  const degisti = current.shopDomain?.trim().toLowerCase() !== shopDomain;
  if (degisti && current.storefrontAccessToken && !input.storefrontAccessToken?.trim()) {
    throw new BaglantiAyariHatasi("Mağaza değişti. Yeni mağazanın erişim anahtarını gir.");
  }
  const next: StoredShopifySettings = {
    ...current,
    shopDomain,
    apiVersion: input.apiVersion?.trim() || current.apiVersion || DEFAULT_API_VERSION,
  };
  if (input.storefrontAccessToken?.trim()) {
    next.storefrontAccessToken = encryptSecret(input.storefrontAccessToken.trim());
  }
  const clientId = input.clientId?.trim() ?? (degisti ? undefined : current.clientId);
  if (degisti || clientId !== current.clientId) {
    // Farklı mağazaya veya uygulamaya eski sipariş anahtarı taşınmaz.
    if (clientId && !input.clientSecret?.trim() && (current.clientSecret || degisti)) {
      throw new BaglantiAyariHatasi("Yeni sipariş bağlantısı için gizli anahtarı gir veya isteğe bağlı istemci kimliğini boş bırak.");
    }
    delete next.clientSecret;
  }
  next.clientId = clientId || undefined;
  if (input.clientSecret?.trim()) {
    if (!next.clientId) throw new BaglantiAyariHatasi("Gizli anahtarla birlikte istemci kimliğini gir.");
    next.clientSecret = encryptSecret(input.clientSecret.trim());
  }
  await writeStoredSettings(next);
}

export async function clearShopifyAccessToken() {
  const current = await readStoredSettings();
  delete current.storefrontAccessToken;
  await writeStoredSettings(current);
}
