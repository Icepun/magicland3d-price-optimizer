import type { UnifiedOrder } from "@/lib/api/orders";
import { fetchT } from "@/lib/api/http";
import { ortakKimlik } from "@/lib/kimlik";
import { trendyolDateToUtc } from "@core/trendyol-date";
import { buildTrendyolWindows } from "@core/trendyol-windows";
import { trendyolOrderId } from "@core/trendyol-order-id";
import { anahtarListesi } from "@core/order-match";
import { TRENDYOL_STATUS_KINDS } from "@core/order-status-kind";
import { trendyolMikroIhracat } from "@core/mikro-ihracat";
import { siparisKomisyonKesri } from "@core/order-commission";
import { tyKalemHesabi } from "@core/ty-kesinti";
import { trendyolKargoBaglami } from "@core/siparis-kargo";
import { trendyolGecikmesi } from "@core/trendyol-gecikme";
import { trendyolKusurluIadeleri, type TyKusurluIade } from "@core/trendyol-kusurlu";
import {
  trendyolIadeDurumu,
  trendyolIadeleri,
  trendyolKismiIade,
  trendyolTalepleriniTopla,
  type TrendyolPaketIadesi,
  type TrendyolTalepSayfasi,
} from "@core/trendyol-iade";

// Bilgiler: masaüstünde girilen ortak kayıt (lib/kimlik); yoksa uygulamaya gömülü olanlar.
let SELLER = process.env.EXPO_PUBLIC_TRENDYOL_SELLER_ID;
let KEY = process.env.EXPO_PUBLIC_TRENDYOL_API_KEY;
let SECRET = process.env.EXPO_PUBLIC_TRENDYOL_API_SECRET;
let INTEGRATOR = process.env.EXPO_PUBLIC_TRENDYOL_INTEGRATOR || "SelfIntegration";

/** Ortak kayıt TAM ise onu kullan (yarım set gömülüyle karışıp hatalı istek atılmasın). */
async function kimligiYukle(): Promise<void> {
  const o = await ortakKimlik("trendyol");
  if (o.sellerId && o.apiKey && o.apiSecret) {
    SELLER = o.sellerId;
    KEY = o.apiKey;
    SECRET = o.apiSecret;
    INTEGRATOR = o.integratorName || "SelfIntegration";
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** ASCII string → base64 (RN'de Buffer yok; btoa varsa onu kullan). */
function base64(str: string): string {
  if (typeof globalThis.btoa === "function") return globalThis.btoa(str);
  let out = "";
  for (let i = 0; i < str.length; i += 3) {
    const a = str.charCodeAt(i);
    const b = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
    const c = i + 2 < str.length ? str.charCodeAt(i + 2) : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < str.length ? B64[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < str.length ? B64[c & 63] : "=";
  }
  return out;
}

interface TyOrder {
  /** Paket (shipmentPackage) id'si — aynı orderNumber bölününce her paket ayrı id alır. */
  id?: number | string;
  orderNumber?: string;
  orderDate?: number;
  status: string;
  customerFirstName?: string;
  customerLastName?: string;
  totalPrice?: number;
  grossAmount?: number;
  /** Mikro ihracat siparişi (yurt dışı müşteri) — bkz. @core/mikro-ihracat. */
  micro?: boolean;
  orderCountryCode?: string;
  /** Kargo takip numarası (masaüstü route.ts ile aynı kaynak). */
  cargoTrackingNumber?: number | string | null;
  cargoProviderName?: string | null;
  /** Hızlı teslimat işareti, söz verilen kargoya verme anı, paket geçmişi — kargo tarifesi için. */
  fastDelivery?: boolean;
  fastDeliveryType?: string;
  agreedDeliveryDate?: number;
  packageHistories?: unknown;
  lines?: {
    /** Satır kimliği — iade talebindeki `orderLine.id` ile aynı (masaüstü TrendyolOrderLine). */
    id?: number | string;
    lineId?: number | string;
    productName?: string;
    quantity?: number;
    barcode?: string;
    sku?: string;
    merchantSku?: string;
    price?: number;
    /** Bu satışa uygulanan komisyon oranı — YÜZDE (21, 13.2). */
    commission?: number;
    /** Satırın satış KDV oranı (%). */
    vatRate?: number;
  }[];
}

/**
 * Son 30 GÜNÜN siparişleri (masaüstü route.ts ile birebir): /orders statü filtresi YOK →
 * TÜM statüler gelir. Ama tek sayfa size:100 son-100'le sınırlı → 30 günde 100+ sipariş varsa
 * eksik çekerdi (kâr yanlış). Çözüm: 14 GÜNLÜK pencerelerle (Trendyol startDate/endDate aralık
 * limiti ≤2 hafta) tara + her pencerede sayfala; id'ye göre tekilleştir.
 */
export async function getTrendyolOrders(historyDays = 30): Promise<UnifiedOrder[]> {
  await kimligiYukle();
  if (!SELLER || !KEY || !SECRET) return [];
  const token = base64(`${KEY}:${SECRET}`);
  const ua = `${SELLER} - ${INTEGRATOR.replace(/[^a-zA-Z0-9]/g, "").slice(0, 30) || "SelfIntegration"}`;

  const safeDays = Math.max(1, Math.min(60, Math.trunc(historyDays)));
  const cutoff = (Math.floor(Date.now() / 86_400_000) - safeDays) * 86_400_000;
  const seen = new Set<string>();
  const orders: UnifiedOrder[] = [];

  /**
   * ⚠️ PENCERELER ORTAK ÇEKİRDEKTEN — masaüstüyle BİREBİR (`@core/trendyol-windows`).
   *
   * Burada tam 14 günlük dilim vardı; üstüne saat dilimi payı iki uçtan 3'er saat eklenince
   * açıklık 14 gün 6 saate çıkıyor, Trendyol da 2 haftayı aşan aralığı SESSİZCE kırpıp EN YENİ
   * saatleri atıyordu. Sonuç: son birkaç saatin Trendyol siparişleri telefonda HİÇ görünmüyordu —
   * listede, Panel cirosunda, hazırlık listesinde. (23 Eyl 2026 canlı ölçüm: 22:46 ve 22:57
   * siparişleri eksikti; masaüstü aynı hatayı 13 Ağu'da düzeltmişti ama düzeltme masaüstüne özel
   * bir dosyada kaldığı için telefona hiç ulaşmamıştı.)
   *
   * Pencereler PARALEL çekilir; sayfalama pencere içinde ardışık kalır. Tekilleştirme, sonuçlar
   * sıralı birleştirilirken `seen` ile yapılır.
   */
  const pencereler = buildTrendyolWindows(Date.now(), cutoff);
  const basliklar = { Authorization: `Basic ${token}`, Accept: "application/json", "User-Agent": ua };
  /**
   * İADE TALEPLERİ — masaüstüyle AYNI kural (`@core/trendyol-iade`). Trendyol iade edilen paketi
   * "Delivered" bırakıyor; iade yalnız bu uçta görünüyor. Siparişlerle aynı anda istenir; alınamazsa
   * siparişler etkilenmez, yalnız bu turda iade işlenmez.
   */
  const iadelerSozu: Promise<{
    iadeler: Map<string, TrendyolPaketIadesi>;
    kusurlular: Map<string, TyKusurluIade>;
    basarisiz?: boolean;
  }> = trendyolTalepleriniTopla(
    async (page, size) => {
      const res = await fetchT(
        `https://apigw.trendyol.com/integration/order/sellers/${SELLER}/claims?startDate=${cutoff}&endDate=${Date.now()}&page=${page}&size=${size}`,
        { headers: basliklar }
      );
      if (!res.ok) throw new Error(`Trendyol iade talepleri: HTTP ${res.status}`);
      return (await res.json()) as TrendyolTalepSayfasi;
    }
  )
    // Satıcı kusurlu iadeler → kusurlu ürün bedeli (masaüstüyle aynı çekirdek).
    .then((talepler) => ({ iadeler: trendyolIadeleri(talepler), kusurlular: trendyolKusurluIadeleri(talepler) }))
    // Boş liste "iade yok" demek DEĞİL: bilgi alınamadı → siparişler işaretlenir, geçmişe yazılmaz.
    .catch(() => ({ iadeler: new Map<string, TrendyolPaketIadesi>(), kusurlular: new Map<string, TyKusurluIade>(), basarisiz: true }));
  const perChunk = await Promise.all(
    pencereler.map(async ({ startDate, endDate }) => {
      const rows: { key: string; o: TyOrder }[] = [];
      for (let pageNo = 0; pageNo < 50; pageNo++) {
        const res = await fetchT(
          // Sınırlar `buildTrendyolWindows` içinde iki uçtan 3'er saat genişletilmiş hâlde gelir
          // (Trendyol duvar saati düzlemi) ve açıklık 14 günü AŞMAZ.
          // v2 uç: eski sipariş ucu 15 Ekim 2026'da kapanıyor; masaüstü v0.19.202'den beri bunu
          // kullanıyor (gövde aynı).
          `https://apigw.trendyol.com/integration/order/sellers/${SELLER}/v2/orders?page=${pageNo}&size=100&startDate=${startDate}&endDate=${endDate}&orderByField=PackageLastModifiedDate&orderByDirection=DESC`,
          { headers: basliklar }
        );
        if (!res.ok) throw new Error(`Trendyol siparişler: HTTP ${res.status}`);
        const json = (await res.json()) as { content?: TyOrder[] };
        const content = json.content ?? [];
        for (const [i, o] of content.entries()) {
          // Masaüstüyle AYNI kimlik: paket id'si 0 gelen yeni sipariş "ty-0"da birleşip
          // diğerini silmesin, finans geçmişine hayalet çift kayıt yazmasın.
          rows.push({ key: trendyolOrderId(o, `${endDate}-${pageNo}-${i}`), o });
        }
        if (content.length < 100) break; // son sayfa
      }
      return rows;
    })
  );

  const { iadeler, kusurlular, basarisiz: iadeBilinmiyor } = await iadelerSozu;
  for (const rows of perChunk) {
    // Masaüstü route.ts:318 ile birebir: PAKET id'siyle tekilleştir (orderNumber DEĞİL).
    // Bölünmüş siparişte (UnPacked/kısmi iptal) aynı orderNumber'ın iki paketi iki kayıttır;
    // orderNumber-bazlı tekilleştirme ikinci paketi DÜŞÜRÜYORDU → ciro/kâr masaüstünden sapıyordu.
    for (const { key, o } of rows) {
      if (seen.has(key)) continue; // pencere sınırı çakışması olursa çift sayma
      seen.add(key);
      const iade = iadeler.get(key);
      const durum = trendyolIadeDurumu(
        (o.lines ?? []).reduce((t, l) => t + Number(l.quantity ?? 1), 0),
        iade
      );
      const iptal = TRENDYOL_STATUS_KINDS[o.status]?.kind === "cancelled";
      const paketTutari = Number(o.totalPrice ?? o.grossAmount ?? 0);
      // Kısmi iade: iade edilen adet kalemden, tutarı ciroda düşülür — masaüstü route.ts ile AYNI çekirdek.
      const kismi = durum === "kismi" && !iptal ? trendyolKismiIade(o.lines ?? [], iade, paketTutari) : null;
      const kargoBaglami = trendyolKargoBaglami(o);
      orders.push({
        id: key,
        platform: "trendyol" as const,
        ...(iadeBilinmiyor ? { iadeBilinmiyor: true } : {}),
        orderNumber: String(o.orderNumber ?? o.id ?? "—"),
        // Masaüstüyle AYNI çeviri: Trendyol'un damgası Türkiye duvar saatini taşıyor,
        // gerçek UTC'ye çevrilmezse sipariş 3 saat ileri görünür.
        date: trendyolDateToUtc(o.orderDate)?.getTime() ?? null,
        // Bütün adetleri kabul edilmiş iade → "İade" (ciro/kâr dışı). Zaten iptal/iade görünen
        // paketin adı korunur; kısmi iadede tutara dokunulmaz — masaüstüyle aynı.
        status: !iptal && durum === "tam" ? "Returned" : o.status,
        customer: [o.customerFirstName, o.customerLastName].filter(Boolean).join(" ") || null,
        // Masaüstüyle birebir savunmalı alanlar (totalPrice gelmezse NaN ciroya bulaşmasın).
        total: kismi ? kismi.kalanTutar : paketTutari,
        // Mikro ihracat → satış KDV'siz (masaüstü route.ts ile aynı çekirdek fonksiyonu).
        microExport: trendyolMikroIhracat(o),
        trackingNumber: o.cargoTrackingNumber ? String(o.cargoTrackingNumber) : null,
        cargoProvider: o.cargoProviderName ?? null,
        // Kargo tarifesi: hızlı teslimat + zamanında → avantajlı tablo (masaüstüyle aynı çekirdek).
        // Kısmi iadede barem tutarı GÖNDERİNİN tutarı (gidiş kargosu iadeyle değişmez) — masaüstüyle aynı.
        kargo: kismi ? { ...kargoBaglami, baremTutari: paketTutari } : kargoBaglami,
        gecikme: trendyolGecikmesi(o, Date.now()),
        kusurlu: kusurlular.get(key) ?? null,
        items: (o.lines ?? []).map((l, i) => ({
          name: l.productName ?? l.barcode ?? "Ürün",
          quantity: kismi ? kismi.kalanAdetler[i] : Number(l.quantity ?? 1),
          ...(kismi && kismi.iadeAdetleri[i] > 0 ? { iadeAdet: kismi.iadeAdetleri[i] } : {}),
          unitPrice: Number(l.price ?? 0),
          // Trendyol order satırı barcode verir ("merchantSku" literal'i çöp → ele) — masaüstü route.ts:338.
          matchKeys: [l.barcode, l.sku, l.merchantSku].filter(
            (k): k is string => !!k && k !== "merchantSku"
          ),
          // Türüne göre (masaüstü route.ts ile birebir) — eşleştirme güven sırası için.
          barcodes: anahtarListesi(l.barcode),
          externalIds: [],
          skus: anahtarListesi(l.sku, l.merchantSku).filter((k) => k !== "merchantSku"),
          // Siparişte kesilen oran (masaüstü route.ts ile aynı çekirdek çevirici).
          commissionRate: siparisKomisyonKesri(l.commission),
          // Satış KDV'si, stopaj, uluslararası hizmet bedeli — masaüstüyle AYNI çekirdek kuralı.
          ...tyKalemHesabi(l, Number(l.price ?? 0) * (kismi ? kismi.kalanAdetler[i] : Number(l.quantity ?? 1)), {
            mikroIhracat: trendyolMikroIhracat(o) != null,
          }),
        })),
      });
    }
  }
  return orders;
}
