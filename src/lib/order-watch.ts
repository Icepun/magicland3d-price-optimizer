import { remotePrisma } from "./prisma";
import { matchByPriority, uniqueIndex } from "./listing-index";
import { ensureRuntimeSchema } from "./runtime-schema";
import { toDbDate } from "./sqlite-date";
import { buildFilamentAlerts, groupSpools, type SpoolLike } from "@/core/filament-groups";
import { trendyolOrderId } from "@/core/trendyol-order-id";
import { trendyolDateToUtc } from "@/core/trendyol-date";
import { notifyNewOrders, yeniSiparisAdayKimlikleri, type NotifyOrder } from "./order-notify";
import { processSingleton } from "@/core/printers/process-singleton";
import { perfYaz } from "./server-perf-log";
import { loadFilamentSettings } from "@/lib/filament-settings";
import { ShopifyClient, type ShopifyOrder } from "@/services/shopify-client";
import { otomatikKargoTuru } from "@/lib/kargo/kargo-otomatik";
import { getShopifyCredentials } from "@/services/shopify-settings";
import { TrendyolClient } from "@/services/trendyol-client";
import { getTrendyolCredentials } from "@/services/trendyol-settings";
import { HepsiburadaClient } from "@/services/hepsiburada-client";
import { getHepsiburadaCredentials } from "@/services/hepsiburada-settings";
import { N11Client } from "@/services/n11-client";
import { n11KimligiVarsa } from "@/services/n11-settings";
import { n11PaketiCoz } from "@/core/n11-siparis";

/**
 * Sipariş & stok izleyici — sunucu tarafında periyodik çalışır (yazıcı relay'i gibi).
 *
 * İKİ AYRI DÖNGÜ (bilinçli ayrım):
 *
 * 1) HIZLI TARAMA (90 sn) — yalnız "bildirilecek bir şey oldu mu?" sorusunu yanıtlar:
 *    son 2 günün sipariş listesi + eşleşen ürünün stok / sipariş-üzerine bilgisi, ayrıca
 *    düşük stok ve filament eşikleri. Kâr hesabı, komisyon/kargo kuralları, finans geçmişi
 *    ve pazaryeri detay çağrıları YOK.
 *    NEDEN: bildirimler eskiden yalnız ağır /api/orders gövdesi hesaplanırken doğuyordu; o da
 *    5 dakikada bir ve önbellek tazeyse hiç hesaplanmıyordu → bildirim tipik 3, en kötü 8
 *    dakika gecikiyordu. Ucuz tarama sık koşabildiği için gecikme saniyelere iner.
 *
 * 2) YAVAŞ ISITMA (5 dk) — ağır /api/orders gövdesini sıcak tutar (Siparişler sayfası anında
 *    açılsın) ve bildirim tablosunu budar. Kâr hesabının tek sahibi hâlâ o uçtur.
 *
 * Tek mutex'e saygı: hızlı tarama turu başına ~6 DB sorgusu yapar.
 */
const SCAN_MS = 90_000;
const FIRST_SCAN_MS = 20_000;
const WARM_MS = 5 * 60_000;
const FIRST_WARM_MS = 90_000;
/** Bildirim taraması yalnız SON 2 GÜNÜN siparişlerine bakar — daha eskisi zaten bildirilmiştir. */
const SCAN_WINDOW_MS = 2 * 86_400_000;

/*
 * TELEFONA GİDENLER — kullanıcının kararı: yalnız SİPARİŞLER ve YAZICI olayları (bitti/durdu/
 * hata). Sipariş bildirimini `lib/order-notify` gönderir, yazıcı olaylarını relay. Stok ve
 * filament uyarıları bilgilendirmedir — gün içinde eşik defalarca geçilebilir; zilde kalır.
 */

let started = false;
let warming = false;
let scanning = false;
let lastPruneAt = 0;

function dbPaused(): boolean {
  return Boolean((globalThis as { __MLHUB_DB_PAUSED__?: boolean }).__MLHUB_DB_PAUSED__);
}

function baseUrl(): string {
  // main.js dinlediği portu MLHUB_PORT'a yazar; dev'de PORT/3000'e düş.
  const port = process.env.MLHUB_PORT || process.env.PORT || "3000";
  return `http://127.0.0.1:${port}`;
}

/**
 * Eşleştirme anahtarını tek biçime indirger — tanım `@/core/order-match`te (telefon da aynı
 * kuralla eşler). Siparişler ucu ve bu hızlı tarama buradan kullanmaya devam eder.
 */
import { normalizeMatchKey } from "@/core/order-match";
export { normalizeMatchKey };

// ── Ortak tipler (saf yardımcılar dışarıdan test edilebilsin diye export'lu) ─────────────────

export type WatchSeverity = "critical" | "warning" | "success";

export interface WatchNotification {
  id: string;
  type: string;
  severity: WatchSeverity;
  title: string;
  body: string;
  href: string;
}

/** Eşleştirme anahtarları — türüne göre ayrı tutulur (aynı metin bir üründe barkod, ötekinde stok kodu). */
export interface ScanKeys {
  barcodes: string[];
  externalIds: string[];
  skus: string[];
}

export interface ScanLine extends ScanKeys {
  name: string;
  quantity: number;
}

export interface ScanOrder {
  platform: "shopify" | "trendyol" | "hepsiburada" | "n11";
  id: string;
  orderNumber: string;
  /** Siparişin verildiği an (epoch ms) — "yeni mi?" kararı için; bilinmiyorsa null. */
  orderedAtMs: number | null;
  /** Sipariş hâlâ aksiyon bekliyor mu (hazırlanacak/gönderilecek)? Kapanmış siparişe bildirim yok. */
  actionable: boolean;
  lines: ScanLine[];
}

export interface ScanProduct extends ScanKeys {
  id: string;
  name: string;
  stock: number;
  madeToOrder: boolean;
}

export interface ScanInventory {
  lowStock: Array<{ id: string; name: string; stock: number }>;
  siteOutOfStock: Array<{ productId: string; name: string }>;
  /**
   * Filament uyarıları — ZİLLE AYNI ÇEKİRDEKTEN (`buildFilamentAlerts`) gelir.
   * Burada eşik yeniden hesaplanmaz; iki uç aynı kimlikleri üretmezse zil aynı filamenti
   * iki ayrı uyarı olarak gösterir (bkz. buildInventoryNotifications başlığı).
   */
  filament: Array<{ id: string; severity: "critical" | "warning"; title: string; body: string; href: string }>;
  /** Bu turda gerçekten okunabilen uyarı türleri — temizlik yalnız bunlara dokunur. */
  readTypes: string[];
}

/**
 * Stok/filament kaynaklı kalıcı satırların tipleri — eşik düşünce bu tipler temizlenir.
 *
 * "spool" ARTIK ÜRETİLMİYOR ama listede KALMALI: filament uyarısı gram eşiğinden kapalı-makara
 * sayısı eşiğine geçtiğinde kimlik düzeni de değişti (`spool-<makara>` → `filament-<grup>`).
 * Tip listeden çıkarılsaydı, sahada birikmiş eski `spool-…` satırları hiçbir zaman silinmez ve
 * zilde çelişkili bir ikinci filament uyarısı olarak asılı kalırdı.
 */
export const INVENTORY_TYPES = ["stock", "site-stock", "spool", "filament"];

// ── Saf yardımcılar ─────────────────────────────────────────────────────────────────────────

/**
 * Sipariş satırlarını ürünlerle eşleştirip "yeni sipariş" bildiriminin girdisini üretir
 * (bildirim metni ve kararı `lib/order-notify` içinde — Siparişler ucuyla AYNI fonksiyon).
 *
 * Aynı anahtar birden çok ürüne düşerse o anahtar hiç kullanılmaz: yanlış ürünün stoğunu
 * söylemektense satırı "eşleşmedi" saymak yeğdir.
 */
export function matchScanOrders(orders: ScanOrder[], products: ScanProduct[]): NotifyOrder[] {
  type Entry = { key: string; product: ScanProduct };
  const barcodeEntries: Entry[] = [];
  const externalIdEntries: Entry[] = [];
  const skuEntries: Entry[] = [];
  const nameEntries: Entry[] = [];
  const push = (bucket: Entry[], raw: string | null | undefined, product: ScanProduct) => {
    const key = normalizeMatchKey(raw);
    if (key) bucket.push({ key, product });
  };
  for (const p of products) {
    for (const b of p.barcodes) push(barcodeEntries, b, p);
    for (const e of p.externalIds) push(externalIdEntries, e, p);
    for (const s of p.skus) push(skuEntries, s, p);
    push(nameEntries, p.name, p);
  }
  const barcodeIndex = uniqueIndex(barcodeEntries, (e) => e.key);
  const externalIdIndex = uniqueIndex(externalIdEntries, (e) => e.key);
  const skuIndex = uniqueIndex(skuEntries, (e) => e.key);
  const nameIndex = uniqueIndex(nameEntries, (e) => e.key);

  const out: NotifyOrder[] = [];
  for (const order of orders) {
    if (!order.actionable) continue;
    out.push({
      platform: order.platform,
      orderNumber: order.orderNumber,
      orderedAtMs: order.orderedAtMs,
      actionable: true,
      lines: order.lines.map((line) => {
        const candidates: Array<readonly [string, Map<string, Entry>]> = [];
        for (const b of line.barcodes) candidates.push([normalizeMatchKey(b), barcodeIndex]);
        for (const e of line.externalIds) candidates.push([normalizeMatchKey(e), externalIdIndex]);
        for (const s of line.skus) candidates.push([normalizeMatchKey(s), skuIndex]);
        // Shopify satırı barkod taşımaz → son çare ürün adı (Siparişler ucuyla aynı sıra).
        if (order.platform === "shopify") candidates.push([normalizeMatchKey(line.name), nameIndex]);
        const product = matchByPriority(candidates)?.product ?? null;
        return {
          name: line.name,
          quantity: line.quantity,
          product: product
            ? { id: product.id, name: product.name, stock: product.stock, madeToOrder: product.madeToOrder }
            : null,
        };
      }),
    });
  }
  return out;
}

/**
 * Düşük stok / biten filament eşiklerini kalıcı bildirim satırına çevirir.
 *
 * Kimlikler bildirim ucundaki ANLIK uyarı kimlikleriyle aynıdır (`stock-…`, `site-stock-…`,
 * `spool-…`) → zil listesinde aynı uyarı iki kez görünmez. Eşik ilk geçildiğinde satır yazılır,
 * eşiğin altından çıkınca satır silinir (aşağıdaki resolvedInventoryIds) → tekrar düşerse
 * yeniden bildirilir, ama düştüğü sürece tek bildirim atar.
 */
export function buildInventoryNotifications(inv: ScanInventory): WatchNotification[] {
  const out: WatchNotification[] = [];
  for (const p of inv.lowStock) {
    const empty = p.stock <= 0;
    out.push({
      id: `stock-${p.id}`,
      type: "stock",
      severity: empty ? "critical" : "warning",
      title: empty ? "Stok bitti" : "Stok kritik",
      body: `${p.name} — ${p.stock} adet`,
      href: `/products/${p.id}`,
    });
  }
  for (const l of inv.siteOutOfStock) {
    out.push({
      id: `site-stock-${l.productId}`,
      type: "site-stock",
      severity: "warning",
      title: "Sitede stok bitti",
      body: `${l.name} — mağaza sayfası satışa kapandı`,
      href: `/products/${l.productId}`,
    });
  }
  for (const f of inv.filament) {
    out.push({
      id: f.id,
      type: "filament",
      severity: f.severity,
      title: f.title,
      body: f.body,
      href: f.href,
    });
  }
  return out;
}

/** Şu an geçerli olan stok/filament bildirim kimlikleri — bunun dışındaki eski satırlar silinir. */
export function inventoryNotificationIds(inv: ScanInventory): string[] {
  return buildInventoryNotifications(inv).map((n) => n.id);
}

// ── Pazaryeri tarafı (ucuz liste çağrıları) ─────────────────────────────────────────────────

/** Pazaryerinden gelen tarih (ISO metin ya da epoch) → epoch ms; okunamazsa null. */
function zamanMs(v: unknown): number | null {
  if (v == null || v === "") return null;
  const t = typeof v === "number" ? v : Date.parse(String(v));
  return Number.isFinite(t) && t > 0 ? t : null;
}

function keyList(...values: unknown[]): string[] {
  return values.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/** Hepsiburada yanıtları kapsayıcı adı değiştirebiliyor — dizi nerede olursa oradan al. */
function hbRows(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) return payload as Array<Record<string, unknown>>;
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of ["items", "orders", "data", "content", "result"]) {
    if (Array.isArray(record[key])) return record[key] as Array<Record<string, unknown>>;
  }
  return [];
}

function hbText(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return "";
}

/** Trendyol'da hâlâ aksiyon bekleyen (hazırlanacak) statüler. */
const TRENDYOL_ACTIONABLE = new Set(["Created", "Awaiting", "Picking", "Invoiced"]);

/** Son taramanın ham Shopify listesi — otomatik kargo aynı listeyi kullanır (ikinci istek yok). */
let sonShopifyListesi: ShopifyOrder[] = [];

async function fetchShopifyScan(): Promise<ScanOrder[]> {
  sonShopifyListesi = [];
  const client = new ShopifyClient(await getShopifyCredentials());
  const list = await client.listOrders({ sinceDays: 2, limit: 50 });
  sonShopifyListesi = list;
  return list.map((o) => {
    const fulfillment = (o.fulfillmentStatus || "").toUpperCase();
    const financial = (o.financialStatus || "").toUpperCase();
    return {
      platform: "shopify" as const,
      id: o.id || `shopify-${o.name}`,
      orderNumber: o.name,
      orderedAtMs: zamanMs(o.createdAt),
      actionable: !o.cancelledAt && financial !== "REFUNDED" && fulfillment !== "FULFILLED",
      lines: o.lines.map((l) => ({
        name: l.title,
        quantity: Number(l.quantity) || 1,
        barcodes: keyList(l.barcode),
        externalIds: keyList(l.variantId, l.variantId ? `shopify-variant-${l.variantId}` : null),
        skus: keyList(l.variantSku, l.sku),
      })),
    };
  });
}

async function fetchTrendyolScan(): Promise<ScanOrder[]> {
  const client = new TrendyolClient(await getTrendyolCredentials());
  const page = await client.listOrders({
    page: 0,
    size: 100,
    startDate: Date.now() - SCAN_WINDOW_MS,
    endDate: Date.now(),
  });
  return (page.content ?? []).map((o, i) => ({
    platform: "trendyol" as const,
    // Paket id'si 0 gelen yeni sipariş "ty-0"da birleşmesin (bkz. core/trendyol-order-id).
    id: trendyolOrderId(o, i),
    orderNumber: String(o.orderNumber ?? o.id ?? "—"),
    // Trendyol damgası Türkiye duvar saati — Siparişler ucuyla aynı çeviri.
    orderedAtMs: trendyolDateToUtc(o.orderDate)?.getTime() ?? null,
    actionable: TRENDYOL_ACTIONABLE.has(String(o.status ?? "")),
    lines: (o.lines ?? []).map((l) => ({
      name: l.productName ?? l.barcode ?? "Ürün",
      quantity: Number(l.quantity ?? 1) || 1,
      barcodes: keyList(l.barcode),
      externalIds: [],
      skus: keyList(l.sku, l.merchantSku).filter((k) => k !== "merchantSku"),
    })),
  }));
}

async function fetchHepsiburadaScan(): Promise<ScanOrder[]> {
  const client = new HepsiburadaClient(await getHepsiburadaCredentials());
  // Bu uç yalnız "paketlenecek" siparişleri KALEM kalem verir — tam da aksiyon bekleyenler.
  const rows = hbRows(await client.listOrders({ offset: 0, limit: 100 }));
  const byOrder = new Map<string, ScanOrder>();
  for (const li of rows) {
    const orderNumber = hbText(li.orderNumber, li.orderId, li.id);
    if (!orderNumber) continue;
    let order = byOrder.get(orderNumber);
    if (!order) {
      order = {
        platform: "hepsiburada",
        id: `hb-${orderNumber}`,
        orderNumber,
        orderedAtMs: zamanMs(li.orderDate) ?? zamanMs(li.createdDate),
        actionable: true,
        lines: [],
      };
      byOrder.set(orderNumber, order);
    }
    order.lines.push({
      name: hbText(li.productName, li.name, li.title, li.barcode, li.merchantSku) || "Ürün",
      quantity: Math.max(1, Math.floor(Number(li.quantity ?? li.amount ?? 1)) || 1),
      barcodes: keyList(li.barcode),
      externalIds: keyList(li.hbSku, li.hepsiburadaSku),
      skus: keyList(li.merchantSku, li.sku, li.stockCode),
    });
  }
  return [...byOrder.values()];
}

/** n11: tarama penceresindeki paketler; bekleyen + hazırlanan siparişler aksiyon bekler. Bağlı değilse boş. */
async function fetchN11Scan(): Promise<ScanOrder[]> {
  const kimlik = await n11KimligiVarsa();
  if (!kimlik) return [];
  const sayfa = await new N11Client(kimlik).siparisPaketleri({ baslangic: Date.now() - SCAN_WINDOW_MS, bitis: Date.now(), boyut: 100 });
  return sayfa.icerik.map((paket) => {
    const s = n11PaketiCoz(paket);
    return {
      platform: "n11" as const,
      id: s.id,
      orderNumber: s.orderNumber,
      orderedAtMs: s.tarihMs,
      actionable: s.durum.kind === "pending" || s.durum.kind === "processing",
      // Anahtarlar Siparişler ucuyla aynı: stok kodu barkod kovasında da aranır, kimlik önekli.
      lines: s.kalemler.map((k) => ({
        name: k.name,
        quantity: k.quantity,
        barcodes: keyList(k.barcode, k.stockCode),
        externalIds: keyList(k.productId ? `n11-${k.productId}` : null),
        skus: keyList(k.stockCode),
      })),
    };
  });
}

async function fetchScanOrders(): Promise<ScanOrder[]> {
  const results = await Promise.all([
    fetchShopifyScan().catch(() => [] as ScanOrder[]),
    fetchTrendyolScan().catch(() => [] as ScanOrder[]),
    fetchHepsiburadaScan().catch(() => [] as ScanOrder[]),
    fetchN11Scan().catch(() => [] as ScanOrder[]),
  ]);
  return results.flat();
}

// ── DB tarafı ───────────────────────────────────────────────────────────────────────────────

/** Sipariş satırlarında geçen anahtarlara sahip ürünleri TEK sorguda çeker (maliyet/kural YOK). */
async function loadScanProducts(orders: ScanOrder[]): Promise<ScanProduct[]> {
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const o of orders) {
    if (!o.actionable) continue;
    for (const l of o.lines) {
      for (const k of [...l.barcodes, ...l.externalIds, ...l.skus]) keys.add(k);
      if (o.platform === "shopify" && l.name) names.add(l.name);
    }
  }
  if (keys.size === 0 && names.size === 0) return [];
  const keyArray = [...keys];
  const nameArray = [...names];
  const rows = await remotePrisma.product.findMany({
    where: {
      OR: [
        { barcode: { in: keyArray } },
        { sku: { in: keyArray } },
        { listings: { some: { externalId: { in: keyArray } } } },
        { listings: { some: { externalSku: { in: keyArray } } } },
        { listings: { some: { barcode: { in: keyArray } } } },
        ...(nameArray.length ? [{ name: { in: nameArray } }] : []),
      ],
    },
    select: {
      id: true,
      name: true,
      stock: true,
      madeToOrder: true,
      barcode: true,
      sku: true,
      listings: { select: { externalId: true, externalSku: true, barcode: true } },
    },
  });
  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    stock: p.stock,
    madeToOrder: p.madeToOrder,
    barcodes: keyList(p.barcode, ...p.listings.map((l) => l.barcode)),
    externalIds: keyList(...p.listings.map((l) => l.externalId)),
    skus: keyList(p.sku, ...p.listings.map((l) => l.externalSku)),
  }));
}

/** Düşük stok / sitede tükenen / azalan filament — bildirim ucundaki eşiklerle BİREBİR aynı. */
async function loadInventory(): Promise<ScanInventory> {
  const lowStock = await remotePrisma.product.findMany({
    // "Sipariş üzerine üretilir" ürünlerde stok TANIMI GEREĞİ 0'dır → hepsi kalıcı KRİTİK
    // "Stok bitti" satırı doğururdu ve zil sürekli kırmızı kalırdı. Panel de bunları
    // dışlıyor (api/dashboard: !madeToOrder) — aynı kural.
    where: { isActive: true, hidden: false, madeToOrder: false, stock: { lte: 1 } },
    select: { id: true, name: true, stock: true },
    take: 50,
  });
  const listings = await remotePrisma.listing
    .findMany({
      where: {
        platform: "shopify",
        isActive: true,
        stock: { lte: 0 },
        product: { isActive: true, hidden: false, madeToOrder: false },
      },
      select: { product: { select: { id: true, name: true } } },
      take: 50,
    })
    .catch(() => null); // okunamadı → o türün satırlarına DOKUNULMAZ (aşağıya bak)
  // Zilin (/api/notifications) okuduğu ALAN LİSTESİYLE aynı — gruplama bu alanlara dayanıyor.
  const spoolRows = await remotePrisma.filamentSpool
    .findMany({
      where: { isActive: true },
      select: {
        id: true, name: true, material: true, brand: true,
        colorName: true, colorHex: true, colorKey: true,
        totalGrams: true, remainingGrams: true, openedAt: true,
      },
    })
    .catch(() => null); // okunamadı → filament satırlarına DOKUNULMAZ
  // Eşik/susturma/izlenen grup ayarları da uyarının parçası; okunamazsa filament turu atlanır.
  const filamentSettings =
    spoolRows === null ? null : await loadFilamentSettings().catch(() => null);
  const filament =
    spoolRows && filamentSettings
      ? buildFilamentAlerts(groupSpools(spoolRows as SpoolLike[]), filamentSettings)
      : [];
  return {
    lowStock,
    siteOutOfStock: (listings ?? [])
      .filter((l) => l.product)
      .map((l) => ({ productId: l.product!.id, name: l.product!.name })),
    filament: filament.map((a) => ({
      id: a.id,
      severity: a.severity,
      title: a.title,
      body: a.body,
      href: a.href,
    })),
    // Bu turda GERÇEKTEN okunabilen türler. Okunamayan bir tür için "eşiğin üstüne çıktı"
    // sonucu çıkarılamaz — aşağıdaki temizlik yalnız bunlara dokunur.
    readTypes: [
      "stock",
      // Shopify listing okunamadıysa "sitede stok bitti" satırları çözülmüş SAYILAMAZ.
      ...(listings === null ? [] : ["site-stock"]),
      // Filament okunabildiyse eski "spool" satırları da bu turda temizlenir (kimlik düzeni değişti).
      ...(spoolRows && filamentSettings ? ["filament", "spool"] : []),
    ],
  };
}

/**
 * Yeni bildirimleri yazar ve YALNIZ ilk kez görülen kritikleri telefona gönderir.
 * Var olan kimlikleri önce okuruz: `INSERT OR IGNORE` tek başına "yeni miydi?" bilgisini vermiyor,
 * o bilgi olmadan da her turda aynı olay telefona tekrar tekrar düşerdi.
 */
async function persistNotifications(rows: WatchNotification[]): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((r) => r.id);
  const existing = await remotePrisma.notification
    .findMany({ where: { id: { in: ids } }, select: { id: true } })
    .catch(() => [] as Array<{ id: string }>);
  const known = new Set(existing.map((e) => e.id));
  const fresh = rows.filter((r) => !known.has(r.id));
  if (fresh.length === 0) return;

  // createdAt AÇIKÇA yazılır: kolon boş bırakılınca SQLite'ın DEFAULT CURRENT_TIMESTAMP değeri
  // giriyor ("2026-08-13 07:00:00"). Prisma'nın yazdığı ISO biçimden farklı bir metin ve metin
  // sıralamasında boşluk 'T'den küçük → bu satırlar zil listesinin en dibine düşüyordu.
  const simdi = toDbDate(new Date());
  for (let i = 0; i < fresh.length; i += 50) {
    const chunk = fresh.slice(i, i + 50);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
    const params = chunk.flatMap((n) => [
      n.id,
      n.type,
      n.severity,
      n.title,
      n.body,
      n.href,
      simdi,
    ]);
    await remotePrisma
      .$executeRawUnsafe(
        `INSERT OR IGNORE INTO "Notification" ("id","type","severity","title","body","href","createdAt") VALUES ${placeholders}`,
        ...params
      )
      .catch(() => 0);
  }
  // Telefona GİTMEZ: buradan yalnız stok/filament satırları geçiyor (kullanıcının kararı —
  // zilde kalsınlar). Sipariş bildirimleri `lib/order-notify` üzerinden gidiyor.
}

/**
 * Eşiğin üstüne çıkan ürün/makaraların bildirim satırını sil → tekrar düşerse yeniden bildirilir.
 *
 * ⚠️ YALNIZ bu turda GERÇEKTEN okunabilen türlere dokunur. Site-stok sorgusu geçici bir hatada
 * boş dönebiliyor; tüm türleri kapsayan bir silme, o turda okunamayan türün TAMAMINI "çözüldü"
 * sayıp kullanıcının okuduğu uyarıları siliyordu — sonraki turda hepsi okunmamış olarak geri
 * doğuyor ve zil tekrar kırmızıya dönüyordu.
 */
async function clearResolvedInventory(
  validIds: string[],
  readTypes: string[]
): Promise<void> {
  if (readTypes.length === 0) return;
  await remotePrisma.notification
    .deleteMany({ where: { type: { in: readTypes }, id: { notIn: validIds } } })
    .catch(() => ({ count: 0 }));
}

// ── Turlar ──────────────────────────────────────────────────────────────────────────────────

/**
 * Bildirimi ZATEN yazılmış sipariş kimlikleri — süreç geneli hafıza.
 *
 * NEDEN (19 Kas 2026, Turso dökümü): tur, aksiyon bekleyen tek bir sipariş bile varsa ürün
 * eşleştirme sorgusunu atıyordu (Product tam tarama + her ürün için Listing yoklaması = 4.600
 * satır), günde ~1.500 kez — oysa o siparişlerin neredeyse hepsi çoktan bildirilmişti. Artık
 * ürün sorgusu yalnız GERÇEKTEN yeni bir sipariş görülünce çalışır.
 */
const bilinenSiparisBildirimleri = processSingleton("ow_bilinenSiparisBildirimleri", () => new Set<string>());
const BILINEN_TAVAN = 5_000;

/**
 * Bu siparişlerin içinde bildirimi henüz YAZILMAMIŞ olan var mı?
 * Hafızada olmayan kimlikler veritabanına bir kez sorulur (başka cihaz ya da önceki oturum
 * bildirmiş olabilir); bulunanlar hafızaya alınır.
 */
export async function bildirilmemisSiparisVarMi(
  orders: readonly ScanOrder[],
  simdi: number,
  veritabanindaOlanlar: (idler: string[]) => Promise<string[]>
): Promise<boolean> {
  const bilinmeyen = yeniSiparisAdayKimlikleri(orders, simdi).filter((id) => !bilinenSiparisBildirimleri.has(id));
  if (bilinmeyen.length === 0) return false;
  if (bilinenSiparisBildirimleri.size > BILINEN_TAVAN) bilinenSiparisBildirimleri.clear();
  for (const id of await veritabanindaOlanlar(bilinmeyen)) bilinenSiparisBildirimleri.add(id);
  return bilinmeyen.some((id) => !bilinenSiparisBildirimleri.has(id));
}

/** Testler için. */
export function bilinenSiparisleriSifirla(): void {
  bilinenSiparisBildirimleri.clear();
  envanterIzi.iz = "";
  envanterIzi.at = 0;
}

/**
 * Envanter bildirimlerinin son yazılan hâli. Değişmediyse "var olanları oku" sorgusu ve
 * "çözülenleri sil" yazması atlanır — eskiden her 90 sn'de çalışıyorlardı (silme günde 873 kez,
 * her seferinde tüm bildirim tablosunu tarayarak; neredeyse hiçbirinde silinecek şey yoktu).
 * Başka cihazın yaptığı değişikliği kaçırmamak için belirli aralıkla yine de tam eşitlenir.
 */
const envanterIzi = processSingleton("ow_envanterIzi", () => ({ iz: "", at: 0 }));
const ENVANTER_TAM_ESITLEME_MS = 10 * 60_000;

/** Saf: bu tur envanter bildirimleri veritabanıyla eşitlenmeli mi? */
export function envanterEsitlenmeliMi(
  onceki: { iz: string; at: number },
  iz: string,
  simdi: number
): boolean {
  return onceki.iz !== iz || simdi - onceki.at >= ENVANTER_TAM_ESITLEME_MS;
}

const sonHataGunlugu = processSingleton("ow_sonHataGunlugu", () => new Map<string, number>());

/** HIZLI TUR — bildirim doğuran tek yol budur; kâr hesabına hiç dokunmaz. */
async function scanTick(): Promise<void> {
  if (scanning || dbPaused()) return;
  scanning = true;
  try {
    await ensureRuntimeSchema();
    const orders = await fetchScanOrders();
    if (dbPaused()) return; // ağ çekimi sürerken uyku geldiyse DB'ye dokunma
    const yeniVar = await bildirilmemisSiparisVarMi(orders, Date.now(), async (idler) =>
      (await remotePrisma.notification.findMany({ where: { id: { in: idler } }, select: { id: true } })).map((r) => r.id)
    );
    if (yeniVar) {
      const products = await loadScanProducts(orders);
      // Yeni sipariş → geldiği andaki stokla TEK bildirim (masaüstü + telefon).
      await notifyNewOrders(matchScanOrders(orders, products));
      // Siparişler ekranı dakikada bir HAZIR listeyi okur (?pasif=1); yeni sipariş o listeye
      // ancak gövde tazelenince girer → burada bir kez canlı tazelenir (arkada, beklenmez).
      siparisGovdesiniTazele();
    }
    // Yeni Shopify siparişine HepsiJet kargosu (adres emin değilse Siparişler'de onay ister).
    if (sonShopifyListesi.length > 0 && !dbPaused()) await otomatikKargoTuru(sonShopifyListesi);
    const inventory = await loadInventory();
    const bildirimler = buildInventoryNotifications(inventory);
    const iz = JSON.stringify([bildirimler.map((b) => b.id), inventory.readTypes]);
    if (envanterEsitlenmeliMi(envanterIzi, iz, Date.now())) {
      await persistNotifications(bildirimler);
      await clearResolvedInventory(bildirimler.map((b) => b.id), inventory.readTypes);
      envanterIzi.iz = iz;
      envanterIzi.at = Date.now();
    }
  } catch (e) {
    // Ağ yok / pazaryeri meşgul → sonraki tur dener. Ama SESSİZ kalma: kalıcı bir hata
    // (veritabanı, kod) bildirimleri iz bırakmadan durdururdu. Aynı hata 10 dk'da bir yazılır.
    const mesaj = String((e as Error)?.message ?? e).slice(0, 160);
    const son = sonHataGunlugu.get(mesaj) ?? 0;
    if (Date.now() - son > 10 * 60_000) {
      if (sonHataGunlugu.size > 50) sonHataGunlugu.clear();
      sonHataGunlugu.set(mesaj, Date.now());
      perfYaz(`SIPARIS-TARAMA hata: ${mesaj}`);
    }
  } finally {
    scanning = false;
  }
}

/** Yeni sipariş görülünce ağır gövdeyi bir kez canlı tazele (en çok 2 dakikada bir). */
let sonGovdeTazeleme = 0;
function siparisGovdesiniTazele(): void {
  if (Date.now() - sonGovdeTazeleme < 2 * 60_000) return;
  sonGovdeTazeleme = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 120_000);
  void fetch(`${baseUrl()}/api/orders?fresh=1`, { signal: ctrl.signal, cache: "no-store" })
    .catch(() => {})
    .finally(() => clearTimeout(t));
}

/** YAVAŞ TUR — Siparişler gövdesini sıcak tutar + bildirim tablosunu budar. */
async function warmTick(): Promise<void> {
  if (warming || dbPaused()) return;
  warming = true;
  try {
    // Gövde bayatsa arka planda tazelenir; taze ise anında döner. Bildirim üretimi artık buna
    // BAĞLI DEĞİL (hızlı tur yapıyor) → burada zorla yeniden hesaplatmaya gerek yok.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 30_000);
    try {
      await fetch(`${baseUrl()}/api/orders`, { signal: ctrl.signal, cache: "no-store" });
    } finally {
      clearTimeout(t);
    }

    // Budama (~6 saatte bir): tablo sonsuz büyüyordu + bayat sipariş bildirimleri kalıcı
    // "okunmamış kritik" olarak asılı kalıyordu.
    if (Date.now() - lastPruneAt > 6 * 60 * 60_000) {
      lastPruneAt = Date.now();
      const now = Date.now();
      // 1) Okunmuşlar 30 gün sonra silinir.
      await remotePrisma.notification
        .deleteMany({
          where: { acknowledgedAt: { not: null, lt: new Date(now - 30 * 86_400_000) } },
        })
        .catch(() => {});
      // 2) 7 günden eski sipariş bildirimleri otomatik okundu (aday penceresiyle aynı — sipariş
      //    çoktan kargolandı; sonsuza dek kırmızı rozet üretmesin).
      await remotePrisma.notification
        .updateMany({
          where: {
            type: { in: ["order-new", "order-stock", "order-made"] },
            acknowledgedAt: null,
            createdAt: { lt: new Date(now - 7 * 86_400_000) },
          },
          data: { acknowledgedAt: new Date() },
        })
        .catch(() => {});
    }
  } catch {
    /* ağ yok / sunucu meşgul — sonraki tur dener */
  } finally {
    warming = false;
  }
}

/** Gerçek kesinti kayıtları + n11 ilan eşitlemesi: açılıştan kısa süre sonra ve ardından 3 saatte bir. */
const FINANS_MS = 3 * 60 * 60_000;
const FIRST_FINANS_MS = 4 * 60_000;
let finansCalisiyor = false;

/**
 * FİNANS TURU — Hepsiburada'nın teslim edilen siparişler için yazdığı gerçek kesintileri çeker.
 * Sipariş hattından AYRI: Siparişler ekranı hiçbir zaman muhasebe servisini beklemez. Kimlik
 * bilgisi yoksa uç hata döner ve sessizce geçilir.
 *
 * n11 İLANLARI da bu turda eşitlenir (yeni ilan bağlanır, fiyat/stok/komisyon tazelenir). Elle düğmeye
 * bağlı kaldığında hiç basılmamış, n11 Ürünler/ürün detayı/Panel'de hiç görünmemişti (26 Kas 2026).
 * Yalnız OKUMA — n11'e hiçbir şey yazılmaz; bağlı değilse uç 400 döner, geçilir.
 */
async function financeTick(): Promise<void> {
  if (finansCalisiyor || dbPaused()) return;
  finansCalisiyor = true;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 240_000);
    try {
      // Pazaryerleri sırayla (uzak veritabanı yazımları zaten sıralı); biri düşerse öteki yine çalışır.
      for (const yol of ["/api/finance/hepsiburada-financials?days=35", "/api/finance/trendyol-commissions?days=45"]) {
        await fetch(`${baseUrl()}${yol}`, { method: "POST", signal: ctrl.signal, cache: "no-store" }).catch(() => {});
      }
      await fetch(`${baseUrl()}/api/n11/sync-products`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "full" }),
        signal: ctrl.signal,
        cache: "no-store",
      }).catch(() => {});
    } finally {
      clearTimeout(t);
    }
  } catch {
    /* ağ yok / sunucu meşgul — sonraki tur dener */
  } finally {
    finansCalisiyor = false;
  }
}

export function startOrderWatch(): void {
  if (started) return;
  started = true;
  setTimeout(() => { void financeTick(); }, FIRST_FINANS_MS);
  setInterval(() => { void financeTick(); }, FINANS_MS);
  setTimeout(() => { void scanTick(); }, FIRST_SCAN_MS);
  setInterval(() => { void scanTick(); }, SCAN_MS);
  setTimeout(() => { void warmTick(); }, FIRST_WARM_MS);
  setInterval(() => { void warmTick(); }, WARM_MS);
}
