/**
 * Yazıcı durumu için PAYLAŞILAN süreç-içi önbellek.
 *
 * Neden: panel API (5sn) ve relay (10sn) aynı yazıcıları BAĞIMSIZ canlı yokluyordu → çift LAN
 * trafiği; üstelik çevrimdışı bir yazıcı her panel çağrısını 1.5–2.2sn geciktiriyordu (yanıt =
 * en yavaş yazıcı). Bu modül:
 *   1) Taze sonucu (≤4sn) iki tüketiciye de tek yoklamadan verir (eşzamanlı istekler tek uçuşta birleşir).
 *   2) ÇEVRİMDIŞI yazıcıyı ÜSTEL GERİ ÇEKİLMEYLE dener (8sn → 16 → 32 → … → en fazla 2dk) ve
 *      bu denemeyi ARKA PLANDA yapar: çağıran son bilinen durumu ANINDA alır. Kapalı bir yazıcı
 *      artık diğer üçünü bekletmez (eski hâlinde 30sn'de bir 3sn'lik gecikme paneli kilitliyordu).
 *   3) Tek seferlik yoklama kaçağında (paket düşmesi/nginx meşgul) hemen "çevrimdışı" göstermez:
 *      son 25sn içinde çevrimiçi görülen yazıcı için İLK başarısız yoklamada son-iyi durum verilir
 *      (şüpheli işaretlenir); ikinci ardışık başarısızlık gerçek çevrimdışı sayılır (kart titremez).
 *   4) KONTROL KOMUTU SONRASI (MADDE 6): ilgili yazıcının önbelleği geçersiz kılınır ve kısa süre
 *      (10sn) daha sık yoklanır — kart eski duruma geri zıplamaz.
 */
import { gucNesli } from "./guc-durumu";
import { processSingleton } from "./process-singleton";
import { aktarimSuruyor } from "./transfer-state";
import { printerCfgCacheClear } from "./config-cache";
import {
  fetchMoonrakerStatus, fetchMoonrakerMeta, moonrakerThumbUrl,
  fetchMoonrakerExtras, emptyMoonrakerExtras,
  type MoonrakerStatus, type MoonrakerMeta, type MoonrakerExtras,
} from "./moonraker";
import { parseStatus, moonrakerPortu } from "./moonraker";
import { wsBaslat, wsDurumAl, wsSonDurumMs, wsKapat } from "./moonraker-ws";
import { mergeMoonrakerExtras } from "./extras-merge";
import { fileMatchKey, deepFileMatchKey } from "./file-match";
import { familyMemberIds } from "./printer-family";
import { bambuDurumGeldi, getBambuStatus, getBambuAmsSlots, dropBambuConns, kullanilmayanBambulariKapat, type BambuStatus, type BambuSlot } from "./bambu";
/**
  * ⚠️ ARKA PLAN ŞERİDİ — bilerek `remotePrisma`.
  *
  * Prisma'nın libSQL adaptörü her sorgu için bir mutex alıyor ve istek bitene kadar tutuyor;
  * mutex ADAPTÖR ÖRNEĞİ başına. Yani ikinci bir client = ikinci kuyruk. Ölçüldü (20 Ağu 2026):
  * ana istemci 13.767 ms donmuşken AYNI süreçte `remotePrisma` 26 örnek boyunca 82-88 ms verdi.
  *
  * Yazıcı paneli 5 saniyede bir, relay 10 saniyede bir çalışıyor. Bu okumalar ana şeritte
  * kaldığı sürece kullanıcının açtığı sayfa onların arkasına diziliyordu. İkisi de aynı uzak
  * Turso'ya HTTP ile gidiyor (paketli uygulamada yerel replika kapalı) → tazelik farkı YOK,
  * yalnız ayrı soket ve ayrı kuyruk.
  */
import { remotePrisma as prisma } from "@/lib/prisma";
import { bayatOnbellek, BAYAT_ONBELLEK } from "./bayat-onbellek";

/**
 * ⚠️ 4000 DEĞİL — panel 5 saniyede bir yokluyor, tazelik penceresi ondan KÜÇÜKSE önbellek
 * paneli hiç beslemez ve her tick yeni bir istek doğurur. Üstelik 4000 tam olarak undici'nin
 * keep-alive duvarı: iki istek arası 4 sn'yi geçerse TCP bağlantısı yeniden kurulur.
 * Gerçek yazıcılarda ölçüldü — 5000 ms aralık: 6 istek = 6 yeni TCP; 3000 ms: 6 istek = 1 TCP.
 * Neptune 4 Plus'ta bağlantı kurmanın %3,3'ü SYN kaybına düşüyor ve sabit +1000 ms ekliyor,
 * yani her yoklamada o riski yeniden alıyorduk.
 */
const FRESH_MS = 6_000;
const GRACE_MS = 25_000;         // son-iyi durumun "tek kaçak" için geçerli kalma penceresi
/** Çevrimdışı yeniden deneme: ilk aralık, sonra her başarısızlıkta iki katı. */
const OFFLINE_BASE_MS = 5_000;
/**
 * ⚠️ TAVAN DÜŞÜRÜLDÜ (120 sn → 20 sn). Ekranda görülen "kopukluk" süresini yazıcının linki
 * değil BU sayı belirliyordu: 20 saniyelik bir link titremesi, geri çekilme yüzünden 2 dakika
 * boyunca "Bağlantı yok" olarak kalıyordu. Yazıcılar LAN'da; 20 saniyede bir denemek ne
 * yazıcıyı yorar ne de kullanıcıyı bekletir.
 */
const OFFLINE_MAX_MS = 20_000;
/** Kontrol komutundan sonra hızlı yoklama penceresi ve o penceredeki tazelik eşiği. */
const BOOST_WINDOW_MS = 10_000;
const BOOST_FRESH_MS = 700;

interface Entry<T> {
  at: number; value: T; offline: boolean; suspect: boolean; fails: number;
  /** Son gerçek ölçüm. Hata veya eski değerin yeniden okunması bunu tazelemez. */
  olcum?: number;
  /** Sayfa açılışı tazelemesi istendi: çevrimdışı olsa da yoklama (bütçeyle) beklenir. */
  zorla?: boolean;
}

/**
 * Elde son bilinen durum varken yeni yoklama EN ÇOK bu kadar beklenir; aşarsa son bilinen
 * durum verilir, yoklama arkada biter ve bir sonraki turda görünür.
 *
 * NEDEN (19 Kas 2026 denetimi): U1 Wi-Fi'dan düşünce ilk başarısız yoklama 5,5 sn sürüyor
 * (4000 + 1500 ms) ve sonunda zaten histerezis gereği ÖNCEKİ değeri döndürüyordu — yani panel
 * 5,5 sn bekleyip aynı şeyi gösteriyordu. Kasım'da 217 panel yanıtı bu yüzden 3-6 sn sürdü.
 * Sağlıklı yoklama ~300 ms'nin altında; bütçe yalnız sorunlu yazıcıyı keser.
 */
const YANIT_BUTCESI_MS = 800;

function butceyleBekle<T>(p: Promise<T>, butceMs: number, yedek: T): Promise<T> {
  return new Promise<T>((coz, reddet) => {
    const t = setTimeout(() => coz(yedek), butceMs);
    p.then(
      (v) => { clearTimeout(t); coz(v); },
      (e) => { clearTimeout(t); reddet(e); },
    );
  });
}
const statusCache = processSingleton("sc_statusCache", () => new Map<string, Entry<unknown>>());
const inflight = processSingleton("sc_inflight", () => new Map<string, Promise<unknown>>());
/** Anahtar → hızlı-yoklama penceresinin bitiş zamanı. */
const boostUntil = processSingleton("sc_boostUntil", () => new Map<string, number>());

// Dosya eşleşmeleri ve önizlemeler kalır. Yalnız canlı ölçümleri ve bunlara
// yazabilecek eski istekleri düşür. Aynı süreçte panel ve relay tek kez temizler.
const sonGuc = processSingleton("sc_sonGuc", () => ({ nesil: gucNesli() }));

function oturumuKontrolEt() {
  const nesil = gucNesli();
  if (sonGuc.nesil === nesil) return;
  sonGuc.nesil = nesil;
  statusCache.clear();
  inflight.clear();
  boostUntil.clear();
  extrasCache.clear();
  extrasInflight.clear();
  bambuSlotsCache.clear();
  bambuSlotsInflight.clear();
  liveSlots.clear();
}

function moonrakerKey(host: string, port: number): string {
  return `m|${host}:${port}`;
}
function bambuKey(host: string, serial: string): string {
  return `b|${host}|${serial}`;
}

/** Üstel geri çekilme: 8s, 16s, 32s, 64s, 120s (tavan). */
function offlineRetryMs(fails: number): number {
  const n = Math.max(1, fails);
  return Math.min(OFFLINE_MAX_MS, OFFLINE_BASE_MS * 2 ** (n - 1));
}

function freshWindow(key: string, e: Entry<unknown>): number {
  if ((boostUntil.get(key) ?? 0) > Date.now()) return BOOST_FRESH_MS;
  return e.offline ? offlineRetryMs(e.fails) : FRESH_MS;
}

function probeOnce<T>(
  key: string,
  probe: () => Promise<T>,
  isOffline: (v: T) => boolean,
  prev: Entry<T> | undefined,
): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const startedAt = Date.now();
  // Sözün kimliği aynı zamanda yoklamanın sürümüdür. Komut veya daha yeni
  // WebSocket verisi araya girmişse eski sonuç yeni durumu yazamaz.
  const p: Promise<T> = probe().then(v => {
    if (inflight.get(key) !== p) return v;
    const off = isOffline(v);
    if (off && prev && !prev.offline && !prev.suspect && startedAt - prev.at < GRACE_MS) {
      statusCache.set(key, { ...prev, at: Date.now(), suspect: true, zorla: false });
      return prev.value;
    }
    statusCache.set(key, {
      at: Date.now(), value: v, offline: off, suspect: false,
      olcum: off ? prev?.olcum : Date.now() - ((v as { raporYasiMs?: number | null }).raporYasiMs ?? 0),
      fails: off ? (prev?.offline ? prev.fails + 1 : 1) : 0,
    });
    return v;
  }).finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

async function withCache<T>(
  key: string,
  probe: () => Promise<T>,
  isOffline: (v: T) => boolean,
): Promise<T> {
  const e = statusCache.get(key) as Entry<T> | undefined;
  const now = Date.now();
  if (e && !e.zorla && now - e.at < freshWindow(key, e)) return e.value;

  // ÇEVRİMDIŞI + elde son bilinen durum var → ARKA PLANDA tazele, çağıranı BEKLETME.
  // (Kapalı yazıcının 1.5–3sn'lik zaman aşımı paneli bekletmesin.)
  if (e && e.offline && !e.zorla) {
    void probeOnce(key, probe, isOffline, e).catch(() => {});
    return e.value;
  }
  // Elde son bilinen durum var → yoklama en çok bütçe kadar beklenir (bkz. YANIT_BUTCESI_MS).
  if (e) return butceyleBekle(probeOnce(key, probe, isOffline, e), YANIT_BUTCESI_MS, e.value);
  return probeOnce(key, probe, isOffline, e);
}

// Yapılandırılan port ile cihazda çalışan port farklı olabilir. İki farklı ayar
// aynı soketi kullanıyorsa sonuncusu ayrılana kadar soketi açık tut.
const wsAdresleri = processSingleton("sc_wsAdresleri", () => new Map<string, { host: string; port: number }>());

function wsAdresiBirak(key: string) {
  const eski = wsAdresleri.get(key);
  if (!eski) return;
  wsAdresleri.delete(key);
  for (const diger of wsAdresleri.values()) {
    if (diger.host === eski.host && diger.port === eski.port) return;
  }
  wsKapat(eski.host, eski.port);
}

export function getMoonrakerStatusCached(host: string, port: number): Promise<MoonrakerStatus> {
  oturumuKontrolEt();
  /**
   * HIZLI YOL — KALICI BAĞLANTI. Açıksa ve akış tazeyse durum zaten elimizde: sıfır HTTP
   * isteği, sıfır TCP kurulumu. Kullanıcının Fluidd'de sorunsuz çalışmasının sebebi bu;
   * bizdeki kopmaların büyük kısmı her turda yeni bağlantı açmaktan geliyordu (Neptune 4
   * Plus'ta bağlantı kurmanın %3,3'ü SYN kaybına düşüp sabit +1000 ms ekliyor).
   *
   * Bağlantı yoksa/bayatsa `wsDurumAl` null döner ve aşağıdaki HTTP yolu aynen çalışır —
   * yani en kötü ihtimalde eski davranış korunur.
   */
  /**
   * ÇÖZÜLMÜŞ PORT. Yapılandırmadaki port sahada yanlış olabiliyor (HTTP yolu bu yüzden
   * `portCache`/`lastGoodPort` tutuyor). Kalıcı bağlantıyı ham yapılandırma portuyla açmak,
   * port farklıysa WebSocket'in hiç kurulamamasına ve her turun HTTP'ye düşmesine yol açar.
   */
  /**
   * AKTARIM SÜRERKEN YOKLAMA YOK. Yazıcıya dosya gönderirken kart zaten doymuş durumda;
   * üstüne durum sorgusu bindirmek U1'i ağdan düşürebiliyor (ölçüldü 21 Ağu 2026) ve
   * sorgu düştüğünde kart "Yazıcıya ulaşılamadı" diyerek YALAN söylüyor — oysa aktarım
   * o sırada sürüyor. Son bilinen durum aynen verilir; ilerleme zaten ayrı gösteriliyor.
   */
  if (aktarimSuruyor(host)) {
    const eldeki = statusCache.get(moonrakerKey(host, port)) as
      | { at: number; value: MoonrakerStatus }
      | undefined;
    if (eldeki) {
      eldeki.at = Date.now(); // aktarım boyunca bayatlamasın
      return Promise.resolve(eldeki.value);
    }
  }

  const key = moonrakerKey(host, port);
  const wsPort = moonrakerPortu(host, port);
  if (wsAdresleri.get(key)?.port !== wsPort) {
    wsAdresiBirak(key);
    wsAdresleri.set(key, { host, port: wsPort });
  }
  wsBaslat(host, wsPort);
  // Komut öncesi veya son HTTP ölçümünden eski WebSocket verisi yeni
  // yanıtın üstüne yazılmasın. Aynı mesajı tekrar okumak yaşını sıfırlamaz.
  const onceki = statusCache.get(key);
  const sonrasi = Math.max((boostUntil.get(key) ?? 0) - BOOST_WINDOW_MS, (onceki?.olcum ?? 0) - 1);
  const canli = wsDurumAl(host, wsPort, sonrasi);
  if (canli) {
    const olcum = wsSonDurumMs(host, wsPort);
    if (onceki?.olcum === olcum && !onceki.suspect && !onceki.offline && !onceki.zorla) {
      return Promise.resolve(onceki.value as MoonrakerStatus);
    }
    const durum = parseStatus(canli);
    inflight.delete(key);
    statusCache.set(key, {
      at: olcum, olcum, value: durum, offline: !durum.online, suspect: false, fails: 0,
    });
    return Promise.resolve(durum);
  }
  return withCache(moonrakerKey(host, port), () => fetchMoonrakerStatus(host, port), (v) => !v.online);
}

/** Kontrol ve relay çağrılarının önbellek sözleşmesini değiştirmeden, panelin
 * eski bir yanıtı veya tek başarısızlıktan sonra saklanan değeri tanıması için. */
type PanelCihaz = Pick<CachedPrinterConfig, "type" | "host" | "port" | "serial">;

function panelKey(c: PanelCihaz) {
  return c.type === "bambu" ? bambuKey(c.host, c.serial ?? "") : moonrakerKey(c.host, c.port);
}

type LiveSlots = {
  slots: { slot: number; color: string; type: string; empty: boolean }[];
  amsVar?: boolean | null;
  harici?: { renk: string; tip: string } | null;
};
const liveSlots = processSingleton("sc_liveSlotReads", () =>
  new Map<string, { owner: PanelCihaz; promise: Promise<LiveSlots> }>());

// Yalnız aynı yapılandırmanın devam eden okumasına katıl. Bir sonraki açılış
// makineyi yeniden okur. Ayar veya filament değiştiyse eski yanıt saklanmamalı.
export function readLiveSlots(c: PanelCihaz, read: () => Promise<LiveSlots>) {
  oturumuKontrolEt();
  const key = panelKey(c);
  const current = liveSlots.get(key);
  if (current?.owner === c) return current.promise;
  const promise = read().then(value => {
    if (liveSlots.get(key)?.promise !== promise) throw new Error("Yazıcı bilgileri değişti, yuvaları yeniden oku.");
    return value;
  }).finally(() => {
    if (liveSlots.get(key)?.promise === promise) liveSlots.delete(key);
  });
  liveSlots.set(key, { owner: c, promise });
  return promise;
}

export function panelRaporYasiSn(c: PanelCihaz): number | null {
  oturumuKontrolEt();
  const olcum = statusCache.get(panelKey(c))?.olcum;
  return olcum == null ? null : Math.max(0, Math.floor((Date.now() - olcum) / 1000));
}

export function panelDurumuGuncel(c: PanelCihaz, value: unknown): boolean {
  oturumuKontrolEt();
  const key = panelKey(c);
  const e = statusCache.get(key);
  return !!e && e.value === value && !e.zorla && !e.suspect && (e.offline || !inflight.has(key));
}

export function getBambuStatusCached(host: string, accessCode: string, serial: string): Promise<BambuStatus> {
  oturumuKontrolEt();
  const key = bambuKey(host, serial);
  const e = statusCache.get(key) as Entry<BambuStatus> | undefined;
  // MQTT geri geldiğinde çevrimdışı yoklamanın 20 saniyelik süresini bekleme.
  if (e && (e.offline || e.suspect || !e.value.gcodeState) && bambuDurumGeldi(host, accessCode, serial)) {
    e.zorla = true;
  }
  return withCache(key, () => getBambuStatus(host, accessCode, serial), (v) => !v.online);
}

/**
 * Durumu ve sürmekteki sorguların önbelleğe yazma yetkisini kaldır.
 * Geç kalan sonuç yeni bağlantının durumunun üstüne yazmasın.
 */
function durumuSil(key: string): void {
  statusCache.delete(key);
  inflight.delete(key);
  extrasInflight.delete(key);
  bambuSlotsInflight.delete(key);
  liveSlots.delete(key);
  extrasCache.delete(key);
  bambuSlotsCache.delete(key);
  boostUntil.delete(key);
}

/** Komuttan sonra eski durumu kullanma, 10 saniye daha sık yokla. */
export function bumpPrinterStatus(key: string): void {
  oturumuKontrolEt();
  durumuSil(key);
  boostUntil.set(key, Date.now() + BOOST_WINDOW_MS);
}

/**
 * SAYFA AÇILIŞI İÇİN HAFİF SÜRÜM — yalnız DURUM önbelleğini düşürür.
 *
 * `?fresh=1`ın amacı bayat durumu ve çevrimdışı geri çekilmesini kırmak. Ama tam sıfırlama
 * yan önbellekleri de siliyordu ve onların ikisi de isabet yoksa yanıtı BEKLETİYOR
 * (extras ve Bambu slotları). Ölçüldü (20 Ağu 2026): fresh mount 0,263/0,371/0,285 sn,
 * düz tur 0,0069/0,0063/0,0076 sn — aradaki farkın tamamı bu.
 *
 * Yan bilgiler (ışık ≤15 sn, Bambu slot renkleri ≤60 sn) arka planda tazelenip bir sonraki
 * yoklamada düzeliyor; yazıcının DURUMU etkilenmiyor.
 */
export function bumpStatusOnly(key: string, paylas = false): void {
  oturumuKontrolEt();
  // Kaydı SİLME, bayat işaretle: silinince sayfa açılışı yoklamayı (sorunlu yazıcıda 5,5 sn)
  // bekliyordu. Bayat + "zorla" → yoklama bütçeyle beklenir; çevrimdışı geri çekilmesi de kırılır.
  const e = statusCache.get(key);
  if (!paylas) inflight.delete(key);
  if (e) statusCache.set(key, { ...e, fails: 0, zorla: true });
  boostUntil.set(key, Date.now() + BOOST_WINDOW_MS);
}

/** Panelin açılması durum değiştirmez. Süren okumaya katılabilir. Komutlar ise
 * komuttan önce başlamış bir okumayı daima geçersiz kılar. */
export function panelDurumunuTazele(c: PanelCihaz): void {
  bumpStatusOnly(panelKey(c), true);
}

export function bumpMoonrakerStatusOnly(host: string, port: number): void {
  bumpStatusOnly(moonrakerKey(host, port));
}

export function bumpBambuStatusOnly(host: string, serial: string): void {
  bumpStatusOnly(bambuKey(host, serial));
}

export function bumpMoonrakerStatus(host: string, port: number): void {
  bumpPrinterStatus(moonrakerKey(host, port));
}

export function bumpBambuStatus(host: string, serial: string): void {
  bumpPrinterStatus(bambuKey(host, serial));
}

/** Testler için: tüm durum önbelleğini sıfırla. */
export function resetPrinterStatusCache(): void {
  wsAdresleri.clear();
  statusCache.clear();
  inflight.clear();
  boostUntil.clear();
  extrasCache.clear();
  extrasInflight.clear();
  bambuSlotsCache.clear();
  bambuSlotsInflight.clear();
  metaCache.clear();
  metaInflight.clear();
  metaHata.clear();
  invalidatePrintFileMatches();
  invalidatePrinterConfigs();
  invalidateModelFilesForPreview();
}

// ── Yan bilgiler (ışık, slot renkleri, katman duraklatması, gözetim) ────────────────────────
// Saniyede değişmeyen değerler; panel 5sn'de bir sorsa bile LAN'a 15sn'de bir gider.
// Kontrol komutu sonrası (bumpPrinterStatus) sıfırlanır → ışık düğmesi anında doğru görünür.
const EXTRAS_TTL_MS = 15_000;
const extrasCache = processSingleton("sc_extrasCache", () => new Map<string, { at: number; value: MoonrakerExtras }>());
const extrasInflight = processSingleton("sc_extrasInflight", () => new Map<string, Promise<MoonrakerExtras>>());

export async function getMoonrakerExtrasCached(host: string, port: number): Promise<MoonrakerExtras> {
  oturumuKontrolEt();
  const k = moonrakerKey(host, port);
  const hit = extrasCache.get(k);
  if (hit && Date.now() - hit.at < EXTRAS_TTL_MS) return hit.value;
  /**
   * AKTARIM SÜRERKEN YAZICIYA GİTME. Durum yolu susturulmuştu ama bu yol açık kalmıştı:
   * yan bilgiler 15 saniyede bir sorgulanıyor ve tam dosya gönderirken kartın üstüne
   * biniyordu. Elde ne varsa o gösterilir; yoksa boş küme (rozet çizilmez, yalan yok).
   */
  if (aktarimSuruyor(host)) return hit?.value ?? emptyMoonrakerExtras();
  const running = extrasInflight.get(k);
  const p: Promise<MoonrakerExtras> = running ?? fetchMoonrakerExtras(host, port).then(next => {
    const merged = mergeMoonrakerExtras(hit?.value, next);
    if (extrasInflight.get(k) === p) extrasCache.set(k, { at: Date.now(), value: merged });
    return merged;
  }).catch(() => hit?.value ?? emptyMoonrakerExtras()).finally(() => {
    if (extrasInflight.get(k) === p) extrasInflight.delete(k);
  });
  if (!running) extrasInflight.set(k, p);
  // Elde önceki değer varsa BEKLEME: yan bilgiler 15 saniyede bir tazelenir, panelin yanıt
  // süresi bunlara takılmamalı (MADDE 20).
  if (hit) { void p.catch(() => {}); return hit.value; }
  return p;
}

/** Bambu AMS slotları — renk sık değişmez, dakikada bir yeter (MADDE 12). */
const BAMBU_SLOTS_TTL_MS = 60_000;
const bambuSlotsCache = processSingleton("sc_bambuSlotsCache", () => new Map<string, { at: number; value: BambuSlot[] }>());
const bambuSlotsInflight = processSingleton("sc_bambuSlotsInflight", () => new Map<string, Promise<BambuSlot[]>>());

export async function getBambuSlotsCached(host: string, accessCode: string, serial: string): Promise<BambuSlot[]> {
  oturumuKontrolEt();
  const k = bambuKey(host, serial);
  const hit = bambuSlotsCache.get(k);
  if (hit && Date.now() - hit.at < BAMBU_SLOTS_TTL_MS) return hit.value;
  const running = bambuSlotsInflight.get(k);
  const p: Promise<BambuSlot[]> = running ?? getBambuAmsSlots(host, accessCode, serial).then(v => {
    if (bambuSlotsInflight.get(k) === p) bambuSlotsCache.set(k, { at: Date.now(), value: v });
    return v;
  }).catch(() => hit?.value ?? []).finally(() => {
    if (bambuSlotsInflight.get(k) === p) bambuSlotsInflight.delete(k);
  });
  if (!running) bambuSlotsInflight.set(k, p);
  // AMS okuması taze rapor beklerken saniyeler sürebiliyor — elde değer varsa paneli bekletme.
  if (hit) { void p.catch(() => {}); return hit.value; }
  return p;
}

// ── Moonraker dosya metası — dosya başına DEĞİŞMEZ, süresiz önbellek ─────────────────────────
// Panel (5sn) + relay (10sn) baskı boyunca aynı filename için aynı HTTP çağrısını tekrarlıyordu.
const metaCache = processSingleton("sc_metaCache", () => new Map<string, MoonrakerMeta>());
const metaInflight = processSingleton("sc_metaInflight", () => new Map<string, Promise<MoonrakerMeta | null>>());

/**
 * BAŞARISIZ meta denemesi de önbelleklenir (kısa süreli).
 *
 * Elegoo'nun Moonraker'ı gcode'u taramıyor ve `/server/files/metadata` boş dönüyor; bu yüzden
 * her denemede dosyanın ilk 256 KB'ı + kuyruğu Range ile çekiliyor. Sonuç null kalırsa —
 * ki Elegoo'da sık oluyor — bu ağır okuma HER YOKLAMADA tekrarlanıyordu. Ölçüldü: yazıcıya
 * aynı anda 4 istek bindiğinde durum sorgusu 359 ms'den 4025 ms'ye çıkıyor, yani kopmaların
 * bir kısmını doğrudan biz üretiyoruz. Negatif sonucu 60 sn tutmak bu döngüyü kırar.
 */
const META_HATA_TTL_MS = 60_000;
const metaHata = processSingleton("sc_metaHata", () => new Map<string, number>());

export async function getMoonrakerMetaCached(host: string, port: number, filename: string): Promise<MoonrakerMeta | null> {
  // Aktarım sürerken dosya metası için yazıcıyı meşgul etme (kart görseli bekleyebilir).
  if (aktarimSuruyor(host)) return null;
  const k = `${moonrakerKey(host, port)}|${filename}`;
  const hit = metaCache.get(k);
  if (hit) return hit;
  const sonHata = metaHata.get(k);
  if (sonHata != null && Date.now() - sonHata < META_HATA_TTL_MS) return null;
  // Meta taraması artık gcode'un ilk 256 KB'ını da çekiyor (küçük resim). Aynı dosya için
  // eşzamanlı iki istek bu indirmeyi İKİ KEZ yapmasın.
  const running = metaInflight.get(k);
  if (running) return running;
  const p: Promise<MoonrakerMeta | null> = fetchMoonrakerMeta(host, port, filename).catch(() => null).then(m => {
    if (metaInflight.get(k) !== p) return m;
    if (m) {
      if (metaCache.size > 300) metaCache.clear();
      metaCache.set(k, m);
      metaHata.delete(k);
    } else {
      if (metaHata.size > 300) metaHata.clear();
      metaHata.set(k, Date.now());
    }
    return m;
  }).finally(() => {
    if (metaInflight.get(k) === p) metaInflight.delete(k);
  });
  metaInflight.set(k, p);
  return p;
}

// ── Moonraker thumbnail → data-URL (mobil snapshot için) ────────────────────────────────────
// Snapshot'a yazıcının LAN IP'sine işaret eden URL yazılıyordu → telefon LAN dışındayken görsel
// KIRIK. Küçük thumbnail bir kez indirilip data-URL olarak gömülür (dosya başına önbellekli).
const thumbCache = processSingleton("sc_thumbCache", () => new Map<string, string>());
/**
 * "Bu dosyanın görseli alınamıyor" hafızası (anahtar → yeniden deneme zamanı).
 * Eskiden yalnız BAŞARILI sonuç saklanıyordu: sınırdan büyük ya da alınamayan görsel, baskı
 * boyunca her 10 sn'lik relay turunda yazıcıdan yeniden indiriliyordu — Wi-Fi'si zayıf U1'e
 * gereksiz yük (19 Kas 2026 denetimi).
 */
const thumbYok = processSingleton("sc_thumbYok", () => new Map<string, number>());
const THUMB_BUYUK_BEKLEME_MS = 10 * 60_000; // dosya aynı adla yeniden dilimlenirse en geç bu kadar sonra yeniden bakılır
const THUMB_HATA_BEKLEME_MS = 60_000;
function thumbYokYaz(k: string, beklemeMs: number): null {
  if (thumbYok.size > 200) thumbYok.clear();
  thumbYok.set(k, Date.now() + beklemeMs);
  return null;
}

/**
 * Snapshot satırına gömülecek görselin ÜST SINIRI (bayt).
 * Uzak-HTTP libSQL'de her sorgu süreç genelinde sıralı; snapshot satırı baskı boyunca defalarca
 * yazılıyor. 300 KB'lık bir görseli her yazmada buluta göndermek saatte onlarca MB gereksiz
 * trafik ve gözle görülür kilit süresi demekti.
 */
export const SNAPSHOT_IMAGE_MAX_BYTES = 30_000;

export async function getMoonrakerThumbDataUrl(
  host: string, port: number, filename: string, relPath: string,
  maxBytes = SNAPSHOT_IMAGE_MAX_BYTES,
): Promise<string | null> {
  const k = `${moonrakerKey(host, port)}|${filename}|${maxBytes}`;
  const hit = thumbCache.get(k);
  if (hit) return hit;
  const yokVadesi = thumbYok.get(k);
  if (yokVadesi != null) {
    if (Date.now() < yokVadesi) return null;
    thumbYok.delete(k);
  }
  try {
    const url = moonrakerThumbUrl(host, port, filename, relPath);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) return thumbYokYaz(k, THUMB_HATA_BEKLEME_MS);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) return thumbYokYaz(k, THUMB_BUYUK_BEKLEME_MS); // büyük görseli Turso satırına gömme
      const dataUrl = `data:image/png;base64,${buf.toString("base64")}`;
      if (thumbCache.size > 100) thumbCache.clear();
      thumbCache.set(k, dataUrl);
      return dataUrl;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return thumbYokYaz(k, THUMB_HATA_BEKLEME_MS);
  }
}

// ── PrintFileProduct eşleştirmeleri — 30sn TTL (panelde her 5sn sınırsız findMany yerine) ─────
type MatchRow = { printerConfigId: string; filename: string; productId: string };
/**
 * ⚠️ KUTU + `processSingleton` ŞART. Next, relay'i (instrumentation) rotalardan AYRI paketlere
 * derliyor; modül kapsamındaki `let` İKİ kopya oluyor ve `invalidatePrintFileMatches()` yalnız
 * kendi kopyasını temizliyordu. Relay bu yüzden eski eşleştirmelerle snapshot yazıp telefonda
 * ürün adı yerine DOSYA ADI gösterebiliyordu. Değer `null` olabildiği için tekil nesne bir
 * kutu içinde tutuluyor (Map/Set değil).
 *
 * Bu kutulama, aşağıdaki TTL yükseltmesinin ÖN KOŞULU: paylaşım olmadan 30 → 120 sn
 * yapmak o pencereyi dört katına çıkarırdı.
 */
/** Panel 5 sn'de bir çağırıyor; tablo yalnız eşleştirme yazıldığında değişiyor ve o yol
 *  `invalidatePrintFileMatches()` çağırıyor → uzun TTL güvenli. */
const MATCHES_TTL_MS = 120_000;

const eslesmeOnbellegi = bayatOnbellek<MatchRow[]>(BAYAT_ONBELLEK.eslesmeler, MATCHES_TTL_MS, () =>
  prisma.printFileProduct.findMany({
    select: { printerConfigId: true, filename: true, productId: true },
  })
);

export function getPrintFileMatches(): Promise<MatchRow[]> {
  return eslesmeOnbellegi.al();
}

// Aynı salt okunur dosya listesi panel ve telefon tarafından yüzlerce kez
// kullanılabilir. Yeni liste ayrı işlenir, eski listeyi bu dizin bellekte tutmaz.
const dosyaDizinleri = processSingleton("sc_dosyaDizinleri",
  () => new WeakMap<readonly MatchRow[], ReadonlyMap<string, string>>());

export function dosyaEslesmeDizini(matches: readonly MatchRow[]): ReadonlyMap<string, string> {
  const onceki = dosyaDizinleri.get(matches);
  if (onceki) return onceki;
  const dizin = new Map<string, string>();
  for (const m of matches) dizin.set(`${m.printerConfigId}::${fileMatchKey(m.filename)}`, m.productId);
  dosyaDizinleri.set(matches, dizin);
  return dizin;
}

/** Eşleştirme yazan herkes çağırır (match modalı / baskı başlatma) → panel yeni eşleşmeyi ANINDA görür. */
export function invalidatePrintFileMatches(): void {
  eslesmeOnbellegi.gecersizKil();
  eslesenUrunOnbellegi.gecersizKil();
}

// ── Eşleşen ürünler (ad + görsel) — panelin İKİNCİ bulut sorgusu ────────────────────────────
// MADDE 20: panel 5sn'de bir hem eşleştirmeleri hem ürünleri sorguluyordu. Uzak-HTTP libSQL'de
// her sorgu ~96ms ve SIRALI → boşta duran panel bile dakikada 24 gereksiz bulut sorgusu üretiyordu.
type MatchedProduct = { id: string; name: string; imageUrl: string | null };
const eslesenUrunOnbellegi = bayatOnbellek<Map<string, MatchedProduct>>(BAYAT_ONBELLEK.eslesenUrunler, MATCHES_TTL_MS, async () => {
  const matches = await getPrintFileMatches();
  const pids = [...new Set(matches.map((m) => m.productId))];
  const rows = pids.length
    ? await prisma.product.findMany({ where: { id: { in: pids } }, select: { id: true, name: true, imageUrl: true } })
    : [];
  return new Map(rows.map((p) => [p.id, p]));
});

/** Dönen harita PAYLAŞILIR — çağıran değiştirmemeli (panel ve relay yalnız okuyor). */
export function getMatchedProducts(): Promise<ReadonlyMap<string, MatchedProduct>> {
  return eslesenUrunOnbellegi.al();
}

// ── Yazıcı yapılandırmaları — 60sn TTL ───────────────────────────────────────────────────────
// Panel her 5sn'de PrinterConfig tablosunu buluttan çekiyordu; bu satırlar neredeyse hiç değişmez.
export type CachedPrinterConfig = {
  id: string; name: string; brand: string; model: string | null; type: string;
  host: string; port: number; accessCode: string | null; serial: string | null;
  accent: string | null; enabled: boolean; sortOrder: number; createdAt: Date;
};
/** Yazıcı satırları neredeyse hiç değişmiyor ve her değişiklik `invalidatePrinterConfigs()`
 *  çağırıyor. Relay de buradan okur (kutu süreç geneli → geçersiz kılma ona da ulaşır);
 *  başka cihazda (Mac) yapılan değişiklik en geç bu süre + bir tur sonra görünür. */
const CONFIGS_TTL_MS = 60_000;

/** Ayar değişiminde yalnız ilgili cihaza ait geçici durumu ve bağlantıyı bırak. */
export function yaziciBaglantisiniBirak(c: PanelCihaz): void {
  const key = panelKey(c);
  if (c.type === "bambu" && c.serial) dropBambuConns(c.host, c.serial);
  else wsAdresiBirak(key);
  durumuSil(key);
  if (c.type === "moonraker") {
    for (const kutu of [metaCache, metaInflight, metaHata, thumbCache, thumbYok]) {
      for (const k of kutu.keys()) if (k.startsWith(key + "|")) kutu.delete(k);
    }
  }
}

// Uzak bilgisayarda kapatılan veya değiştirilen yazıcı yerel PATCH yolundan
// geçmez. Sadece geçerli, başarılı bir liste okumasında bağlantıları uzlaştır.
function baglantilariGuncelle(yeni: CachedPrinterConfig[], onceki: CachedPrinterConfig[] = []) {
  const etkin = new Map(yeni.map(c => [panelKey(c), c]));
  kullanilmayanBambulariKapat(yeni);
  for (const c of onceki) {
    const devam = etkin.get(panelKey(c));
    if (!devam || (c.type === "bambu" && c.accessCode !== devam.accessCode)) {
      if (c.type === "bambu") durumuSil(panelKey(c));
      else yaziciBaglantisiniBirak(c);
      printerCfgCacheClear(c.id);
    }
  }
  for (const key of wsAdresleri.keys()) {
    if (!etkin.has(key)) wsAdresiBirak(key);
  }
  for (const key of new Set([
    ...statusCache.keys(), ...inflight.keys(), ...boostUntil.keys(), ...bambuSlotsCache.keys(),
    ...extrasCache.keys(), ...extrasInflight.keys(), ...bambuSlotsInflight.keys(), ...liveSlots.keys(),
  ])) {
    if (!etkin.has(key)) durumuSil(key);
  }
}

const yapilandirmaOnbellegi = bayatOnbellek<CachedPrinterConfig[]>(BAYAT_ONBELLEK.yapilandirmalar, CONFIGS_TTL_MS, async () =>
  (await prisma.printerConfig.findMany({
    where: { enabled: true },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  })) as unknown as CachedPrinterConfig[],
  baglantilariGuncelle,
);

export async function getEnabledPrinterConfigs(): Promise<CachedPrinterConfig[]> {
  // Bir ayar, eski sorgu sürerken kaydedilmiş olabilir. Geç gelen liste ile
  // artık kapatılmış bir bağlantıyı yeniden açma.
  await yapilandirmaOnbellegi.al();
  const kabul = yapilandirmaOnbellegi.mevcut();
  if (kabul) return kabul;
  await yapilandirmaOnbellegi.al();
  const tekrar = yapilandirmaOnbellegi.mevcut();
  if (!tekrar) throw new Error("Yazıcı ayarları değişiyor. Tekrar dene.");
  return tekrar;
}

/** Bekleyen cihaz yanıtı halen aynı etkin yazıcıya mı ait? Yeni sorgu yapmaz. */
export function yaziciAyariGuncel(c: PanelCihaz & Pick<CachedPrinterConfig, "id" | "accessCode">): boolean {
  const etkin = yapilandirmaOnbellegi.mevcut()?.find(y => y.id === c.id);
  return !!etkin && etkin.type === c.type && etkin.host === c.host && etkin.port === c.port &&
    etkin.serial === c.serial && etkin.accessCode === c.accessCode;
}

/** Yazıcı ekleme/düzenleme/silme sonrası çağrılmalı — panel yeni yapılandırmayı ANINDA görür. */
export function invalidatePrinterConfigs(): void {
  yapilandirmaOnbellegi.gecersizKil();
  liveSlots.clear();
  printerCfgCacheClear(); // tek-yazıcı önbelleği de burada düşer — ayrı çağrı yeri unutulmasın
}

// ── Ürün+yazıcı → model dosyası (slicer önizlemesi için) ────────────────────────────────────
/**
 * Kartta gösterilecek model görseli, slicer'ın dosyaya GÖMDÜĞÜ render'dan geliyor
 * (bkz. `lib/slicer-preview.ts`). Moonraker yazıcılarda görsel doğrudan yazıcıdan alınabiliyor
 * ama Bambu'da ve bazı Moonraker kurulumlarında alınamıyor; o zaman KENDİ kütüphanemizdeki
 * dosyadan çıkarılır. Bu harita "hangi ürünün hangi yazıcıya ait dosyası" sorusunu cevaplar.
 *
 * Önbellekli: panel 5 saniyede bir yenileniyor ve uzak-HTTP libSQL'de her sorgu ~96ms + SIRALI.
 */
type ModelFileRow = { id: string; productId: string; printerConfigId: string | null; originalName: string };
/**
 * Tablo yalnız dosya yüklenince/silinince değişir ve o yollar `invalidateModelFilesForPreview()`
 * çağırır → uzun TTL güvenli. Eskiden geçersiz kılma yoktu ve TTL 30 sn'ydi: 797 satırlık
 * tablonun tamamı günde 2.510 kez okunuyordu (Turso dökümü, 18 Kas 2026: 1,98 M satır).
 * TTL yalnız BAŞKA cihazda (Mac) yüklenen dosya içindir: kart görseli en geç bu kadar gecikir.
 */
const MODEL_FILES_TTL_MS = 10 * 60_000;

/**
 * ⚠️ ÜRÜNE GÖRE SEÇMEK YETMEZ. Bir ürünün aynı yazıcıda birden çok parçası olabiliyor
 * ("gövde", "kapak", …). Önceki sürüm ürünün İLK dosyasını alıyordu; çok parçalı üründe
 * hangi parça basılırsa basılsın kartta hep aynı resim görünüyordu (sahada görüldü:
 * Bambu / "All versions ams Mercedes"). Doğru eşleşme BASILAN DOSYA ADIYLA kurulur.
 */
export interface OnizlemeDosyalari {
  /** `yazıcıId::dosyaAnahtarı` → model dosyası kimliği. Doğru parçayı bu verir. */
  dosyaya: Map<string, string>;
  /**
   * `ürünId|yazıcıId` → tek dosya kimliği. YALNIZ o ürün+yazıcı için TEK dosya varsa dolu;
   * çok parçalıysa boş bırakılır — yanlış parçayı göstermektense hiç göstermemek doğru.
   */
  urune: Map<string, string>;
}

const modelDosyaOnbellegi = bayatOnbellek<OnizlemeDosyalari>(BAYAT_ONBELLEK.modelDosyalari, MODEL_FILES_TTL_MS, async () => {
  const [rows, yazicilar] = await Promise.all([
    prisma.productModelFile.findMany({
      select: { id: true, productId: true, printerConfigId: true, originalName: true },
    }),
    prisma.printerConfig.findMany({ select: { id: true, type: true, brand: true, model: true } }),
  ]);
  const aile = new Map(yazicilar.map((y) => [y.id, familyMemberIds(yazicilar, y.id)]));
  // Haritalar YÜKLEMEDE bir kez kurulur — eskiden panelin her yoklamasında (2-5 sn'de bir)
  // 797 satırdan baştan kuruluyordu.
  return onizlemeHaritalariniKur(rows, aile);
});

/** Dönen haritalar PAYLAŞILIR — çağıran değiştirmemeli. */
export function getModelFilesForPreview(): Promise<OnizlemeDosyalari> {
  return modelDosyaOnbellegi.al();
}

/** Model dosyası ekleyen/silen/yeniden adlandıran her yol çağırır → kart görseli anında güncellenir. */
export function invalidateModelFilesForPreview(): void {
  modelDosyaOnbellegi.gecersizKil();
}

/** Saf: satırlardan "yazıcı::dosya → kimlik" ve "ürün|yazıcı → tek dosya" haritalarını kurar. */
export function onizlemeHaritalariniKur(
  rows: readonly ModelFileRow[],
  aile: ReadonlyMap<string, string[]>
): OnizlemeDosyalari {
  const dosyaya = new Map<string, string>();
  const sayac = new Map<string, { id: string; adet: number; tekil: Set<string> }>();
  for (const r of rows) {
    if (!r.printerConfigId) continue;
    // AİLE: dosya aynı ailedeki HER yazıcı adına kaydedilir — U1 Üst, U1 Alt'ın dosyasını
    // basınca kart görseli yine bulunur. Önce dosyanın kendi yazıcısı yazılır (öncelik onun).
    const uyeler = aile.get(r.printerConfigId) ?? [r.printerConfigId];
    for (const yaziciId of uyeler) {
      if (r.originalName) {
        // İki anahtar da yazılır: Bambu dosyaları `Parça.gcode.3mf` adlanıyor ve yazıcı bazen
        // tek bazen çift uzantıyla bildiriyor.
        for (const k of [fileMatchKey(r.originalName), deepFileMatchKey(r.originalName)]) {
          const anahtar = `${yaziciId}::${k}`;
          if (!dosyaya.has(anahtar)) dosyaya.set(anahtar, r.id);
        }
      }
      const urunAnahtar = `${r.productId}|${yaziciId}`;
      const mevcut = sayac.get(urunAnahtar);
      // Aynı dosyanın iki yazıcıya ayrı yüklenmiş kopyası "iki parça" sayılmasın: ad bazında tekil.
      const adAnahtari = fileMatchKey(r.originalName || r.id);
      if (mevcut) {
        if (!mevcut.tekil.has(adAnahtari)) {
          mevcut.tekil.add(adAnahtari);
          mevcut.adet++;
        }
      } else sayac.set(urunAnahtar, { id: r.id, adet: 1, tekil: new Set([adAnahtari]) });
    }
  }

  const urune = new Map<string, string>();
  for (const [anahtar, v] of sayac) if (v.adet === 1) urune.set(anahtar, v.id);
  return { dosyaya, urune };
}
