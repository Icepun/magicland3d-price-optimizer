/**
 * Telefon relay'i — masaüstü (LAN'da) tarafında periyodik çalışır:
 *   1) Her yazıcının canlı durumunu PrinterSnapshot'a yazar (değiştiyse) → telefon okur.
 *   2) Bekleyen PrintCommand'leri LAN'da yazıcıya uygular → sonucu yazar.
 *
 * Kullanıcı ekranları yerel replica'dan hızlı okunur; telefonla paylaşılan snapshot ve
 * komut tabloları ayrı remotePrisma client'ıyla doğrudan buluta gider. Burada replica
 * sync ÇALIŞTIRILMAZ: native sync tüm API sorgularını 30+ saniye kilitliyordu.
 *
 * instrumentation.ts (Next sunucu açılışı) tarafından bir kez başlatılır.
 * Yalnızca Turso modunda anlamlıdır; Turso yoksa snapshot/komut tabloları yine çalışır
 * ama uzaktan erişim olmaz (sorun değil).
 */
import { processSingleton } from "./process-singleton";
import { gucNesli, komutNesliniDogrula, turGuncel } from "./guc-durumu";
import { TelefonKomutKuyrugu } from "./command-queue";
import { kisaNeden } from "../yazici-uyari";
import fs from "node:fs";
import { prisma, remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { getObjectBytesWithProgress, getR2Config } from "@/lib/r2";
import {
  moonrakerControl, moonrakerUploadAndPrint, moonrakerExcludeObject, moonrakerExcludeObjects, moonrakerUnexcludeObject, moonrakerAtlamaGorunumu, type ExcludeSonucu,
  moonrakerFileSize, moonrakerStartExisting, fetchMoonrakerSlots,
  type MoonrakerMeta, type MoonrakerState,
} from "./moonraker";
import { bambuAtlanmayanBildirimleri, bambuControl, bambuDurumMesaji, bambuIptalTeyidi, bambuSicaklik, mapBambuState, BAMBU_SPEED_LEVELS } from "./bambu";
import { bambuAtlamaDenetiminiHazirla, bambuCanliIptal } from "@/lib/bambu-parts";
import { kayipIptalAl } from "./bambu-iptal-kaydi";
import { moonrakerTelefonParcalari, bambuTelefonParcalari } from "./telefon-parcalar";
import {
  BOS_DETAY, dakikayaYuvarla, katmanTahmini, COKLU_PARCA_YETENEGI, parcaKomutlariOku, type YaziciDetay,
} from "@/core/printer-detail";
import { fileMatchKey } from "./file-match";
import { bambuKalanSure, moonrakerKalanSure } from "./eta-memory";
import { printJobDisplayName } from "@/lib/print-job-name";
import { tryAcquirePrintLock, releasePrintLock } from "./print-lock";
import { PrintTrace, UnconfirmedPrintStart } from "./print-start";
// Panel API ile PAYLAŞILAN yoklayıcı — aynı yazıcı 5sn (panel) + 10sn (relay) ayrı ayrı
// yoklanmıyor; çevrimdışına backoff + tek-kaçak histerezisi de buradan gelir.
import {
  getMoonrakerStatusCached, getBambuStatusCached, getMoonrakerMetaCached,
  getMoonrakerThumbDataUrl, getPrintFileMatches, dosyaEslesmeDizini, invalidatePrintFileMatches,
  getMoonrakerExtrasCached, getBambuSlotsCached,
  getEnabledPrinterConfigs, getMatchedProducts, yaziciAyariGuncel,
  SNAPSHOT_IMAGE_MAX_BYTES,
} from "./status-cache";
import { runStorageJanitor } from "@/lib/storage-janitor";
import { pushToAllDevices } from "@/lib/push-notify";
import { okunmamisBildirimBellegi } from "@/lib/okunmamis-bildirimler";
import { baskiAktarimiBaslat, yarimKalanAktarimlariBildir } from "@/lib/print-transfer";
import { yarimKalanBosaltmalariTopla } from "@/lib/filament-bosaltma-isi";
import { bitinceBosaltmayiIzle } from "@/lib/bitince-bosalt";
import { isitmayiIzle } from "@/lib/on-isitma";
import { kafaEslesmesiOku } from "@/lib/kafa-eslesmesi";
import { printDialogColors } from "@/lib/print-dialog-model";
import { guvenliKafaEslemesi } from "./slot-assignment";
import { isU1 } from "./u1-gcode";
import { buildSignedUploadName } from "@/lib/print-file-signature";
import { yuklenenBoyutOku, yuklenenBoyutYaz } from "@/lib/yuklenen-boyut";
import { verifyPrintFile } from "@/lib/print-download";
import { dbEpochMs, toDbDate } from "@/lib/sqlite-date";
import { sameFamily } from "./printer-family";
import { startKameraAktarici } from "./camera-relay";
import { vizDurumu } from "./viz-relay";
import { slotToolColors } from "./tool-colors";
import { durumOrnegiYaz, type DolulukOlcumu } from "./durum-ornegi";
import { makaraEtiketleriniIsle } from "./makara-etiketi-izleyici";
import { isitmaTelafisiniIzle } from "./isitma-telafisi-izleyici";
import { anlikDurumAnahtari, yazmaKarari, yazmaIfadeleri, type YazmaKalemi } from "./anlik-durum-yazma";
import { batchWriteDurumu } from "@/lib/libsql-batch";
import { nabizDinle, nabizSonAt, startTelefonNabzi } from "./telefon-nabzi";

const TICK_MS = 10_000;
/** Telefonun okuduğu yetenek listesi (AppSetting `printRelayCaps`). */
const RELAY_CAPS = `r2start,heartbeat,cmdttl,camera,detail,${COKLU_PARCA_YETENEGI}`;

/** Birlikte iptal edilen parçaların tek sonucu: en kötüsü söylenir. */
function ortakSonuc(l: readonly ExcludeSonucu[]): ExcludeSonucu {
  return l.includes("red") ? "red" : l.every((d) => d === "atlandi") ? "atlandi" : "belirsiz";
}
/** Gcode'a gömülü küçük resmin data-URL karakter sınırı (base64 ≈ bayt × 4/3). */
const SNAPSHOT_IMAGE_MAX_CHARS = Math.round((SNAPSHOT_IMAGE_MAX_BYTES * 4) / 3);
/** Turun toplu yazması en çok bu kadar beklenir; aşarsa tur bırakır, sonraki tur yeniden yazar.
 *  (Tur `tickingKutu` kilidini tutuyor — asılı bir yazma relay'i süresiz durdurmamalı.) */
const TUR_YAZMA_UST_SINIR_MS = 15_000;

const startedKutu = processSingleton("relay_started", () => ({ v: false }));
const capsWrittenKutu = processSingleton("relay_capsWritten", () => ({ v: false })); // relay yetenek bildirimi (AppSetting) bir kez yazılır
/** Önceki oturumda yarıda kalan baskı gönderimleri bu süreçte bir kez bildirildi mi? */
const yarimKontrolKutu = processSingleton("relay_yarim_aktarim", () => ({ v: false }));
const tickingKutu = processSingleton("relay_ticking", () => ({ nesil: null as number | null })); // re-entrancy guard — bir tick bitmeden diğeri başlamasın (üst üste binme/birikme yok)
const commandsRunningKutu = processSingleton("relay_commandsRunning", () => ({ v: false })); // komut koşucusu guard'ı — tick'ten ayrık, tek koşucu
const tickCountKutu = processSingleton("relay_tickCount", () => ({ v: 0 })); // yalnız düşük öncelikli ilk-tick işlerini açılıştan uzaklaştırmak için
const lastKey = processSingleton("relay_lastKey", () => new Map<string, string>());
const lastWriteAt = processSingleton("relay_lastWriteAt", () => new Map<string, number>()); // yazıcı başına son snapshot yazma zamanı (heartbeat için)
const lastFullWriteAt = processSingleton("relay_lastFullWriteAt", () => new Map<string, number>()); // yazıcı başına son TAM satır yazması (kendini onarma aralığı için)
const lastImage = processSingleton("relay_lastImage", () => new Map<string, string | null>()); // buluta EN SON yazılan görsel (aynıysa tekrar gönderilmez)
const lastStatus = processSingleton("relay_lastStatus", () => new Map<string, string>()); // yazıcının SON turdaki durumu (kamera sahipliği: "offline" değilse bu makine ulaşıyor)
/**
 * Bildirim GEÇİŞİ için son ÇEVRİMİÇİ durum — "offline" bunu EZMEZ.
 *
 * NEDEN (denetim, 23 Kas 2026): çevrimdışı tur önceki durumu "offline" yapıyordu. Yazıcı Wi-Fi'dan
 * 15-20 sn düşüp o arada baskı biterse / filament biterse geçiş offline→finished görünüyor ve
 * "baskı bitti/durdu" bildirimi (masaüstü + telefon) hiç gitmiyordu. Kalıcı hafızaya da bu yazılır.
 */
const gecisDurumu = processSingleton("relay_gecisDurumu", () => new Map<string, string>());

/** Geçiş kararı için önceki durumu verir ve haritayı günceller — "offline" önceki durumu SİLMEZ. */
export function gecisIcinOncekiDurum(harita: Map<string, string>, id: string, simdiki: string): string | undefined {
  const onceki = harita.get(id);
  if (simdiki !== "offline") harita.set(id, simdiki);
  return onceki;
}
// Mükerrer "baskı bitti" koruması: aynı iş için 30dk içinde ikinci bildirim atma (dosya adı
// snapshot'lar arasında uzantılı/uzantısız değişince sahte ikinci "finished" geçişi görülebiliyor).
const lastDoneNotify = processSingleton("relay_lastDoneNotify", () => new Map<string, { key: string; at: number }>());
/** Hata/duraklama bildirimi için aynı mükerrer-koruma (yazıcı → son bildirilen durum+dosya). */
const lastFaultNotify = processSingleton("relay_lastFaultNotify", () => new Map<string, { key: string; at: number }>());

/**
 * Baskı bildirimi hafızası KALICI tutulur (AppSetting).
 *
 * NEDEN: yukarıdaki üç harita yalnız bellekteydi. Uygulama kapanıp açılınca "önceki durum"
 * sıfırlanıyor, ilk gözlem sessizce tohumlanıyordu → uygulama KAPALIYKEN biten baskı hiç
 * bildirilmiyordu (gece biten baskı sabah sessizce yutuluyordu). Kalıcı hafızayla açılışta
 * "baskı yapıyordu → şimdi bitmiş" geçişi görülüp bildirim atılır.
 */
const NOTIFY_STATE_KEY = "printerRelayNotifyState";
/** Uygulama bu süreden uzun kapalı kaldıysa eski durum "bilinmiyor" sayılır — günler öncesinin
 *  baskısını "az önce bitti" gibi duyurmak kafa karıştırır. */
const NOTIFY_STATE_TTL_MS = 24 * 60 * 60_000;
/** En sık bu aralıkla yazılır (durum çevrimdışı↔çevrimiçi zıplasa bile bulut yazması patlamasın). */
const NOTIFY_STATE_MIN_WRITE_MS = 60_000;
interface NotifyState {
  status?: string;
  doneKey?: string;
  doneAt?: number;
  faultKey?: string;
  faultAt?: number;
}
let notifyStateLoaded = false;
let notifyStateWrittenAt = 0;
let notifyStateSerialized = "";

function serializeNotifyState(): string {
  const printers: Record<string, NotifyState> = {};
  for (const [id, status] of gecisDurumu) printers[id] = { status };
  for (const [id, d] of lastDoneNotify) printers[id] = { ...(printers[id] ?? {}), doneKey: d.key, doneAt: d.at };
  for (const [id, f] of lastFaultNotify) printers[id] = { ...(printers[id] ?? {}), faultKey: f.key, faultAt: f.at };
  return JSON.stringify(printers);
}

/** Kalıcı hafızayı oturumda BİR KEZ belleğe al. */
async function loadNotifyState(): Promise<void> {
  if (notifyStateLoaded) return;
  notifyStateLoaded = true;
  try {
    const row = await remotePrisma.appSetting.findUnique({ where: { key: NOTIFY_STATE_KEY } });
    if (!row?.value) return;
    const parsed = JSON.parse(row.value) as { at?: number; printers?: Record<string, NotifyState> };
    if (!parsed?.printers || typeof parsed.at !== "number") return;
    if (Date.now() - parsed.at > NOTIFY_STATE_TTL_MS) return;
    for (const [id, s] of Object.entries(parsed.printers)) {
      if (typeof s?.status === "string" && s.status !== "offline") gecisDurumu.set(id, s.status);
      if (typeof s?.doneKey === "string" && typeof s?.doneAt === "number") {
        lastDoneNotify.set(id, { key: s.doneKey, at: s.doneAt });
      }
      if (typeof s?.faultKey === "string" && typeof s?.faultAt === "number") {
        lastFaultNotify.set(id, { key: s.faultKey, at: s.faultAt });
      }
    }
    notifyStateSerialized = serializeNotifyState();
  } catch {
    /* okunamadıysa bellekten devam — yalnız kapalıyken biten baskı bildirimi kaçar */
  }
}

/** Değiştiyse (ve en fazla dakikada bir) kalıcı hafızayı güncelle. */
async function saveNotifyState(): Promise<void> {
  const next = serializeNotifyState();
  if (next === notifyStateSerialized) return;
  if (Date.now() - notifyStateWrittenAt < NOTIFY_STATE_MIN_WRITE_MS) return;
  const value = JSON.stringify({ at: Date.now(), printers: JSON.parse(next) });
  try {
    await remotePrisma.appSetting.upsert({
      where: { key: NOTIFY_STATE_KEY },
      create: { key: NOTIFY_STATE_KEY, value },
      update: { value },
    });
    notifyStateSerialized = next;
    notifyStateWrittenAt = Date.now();
  } catch {
    /* yazılamadıysa sonraki tick dener */
  }
}

/**
 * Tek tur — hata FIRLATMAZ.
 *
 * `tick()` içindeki veritabanı okumaları (yazıcı listesi, eşleşmeler, ürünler) sunucu anlık
 * hata verince (ör. Turso 502) reddediliyor ve `void tick()` bunu kimseye teslim etmiyordu:
 * startup.log'da 40 "UNHANDLED REJECTION". Tur zaten bir sonraki aralıkta yeniden deneniyor;
 * burada yalnız reddi yakalıyoruz.
 */
function guvenliTur(): void {
  void tick().catch(() => {
    /* ağ/veritabanı anlık hatası — sonraki tur dener */
  });
}

export function startPrinterRelay() {
  if (startedKutu.v) return;
  startedKutu.v = true;
  setTimeout(guvenliTur, 5000);
  setInterval(guvenliTur, TICK_MS);
  // Telefondan kamera: yalnız bu makinenin LAN'dan ulaşabildiği yazıcılar sahiplenilir (son tur
  // durumu "offline" değilse). Ulaşamayan masaüstü isteği LAN'daki diğerine bırakır.
  startKameraAktarici((id) => {
    const durum = lastStatus.get(id);
    return durum != null && durum !== "offline";
  });
  // Telefondan baskı komutu: ortak nabız bekleyen komut olduğunu söyleyince (ya da sayımı
  // okuyamayınca) işlenir. Eskiden her 10 sn'lik turda sorgulanıyordu; şimdi ≤3 sn'de alınır.
  nabizDinle("komut", (nabiz) => {
    if (nabiz != null && nabiz.komut === 0 && !nabiz.komutTemizle) return;
    komutlariIsle(nabiz?.komutTemizle);
  });
  startTelefonNabzi();
}

interface SnapFields {
  name: string; brand: string; status: string; online: boolean;
  statusMessage: string | null; // hata/duraklatma nedeni (error/paused'da dolar)
  productName: string | null; productImage: string | null;
  progress: number; nozzle: number; bed: number;
  currentFilename: string | null; etaSec: number | null;
  /** Telefonun yazıcı ekranı için ayrıntı (katman, kafalar, filament, uyarılar) — JSON,
   *  biçimi `@/core/printer-detail`. Çevrimdışıyken null. */
  detail: string | null;
}

/** Çevrimdışı/kurulmamış yazıcının satırı — ayrıntı yok. */
function offlineSnap(c: Cfg): SnapFields {
  return { name: c.name, brand: c.brand, status: "offline", online: false, statusMessage: null, productName: null, productImage: null, progress: 0, nozzle: 0, bed: 0, currentFilename: null, etaSec: null, detail: null };
}

/** Sıcaklıklar tam sayıya yuvarlanır: ondalık oynama her turda yeni bulut yazması üretmesin. */
const tam = (n: number | null | undefined): number | null =>
  n == null || !Number.isFinite(n) ? null : Math.round(n);

type Cfg = { id: string; name: string; brand: string; model: string | null; type: string; host: string; port: number; accessCode: string | null; serial: string | null };

function moonrakerStatusName(s: MoonrakerState): string {
  switch (s) {
    case "printing": return "printing";
    case "paused": return "paused";
    case "complete": return "finished";
    case "error": return "error";
    default: return "idle";
  }
}

/** Bir turdaki bütün yazıcılar aynı okumayı paylaşır. Boşta veya çevrimdışı
 * cihazlardan oluşan bir tur dosya eşleştirmelerini hiç istemez. */
function urunBulucu() {
  let dizin: Promise<ReadonlyMap<string, string>> | undefined;
  let urunler: ReturnType<typeof getMatchedProducts> | undefined;
  return async (id: string, filename: string) => {
    const dosyalar = await (dizin ??= getPrintFileMatches().then(dosyaEslesmeDizini));
    const urunId = dosyalar.get(`${id}::${fileMatchKey(filename)}`);
    if (!urunId) return undefined;
    return (await (urunler ??= getMatchedProducts())).get(urunId);
  };
}

async function buildSnapshot(
  c: Cfg,
  urunBul: ReturnType<typeof urunBulucu>,
): Promise<SnapFields | null> {
  const nesil = gucNesli();
  const baseName = c.name;
  if (c.type === "bambu") {
    if (!c.accessCode || !c.serial) return offlineSnap(c);
    const bs = await getBambuStatusCached(c.host, c.accessCode, c.serial);
    if (!turGuncel(nesil)) return null;
    if (!bs.online) return offlineSnap(c);
    const status = mapBambuState(bs.gcodeState);
    isitmayiIzle(c, status === "printing" || status === "paused",
      () => bambuSicaklik(c.host, c.accessCode!, c.serial!, { nozul: 0, tabla: 0 }));
    const matched = bs.filename ? await urunBul(c.id, bs.filename) : undefined;
    if (!turGuncel(nesil) || !yaziciAyariGuncel(c)) return null;
    // MADDE 14: duraklatma/hata nedeni telefona da AYNI metinle gitsin.
    const statusMessage = bambuDurumMesaji(status, bs);

    // Ayrıntı: masaüstü panelinin (/api/printers) AYNI kaynakları — AMS okuması 60 sn önbellekli.
    const isVar = !!bs.filename && (status === "printing" || status === "paused" || status === "finished");
    const slots = await getBambuSlotsCached(c.host, c.accessCode, c.serial).catch(() => []);
    if (!turGuncel(nesil)) return null;
    const aktifSlot = bs.activeTray != null ? slots.find((s) => s.slot === bs.activeTray) : undefined;
    // İptal edilen parça gerçekten atlanıyor mu: denetimin dosya okuması (gerekirse, beklemez) +
    // yazıcı atlamadıysa bir kez bildirim.
    if (status === "printing" || status === "paused") {
      bambuAtlamaDenetiminiHazirla(c.id, c.host, c.accessCode, c.serial);
      if (bambuAtlanmayanBildirimleri(c.host, c.serial).length) void notifySkipFailed(c, bs.filename).catch(() => {});
    }
    const kayip = kayipIptalAl(c.serial);
    if (kayip) {
      void yaziciOlayiBildir(c.id, "printer-skip-failed", "Parça iptal edilemedi ⚠️",
        `${c.name} — ${printJobDisplayName(kayip.is) || kayip.is} · Baskı, ${kayip.adet} parçanın iptali yazıcıya ulaşmadan bitti.`).catch(() => {});
    }
    // Telefondan parça iptali: yalnız süren/duraklamış işte (iş başına önbellekli).
    const parcaBilgisi = bs.filename && bs.jobKey && (status === "printing" || status === "paused")
      ? await bambuTelefonParcalari(c.id, c.host, c.accessCode, c.serial, bs.filename, bs.jobKey).catch(() => null)
      : null;
    const detay: YaziciDetay = {
      ...BOS_DETAY,
      model: c.model,
      layer: isVar ? bs.layerNum : null,
      totalLayers: isVar ? bs.totalLayerNum : null,
      startedAt: isVar ? dakikayaYuvarla(bs.startedAtMs) : null,
      nozzleTarget: tam(bs.nozzleTarget),
      bedTarget: tam(bs.bedTarget),
      speed: BAMBU_SPEED_LEVELS.find((l) => l.level === bs.speedLevel)?.label ?? null,
      filamentType: isVar ? aktifSlot?.type || null : null,
      slots: slots.map((s) => ({
        slot: s.slot, color: s.empty ? "" : s.color, type: s.type, empty: s.empty,
        active: isVar && s.slot === bs.activeTray,
      })),
      warnings: bs.warnings.map((w) => ({ code: w.code, level: w.level, text: w.text })),
      // Telefondaki 3B: paket + plaka görseli (hazırsa; değilse arka planda hazırlanır).
      ...(isVar ? vizDurumu(c.id, bs.filename) : {}),
      toolColors: isVar ? slotToolColors(slots) : [],
      controlJobKey: bs.jobKey ?? null,
      parcalar: parcaBilgisi?.parcalar ?? [],
      iptalParcalar: parcaBilgisi?.iptalParcalar ?? [],
      bekleyenParcalar: parcaBilgisi?.bekleyenParcalar ?? [],
      atlanmayanParcalar: parcaBilgisi?.atlanmayanParcalar ?? [],
    };
    const { picked, eta } = bambuKalanSure(c.id, bs, status, Date.now());
    return {
      name: baseName, brand: c.brand, status, online: true, statusMessage,
      productName: matched?.name ?? (bs.filename ? printJobDisplayName(bs.filename) || bs.filename : null),
      productImage: matched?.imageUrl ?? null,
      progress: picked.progress,
      nozzle: bs.nozzle, bed: bs.bed,
      currentFilename: bs.filename,
      etaSec: eta.remainingSec,
      detail: JSON.stringify(detay),
    };
  }

  // Moonraker
  const st = await getMoonrakerStatusCached(c.host, c.port);
  if (!turGuncel(nesil)) return null;
  if (!st.online) return offlineSnap(c);
  if (!yaziciAyariGuncel(c)) return null;
  // İptal edilen parça kafa değişiminde beklemesin: ısıtmayı zamanında ver (yalnız gerekirse ağa çıkar).
  isitmaTelafisiniIzle(c.host, c.port);
  // U1/Klipper süreyi kendisi tutuyor; burada yalnız ekrandaki kayıt düşer.
  isitmayiIzle(c, st.state === "printing" || st.state === "paused", async () => {});
  bitinceBosaltmayiIzle({ id: c.id, name: c.name, host: c.host, port: c.port ?? 7125 }, st);
  // Makara etiketi: tanımlı etiketli makara takıldıysa rengini/türünü yazıcıya gönder (U1).
  // Beklenmez — yoklamayı yavaşlatmasın; hata kendi içinde yutulur.
  if (st.etiketler?.length) {
    void makaraEtiketleriniIsle(c.host, c.port, st.etiketler, st.state === "printing" || st.state === "paused").catch(() => {});
  }
  const status = moonrakerStatusName(st.state);
  let productName: string | null = null;
  let productImage: string | null = null;
  let etaSec: number | null = null;
  let meta: MoonrakerMeta | null = null;
  const isVar = !!st.filename && (st.state === "printing" || st.state === "paused" || st.state === "complete");
  if (st.filename && isVar) {
    const matched = await urunBul(c.id, st.filename);
    // MADDE 13: eşleşme yoksa ham dosya adı değil, temizlenmiş gösterim adı gitsin (telefonda da).
    productName = matched?.name ?? (printJobDisplayName(st.filename) || st.filename);
    meta = await getMoonrakerMetaCached(c.host, c.port, st.filename); // dosya başına önbellekli — ucuz
    // MADDE 3: basılan plakanın görüntüsü mağaza fotoğrafını YENER — ama snapshot satırı baskı
    // boyunca defalarca uzak Turso'ya yazıldığı için görsel KÜÇÜK olmak zorunda
    // (bkz. SNAPSHOT_IMAGE_MAX_BYTES). Sınırı aşan görselde mağaza fotoğrafına düşülür;
    // LAN-IP URL'i yazılmaz (telefon LAN dışındayken kırık görsel oluyordu).
    if (meta?.thumbnailRelPath) {
      productImage = await getMoonrakerThumbDataUrl(c.host, c.port, st.filename, meta.thumbnailRelPath);
    }
    if (!productImage && meta?.thumbnailDataUrl && meta.thumbnailDataUrl.length <= SNAPSHOT_IMAGE_MAX_CHARS) {
      productImage = meta.thumbnailDataUrl;
    }
    if (!productImage && matched?.imageUrl) productImage = matched.imageUrl;
    etaSec = moonrakerKalanSure(c.id, st, meta?.estimatedTimeSec ?? null).remainingSec;
  }
  const statusMessage = status === "error" || status === "paused" ? st.message : null;
  // Yan bilgiler (slot renkleri, firmware uyarıları) YALNIZ süren işte istenir: boştaki U1'e
  // panel kapalıyken 15 sn'de bir ek sorgu bindirmeyelim (aktarım sırasında zaten susuyor).
  const extras = isVar ? await getMoonrakerExtrasCached(c.host, c.port).catch(() => null) : null;
  const toplamKatman = st.totalLayer ?? meta?.totalLayer ?? null;
  const parcaBilgisi = st.jobKey && (st.state === "printing" || st.state === "paused")
    ? await moonrakerTelefonParcalari(c.id, c.host, c.port, st.jobKey, st.excludedObjects).catch(() => null)
    : null;
  const atlama = moonrakerAtlamaGorunumu(c.host, c.port, st);
  const detay: YaziciDetay = {
    ...BOS_DETAY,
    model: c.model,
    layer: isVar
      ? katmanTahmini({
          current: st.currentLayer,
          zHeight: st.zHeight,
          layerHeight: meta?.layerHeight,
          firstLayerHeight: meta?.firstLayerHeight,
          total: toplamKatman,
        })
      : null,
    totalLayers: isVar ? toplamKatman : null,
    startedAt: isVar ? dakikayaYuvarla(Date.now() - st.printDurationSec * 1000) : null,
    nozzleTarget: tam(st.nozzleTarget),
    bedTarget: tam(st.bedTarget),
    // Tek kafalıda dizi boş: `nozzle` kolonu zaten o kafa.
    heads: st.nozzles.length > 1
      ? st.nozzles.map((n) => ({ index: n.index, temp: tam(n.temp) ?? 0, target: tam(n.target) ?? 0, active: n.active }))
      : [],
    speed: st.speedPercent != null ? `%${Math.round(st.speedPercent)}` : null,
    filamentType: isVar ? meta?.filamentType || null : null,
    filamentGrams: isVar && meta?.filamentGrams != null ? Math.round(meta.filamentGrams) : null,
    slots: (extras?.slots ?? []).map((s) => ({
      slot: s.slot, color: s.empty ? "" : s.color, type: s.type, empty: s.empty,
      active: (extras?.activeSlots ?? []).includes(s.slot),
    })),
    // Panelle aynı liste: duraklama/hata nedeni + firmware uyarıları (spagetti, kirli tabla…).
    warnings: [
      ...(statusMessage
        ? [{ code: null, level: status === "error" ? ("serious" as const) : ("common" as const), text: statusMessage }]
        : []),
      ...(extras?.alerts ?? [])
        .filter((a) => a.text !== st.message)
        .map((a) => ({ code: a.code, level: "common" as const, text: a.text })),
    ],
    currentObject: isVar ? st.currentObject : null,
    partJobKey: st.jobKey ?? null,
    // Telefondaki 3B: paket + plaka görseli (hazırsa; değilse arka planda hazırlanır), nozulun
    // canlı yeri ve gerçek filament renkleri — masaüstü kartıyla aynı kaynaklar.
    ...(isVar ? vizDurumu(c.id, st.filename) : {}),
    live: st.state === "printing" || st.state === "paused"
      ? { filePosition: st.filePosition, x: st.posX, y: st.posY, z: st.zHeight }
      : null,
    toolColors: extras ? slotToolColors(extras.slots, extras.toolMap) : [],
    parcalar: parcaBilgisi?.parcalar ?? [],
    iptalParcalar: parcaBilgisi?.iptalParcalar ?? [],
    bekleyenParcalar: atlama.pending,
    atlanmayanParcalar: atlama.failed,
  };
  return {
    name: baseName, brand: c.brand, status, online: true,
    statusMessage,
    productName, productImage,
    progress: st.progress, nozzle: st.nozzle, bed: st.bed,
    currentFilename: st.filename, etaSec,
    detail: JSON.stringify(detay),
  };
}

async function executeCommand(c: Cfg, cmd: { action: string; modelFileId: string | null; param?: string | null }): Promise<void | { teyit: Promise<ExcludeSonucu> }> {
  /**
   * TELEFONDAN PARÇA İPTALİ — `param` yazıcının parça adıdır (anlık görüntüdeki `parcalar[].ad`).
   * Son kalan parça iptal edilmez: Klipper tüm nesneler dışlanınca baskıyı bitirmiyor, ısıtıcılar
   * dosya sonuna kadar boşa çalışıyor (masaüstü seçicisiyle aynı koruma).
   */
  const nesil = gucNesli();
  if (cmd.action === "exclude") {
    const param = cmd.param?.trim();
    if (!param) throw new Error("Parça belirtilmedi");
    const secim = parcaKomutlariOku(param);
    if (c.type === "bambu") {
      if (!c.accessCode || !c.serial) throw new Error("Bambu erişim kodu veya seri no eksik");
      if (secim.geriAl) throw new Error("Bambu'da atlanan parça geri alınamaz.");
      // Bambu'da parça adı işin anahtarını da taşır: "<iş>:<kimlik>".
      const cozulen = secim.adlar.map((ad) => /^([^:]+):([1-9]\d*)$/.exec(ad));
      const jobKey = cozulen[0]?.[1];
      if (!jobKey || cozulen.some((m) => m?.[1] !== jobKey)) throw new Error("Baskı kimliği eksik. Telefonda parça listesini yenile.");
      const ids = cozulen.map((m) => m![2]);
      const sonuclar = await bambuCanliIptal(c.id, c.host, c.accessCode, c.serial, jobKey, ids);
      const sirada = sonuclar.filter((s) => s.durum === "sirada");
      if (sonuclar.some((s) => s.durum !== "sirada" && s.durum !== "atlandi")) throw new Error("Parça iptali doğrulanamadı.");
      if (sirada.length) {
        return { teyit: Promise.all(sirada.map((s) => bambuIptalTeyidi(c.host, c.accessCode!, c.serial!, jobKey, Number(s.name)))).then(ortakSonuc) };
      }
      return;
    }
    if (secim.geriAl) {
      await moonrakerUnexcludeObject(c.host, c.port, secim.adlar[0], secim.jobKey);
      return;
    }
    // Güncel nesneleri, bekleyen istekleri ve son parçayı aynı kontrolde değerlendir.
    if (secim.adlar.length === 1) {
      const sonuc = await moonrakerExcludeObject(c.host, c.port, secim.adlar[0], secim.jobKey);
      if (sonuc.bekliyor) return { teyit: sonuc.teyit };
      return;
    }
    const sonuclar = await moonrakerExcludeObjects(c.host, c.port, secim.adlar, secim.jobKey, 30_000);
    if (sonuclar.some((s) => s.durum === "sirada")) return { teyit: Promise.all(sonuclar.map((s) => s.teyit ?? s.durum)).then(ortakSonuc) };
    const ortak = ortakSonuc(sonuclar.map((s) => s.durum));
    if (ortak !== "atlandi") throw new Error(ortak === "red" ? "Parça iptal edilemedi." : "Parça iptali doğrulanamadı.");
    return;
  }
  if (cmd.action === "start") {
    if (!cmd.modelFileId) throw new Error("Model dosyası belirtilmedi");
    if (c.type !== "moonraker") throw new Error("Bambu'da uzaktan baskı başlatma henüz desteklenmiyor");
    const mf = await prisma.productModelFile.findUnique({ where: { id: cmd.modelFileId } });
    if (!mf) throw new Error("Model dosyası bulunamadı");
    // Dosya bu yazıcı ya da AYNI AİLEDEN bir yazıcı için yüklenmiş olmalı (iki U1 aynı dosyayı
    // basar). Eskiden hiç bakılmıyordu: telefondan gelen komut her dosyayı her yazıcıya gönderebilirdi.
    if (mf.printerConfigId !== c.id) {
      const kaynak = await prisma.printerConfig.findUnique({
        where: { id: mf.printerConfigId },
        select: { id: true, type: true, brand: true, model: true },
      });
      if (!kaynak || !sameFamily(kaynak, c)) {
        throw new Error("Bu dosya bu yazıcı için hazırlanmamış");
      }
    }
    // Masaüstü print rotasıyla AYNI çözümleme: R2'deki (bulut) dosya indirilir, yerel dosya
    // diskten okunur. (Eski hali yalnız storedPath'e bakıyordu → telefondan bulut dosyaya
    // "Tekrar bas" %100 "Dosya bu cihazda yok" hatası veriyordu.)
    // KİLİT: masaüstü print rotasıyla AYNI yazıcı-başına kilit — telefon + masaüstü aynı anda
    // başlatırsa ikincisi net "meşgul" hatası alır (çift upload/start yarışı yok).
    if (!tryAcquirePrintLock(c.id)) throw new Error("Yazıcıda şu an başka bir baskı başlatılıyor");
    /**
     * Masaüstü baskı rotasıyla AYNI korumalar (19 Kas 2026 denetimi — telefondan başlatma bunları
     * atlıyordu): gönderim sürerken uyku/güncelleme engeli, baskı günlüğü ve başarısızlıkta kalıcı
     * "Baskı başlamadı" bildirimi; dosya İÇERİK İMZALI adla yüklenir (kart dosyayı tanır, sonraki
     * baskılarda "yazıcıda hazır" kısayolu çalışır).
     */
    const trace = new PrintTrace();
    const aktarimBitti = baskiAktarimiBaslat({ printerId: c.id, printerName: c.name, label: mf.originalName, fileId: mf.id, trace });
    let eslesmeAdi = mf.originalName;
    try {
      // Telefonda renk ekranı yok: kafalar bilgisayardaki son seçimden ya da açık renk uyumundan
      // bulunur. Bulunamazsa yanlış filamentle basmaktansa başlatılmaz.
      let kafalar: number[] | undefined;
      if (isU1(c)) {
        const [{ colors }, slots, hafiza] = await Promise.all([
          printDialogColors(mf), fetchMoonrakerSlots(c.host, c.port), kafaEslesmesiOku(c.id, mf),
        ]);
        if (!slots.length) throw new Error("Kafalardaki filamentler okunamadı. Biraz sonra tekrar dene.");
        kafalar = guvenliKafaEslemesi(colors, slots, hafiza) ?? undefined;
        if (!kafalar) throw new Error("Renkler takılı filamentlerle uyuşmuyor. Kafaları seçmek için bilgisayardan başlat.");
      }
      // YAZICIDA HAZIR MI? (masaüstüyle aynı kimlik: imzalı ad + birebir boyut) → indirme/yükleme yok.
      let hazir = false;
      if (mf.contentMd5 && mf.sizeBytes > 0) {
        trace.enter("dosyaSorgusu");
        const upName = buildSignedUploadName(mf.originalName, mf.contentMd5);
        const boyut = await moonrakerFileSize(c.host, c.port, upName).catch(() => null);
        const yuklenmis = boyut != null && boyut !== mf.sizeBytes ? await yuklenenBoyutOku(upName) : null;
        if (boyut != null && (boyut === mf.sizeBytes || boyut === yuklenmis)) {
          komutNesliniDogrula(nesil);
          trace.reuse = true;
          trace.enter("baslatma");
          await moonrakerStartExisting(c.host, c.port, upName, c.brand ?? undefined, undefined, kafalar, trace);
          eslesmeAdi = upName.replace(/\.[^.]+$/, "");
          hazir = true;
        }
      }
      if (!hazir) {
        trace.enter("indirme");
        // R2 dosyasını önce geçici diske yazıp baştan okumak yerine masaüstüyle aynı
        // devam edebilir indirmeyi kullan. Yerel dosyada da içerik imzası doğrulanır.
        let buf: Buffer;
        if (mf.r2Key) {
          const cfg = await getR2Config();
          if (!cfg) throw new Error("Bulut depolama (R2) ayarlı değil.");
          buf = await getObjectBytesWithProgress(mf.r2Key, cfg, undefined, { expectedSize: mf.sizeBytes });
        } else {
          if (!mf.storedPath || !fs.existsSync(mf.storedPath)) throw new Error("Dosya bu cihazda yok.");
          buf = await fs.promises.readFile(mf.storedPath);
        }
        trace.enter("paketleme");
        const md5 = await verifyPrintFile(buf, mf.contentMd5);
        komutNesliniDogrula(nesil);
        const upName = buildSignedUploadName(mf.originalName, md5);
        // Snapmaker'ın kendi başlatma komutunun seçilebilmesi için marka korunur.
        const yukleme = await moonrakerUploadAndPrint(c.host, c.port, buf, upName, { brand: c.brand, trace, headMapping: kafalar });
        eslesmeAdi = upName.replace(/\.[^.]+$/, "");
        if (yukleme.yaziciBoyutu != null && yukleme.yaziciBoyutu !== buf.length) {
          void yuklenenBoyutYaz(upName, yukleme.yaziciBoyutu);
        }
        if (!mf.contentMd5 || !mf.sizeBytes) {
          void prisma.productModelFile.update({
            where: { id: mf.id }, data: { contentMd5: md5, sizeBytes: buf.length },
          }).catch(() => {});
        }
      }
      await aktarimBitti({ ok: true }).catch(() => {});
    } catch (e) {
      await aktarimBitti({ ok: false, sebep: e instanceof Error ? e.message : String(e), belirsiz: e instanceof UnconfirmedPrintStart }).catch(() => {});
      throw e;
    } finally {
      releasePrintLock(c.id);
    }
    try {
      await prisma.printFileProduct.upsert({
        where: { printerConfigId_filename: { printerConfigId: c.id, filename: eslesmeAdi } },
        create: { printerConfigId: c.id, filename: eslesmeAdi, productId: mf.productId },
        update: { productId: mf.productId },
      });
      invalidatePrintFileMatches(); // panel yeni eşleşmeyi 30sn TTL beklemeden görsün
    } catch { /* eşleştirme kritik değil */ }
    return;
  }
  // pause | resume | cancel
  const action = cmd.action;
  if (action !== "pause" && action !== "resume" && action !== "cancel") throw new Error("Geçersiz yazıcı komutu.");
  if (c.type === "bambu") {
    if (!c.accessCode || !c.serial) throw new Error("Bambu access code/seri no eksik");
    // await ŞART: hata (bağlı değil / publish reddi) komuta yazılsın — telefon dürüst sonuç görsün.
    await bambuControl(c.host, c.accessCode, c.serial, action, cmd.param);
  } else {
    await moonrakerControl(c.host, c.port, action, cmd.param);
  }
}

/**
 * Aynı bildirim son 30 dakikada zaten yazılmış mı?
 *
 * ⚠️ NEDEN VERİTABANINDAN SORUYORUZ: tekilleştirme yalnız BELLEKTEKİ `lastDoneNotify` /
 * `lastFaultNotify` haritalarına bakıyordu ve o haritalar SÜRECE ait. Aynı veritabanına bakan
 * ikinci bir süreç (ikinci pencere, geliştirme sunucusu, yeniden başlatma) kendi boş
 * haritasıyla AYNI bildirimi bir daha yazıyordu. Satır id'si `…:${Date.now()}` olduğu için
 * `INSERT OR IGNORE` de hiçbir şeyi engellemiyordu — id her seferinde farklı.
 * Sahada görüldü: tek baskı bitişi için üç "Baskı tamamlandı" satırı, 4 saniye içinde.
 *
 * Zaman penceresi kullanılıyor, sabit id DEĞİL: aynı dosya saatler sonra yeniden basılırsa
 * bildirim YİNE düşmeli. (Sabit id bir zamanlar denenmiş ve tekrarlayan baskıları sessize
 * almıştı — bu yüzden id zaman damgalı yapılmış, ama o da tekilleştirmeyi tamamen kaldırmış.)
 */
export const NOTIFY_DEDUPE_MS = 30 * 60_000;

/**
 * Mükerrer kontrolünün SQL'i — testten AYNI dizeyi koşturabilmek için dışa açık.
 * (Dize içindeki SQL'i `tsc`, `eslint` ve `next build` GÖREMEZ; bu projede geçersiz bir göç
 * sorgusu tam bu yüzden fark edilmeden yayınlanmış ve uygulamayı 205 saniye açtırmamıştı.)
 *
 * `dbEpochMs` ile karşılaştırılır: `createdAt` sahada İKİ biçimde bulunabiliyor
 * ("2026-08-13 09:13:21" ve "2026-08-13T09:13:21.620+00:00"). Düz metin karşılaştırması
 * biçimlerden birini tümüyle ıskalar ve koruma sessizce çalışmaz.
 */
export function recentNotificationSql(): string {
  return `SELECT COUNT(*) AS n FROM "Notification"
           WHERE "type" = ? AND "body" = ? AND ${dbEpochMs("createdAt")} >= ?`;
}

/** İki bilgisayar aynı olayı gördüğünde yalnız ekleyen push gönderir.
 * Ayrı bir "var mı?" sorgusu iki süreç arasında yarışır. Yazıcı kimliği
 * aynı ada sahip başka bir cihazın bildirimini de korur. */
export async function yaziciOlayiBildir(
  printerId: string, type: "printer-done" | "printer-error" | "printer-paused" | "printer-skip-failed",
  title: string, body: string,
): Promise<void> {
  const done = type === "printer-done";
  const prefix = `${done || type === "printer-skip-failed" ? type : "printer-fault"}:${printerId}:`;
  const now = Date.now();
  try {
    const inserted = await remotePrisma.$executeRawUnsafe(
      `INSERT OR IGNORE INTO "Notification" ("id","type","severity","title","body","href","createdAt")
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE (${recentNotificationSql()} AND substr("id", 1, length(?)) = ?) = 0`,
      prefix + now, type, done ? "success" : "critical", title, body, "/printers", toDbDate(new Date(now)),
      type, body, now - NOTIFY_DEDUPE_MS, prefix, prefix
    );
    if (inserted !== 1) return;
    okunmamisBildirimBellegi.dusur();
  } catch {
    // Yazma doğrulanamadığında eskisi gibi telefonu yine de uyarmayı dene.
    console.warn("[relay] Yazıcı bildirimi kaydedilemedi, push denenecek.");
  }
  await pushToAllDevices(title, body, { tur: done ? "baski-bitti" : "baski-sorun" }).catch(() => {});
}

/** Baskı tamamlandı → kalıcı Notification (masaüstü zili + OS bildirimi) + mobil push (telefona düşer). */
async function notifyPrintComplete(c: Cfg, snap: SnapFields): Promise<void> {
  const job = snap.productName ? ` — ${snap.productName}` : "";
  const title = "Baskı tamamlandı 🎉";
  const body = `${c.name}${job}`;
  await yaziciOlayiBildir(c.id, "printer-done", title, body);
}

/**
 * İptal edilen parçayı yazıcı ATLAMADI (basmaya devam ediyor) → kalıcı bildirim + telefon.
 * Aynı parça için bir kez (çağıran `bambuAtlanmayanBildirimleri` ile süzer).
 */
async function notifySkipFailed(c: Cfg, filename: string | null): Promise<void> {
  const title = "Parça iptalini kontrol et ⚠️";
  const is = filename ? printJobDisplayName(filename) || filename : null;
  const body = `${c.name}${is ? ` — ${is}` : ""} · Yazıcı iptal edilen parçayı basmaya devam ediyor olabilir.`;
  await yaziciOlayiBildir(c.id, "printer-skip-failed", title, body);
}

/** Baskı hatayla durdu / duraklatıldı → kalıcı Notification (KRİTİK) + mobil push.
 *  Kritik severity: masaüstü zili bunu OS bildirimi olarak da atar. */
async function notifyPrintFault(c: Cfg, snap: SnapFields): Promise<void> {
  const job = snap.productName ? ` — ${snap.productName}` : "";
  const isError = snap.status === "error";
  // Neden biliniyorsa BAŞLIK onu söyler ("Filament bitti ⏸") — "duraklatıldı" tek başına kullanıcıyı
  // yazıcının başına gitmeden bilgilendirmiyordu. Tanınmayan nedenlerde genel başlık kalır.
  const neden = kisaNeden(snap.statusMessage);
  const title = isError
    ? neden === "Baskı iptal edildi" ? "Baskı iptal edildi" : "Baskı hatayla durdu ⚠️"
    : `${neden ?? "Baskı duraklatıldı"} ⏸`;
  // statusMessage yazıcıdan gelen nedeni taşır (hata kodu vb.); yoksa yazıcı adıyla yetin.
  const body = `${c.name}${job}${snap.statusMessage ? ` · ${snap.statusMessage}` : ""}`;
  await yaziciOlayiBildir(c.id, isError ? "printer-error" : "printer-paused", title, body);
}

// Silinen/devre dışı bırakılan yazıcıların plaka görselleri ve son durumları
// süreç boyunca kalmasın. Çevrimdışı fakat etkin cihazların geçmişi korunur.
function pasifKayitlariBirak(configs: readonly Cfg[]) {
  const etkin = new Set(configs.map(c => c.id));
  for (const tablo of [
    lastKey, lastWriteAt, lastFullWriteAt, lastImage, lastStatus, gecisDurumu, lastDoneNotify, lastFaultNotify,
  ]) {
    for (const id of tablo.keys()) if (!etkin.has(id)) tablo.delete(id);
  }
}

async function tick(): Promise<void> {
  // Önceki oturumdan asılı kalan ağ isteği yeni turu kilitlemesin.
  const nesil = gucNesli();
  if (!turGuncel(nesil) || tickingKutu.nesil === nesil) return;
  tickingKutu.nesil = nesil;
  try {
    await ensureRuntimeSchema();
    if (!turGuncel(nesil)) return;
    // Kapalıyken biten/hataya düşen baskıyı yakalayabilmek için önceki oturumun durumu.
    await loadNotifyState();
    if (!turGuncel(nesil)) return;
    tickCountKutu.v++;
    // Uygulama baskı gönderirken kapandıysa: "yarıda kaldı" bildirimi (açılışta bir kez).
    if (!yarimKontrolKutu.v) {
      yarimKontrolKutu.v = true;
      void yarimKalanAktarimlariBildir().catch(() => {});
      void yarimKalanBosaltmalariTopla().catch(() => {});
    }
    // İlk-tick yan işleri (caps yazımı + depo hademesi) 3. tick'e (~t+25sn) ertelendi:
    // açılışın ilk saniyelerinde bulut yazması/R2 listelemesi ilk ekran sorgularıyla yarışmasın.
    if (!capsWrittenKutu.v && tickCountKutu.v >= 3) {
      try {
        await remotePrisma.appSetting.upsert({
          where: { key: "printRelayCaps" },
          // camera/detail (v48): telefon kamera isteyebilir ve yazıcı ayrıntısını okuyabilir.
          create: { key: "printRelayCaps", value: RELAY_CAPS },
          update: { value: RELAY_CAPS },
        });
        capsWrittenKutu.v = true;
      } catch { /* sonraki tick dener */ }
      if (!turGuncel(nesil)) return;
      // Depo hademesi — oturumda bir kez, arka planda (temp artıkları + R2 orphan'ları).
      void runStorageJanitor().catch(() => {});
    }
    // TÜM yazıcılar devre dışıyken de devam et — komut kuyruğu yine işlenmeli (yoksa pending
    // komutlar ne uygulanır ne TTL ile düşer; sonsuza dek "bekliyor" kalırdı).
    // ARKA PLAN ŞERİDİ: relay 10 saniyede bir dönüyor. Ana istemci uzak-HTTP libSQL'de
    // TEK mutex kullandığı için bu turlar, kullanıcının açtığı sayfanın sorgularının
    // önüne geçiyordu. Relay'in birkaç yüz ms geç kalması kimseyi etkilemez.
    //
    // Yazıcı listesi ve eşleşen ürünler panelle ORTAK önbellekten gelir (süreç geneli kutu;
    // yazıcı ekleme/kapama ve eşleştirme yazmaları onu anında düşürür). Eskiden ikisi de her
    // tur veritabanından okunuyordu: günde 4.600 + 2.800 sorgu (Turso dökümü, 18 Kas 2026).
    const configs: Cfg[] = await getEnabledPrinterConfigs();
    if (!turGuncel(nesil)) return;
    pasifKayitlariBirak(configs);

    const urunBul = urunBulucu();

    const yazilacaklar: BekleyenYazma[] = [];
    const olcumler: DolulukOlcumu[] = [];
    await Promise.all(configs.map(async (c) => {
      let snap: SnapFields | null = null;
      try { snap = await buildSnapshot(c, urunBul); } catch { snap = null; }
      if (!turGuncel(nesil) || !snap || !yaziciAyariGuncel(c)) return;
      // BASKI BİTTİ geçişi (… → finished) → bir kez bildirim + mobil push. Önceki durum kalıcı
      // hafızadan gelir (loadNotifyState) → uygulama kapalıyken biten baskı da açılışta bildirilir;
      // 24 saatten eski hafıza kullanılmaz, o yüzden çok eski baskılar sahte bildirim üretmez.
      const prevStatus = gecisIcinOncekiDurum(gecisDurumu, c.id, snap.status);
      lastStatus.set(c.id, snap.status);
      // YALNIZ gerçek baskı bitişinde bildir: printing/paused → finished. Eski koşul
      // (≠finished → finished) offline→online dalgalanmasında da tetikleniyordu — FINISH durumu
      // yazıcıda GÜNLERCE kalır, her flap "Baskı tamamlandı"yı yeniden yakıyordu (sahada 4 mükerrer).
      if ((prevStatus === "printing" || prevStatus === "paused") && snap.status === "finished") {
        const doneKey = fileMatchKey(snap.productName || snap.currentFilename || "");
        const prevDone = lastDoneNotify.get(c.id);
        if (!(prevDone && prevDone.key === doneKey && Date.now() - prevDone.at < 30 * 60_000)) {
          lastDoneNotify.set(c.id, { key: doneKey, at: Date.now() });
          void notifyPrintComplete(c, snap).catch(() => {});
        }
      }
      // BASKI DURDU/HATA geçişi (printing → error|paused) → bildirim + push. Eskiden yalnız
      // "bitti" bildiriliyordu; hatayla duran baskı saatlerce fark edilmiyordu (filament boşa gider).
      // Aynı "bir kez bildir" ve "flap koruması" mantığı: yalnız PRINTING'den geçişte tetiklenir.
      if (prevStatus === "printing" && (snap.status === "error" || snap.status === "paused")) {
        const key = `${snap.status}:${fileMatchKey(snap.productName || snap.currentFilename || "")}`;
        const prev = lastFaultNotify.get(c.id);
        if (!(prev && prev.key === key && Date.now() - prev.at < 30 * 60_000)) {
          lastFaultNotify.set(c.id, { key, at: Date.now() });
          void notifyPrintFault(c, snap).catch(() => {});
        }
      }
      // HEARTBEAT: içerik değişmese de updatedAt en geç 30sn'de bir tazelenir. Telefon
      // "masaüstü açık mı?" tespitini updatedAt yaşından yapıyor; salt-değişince-yaz davranışı
      // boşta/duraklamış yazıcıda (değerler sabit) yanlış "Canlı değil" alarmı + kontrol/tekrar-bas
      // kilidi üretiyordu.
      const nowMs = Date.now();
      // Doluluk örneği snapshot yazılmayan turlarda da gerekli.
      olcumler.push({ printerConfigId: c.id, status: snap.status, nowMs });
      // NE yazılacağı burada kararlaştırılır, yazma turun sonunda TEK istekte yapılır
      // (bkz. anlik-durum-yazma.ts — eskiden yazıcı başına ayrı istek, günde 28.800 yazma).
      const anahtar = anlikDurumAnahtari(snap);
      const tur = yazmaKarari({
        yazilanAnahtar: lastKey.get(c.id),
        anahtar,
        sonYazma: lastWriteAt.get(c.id),
        sonTam: lastFullWriteAt.get(c.id),
        simdi: nowMs,
      });
      if (tur === "yok") return;
      yazilacaklar.push({
        printerConfigId: c.id,
        durum: snap,
        tur,
        // GÖRSELİ TEKRAR GÖNDERME: plaka görüntüsü baskı boyunca DEĞİŞMEZ; değişmediyse kısmi
        // güncellemenin gövdesine hiç girmez.
        gorselDegisti: lastImage.get(c.id) !== snap.productImage,
        anahtar,
      });
    }));

    // Diğer bir yazıcı beklenirken hızla yanıt veren cihaz kapatılmış olabilir.
    if (!turGuncel(nesil)) return;
    const guncel = new Set(configs.filter(yaziciAyariGuncel).map(c => c.id));
    // Tek turda birlikte yaz. Telefonun anlık durumunu ve komut kuyruğunu bekletme.
    if (olcumler.length) void durumOrnegiYaz(olcumler.filter(o => guncel.has(o.printerConfigId)));
    await anlikDurumlariYaz(yazilacaklar.filter(k => guncel.has(k.printerConfigId)), Date.now());

    // Durum/bildirim hafızasını kalıcılaştır (değiştiyse) → uygulama kapansa bile geçişler kaybolmaz.
    if (!turGuncel(nesil)) return;
    await saveNotifyState();

    // 2) Bekleyen komutlar artık ortak NABIZLA (3 sn) fark ediliyor — bkz. startPrinterRelay.
    // Burada yalnız emniyet: nabız bir süredir dönmüyorsa (başlamadı / takıldı) komutlar yine
    // de bu turdan işlenir; telefon komutu asla sahipsiz kalmaz.
    if (turGuncel(nesil) && Date.now() - nabizSonAt() > NABIZ_SUSTU_MS) komutlariIsle();
  } finally {
    if (tickingKutu.nesil === nesil) tickingKutu.nesil = null;
  }
}

/** Nabız bu kadar süre dönmediyse relay turu komutları kendisi yoklar. */
const NABIZ_SUSTU_MS = 30_000;

/**
 * Bekleyen telefon komutlarını işle — turdan AYRIK (beklenmez + kendi koruması). Uzun bir komut
 * (R2 indirme + 180 sn'lik yazıcıya yükleme) eskiden tur kilidini tutup snapshot/heartbeat'i
 * durduruyordu → telefon KENDİ komutu işlenirken "masaüstü kapalı" alarmı veriyordu.
 */
function komutlariIsle(temizle = true): void {
  if (commandsRunningKutu.v) return;
  commandsRunningKutu.v = true;
  void komutKuyrugu.tara(temizle)
    .catch(() => { /* Geçici veritabanı hatası. Sonraki nabız yeniden okur. */ })
    .finally(() => { commandsRunningKutu.v = false; });
}

type BekleyenYazma = YazmaKalemi & { anahtar: string };

/**
 * Turun anlık durum yazmalarını TEK istekte gönderir (tek işlem). Başarılıysa "ne yazıldı"
 * hafızası güncellenir; başarısızsa hafıza değişmez ve bir sonraki tur aynı farkı yeniden yazar.
 */
async function anlikDurumlariYaz(kalemler: BekleyenYazma[], nowMs: number): Promise<void> {
  if (kalemler.length === 0) return;
  const yazildi = (k: BekleyenYazma, tur: BekleyenYazma["tur"]) => {
    lastWriteAt.set(k.printerConfigId, nowMs);
    if (tur === "kalp") return; // yalnız damga tazelendi; içerik hafızası aynı
    lastKey.set(k.printerConfigId, k.anahtar);
    if (tur === "tam") lastFullWriteAt.set(k.printerConfigId, nowMs);
    if (tur === "tam" || k.gorselDegisti) lastImage.set(k.printerConfigId, k.durum.productImage);
  };

  const sonuc = await batchWriteDurumu(yazmaIfadeleri(kalemler, toDbDate(new Date(nowMs))), TUR_YAZMA_UST_SINIR_MS);
  if (sonuc === "ok") {
    for (const k of kalemler) yazildi(k, k.tur);
    return;
  }
  if (sonuc === "basarisiz") return; // ağ/zaman aşımı → sonraki tur yeniden dener

  // Toplu yazmanın olmadığı mod (yerel SQLite / gömülü replika): yazıcı başına eski yol.
  for (const k of kalemler) {
    try {
      const update: Partial<SnapFields> = { ...k.durum };
      if (!k.gorselDegisti) delete update.productImage;
      await remotePrisma.printerSnapshot.upsert({
        where: { printerConfigId: k.printerConfigId },
        create: { printerConfigId: k.printerConfigId, ...k.durum },
        update,
        select: { printerConfigId: true }, // yanıt kullanılmıyor; satırın tamamı geri gelmesin
      });
      yazildi(k, "tam");
    } catch { /* yazılamadıysa sonraki tick dener */ }
  }
}

const komutKuyrugu = processSingleton("relay_komutKuyrugu", () => new TelefonKomutKuyrugu({
  oku: sql => remotePrisma.$queryRawUnsafe(sql),
  yaz: (sql, ...args) => remotePrisma.$executeRawUnsafe(sql, ...args),
}, async cmd => {
  const nesil = gucNesli();
  const c = await prisma.printerConfig.findUnique({ where: { id: cmd.printerConfigId } });
  komutNesliniDogrula(nesil);
  if (!c) throw new Error("Yazıcı bulunamadı");
  if (!c.enabled) throw new Error("Yazıcı devre dışı");
  return executeCommand(c, cmd);
}));
