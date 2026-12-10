"use client";

import {
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useKaliciSecim } from "@/lib/kalici-secim";
import { gunlereBol } from "./gun-basliklari";
import { useIsClient, useDakika } from "@/lib/client-state";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AnimatedNumber } from "@/components/ui/animated-number";
import Link from "next/link";
import { thumbUrl } from "@/lib/image";
import { fetchJson } from "@/lib/fetch-json";
import { KargoDesiDuzenle } from "@/components/orders/KargoDesiDuzenle";
import { KargoDurumRozeti, KargoOnayBandi, KargoPaneli, kargoyuSipariseEkle, useKargoGonderileri, type KargoOnayi } from "@/components/kargo/KargoPaneli";
import type { KargoGonderiOzeti } from "@/core/kargo-gonderisi";
import { ozetDonemEtiketi } from "@/lib/ozet-donemi";
import { formatRelativeTime } from "@/lib/format";
import {
  ClipboardList,
  RefreshCw,
  Search,
  ChevronDown,
  ArrowUpRight,
  Truck,
  AlertTriangle,
  PackageX,
  Package,
  KeyRound,
  TrendingUp,
  TrendingDown,
  Clock,
  Pencil,
  Plus,
  Trash2,
  Check,
  PackageCheck,
  RotateCcw,
  Sparkles,
  CalendarDays,
  Copy,
  Link2,
  Printer,
  Globe,
  Coins,
  ArrowRight,
} from "lucide-react";
import { ulkeAdi } from "@/core/mikro-ihracat";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { PlatformLogo } from "@/components/PlatformLogo";
import {
  ManualOrderDialog,
  type ManualOrderEditTarget,
  type ManualOrderSaveResult,
} from "@/components/orders/ManualOrderDialog";
import {
  ORDERS_REQUEST_EVENT,
  takeOrdersRequest,
  type OrdersRequest,
} from "@/components/ui/command-palette";
import {
  buildPrepItems,
  clearPrepDone,
  loadPrepDone,
  savePrepDone,
  type PrepItem,
} from "./hazirlik";
import {
  countsAsSale,
  countsInSummary,
  filterOrdersBeforeStatus,
  statusChipCounts,
} from "./siparis-filtre";
import { siparisListedeKalir } from "@/core/order-window";
import { cn } from "@/lib/utils";
import { pencereGizliMi } from "@/lib/pencere-gorunur";
import { SatirMaliyetiDialog, type SatirMaliyetiHedefi } from "@/components/orders/SatirMaliyetiDialog";
import { UrunBaglaDialog, type UrunBaglaHedefi } from "@/components/orders/UrunBaglaDialog";
import {
  EtiketBasildiIsareti,
  EtiketModuDugmesi,
  EtiketSaglayici,
  EtiketSecimKutusu,
  EtiketYazdirDugmesi,
} from "./etiket-yazdirma";

type OrderStatusKind = "pending" | "processing" | "shipped" | "delivered" | "cancelled" | "other";
type OrderPlatform = "shopify" | "trendyol" | "hepsiburada" | "n11" | "manual";

interface UnifiedOrderItem {
  name: string;
  quantity: number;
  image: string | null;
  productId?: string | null;
  madeToOrder?: boolean;
  /** Bu satır kâra girmedi (ürün eşleşmedi ya da maliyeti girilmemiş). */
  costMissing?: boolean;
  /** Siparişe özel maliyet kaydının anahtarı (yalnız pazaryeri siparişlerinde). */
  satirAnahtari?: string;
  /** Bu satırda elle girilmiş maliyet kullanıldı. */
  ozelMaliyet?: boolean;
  /** O maliyet "bu adla gelen tüm siparişler" kaydıydı. */
  ozelMaliyetTum?: boolean;
  /** Satır adı elle bir ürüne bağlandı ("Ürüne bağla"). */
  elleBagli?: boolean;
  /** Bu satırdan iade edilen adet (Trendyol) — `quantity` kalan adettir. */
  returnedQuantity?: number;
}
interface UnifiedOrder {
  platform: OrderPlatform;
  id: string;
  orderNumber: string;
  date: string | null;
  statusKind: OrderStatusKind;
  statusLabel: string;
  total: number;
  currency: string;
  customer: string | null;
  itemCount: number;
  items: UnifiedOrderItem[];
  image: string | null;
  profit: number | null;
  profitPartial: boolean;
  /** Kurallardan hesaplanan komisyon (her siparişte var). */
  estimatedCommission?: number;
  /** Pazaryerinin bildirdiği GERÇEK komisyon — yoksa null. Hesaba burada dokunulmaz, gösterilir. */
  actualCommission?: number | null;
  /** Komisyon siparişte kesilen orandan hesaplandı (tahmin değil). */
  commissionFromOrder?: boolean;
  /** Siparişin satırlarında kesilen oranlar — kesir, tekrarsız. */
  orderCommissionRates?: number[];
  /** Siparişe bir kez düşülen hizmet bedeli (brüt). */
  fixedExpense?: number;
  /** Düşülen tahsilat bedeli (brüt). */
  paymentFee?: number;
  /** Düşülen uluslararası hizmet bedeli (brüt) — yurt dışı siparişi. */
  internationalFee?: number;
  /** Stopaj — yalnız bilgi; kâra girmedi. */
  stoppage?: number;
  /** Bu kalemler pazaryerinin gerçek kaydından mı geldi? */
  actualOrderFee?: boolean;
  actualPaymentFee?: boolean;
  actualCargo?: boolean;
  unmatchedCount?: number;
  /** Komisyonu bilinmediği için kâra girmeyen satır sayısı. */
  commissionUnknownCount?: number;
  missingDesiCount?: number;
  desiEstimated?: boolean;
  /** Bu siparişin desi/tutarına uyan kargo kuralı yok → kargo 0 sayıldı, kâr yüksek görünüyor. */
  cargoRuleMissing?: boolean;
  /** Kargo pazaryeri tarifesinden tahmin edildiyse hangi fiyat ("Trendyol Express · sabit fiyat"). */
  cargoLabel?: string | null;
  /** Kargonun hesaplandığı desi ve elle girilip girilmediği (Shopify "Desi" düzenleme alanı). */
  cargoDesi?: number | null;
  cargoDesiManual?: boolean;
  /** İade edilen (kargolanıp geri gelen) siparişin zararı — kârdan düşülür. Tutarlar brüt, `loss` net. */
  returnLoss?: {
    loss: number;
    outboundCargo: number;
    returnCargo: number;
    serviceFee: number;
    inputVatCredit: number;
    outboundActual: boolean;
    returnActual: boolean;
    serviceFeeActual: boolean;
    penalty?: number;
    /** Gidiş kargosuna uyan kural yok → kargo 0 sayıldı. */
    cargoRuleMissing?: boolean;
  } | null;
  /** Kârdan düşülen ceza: gecikme + kusurlu ürün bedeli (Trendyol, TL). */
  penalty?: number;
  /** Trendyol kusurlu ürün bedeli (satıcı kusurlu iade). */
  defectInfo?: {
    sebep: string;
    adet: number;
    ceza: number;
    durum: "tahmini" | "gercek" | "kesilmedi";
  } | null;
  /** Trendyol termin gecikmesi. */
  delayInfo?: {
    sonGun: string;
    tolerans: string;
    kargolanma: number | null;
    gecikti: boolean;
    kargolanmadi: boolean;
    ceza: number;
    durum: "zamaninda" | "muaf" | "tahmini" | "gercek" | "kesilmedi";
  } | null;
  /** Pazaryeri ürün desisinden büyük desiyle kesti (itiraz edilebilir). */
  excessDesi?: { bizimDesi: number; kesilenDesi: number; fazla: number } | null;
  /** Bu siparişe düşen reklam payı (TL). */
  adCost?: number;
  /** Siparişe düşen kargo bedeli (TL). */
  cargoCost?: number;
  /** Ürün + paketleme maliyeti (TL). */
  productAndPackagingCost?: number;
  orderRevenueAdjustment?: number;
  /** Satışın içindeki KDV ve ödenen faturaların içindeki (indirilecek) KDV — dökümde satır olarak. */
  outputVat?: number | null;
  inputVatCredit?: number | null;
  /** Dökümde ayrı satırlar (eski önbellek gövdesinde yok → "Ürün + paketleme" tek satır). */
  productCost?: number;
  packagingCost?: number;
  variableExpense?: number;
  inputVatParts?: Array<{ anahtar: string; tutar: number }>;
  trackingNumber: string | null;
  cargoProvider: string | null;
  /** Hepsiburada paket numarası (paketlendiyse) — kargo etiketi için. */
  packageNumber?: string | null;
  /** Shopify: uygulamadan açılan HepsiJet gönderisi (ayrı uçtan, canlı — `kargoyuSipariseEkle`). */
  hepsijetBarkodu?: string | null;
  kargoGonderisi?: KargoGonderiOzeti | null;
  /** Shopify: otomatik kargo açamadı, kullanıcının onayını bekliyor. */
  kargoOnayi?: KargoOnayi | null;
  /** Mikro ihracat (Trendyol) — müşterinin ülkesi; satış KDV'siz hesaplanır. */
  microExport?: { ulke: string | null } | null;
  /** Kalem/tutar bilgisi platformdan alınamadı → üstteki toplamlara girmez. */
  dataIncomplete?: boolean;
  /** Durumu tanınmadı → satış mı iade mi bilinmiyor, toplamlara girmez. */
  statusUnknown?: boolean;
  /** Bu siparişte iade edilmiş kalem sayısı. */
  returnedLineCount?: number;
  /** İade edilen kalemler ciro ve kârdan düşüldü. */
  returnDeducted?: boolean;
  isManual?: boolean;
  manualOrderId?: string | null;
  editHref?: string | null;
  /** 30 günden önce verilmiş, işi bitmediği için listede duran elle sipariş — özetlere girmez. */
  outsideWindow?: boolean;
  /** Bu aydan önce verilmiş → ay özetine girmez (sunucu işaretler). */
  previousMonth?: boolean;
}
interface PlatformStatus {
  ok: boolean;
  count: number;
  needsAdminToken?: boolean;
  notConfigured?: boolean;
  error?: string;
  /** Bilgisi eksik geldiği için listeye/toplamlara alınamayan sipariş sayısı. */
  incompleteCount?: number;
  /** Trendyol iade talepleri bu turda okunamadı — iade edilen paket "teslim" görünebilir. */
  iadeBilinmiyor?: boolean;
}
interface SummaryBucket {
  revenue: number;
  profit: number;
  orderCount: number;
  incompleteOrders?: number;
}
interface SummaryQuality {
  unsupportedCurrencyOrders: number;
  unsupportedCurrencies: Array<{ currency: string; orderCount: number }>;
  /** Durumu tanınmadığı için toplamların dışında tutulan siparişler. */
  unknownStatusOrders?: number;
  unknownStatuses?: Array<{ status: string; orderCount: number }>;
  /** İçinde iade edilmiş kalem bulunan sipariş sayısı. */
  partialReturnOrders?: number;
  /** Kargolanıp geri gelen sipariş sayısı ve kârdan düşülen toplam zarar (TL). */
  returnLossOrders?: number;
  returnLossTotal?: number;
  /** Verisi alınamayan kaynaklar — doluysa toplamlar eksik. */
  missingSources?: string[];
}
/** Manuel siparişin kayıtlı kalemleri — burada yalnız "maliyeti biliniyor mu" için okunur. */
interface ManualOrderCostDetail {
  items?: Array<{ costKnown?: boolean } | null>;
}
interface OrdersResponse {
  orders: UnifiedOrder[];
  /** Bu listenin hesaplandığı an — "3 dakika önce güncellendi" satırı bundan yazılır. */
  computedAt?: string | number | null;
  /**
   * Bütün kaynaklardan veri geldi mi. Sunucu damgalar ve kaydedilen kopyaya da yazılır:
   * eksik bir toplam, sonraki açılışta "tam" sanılmasın.
   */
  dataComplete?: boolean;
  summary: {
    days: number;
    /** Özet döneminin ilk anı (bu ayın 1'i). */
    from?: string;
    /** "month" = özet bu ayı sayar (Raporlar'la aynı dönem). */
    period?: string;
    shopify: SummaryBucket;
    trendyol: SummaryBucket;
    hepsiburada: SummaryBucket;
    /** n11 öncesi gövdede yok. */
    n11?: SummaryBucket;
    manual?: SummaryBucket;
    total: SummaryBucket;
    quality?: SummaryQuality;
  };
  shopify: PlatformStatus;
  trendyol: PlatformStatus;
  hepsiburada: PlatformStatus;
  n11?: PlatformStatus;
  /** Manuel siparişlerin okunma durumu — bozuk kayıt listeyi düşürmesin diye ayrı taşınır. */
  manual?: PlatformStatus;
  financeHistory?: {
    ok: boolean;
    syncedOrders: number;
    syncDays: number;
    /** Kayıt şu an sürüyor — sonuç bir sonraki yenilemede kesinleşir. */
    pending?: boolean;
    error?: string;
  };
}

/** KDV iadesi kalemlerinin dökümdeki adı (core/order-profit `kdvIadesiKalemleri`). */
const KDV_KALEM_ADI: Record<string, string> = {
  komisyon: "komisyondan",
  kargo: "kargodan",
  bedeller: "bedellerden",
  gider: "giderlerden",
  urun: "ürün ve paketlemeden",
};

// Raporlar/Panel ile AYNI palet: Trendyol marka turuncusu, Hepsiburada mavi, Shopify yeşil, Elle lavanta.
const PLATFORM_INFO = {
  shopify: { label: "Shopify", color: "#34D399" },
  trendyol: { label: "Trendyol", color: "#F27A1A" },
  hepsiburada: { label: "Hepsiburada", color: "#4F8CFF" },
  n11: { label: "n11", color: "#FF44EE" },
  manual: { label: "Manuel", color: "#C9D2F2" },
} as const;
/** Platform renginin %18 saydam hâli (rozet zemini). */
const yumusak = (hex: string) => `${hex}2e`;

const STATUS_STYLE: Record<OrderStatusKind, { label: string; cls: string; dot: string }> = {
  pending: { label: "Bekleyen", cls: "bg-[#7A7EFF]/15 text-[#C9D2F2] border-[#7A7EFF]/35", dot: "bg-[#A9AEFF]" },
  processing: { label: "Hazırlanıyor", cls: "bg-blue-500/15 text-blue-400 border-blue-500/30", dot: "bg-blue-500" },
  shipped: { label: "Kargoda", cls: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30", dot: "bg-indigo-500" },
  // "Teslim" ile "Teslim Edildi" aynı durumun iki adıydı; tek ad kullanılıyor.
  delivered: { label: "Teslim Edildi", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-400/30", dot: "bg-emerald-400" },
  cancelled: { label: "İptal/İade", cls: "bg-rose-500/15 text-rose-300 border-rose-400/30", dot: "bg-rose-400" },
  other: { label: "Diğer", cls: "bg-muted text-muted-foreground border-border", dot: "bg-muted-foreground" },
};
/**
 * Manuel siparişin durum adı ve kovası. Sunucudaki liste (api/orders/route.ts MANUAL_STATUS)
 * ile AYNI olmak zorunda: yeni eklenen sipariş listeye önce buradan yazılıyor, yenileyince
 * sunucudan geliyor — iki ad tutmazsa aynı sipariş yenilemeden önce ve sonra farklı görünür.
 */
const MANUAL_STATUS: Record<string, { kind: OrderStatusKind; label: string }> = {
  pending: { kind: "pending", label: "Bekleyen" },
  processing: { kind: "processing", label: "Hazırlanıyor" },
  shipped: { kind: "shipped", label: "Gönderildi" },
  delivered: { kind: "delivered", label: "Teslim Edildi" },
  cancelled: { kind: "cancelled", label: "İptal" },
};
/** Yenileme sırasında beklenen kaynaklar — sunucunun bildirdiği sırayla gösterilir. */
const SOURCE_LABEL: Record<string, string> = {
  shopify: "Shopify",
  trendyol: "Trendyol",
  hepsiburada: "Hepsiburada",
  n11: "n11",
  manual: "Manuel",
};

/** Sunucudan gelen çekim ilerlemesi (`/api/orders?stage=1`). */
interface FetchStageSource {
  key: OrderPlatform;
  state: "pending" | "done" | "error" | "skipped";
  count: number;
}
interface FetchStage {
  runId: number;
  active: boolean;
  total: number;
  completed: number;
  sources: FetchStageSource[];
}

// Formatter'ları MODÜL seviyesinde bir kez kur (her hücrede yeni Intl nesnesi pahalı → satır başına ×N).
const _fmtTRY0 = new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY", minimumFractionDigits: 0, maximumFractionDigits: 0 });
const _fmtTRY2 = new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const _fmtDT = new Intl.DateTimeFormat("tr-TR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
/** Kesinti satırının yanında: tutar pazaryerinin kendi kaydından (tahmin değil). */
function GercekRozeti() {
  return (
    <span
      className="ml-1 rounded bg-emerald-500/15 px-1 py-px text-[9px] font-semibold text-emerald-400 transition-colors"
      title="Pazaryerinin kestiği gerçek tutar"
    >
      gerçek
    </span>
  );
}

function fmtMoney(amount: number, currency = "TRY") {
  try {
    if (currency === "TRY") return _fmtTRY0.format(amount);
    return new Intl.NumberFormat("tr-TR", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount)} ${currency}`;
  }
}
function fmtMoney2(amount: number, currency = "TRY") {
  try {
    if (currency === "TRY") return _fmtTRY2.format(amount);
    return new Intl.NumberFormat("tr-TR", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}
function fmtDate(iso: string | null) {
  if (!iso) return "—";
  try {
    return _fmtDT.format(new Date(iso));
  } catch {
    return "—";
  }
}

/** Bir tarihin "hangi gün" karşılığı — yerel güne göre (Türkiye'de yaz saati yok). */
function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

interface DayBucket {
  orderCount: number;
  revenue: number;
  profit: number;
  /** Maliyeti eksik olduğu için kârı yarım hesaplanan sipariş sayısı. */
  incompleteOrders: number;
}
const emptyDayBucket = (): DayBucket => ({
  orderCount: 0,
  revenue: 0,
  profit: 0,
  incompleteOrders: 0,
});

/**
 * "Bugün ne geldi, ne kazandım" özeti. Rakamlar sunucudan gelen siparişlerin AYNISI —
 * burada yeni bir hesap yapılmaz, yalnız toplanır. Toplama girme koşulu 30 günlük özetle
 * birebir aynı yerden (countsInSummary) okunur ki iki rakam birbirini tutsun.
 */
function bucketForDay(orders: UnifiedOrder[], key: string | null): DayBucket {
  const bucket = emptyDayBucket();
  if (!key) return bucket;
  for (const order of orders) {
    if (!order.date) continue;
    const date = new Date(order.date);
    if (Number.isNaN(date.getTime()) || dayKey(date) !== key) continue;
    if (!countsAsSale(order)) {
      // İade edilen siparişin kargo zararı: ciroya girmez, kârdan düşer (ay özetiyle aynı kural).
      if (
        order.statusKind === "cancelled" &&
        order.returnLoss &&
        !order.dataIncomplete &&
        (order.currency || "TRY").trim().toUpperCase() === "TRY"
      ) {
        bucket.profit -= order.returnLoss.loss;
      }
      continue;
    }
    bucket.orderCount += 1;
    bucket.revenue += order.total;
    bucket.profit += order.profit ?? 0;
    if (order.profit == null || order.profitPartial) bucket.incompleteOrders += 1;
  }
  return bucket;
}

const EMPTY_BUCKET: SummaryBucket = {
  revenue: 0,
  profit: 0,
  orderCount: 0,
  incompleteOrders: 0,
};

/** Bir siparişin özet toplamlarına katkısı. Koşul 30 günlük özetle aynı yerden okunur. */
function summaryDelta(order: UnifiedOrder | null, sign: 1 | -1): SummaryBucket {
  if (!order || !countsInSummary(order)) return EMPTY_BUCKET;
  return {
    revenue: sign * order.total,
    profit: sign * (order.profit ?? 0),
    orderCount: sign,
    incompleteOrders:
      order.profit == null || order.profitPartial ? sign : 0,
  };
}

function addBucket(base: SummaryBucket | undefined, delta: SummaryBucket): SummaryBucket {
  const b = base ?? EMPTY_BUCKET;
  return {
    revenue: b.revenue + delta.revenue,
    profit: b.profit + delta.profit,
    orderCount: b.orderCount + delta.orderCount,
    incompleteOrders: (b.incompleteOrders ?? 0) + (delta.incompleteOrders ?? 0),
  };
}

/** Kaydedilen manuel sipariş → listedeki satır. Alanlar sunucununkiyle birebir eşlenir. */
function manualOrderRow(saved: ManualOrderSaveResult): UnifiedOrder {
  const status = MANUAL_STATUS[saved.statusKind] ?? {
    kind: "other" as OrderStatusKind,
    label: "Diğer",
  };
  const items: UnifiedOrderItem[] = (saved.items ?? []).map((item) => ({
    name: item.name,
    quantity: item.quantity,
    image: item.imageUrl ?? null,
    productId: item.productId ?? null,
    madeToOrder: false,
  }));
  return {
    platform: "manual",
    id: saved.id,
    orderNumber: saved.orderNumber,
    date: saved.orderedAt,
    statusKind: status.kind,
    statusLabel: status.label,
    total: saved.saleTotal,
    currency: saved.currency,
    customer: saved.customerName,
    itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
    items,
    image: items.length === 1 ? items[0].image : null,
    profit: saved.profit,
    profitPartial: saved.profitPartial,
    estimatedCommission: saved.breakdown?.commissionCost ?? 0,
    actualCommission: null,
    unmatchedCount: saved.breakdown?.missingCostItems ?? 0,
    missingDesiCount: 0,
    desiEstimated: false,
    cargoRuleMissing: false,
    adCost: 0,
    cargoCost: 0,
    productAndPackagingCost: 0,
    orderRevenueAdjustment: 0,
    trackingNumber: null,
    cargoProvider: null,
    isManual: true,
    manualOrderId: saved.id,
    editHref: `/api/manual-orders/${saved.id}`,
  };
}

/** Görünür pencerenin başlangıcı — sunucudaki formülün aynısı (gün başına sabitlenmiş). */
function windowCutoff(days: number): number {
  return (Math.floor(Date.now() / 86_400_000) - days) * 86_400_000;
}

/**
 * Çekim sürerken "nerede kalındı" bilgisi. Sunucu her kaynağı bitirdikçe işaretliyor; bu uç
 * yalnız bellekteki durumu döndürdüğü için beklerken sık sık sorulabilir.
 */
function useFetchStage(active: boolean): FetchStage | null {
  const [stage, setStage] = useState<FetchStage | null>(null);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const read = () => {
      fetch("/api/orders?stage=1", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((body: FetchStage | null) => {
          if (alive && body) setStage(body);
        })
        .catch(() => {
          /* ilerleme bilgisi kritik değil — çekim etkilenmez */
        });
    };
    read();
    const timer = setInterval(read, 700);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active]);
  return active ? stage : null;
}


const YOGUNLUKLAR = ["rahat", "sik"] as const;

export default function OrdersPage() {
  const queryClient = useQueryClient();
  const forceFresh = useRef(false); // "Yenile" → sunucu önbelleğini atla (?fresh=1), canlı çek.
  // Otomatik (dakikalık) çekim: sunucudaki hazır listeyi okur, ilerleme çubuğu göstermez.
  const otomatikCekim = useRef(false);
  const [sessizCekim, setSessizCekim] = useState(false);
  const { data, isLoading, isFetching, refetch, error } = useQuery<OrdersResponse>({
    queryKey: ["orders"],
    queryFn: async ({ signal }) => {
      const url = forceFresh.current
        ? "/api/orders?fresh=1"
        : otomatikCekim.current
          ? "/api/orders?pasif=1"
          : "/api/orders";
      forceFresh.current = false;
      otomatikCekim.current = false;
      try {
        // fetchJson: sunucu hatası HATA olarak gelir — eskiden hata gövdesi "0 sipariş" diye çiziliyordu.
        return await fetchJson<OrdersResponse>(url, { signal });
      } finally {
        setSessizCekim(false);
      }
    },
    // 5dk taze: sekmeye dönüşte 3 pazaryeri API'sini tekrar çağırma (anında cache). Tazelemek için "Yenile".
    staleTime: 5 * 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    // Yerel sunucu — internet kopukken de ulaşılır; yoksa sorgu "duraklatılıp" iskelet sonsuza kalıyordu.
    networkMode: "always",
  });

  // DAKİKALIK OTOMATİK YENİLEME (pencere görünürken). Eskiden yeni sipariş ancak "Yenile"ye basınca
  // görünüyordu. Sunucudaki hazır listeyi okur (?pasif=1 → ağır hesap tetiklemez); yeni sipariş
  // gelince sunucu listeyi kendisi tazeler (order-watch).
  useEffect(() => {
    const t = setInterval(() => {
      if (pencereGizliMi() || queryClient.isFetching({ queryKey: ["orders"] }) > 0) return;
      otomatikCekim.current = true;
      setSessizCekim(true);
      void refetch({ cancelRefetch: false });
    }, 60_000);
    return () => clearInterval(t);
  }, [queryClient, refetch]);

  /** "Yenile" — hem butondan hem tazelik satırından aynı işi yapar. */
  const refreshOrders = () => {
    if (isFetching) return;
    forceFresh.current = true;
    refetch();
  };

  const [platform, setPlatform] = useState<"all" | OrderPlatform>("all");
  const [status, setStatus] = useState<"all" | OrderStatusKind>("all");
  const [search, setSearch] = useState("");
  /** "liste" = sipariş sipariş; "hazirlik" = ürün bazında toplanmış paketleme listesi. */
  const [view, setView] = useState<"liste" | "hazirlik">("liste");
  const [yogunluk, setYogunluk] = useKaliciSecim("mlhub-siparis-yogunluk", "rahat", YOGUNLUKLAR);
  /** Özet karttaki "N siparişte maliyet eksik" uyarısına tıklayınca yalnız o siparişler listelenir. */
  const [onlyIncomplete, setOnlyIncomplete] = useState(false);
  const [manualCreateOpen, setManualCreateOpen] = useState(false);
  // "Maliyet gir" / "Ürüne bağla" pencereleri SAYFADA tutulur: satır sanal listede kaydırınca ya da
  // liste yenilenince sökülüyor, açık pencere ve içine yazılanlar kayboluyordu (denetim, 23 Kas 2026).
  const [maliyetHedefi, setMaliyetHedefi] = useState<SatirMaliyetiHedefi | null>(null);
  const [baglaHedefi, setBaglaHedefi] = useState<UrunBaglaHedefi | null>(null);
  const [editingManual, setEditingManual] =
    useState<ManualOrderEditTarget | null>(null);
  // Arama debounce: kutu anında yazılır (search), filtre 200ms sonra (debouncedSearch).
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 200);
    return () => clearTimeout(t);
  }, [search]);

  // Hızlı aramadan (Ctrl+K) gelen istek: bir sipariş numarası ya da hazırlık listesi.
  useEffect(() => {
    const uygula = (request: OrdersRequest | null) => {
      if (!request) return;
      if (request.search != null) {
        setSearch(request.search);
        setDebouncedSearch(request.search);
        setPlatform("all");
        setStatus("all");
        setOnlyIncomplete(false);
      }
      if (request.view) setView(request.view);
    };
    uygula(takeOrdersRequest());
    const onRequest = (event: Event) => {
      takeOrdersRequest(); // sayfa zaten açıkken not birikmesin
      uygula((event as CustomEvent<OrdersRequest>).detail ?? null);
    };
    window.addEventListener(ORDERS_REQUEST_EVENT, onRequest);
    return () => window.removeEventListener(ORDERS_REQUEST_EVENT, onRequest);
  }, []);

  // Hazırlıkta işaretlenenler — VERİTABANINDA, telefonla ortak (bkz. hazirlik.ts).
  // Ekran yazmayı BEKLEMEZ: kutucuk anında dolar, kayıt arkada gider. Paketleme sırasında
  // ağ turu kadar duraklamak, elinde ürünle bekleyen kullanıcı için kabul edilemez.
  const [prepDone, setPrepDone] = useState<string[]>([]);
  // Yerel değişiklik sayacı + bekleyen yazma: okuma sürerken atılan işaret, dönen ESKİ okumayla
  // ezilmesin (eskiden yükleme bitince açılışta tıklanan kutular boşalıyordu).
  const isaretSurumu = useRef(0);
  const bekleyenYazma = useRef(0);
  const isaretleriOku = useCallback(async () => {
    const surum = isaretSurumu.current;
    const keys = await loadPrepDone();
    if (keys == null) return; // okunamadı → elimizdekini koru
    if (surum !== isaretSurumu.current || bekleyenYazma.current > 0) return;
    setPrepDone((cur) =>
      cur.length === keys.length && keys.every((k) => cur.includes(k)) ? cur : keys
    );
  }, []);
  useEffect(() => {
    void isaretleriOku();
    // Hazırlık açıkken telefonda atılan işaretler de görünsün (paketleme iki cihazda sürebiliyor).
    if (view !== "hazirlik") return;
    const t = setInterval(() => {
      if (!pencereGizliMi()) void isaretleriOku();
    }, 15_000);
    return () => clearInterval(t);
  }, [view, isaretleriOku]);
  const prepDoneSet = useMemo(() => new Set(prepDone), [prepDone]);
  const togglePrepDone = (key: string) => {
    const hedef = !prepDone.includes(key);
    const uygula = (isaretle: boolean) =>
      setPrepDone((cur) =>
        isaretle ? (cur.includes(key) ? cur : [...cur, key]) : cur.filter((k) => k !== key)
      );
    isaretSurumu.current += 1;
    bekleyenYazma.current += 1;
    uygula(hedef); // ekran beklemez
    void savePrepDone(key, hedef).then((ok) => {
      bekleyenYazma.current -= 1;
      if (ok) return;
      isaretSurumu.current += 1;
      uygula(!hedef);
      toast.error("İşaret kaydedilemedi", { description: "Bağlantını kontrol edip tekrar dene." });
    });
  };
  const resetPrepDone = () => {
    const onceki = prepDone;
    isaretSurumu.current += 1;
    bekleyenYazma.current += 1;
    setPrepDone([]);
    void clearPrepDone().then((ok) => {
      bekleyenYazma.current -= 1;
      if (ok) return;
      isaretSurumu.current += 1;
      setPrepDone(onceki);
      toast.error("Liste sıfırlanamadı", { description: "Bağlantını kontrol edip tekrar dene." });
    });
  };

  // Kargo durumu sipariş listesinden ayrı ve sık tazelenir (liste önbellekli, kargo canlı).
  const { gonderiler: kargoGonderileri, onaylar: kargoOnaylari } = useKargoGonderileri(
    Boolean(data?.orders?.some((o) => o.platform === "shopify"))
  );
  const orders = useMemo(
    () => (data?.orders ?? []).map((o) => kargoyuSipariseEkle(o, kargoGonderileri, kargoOnaylari)),
    [data, kargoGonderileri, kargoOnaylari]
  );
  // Otomatik kargonun açamadığı, hâlâ gönderilmeyi bekleyen siparişler (en eski üstte).
  const kargoOnayBekleyenler = useMemo(
    () =>
      orders
        .filter(
          (o): o is typeof o & { kargoOnayi: KargoOnayi } =>
            Boolean(o.kargoOnayi) && !o.kargoGonderisi && (o.statusKind === "pending" || o.statusKind === "processing")
        )
        .sort((a, b) => a.kargoOnayi.an - b.kargoOnayi.an),
    [orders]
  );
  const summary = data?.summary;
  const dakikaDamgasi = useDakika();

  // ── Günlük bakış ────────────────────────────────────────────────────────────
  // Gün sınırı yalnız tarayıcıda hesaplanır (sunucu saatiyle oynamasın); gün anahtarı gün
  // içinde değişmediği için toplamlar boşuna yeniden hesaplanmaz.
  const clientNow = useClientNow();
  const todayKey = clientNow == null ? null : dayKey(new Date(clientNow));
  const yesterdayKey =
    clientNow == null ? null : dayKey(new Date(clientNow - 86_400_000));
  const todayBucket = useMemo(
    () => bucketForDay(orders, todayKey),
    [orders, todayKey]
  );
  const yesterdayBucket = useMemo(
    () => bucketForDay(orders, yesterdayKey),
    [orders, yesterdayKey]
  );
  /** Gönderilmeyi bekleyen siparişler — hazırlık listesinin kapsamıyla aynı. */
  const openOrderCount = useMemo(
    () =>
      orders.filter(
        (o) => o.statusKind === "pending" || o.statusKind === "processing"
      ).length,
    [orders]
  );

  const freshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Yeni gelen siparişler — bir sonraki yenilemede vurgulanır. İlk yüklemede hiçbiri "yeni"
  // sayılmaz (yoksa açılışta bütün liste yanıp söner).
  const seenOrderIds = useRef<Set<string> | null>(null);
  const [freshOrderIds, setFreshOrderIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (orders.length === 0) return;
    const ids = new Set(orders.map((o) => `${o.platform}-${o.id}`));
    const known = seenOrderIds.current;
    seenOrderIds.current = ids;
    if (!known) return;
    const added = [...ids].filter((id) => !known.has(id));
    // ⚠️ Zamanlayıcı efektin temizliğine BAĞLANMAZ. Bağlıyken şu oluyordu: rozet yanar, sonra
    // yeni sipariş EKLENMEDEN başka bir şey değişince (durum/kâr) efekt yeniden koşar, React
    // önce eski temizliği çalıştırıp zamanlayıcıyı öldürür, bu dal da erken döndüğü için yenisi
    // kurulmaz → "Yeni" rozeti ve mor halka kalıcı olarak takılı kalırdı.
    if (added.length === 0) return;
    setFreshOrderIds(new Set(added));
    if (freshTimer.current) clearTimeout(freshTimer.current);
    freshTimer.current = setTimeout(() => setFreshOrderIds(new Set()), 15_000);
  }, [orders]);
  // Zamanlayıcı yalnız bileşen sökülürken temizlenir.
  useEffect(
    () => () => {
      if (freshTimer.current) clearTimeout(freshTimer.current);
    },
    []
  );
  const manualSummary = useMemo<SummaryBucket>(() => {
    if (summary?.manual) return summary.manual;
    return orders.reduce<SummaryBucket>(
      (bucket, order) => {
        // Toplama girme koşulu sunucudakiyle aynı yerden okunur (iptal/eksik/döviz dışı hariç).
        if (order.platform !== "manual" || !countsInSummary(order)) {
          return bucket;
        }
        bucket.revenue += order.total;
        bucket.profit += order.profit ?? 0;
        bucket.orderCount += 1;
        if (order.profit == null || order.profitPartial) {
          bucket.incompleteOrders = (bucket.incompleteOrders ?? 0) + 1;
        }
        return bucket;
      },
      { revenue: 0, profit: 0, orderCount: 0, incompleteOrders: 0 }
    );
  }, [orders, summary?.manual]);

  /**
   * Manuel sipariş değişikliğini listeye YERİNDE uygula.
   *
   * Eskiden her ekleme/düzenleme/silme sonrası liste sıfırdan çekiliyordu: üç pazaryeri yeniden
   * sorgulanıyor ve tek bir kayıt için ~4 saniye bekleniyordu. Değişen tek şey manuel sipariş
   * olduğuna göre satırı ve özet toplamlarını burada güncellemek yeter — rakamlar sunucudan
   * geldiği gibi kullanılır, yeniden hesaplanmaz.
   */
  const applyManualOrderToList = (
    saved: ManualOrderSaveResult | null,
    removedId?: string
  ) => {
    // Liste henüz hiç yüklenmediyse yerinde güncellenecek bir şey yok — normal yoldan gelsin.
    if (!queryClient.getQueryData<OrdersResponse>(["orders"])) {
      void queryClient.invalidateQueries({ queryKey: ["orders"] });
      return;
    }
    queryClient.setQueryData<OrdersResponse>(["orders"], (current) => {
      if (!current) return current;
      const targetId = saved?.id ?? removedId;
      if (!targetId) return current;
      const previous =
        current.orders.find((o) => o.platform === "manual" && o.id === targetId) ??
        null;
      const rest = current.orders.filter(
        (o) => !(o.platform === "manual" && o.id === targetId)
      );
      const yeniSatir = saved ? manualOrderRow(saved) : null;
      // Sunucuyla AYNI kural (core/order-window): pencere dışındaki tarih listelenmez — işi
      // bitmemiş elle sipariş hariç; o listede kalır ama özetlere girmez.
      const cutoff = windowCutoff(current.summary?.days ?? 30);
      const tarih = yeniSatir?.date ? new Date(yeniSatir.date).getTime() : null;
      // Özet dönemi sunucudan (bu ayın 1'i); yoksa (eski gövde) 30 günlük pencere.
      const ozetBas = current.summary?.from ? Date.parse(current.summary.from) : cutoff;
      const next = yeniSatir
        ? {
            ...yeniSatir,
            outsideWindow: tarih != null && !(tarih >= cutoff),
            previousMonth: tarih != null && tarih < ozetBas,
          }
        : null;
      const visible =
        next &&
        siparisListedeKalir(
          { platform: next.platform, statusKind: next.statusKind, tarihMs: tarih },
          cutoff
        )
          ? next
          : null;
      const orders = visible ? [...rest, visible] : rest;
      orders.sort((a, b) => {
        const ta = a.date ? new Date(a.date).getTime() : 0;
        const tb = b.date ? new Date(b.date).getTime() : 0;
        return tb - ta;
      });
      const delta = addBucket(
        summaryDelta(previous, -1),
        summaryDelta(visible, 1)
      );
      return {
        ...current,
        orders,
        summary: {
          ...current.summary,
          manual: addBucket(current.summary?.manual, delta),
          total: addBucket(current.summary?.total, delta),
        },
      };
    });
  };

  const deleteManualMutation = useMutation({
    mutationFn: (order: UnifiedOrder) => {
      const id = order.manualOrderId || order.id;
      return fetchJson(order.editHref || `/api/manual-orders/${id}`, {
        method: "DELETE",
      });
    },
    onSuccess: async (_result, order) => {
      applyManualOrderToList(null, order.manualOrderId || order.id);
      await queryClient.invalidateQueries({ queryKey: ["finance-monthly"] });
      toast.success("Manuel sipariş silindi");
    },
    onError: (error) =>
      toast.error(
        error instanceof Error ? error.message : "Manuel sipariş silinemedi"
      ),
  });

  /**
   * Satır işleyicileri SABİT referanslı. Eskiden her satıra her çizimde yeni fonksiyon
   * veriliyordu; `OrderRow`'un `memo`'su bu yüzden hiç tutmuyor, kaydırırken (sanallaştırıcı her
   * adımda sayfayı yeniden çizer) görünen bütün satırlar baştan çiziliyordu (19 Kas 2026 denetimi).
   */
  const deleteManualMutate = deleteManualMutation.mutate;
  const manuelSiparisiDuzenle = useCallback((o: UnifiedOrder) => {
    setEditingManual({
      id: o.id,
      manualOrderId: o.manualOrderId,
      editHref: o.editHref,
      orderNumber: o.orderNumber,
      date: o.date,
      customer: o.customer,
      statusKind: o.statusKind === "other" ? "processing" : o.statusKind,
      total: o.total,
      items: o.items,
    });
  }, []);
  const manuelSiparisiSil = useCallback(
    (o: UnifiedOrder) => {
      if (window.confirm(`"${o.orderNumber}" manuel siparişini silmek istiyor musun? Bu işlem geri alınamaz.`)) {
        deleteManualMutate(o);
      }
    },
    [deleteManualMutate]
  );

  /**
   * Durum DIŞINDAKİ tüm filtreler uygulanmış ara liste. Kurallar siparis-filtre.ts'te:
   * çipler, "maliyet eksik" bağlantısı ve liste artık AYNI kümeden üretiliyor.
   */
  const beforeStatus = useMemo(
    () =>
      filterOrdersBeforeStatus(orders, {
        platform,
        search: debouncedSearch,
        onlyMissingCost: onlyIncomplete,
      }),
    [orders, platform, debouncedSearch, onlyIncomplete]
  );

  const statusChips = useMemo(() => statusChipCounts(beforeStatus), [beforeStatus]);

  /** Listede görünen ama üstteki toplamlara girmeyen sipariş sayısı (iptal/iade, bilgisi eksik). */
  /** Listede duran önceki ay siparişleri — özet bu ayı sayar. */
  const previousMonthCount = useMemo(() => orders.filter((o) => o.previousMonth).length, [orders]);
  const excludedFromSummary = Math.max(
    0,
    orders.length - previousMonthCount - (summary?.total.orderCount ?? orders.length)
  );
  // Raporlar'la aynı dönem etiketi ("1–23 Kasım").
  const ozetDonem = ozetDonemEtiketi(summary, dakikaDamgasi);
  /**
   * Verisi alınamayan kaynaklar. Boşsa toplamlar tam. Doluysa ekrandaki her rakam eksik bir
   * veriyle hesaplanmıştır ve bunu SÖYLEMEK zorundayız — "₺0" da bir cevap gibi görünüyor.
   */
  const missingSources = summary?.quality?.missingSources ?? [];
  // n11 yalnız bağlıysa (ya da bu ay siparişi varsa) özet şeridinde ve süzgeçte görünür.
  const n11Gorunur = Boolean((data?.n11 && !data.n11.notConfigured) || (summary?.n11?.orderCount ?? 0) > 0);
  const unknownStatusOrders = summary?.quality?.unknownStatusOrders ?? 0;

  const filtered = useMemo(
    () => (status === "all" ? beforeStatus : beforeStatus.filter((o) => o.statusKind === status)),
    [beforeStatus, status]
  );

  // Hazırlık listesi üstteki platform/arama filtrelerine uyar, durum çipine uymaz:
  // kapsamı zaten "gönderilmeyi bekleyenler".
  const prepItems = useMemo(() => buildPrepItems(beforeStatus), [beforeStatus]);
  const prepUnitTotal = useMemo(
    () => prepItems.reduce((sum, item) => sum + item.quantity, 0),
    [prepItems]
  );
  const prepOrderCount = useMemo(() => {
    const numbers = new Set<string>();
    for (const item of prepItems) for (const no of item.orderNumbers) numbers.add(no);
    return numbers.size;
  }, [prepItems]);
  const prepDoneCount = useMemo(
    () => prepItems.filter((item) => prepDoneSet.has(item.key)).length,
    [prepItems, prepDoneSet]
  );
  const prepProgress = prepItems.length ? prepDoneCount / prepItems.length : 0;

  // ── Sayfalama ──────────────────────────────────────────────────────────────
  // Liste sanallaştırılmış olsa da satırlar açılıp kapandıkça yükseklikleri değişiyor ve
  // TanStack Virtual TÜM satırları yeniden ölçüyor; sipariş sayısı büyüdükçe bu iş artıyor.
  // Sayfalama o işi sabit bir üst sınırda tutar (ve uzun listede gezinmeyi kolaylaştırır).
  const [pageSize, setPageSize] = useState(50);
  const [page, setPage] = useState(0);
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  // Filtre/arama değişince başa dön (aksi halde boş sayfada kalınabilir).
  useEffect(() => { setPage(0); }, [platform, status, debouncedSearch, onlyIncomplete, pageSize]);
  const safePage = Math.min(page, pageCount - 1);
  const pageItems = useMemo(
    () => filtered.slice(safePage * pageSize, safePage * pageSize + pageSize),
    [filtered, safePage, pageSize]
  );

  // ── Virtualization (Ürünler'le aynı kanıtlanmış desen) — uzun sipariş listesinde DOM birikmesin. ──
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setScrollEl(document.querySelector<HTMLElement>("main"));
  }, []);
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useEffect(() => {
    if (!scrollEl) return;
    const measure = () => {
      const el = listRef.current;
      if (!el || !scrollEl) return;
      setScrollMargin(
        el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
      );
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
    // safePage/pageSize + onlyIncomplete de bağımlı: sayfa değişince liste içeriği, filtre bandı
    // açılıp kapanınca da listenin ÜSTTEN ofseti değişiyor → scrollMargin yeniden ölçülmeli.
    // view: hazırlık görünümünde durum çipleri gizleniyor, listeye dönünce ofset değişiyor.
  }, [scrollEl, isLoading, platform, status, filtered.length, safePage, pageSize, onlyIncomplete, view]);

  // Gün başlıkları (Bugün · Dün · 7 Ekim Çarşamba) listenin satırı olarak araya girer.
  const simdiGun = useClientNow();
  const satirlar = useMemo(() => gunlereBol(pageItems, simdiGun ?? 0), [pageItems, simdiGun]);
  const sik = yogunluk === "sik";
  // TanStack Virtual callback tabanlı API döndürür; React Compiler bu bileşeni bilinçli olarak atlar.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: satirlar.length,
    getScrollElement: () => scrollEl,
    estimateSize: (i) => (satirlar[i]?.tur === "gun" ? 34 : sik ? 58 : 84),
    overscan: 8,
    scrollMargin,
    getItemKey: (i) => {
      const r = satirlar[i];
      if (!r) return i;
      return r.tur === "gun" ? `gun-${r.anahtar}` : `${r.siparis.platform}-${r.siparis.id}`;
    },
  });
  const vItems = rowVirtualizer.getVirtualItems();
  const padTop = vItems.length > 0 ? Math.max(0, vItems[0].start - scrollMargin) : 0;
  const padBottom =
    vItems.length > 0 ? Math.max(0, rowVirtualizer.getTotalSize() - vItems[vItems.length - 1].end) : 0;

  return (
    <EtiketSaglayici siparisler={orders} gorunenler={filtered}>
    <div className="p-6 space-y-5 mx-auto w-full max-w-[1600px]">
      {/* Başlık */}
      <header className="flex flex-wrap items-center justify-between gap-4 animate-in fade-in slide-in-from-top-2 duration-500 motion-reduce:animate-none">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-[#9B5CFF] to-[#4F8CFF] text-white shadow-[0_12px_30px_-12px_rgba(122,126,255,0.9)]">
            <ClipboardList className="size-5" />
          </span>
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight">Siparişler</h1>
            <FreshnessLine
              computedAt={data?.computedAt}
              fetching={isFetching}
              onRefresh={refreshOrders}
            />
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <Button
            size="sm"
            className="h-9 gap-2 rounded-xl border-0 bg-gradient-to-br from-[#8B6CFF] to-[#5B8CFF] px-3.5 text-white shadow-[0_10px_24px_-12px_rgba(122,126,255,0.95)] transition hover:-translate-y-px hover:brightness-110 active:scale-[0.97] motion-reduce:hover:translate-y-0"
            onClick={() => setManualCreateOpen(true)}
          >
            <Plus className="h-4 w-4" />
            Manuel Sipariş
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={refreshOrders}
            className="h-9 gap-2 rounded-xl border-0 bg-white/[0.04] px-3.5 ring-1 ring-white/[0.08] transition hover:bg-white/[0.08] active:scale-[0.97]"
          >
            <RefreshCw className={cn("h-4 w-4", isFetching && "animate-spin")} />
            Yenile
          </Button>
        </div>
      </header>

      {/* Çekim sırasında ne olduğunu göster — "Yenile" üç pazaryerinden CANLI çekiyor ve
          10-20 saniye sürebiliyor. Artık sunucu her kaynağı bitirdikçe bildiriyor: kaçıncı
          adımda olduğumuz ve hangi kaynaktan kaç sipariş geldiği gerçek veriden yazılıyor. */}
      {isFetching && !sessizCekim && <FetchProgress active />}

      {/* Bugünün özeti — "bugün ne geldi, ne kazandım" için 30 günlük özete inmek gerekmesin. */}
      {isLoading ? (
        <Skeleton className="h-[86px] w-full rounded-xl" />
      ) : error && !data ? (
        // Veri HİÇ gelmediyse "bugün 0 sipariş · ₺0 ciro" YAZILMAZ. Sıfır, gerçek bir sıfır
        // gibi okunur ve kullanıcı o gün satış olmadığını sanır (BİLİNMEYEN ≠ SIFIR).
        <div className="rounded-xl border border-rose-400/40 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-rose-400">Bugünün özeti alınamadı</p>
            <p className="text-xs text-muted-foreground mt-0.5">Bağlantını kontrol edip tekrar dene.</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isFetching}>
            {isFetching ? "Deneniyor…" : "Tekrar dene"}
          </Button>
        </div>
      ) : (
        <DailyStrip
          today={todayBucket}
          yesterday={yesterdayBucket}
          openCount={openOrderCount}
          ready={clientNow != null}
          missingSources={missingSources}
          onOpenPrep={() => setView("hazirlik")}
        />
      )}

      {/* İskelet gerçek düzenle aynı hücre sayısında: veri gelince sayfa zıplamaz. */}
      {isLoading && (
        <Card className="rounded-2xl border-white/[0.07] shadow-[0_24px_60px_-40px_rgba(0,0,0,0.85)] overflow-hidden">
          <CardContent className="grid grid-cols-2 gap-3 py-3 md:grid-cols-3 xl:grid-cols-6">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="space-y-1.5">
                <Skeleton className="h-3 w-16 rounded" />
                <Skeleton className="h-6 w-24 rounded" />
                <Skeleton className="h-2.5 w-14 rounded" />
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* 30 günlük özet şeridi — bir kaynak alınamadıysa sipariş olmasa da gösterilir
          (yoksa "sipariş yok" ekranı, aslında alınamamış veriyi sıfır gibi gösteriyordu). */}
      {summary && (summary.total.orderCount > 0 || missingSources.length > 0) && (
        <Card className="rounded-2xl border-white/[0.07] shadow-[0_24px_60px_-40px_rgba(0,0,0,0.85)] overflow-hidden animate-in fade-in slide-in-from-bottom-2 duration-500 fill-mode-both">
          <CardContent className={cn("grid grid-cols-2 gap-3 py-3 md:grid-cols-3", n11Gorunur ? "md:grid-cols-4 xl:grid-cols-7" : "xl:grid-cols-6")}>
            {ozetDonem && (
              <p className="col-span-full -mb-1 text-[11px] font-semibold uppercase tracking-wider text-[#A9AEFF]/80 animate-in fade-in duration-300">
                Bu ay · {ozetDonem}
              </p>
            )}
            <SummaryStat
              label={`${summary.total.orderCount} sipariş`}
              value={<AnimatedNumber value={summary.total.revenue} format={fmtMoney} />}
              sub={missingSources.length > 0 ? "Toplam ciro · eksik veri" : "Toplam ciro"}
              subColor={missingSources.length > 0 ? "#A9AEFF" : undefined}
              strong
            />
            <SummaryStat
              label="Sipariş kârı"
              value={<AnimatedNumber value={summary.total.profit} format={fmtMoney} />}
              sub={summary.total.incompleteOrders ? `${summary.total.incompleteOrders} siparişte maliyet eksik` : "tahmini"}
              subColor={summary.total.incompleteOrders ? "#A9AEFF" : undefined}
              color={summary.total.profit >= 0 ? "#34D399" : "#FB7185"}
              // Uyarıya tıkla → yalnız maliyeti eksik siparişler listelenir (tekrar tıkla → kaldır).
              onSubClick={
                summary.total.incompleteOrders
                  ? () => {
                      setOnlyIncomplete((v) => !v);
                      setPlatform("all");
                      setStatus("all");
                    }
                  : undefined
              }
              subActive={onlyIncomplete}
            />
            <PlatformStat label="Shopify" platform="shopify" bucket={summary.shopify} status={data?.shopify} />
            <PlatformStat label="Trendyol" platform="trendyol" bucket={summary.trendyol} status={data?.trendyol} />
            <PlatformStat label="Hepsiburada" platform="hepsiburada" bucket={summary.hepsiburada} status={data?.hepsiburada} />
            {n11Gorunur && (
              <PlatformStat
                label="n11"
                platform="n11"
                bucket={summary.n11 ?? { revenue: 0, profit: 0, orderCount: 0, incompleteOrders: 0 }}
                status={data?.n11}
              />
            )}
            <PlatformStat label="Manuel" platform="manual" bucket={manualSummary} status={data?.manual} />
            {/* Rakamların eksik olduğunu SÖYLE — sessiz yarım toplam en tehlikelisi. */}
            {missingSources.length > 0 && (
              <p className="col-span-full flex items-center gap-1.5 text-[10px] font-medium text-[#C9D2F2] animate-in fade-in duration-500">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                {missingSources.join(", ")} verisi alınamadı — ciro ve kâr toplamları eksik.
              </p>
            )}
            {data?.trendyol?.iadeBilinmiyor && (
              <p className="col-span-full flex items-center gap-1.5 text-[10px] font-medium text-[#C9D2F2] animate-in fade-in duration-500">
                <RotateCcw className="h-3 w-3 shrink-0" />
                Trendyol iadeleri alınamadı — bazı iadeler satış görünebilir.
              </p>
            )}
            {/* Listedeki sipariş sayısı ile özetteki sayı neden farklı — tek satırda. */}
            {previousMonthCount > 0 && (
              <p className="col-span-full text-[10px] text-muted-foreground animate-in fade-in duration-500">
                Listedeki {previousMonthCount} sipariş geçen aydan — toplamlar bu ayı sayar.
              </p>
            )}
            {excludedFromSummary > 0 && (
              <p className="col-span-full text-[10px] text-muted-foreground animate-in fade-in duration-500">
                Listede {excludedFromSummary} sipariş daha var — iptal/iade ya da tutarı
                okunamayanlar toplamlara girmiyor.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {(summary?.quality?.unsupportedCurrencyOrders ?? 0) > 0 && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5">
          <CardContent className="py-3 flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-[#C9D2F2]">
                TRY dışındaki siparişler TL toplamına eklenmedi
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {summary?.quality?.unsupportedCurrencyOrders} sipariş döviz kuru dönüşümü
                olmadığı için üstteki ciro ve kâr toplamlarının dışında tutuldu
                {summary?.quality?.unsupportedCurrencies?.length
                  ? `: ${summary.quality.unsupportedCurrencies
                      .map(({ currency, orderCount }) => `${currency} (${orderCount})`)
                      .join(", ")}.`
                  : "."}{" "}
                Sipariş tutarları aşağıda kendi para birimiyle gösteriliyor.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {unknownStatusOrders > 0 && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5 animate-in fade-in slide-in-from-top-1 duration-300">
          <CardContent className="py-3 flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-[#C9D2F2]">
                {unknownStatusOrders} siparişin durumu tanınmadı
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Satış mı iade mi belli olmadığı için toplamlara katılmadı
                {summary?.quality?.unknownStatuses?.length
                  ? `: ${summary.quality.unknownStatuses
                      .map(({ status, orderCount }) => `${status} (${orderCount})`)
                      .join(", ")}.`
                  : "."}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {(summary?.quality?.partialReturnOrders ?? 0) > 0 && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5 animate-in fade-in slide-in-from-top-1 duration-300">
          <CardContent className="py-3 flex items-start gap-3">
            <RotateCcw className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-[#C9D2F2]">
                {summary?.quality?.partialReturnOrders} siparişte iade edilmiş ürün var
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Ciro platformun bildirdiği tutar — iade edilen ürün düşülmedi.
              </p>
            </div>
          </CardContent>
        </Card>
      )}
      {(summary?.quality?.returnLossOrders ?? 0) > 0 && (
        <Card className="gap-0 py-0 rounded-2xl border-rose-400/30 bg-rose-500/5 animate-in fade-in slide-in-from-top-1 duration-300">
          <CardContent className="py-3 flex items-start gap-3">
            <TrendingDown className="h-4 w-4 text-rose-400 mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-rose-400">
                {summary?.quality?.returnLossOrders} iade siparişin kargo zararı:{" "}
                <span className="tabular-nums">
                  −
                  <AnimatedNumber
                    value={summary?.quality?.returnLossTotal ?? 0}
                    format={(n) => fmtMoney2(n, "TRY")}
                  />
                </span>
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">Net kâra dahil edildi.</p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Yenileme düştü ama elde liste var: liste kaybolmaz, yalnız kısa bir şerit çıkar. */}
      {error && data && (
        <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#7A7EFF]/[0.06] px-4 py-2.5 ring-1 ring-[#7A7EFF]/25 animate-in fade-in slide-in-from-top-1 duration-300">
          <p className="flex min-w-0 items-center gap-2 text-xs font-medium text-[#C9D2F2]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[#A9AEFF]" />
            Liste güncellenemedi — son alınan gösteriliyor.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 rounded-lg text-xs"
            onClick={refreshOrders}
            disabled={isFetching}
          >
            {isFetching ? "Deneniyor…" : "Tekrar dene"}
          </Button>
        </div>
      )}

      {/* Platform uyarıları */}
      {data?.shopify?.needsAdminToken && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5">
          <CardContent className="py-3 flex items-start gap-3">
            <KeyRound className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-[#C9D2F2]">Shopify siparişleri için Client ID + Secret gerekli</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Storefront token siparişleri vermez. Shopify dev dashboard → uygulaman → Ayarlar →
                Kimlik bilgileri&apos;ndeki <strong>İstemci Kimliği + Gizli anahtar</strong>&apos;ı{" "}
                <Link href="/api-settings" className="text-primary underline underline-offset-2">Entegrasyonlar</Link>{" "}
                sayfasına ekle (read_orders izinli). Trendyol siparişleri aşağıda listeleniyor.
              </p>
            </div>
          </CardContent>
        </Card>
      )}
      {data?.shopify && !data.shopify.ok && !data.shopify.needsAdminToken && !data.shopify.notConfigured && (
        <PlatformError platform="Shopify" message={data.shopify.error} />
      )}
      {data?.trendyol && !data.trendyol.ok && !data.trendyol.notConfigured && (
        <PlatformError platform="Trendyol" message={data.trendyol.error} />
      )}
      {data?.hepsiburada && !data.hepsiburada.ok && !data.hepsiburada.notConfigured && (
        <PlatformError platform="Hepsiburada" message={data.hepsiburada.error} />
      )}
      {data?.n11 && !data.n11.ok && !data.n11.notConfigured && (
        <PlatformError platform="n11" message={data.n11.error} />
      )}
      {data?.manual && !data.manual.ok && (
        <PlatformError platform="Manuel" message={data.manual.error} />
      )}
      {(data?.manual?.incompleteCount ?? 0) > 0 && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5">
          <CardContent className="py-3 flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="text-sm">
              <p className="font-medium text-[#C9D2F2]">
                {data?.manual?.incompleteCount} manuel sipariş açılamadı
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Kaydı bozuk göründü; listeye ve toplamlara girmedi.
              </p>
            </div>
          </CardContent>
        </Card>
      )}
      {data?.financeHistory && !data.financeHistory.ok && (
        <Card className="gap-0 py-0 rounded-2xl border-[#7A7EFF]/40 bg-[#7A7EFF]/5">
          <CardContent className="py-3 flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
            <div className="min-w-0 text-sm">
              <p className="font-medium text-[#C9D2F2]">
                Raporlara kaydedilemedi
              </p>
              {/* Ham teknik hata metni kullanıcıya gösterilmez (arayüz kuralı) — sunucu günlüğüne yazılıyor. */}
              <p className="text-xs text-muted-foreground mt-0.5">
                Siparişler listelendi ama aylık rapora işlenmedi. Yenile&apos;ye bas.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Görünüm seçimi — sipariş sipariş bakmak ya da paketleme için ürün bazında toplamak. */}
      <div className="inline-flex gap-0.5 rounded-xl bg-white/[0.03] p-1 ring-1 ring-white/[0.07]">
        {([
          { key: "liste", label: "Sipariş listesi", icon: ClipboardList },
          { key: "hazirlik", label: "Hazırlık", icon: PackageCheck },
        ] as const).map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            onClick={() => setView(key)}
            className={cn(
              "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium outline-hidden transition-all duration-200 active:scale-95 focus-visible:ring-2 focus-visible:ring-[#7A7EFF]/60",
              view === key
                ? "bg-gradient-to-br from-[#9B5CFF]/25 to-[#4F8CFF]/15 text-foreground ring-1 ring-[#7A7EFF]/30"
                : "text-muted-foreground hover:bg-white/[0.05] hover:text-foreground"
            )}
          >
            <Icon className="h-3.5 w-3.5" />
            {label}
            {key === "hazirlik" && prepItems.length - prepDoneCount > 0 && (
              <span className="rounded-full bg-primary/15 px-1.5 py-px text-[10px] font-semibold tabular-nums text-primary">
                {prepItems.length - prepDoneCount}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Kontroller */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex gap-0.5 rounded-xl bg-white/[0.03] p-1 ring-1 ring-white/[0.07]">
          {(["all", "shopify", "trendyol", "hepsiburada", ...(n11Gorunur ? (["n11"] as const) : []), "manual"] as const).map((p) => (
            <button
              key={p}
              onClick={() => setPlatform(p)}
              className={cn(
                "px-3 py-1.5 text-xs font-medium rounded-lg transition-all duration-200 flex items-center gap-1.5 active:scale-95",
                platform === p ? "bg-white/[0.08] text-foreground ring-1 ring-white/[0.1]" : "text-muted-foreground hover:bg-white/[0.05] hover:text-foreground"
              )}
              style={platform === p && p !== "all" ? { color: PLATFORM_INFO[p].color } : undefined}
            >
              {p !== "all" && <PlatformLogo platform={p} className="h-3 w-3" />}
              {p === "all" ? "Tümü" : PLATFORM_INFO[p].label}
            </button>
          ))}
        </div>

        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Ara: sipariş no, müşteri, ürün..." className="pl-8 h-9 rounded-xl border-white/[0.08] bg-white/[0.03] dark:bg-white/[0.03] focus-visible:border-[#7A7EFF]/50 focus-visible:ring-[#7A7EFF]/25" />
        </div>
      </div>

      {/* "Maliyet eksik" filtresi açıkken kullanıcı NEDEN az sipariş gördüğünü bilsin. */}
      {onlyIncomplete && (
        <div className="flex items-center gap-2 rounded-lg border border-[#7A7EFF]/30 bg-[#7A7EFF]/10 px-3 py-2 text-xs animate-in fade-in slide-in-from-top-1 duration-200">
          <AlertTriangle className="h-3.5 w-3.5 text-[#A9AEFF] shrink-0" />
          <span className="flex-1">
            Yalnız <strong>maliyeti eksik</strong> siparişler gösteriliyor. Bir siparişi açıp
            işaretli ürüne tıkla, maliyetini gir.
          </span>
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setOnlyIncomplete(false)}>
            Filtreyi kaldır
          </Button>
        </div>
      )}

      <KargoOnayBandi siparisler={kargoOnayBekleyenler} />

      {/* Durum filtreleri — hazırlık görünümünün kapsamı zaten sabit, orada gösterilmez. */}
      {view === "liste" && (
      <div className="flex flex-wrap gap-1.5">
        {/* "Hepsi" de çipler de listenin TAM olarak aynı kümesinden sayılır. */}
        <StatusChip active={status === "all"} onClick={() => setStatus("all")} label="Hepsi" count={beforeStatus.length} />
        {statusChips.map(({ kind, count }) => (
          <StatusChip key={kind} active={status === kind} onClick={() => setStatus(kind)} label={STATUS_STYLE[kind].label} count={count} dot={STATUS_STYLE[kind].dot} />
        ))}
        {/* Trendyol kargo etiketi: seçim modunu açar (uygun sipariş yoksa görünmez). */}
        <div className="ml-auto flex items-center gap-2">
        <EtiketModuDugmesi />
        {/* Liste yoğunluğu (bu bilgisayarda hatırlanır): rahat kartlar ya da ekrana 2 kat sipariş. */}
        <div role="group" aria-label="Liste yoğunluğu" className="flex items-center gap-0.5 rounded-full border p-0.5">
          {(
            [
              ["rahat", "Rahat"],
              ["sik", "Sıkı"],
            ] as const
          ).map(([deger, etiket]) => (
            <button
              key={deger}
              type="button"
              aria-pressed={yogunluk === deger}
              onClick={() => setYogunluk(deger)}
              className={cn(
                "rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors",
                yogunluk === deger ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {etiket}
            </button>
          ))}
        </div>
        </div>
      </div>
      )}

      {/* Liste ya da hazırlık görünümü */}
      {view === "hazirlik" && error && !data ? (
        <EmptyState
          icon={AlertTriangle}
          title="Siparişler yüklenemedi"
          description="Bağlantını kontrol edip tekrar dene."
          action={
            <Button variant="outline" size="sm" onClick={refreshOrders} disabled={isFetching}>
              {isFetching ? "Deneniyor…" : "Tekrar dene"}
            </Button>
          }
        />
      ) : view === "hazirlik" ? (
        <PrepPanel
          items={prepItems}
          doneSet={prepDoneSet}
          unitTotal={prepUnitTotal}
          orderCount={prepOrderCount}
          doneCount={prepDoneCount}
          progress={prepProgress}
          loading={isLoading}
          onToggle={togglePrepDone}
          onReset={resetPrepDone}
        />
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-[76px] w-full rounded-xl" />
          ))}
        </div>
      ) : error && !data ? (
        <EmptyState
          icon={AlertTriangle}
          title="Siparişler yüklenemedi"
          description="Bağlantını kontrol edip tekrar dene."
          action={
            <Button variant="outline" size="sm" onClick={refreshOrders} disabled={isFetching}>
              {isFetching ? "Deneniyor…" : "Tekrar dene"}
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        // "Sipariş yok" ile "veri alınamadı" AYNI ŞEY DEĞİL: alınamayan veriyi boş liste
        // olarak göstermek, olmayan bir sıfırı doğru bilgi gibi sunuyordu.
        orders.length === 0 && missingSources.length > 0 ? (
          <EmptyState
            icon={AlertTriangle}
            title="Siparişler alınamadı"
            description={`${missingSources.join(", ")} yanıt vermedi. Yenile'ye basıp tekrar dene.`}
          />
        ) : (
          <EmptyState
            icon={PackageX}
            title={orders.length === 0 ? "Son 30 günde sipariş yok" : "Filtreyle eşleşen sipariş yok"}
            description={
              orders.length === 0
                ? "Platformlardan sipariş gelince veya manuel sipariş ekleyince burada listelenir."
                : "Filtre veya aramayı değiştirip tekrar dene."
            }
          />
        )
      ) : (
        <div ref={listRef}>
          {padTop > 0 && <div style={{ height: padTop }} />}
          {vItems.map((vi) => {
            const satir = satirlar[vi.index];
            if (!satir) return null;
            if (satir.tur === "gun") {
              return (
                <div
                  key={`gun-${satir.anahtar}`}
                  data-index={vi.index}
                  ref={rowVirtualizer.measureElement}
                  className="flex items-baseline gap-2 px-1 pb-1.5 pt-2"
                >
                  <span className="text-xs font-semibold text-foreground/85">{satir.etiket}</span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">{satir.adet} sipariş</span>
                </div>
              );
            }
            const o = satir.siparis;
            return (
              <div
                key={`${o.platform}-${o.id}`}
                data-index={vi.index}
                ref={rowVirtualizer.measureElement}
                className={sik ? "pb-1" : "pb-2"}
              >
                <OrderRow
                  sik={sik}
                  order={o}
                  isNew={freshOrderIds.has(`${o.platform}-${o.id}`)}
                  deleting={
                    deleteManualMutation.isPending &&
                    deleteManualMutation.variables?.id === o.id
                  }
                  onEdit={manuelSiparisiDuzenle}
                  onDelete={manuelSiparisiSil}
                  onMaliyetGir={setMaliyetHedefi}
                  onUrunBagla={setBaglaHedefi}
                />
              </div>
            );
          })}
          {padBottom > 0 && <div style={{ height: padBottom }} />}
        </div>
      )}

      {/* Sayfalama — tek sayfaya sığıyorsa gösterilmez (gereksiz kalabalık yapmasın). */}
      {view === "liste" && filtered.length > pageSize && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <span className="text-xs text-muted-foreground tabular-nums">
            {safePage * pageSize + 1}–{Math.min(filtered.length, (safePage + 1) * pageSize)} / {filtered.length} sipariş
          </span>
          <div className="flex items-center gap-2">
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="h-8 rounded-md border bg-background px-2 text-xs"
              title="Sayfa başına sipariş"
            >
              {[25, 50, 100, 200].map((n) => (
                <option key={n} value={n}>{n} / sayfa</option>
              ))}
            </select>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={safePage === 0}
              onClick={() => { setPage(safePage - 1); scrollEl?.scrollTo({ top: 0, behavior: "smooth" }); }}
            >
              Önceki
            </Button>
            <span className="text-xs tabular-nums text-muted-foreground px-1">
              {safePage + 1} / {pageCount}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={safePage >= pageCount - 1}
              onClick={() => { setPage(safePage + 1); scrollEl?.scrollTo({ top: 0, behavior: "smooth" }); }}
            >
              Sonraki
            </Button>
          </div>
        </div>
      )}

      {maliyetHedefi && (
        <SatirMaliyetiDialog hedef={maliyetHedefi} onClose={() => setMaliyetHedefi(null)} />
      )}
      {baglaHedefi && <UrunBaglaDialog hedef={baglaHedefi} onClose={() => setBaglaHedefi(null)} />}

      <ManualOrderDialog
        open={manualCreateOpen || editingManual !== null}
        editing={editingManual}
        onSaved={applyManualOrderToList}
        onOpenChange={(open) => {
          if (!open) {
            setManualCreateOpen(false);
            setEditingManual(null);
          }
        }}
      />
    </div>
    </EtiketSaglayici>
  );
}

/** Bu süreden eski liste "bayat" sayılır — kullanıcı görsün ve tek tıkla tazeleyebilsin. */
const STALE_AFTER_MS = 10 * 60_000;

// Bağıl zaman metni kendi kendini tazelesin diye yarım dakikada bir tikleyen saat. Değer kovalara
// yuvarlanır (aynı render turunda aynı sonucu vermek zorunda) ve sunucuda null döner — böylece
// metin yalnız tarayıcıda üretilir, sunucu/tarayıcı saat farkı ekranı bozmaz.
const CLOCK_TICK_MS = 30_000;
function subscribeClock(onChange: () => void): () => void {
  const timer = setInterval(onChange, CLOCK_TICK_MS);
  return () => clearInterval(timer);
}
function clockSnapshot(): number {
  return Math.floor(Date.now() / CLOCK_TICK_MS) * CLOCK_TICK_MS;
}
function clockServerSnapshot(): null {
  return null;
}
function useClientNow(): number | null {
  return useSyncExternalStore<number | null>(
    subscribeClock,
    clockSnapshot,
    clockServerSnapshot
  );
}

/**
 * Başlığın altındaki tazelik satırı: "3 dakika önce güncellendi".
 * Sunucu hızlı açılış için kaydedilmiş bir listeyi de dönebiliyor; o zaman bu satır sararır ve
 * tıklanınca canlı çekim başlar. Zaman metni yalnız tarayıcıda üretilir (sunucu saatiyle
 * oynamasın diye) ve dakikada iki kez kendini tazeler.
 */
function FreshnessLine({
  computedAt,
  fetching,
  onRefresh,
}: {
  computedAt?: string | number | null;
  fetching: boolean;
  onRefresh: () => void;
}) {
  const now = useClientNow();

  if (now == null || computedAt == null) return null;
  const at = new Date(computedAt).getTime();
  if (!Number.isFinite(at)) return null;

  const stale = now - at > STALE_AFTER_MS;
  const label = `${formatRelativeTime(computedAt, now)} güncellendi`;
  const shared =
    "mt-1.5 inline-flex items-center gap-1.5 text-[11px] animate-in fade-in duration-500";

  if (!stale || fetching) {
    return (
      <span className={cn(shared, "text-muted-foreground", fetching && "opacity-60")}>
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500/70" />
        {label}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={onRefresh}
      className={cn(
        shared,
        "rounded-full border border-[#7A7EFF]/30 bg-[#7A7EFF]/10 px-2 py-0.5 font-medium text-[#C9D2F2] transition-colors hover:bg-[#7A7EFF]/20"
      )}
    >
      <span className="relative flex h-1.5 w-1.5">
        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#7A7EFF] opacity-70" />
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[#7A7EFF]" />
      </span>
      {label}
      <span className="opacity-70">·</span>
      Yenile
    </button>
  );
}

/**
 * Çekim ilerlemesi — BELİRLEYİCİ. Sunucu her kaynağı bitirdikçe işaretlediği için "3/4 kaynak"
 * uydurma değil; gelen sipariş sayıları da anında görünür (bir platform geldiyse beklemeye
 * gerek yok, sonucu orada yazar). Çubuk genişlikle çalıştığı için hareket azaltma açıkken de
 * görünür kalır.
 */
function FetchProgress({ active }: { active: boolean }) {
  const stage = useFetchStage(active);
  // Bitmiş bir turun kalıntısı yeni turun ilerlemesi gibi görünmesin: yalnız SÜREN tur okunur.
  const live = stage?.active ? stage : null;
  const sources = live?.sources ?? [];
  const total = live?.total ?? 0;
  const completed = live?.completed ?? 0;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;

  // Önbellekten karşılanan istekte sunucu hiçbir aşama bildirmez (hesap hiç koşmaz) → kaynak
  // listesi boş, çubuk %6'da takılı kalır ve kart anlamsız görünür. O durumda belirleyici bir
  // şey söyleyemeyiz; kartı hiç göstermemek, boş bir ilerleme göstermekten dürüst.
  if (sources.length === 0) return null;

  return (
    <div className="animate-in fade-in slide-in-from-top-1 duration-300 overflow-hidden rounded-lg border border-border/60 bg-muted/25">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2">
        <span className="flex items-center gap-2 text-xs font-medium">
          <span className="relative flex h-1.5 w-1.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-75" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-primary" />
          </span>
          Siparişler alınıyor
          {total > 0 && (
            <span className="tabular-nums text-muted-foreground">
              {completed}/{total} kaynak
            </span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          {sources.map((source, i) => (
            <span
              key={source.key}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors duration-300 animate-in fade-in",
                source.state === "done" &&
                  "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
                source.state === "error" &&
                  "border-rose-400/40 bg-rose-500/10 text-rose-300",
                source.state === "skipped" &&
                  "border-border/50 bg-background/40 text-muted-foreground/60",
                source.state === "pending" &&
                  "border-border/70 bg-background/60 text-muted-foreground"
              )}
              style={{ animationDelay: `${i * 70}ms`, animationFillMode: "both" }}
            >
              {source.key === "manual" ? (
                <Pencil className="h-2.5 w-2.5" />
              ) : (
                <PlatformLogo platform={source.key} className="h-2.5 w-2.5" />
              )}
              {SOURCE_LABEL[source.key] ?? source.key}
              {source.state === "done" && (
                <span className="tabular-nums font-semibold">{source.count}</span>
              )}
              {source.state === "error" && <span>alınamadı</span>}
              {source.state === "skipped" && <span>bağlı değil</span>}
            </span>
          ))}
        </span>
      </div>
      {/* Doluluk çubuğu: genişlik gerçek ilerlemeden gelir (hareket azaltmada da görünür). */}
      <div className="relative h-1 w-full overflow-hidden bg-border/40">
        <div
          className="h-full bg-primary/80 transition-[width] duration-500 ease-out"
          style={{ width: `${Math.max(6, percent)}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Günlük bakış: "bugün ne geldi, ne göndermeliyim, ne kazandım".
 * 30 günlük özetin yerine geçmez — onun yanında, üstte durur.
 */
function DailyStrip({
  today,
  yesterday,
  openCount,
  ready,
  missingSources,
  onOpenPrep,
}: {
  today: DayBucket;
  yesterday: DayBucket;
  openCount: number;
  /** Gün sınırı tarayıcıda hesaplanır; hazır olmadan rakam gösterilmez. */
  ready: boolean;
  /** Verisi alınamayan kaynaklar — doluysa bugünün rakamları da eksik. */
  missingSources: string[];
  onOpenPrep: () => void;
}) {
  if (!ready) return <Skeleton className="h-[120px] w-full rounded-2xl" />;

  const diff = today.revenue - yesterday.revenue;
  const hasCompare = yesterday.orderCount > 0 || today.orderCount > 0;

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <BugunKutusu sira={0} ikon={<CalendarDays className="size-3.5" />} baslik="Bugün">
          <p className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedNumber value={today.orderCount} />{" "}
            <span className="text-base font-medium text-muted-foreground">sipariş</span>
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {hasCompare ? `Dün ${yesterday.orderCount} sipariş` : "Henüz sipariş yok"}
          </p>
        </BugunKutusu>

        <BugunKutusu sira={1} ikon={<TrendingUp className="size-3.5" />} baslik="Bugünkü ciro">
          <p className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedNumber value={today.revenue} format={fmtMoney} />
          </p>
          {hasCompare ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              Dün {fmtMoney(yesterday.revenue)}
              {Math.abs(diff) >= 1 && (
                <span className={cn("ml-1 font-medium", diff > 0 ? "text-emerald-400" : "text-rose-400")}>
                  {diff > 0 ? "+" : "−"}
                  {fmtMoney(Math.abs(diff))}
                </span>
              )}
            </p>
          ) : (
            <p className="mt-0.5 text-xs text-muted-foreground">—</p>
          )}
        </BugunKutusu>

        <BugunKutusu sira={2} ikon={<Coins className="size-3.5" />} baslik="Bugünkü kâr">
          <p className={cn("text-2xl font-semibold tracking-tight tabular-nums", today.profit >= 0 ? "text-emerald-300" : "text-rose-300")}>
            <AnimatedNumber value={today.profit} format={fmtMoney} />
          </p>
          <p className={cn("mt-0.5 text-xs", today.incompleteOrders > 0 ? "text-[#C9D2F2]" : "text-muted-foreground")}>
            {today.incompleteOrders > 0 ? `${today.incompleteOrders} siparişte maliyet eksik` : "tahmini"}
          </p>
        </BugunKutusu>

        {/* Gönderilecek: iş bekliyorsa vurgulu; tıklayınca Hazırlık görünümü açılır. */}
        <button
          type="button"
          onClick={onOpenPrep}
          disabled={openCount === 0}
          className={cn(
            "group relative flex flex-col justify-between overflow-hidden rounded-2xl p-4 text-left ring-1 outline-hidden",
            "transition-[transform,box-shadow] duration-300 focus-visible:ring-2 focus-visible:ring-[#7A7EFF]/60",
            "animate-in fade-in slide-in-from-bottom-3 fill-mode-both duration-500 motion-reduce:animate-none",
            openCount > 0
              ? "bg-gradient-to-br from-[#9B5CFF]/20 to-[#4F8CFF]/10 ring-[#7A7EFF]/30 hover:-translate-y-0.5 hover:shadow-[0_20px_40px_-30px_rgba(122,126,255,0.7)] active:scale-[0.98] motion-reduce:hover:translate-y-0"
              : "bg-card ring-white/[0.07]"
          )}
          style={{ animationDelay: "180ms" }}
        >
          <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span className="grid size-7 place-items-center rounded-lg bg-white/[0.05] text-[#C9D2F2] ring-1 ring-white/[0.08]">
              <PackageCheck className="size-3.5" />
            </span>
            Gönderilecek
            {openCount > 0 && (
              <ArrowRight className="ml-auto size-3.5 opacity-0 transition-all duration-200 group-hover:translate-x-0.5 group-hover:opacity-60" />
            )}
          </span>
          <p className="mt-3 text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedNumber value={openCount} />{" "}
            <span className="text-base font-medium text-muted-foreground">sipariş</span>
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">{openCount > 0 ? "Kargo bekliyor · hazırlığa git" : "Bekleyen yok"}</p>
        </button>
      </div>

      {/* Bir kaynak alınamadıysa bugünün rakamları da eksiktir — sessiz kalınmaz. */}
      {missingSources.length > 0 && (
        <p className="flex items-center gap-1.5 text-[11px] font-medium text-[#C9D2F2]">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {missingSources.join(", ")} verisi alınamadı — bugünün rakamları eksik.
        </p>
      )}
    </div>
  );
}

/** Panel'deki "Bugün" kutularıyla aynı görünüm. */
function BugunKutusu({ sira, ikon, baslik, children }: { sira: number; ikon: ReactNode; baslik: string; children: ReactNode }) {
  return (
    <div
      className="group relative flex flex-col justify-between overflow-hidden rounded-2xl bg-card p-4 ring-1 ring-white/[0.07] transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:ring-white/[0.12] hover:shadow-[0_20px_40px_-30px_rgba(122,126,255,0.55)] animate-in fade-in slide-in-from-bottom-3 fill-mode-both duration-500 motion-reduce:animate-none motion-reduce:hover:translate-y-0"
      style={{ animationDelay: `${sira * 60}ms` }}
    >
      <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="grid size-7 place-items-center rounded-lg bg-white/[0.05] text-[#C9D2F2] ring-1 ring-white/[0.08] transition-colors group-hover:bg-[#7A7EFF]/15">
          {ikon}
        </span>
        {baslik}
      </span>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function SummaryStat({
  label,
  value,
  sub,
  subColor,
  color,
  platform,
  strong,
  onSubClick,
  subActive,
}: {
  label: string;
  value: ReactNode;
  sub: string;
  /** Alt metin rengi — eksik maliyet uyarısında amber. */
  subColor?: string;
  color?: string;
  platform?: OrderPlatform;
  strong?: boolean;
  /** Verilirse alt metin tıklanabilir olur (ör. "maliyet eksik" → o siparişleri filtrele). */
  onSubClick?: () => void;
  /** Filtre şu an açık mı (alt metin vurgulanır). */
  subActive?: boolean;
}) {
  const c = platform ? PLATFORM_INFO[platform].color : color;
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {platform && <PlatformLogo platform={platform} className="h-3 w-3" style={{ color: c }} />}
        <span className="truncate">{label}</span>
      </div>
      <div className={cn("tabular-nums mt-0.5", strong ? "text-xl font-bold" : "text-lg font-semibold")} style={c ? { color: c } : undefined}>
        {value}
      </div>
      <div className="text-[10px]" style={subColor ? { color: subColor } : undefined}>
        {onSubClick ? (
          <button
            onClick={onSubClick}
            className={cn(
              "inline-flex items-center gap-1 font-medium underline decoration-dotted underline-offset-2 transition-opacity hover:opacity-80",
              subActive && "no-underline rounded px-1 -mx-1 bg-current/15"
            )}
            title={subActive ? "Filtreyi kaldır" : "Bu siparişleri göster"}
          >
            {sub}
            <ArrowUpRight className="h-2.5 w-2.5" />
          </button>
        ) : (
          <span className={subColor ? "font-medium" : "text-muted-foreground"}>{sub}</span>
        )}
      </div>
    </div>
  );
}

/**
 * Pazaryeri kutusu.
 *
 * 🔴 Veri ALINAMADIĞINDA "₺0 · 0 sipariş" yazıyordu: kesin bir rakam gibi duruyor, o platformun
 * cirosu sessizce yok oluyordu. Artık alınamayan kaynak "—" gösterir ve nedenini söyler.
 * Kurulu olmayan platform bundan AYRI durumdur (eksiklik değil, kullanıcının tercihi).
 */
function PlatformStat({
  label,
  platform,
  bucket,
  status,
}: {
  label: string;
  platform: OrderPlatform;
  bucket: SummaryBucket;
  status?: PlatformStatus;
}) {
  if (status && !status.ok) {
    const notSetUp = status.notConfigured === true;
    const needsKey = status.needsAdminToken === true;
    return (
      <SummaryStat
        label={label}
        platform={platform}
        value={<span className="text-muted-foreground">—</span>}
        sub={notSetUp ? "bağlı değil" : needsKey ? "bağlantı gerekli" : "veri alınamadı"}
        subColor={notSetUp ? undefined : "#A9AEFF"}
      />
    );
  }
  return (
    <SummaryStat
      label={label}
      platform={platform}
      value={<AnimatedNumber value={bucket.revenue} format={fmtMoney} />}
      sub={`${bucket.orderCount} sipariş`}
    />
  );
}

function PlatformError({ platform, message }: { platform: string; message?: string }) {
  return (
    <Card className="border-rose-400/40 bg-rose-500/5">
      <CardContent className="py-3 flex items-start gap-3">
        <AlertTriangle className="h-4 w-4 text-rose-400 mt-0.5 shrink-0" />
        <div className="text-sm">
          <p className="font-medium text-rose-400">{platform} siparişleri alınamadı</p>
          {message && <p className="text-xs text-muted-foreground mt-0.5 break-all">{message}</p>}
        </div>
      </CardContent>
    </Card>
  );
}

function StatusChip({ active, onClick, label, count, dot }: { active: boolean; onClick: () => void; label: string; count: number; dot?: string }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-all duration-200 active:scale-95",
        active
          ? "border-[#7A7EFF]/40 bg-gradient-to-br from-[#9B5CFF]/30 to-[#4F8CFF]/20 text-foreground shadow-[0_6px_16px_-10px_rgba(122,126,255,0.9)]"
          : "border-white/[0.08] bg-white/[0.02] text-muted-foreground hover:border-[#7A7EFF]/30 hover:text-foreground"
      )}
    >
      {dot && <span className={cn("h-1.5 w-1.5 rounded-full", active ? "bg-white" : dot)} />}
      {label}
      <span className={cn("tabular-nums", active ? "opacity-90" : "opacity-60")}>{count}</span>
    </button>
  );
}

/** Yazdırma sırasında yalnız toplama listesi görünsün (globals.css: body.toplama-yazdiriliyor). */
function toplamaListesiniYazdir() {
  const govde = document.body;
  const temizle = () => {
    govde.classList.remove("toplama-yazdiriliyor");
    window.removeEventListener("afterprint", temizle);
  };
  govde.classList.add("toplama-yazdiriliyor");
  window.addEventListener("afterprint", temizle);
  window.print();
}

/** Kâğıda çıkan toplama listesi — ekranda görünmez, body'nin doğrudan çocuğu. */
function ToplamaYazdirmaSayfasi({
  items,
  doneSet,
  unitTotal,
  orderCount,
}: {
  items: PrepItem[];
  doneSet: Set<string>;
  unitTotal: number;
  orderCount: number;
}) {
  // Portal hedefi (document.body) yalnız istemcide var.
  const istemcide = useIsClient();
  if (!istemcide) return null;
  const tarih = new Date().toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", weekday: "long" });
  return createPortal(
    <div id="toplama-yazdir" style={{ color: "#000", fontFamily: "system-ui, sans-serif", padding: "16px 8px" }}>
      <h1 style={{ fontSize: 18, margin: "0 0 4px" }}>Toplama listesi</h1>
      <p style={{ fontSize: 12, margin: "0 0 12px" }}>
        {tarih} · {unitTotal} adet · {items.length} çeşit · {orderCount} sipariş
      </p>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1.5px solid #000" }}>
            <th style={{ width: 28, padding: "4px 0" }} />
            <th style={{ width: 44, padding: "4px 0" }}>Adet</th>
            <th style={{ padding: "4px 0" }}>Ürün</th>
            <th style={{ padding: "4px 0" }}>Siparişler</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.key} style={{ borderBottom: "1px solid #bbb", breakInside: "avoid" }}>
              <td style={{ padding: "6px 0", fontSize: 16 }}>{doneSet.has(item.key) ? "☑" : "☐"}</td>
              <td style={{ padding: "6px 0", fontWeight: 700 }}>×{item.quantity}</td>
              <td style={{ padding: "6px 8px 6px 0" }}>
                {item.name}
                {item.madeToOrder ? " (sipariş üzerine)" : ""}
              </td>
              <td style={{ padding: "6px 0", fontFamily: "ui-monospace, monospace", fontSize: 11 }}>
                {item.orderNumbers.join(", ")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>,
    document.body
  );
}

/**
 * Hazırlık listesi: gönderilmeyi bekleyen siparişlerin kalemleri ürün bazında toplanmış,
 * toplandıkça işaretlenebilir hâlde. Amaç paketleme sırasında tek ekrana bakmak.
 */
function PrepPanel({
  items,
  doneSet,
  unitTotal,
  orderCount,
  doneCount,
  progress,
  loading,
  onToggle,
  onReset,
}: {
  items: PrepItem[];
  doneSet: Set<string>;
  unitTotal: number;
  orderCount: number;
  doneCount: number;
  progress: number;
  loading: boolean;
  onToggle: (key: string) => void;
  onReset: () => void;
}) {
  if (loading) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-[64px] w-full rounded-xl" />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <EmptyState
        icon={PackageCheck}
        title="Hazırlanacak bir şey yok"
        description="Bekleyen ya da hazırlanan sipariş çıktığında, toplanacak ürünler adetleriyle burada listelenir."
      />
    );
  }

  const allDone = doneCount === items.length;

  return (
    <div className="space-y-3 animate-in fade-in slide-in-from-top-1 duration-300">
      {/* Özet + ilerleme */}
      <Card className="overflow-hidden">
        <CardContent className="space-y-2.5 py-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-[11px] text-muted-foreground">Bugün gönderilecekler</p>
              <p className="text-xl font-bold tabular-nums">
                <AnimatedNumber value={unitTotal} /> adet
              </p>
              <p className="text-[11px] text-muted-foreground">
                {items.length} çeşit · {orderCount} sipariş
              </p>
            </div>
            <div className="text-right">
              <p className="text-[11px] text-muted-foreground">Hazırlanan</p>
              <p className="text-lg font-semibold tabular-nums">
                <AnimatedNumber value={doneCount} /> / {items.length}
              </p>
            </div>
          </div>

          <div className="h-1.5 w-full overflow-hidden rounded-full bg-border/50">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out"
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            {allDone ? (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 animate-in fade-in zoom-in-95 duration-300">
                <Sparkles className="h-3.5 w-3.5" />
                Hepsi hazır
              </span>
            ) : (
              <span className="text-[11px] text-muted-foreground">
                Ürünü topladıkça işaretle.
              </span>
            )}
            <div className="flex items-center gap-1">
              {doneCount > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 text-xs"
                  onClick={onReset}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  İşaretleri temizle
                </Button>
              )}
              {/* Kâğıt toplama listesi — atölyede ekran yerine kalemle işaretlemek için. */}
              <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={toplamaListesiniYazdir}>
                <Printer className="h-3.5 w-3.5" />
                Yazdır
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
      <ToplamaYazdirmaSayfasi items={items} doneSet={doneSet} unitTotal={unitTotal} orderCount={orderCount} />

      {/* Toplanacak ürünler */}
      <div className="space-y-2">
        {items.map((item, index) => {
          const done = doneSet.has(item.key);
          return (
            <div
              key={item.key}
              style={{
                animation: "nav-slide-in 260ms ease forwards",
                animationDelay: `${Math.min(index, 12) * 30}ms`,
                opacity: 0,
                animationFillMode: "forwards",
              }}
            >
              <Card
                className={cn(
                  "overflow-hidden transition-all duration-300",
                  done ? "opacity-55" : "hover:border-primary/30"
                )}
              >
                <div className="flex items-center gap-3 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => onToggle(item.key)}
                    aria-pressed={done}
                    title={done ? "İşareti kaldır" : "Hazır olarak işaretle"}
                    className={cn(
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition-all duration-200 active:scale-90",
                      done
                        ? "border-emerald-400 bg-emerald-500 text-white"
                        : "border-border hover:border-primary/60 hover:bg-primary/10"
                    )}
                  >
                    <Check
                      className={cn(
                        "h-3.5 w-3.5 transition-all duration-200",
                        done ? "scale-100 opacity-100" : "scale-50 opacity-0"
                      )}
                      strokeWidth={3}
                    />
                  </button>

                  <Thumb src={item.image} size="h-11 w-11" />

                  <button
                    type="button"
                    onClick={() => onToggle(item.key)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p
                      className={cn(
                        "truncate text-sm font-medium transition-all",
                        done && "line-through"
                      )}
                    >
                      {item.name}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                      {item.orderNumbers.slice(0, 3).map((no) => (
                        <span
                          key={no}
                          className="rounded border border-border/60 px-1 py-px tabular-nums"
                        >
                          {no}
                        </span>
                      ))}
                      {item.orderNumbers.length > 3 && (
                        <span className="opacity-70">
                          +{item.orderNumbers.length - 3} sipariş
                        </span>
                      )}
                      {item.madeToOrder && (
                        <span className="text-[#A9AEFF]">· sipariş üzerine</span>
                      )}
                      {item.costMissing && (
                        <span className="text-[#A9AEFF]">· maliyet girilmemiş</span>
                      )}
                    </div>
                  </button>

                  <span className="flex h-9 min-w-[2.25rem] shrink-0 items-center justify-center rounded-lg bg-primary/10 px-2 text-base font-bold tabular-nums text-primary">
                    ×{item.quantity}
                  </span>

                  {item.productId && (
                    <Link
                      href={`/products/${item.productId}`}
                      className="shrink-0 text-muted-foreground/60 transition-colors hover:text-primary"
                      title="Ürün sayfasına git"
                    >
                      <ArrowUpRight className="h-4 w-4" />
                    </Link>
                  )}
                </div>
              </Card>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Takip numarası — tek tıkla kopyalanır (kargo takibi için elle yazmak gerekmesin). */
function TrackingNumber({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success("Takip numarası kopyalandı");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Kopyalanamadı");
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      title="Takip numarasını kopyala"
      className="group flex w-full items-center gap-1.5 rounded-md -mx-1 px-1 py-0.5 text-left transition-colors hover:bg-muted/60 active:scale-[0.99]"
    >
      <span className="text-muted-foreground">Takip:</span>
      <span className="min-w-0 flex-1 truncate font-mono text-foreground/90">{value}</span>
      {copied ? (
        <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400 animate-in zoom-in-50 duration-200" />
      ) : (
        <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover:text-primary" />
      )}
    </button>
  );
}

function Thumb({ src, size = "h-12 w-12" }: { src: string | null; size?: string }) {
  return (
    <div className={cn("relative shrink-0 rounded-lg overflow-hidden border bg-muted flex items-center justify-center", size)}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={thumbUrl(src) ?? undefined} alt="" className="max-w-full max-h-full object-contain" loading="lazy" />
      ) : (
        <Package className="h-5 w-5 text-muted-foreground/50" />
      )}
    </div>
  );
}

const OrderRow = memo(function OrderRow({
  order,
  onEdit,
  onDelete,
  onMaliyetGir,
  onUrunBagla,
  deleting,
  isNew,
  sik = false,
}: {
  order: UnifiedOrder;
  /** Sabit referanslı olmalı (memo) — siparişi parametre olarak alır. */
  onEdit: (order: UnifiedOrder) => void;
  onDelete: (order: UnifiedOrder) => void;
  /** "Maliyet gir" / "Ürüne bağla" — pencere SAYFADA açılır (sabit referanslı). */
  onMaliyetGir: (hedef: SatirMaliyetiHedefi) => void;
  onUrunBagla: (hedef: UrunBaglaHedefi) => void;
  deleting: boolean;
  /** Bu sipariş son yenilemede geldi → kısa süre vurgulanır. */
  isNew?: boolean;
  /** Sıkı görünüm: daha az dolgu, küçük görsel, tutar/kâr/durum yan yana. */
  sik?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const isManualOrder = order.isManual === true || order.platform === "manual";
  const manualId = order.manualOrderId || order.id;
  // Manuel siparişte "hangi kalemin maliyeti eksik" bilgisi listeyle birlikte gelmiyor: eskiden
  // hiçbir kalem işaretlenmiyordu ve kullanıcı neyi düzelteceğini bulamıyordu. Bu kaydı YALNIZ
  // sipariş açıldığında ve gerçekten eksik varsa okuyoruz (tek satır, düzenleme penceresiyle
  // aynı kayıt → ikinci bir istek olmuyor).
  const serverMarkedMissing = order.items.some((it) => it.costMissing);
  const manualCostQuery = useQuery<ManualOrderCostDetail>({
    queryKey: ["manual-order", manualId],
    queryFn: () =>
      fetchJson<ManualOrderCostDetail>(
        order.editHref || `/api/manual-orders/${manualId}`
      ),
    enabled:
      isManualOrder &&
      open &&
      !serverMarkedMissing &&
      (order.profitPartial || order.profit == null),
    staleTime: 60_000,
    retry: false,
    networkMode: "always",
  });
  const missingCostItems = useMemo(() => {
    const flags = order.items.map((it) => it.costMissing === true);
    // Kayıttaki kalemler listedekiyle aynı sırada tutuluyor.
    manualCostQuery.data?.items?.forEach((stored, i) => {
      if (stored?.costKnown === false && i < flags.length) flags[i] = true;
    });
    return flags;
  }, [order.items, manualCostQuery.data]);
  const info = PLATFORM_INFO[order.platform];
  const st = STATUS_STYLE[order.statusKind];
  const firstItem = order.items[0];
  const extraItems = order.items.length - 1;
  const orderCurrency = order.currency.trim().toUpperCase() || "TRY";
  const isTryOrder = orderCurrency === "TRY";
  const profitColor = order.profit == null ? "" : order.profit >= 0 ? "text-emerald-400" : "text-rose-400";
  // Gösterilecek komisyon: pazaryerinin bildirdiği gerçek tutar varsa o, yoksa kurallardan
  // hesaplanan tahmin. İkisi farklıysa fark da yazılır (hesap DEĞİŞMEZ, sadece görünür).
  // ⚠️ 0 ile BİLİNMEYEN ayrı: hiçbir komisyon kuralı eşleşmediğinde tahmin 0 çıkıyor ve satır
  // tamamen kayboluyordu → kullanıcı komisyonun hesaba katıldığını sanıyordu (Ürünler ekranı
  // aynı ürün için "Komisyon gir!" derken). Artık 0 da gösterilir, yok olan satır değil.
  const commission =
    order.actualCommission != null
      ? order.actualCommission
      : typeof order.estimatedCommission === "number" && Number.isFinite(order.estimatedCommission)
        ? order.estimatedCommission
        : null;
  // Maliyeti eksik siparişte tahmin YALNIZ eşleşen satırları kapsıyor; sipariş toplamının
  // yanında tam komisyonmuş gibi durmasın diye "kısmi" olduğu yazılır.
  const commissionPartial = order.actualCommission == null && order.profitPartial === true;
  // Siparişte kesilen oran(lar) — "%13,2" ya da "%13 · %21". Tek sipariş en çok birkaç farklı oran taşır.
  const orderRateText = (order.orderCommissionRates ?? [])
    .slice(0, 3)
    .map((oran) => `%${(oran * 100).toLocaleString("tr-TR", { maximumFractionDigits: 2 })}`)
    .join(" · ");
  const commissionGap =
    order.actualCommission != null &&
    Math.abs(order.actualCommission - (order.estimatedCommission ?? 0)) >= 0.01
      ? order.actualCommission - (order.estimatedCommission ?? 0)
      : null;
  // İptal/iade siparişi üstteki ciro ve kâr toplamlarına GİRMİYOR. Satır normal görünüp yeşil
  // kâr yazdığı sürece ekrandaki iki rakam birbirini tutmuyordu; artık soluk + üstü çizili.
  const isCancelled = order.statusKind === "cancelled";

  return (
    <Card
      className={cn(
        // py-0 gap-0: kart bileşeninin varsayılan iç boşluğu her satırı ~48 px uzatıyordu (ölçüldü: 122 px).
        "gap-0 py-0 overflow-hidden rounded-2xl border-white/[0.07] transition-[color,background-color,border-color,opacity,box-shadow,transform] duration-300 hover:-translate-y-px hover:border-[#7A7EFF]/30 hover:shadow-[0_16px_36px_-28px_rgba(122,126,255,0.6)] motion-reduce:hover:translate-y-0",
        // Soluk ama okunur; üzerine gelince tam görünür (kullanıcı iptal satırını da inceleyebilsin).
        isCancelled && "border-dashed bg-muted/25 opacity-70 hover:opacity-100",
        // Yeni gelen sipariş gözden kaçmasın.
        isNew && "border-[#7A7EFF]/60 bg-[#7A7EFF]/[0.07] ring-2 ring-[#7A7EFF]/35"
      )}
    >
      <div className="flex">
      <EtiketSecimKutusu siparis={order} />
      <button onClick={() => setOpen((v) => !v)} className="min-w-0 flex-1 text-left">
        <div className={cn("flex items-center gap-3 px-3", sik ? "py-1.5" : "py-3")}>
          {/* Ürün görseli / çeşit kutusu + adet & platform rozeti */}
          <div className="relative shrink-0">
            {order.items.length > 1 ? (
              <div className={cn("flex flex-col items-center justify-center rounded-xl bg-white/[0.04] ring-1 ring-white/[0.08] leading-none", sik ? "h-9 w-9" : "h-12 w-12")}>
                <span className="text-lg font-bold leading-none tabular-nums text-foreground">{order.items.length}</span>
                <span className="mt-0.5 text-[9px] leading-none text-muted-foreground">çeşit</span>
              </div>
            ) : (
              <Thumb src={order.image} size={sik ? "h-9 w-9" : undefined} />
            )}

            {/* Tek ürün ama birden fazla adet → sağ üstte ×N */}
            {order.items.length <= 1 && order.itemCount > 1 && (
              <span className="absolute -top-1.5 -right-1.5 z-10 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold tabular-nums text-primary-foreground ring-2 ring-card">
                ×{order.itemCount}
              </span>
            )}

            {/* Platform rozeti */}
            <span
              className="absolute -bottom-1 -right-1 flex items-center justify-center h-5 w-5 rounded-md ring-2 ring-card"
              style={{ backgroundColor: yumusak(info.color) }}
              title={info.label}
            >
              <PlatformLogo platform={order.platform} className="h-3 w-3" style={{ color: info.color }} />
            </span>
          </div>

          {/* No + müşteri + ürün */}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-sm tabular-nums">{order.orderNumber}</span>
              <span className="text-[11px] text-muted-foreground">{fmtDate(order.date)}</span>
              <EtiketBasildiIsareti siparis={order} />
              <KargoDurumRozeti
                gonderi={order.kargoGonderisi}
                onay={order.statusKind === "pending" || order.statusKind === "processing" ? order.kargoOnayi : null}
              />
              {order.microExport && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-sky-500/12 px-1.5 py-px text-[9px] font-semibold text-sky-500 animate-in fade-in zoom-in-95 duration-300"
                  title="Yurt dışı sipariş · satış KDV'siz hesaplanır"
                >
                  <Globe className="h-2.5 w-2.5" />
                  Mikro ihracat{order.microExport.ulke ? ` · ${ulkeAdi(order.microExport.ulke)}` : ""}
                </span>
              )}
              {isNew && (
                <span className="rounded-full bg-primary px-1.5 py-px text-[9px] font-bold uppercase tracking-wide text-primary-foreground animate-in fade-in zoom-in-95 duration-300">
                  Yeni
                </span>
              )}
              {order.delayInfo?.gecikti && order.delayInfo.durum !== "kesilmedi" && order.delayInfo.durum !== "muaf" && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-red-500/12 px-1.5 py-px text-[9px] font-semibold text-red-300 animate-in fade-in zoom-in-95 duration-300"
                  title={order.delayInfo.kargolanmadi ? "Termin geçti, henüz kargoya verilmedi" : "Geç kargolandı · gecikme bedeli"}
                >
                  <Clock className="h-2.5 w-2.5" />
                  {order.delayInfo.kargolanmadi ? "Termin geçti" : "Gecikti"}
                </span>
              )}
              {order.excessDesi && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-violet-500/15 px-1.5 py-px text-[9px] font-semibold text-violet-300 animate-in fade-in zoom-in-95 duration-300"
                  title="Fazla desi kesildi · itiraz edilebilir"
                >
                  Fazla desi
                </span>
              )}
              {order.defectInfo && order.defectInfo.durum !== "kesilmedi" && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-red-500/12 px-1.5 py-px text-[9px] font-semibold text-red-300 animate-in fade-in zoom-in-95 duration-300"
                  title={`${order.defectInfo.sebep} · kusurlu ürün bedeli`}
                >
                  <PackageX className="h-2.5 w-2.5" />
                  Kusurlu
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {order.customer ? <span className="text-foreground/80">{order.customer}</span> : "Müşteri —"}
              {firstItem && (
                <>
                  <span className="mx-1.5">·</span>
                  {firstItem.name}
                  {extraItems > 0 && <span className="opacity-70"> +{extraItems} ürün</span>}
                </>
              )}
            </p>
          </div>

          {/* Tutar + kâr + durum (sıkı görünümde yan yana) */}
          <div className={cn("flex shrink-0", sik ? "flex-row-reverse items-center gap-3" : "flex-col items-end gap-1")}>
            <span
              className={cn(
                "font-bold text-sm tabular-nums transition-colors",
                isCancelled && "font-semibold text-muted-foreground line-through decoration-muted-foreground/70"
              )}
            >
              {fmtMoney2(order.total, order.currency)}
            </span>
            {isCancelled ? (
              order.returnLoss && isTryOrder ? (
                // Kargolanıp geri gelen sipariş: ciro yok ama iki yön kargo kârdan düşüldü.
                <span
                  className="flex items-center gap-0.5 text-[11px] font-semibold tabular-nums text-red-400 animate-in fade-in slide-in-from-right-1 duration-300"
                  title="İade zararı · kârdan düşüldü"
                >
                  <TrendingDown className="h-3 w-3" />−{fmtMoney2(order.returnLoss.loss, orderCurrency)}
                </span>
              ) : (
                <span className="text-[10px] font-medium text-muted-foreground">
                  Toplama girmiyor
                </span>
              )
            ) : order.statusUnknown ? (
              // Durumu tanımadığımız sipariş toplamların dışında — satırda da görünsün ki
              // ekrandaki iki rakam neden tutmuyor belli olsun.
              <span className="text-[10px] font-medium text-[#C9D2F2]">
                Durumu belirsiz · toplama girmiyor
              </span>
            ) : !isTryOrder ? (
              <span
                className="text-[10px] font-medium text-[#C9D2F2]"
                title={`${orderCurrency} için döviz kuru dönüşümü tanımlı değil; TL net kâr hesaplanmadı.`}
              >
                Kâr: kur dönüşümü yok
              </span>
            ) : order.profit != null ? (
              <>
                <span className={cn("text-[11px] font-semibold tabular-nums flex items-center gap-0.5", profitColor)}>
                  <TrendingUp className="h-3 w-3" />
                  {order.profit >= 0 ? "+" : ""}
                  {fmtMoney2(order.profit, orderCurrency)}
                </span>
                {/* Sarı işaretin anlamı eskiden yalnız fareyle üstüne gelince görünüyordu. */}
                {(order.profitPartial || order.desiEstimated || order.cargoRuleMissing) && (
                  <span className="flex items-center gap-1 text-[10px] font-medium text-[#C9D2F2]">
                    <AlertTriangle className="h-2.5 w-2.5 shrink-0" />
                    {/* İki uyarı BİRBİRİNİ DIŞLAMAZ: hem maliyeti eksik hem desisi eksik bir
                        siparişte kargonun tahmin edildiği de söylenmeli — yoksa kâr, olduğundan
                        yüksek olabileceği hiç belirtilmeden kesin rakam gibi duruyor. */}
                    {[
                      order.profitPartial && (order.unmatchedCount ?? 0) > 0 ? `${order.unmatchedCount} üründe maliyet yok` : null,
                      order.profitPartial && (order.commissionUnknownCount ?? 0) > 0 ? `${order.commissionUnknownCount} üründe komisyon bilinmiyor` : null,
                      order.profitPartial && !(order.unmatchedCount ?? 0) && !(order.commissionUnknownCount ?? 0) ? "kısmi hesap" : null,
                      order.desiEstimated ? "kargo tahmini" : null,
                      // Kargo kuralı bulunamadıysa kargo SIFIR sayıldı; kâr olduğundan yüksek.
                      // Eskiden bu durum hiçbir iz bırakmadan geçiyordu.
                      order.cargoRuleMissing ? "kargo kuralı yok" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </>
            ) : null}
            <span className={cn("inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border", st.cls)}>
              <span className={cn("h-1.5 w-1.5 rounded-full", st.dot)} />
              {order.statusLabel}
            </span>
          </div>

          <ChevronDown className={cn("h-4 w-4 text-muted-foreground shrink-0 transition-transform", open && "rotate-180")} />
        </div>
      </button>
      </div>

      {open && (
        <div className="px-3 pb-3.5 pt-0.5 border-t border-border/50 bg-muted/20 animate-in fade-in slide-in-from-top-1 duration-200">
          <div className="grid gap-4 pt-3 sm:grid-cols-2">
            {/* Ürünler (fotoğraflı) */}
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">Ürünler ({order.itemCount} adet)</p>
              <div className="space-y-2">
                {order.items.map((it, i) => {
                  const costMissing = missingCostItems[i];
                  // Maliyeti eksik manuel kalemin ürün bağlantısı yok → düzenleme penceresine götür.
                  const opensManualEditor = isManualOrder && costMissing && !it.productId;
                  // Pazaryeri siparişi: maliyeti eksik (ya da siparişe özel girilmiş) satır için
                  // "Maliyet gir" — yalnız bu siparişe kaydedilir.
                  const ozelMaliyetAcilir =
                    !isManualOrder &&
                    order.platform !== "manual" &&
                    Boolean(it.satirAnahtari) &&
                    (costMissing || it.ozelMaliyet === true);
                  // Hiçbir ürüne eşleşmeyen (ya da elle bağlanmış) pazaryeri satırı → "Ürüne bağla".
                  const baglanabilir =
                    !isManualOrder &&
                    order.platform !== "manual" &&
                    Boolean(it.name?.trim()) &&
                    (!it.productId || it.elleBagli === true);
                  const clickable = Boolean(it.productId) || opensManualEditor;
                  const iadeAdet = it.returnedQuantity ?? 0;
                  const tamamenIade = iadeAdet > 0 && it.quantity <= 0;
                  const rowCls = cn(
                    "flex items-center gap-2.5 -mx-1 px-1 py-0.5 rounded-md transition-colors",
                    costMissing && "bg-[#7A7EFF]/10 ring-1 ring-inset ring-[#7A7EFF]/25",
                    clickable && (costMissing ? "hover:bg-[#7A7EFF]/20" : "hover:bg-muted/50")
                  );
                  const body = (
                    <>
                      <span className={cn("shrink-0 transition-opacity", tamamenIade && "opacity-50")}>
                        <Thumb src={it.image} size="h-9 w-9" />
                      </span>
                      <span
                        className={cn(
                          "flex-1 min-w-0 truncate text-xs text-foreground/90",
                          tamamenIade && "text-muted-foreground line-through decoration-rose-300/50"
                        )}
                      >
                        {it.name}
                        {it.madeToOrder && (
                          <span className="ml-1.5 text-[9px] text-[#A9AEFF]">· sipariş üzerine</span>
                        )}
                        {/* Kâra girmeyen satır: ürünü işaretle → kullanıcı hangisini düzelteceğini görür. */}
                        {costMissing && (
                          <span className="ml-1.5 text-[9px] font-medium text-[#A9AEFF]">
                            {it.productId || isManualOrder ? "· maliyet girilmemiş" : "· ürün eşleşmedi"}
                          </span>
                        )}
                        {it.elleBagli && (
                          <span className="ml-1.5 text-[9px] font-medium text-violet-500">· elle bağlandı</span>
                        )}
                        {it.ozelMaliyet && !costMissing && (
                          <span className="ml-1.5 text-[9px] font-medium text-sky-500">
                            {it.ozelMaliyetTum ? "· sabit maliyet" : "· siparişe özel maliyet"}
                          </span>
                        )}
                      </span>
                      {clickable && <ArrowUpRight className="h-3 w-3 text-muted-foreground/60 shrink-0" />}
                      {iadeAdet > 0 && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-rose-400/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-300 ring-1 ring-inset ring-rose-400/25 animate-in fade-in zoom-in-95 duration-300 motion-reduce:animate-none">
                          <RotateCcw className="h-2.5 w-2.5" />
                          {tamamenIade ? `×${iadeAdet} iade edildi` : `${iadeAdet} iade`}
                        </span>
                      )}
                      {!tamamenIade && (
                        <span className="tabular-nums text-xs text-muted-foreground shrink-0">×{it.quantity}</span>
                      )}
                    </>
                  );
                  if ((ozelMaliyetAcilir || baglanabilir) && order.platform !== "manual") {
                    const platform = order.platform;
                    const anahtar = it.satirAnahtari;
                    const ac = () => {
                      if (!anahtar) return;
                      onMaliyetGir({
                        platform,
                        siparisId: order.id,
                        siparisNo: order.orderNumber,
                        satirAnahtari: anahtar,
                        satirAdi: it.name,
                        adet: it.quantity,
                        gorsel: it.image,
                        kayitli: it.ozelMaliyet === true,
                        kapsam: it.ozelMaliyetTum ? "tum" : "siparis",
                        // "Tüm siparişler" yalnız hiçbir ürüne eşleşmeyen satıra açılır.
                        tumuneUygulanabilir: !it.productId && anahtar.startsWith("n:"),
                      });
                    };
                    const baglaAc = () =>
                      onUrunBagla({
                        platform,
                        satirAdi: it.name,
                        gorsel: it.image,
                        bagliUrunId: it.elleBagli ? it.productId ?? null : null,
                      });
                    return (
                      <div key={i} className={cn(rowCls, "pr-0.5")}>
                        {it.productId ? (
                          <Link
                            href={`/products/${it.productId}`}
                            className="flex min-w-0 flex-1 items-center gap-2.5"
                            title="Ürün sayfasına git"
                          >
                            {body}
                          </Link>
                        ) : (
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">{body}</div>
                        )}
                        <div className="flex shrink-0 items-center gap-1">
                          {baglanabilir && (
                            <button
                              type="button"
                              onClick={baglaAc}
                              className={cn(
                                "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[10px] font-semibold transition-all duration-150 active:scale-95",
                                it.elleBagli
                                  ? "text-violet-500 hover:bg-violet-500/15"
                                  : "bg-violet-500/15 text-violet-500 hover:bg-violet-500/25"
                              )}
                              title={
                                it.elleBagli
                                  ? "Bağlı ürünü değiştir ya da bağı kaldır"
                                  : "Bu adla gelen tüm siparişleri bir ürüne bağla"
                              }
                            >
                              <Link2 className="h-3 w-3" />
                              {it.elleBagli ? "Bağ" : "Ürüne bağla"}
                            </button>
                          )}
                          {ozelMaliyetAcilir && anahtar && (
                            <button
                              type="button"
                              onClick={ac}
                              className={cn(
                                "shrink-0 rounded-md px-2 py-1 text-[10px] font-semibold transition-all duration-150 active:scale-95",
                                it.ozelMaliyet && !costMissing
                                  ? "text-sky-500 hover:bg-sky-500/15"
                                  : "bg-[#7A7EFF]/15 text-[#A9AEFF] hover:bg-[#7A7EFF]/25"
                              )}
                              title={it.ozelMaliyet ? "Girilen maliyeti düzenle" : "Bu ürünün maliyetini gir"}
                            >
                              {it.ozelMaliyet && !costMissing ? "Düzenle" : "Maliyet gir"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  }
                  if (opensManualEditor) {
                    return (
                      <button
                        key={i}
                        type="button"
                        onClick={() => onEdit(order)}
                        className={cn(rowCls, "w-full text-left")}
                        title="Bu ürünün maliyetini gir"
                      >
                        {body}
                      </button>
                    );
                  }
                  return it.productId ? (
                    <Link
                      key={i}
                      href={`/products/${it.productId}`}
                      className={rowCls}
                      title={costMissing ? "Bu ürünün maliyetini gir" : "Ürün sayfasına git (maliyet/kâr detayı)"}
                    >
                      {body}
                    </Link>
                  ) : (
                    <div key={i} className={rowCls}>{body}</div>
                  );
                })}
              </div>
            </div>

            {/* Kargo & kâr */}
            <div className="sm:border-l sm:border-border/50 sm:pl-4">
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-2">Kargo & Kâr</p>
              <div className="space-y-1.5 text-xs">
                {order.cargoProvider && (
                  <div className="flex items-center gap-1.5 text-foreground/90">
                    <Truck className="h-3.5 w-3.5 text-muted-foreground" />
                    {order.cargoProvider}
                  </div>
                )}
                {order.trackingNumber ? (
                  <TrackingNumber value={order.trackingNumber} />
                ) : (
                  <div className="text-muted-foreground">Takip numarası yok</div>
                )}
                <EtiketYazdirDugmesi siparis={order} />
                {order.platform === "shopify" && <KargoPaneli siparis={order} />}
                <div className="flex items-center justify-between pt-1.5 border-t border-border/40">
                  <span className="text-muted-foreground">Ciro</span>
                  <span
                    className={cn(
                      "tabular-nums font-medium",
                      isCancelled && "text-muted-foreground line-through"
                    )}
                  >
                    <AnimatedNumber
                      value={order.total}
                      format={(n) => fmtMoney2(n, order.currency)}
                    />
                  </span>
                </div>
                {/* Kargo geliri / sipariş indirimi cironun İÇİNDE — ayrıca toplanmaz, yalnız ne kadarının o olduğu yazar. */}
                {!isCancelled && Math.abs(order.orderRevenueAdjustment ?? 0) >= 0.01 && (
                  <div className="-mt-1 flex items-center justify-between text-[10px] text-muted-foreground/70">
                    <span>{(order.orderRevenueAdjustment ?? 0) >= 0 ? "içinde kargo geliri" : "içinde sipariş indirimi"}</span>
                    <span className="tabular-nums">{fmtMoney2(Math.abs(order.orderRevenueAdjustment ?? 0), orderCurrency)}</span>
                  </div>
                )}
                {/* Komisyon: pazaryeri GERÇEK tutarı bildirdiyse o gösterilir ve tahminden
                    farkı belirtilir. Rakama dokunulmaz — yalnız görünür kılınır. */}
                {isTryOrder && commission != null && !(isCancelled && order.returnLoss) && (
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-muted-foreground">
                      Komisyon
                      {order.actualCommission != null ? (
                        <span className="ml-1 rounded bg-emerald-500/15 px-1 py-px text-[9px] font-semibold text-emerald-400">
                          gerçek
                        </span>
                      ) : order.commissionFromOrder && !commissionPartial ? (
                        <span
                          className="ml-1 rounded bg-sky-500/15 px-1 py-px text-[9px] font-semibold text-sky-300 transition-colors"
                          title="Pazaryerinin bu siparişte kestiği oran"
                        >
                          siparişte kesilen{orderRateText ? ` ${orderRateText}` : ""}
                        </span>
                      ) : (
                        <span className="ml-1 text-[10px] text-muted-foreground/70">
                          {commissionPartial ? "tahmini · eksik" : "tahmini"}
                        </span>
                      )}
                    </span>
                    <span className="text-right">
                      <span className="block tabular-nums font-medium">
                        {commission > 0 ? "−" : ""}
                        {fmtMoney2(commission, orderCurrency)}
                      </span>
                      {commissionPartial && (
                        <span className="block text-[10px] text-[#C9D2F2]">
                          yalnız maliyeti bilinen ürünler için
                        </span>
                      )}
                      {commissionGap != null && (
                        <span
                          className={cn(
                            "block text-[10px] tabular-nums",
                            commissionGap > 0 ? "text-[#C9D2F2]" : "text-emerald-400"
                          )}
                        >
                          tahmin {fmtMoney2(order.estimatedCommission ?? 0, orderCurrency)}
                          {" · "}
                          {commissionGap > 0 ? "+" : "−"}
                          {fmtMoney2(Math.abs(commissionGap), orderCurrency)}
                        </span>
                      )}
                    </span>
                  </div>
                )}
                {/* İptal/iade siparişte sonuç burada (iade zararı kalemleri altında); normal siparişte net kâr
                    dökümün EN ALTINDA — satırlar yukarıdan aşağı toplanınca ona varılır. */}
                {isCancelled && (
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">
                    {isCancelled && order.returnLoss && isTryOrder ? "İade zararı" : "Net kâr"}
                  </span>
                  {isCancelled && order.returnLoss && isTryOrder ? (
                    <span className="tabular-nums font-semibold text-red-400">
                      −
                      <AnimatedNumber
                        value={order.returnLoss.loss}
                        format={(n) => fmtMoney2(n, orderCurrency)}
                      />
                    </span>
                  ) : isCancelled ? (
                    <span className="text-muted-foreground">
                      — {order.statusLabel.toLocaleLowerCase("tr-TR")}, toplama girmiyor
                    </span>
                  ) : !isTryOrder ? (
                    <span className="text-[#C9D2F2]">
                      — {orderCurrency} için kur dönüşümü yok
                    </span>
                  ) : order.profit != null ? (
                    <span className={cn("tabular-nums font-semibold", profitColor)}>
                      {order.profit >= 0 ? "+" : ""}
                      <AnimatedNumber
                        value={order.profit}
                        format={(n) => fmtMoney2(n, orderCurrency)}
                      />
                    </span>
                  ) : (
                    <span className="text-muted-foreground">— maliyet girilmemiş</span>
                  )}
                </div>
                )}
                {/* İADE ZARARI — satış ve komisyon geri verildi; kargo iki yön ve hizmet bedeli kaldı. */}
                {isCancelled && order.returnLoss && isTryOrder && (
                  <div className="space-y-1 animate-in fade-in slide-in-from-top-1 duration-300">
                    {[
                      { ad: "Gidiş kargosu", tutar: order.returnLoss.outboundCargo, gercek: order.returnLoss.outboundActual },
                      { ad: "Dönüş kargosu", tutar: order.returnLoss.returnCargo, gercek: order.returnLoss.returnActual },
                      { ad: "Hizmet bedeli", tutar: order.returnLoss.serviceFee, gercek: order.returnLoss.serviceFeeActual },
                      {
                        ad: "Gecikme bedeli",
                        tutar: Math.max(0, (order.returnLoss.penalty ?? 0) - (order.defectInfo?.ceza ?? 0)),
                        gercek: order.delayInfo?.durum === "gercek",
                      },
                      { ad: "Kusurlu ürün bedeli", tutar: order.defectInfo?.ceza ?? 0, gercek: order.defectInfo?.durum === "gercek" },
                    ]
                      .filter((k) => k.tutar > 0)
                      .map((k) => (
                        <div key={k.ad} className="flex items-center justify-between text-[10px]">
                          <span className="text-muted-foreground">
                            {k.ad}
                            {k.gercek ? (
                              <GercekRozeti />
                            ) : (
                              <span className="ml-1 text-muted-foreground/60">tahmini</span>
                            )}
                          </span>
                          <span className="tabular-nums text-muted-foreground">−{fmtMoney2(k.tutar, orderCurrency)}</span>
                        </div>
                      ))}
                    {order.returnLoss.inputVatCredit > 0 && (
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-muted-foreground">KDV indirimi</span>
                        <span className="tabular-nums text-muted-foreground">
                          +{fmtMoney2(order.returnLoss.inputVatCredit, orderCurrency)}
                        </span>
                      </div>
                    )}
                    {order.returnLoss.cargoRuleMissing && (
                      <p className="text-[10px] text-[#C9D2F2]">Gidiş kargosu için kural yok — zarar eksik olabilir.</p>
                    )}
                    <p className="text-[10px] text-muted-foreground/70">Satış tutarı ve komisyon iade edildi.</p>
                  </div>
                )}
                {/* MALİYET KALEMLERİ — "neye ne kadar gidiyor" tek bakışta görünsün.
                    Kargo eskiden hiçbir yerde yazmıyordu; düşülüp düşülmediği anlaşılmıyordu. */}
                {!isCancelled && (order.productAndPackagingCost ?? 0) > 0 && (
                  order.productCost != null && order.packagingCost != null ? (
                    <>
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-muted-foreground">Ürün maliyeti</span>
                        <span className="tabular-nums text-muted-foreground">−{fmtMoney2(order.productCost, orderCurrency)}</span>
                      </div>
                      {order.packagingCost >= 0.005 && (
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="text-muted-foreground">Paketleme</span>
                          <span className="tabular-nums text-muted-foreground">−{fmtMoney2(order.packagingCost, orderCurrency)}</span>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="flex items-center justify-between text-[10px]">
                      <span className="text-muted-foreground">Ürün + paketleme</span>
                      <span className="tabular-nums text-muted-foreground">
                        −{fmtMoney2(order.productAndPackagingCost ?? 0, orderCurrency)}
                      </span>
                    </div>
                  )
                )}
                {!isCancelled && (order.cargoCost ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">
                      Kargo
                      {order.actualCargo && <GercekRozeti />}
                      {/* Kaç desiden hesaplandığı her zaman yazar ("~" = desi tahmini). */}
                      {order.cargoLabel && (
                        <span className={cn("ml-1", order.desiEstimated && !order.actualCargo ? "text-[#C9D2F2]/80" : "text-muted-foreground/60")}>
                          {order.cargoLabel}
                        </span>
                      )}
                      {/* Shopify: kargoyu gerçekte kaç desiyle çıkardıysan buradan düzelt. */}
                      {order.platform === "shopify" && (
                        <KargoDesiDuzenle siparisId={order.id} desi={order.cargoDesi} elle={order.cargoDesiManual === true} />
                      )}
                    </span>
                    <span className="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.cargoCost ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {/* Fazla desi: pazaryeri ürün desisinden büyük kesti — itiraz edilebilir. */}
                {!isCancelled && order.excessDesi && (
                  <div className="flex items-center justify-between text-[10px] animate-in fade-in duration-300">
                    <span className="text-violet-300">
                      Fazla desi · {order.excessDesi.bizimDesi} yerine {order.excessDesi.kesilenDesi} desi
                    </span>
                    <span className="tabular-nums text-red-300">+{fmtMoney2(order.excessDesi.fazla, orderCurrency)}</span>
                  </div>
                )}
                {/* Trendyol termin gecikme bedeli — tahmini, haftalık faturayla kesinleşir. */}
                {!isCancelled && (order.penalty ?? 0) - (order.defectInfo?.ceza ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">
                      Gecikme bedeli
                      {order.delayInfo?.durum === "gercek" ? (
                        <GercekRozeti />
                      ) : (
                        <span className="ml-1 text-muted-foreground/60">tahmini</span>
                      )}
                    </span>
                    <span className="tabular-nums text-red-300">
                      −{fmtMoney2((order.penalty ?? 0) - (order.defectInfo?.ceza ?? 0), orderCurrency)}
                    </span>
                  </div>
                )}
                {/* Trendyol kusurlu ürün bedeli — satıcı kusurlu iadede, haftalık faturayla kesinleşir. */}
                {!isCancelled && (order.defectInfo?.ceza ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">
                      Kusurlu ürün bedeli
                      {order.defectInfo?.durum === "gercek" ? (
                        <GercekRozeti />
                      ) : (
                        <span className="ml-1 text-muted-foreground/60">tahmini</span>
                      )}
                    </span>
                    <span className="tabular-nums text-red-300">−{fmtMoney2(order.defectInfo?.ceza ?? 0, orderCurrency)}</span>
                  </div>
                )}
                {!isCancelled && order.delayInfo?.gecikti && order.delayInfo.durum === "kesilmedi" && (
                  <p className="text-[10px] text-muted-foreground/70">Geç kargolandı · bedel kesilmedi.</p>
                )}
                {/* Pazaryerinin sipariş başına kestiği bedeller — yalnız kesildiği siparişte görünür. */}
                {!isCancelled && (order.fixedExpense ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">
                      Hizmet bedeli
                      {order.actualOrderFee && <GercekRozeti />}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.fixedExpense ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {!isCancelled && (order.paymentFee ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">
                      {order.platform === "n11" ? "Pazarlama ve hizmet bedeli" : "Tahsilat bedeli"}
                      {order.actualPaymentFee && <GercekRozeti />}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.paymentFee ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {!isCancelled && (order.internationalFee ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">Uluslararası hizmet bedeli</span>
                    <span className="tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.internationalFee ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {/* Yüzdesel gider kuralları (Gider kuralları sayfası) — kural yoksa satır çıkmaz. */}
                {!isCancelled && (order.variableExpense ?? 0) >= 0.005 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">Gider kuralları</span>
                    <span className="tabular-nums text-muted-foreground">−{fmtMoney2(order.variableExpense ?? 0, orderCurrency)}</span>
                  </div>
                )}
                {/* Kargo kuralı bulunamadıysa 0 sayıldı — sessiz kalmasın, kâr yüksek görünüyor. */}
                {!isCancelled && order.cargoRuleMissing && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-[#C9D2F2]">
                      Kargo
                      {order.platform === "shopify" && (
                        <KargoDesiDuzenle siparisId={order.id} desi={order.cargoDesi} elle={order.cargoDesiManual === true} />
                      )}
                    </span>
                    <span className="shrink-0 whitespace-nowrap tabular-nums text-[#C9D2F2]">kural yok → 0 sayıldı</span>
                  </div>
                )}
                {/* Reklam payı: günlük bütçenin bu siparişin cirosuna düşen kısmı.
                    Bütçe yoksa 0 → satır çıkmaz. */}
                {!isCancelled && (order.adCost ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground">Reklam payı</span>
                    <span className="tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.adCost ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {/* KDV — satışın içindeki KDV düşülür, ödenen faturaların (komisyon, kargo, bedeller, filament,
                    paketleme) içindeki KDV geri eklenir. Ciro dahil satırların toplamı net kâr
                    (core/order-profit-dokum.test). Kısmi hesapta toplam zaten tutmadığı için gösterilmez. */}
                {!isCancelled && isTryOrder && order.profit != null && !order.profitPartial && (order.outputVat ?? 0) >= 0.005 && (
                  <div className="flex items-center justify-between text-[10px] animate-in fade-in duration-300">
                    <span className="text-muted-foreground">KDV</span>
                    <span className="tabular-nums text-muted-foreground">
                      −{fmtMoney2(order.outputVat ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {!isCancelled && isTryOrder && order.profit != null && !order.profitPartial && (order.inputVatCredit ?? 0) >= 0.005 && (
                  <div className="flex items-center justify-between text-[10px] animate-in fade-in duration-300">
                    <span className="text-muted-foreground">KDV iadesi</span>
                    <span className="tabular-nums text-emerald-400/90">
                      +{fmtMoney2(order.inputVatCredit ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {/* KDV iadesi hangi faturalardan geliyor — gizli kalmasın. */}
                {!isCancelled && isTryOrder && order.profit != null && !order.profitPartial && (order.inputVatParts?.length ?? 0) > 0 && (
                  <p className="-mt-1 text-right text-[9.5px] leading-snug text-muted-foreground/60 animate-in fade-in duration-300">
                    {(order.inputVatParts ?? [])
                      .map((k) => `${KDV_KALEM_ADI[k.anahtar] ?? k.anahtar} ${fmtMoney2(k.tutar, orderCurrency)}`)
                      .join(" · ")}
                  </p>
                )}
                {/* NET KÂR — yukarıdaki satırların toplamı (ciro − tüm kesintiler − KDV + KDV iadesi). */}
                {!isCancelled && (
                  <div className="flex items-center justify-between border-t border-border/40 pt-1.5">
                    <span className="font-medium text-foreground/90">Net kâr</span>
                    {!isTryOrder ? (
                      <span className="text-[#C9D2F2]">— {orderCurrency} için kur dönüşümü yok</span>
                    ) : order.profit != null ? (
                      <span className={cn("tabular-nums font-semibold", profitColor)}>
                        {order.profit >= 0 ? "+" : ""}
                        <AnimatedNumber value={order.profit} format={(n) => fmtMoney2(n, orderCurrency)} />
                      </span>
                    ) : (
                      <span className="text-muted-foreground">— maliyet girilmemiş</span>
                    )}
                  </div>
                )}
                {/* Stopaj vergiden mahsup edilir → kârdan düşülmez, yalnız bilgi olarak gösterilir. */}
                {!isCancelled && (order.stoppage ?? 0) > 0 && (
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-muted-foreground/80">
                      Stopaj
                      <span className="ml-1 text-muted-foreground/60">kâra girmez</span>
                    </span>
                    <span className="tabular-nums text-muted-foreground/80">
                      {fmtMoney2(order.stoppage ?? 0, orderCurrency)}
                    </span>
                  </div>
                )}
                {!isCancelled && order.profitPartial && (
                  <p className="text-[10px] text-muted-foreground/70">
                    {[
                      (order.unmatchedCount ?? 0) > 0 ? `${order.unmatchedCount} ürünün maliyeti girilmemiş` : null,
                      (order.commissionUnknownCount ?? 0) > 0 ? `${order.commissionUnknownCount} ürünün komisyonu bilinmiyor` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "Bazı ürünler"}{" "}
                    — kâra dahil değil.
                    {isManualOrder && (
                      <button
                        type="button"
                        onClick={() => onEdit(order)}
                        className="ml-1 font-medium text-[#A9AEFF] underline decoration-dotted underline-offset-2 transition-opacity hover:opacity-80"
                      >
                        Maliyeti gir
                      </button>
                    )}
                  </p>
                )}
                {!isCancelled && order.desiEstimated && (
                  <p className="text-[10px] text-[#A9AEFF]/90">
                    {(order.missingDesiCount ?? 0) > 0
                      ? `${order.missingDesiCount} ürünün desisi eksik — kargo 1 desiyle hesaplandı.`
                      : "Eşleşmeyen ürünlerin desisi ortalamayla tahmin edildi."}
                  </p>
                )}
                {!isCancelled && (order.returnedLineCount ?? 0) > 0 && (
                  <p className="text-[10px] text-[#A9AEFF]/90">
                    {order.returnDeducted
                      ? `${order.returnedLineCount} ürün iade edildi — ciro ve kârdan düşüldü.`
                      : `${order.returnedLineCount} ürün iade edilmiş — ciro düşülmedi.`}
                  </p>
                )}
                {order.statusUnknown && (
                  <p className="text-[10px] text-[#A9AEFF]/90">
                    Durumu tanınmadı — ciro ve kâr toplamlarına girmedi.
                  </p>
                )}
              </div>
            </div>
          </div>
          {(order.isManual || order.platform === "manual") && (
            <div className="mt-3 flex items-center justify-end gap-2 border-t border-border/50 pt-3">
              <span className="mr-auto text-[10px] text-muted-foreground">
                Bu kayıt elle eklendi.
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1.5"
                disabled={deleting}
                onClick={() => onEdit(order)}
              >
                <Pencil className="h-3.5 w-3.5" />
                Düzenle
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 gap-1.5 text-rose-400 hover:bg-rose-500/10 hover:text-rose-400"
                disabled={deleting}
                onClick={() => onDelete(order)}
              >
                {deleting ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                Sil
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  );
});
