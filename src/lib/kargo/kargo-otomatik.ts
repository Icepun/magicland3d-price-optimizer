import { siparisKimligi } from "@/core/order-line-cost";
import { processSingleton } from "@/core/printers/process-singleton";
import { KullaniciHatasi } from "@/lib/etiket/kullanici-hatasi";
import { remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import type { ShopifyOrder } from "@/services/shopify-client";
import { hepsijetKimligi } from "@/services/hepsijet-settings";
import { kargoGonderisiAc, kargoHazirligi, KargoMesgul, KargoDogrulamaGerekli, type KargoHazirligi, type KargoOlusturGirdisi } from "./hepsijet-gonder";
import { siparisinAcikGonderisi } from "./kargo-gonderileri";
import {
  OTO_BASLANGIC,
  OTO_KAPALI,
  durumAnahtari,
  durumCoz,
  eskiDurumlariBuda,
  hataYaz,
  onayBekleyenler,
  onayaDus,
  onayiKapat,
  type OtoDurum,
} from "./kargo-onay";

/**
 * OTOMATİK KARGO (Berke, 8 Ara 2026: "shopifydan gelen sipariş için hemen kargo açılmalı, eksik bilgi
 * varsa bana sorulmalı"). Sipariş taraması (90 sn, `order-watch`) her turda buraya Shopify listesini verir.
 *
 *  • Yalnız otomatik kargo ilk çalıştıktan SONRA gelen, ödenmiş, gönderilmemiş, iptal edilmemiş sipariş.
 *  • Siparişin HİÇ gönderi kaydı yoksa — iptal edilmiş gönderi de sayılır: Berke iptal ettiyse yeniden açılmaz.
 *  • Adres çözücü (`adres-coz`) her alandan EMİNSE gönderi açılır; değilse sipariş "onay" durumuna geçer:
 *    Siparişler'de uyarı + masaüstü ziline bildirim (telefona push gitmez). Berke iki sütunlu ekranda
 *    düzeltip açar. (Kas–Ara 2026'nın 88 siparişinde ölçüldü: 43'ü emin, 45'i sorulurdu.)
 *  • Sipariş 2 SAATTEN eskiyse açılmaz, sorulur: uygulama kapalıyken Berke gönderiyi HepsiJet panelinden
 *    açmış olabilir; HepsiJet API'si siparişe göre gönderi aramaya izin vermiyor ve fazladan açılan
 *    gönderi için kurye boşuna gelir.
 *  • Etiket BASILMAZ (Berke basar). Shopify'a bu adımda yazılmaz (kurye alınca takip turu yazar).
 *  • Yalnız canlı HepsiJet + bulut veritabanı: test sunucusu gerçek siparişe gönderi açmasın.
 *  • HepsiJet hata verirse 5 dk arayla 3 kez denenir, sonra sorulur.
 */

export const TAZELIK_MS = 2 * 60 * 60_000;
export const MAKS_DENEME = 3;
export const DENEME_ARASI_MS = 5 * 60_000;
/** Bir turda en çok bu kadar siparişe bakılır (tarama turu uzamasın; kalanı sonraki tur). */
const TUR_BASINA = 3;
const BUDAMA_ARALIGI_MS = 6 * 60 * 60_000;

export const GEC_KALDI_NEDENI = "Kendiliğinden açılmadı, kontrol edip oluştur.";

const PLATFORM = "shopify";
const kimligi = (o: { id: string }) => siparisKimligi(PLATFORM, o.id);
const gonderilmedi = (o: ShopifyOrder) => (o.fulfillmentStatus ?? "").toUpperCase() === "UNFULFILLED";

const bellek = processSingleton("kargoOtomatik_bellek", () => ({
  /** Bu süreçte bir daha bakılmayacak siparişler (gönderisi var / onayda / başlangıçtan eski). */
  islenmis: new Set<string>(),
  /** Onay bekleyenler — gönderilir ya da iptal edilirse onay kendiliğinden kalkar. */
  onayda: new Set<string>(),
  baslangic: null as number | null,
  onaydakilerOkundu: false,
  sonBudama: 0,
  calisiyor: false,
}));

/** Testler için. */
export function otomatikKargoBelleginiSifirla(): void {
  bellek.islenmis.clear();
  bellek.onayda.clear();
  bellek.baslangic = null;
  bellek.onaydakilerOkundu = false;
  bellek.sonBudama = 0;
  bellek.calisiyor = false;
}

/** Bulut veritabanı (ya da açık izin) — test sunucusunun yerel kopyasında çalışmaz. */
function etkinMi(): boolean {
  if (process.env.MLHUB_KARGO_OTOMATIK === "0") return false;
  return process.env.MLHUB_KARGO_OTOMATIK === "1" || Boolean(process.env.TURSO_DATABASE_URL);
}

/** SAF: otomatik kargoya aday siparişler (ağ/veritabanı yok). */
export function otomatikAdaylari(siparisler: readonly ShopifyOrder[], baslangicMs: number, bilinen: ReadonlySet<string>): ShopifyOrder[] {
  return siparisler.filter((o) => {
    if (o.cancelledAt) return false;
    if ((o.financialStatus ?? "").toUpperCase() !== "PAID") return false;
    if (!gonderilmedi(o)) return false;
    const t = Date.parse(o.createdAt);
    if (!Number.isFinite(t) || t < baslangicMs) return false;
    return !bilinen.has(kimligi(o));
  });
}

export type OtoKarar =
  | { tur: "ac"; alici: KargoOlusturGirdisi["alici"] }
  | { tur: "onay"; neden: string }
  | { tur: "atla" };

/** SAF: kargo hazırlığına bakıp ne yapılacağına karar ver. */
export function otomatikKarar(h: KargoHazirligi): OtoKarar {
  if (h.siparis.iptal || h.siparis.shopifydaGonderildi || h.acikGonderi) return { tur: "atla" };
  if (!h.hesapHazir || h.ortam !== "prod") return { tur: "atla" };
  const o = h.oneri;
  const nedenler = [...new Set(Object.values(o.kontrol).filter((x): x is string => Boolean(x)))];
  if (nedenler.length > 0) return { tur: "onay", neden: nedenler.join(" ") };
  if (!o.ad || !o.soyad || !o.telefon || !o.il || !o.ilce || o.acikAdres.trim().length < 10) {
    return { tur: "onay", neden: "Adres eksik." };
  }
  if (h.icerik.length === 0) return { tur: "onay", neden: "Siparişte kargolanacak ürün yok." };
  return {
    tur: "ac",
    alici: { ad: o.ad, soyad: o.soyad, telefon: o.telefon, il: o.il, ilce: o.ilce, mahalle: o.mahalle || null, adres: o.acikAdres },
  };
}

export interface OtoTurSonucu {
  acilan: string[];
  onaya: string[];
  hata: number;
}

/** Otomatik kargonun başlangıç anı — ilk çalışan bilgisayar yazar, sonrakiler onu okur. */
async function baslangicHazirla(simdi: number): Promise<number> {
  await remotePrisma.$executeRawUnsafe(
    `INSERT INTO "AppSetting" ("key", "value") VALUES (?, ?) ON CONFLICT("key") DO NOTHING`,
    OTO_BASLANGIC,
    String(simdi)
  );
  const k = await remotePrisma.appSetting.findUnique({ where: { key: OTO_BASLANGIC } });
  const n = Number(k?.value);
  return Number.isFinite(n) ? n : simdi;
}

export async function otomatikKargoTuru(siparisler: readonly ShopifyOrder[], simdi = Date.now()): Promise<OtoTurSonucu> {
  const sonuc: OtoTurSonucu = { acilan: [], onaya: [], hata: 0 };
  if (!etkinMi() || bellek.calisiyor) return sonuc;
  bellek.calisiyor = true;
  try {
    let ortam;
    try {
      ortam = (await hepsijetKimligi()).ortam;
    } catch {
      return sonuc; // HepsiJet bağlı değil
    }
    if (ortam !== "prod") return sonuc;
    await ensureRuntimeSchema();
    if (bellek.baslangic == null) bellek.baslangic = await baslangicHazirla(simdi);
    if (!bellek.onaydakilerOkundu) {
      for (const k of Object.keys(await onayBekleyenler())) bellek.onayda.add(k);
      bellek.onaydakilerOkundu = true;
    }

    // Onaydaki sipariş başka yoldan gönderildi / iptal edildi → uyarı kalksın.
    for (const o of siparisler) {
      const k = kimligi(o);
      if (bellek.onayda.has(k) && (o.cancelledAt || !gonderilmedi(o))) {
        await onayiKapat(k);
        bellek.onayda.delete(k);
      }
    }

    const adaylar = otomatikAdaylari(siparisler, bellek.baslangic, bellek.islenmis);
    if (adaylar.length > 0) await adaylariIsle(adaylar, simdi, sonuc);

    if (simdi - bellek.sonBudama > BUDAMA_ARALIGI_MS) {
      bellek.sonBudama = simdi;
      await eskiDurumlariBuda(simdi).catch(() => 0);
    }
  } catch (e) {
    console.warn("[kargo] otomatik kargo turu tamamlanamadı:", e instanceof Error ? e.message : e);
  } finally {
    bellek.calisiyor = false;
  }
  return sonuc;
}

async function adaylariIsle(adaylar: ShopifyOrder[], simdi: number, sonuc: OtoTurSonucu): Promise<void> {
  const kimlikler = adaylar.map(kimligi);
  // Tek sorgu: aç/kapa ayarı, başlangıç anı (yeniden açılınca değişir), adayların durumları.
  const ayarlar = await remotePrisma.appSetting.findMany({
    where: { key: { in: [OTO_KAPALI, OTO_BASLANGIC, ...kimlikler.map(durumAnahtari)] } },
  });
  const harita = new Map(ayarlar.map((a) => [a.key, a.value]));
  if (harita.get(OTO_KAPALI) === "1") return; // kapalı — belleğe işlenmez, açılınca yeniden bakılır
  const baslangic = Number(harita.get(OTO_BASLANGIC));
  if (Number.isFinite(baslangic)) bellek.baslangic = baslangic;

  // İptal edilmiş olanlar dahil HER gönderi kaydı.
  const gonderisiOlan = new Set(
    (
      await remotePrisma.cargoShipment.findMany({
        where: { platform: PLATFORM, externalOrderId: { in: kimlikler } },
        select: { externalOrderId: true },
      })
    ).map((g) => g.externalOrderId)
  );

  let bakilan = 0;
  for (const o of adaylar) {
    const k = kimligi(o);
    if (Date.parse(o.createdAt) < (bellek.baslangic ?? simdi) || gonderisiOlan.has(k)) {
      bellek.islenmis.add(k);
      continue;
    }
    const durum = durumCoz(harita.get(durumAnahtari(k)));
    if (durum?.d === "onay") {
      bellek.islenmis.add(k);
      bellek.onayda.add(k);
      continue;
    }
    if (durum?.d === "hata" && simdi - durum.an < DENEME_ARASI_MS) continue;
    if (bakilan >= TUR_BASINA) break;
    bakilan++;
    await tekSiparis(o, k, durum, simdi, sonuc);
  }
}

async function onayaAl(o: ShopifyOrder, k: string, neden: string, simdi: number, sonuc: OtoTurSonucu): Promise<void> {
  await onayaDus(k, { no: o.name, id: o.id, neden }, simdi);
  bellek.islenmis.add(k);
  bellek.onayda.add(k);
  sonuc.onaya.push(o.name);
  console.info(`[kargo] ${o.name} için kargo onayı gerekiyor`);
}

async function tekSiparis(o: ShopifyOrder, k: string, onceki: OtoDurum | null, simdi: number, sonuc: OtoTurSonucu): Promise<void> {
  if (simdi - Date.parse(o.createdAt) > TAZELIK_MS) return onayaAl(o, k, GEC_KALDI_NEDENI, simdi, sonuc);
  try {
    const karar = otomatikKarar(await kargoHazirligi(o.id));
    if (karar.tur === "atla") {
      bellek.islenmis.add(k);
      return;
    }
    if (karar.tur === "onay") return onayaAl(o, k, karar.neden, simdi, sonuc);
    const r = await kargoGonderisiAc({ siparisId: o.id, alici: karar.alici });
    bellek.islenmis.add(k);
    sonuc.acilan.push(o.name);
    console.info(`[kargo] Otomatik açıldı: ${o.name} → ${r.gonderi.barkod}`);
  } catch (e) {
    if (e instanceof KargoMesgul) return; // başka bilgisayar şu an açıyor — sonraki tur bakar
    sonuc.hata++;
    if (e instanceof KargoDogrulamaGerekli) return onayaAl(o, k, e.message, simdi, sonuc);
    // Gönderi başka yoldan açılmış olabilir ("zaten oluşturuldu").
    if (await siparisinAcikGonderisi(PLATFORM, o.id).catch(() => null)) {
      bellek.islenmis.add(k);
      return;
    }
    const mesaj = e instanceof KullaniciHatasi ? e.message : "Bağlantı sorunu.";
    console.warn(`[kargo] ${o.name} otomatik açılamadı: ${mesaj}`);
    const deneme = (onceki?.d === "hata" ? onceki.deneme : 0) + 1;
    if (deneme >= MAKS_DENEME) return onayaAl(o, k, `Otomatik açılamadı: ${mesaj}`, simdi, sonuc);
    await hataYaz(k, { an: simdi, no: o.name, id: o.id, deneme, mesaj });
  }
}
