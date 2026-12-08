import { randomUUID } from "node:crypto";
import { remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { batchWriteDurumu } from "@/lib/libsql-batch";
import { siparisKimligi } from "@/core/order-line-cost";
import type { ShopifyClient, ShopifyOrder } from "@/services/shopify-client";

/**
 * PANELDEN AÇILMIŞ HEPSIJET GÖNDERİLERİNİ BENİMSE (Berke onayı, 8 Ara 2026).
 *
 * Berke kargoyu HepsiJet panelinden açıp Shopify'da elle "gönderildi" işaretliyordu; teslim
 * işareti çoğu zaman eksik kalıyordu (8 Ara: 9 sipariş HepsiJet'te teslim, Shopify'da değil).
 * Panelden açılan gönderiler de entegrasyon API'sinden takip edilebiliyor (ölçüldü) → Shopify'da
 * HepsiJet barkoduyla gönderilmiş ama teslim işaretlenmemiş sipariş `CargoShipment`'a eklenir,
 * takip turu (`kargo-takip`) teslimi Shopify'a yazar.
 *
 * ⚠️ Burada HepsiJet'te HİÇBİR gönderi iptal edilmez/açılmaz ve Shopify'a YAZILMAZ — yalnız kayıt
 * eklenir. Bilinen barkod ya da zaten gönderisi kayıtlı sipariş atlanır.
 */

const PLATFORM = "shopify";

export interface BenimsemeAdayi {
  /** Shopify sipariş kimliği (gid). */
  siparisId: string;
  siparisNo: string;
  barkod: string;
  siparisAni: number;
}

export interface BenimsenecekGonderi {
  siparisId: string;
  siparisNo: string;
  barkod: string;
  siparisAni: number;
  /** Shopify'daki gönderim kimliği; sipariş Shopify'da henüz gönderilmemişse null. */
  shopifyGonderimId: string | null;
}

/** Barkod bizim HepsiJet barkodumuz mu (ön ek + rakamlar — panel 11-13 rakam üretiyor). */
export function hepsijetBarkoduMu(takipNo: string | null | undefined, onEk: string): takipNo is string {
  const ek = onEk.trim().toUpperCase();
  if (!/^[A-Z0-9]{3}$/.test(ek) || !takipNo) return false;
  return new RegExp(`^${ek}\\d{8,16}$`).test(takipNo.trim());
}

/**
 * SAF: Shopify'da HepsiJet barkoduyla gönderilmiş, teslim işaretlenmemiş, henüz kaydı olmayan
 * siparişler. İptal edilmiş, başka kargo firmasıyla gönderilmiş ya da teslim işaretli olan atlanır.
 */
export function benimsenecekler(
  siparisler: Pick<ShopifyOrder, "id" | "name" | "createdAt" | "cancelledAt" | "fulfillmentStatus" | "delivered" | "trackingNumber">[],
  onEk: string,
  bilinenBarkodlar: ReadonlySet<string>,
  bilinenSiparisler: ReadonlySet<string>
): BenimsemeAdayi[] {
  const sonuc: BenimsemeAdayi[] = [];
  const gorulen = new Set<string>();
  for (const o of siparisler) {
    if (o.cancelledAt || o.delivered) continue;
    if (o.fulfillmentStatus !== "FULFILLED" && o.fulfillmentStatus !== "PARTIALLY_FULFILLED") continue;
    if (!hepsijetBarkoduMu(o.trackingNumber, onEk)) continue;
    const barkod = o.trackingNumber.trim();
    if (bilinenBarkodlar.has(barkod) || gorulen.has(barkod)) continue;
    if (bilinenSiparisler.has(siparisKimligi(PLATFORM, o.id))) continue;
    gorulen.add(barkod);
    const an = Date.parse(o.createdAt);
    sonuc.push({ siparisId: o.id, siparisNo: o.name, barkod, siparisAni: Number.isFinite(an) ? an : Date.now() });
  }
  return sonuc;
}

/** Kayıtlı (iptal edilmemiş) gönderilerin barkodları ve sipariş kimlikleri. */
export async function bilinenGonderiler(): Promise<{ barkodlar: Set<string>; siparisler: Set<string> }> {
  await ensureRuntimeSchema();
  const satirlar = await remotePrisma.cargoShipment.findMany({
    where: { platform: PLATFORM },
    select: { barcode: true, externalOrderId: true, status: true },
  });
  return {
    barkodlar: new Set(satirlar.map((s) => s.barcode)),
    siparisler: new Set(satirlar.filter((s) => s.status !== "iptal").map((s) => s.externalOrderId)),
  };
}

/**
 * Gönderileri `CargoShipment`'a ekle (aynı barkod varsa dokunmaz). Tek istekte yazılır; yerel
 * veritabanında sıralı yola düşer. Dönen: eklenmeye çalışılan satır sayısı.
 */
export async function gonderileriKaydet(liste: BenimsenecekGonderi[], simdi = Date.now()): Promise<number> {
  if (liste.length === 0) return 0;
  await ensureRuntimeSchema();
  const satirlar = liste.map((g) => ({
    id: `cs_${randomUUID().replace(/-/g, "")}`,
    platform: PLATFORM,
    externalOrderId: siparisKimligi(PLATFORM, g.siparisId),
    orderNumber: g.siparisNo,
    carrier: "hepsijet",
    environment: "prod",
    kind: "STD",
    barcode: g.barkod,
    status: "olusturuldu",
    shopifyFulfillmentId: g.shopifyGonderimId,
    shopifyShippedAtMs: g.shopifyGonderimId ? simdi : null,
    createdAtMs: g.siparisAni,
    updatedAtMs: simdi,
  }));
  const durum = await batchWriteDurumu(
    satirlar.map((s) => ({
      sql: `INSERT INTO "CargoShipment" ("id","platform","externalOrderId","orderNumber","carrier","environment","kind","barcode","status","shopifyFulfillmentId","shopifyShippedAtMs","createdAtMs","updatedAtMs")
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT("barcode") DO NOTHING`,
      args: [s.id, s.platform, s.externalOrderId, s.orderNumber, s.carrier, s.environment, s.kind, s.barcode, s.status, s.shopifyFulfillmentId, s.shopifyShippedAtMs, s.createdAtMs, s.updatedAtMs],
    })),
    30_000
  );
  if (durum === "ok") return satirlar.length;
  if (durum === "basarisiz") throw new Error("Kargo kayıtları yazılamadı.");
  // Yerel veritabanı (test / gömülü replika): az satır, sıralı yaz.
  for (const s of satirlar) {
    await remotePrisma.cargoShipment.create({ data: s }).catch((e: unknown) => {
      if ((e as { code?: string })?.code !== "P2002") throw e; // aynı barkod zaten var
    });
  }
  return satirlar.length;
}

/**
 * Shopify'da HepsiJet barkoduyla "gönderildi" işaretli, teslim işaretlenmemiş siparişleri takibe
 * al. Yalnız okuma yapar (Shopify + kendi tablomuz) ve kayıt ekler.
 */
export async function eskiGonderileriBenimse(shopify: ShopifyClient, onEk: string, gunSayisi = 30): Promise<BenimsenecekGonderi[]> {
  const [siparisler, bilinen] = await Promise.all([shopify.listOrders({ sinceDays: gunSayisi }), bilinenGonderiler()]);
  const adaylar = benimsenecekler(siparisler, onEk, bilinen.barkodlar, bilinen.siparisler);
  const liste: BenimsenecekGonderi[] = [];
  for (const a of adaylar) {
    const bilgi = await shopify.kargoBilgisi(a.siparisId).catch(() => null);
    const gonderim = bilgi?.gonderimler.find((x) => x.takipNo?.trim() === a.barkod);
    if (!gonderim || gonderim.teslimEdildi) continue;
    liste.push({ ...a, shopifyGonderimId: gonderim.id });
  }
  await gonderileriKaydet(liste);
  if (liste.length > 0) {
    console.info(`[kargo] Panelden açılmış ${liste.length} gönderi takibe alındı: ${liste.map((x) => x.siparisNo).join(", ")}`);
  }
  return liste;
}
