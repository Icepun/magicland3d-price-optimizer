/**
 * Siparişler sunucu önbelleği (stale-while-revalidate) — PAYLAŞILAN modül.
 *
 * /api/orders 3 pazaryerinden canlı çeker (1-3sn) + kâr'ı fiyatlama kurallarıyla (kargo/komisyon/
 * gider/maliyet) hesaplar. Sonuç 60sn önbeklenir. SORUN: bu kurallar değişince önbeklenmiş gövde
 * ESKİ kurallarla hesaplanmış kalır → kâr güncellenmez (uygulama yeniden başlayana dek). ÇÖZÜM:
 * kural değiştiren rotalar (kargo modu vb.) invalidateOrdersCache() çağırır → sonraki istek TAZE
 * hesaplar. Önbellek Electron ana sürecinde tek instance (modül-düzeyi state).
 *
 * NESİL (generation) NEDEN VAR: hesap 1-3sn (bazen daha uzun) sürüyor ve o sırada kullanıcı bir
 * kural değiştirebiliyor. Nesil, "bu sonuç hangi kural setiyle üretildi" sorusunun cevabı:
 * hesap başlarken alınır, sonuç yayınlanırken karşılaştırılır. Eskimişse sonuç YAYINLANMAZ.
 */
import fs from "node:fs";
import { processSingleton } from "@/core/printers/process-singleton";
import { cacheSourceId, ordersCachePath, writeCacheFile } from "./cache-source";

export interface OrdersCacheEntry {
  at: number;
  body: Record<string, unknown>;
}

// Bağlantı ayarları ve Siparişler farklı Next.js paketlerinde çalışabilir.
// Ayar kaydı, başlamış hesaplar dahil aynı süreçteki bütün kopyaları geçersiz kılar.
const state = processSingleton("orders_cache_v3", () => ({
  cache: null as OrdersCacheEntry | null,
  refreshing: false,
  generation: 0,
  diskLoaded: false,
  active: undefined as OrdersScope | undefined,
  hamCekim: null as { at: number; veri: unknown } | null,
  pendingCompute: null as { generation: number; promise: Promise<Record<string, unknown>> } | null,
}));

/** Sürüm 3 öncesinde kaydın hangi veritabanından geldiği belli değil. */
const DISK_FORMAT = 3;

/**
 * Disk kopyasının kabul edilebilir en büyük yaşı.
 *
 * Son başarılı hesap en fazla üç gün boyunca hızlı açılış için saklanır.
 * Kullanıcıya gösterilen tarih, diskten okunma anı değil hesaplanma anıdır.
 */
const MAX_DISK_AGE_MS = 3 * 24 * 60 * 60_000;

/**
 * Kural değişimi hesabın ortasına denk gelirse kaç kez yeniden hesaplanacağının sınırı.
 * Sınırsız döngü olmasın diye var; pratikte tek yeniden hesap yeter.
 */
const MAX_RECOMPUTE_ATTEMPTS = 3;

type OrdersScope = { source: string | null; file: string | null };

/** Kural değişiminden farklı olarak kaynak değiştiğinde ham siparişler de atılır. */
function scope(): OrdersScope {
  const source = cacheSourceId();
  const file = ordersCachePath(source);
  if (!state.active || state.active.source !== source || state.active.file !== file) {
    state.generation++;
    state.cache = null;
    state.diskLoaded = false;
    state.hamCekim = null;
    state.refreshing = false;
    state.pendingCompute = null;
    state.active = { source, file };
  }
  return state.active;
}

/**
 * Gövdeye hesaplama zamanı damgası koyar (yoksa). Damgayı normalde /api/orders yazar; burası
 * yalnız güvenlik ağı: damga olmadan ekran "ne zaman güncellendi" satırını gösteremez ve eski
 * bir kopya yeniymiş gibi görünür.
 */
function stampComputedAt(body: Record<string, unknown>, at: number): Record<string, unknown> {
  const existing = body.computedAt;
  if (typeof existing === "string" || typeof existing === "number") return body;
  body.computedAt = new Date(at).toISOString();
  return body;
}

function loadDiskCacheOnce(): void {
  const { file, source } = scope();
  if (state.diskLoaded) return;
  state.diskLoaded = true;
  if (!file) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
      format?: number;
      source?: string;
      at?: number;
      body?: unknown;
    };
    if (
      parsed.format === DISK_FORMAT && parsed.source === source &&
      typeof parsed.at === "number" && Number.isSafeInteger(parsed.at) && parsed.at <= Date.now() &&
      Date.now() - parsed.at <= MAX_DISK_AGE_MS &&
      parsed.body &&
      typeof parsed.body === "object" &&
      !Array.isArray(parsed.body)
    ) {
      state.cache = {
        at: parsed.at,
        // Damga gövdenin KENDİ hesaplandığı ana ait olmalı — diskten okumak onu tazelemez.
        body: stampComputedAt(parsed.body as Record<string, unknown>, parsed.at),
      };
    }
  } catch {
    // Dosya yok/yarım kalmış/eski format → normal canlı hesap.
  }
}

function persistDiskCache(value: OrdersCacheEntry): void {
  const { source, file } = scope();
  if (file) writeCacheFile(file, { format: DISK_FORMAT, source, ...value });
}

/**
 * Önbellekteki sonuç BUGÜNKÜ pencereyi mi anlatıyor?
 *
 * Özetin 30 günlük kesimi UTC GÜN BAŞINA bağlı (route.ts `cutoff`, telefon `panel-ciro`).
 * Gün değişince (Türkiye saatiyle 03:00) pencere bir gün kayar: dünkü hesap "biraz bayat"
 * değil, YANLIŞ PENCEREYİ anlatır. Bayat-iken-sun (SWR) önbelleği bu hesabı yine de anında
 * veriyordu ve sayfa kendiliğinden yeniden sormadığı için masaüstü, biri "Yenile"ye basana
 * kadar dünkü pencerenin cirosunu gösteriyordu.
 *
 * ⚠️ SAHADA YAŞANDI (24 Eyl 2026): gece 01:21'de hesaplanan özet sabah 07:19'da hâlâ
 * ekrandaydı; 30 günün dışına düşmüş 4 sipariş (2.519,97 ₺) sayılmaya devam ediyordu.
 * Telefon taze hesapladığı için doğruydu; kullanıcı iki cihazda farklı ciro gördü.
 */
export function ayniPencereGunuMu(at: number, simdi: number = Date.now()): boolean {
  const GUN_MS = 86_400_000;
  return Math.floor(at / GUN_MS) === Math.floor(simdi / GUN_MS);
}

/** Veritabanı adresi aynı kalsa bile geri yükleme, başlamış çekimleri geçersiz kılar. */
export function watchOrdersSource(): () => boolean {
  const initial = scope();
  return () => scope() === initial;
}

export function getOrdersCache(): OrdersCacheEntry | null {
  loadDiskCacheOnce();
  return state.cache;
}
/** Devam eden hesap cache'e yazmadan önce bu nesli yakalar. */
export function getOrdersCacheGeneration(): number {
  scope();
  return state.generation;
}
/**
 * Yalnız hesap başladığından beri invalidation olmadıysa sonucu yayınla.
 * Böylece eski bir background refresh, düşürülen cache'i sonradan geri dolduramaz.
 */
export function setOrdersCache(body: Record<string, unknown>, expectedGeneration: number): boolean {
  if (expectedGeneration !== getOrdersCacheGeneration()) return false;
  state.diskLoaded = true;
  // Aynı gövde ikinci kez yayınlanıyorsa (paylaşılan hesabı bekleyen ikinci istek) damgayı ve
  // yaşı OLDUĞU GİBİ bırak: yoksa hiç yeniden hesaplanmadan veri tazelenmiş gibi görünür.
  if (state.cache && state.cache.body === body) return true;
  const at = Date.now();
  state.cache = { at, body: stampComputedAt(body, at) };
  // EKSİK sonuç diske YAZILMAZ. Bir pazaryeri alınamadığında hesaplanan yarım ciro diske
  // yazılırsa 3 güne kadar (MAX_DISK_AGE_MS) yeniden servis edilir ve sonraki açılışta önceki
  // TAM sonucun yerine geçer. RAM'de tutulur (aynı oturumda tekrar hesaplanmasın), diske değil.
  if (body.dataComplete === false) return true;
  persistDiskCache(state.cache);
  return true;
}
// ── AŞAMA 1: ham pazaryeri çekimi ────────────────────────────────────────────────────
// /api/orders iki aşamalı: (1) üç pazaryerinden ham siparişleri çek (10-20 sn), (2) ürünlerle
// eşleştir + kârı hesapla (1-2 sn). Kâr girdisi değişince ("Maliyet gir", "Ürüne bağla", ürün
// maliyeti, kural) eskiden İKİSİ birden yeniden koşuyordu; oysa değişen yalnız (2). Ham çekim kısa
// süre saklanır ve `invalidateOrdersCache()` onu DÜŞÜRMEZ — yalnız kâr gövdesini düşürür.
//
// KÂR EŞİTLİĞİ: (2) ham veriyi yalnız okur; aynı ham veriyle aynı kuralları uygular. Saklanan veri
// her kullanımda DERİN KOPYALANIR — bir aşama ileride ham nesneyi değiştirse bile ötekini bozamaz.
// Tazelik: ham veri en çok `HAM_YENIDEN_KULLANIM_MS` yaşındadır ve aynı UTC gününe aittir.
export const HAM_YENIDEN_KULLANIM_MS = 3 * 60_000;

/** Yaşı sınırın içinde ve AYNI günden ham çekim varsa derin kopyasını ver. */
export function hamCekimAl<T>(maxYasMs: number, simdi: number = Date.now()): { at: number; veri: T } | null {
  scope();
  if (!state.hamCekim || maxYasMs <= 0) return null;
  if (simdi - state.hamCekim.at > maxYasMs || !ayniPencereGunuMu(state.hamCekim.at, simdi)) return null;
  return { at: state.hamCekim.at, veri: structuredClone(state.hamCekim.veri) as T };
}

/** Tam (eksiksiz) bir ham çekimi sakla. */
export function hamCekimYaz(veri: unknown, at: number = Date.now()): void {
  scope();
  state.hamCekim = { at, veri: structuredClone(veri) };
}

/** "Yenile" ya da test — saklanan ham çekimi at. */
export function hamCekimDusur(): void {
  state.hamCekim = null;
}

/** Yedekle değiştirilen verilerde eski ham çekimleri ve bekleyen hesapları da bırak. */
export function resetOrdersAfterRestore(): void {
  state.active = undefined;
  invalidateOrdersCache();
}

/** Fiyatlama girdisi değişti. Sonraki /api/orders yeni kurallarla hesaplasın. */
export function invalidateOrdersCache(): void {
  const { file } = scope();
  state.generation += 1;
  state.cache = null;
  state.diskLoaded = true;
  if (file) {
    try { fs.rmSync(file, { force: true }); } catch { /* sonraki istek canlı hesaplar */ }
  }
}
export function isOrdersRefreshing(): boolean {
  scope();
  return state.refreshing;
}
export function setOrdersRefreshing(v: boolean): void {
  scope();
  state.refreshing = v;
}

// ── Paylaşılan hesap (tekilleştirme + nesil koruması) ────────────────────────────────────────
// Panel, Siparişler, Raporlar ve arka plan izleyici aynı anda tetikleyebiliyor; hepsi TEK hesabı
// paylaşır. Paylaşımın gizli tuzağı buydu: hesap gen 5'te başlarken kullanıcı kuralı değiştirip
// gen 6'ya geçtiğinde, sonradan gelen istek gen 6'yı yakalıyor ama gen 5'in sonucunu alıyordu →
// eski kurallı kâr hem ekrana hem önbelleğe gidiyordu ("Yenile"ye iki kez basmak gerekiyordu).
// Artık bekleyen hesap KENDİ neslini taşır: yayın anında nesil eskimişse sonuç atılır ve
// hesap yeni kurallarla baştan koşar.

export async function computeOrdersShared(
  compute: () => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const initial = scope();
  let lastBody: Record<string, unknown> | null = null;
  for (let attempt = 0; attempt < MAX_RECOMPUTE_ATTEMPTS; attempt += 1) {
    let current = state.pendingCompute;
    if (!current || current.generation !== state.generation) {
      const entry = { generation: state.generation, promise: compute() };
      state.pendingCompute = entry;
      // Hata da olsa bekleyen kaydı temizle; kimliğe bakıyoruz ki YENİ hesabı silmeyelim.
      void entry.promise
        .catch(() => {})
        .finally(() => {
          if (state.pendingCompute === entry) state.pendingCompute = null;
        });
      current = entry;
    }
    lastBody = await current.promise;
    if (scope() !== initial) throw new Error("Veritabanı değişti. Siparişleri yenile.");
    if (current.generation === state.generation) {
      setOrdersCache(lastBody, current.generation);
      return lastBody;
    }
    // Nesil eskidi → sonucu YAYINLAMA, yeni kurallarla yeniden hesapla.
  }
  // Kurallar üst üste değişti: elde olanı döndür ama ÖNBELLEĞE YAZMA — bir sonraki istek taze hesaplar.
  return lastBody ?? {};
}
