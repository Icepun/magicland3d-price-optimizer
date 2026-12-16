import {
  HEPSIBURADA_STATUS_KINDS,
  MANUAL_STATUS_KINDS,
  N11_STATUS_KINDS,
  TRENDYOL_STATUS_KINDS,
} from "@core/order-status-kind";
import { siparisListedeKalir } from "@core/order-window";
import { dbEpochMs } from "@core/sqlite-date";
import type { KargoBaglami } from "@core/kargo-tarife";
import {
  gecikmeleriFaturalarlaEsle,
  tyGecikmeFaturalariOku,
  type TyGecikme,
  type TyGecikmeSonucu,
} from "@core/trendyol-gecikme";
import { kusurluIadeleriFaturalarlaEsle, type TyKusurluIade, type TyKusurluSonucu } from "@core/trendyol-kusurlu";
import { barkodKullanilabilir, type KargoGonderiOzeti } from "@core/kargo-gonderisi";
import { query } from "@/lib/turso";
import { kargoGonderileriOku } from "@/lib/db/kargo-gonderileri";

import { getShopifyOrders } from "@/lib/api/shopify";
import { getTrendyolOrders } from "@/lib/api/trendyol";
import { getHepsiburadaOrders } from "@/lib/api/hepsiburada";
import { getN11Orders } from "@/lib/api/n11";
import { orderWindowCutoff } from "@/lib/api/window";
import { getManualOrdersSince, type ManualOrder } from "@/lib/db/manual-orders";
import type { OrderPlatform } from "@/lib/platforms";

export interface OrderItem {
  name: string;
  quantity: number;
  unitPrice: number;
  productId?: string | null;
  image?: string | null;
  /** ürün eşleştirme için aday anahtarlar (barcode/sku/variant-id) — TÜRSÜZ birleşim. */
  matchKeys: string[];
  /**
   * Aynı anahtarlar TÜRÜNE göre ayrı (masaüstü RawLine ile birebir) — eşleştirme güven sırası
   * türe bağlı (`@core/order-match`). Eski çevrimdışı önbellek kaydında olmayabilir.
   */
  barcodes?: string[];
  /** Platform ürün/varyant kimliği (Listing.externalId ile eşleşir). */
  externalIds?: string[];
  skus?: string[];
  /**
   * Siparişte kesilen komisyon oranı — KESİR (masaüstü RawLine ile birebir). Pazaryeri
   * bildirmediyse (Shopify, eski önbellek kaydı) boş kalır → ilanın varsayılan oranına düşülür.
   */
  commissionRate?: number | null;
  /** Satırın kendi satış KDV oranı (%) — pazaryeri bildirdiyse (masaüstü RawLine ile birebir). */
  saleVatRate?: number | null;
  /** Satırın tahsilat bedeli (brüt TL) — Hepsiburada. */
  paymentFee?: number | null;
  /** Satırın stopajı (TL) — yalnız bilgi, kâra girmez. */
  stoppage?: number | null;
  /** Uluslararası hizmet bedeli (brüt TL) — Trendyol mikro ihracat. */
  internationalFee?: number | null;
  /** Kargoya verme süresi (gün) — Hepsiburada hizmet bedeli buna göre kesiliyor. */
  dispatchDays?: number | null;
  /** Müşterinin ödediği birim fiyat (Hepsiburada) — kargo bareminin tutarı (masaüstü RawLine ile birebir). */
  paidUnitPrice?: number | null;
  /**
   * Kargoya çıkıp İADE edilen adet (Trendyol kısmi iadesi) — `quantity` kalan adettir. Masaüstü
   * RawLine.returnedQuantity ile birebir; kâr çekirdeğine `iadeAdet` olarak gider.
   */
  iadeAdet?: number | null;
}

export interface UnifiedOrder {
  id: string;
  platform: OrderPlatform;
  /**
   * Trendyol iade talepleri bu turda okunamadı: iade edilmiş paket "teslim" görünebilir → finans
   * geçmişine YAZILMAZ (masaüstüyle aynı kural, denetim 23 Kas 2026).
   */
  iadeBilinmiyor?: boolean;
  orderNumber: string;
  /** Sipariş VERME tarihi (epoch ms). Masaüstüyle birebir: bilinmiyorsa null → listede en alta. */
  date: number | null;
  status: string;
  customer: string | null;
  total: number;
  currency?: string;
  items: OrderItem[];
  /** Kısmi iade veya API satır limiti gibi nedenle kâr sonucu yaklaşık/eksik olabilir. */
  financialPartial?: boolean;
  /**
   * Kalem/tutar bilgisi platformdan alınamadı (ör. Hepsiburada sipariş detayı gelmedi). Listede
   * kalır; ciro/kâr toplamlarına ve finans geçmişine GİRMEZ — masaüstü `dataIncomplete` kuralı.
   */
  dataIncomplete?: boolean;
  profit?: number | null;
  profitPartial?: boolean;
  /** Mikro ihracat (Trendyol `micro`) — satış KDV'den istisna; masaüstüyle aynı kâr kuralı. */
  microExport?: { ulke: string | null } | null;
  /** Kargo takip / teslimat numarası (Trendyol, HB teslimat no, Shopify gönderisi). */
  trackingNumber?: string | null;
  /** Kargo firması (ör. "Trendyol Express", "hepsiJET") — masaüstü "Kargo & Kâr" ile aynı. */
  cargoProvider?: string | null;
  /** Hepsiburada paket numarası (paketlendiyse) — HB kargo etiketi bununla basılır. */
  packageNumber?: string | null;
  /** Shopify: masaüstünden açılan HepsiJet gönderisi (barkod = etiket anahtarı). */
  hepsijetBarkodu?: string | null;
  kargoGonderisi?: KargoGonderiOzeti | null;
  /** Kargo tarifesinin fiyat seçtiği bilgiler (firma, hızlı teslimat, süre) — masaüstüyle aynı çekirdek. */
  kargo?: KargoBaglami | null;
  /** Trendyol termin gecikmesi (@core/trendyol-gecikme). */
  gecikme?: TyGecikme | null;
  /** Gecikme bedelinin haftalık faturayla eşleşmiş hâli — kâr bunu düşer (masaüstüyle aynı). */
  gecikmeSonucu?: TyGecikmeSonucu | null;
  /** Trendyol satıcı kusurlu iadesi (@core/trendyol-kusurlu). */
  kusurlu?: TyKusurluIade | null;
  /** Kusurlu ürün bedelinin haftalık faturayla eşleşmiş hâli — kâr bunu düşer (masaüstüyle aynı). */
  kusurluSonucu?: TyKusurluSonucu | null;
  isManual?: boolean;
  manualOrderId?: string;
  editHref?: string;
}

export interface OrdersResult {
  orders: UnifiedOrder[];
  errors: string[];
}

/** ["orders"] sorgusunun ortak tazelik süresi — TÜM ekranlar aynı değeri kullanır.
 *  (Eskiden Raporlar 60sn, diğerleri 5dk idi → Raporlar'a her geçiş tam platform
 *  boru hattını beklenmedik şekilde tetikliyordu.) */
export const ORDERS_STALE_MS = 60_000;

async function getOrdersForDays(historyDays: 30 | 60): Promise<OrdersResult> {
  const cutoff =
    historyDays === 30
      ? orderWindowCutoff()
      : (Math.floor(Date.now() / 86_400_000) - historyDays) * 86_400_000;
  const [sh, ty, hb, n11, manual, kargolar] = await Promise.allSettled([
    getShopifyOrders(100, historyDays),
    getTrendyolOrders(historyDays),
    getHepsiburadaOrders(historyDays, hbKayittaAciklar),
    getN11Orders(historyDays),
    getManualOrdersSince(cutoff),
    kargoGonderileriOku(),
  ]);
  const orders: UnifiedOrder[] = [];
  const errors: string[] = [];

  // HepsiJet gönderisi Shopify siparişine işlenir (masaüstü `kargoyuSipariseEkle` ile aynı):
  // etiket anahtarı barkod; Shopify'da henüz takip yoksa takip no + firma.
  const gonderiler = kargolar.status === "fulfilled" ? kargolar.value : {};
  if (sh.status === "fulfilled") orders.push(...sh.value.map((o) => kargoyuIsle(o, gonderiler)));
  else errors.push(`Shopify: ${sh.reason?.message ?? sh.reason}`);
  if (ty.status === "fulfilled") orders.push(...ty.value);
  else errors.push(`Trendyol: ${ty.reason?.message ?? ty.reason}`);
  if (hb.status === "fulfilled") orders.push(...hb.value);
  else errors.push(`Hepsiburada: ${hb.reason?.message ?? hb.reason}`);
  if (n11.status === "fulfilled") orders.push(...n11.value);
  else errors.push(`n11: ${n11.reason?.message ?? n11.reason}`);
  if (manual.status === "fulfilled") orders.push(...manual.value.map(manualOrderToUnified));
  else errors.push(`Manuel: ${manual.reason?.message ?? manual.reason}`);

  // Masaüstü route.ts ile AYNI merkezi kırpma: orderDate'i pencere dışında kalan siparişleri ele.
  // Gerekçe: Trendyol /orders, PackageLastModifiedDate'e göre döndürür → 30+ gün önce VERİLEN ama
  // yakında durumu değişen (ör. Teslim Edildi) siparişler de gelir. "Son 30 gün" = son 30 günde
  // VERİLEN sipariş → orderDate'e göre kırp. cutoff gün başına sabit (iki platform aynı sayıyı
  // göstersin diye). Tarihsizleri tut (HB/Shopify zaten pencere içinde).
  // İstisna (masaüstüyle aynı, @core/order-window): işi bitmemiş elle sipariş tarihine bakılmadan
  // kalır. Panel cirosu kendi tarih kesimini uyguladığı için ciroya girmez.
  const recent = orders.filter((o) => listedeKalir(o, cutoff));

  // Tarihsiz (null) siparişler masaüstüyle aynı şekilde EN ALTA düşer.
  recent.sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  // Yapılandırılmamış kanallar da [] döndürür. Tek açık kaynak çevrimdışıyken bunu
  // "hiç sipariş yok" diye kaydetme. React Query son listeyi kendi tarihiyle korur.
  if (!recent.length && errors.length) {
    throw new Error("Siparişler alınamadı. Bağlantını kontrol edip tekrar dene.");
  }
  await gecikmeleriEsle(orders);
  return { orders: recent, errors };
}

function kargoyuIsle(o: UnifiedOrder, gonderiler: Record<string, KargoGonderiOzeti>): UnifiedOrder {
  const g = gonderiler[o.id];
  if (!g) return o;
  const gecerli = barkodKullanilabilir(g.durum);
  return {
    ...o,
    kargoGonderisi: g,
    hepsijetBarkodu: gecerli ? g.barkod : null,
    trackingNumber: o.trackingNumber ?? (gecerli ? g.barkod : null),
    cargoProvider: o.cargoProvider ?? (gecerli ? "HepsiJet" : null),
  };
}

/** Finans geçmişinde AÇIK görünen HB sipariş numaraları (HB listelerinin döndürmediği yedek için). */
async function hbKayittaAciklar(cutoffMs: number): Promise<string[]> {
  const satirlar = await query<{ orderNumber: string | null }>(
    `SELECT "orderNumber" FROM "OrderFinanceSnapshot"
      WHERE "platform" = 'hepsiburada' AND "statusKind" IN ('pending','processing','shipped')
        AND ${dbEpochMs("orderedAt")} >= ?
      LIMIT 1000`,
    [cutoffMs]
  );
  return satirlar.map((r) => String(r.orderNumber ?? ""));
}

/**
 * Trendyol gecikme ve kusurlu ürün bedelleri — haftalık faturayla eşleştirme TÜM siparişler üzerinden
 * (masaüstü Siparişler ucuyla aynı çekirdek). Fatura ayarı okunamazsa tahmin kalır; hata fırlatmaz.
 */
async function gecikmeleriEsle(orders: UnifiedOrder[]): Promise<void> {
  const adaylar = orders.flatMap((o) => (o.platform === "trendyol" && o.gecikme ? [{ id: o.id, g: o.gecikme }] : []));
  const kusurlular = new Map(
    orders.flatMap((o) => (o.platform === "trendyol" && o.kusurlu ? [[o.id, o.kusurlu] as const] : []))
  );
  if (adaylar.length === 0 && kusurlular.size === 0) return;
  const ayar: Record<string, string | null> = {};
  try {
    const satirlar = await query<{ key: string; value: string | null }>(
      `SELECT key, value FROM AppSetting WHERE key IN (?, ?)`,
      ["tyGecikmeFaturalari", "tyKusurluFaturalari"]
    );
    for (const s of satirlar) ayar[s.key] = s.value ?? null;
  } catch {
    // Fatura bilgisi yoksa bedeller tahmin kalır.
  }
  const sonuc = gecikmeleriFaturalarlaEsle(adaylar, tyGecikmeFaturalariOku(ayar.tyGecikmeFaturalari), Date.now());
  const kusurluSonuc = kusurluIadeleriFaturalarlaEsle(kusurlular, tyGecikmeFaturalariOku(ayar.tyKusurluFaturalari), Date.now());
  for (const o of orders) {
    if (o.platform !== "trendyol") continue;
    o.gecikmeSonucu = sonuc.get(o.id) ?? null;
    o.kusurluSonucu = kusurluSonuc.get(o.id) ?? null;
  }
}

function manualOrderToUnified(order: ManualOrder): UnifiedOrder {
  return {
    id: order.id,
    platform: "manual",
    orderNumber: order.orderNumber,
    date: Date.parse(order.orderedAt),
    status: order.statusKind,
    customer: order.customerName,
    total: order.revenueKurus / 100,
    currency: order.currency,
    items: order.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: 0,
      productId: item.productId,
      image: item.imageUrl,
      matchKeys: [],
    })),
    financialPartial: order.profitPartial,
    profit: order.profitKurus == null ? null : order.profitKurus / 100,
    profitPartial: order.profitPartial,
    isManual: true,
    manualOrderId: order.id,
    editHref: `/manual-order/${order.id}`,
  };
}

/**
 * TÜM ekranların ortak sipariş kaynağı — 60 gün (üst küme).
 *
 * Eskiden Panel/Siparişler 30 günlük, Raporlar 60 günlük AYRI sorgu kullanıyordu; ikisi de
 * Shopify+Trendyol+HB boru hattını SIFIRDAN çalıştırıyordu (toplam 90 günlük çekim) ve
 * Raporlar sekmesine geçmek tüm senkronu yeniden tetikliyordu. Üstelik iki sekme dakikalar
 * arayla alınmış FARKLI anlık görüntülerden hesapladığı için geçici olarak farklı ciro/kâr
 * gösterebiliyordu. Masaüstü deseni: bir kez 60 gün çek, göstermeden önce 30'a kırp.
 * (Trendyol'un 14 günlük pencereleri zaten paralel çekiliyor → 60 gün duvar-saati olarak ~bedava.)
 */
export function getAllOrders(): Promise<OrdersResult> {
  return getOrdersForDays(60);
}

/** Ortak liste kuralı: pencere içi + işi bitmemiş elle sipariş (tarihi bilinmeyen DAHİL). */
function listedeKalir(o: UnifiedOrder, cutoff: number): boolean {
  return siparisListedeKalir(
    {
      platform: o.platform,
      statusKind: o.platform === "manual" ? MANUAL_STATUS_KINDS[o.status]?.kind : null,
      tarihMs: o.date,
    },
    cutoff
  );
}

/** Kullanıcıya gösterilen 30 günlük pencereye kırp (tarihi bilinmeyen ve işi bitmemiş elle sipariş DAHİL). */
export function visibleOrders(orders: UnifiedOrder[]): UnifiedOrder[] {
  const cutoff = orderWindowCutoff();
  return orders.filter((o) => listedeKalir(o, cutoff));
}

export type StatusTone = "green" | "orange" | "accent" | "red" | "dim";

const TRENDYOL_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  Created: { label: "Yeni", tone: "orange" },
  Picking: { label: "Hazırlanıyor", tone: "orange" },
  Invoiced: { label: "Faturalı", tone: "orange" },
  Shipped: { label: "Kargoda", tone: "accent" },
  AtCollectionPoint: { label: "Şubede", tone: "accent" },
  Delivered: { label: "Teslim", tone: "green" },
  Cancelled: { label: "İptal", tone: "red" },
  Returned: { label: "İade", tone: "red" },
  UnSupplied: { label: "Tedarik yok", tone: "red" },
  UnDelivered: { label: "Teslim edilemedi", tone: "red" },
  UnPacked: { label: "Bölündü", tone: "red" },
};

const SHOPIFY_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  DELIVERED: { label: "Teslim", tone: "green" },
  FULFILLED: { label: "Gönderildi", tone: "accent" },
  UNFULFILLED: { label: "Bekliyor", tone: "orange" },
  PARTIALLY_FULFILLED: { label: "Kısmi", tone: "orange" },
  IN_PROGRESS: { label: "Hazırlanıyor", tone: "orange" },
  RESTOCKED: { label: "İade", tone: "red" },
  ON_HOLD: { label: "Beklemede", tone: "orange" },
  REFUNDED: { label: "İade", tone: "red" },
  CANCELLED: { label: "İptal", tone: "red" },
};

// HB ham statüleri (hepsiburada.ts'ten gelen etiketler) → rozet.
const HEPSIBURADA_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  Open: { label: "Yeni", tone: "orange" },
  New: { label: "Yeni", tone: "orange" },
  Packaged: { label: "Hazırlanıyor", tone: "orange" },
  Shipped: { label: "Kargoda", tone: "accent" },
  InTransit: { label: "Yolda", tone: "accent" },
  Delivered: { label: "Teslim", tone: "green" },
  UnDelivered: { label: "Teslim edilemedi", tone: "red" },
  Cancelled: { label: "İptal", tone: "red" },
  CancelledByMerchant: { label: "İptal", tone: "red" },
  CancelledByCustomer: { label: "İptal", tone: "red" },
  Returned: { label: "İade", tone: "red" },
};

// n11 ham durumları (@core/n11-siparis: iade edilen paket "Returned") → rozet.
const N11_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  Created: { label: "Yeni", tone: "orange" },
  Picking: { label: "Hazırlanıyor", tone: "orange" },
  UnPacked: { label: "Paket bölündü", tone: "orange" },
  Shipped: { label: "Kargoda", tone: "accent" },
  Delivered: { label: "Teslim", tone: "green" },
  Cancelled: { label: "İptal", tone: "red" },
  UnSupplied: { label: "Tedarik edilemedi", tone: "red" },
  Returned: { label: "İade", tone: "red" },
};

const MANUAL_STATUS: Record<string, { label: string; tone: StatusTone }> = {
  pending: { label: "Bekliyor", tone: "orange" },
  processing: { label: "Hazırlanıyor", tone: "orange" },
  shipped: { label: "Gönderildi", tone: "accent" },
  delivered: { label: "Tamamlandı", tone: "green" },
  cancelled: { label: "İptal", tone: "red" },
};

export function statusInfo(o: UnifiedOrder): { label: string; tone: StatusTone } {
  const map =
    o.platform === "manual"
      ? MANUAL_STATUS
      : o.platform === "trendyol"
      ? TRENDYOL_STATUS
      : o.platform === "hepsiburada"
        ? HEPSIBURADA_STATUS
        : o.platform === "n11"
          ? N11_STATUS
          : SHOPIFY_STATUS;
  return map[o.status] ?? { label: o.status, tone: "dim" };
}

/**
 * Masaüstü orders route.ts'in "cancelled" kind setiyle BİREBİR (iptal/iade/teslim-edilemedi/
 * bölündü/tedarik-yok). Masaüstü özet hesabı bunları atlar (`if statusKind==="cancelled" continue`)
 * → ciro/kâr/sipariş-sayısı yalnızca ciro getiren siparişleri sayar. Mobil de aynısını yapsın ki
 * iki taraf eşleşsin. (Liste yine hepsini gösterir — kırmızı rozetle.)
 */
const CANCELLED_STATUS: Record<OrderPlatform, Set<string>> = {
  shopify: new Set(["CANCELLED", "REFUNDED"]),
  // Masaüstü `TRENDYOL_STATUS` ile BİREBİR. "UnPacked" (Paket Bölündü) bilerek YOK: iptal
  // değil, sipariş birden çok pakete ayrılıyor — iptal sayılırsa ciro düşer.
  trendyol: new Set([
    "Cancelled",
    "UnDelivered",
    "UnDeliveredAndReturned",
    "Returned",
    "UnSupplied",
  ]),
  hepsiburada: new Set(["UnDelivered", "Cancelled", "CancelledByMerchant", "CancelledByCustomer", "Returned"]),
  // Ortak tablodaki "cancelled" kovası (@core/order-status-kind N11_STATUS_KINDS) ile birebir.
  n11: new Set(
    Object.entries(N11_STATUS_KINDS)
      .filter(([, d]) => d.kind === "cancelled")
      .map(([ad]) => ad)
  ),
  manual: new Set(["cancelled"]),
};

/** Sipariş ciro getirmiyor mu (iptal/iade/teslim-edilemedi)? Özet metriklerinden hariç tutulur. */
export function isCancelledOrder(o: UnifiedOrder): boolean {
  return CANCELLED_STATUS[o.platform]?.has(o.status) ?? false;
}

/**
 * Siparişin tutarı BİLİNMİYOR mu (kalemi hiç gelmedi)?
 *
 * Böyle bir sipariş ₺0 satış DEĞİLDİR: toplama katılırsa ciro düşük, sipariş sayısı yüksek
 * görünür; finans geçmişine yazılırsa masaüstünün doğru yazdığı tutarı ₺0'la EZER (yazma
 * `revenueKurus`'u koşulsuz günceller). Özet ve finans senkronu bu siparişleri atlar.
 */
export function isIncompleteOrder(o: UnifiedOrder): boolean {
  return o.dataIncomplete === true;
}

/**
 * Pazaryeri tanımadığımız bir durum adı mı gönderdi? Sipariş satış da olabilir iade de —
 * masaüstü (api/orders route `statusUnknown`) onu ciroya KATMAZ ve finans geçmişine hiç YAZMAZ.
 * Yalnız pazaryerleri: Shopify'ın kovası türetilir, manuel siparişi kullanıcı girer.
 */
export function isUnknownStatusOrder(o: UnifiedOrder): boolean {
  if (o.platform === "trendyol") return !(o.status in TRENDYOL_STATUS_KINDS);
  if (o.platform === "hepsiburada") return !(o.status in HEPSIBURADA_STATUS_KINDS);
  if (o.platform === "n11") return !(o.status in N11_STATUS_KINDS);
  return false;
}

/**
 * Ciro/kâr TOPLAMLARINA girmeyen sipariş: iptal/iade, tutarı alınamayan, durumu tanınmayan.
 * Panel ve Raporlar AYNI fonksiyonu kullanır — aynı ekranda iki ayrı küme olmasın. Liste yine
 * hepsini gösterir.
 */
export function isExcludedFromTotals(o: UnifiedOrder): boolean {
  return isCancelledOrder(o) || isIncompleteOrder(o) || isUnknownStatusOrder(o);
}
