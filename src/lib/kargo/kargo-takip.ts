import os from "node:os";
import { onayiKapat } from "./kargo-onay";
import { remotePrisma } from "@/lib/prisma";
import {
  hepsijetTakipAdresi,
  hepsijetTakipCoz,
  kargoOlaylariOku,
  kargoSonDurumMu,
  kuryeAldiMi,
  type CozulenTakip,
} from "@/core/kargo-gonderisi";
import { HepsijetClient } from "@/services/hepsijet-client";
import { hepsijetKimligi } from "@/services/hepsijet-settings";
import { ShopifyClient } from "@/services/shopify-client";
import { getShopifyCredentials } from "@/services/shopify-settings";
import { takiptekiGonderiler, type GonderiSatiri } from "./kargo-gonderileri";
import { eskiGonderileriBenimse } from "./kargo-benimse";
import { hepsijetHesabiOku } from "./hepsijet-hesap";
import { kilitAl, kilitBirak } from "./kilit";

/**
 * KARGO TAKİBİ — uygulamadan açılan HepsiJet gönderilerinin durumunu çeker ve Shopify'ı
 * Berke'nin elle yaptığı gibi işaretler (onay 19 Kas 2026):
 *  • Kurye paketi alınca (ACCEPTED ve sonrası) → Shopify'da gönderim: takip no = barkod, şirket
 *    "Other", HepsiJet takip bağlantısı, müşteriye bildirim AÇIK.
 *  • HepsiJet "teslim edildi" deyince → gönderime DELIVERED olayı.
 *  • TEST ORTAMI gönderisi Shopify'a ASLA yazılmaz (gerçek müşteriye sahte takip maili gitmesin).
 *
 * Mac ve Windows aynı anda açık olabilir: Shopify adımı satırı koşullu güncellemeyle SAHİPLENEREK
 * yapılır (çift gönderim / çift teslim olayı olmasın). Durum yazımı yalnız değişen satıra yapılır.
 *
 * Her turun başında panelden açılmış, Shopify'da HepsiJet barkoduyla gönderilmiş ama teslim
 * işaretlenmemiş siparişler de takibe alınır (`kargo-benimse`, 8 Ara 2026) — yalnız bulut
 * veritabanında (test sunucusunun yerel kopyası gerçek siparişleri benimsemesin).
 */

const TUR_ARALIGI_MS = 10 * 60_000;
const ILK_GECIKME_MS = 2 * 60_000;
const DILIM = 50;
const SAHIPLIK_OMRU_MS = 10 * 60_000;
/** Shopify'a bilerek yazılmayan gönderi (başka takip numarasıyla zaten gönderilmiş vb.). */
export const SHOPIFY_ATLA = "atla";

const g = globalThis as unknown as { __MLHUB_KARGO_TAKIP__?: boolean; __MLHUB_KARGO_TURU__?: Promise<KargoTuruSonucu> };

export function startKargoTakibi(): void {
  if (g.__MLHUB_KARGO_TAKIP__) return;
  g.__MLHUB_KARGO_TAKIP__ = true;
  const calistir = () => void kargoTakibiTuru().catch(() => {});
  setTimeout(() => {
    calistir();
    setInterval(calistir, TUR_ARALIGI_MS);
  }, ILK_GECIKME_MS);
}

export interface KargoTuruSonucu {
  sorgulanan: number;
  degisen: number;
  shopifyGonderildi: number;
  shopifyTeslim: number;
  /** Panelden açılmış olup bu turda takibe alınan gönderi sayısı. */
  benimsenen: number;
}

/** Tek tur (aynı anda ikinci tur başlamaz; çağıran süren turu bekler). */
export function kargoTakibiTuru(): Promise<KargoTuruSonucu> {
  if (g.__MLHUB_KARGO_TURU__) return g.__MLHUB_KARGO_TURU__;
  const is = tur().finally(() => {
    g.__MLHUB_KARGO_TURU__ = undefined;
  });
  g.__MLHUB_KARGO_TURU__ = is;
  return is;
}

async function tur(): Promise<KargoTuruSonucu> {
  const sonuc: KargoTuruSonucu = { sorgulanan: 0, degisen: 0, shopifyGonderildi: 0, shopifyTeslim: 0, benimsenen: 0 };
  let kimlik;
  try {
    kimlik = await hepsijetKimligi();
  } catch {
    return sonuc; // HepsiJet kurulu değil
  }
  sonuc.benimsenen = await benimsemeAdimi(kimlik.ortam);

  const satirlar = await takiptekiGonderiler();
  if (satirlar.length === 0) return sonuc;
  // Yalnız şu an seçili ortamın gönderileri sorgulanabilir (öbürünün oturumu yok).
  const izlenecek = satirlar.filter((s) => s.environment === kimlik.ortam && !kargoSonDurumMu(s.status));
  const hj = new HepsijetClient(kimlik);
  const guncel = new Map(satirlar.map((s) => [s.barcode, s]));
  let takipHatasi: unknown;
  for (let i = 0; i < izlenecek.length; i += DILIM) {
    const dilim = izlenecek.slice(i, i + DILIM);
    let cozulen: Map<string, CozulenTakip>;
    try {
      const yanit = await hj.takip(dilim.map((s) => s.barcode));
      const veri = yanit as { status?: unknown; data?: unknown } | null;
      if (!Array.isArray(veri?.data) || (veri.status && veri.status !== "OK")) throw new Error("Geçersiz takip yanıtı");
      cozulen = hepsijetTakipCoz(yanit);
    } catch (error) {
      // Bir grubun kesintisi diğer barkodların takibini engellemesin.
      takipHatasi = error;
      for (const s of dilim) guncel.delete(s.barcode);
      continue;
    }
    sonuc.sorgulanan += dilim.length;
    for (const s of dilim) {
      const t = cozulen.get(s.barcode);
      if (!t) continue; // kurye henüz almadı → "olusturuldu" kalır
      const yeni = await durumuYaz(s, t);
      if (yeni) {
        if (s.status === "dogrulama") await onayiKapat(s.externalOrderId);
        guncel.set(s.barcode, yeni);
        sonuc.degisen++;
      }
    }
  }

  if (takipHatasi && !sonuc.sorgulanan) throw takipHatasi;
  if (takipHatasi) console.warn("[kargo] Bazı barkodlar sorgulanamadı, sonraki turda yeniden denenecek.");

  // Shopify adımları — yalnız CANLI ortamın standart gönderileri.
  const shopifyIsi = [...guncel.values()].filter(
    (s) => s.environment === "prod" && s.kind === "STD" && s.platform === "shopify" && s.shopifyFulfillmentId !== SHOPIFY_ATLA &&
      ((kuryeAldiMi(s.status) && !gercekGonderimMi(s.shopifyFulfillmentId)) ||
        (s.status === "teslim" && gercekGonderimMi(s.shopifyFulfillmentId) && s.shopifyDeliveredAtMs == null))
  );
  if (shopifyIsi.length === 0) return sonuc;
  let shopify: ShopifyClient;
  try {
    shopify = new ShopifyClient(await getShopifyCredentials());
  } catch {
    return sonuc;
  }
  for (const s of shopifyIsi) {
    try {
      if (!gercekGonderimMi(s.shopifyFulfillmentId)) {
        if (await shopifyGonderildiIsaretle(shopify, s)) sonuc.shopifyGonderildi++;
      } else if (await shopifyTeslimIsaretle(shopify, s)) {
        sonuc.shopifyTeslim++;
      }
    } catch {
      /* satır bazında; sonraki tur yeniden dener */
    }
  }
  return sonuc;
}

/**
 * Panelden açılmış gönderileri takibe al. İsteğe bağlı adım: hata turu DURDURMAZ. Yalnız canlı
 * HepsiJet + bulut veritabanı (testte `MLHUB_KARGO_BENIMSE=1`).
 */
async function benimsemeAdimi(ortam: string): Promise<number> {
  const bulut = Boolean(process.env.TURSO_DATABASE_URL?.trim()) || process.env.MLHUB_KARGO_BENIMSE === "1";
  if (ortam !== "prod" || !bulut) return 0;
  try {
    const hesap = await hepsijetHesabiOku();
    if (!hesap) return 0;
    const shopify = new ShopifyClient(await getShopifyCredentials());
    return (await eskiGonderileriBenimse(shopify, hesap.barkodOnEki)).length;
  } catch (hata) {
    console.warn("[kargo] Panelden açılan gönderiler okunamadı:", hata instanceof Error ? hata.message : hata);
    return 0;
  }
}

function gercekGonderimMi(id: string | null | undefined): id is string {
  return Boolean(id?.startsWith("gid://"));
}

/** Değiştiyse yazar ve yeni satırı döner; değişmediyse null. */
async function durumuYaz(s: GonderiSatiri, t: CozulenTakip): Promise<GonderiSatiri | null> {
  if (s.lastEventAtMs != null && t.sonOlayAni != null && t.sonOlayAni < s.lastEventAtMs) return null;
  if (kuryeAldiMi(s.status) && t.durum === "olusturuldu") return null;
  if (s.status === "dogrulama" && !t.ham) return null;
  const eskiOlaylar = kargoOlaylariOku(s.eventsJson);
  const olaylar = t.olaylar.length >= eskiOlaylar.length ? t.olaylar : eskiOlaylar;
  const eventsJson = JSON.stringify(olaylar);
  if (s.status === t.durum && s.statusText === t.metin && s.carrierStatus === t.ham && (s.eventsJson ?? "[]") === eventsJson) {
    return null;
  }
  const simdi = Date.now();
  const data = {
    status: t.durum,
    statusText: t.metin,
    carrierStatus: t.ham,
    lastEventAtMs: t.sonOlayAni ?? s.lastEventAtMs,
    lastCheckedAtMs: simdi,
    eventsJson,
    updatedAtMs: simdi,
  };
  // Takip isteği sürerken iptal edilmiş veya başka cihazda ilerlemiş gönderiyi ezme.
  const r = await remotePrisma.cargoShipment.updateMany({
    where: { id: s.id, status: s.status, updatedAtMs: s.updatedAtMs, cancelledAtMs: null },
    data,
  });
  return r.count === 1 ? { ...s, ...data } : null;
}

function shopifyGid(externalOrderId: string): string {
  return `gid://shopify/Order/${externalOrderId.replace(/^sh-/, "")}`;
}

/** Satırı bu bilgisayar adına sahiplen (Shopify adımı tek makinede yapılsın). */
async function sahiplen(s: GonderiSatiri): Promise<boolean> {
  const simdi = Date.now();
  const etiket = `sahip:${os.hostname()}:${simdi}`;
  // Çökmüş bir sahiplik (10 dk'dan eski) serbest bırakılır.
  const eski = s.shopifyFulfillmentId?.startsWith("sahip:") ? Number(s.shopifyFulfillmentId.split(":").at(-1)) : null;
  const where =
    eski != null && Number.isFinite(eski) && simdi - eski > SAHIPLIK_OMRU_MS
      ? { barcode: s.barcode, shopifyFulfillmentId: s.shopifyFulfillmentId }
      : { barcode: s.barcode, shopifyFulfillmentId: null };
  const r = await remotePrisma.cargoShipment.updateMany({
    where: { ...where, status: s.status, cancelledAtMs: null },
    data: { shopifyFulfillmentId: etiket },
  });
  return r.count === 1;
}

async function shopifyGonderildiIsaretle(shopify: ShopifyClient, s: GonderiSatiri): Promise<boolean> {
  if (!(await sahiplen(s))) return false;
  const birak = (hata: string | null, id: string | null = null, ek: Partial<GonderiSatiri> = {}) =>
    remotePrisma.cargoShipment.update({
      where: { barcode: s.barcode },
      data: { shopifyFulfillmentId: id, shopifyError: hata, updatedAtMs: Date.now(), ...ek },
    });
  try {
    const bilgi = await shopify.kargoBilgisi(shopifyGid(s.externalOrderId));
    if (!bilgi) {
      await birak("Sipariş Shopify'da bulunamadı.", SHOPIFY_ATLA);
      return false;
    }
    // Berke aynı barkodla elle işaretlediyse onu benimse.
    const ayni = bilgi.gonderimler.find((x) => x.takipNo?.trim() === s.barcode);
    if (ayni) {
      await birak(null, ayni.id, { shopifyShippedAtMs: Date.now() });
      return true;
    }
    if (bilgi.iptal || bilgi.acikGonderimEmirleri.length === 0) {
      await birak(
        bilgi.iptal ? "Sipariş Shopify'da iptal edilmiş." : "Shopify'da başka takip numarasıyla gönderilmiş.",
        SHOPIFY_ATLA
      );
      return false;
    }
    const id = await shopify.gonderimAc({
      gonderimEmirleri: bilgi.acikGonderimEmirleri,
      takipNo: s.barcode,
      takipUrl: hepsijetTakipAdresi(s.barcode),
      musteriyeBildir: true,
    });
    await birak(null, id, { shopifyShippedAtMs: Date.now() });
    console.info(`[kargo] Shopify'da gönderildi işaretlendi: ${s.orderNumber} → ${s.barcode}`);
    return true;
  } catch (hata) {
    await birak("Shopify'a yazılamadı, tekrar denenecek.").catch(() => {});
    console.error(`[kargo] Shopify gönderim işareti başarısız (${s.orderNumber}):`, hata instanceof Error ? hata.message : hata);
    return false;
  }
}

/**
 * Teslim işaretini bu bilgisayar adına sahiplen (iki masaüstü aynı turda DELIVERED olayını iki kez
 * yazmasın → müşteriye iki "teslim edildi" maili). Geçici `AppSetting` satırı; iş bitince silinir,
 * çökmüş sahiplik 10 dk sonra devralınır.
 */
async function shopifyTeslimIsaretle(shopify: ShopifyClient, s: GonderiSatiri): Promise<boolean> {
  const sahip = await kilitAl(`kargo.teslim.${s.barcode}`, SAHIPLIK_OMRU_MS);
  if (!sahip) return false;
  try {
    // Sahiplenene kadar başka bilgisayar bitirmiş olabilir.
    const taze = await remotePrisma.cargoShipment.findUnique({ where: { barcode: s.barcode }, select: { shopifyDeliveredAtMs: true, status: true, shopifyFulfillmentId: true } });
    if (!taze || taze.status !== "teslim" || taze.shopifyDeliveredAtMs != null ||
        taze.shopifyFulfillmentId !== s.shopifyFulfillmentId) return false;
    return await teslimYaz(shopify, s);
  } finally {
    await kilitBirak(sahip);
  }
}

async function teslimYaz(shopify: ShopifyClient, s: GonderiSatiri): Promise<boolean> {
  const id = s.shopifyFulfillmentId as string;
  try {
    await shopify.teslimEdildiIsaretle(id, new Date(s.lastEventAtMs ?? Date.now()));
  } catch (hata) {
    // Zaten teslim işaretliyse Shopify yine hata verebilir → durumu sorup karar ver.
    const bilgi = await shopify.kargoBilgisi(shopifyGid(s.externalOrderId)).catch(() => null);
    const zaten = bilgi?.gonderimler.find((x) => x.id === id)?.teslimEdildi === true;
    if (!zaten) {
      await remotePrisma.cargoShipment.update({
        where: { barcode: s.barcode },
        data: { shopifyError: "Teslim işareti Shopify'a yazılamadı, tekrar denenecek.", updatedAtMs: Date.now() },
      });
      console.error(`[kargo] Shopify teslim işareti başarısız (${s.orderNumber}):`, hata instanceof Error ? hata.message : hata);
      return false;
    }
  }
  await remotePrisma.cargoShipment.update({
    where: { barcode: s.barcode },
    data: { shopifyDeliveredAtMs: Date.now(), shopifyError: null, updatedAtMs: Date.now() },
  });
  console.info(`[kargo] Shopify'da teslim edildi işaretlendi: ${s.orderNumber}`);
  return true;
}
