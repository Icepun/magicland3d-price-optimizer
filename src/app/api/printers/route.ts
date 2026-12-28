import { etiketDurumu, etiketKarari } from "@/core/printers/makara-etiketi";
import { makaraEtiketKayitlari } from "@/core/printers/makara-etiketi-izleyici";
import { NextResponse, type NextRequest } from "next/server";
import { asamaOlcer } from "@/lib/server-perf-log";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { aktarimSuruyor } from "@/core/printers/transfer-state";
import { emptyMoonrakerExtras, moonrakerAtlamaGorunumu, moonrakerThumbUrl, siradakiKomut, type MoonrakerState } from "@/core/printers/moonraker";
import { mapBambuState, bambuAtlamaGorunumu, bambuDurumMesaji, BAMBU_SPEED_LEVELS, type BambuWarning } from "@/core/printers/bambu";
import { bambuAtlamaDenetiminiHazirla } from "@/lib/bambu-parts";
import { fileMatchKey, deepFileMatchKey } from "@/core/printers/file-match";
import type { EtaSource, ProgressSource } from "@/core/printers/eta";
import { bambuKalanSure, moonrakerKalanSure } from "@/core/printers/eta-memory";
import { SPEED_PRESETS_PCT, type PrinterControlCaps } from "@/core/printers/controls";
import { katmanTahmini } from "@/core/printer-detail";
import { printJobDisplayName } from "@/lib/print-job-name";
import { vpnAcikMi } from "@/core/printers/vpn-durumu";
import { bosaltmaGorunumu } from "@/lib/filament-bosaltma-isi";
import { bitincePlani } from "@/lib/bitince-bosalt";
import { bambuMakaraGorunumu } from "@/lib/bambu-makara-isi";
import { isitmaBitisi } from "@/lib/on-isitma";
import type { BambuMakaraIsi } from "@/core/printers/bambu-makara";
import type { BitincePlani, BosaltmaGorunumu } from "@/core/printers/bosaltma-durumu";
// Canlı yoklama yerine PAYLAŞILAN önbellek: relay ile tek yoklayıcı, çevrimdışı yazıcıya üstel
// backoff + arka planda tazeleme → çevrimdışı yazıcı 5sn'lik paneli HİÇ geciktirmez.
import {
  getMoonrakerStatusCached, getBambuStatusCached, getMoonrakerMetaCached, getPrintFileMatches, dosyaEslesmeDizini,
  getModelFilesForPreview, panelDurumuGuncel, panelRaporYasiSn,
  getMoonrakerExtrasCached, getBambuSlotsCached, getMatchedProducts, getEnabledPrinterConfigs,
  panelDurumunuTazele,
} from "@/core/printers/status-cache";

export const dynamic = "force-dynamic";

/**
 * YAZICI PANELİ veri kaynağı.
 *
 * Yapılandırılmış yazıcı (PrinterConfig) VARSA → gerçek canlı durum:
 *   - Moonraker (Elegoo Neptune 4 Pro/Plus, Snapmaker U1) adaptörü ile
 *   - Bambu → şimdilik "yakında" (Faz 2)
 * Hiç yazıcı yoksa → DEMO simülasyonu (zamana dayalı, eski davranış).
 *
 * Dönen şekil her iki durumda da PanelPrinter; UI tek tip kart render eder.
 * Gerçek veride job.startedAt/endsAt, ilerleme/ETA'yı istemci tarafında akıcı
 * hesaplatmak için snapshot'tan türetilir (progress = gerçek ilerleme).
 */

export type PrinterStatus = "printing" | "finished" | "idle" | "paused" | "error";

export interface PrinterJob {
  productName: string;
  productImage: string | null;
  startedAt: string;
  endsAt: string;
  progress: number; // 0..1 — GERÇEK ilerleme (snapshot), zaman tahmini değil
  remainingSec: number; // kalan saniye (snapshot anına göre)
  layerCurrent: number | null; // gerçek güncel katman (yoksa null → gösterme)
  layerTotal: number;
  filamentType: string;
  filamentColor: string;
  // ── Faz 3 eklentileri (arayüz Tur 2'de kullanacak) ──────────────────────────────────────
  /** Kalan süre GERÇEKTEN biliniyor mu. false ise `remainingSec` yalnız yer tutucudur → "—" göster. */
  remainingKnown: boolean;
  /** İlerlemenin kaynağı: "slicer" = M73 zaman tahmini, "bytes" = dosya bayt oranı. */
  progressSource: ProgressSource;
  /** Kalan sürenin kaynağı: "printer" = yazıcının kendi değeri, "measured" = ölçülen hız. */
  etaSource: EtaSource;
  /** Basılan plakanın dilimleyici görüntüsü (gcode'a gömülü / Moonraker .thumbs). */
  plateThumbnail: string | null;
  /** Eşleşen ürünün mağaza fotoğrafı — plaka görüntüsü varsa artık ikinci sırada. */
  storeImage: string | null;
  /** Dilimleyicinin bildirdiği toplam filament (gram) — YALNIZ GÖSTERİM. */
  filamentGrams: number | null;
  /** Bu baskıda kullanılan slot/kafa indeksleri. */
  activeSlots: number[];
  /** Canlı aşama verisi (MADDE 7) — katman çevirisi için ham alanlar. */
  live: {
    filePosition: number | null;
    fileSize: number | null;
    zHeight: number | null;
    nozzleX: number | null;
    nozzleY: number | null;
  };
}

/** Panelde gösterilecek uyarı (Bambu HMS / Moonraker mesajı). */
export interface PanelWarning {
  code: string | null;
  level: "fatal" | "serious" | "common" | "info";
  text: string;
}

export interface PanelPrinter {
  id: string;
  name: string;
  brand: string;
  model: string;
  accent: string;
  type: "moonraker" | "bambu" | "sim";
  status: PrinterStatus;
  online: boolean;
  note: string | null;
  /** pending, cihazdan henüz geçerli durum alınamadığını gösterir. */
  connection: "ok" | "pending" | "offline" | "unconfigured" | "unsupported";
  /** Hata/duraklatma NEDENİ (Moonraker print_stats.message / Bambu hata kodu) — kartta gösterilir.
      Mobil snapshot'ta zaten vardı; masaüstü paneli bunu düşürüyordu. */
  statusMessage: string | null;
  /** Baskı sırasındaki uyarılar (Bambu HMS) — eskiden panele hiç düşmüyordu. */
  warnings: PanelWarning[];
  /** Cihazın son durum raporundan bu yana geçen süre (sn). */
  raporYasiSn?: number | null;
  /** Çalışan baskının ham gcode dosya adı (eşleştirme + kontrol için — KİMLİK, temizlenmez). */
  currentFilename: string | null;
  matchedProductId: string | null;
  /** `nozzles` YALNIZ çok kafalı yazıcıda (U1) dolu gelir; tek kafalıda yok. */
  temps: { nozzle: number; nozzleTarget: number; bed: number; bedTarget: number; nozzles?: { index: number; temp: number; target: number; active: boolean }[] };
  /** Yazıcının desteklediği kontroller — düğmeler buna göre çizilir. */
  caps: PrinterControlCaps;
  /** Hız durumu ve izin verilen kademeler (SUNUCUDA zorlanır). */
  speed: {
    percent: number | null;
    presets: readonly number[];
    /** Bambu'da yüzde yerine profil: 1 sessiz … 4 çok hızlı. */
    levels: readonly { level: number; label: string; pct: number }[] | null;
    level: number | null;
  };
  light: { supported: boolean; readable: boolean; on: boolean | null };
  /** Mantıksal takım → fiziksel kafa (U1 extruder_map_table). Yoksa kimlik varsayılır. */
  toolMap?: number[];
  /**
   * Parça iptali (exclude_object) durumu — YALNIZ dilimleyici nesneleri işaretlemişse gelir.
   * Alan yoksa arayüz "Parça seç" düğmesini hiç çizmez.
   */
  parts?: { current: string | null; excluded: string[]; count: number; pending?: string[]; failed?: string[]; unconfirmed?: string[]; jobKey?: string };
  /** Ayarlı "şu katmanda duraklat" değeri (yoksa null). */
  pauseAtLayer: number | null;
  /** Spagetti / kirli tabla gözetimi (yalnız destekleyen yazıcıda). */
  defectWatch: { supported: boolean; enabled: boolean; spaghetti: boolean; cleanBed: boolean } | null;
  /** Yüklü filamentler — renk + tip + doluluk (MADDE 12). */
  /** Yazıcının elindeki işi bitirince uygulayacağı komut. */
  siradaKomut?: "pause" | "resume" | "cancel";
  /** Süren ya da az önce biten filament boşaltma (yalnız U1). */
  bosaltma?: BosaltmaGorunumu;
  /** Bambu: süren ya da az önce biten boşalt/yükle işi. */
  makaraIsi?: BambuMakaraIsi;
  /** Bambu: kafada filament duruyor mu. */
  kafadaFilament?: boolean | null;
  /** Bambu: kafadaki filamentin makarası (dış makara/bilinmiyor → null). */
  kafadakiMakara?: number | null;
  /** Bambu: ekranda kapatılabilir hata var. */
  hataTemizlenir?: boolean;
  /** Elle ısıtma ne zaman kendiliğinden kapanacak (epoch ms). */
  isitmaBitis?: number | null;
  /** Baskı bitince boşaltılacak kafalar (yalnız U1). */
  bitince?: BitincePlani;
  slots: { slot: number; color: string; type: string; empty: boolean; etiket?: { uid: string; durum: "tanimli" | "yeni" } }[];
  job: PrinterJob | null;
}

// Tüm kartlar aynı anda başlar. Her aşamaya ayrı ayrı süre eklenmez.
const PANEL_BUTCE_MS = 800;

// Kimlik renkleri Magicland paletinden — turuncu YOK (Trendyol'a ayrıldı, 23 Kas 2026).

const ACCENTS = [
  "#34D399",
  "#FB7185",
  "#A78BFA",
  "#4F8CFF",
  "#E879F9",
  "#22D3EE",
];

/**
 * MADDE 13 — kartta gösterilecek ad. Ham dosya adı dilimleyici artıklarıyla dolu
 * ("EN4Plus 0.4 PS5+Dummy+Controller+Display Generic PLA 0.2 3h36m-65b2a0d971"); kullanıcı
 * ürünün adını görmeli. Kimlik (eşleştirme anahtarı) HAM addan üretilmeye devam eder.
 */
/** Bambu kartının parça durumu — atlama denetiminin dosya okuması da buradan tetiklenir (beklemez). */
function bambuParcaDurumu(printerId: string, host: string, accessCode: string, serial: string): NonNullable<PanelPrinter["parts"]> {
  bambuAtlamaDenetiminiHazirla(printerId, host, accessCode, serial);
  const g = bambuAtlamaGorunumu(host, accessCode, serial);
  return {
    current: null,
    excluded: g.atlanan.map(String),
    pending: g.bekleyen.map(String),
    failed: g.atlanmayan.map(String),
    count: 0,
  };
}

function cleanFilename(fn: string): string {
  return printJobDisplayName(fn) || fn;
}

/** Simülasyon/gerçek fark etmeksizin her kartın taşıdığı kontrol alanları — varsayılan: hiçbiri. */
const NO_CAPS_PANEL: PrinterControlCaps = {
  pauseResume: false, speed: false, light: false, lightReadable: false,
  pauseAtLayer: false, filamentChange: false, defectDetection: false,
};

function emptyJobExtras(): Pick<
  PrinterJob,
  "remainingKnown" | "progressSource" | "etaSource" | "plateThumbnail" | "storeImage" |
  "filamentGrams" | "activeSlots" | "live"
> {
  return {
    remainingKnown: false,
    progressSource: "none",
    etaSource: "unknown",
    plateThumbnail: null,
    storeImage: null,
    filamentGrams: null,
    activeSlots: [],
    live: { filePosition: null, fileSize: null, zHeight: null, nozzleX: null, nozzleY: null },
  };
}

// fileMatchKey artık paylaşılan modülde (@/core/printers/file-match) — relay ile AYNI normalize.

function mapState(state: MoonrakerState): PrinterStatus {
  switch (state) {
    case "printing": return "printing";
    case "paused": return "paused";
    case "complete": return "finished";
    case "error": return "error";
    default: return "idle"; // standby, cancelled
  }
}

// ─────────────────────────── DEMO SİMÜLASYONU (config yokken) ───────────────────────────

const FALLBACK_PRODUCTS = [
  "Ejderha Figürü", "Kablo Düzenleyici", "Telefon Standı", "Geometrik Vazo",
  "Sukulent Saksısı", "Robot Figürü", "Kalemlik Organizer", "Gamepad Standı",
  "Kupa Altlığı", "Anahtarlık Seti",
];

const FILAMENTS: { type: string; color: string }[] = [
  { type: "PLA", color: "#e23b3b" },
  { type: "PLA", color: "#2b6cf0" },
  { type: "PETG", color: "#15c47e" },
  { type: "PLA", color: "#f5b400" },
  { type: "PLA", color: "#9b5de5" },
  { type: "PETG", color: "#ef7d3a" },
];

interface SimCfg {
  id: string; name: string; brand: string; model: string; accent: string;
  printSec: number; finishedSec: number; idleSec: number; phaseSec: number; layerTotal: number; seed: number;
}

const SIM_PRINTERS: SimCfg[] = [
  { id: "bambu-a1", name: "Bambu Lab A1", brand: "bambu", model: "A1 Combo", accent: ACCENTS[0], printSec: 360, finishedSec: 22, idleSec: 70, phaseSec: 18, layerTotal: 412, seed: 1 },
  { id: "neptune-pro", name: "Elegoo Neptune 4 Pro", brand: "elegoo", model: "Neptune 4 Pro", accent: ACCENTS[1], printSec: 540, finishedSec: 22, idleSec: 70, phaseSec: 250, layerTotal: 738, seed: 2 },
  { id: "neptune-plus", name: "Elegoo Neptune 4 Plus", brand: "elegoo", model: "Neptune 4 Plus", accent: ACCENTS[2], printSec: 480, finishedSec: 22, idleSec: 70, phaseSec: 430, layerTotal: 905, seed: 3 },
  { id: "snapmaker-u1", name: "Snapmaker U1", brand: "snapmaker", model: "U1", accent: ACCENTS[3], printSec: 420, finishedSec: 22, idleSec: 70, phaseSec: 120, layerTotal: 560, seed: 4 },
];

async function loadProductPool(): Promise<{ name: string; image: string | null }[]> {
  try {
    const products = await prisma.product.findMany({
      where: { imageUrl: { not: null }, hidden: false },
      select: { name: true, imageUrl: true },
      take: 30,
      orderBy: { updatedAt: "desc" },
    });
    const withImg = products
      .filter((p) => p.imageUrl)
      .map((p) => ({ name: p.name, image: p.imageUrl as string }));
    if (withImg.length >= 4) return withImg;
  } catch {
    /* DB yoksa placeholder */
  }
  return FALLBACK_PRODUCTS.map((name) => ({ name, image: null }));
}

function simTemps(filamentType: string, phase: "hot" | "cooling" | "ambient") {
  const isPetg = filamentType === "PETG";
  const nozzleTarget = isPetg ? 240 : 210;
  const bedTarget = isPetg ? 80 : 60;
  if (phase === "hot") return { nozzle: nozzleTarget - 2, nozzleTarget, bed: bedTarget - 1, bedTarget };
  if (phase === "cooling") return { nozzle: Math.round(nozzleTarget * 0.7), nozzleTarget: 0, bed: Math.round(bedTarget * 0.7), bedTarget: 0 };
  return { nozzle: 28, nozzleTarget: 0, bed: 24, bedTarget: 0 };
}

function buildSim(pool: { name: string; image: string | null }[]): PanelPrinter[] {
  const nowSec = Math.floor(Date.now() / 1000);
  return SIM_PRINTERS.map((c) => {
    const cycle = c.printSec + c.finishedSec + c.idleSec;
    const rel = (((nowSec - c.phaseSec) % cycle) + cycle) % cycle;
    const cycleIndex = Math.floor((nowSec - c.phaseSec) / cycle);
    const product = pool[Math.abs(cycleIndex * 3 + c.seed) % pool.length];
    const filament = FILAMENTS[Math.abs(cycleIndex + c.seed) % FILAMENTS.length];
    const startMs = (nowSec - rel) * 1000;
    const endMs = startMs + c.printSec * 1000;

    const common = {
      id: c.id, name: c.name, brand: c.brand, model: c.model, accent: c.accent,
      type: "sim" as const, online: true, note: null, connection: "ok" as const,
      statusMessage: null, warnings: [], currentFilename: null, matchedProductId: null,
      caps: NO_CAPS_PANEL,
      speed: { percent: null, presets: SPEED_PRESETS_PCT, levels: null, level: null },
      light: { supported: false, readable: false, on: null },
      pauseAtLayer: null, defectWatch: null, slots: [],
    };

    if (rel < c.printSec) {
      return {
        ...common, status: "printing" as const, temps: simTemps(filament.type, "hot"),
        job: { ...emptyJobExtras(), remainingKnown: true, productName: product.name, productImage: product.image, storeImage: product.image, startedAt: new Date(startMs).toISOString(), endsAt: new Date(endMs).toISOString(), progress: Math.min(1, Math.max(0, rel / c.printSec)), remainingSec: Math.max(0, c.printSec - rel), layerCurrent: Math.round((rel / c.printSec) * c.layerTotal), layerTotal: c.layerTotal, filamentType: filament.type, filamentColor: filament.color },
      };
    }
    if (rel < c.printSec + c.finishedSec) {
      return {
        ...common, status: "finished" as const, temps: simTemps(filament.type, "cooling"),
        job: { ...emptyJobExtras(), remainingKnown: true, productName: product.name, productImage: product.image, storeImage: product.image, startedAt: new Date(startMs).toISOString(), endsAt: new Date(endMs).toISOString(), progress: 1, remainingSec: 0, layerCurrent: c.layerTotal, layerTotal: c.layerTotal, filamentType: filament.type, filamentColor: filament.color },
      };
    }
    return { ...common, status: "idle" as const, temps: simTemps(filament.type, "ambient"), job: null };
  });
}

// ─────────────────────────────────── GET ───────────────────────────────────

export async function GET(req: NextRequest) {
  /**
   * AŞAMA ÖLÇER — 128 saniyeyi yakalamak için.
   *
   * 20 Ağu 2026: açılıştan sonraki İLK istek 128 sn sürdü, ikincisi 11 ms. Sıradaki bütün
   * adaylar ölçümle elendi (modül yükleme, yazıcı I/O, şema göçü, veritabanı zaman aşımı),
   * yani süre bilinmeyen bir bekleme noktasında geçiyor. Yalnız 3 saniyeyi aşan istekler
   * `perf.log`'a yazılır — normal turlar (6-32 ms) hiçbir iz bırakmaz.
   */
  const olcer = asamaOlcer("GET /api/printers");
  await ensureRuntimeSchema();
  olcer.damga("sema");

  const configs = await getEnabledPrinterConfigs();
  olcer.damga("configs");
  const fresh = req.nextUrl.searchParams.get("fresh") === "1";
  if (fresh) {
    for (const c of configs) {
      if (c.type === "bambu" || c.type === "moonraker") panelDurumunuTazele(c);
    }
    olcer.damga("fresh-bump");
  }

  // Hiç yazıcı yapılandırılmamış → DEMO
  if (configs.length === 0) {
    const pool = await loadProductPool();
    return NextResponse.json({ printers: buildSim(pool), simulated: true, configured: false });
  }

  const son = Date.now() + PANEL_BUTCE_MS;
  let refreshing = false;
  // Geciken sorgu paylaşılan önbelleği doldurmaya devam eder. Süre dolduğunda
  // okuma için yeni bir cihaz isteği veya arka planda kart üretimi başlatılmaz.
  function bekle<T>(soz: Promise<T>, yedek: T, zorunlu = false): Promise<T> {
    const kalan = son - Date.now();
    if (kalan <= 0) {
      refreshing = true;
      void soz.catch(() => {});
      return Promise.resolve(yedek);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { refreshing = true; resolve(yedek); }, kalan);
      soz.then(
        v => { clearTimeout(timer); resolve(v); },
        e => { clearTimeout(timer); if (zorunlu) reject(e); else resolve(yedek); },
      );
    });
  }

  // İlk iş görüldüğünde tek kez başlat. Boş kartlar için üç veritabanı
  // sorgusu gerekmiyor. Yazıcıların yan bilgileriyle aynı anda ilerler.
  async function urunleriOku() {
    const [matches, modelFileMap, productMap] = await Promise.all([
      bekle(getPrintFileMatches(), []),
      bekle(getModelFilesForPreview(), { dosyaya: new Map(), urune: new Map() }),
      bekle<Awaited<ReturnType<typeof getMatchedProducts>>>(getMatchedProducts(), new Map()),
    ]);
    const matchMap = dosyaEslesmeDizini(matches);
    return { matchMap, modelFileMap, productMap };
  }
  let ortakUrunler: ReturnType<typeof urunleriOku> | undefined;
  const urunler = () => ortakUrunler ??= urunleriOku();

  /** Beklenmedik hata alan yazıcı için güvenli kart — diğer kartlar etkilenmesin. */
  function cevrimdisiKart(c: (typeof configs)[number], accent: string): PanelPrinter {
    return {
      id: c.id, name: c.name, brand: c.brand, model: c.model || "",
      accent, type: (c.type === "bambu" ? "bambu" : "moonraker"),
      status: "idle", online: false, note: null, connection: "offline",
      statusMessage: null, warnings: [],
      currentFilename: null, matchedProductId: null,
      temps: { nozzle: 0, nozzleTarget: 0, bed: 0, bedTarget: 0 },
      caps: NO_CAPS_PANEL,
      speed: { percent: null, presets: SPEED_PRESETS_PCT, levels: null, level: null },
      light: { supported: false, readable: false, on: null },
      pauseAtLayer: null, defectWatch: null, slots: [], job: null,
    };
  }

  const printers: PanelPrinter[] = await Promise.all(
    configs.map(async (c, i): Promise<PanelPrinter> => {
      /**
       * HER YAZICI KENDİ BAŞINA. `Promise.all` içinde tek bir istisna TÜM kartları
       * düşürüyordu: bir yazıcı beklenmedik bir yanıt verdiğinde panel dördünü birden
       * kaybediyor, kullanıcı "hepsi koptu" görüyordu. Artık hata veren yazıcı çevrimdışı
       * kartına düşer, diğerleri etkilenmez.
       */
      try {
        return await tekYazici(c, i);
      } catch {
        return cevrimdisiKart(c, c.accent || ACCENTS[i % ACCENTS.length]);
      }
    })
  );

  async function tekYazici(c: (typeof configs)[number], i: number): Promise<PanelPrinter> {
    {
      const accent = c.accent || ACCENTS[i % ACCENTS.length];
      const base = cevrimdisiKart(c, accent);
      const bekliyor: PanelPrinter = { ...base, connection: "pending", raporYasiSn: panelRaporYasiSn(c) };

      if (c.type === "bambu") {
        // MADDE 14: "kurulumu tamamlanmamış" ≠ "bağlantı yok". Kullanıcı ilkinde ayar yapmalı,
        // ikincisinde yazıcıyı açmalı — kart bunları ayrı göstermeli.
        if (!c.accessCode || !c.serial) {
          return { ...base, connection: "unconfigured", note: "Yazıcı ayarlarında erişim kodunu ve seri numarasını gir." };
        }
        const bs = await bekle(getBambuStatusCached(c.host, c.accessCode, c.serial), null, true);
        if (!bs || !panelDurumuGuncel(c, bs)) return bekliyor;
        if (!bs.online) {
          return { ...base, connection: "offline", note: `Yazıcıya ulaşılamadı — ${c.host}` };
        }
        if (!bs.gcodeState) return bekliyor;
        const bStatus = mapBambuState(bs.gcodeState);
        const bHasJob = !!bs.filename && (bStatus === "printing" || bStatus === "paused" || bStatus === "finished");
        const [slots, bilgiler] = await Promise.all([
          bekle(getBambuSlotsCached(c.host, c.accessCode, c.serial), []),
          bHasJob ? urunler() : null,
        ]);
        if (!panelDurumuGuncel(c, bs)) return bekliyor;
        const nowMs = Date.now();
        let bJob: PrinterJob | null = null;
        let bMatchedId: string | null = null;
        if (bilgiler && bs.filename) {
          const { matchMap, productMap, modelFileMap } = bilgiler;
          const { picked, eta } = bambuKalanSure(c.id, bs, bStatus, nowMs);
          const remaining = eta.remainingSec ?? 0;
          const endMs = nowMs + remaining * 1000;
          // Geçen süre bilinmiyorsa BAŞLANGIÇ "şimdi"dir. `endMs` yazmak başlangıcı GELECEĞE
          // taşıyordu (hazırlık aşamasındaki A1'de: başlangıç = şimdi + 90dk) ve panel baskı
          // boyunca 0 geçen süre gösteriyordu.
          const startMs = bs.startedAtMs ?? (eta.elapsedSec != null ? nowMs - eta.elapsedSec * 1000 : nowMs);
          bMatchedId = matchMap.get(`${c.id}::${fileMatchKey(bs.filename)}`) ?? null;
          const matched = bMatchedId ? productMap.get(bMatchedId) : undefined;
          const activeSlots = bs.activeTray != null ? [bs.activeTray] : [];
          const activeSlot = bs.activeTray != null ? slots.find((s) => s.slot === bs.activeTray) : undefined;
          /**
           * PLAN D — model görseli slicer'ın kendi render'ı.
           * Bambu 3MF yazıyor ve önizleme zip'in İÇİNDE; yazıcıdan alınamıyor. Eşleşen ürünün
           * bu yazıcıya ait dosyasından çıkarılır (uzun önbellekli ayrı uç — JSON'a gömülmez).
           */
          /**
           * DOĞRU PARÇA. Bir üründe aynı yazıcıya ait birden çok dosya olabiliyor; ürüne göre
           * seçmek çok parçalı üründe hep aynı resmi gösteriyordu. Önce BASILAN dosya adıyla
           * eşleştir; ürüne göre geri düşüş yalnız tek dosyalı üründe geçerli.
           */
          const bModelId =
            modelFileMap.dosyaya.get(`${c.id}::${fileMatchKey(bs.filename)}`) ??
            modelFileMap.dosyaya.get(`${c.id}::${deepFileMatchKey(bs.filename)}`) ??
            (bMatchedId ? modelFileMap.urune.get(`${bMatchedId}|${c.id}`) : undefined) ??
            null;
          const bPlateUrl = bModelId ? `/api/models/${bModelId}/slicer-preview` : null;
          bJob = {
            ...emptyJobExtras(),
            productName: matched?.name || cleanFilename(bs.filename),
            productImage: bPlateUrl || matched?.imageUrl || null,
            plateThumbnail: bPlateUrl,
            storeImage: matched?.imageUrl ?? null,
            startedAt: new Date(startMs).toISOString(),
            endsAt: new Date(endMs).toISOString(),
            progress: picked.progress,
            remainingSec: remaining,
            remainingKnown: eta.remainingSec != null,
            progressSource: picked.source,
            etaSource: eta.source,
            layerCurrent: bs.layerNum,
            layerTotal: bs.totalLayerNum ?? 0,
            // Gerçek AMS verisi okunmuyorsa UYDURMA "PLA" gösterme — boş bırak, UI çipi gizler.
            filamentType: activeSlot?.type ?? "",
            filamentColor: activeSlot && !activeSlot.empty ? activeSlot.color : "",
            activeSlots,
          };
        }
        return {
          ...base,
          online: true,
          connection: "ok",
          status: bStatus,
          // Hata/duraklatma nedeni ve uyarılar kartta görünsün (mobilde vardı, masaüstünde yoktu).
          statusMessage: bambuDurumMesaji(bStatus, bs),
          // Bağlantı açık ama yazıcı susmuşsa kart "bilgi X sn önce" der (yüzde donmuş olabilir).
          raporYasiSn: panelRaporYasiSn(c),
          warnings: bs.warnings.map((w: BambuWarning) => ({ code: w.code, level: w.level, text: w.text })),
          currentFilename: bs.filename,
          matchedProductId: bMatchedId,
          temps: { nozzle: bs.nozzle, nozzleTarget: bs.nozzleTarget, bed: bs.bed, bedTarget: bs.bedTarget },
          caps: {
            pauseResume: true, speed: true, light: bs.isik != null, lightReadable: bs.isik != null,
            pauseAtLayer: false, filamentChange: false, defectDetection: false,
          },
          light: { supported: bs.isik != null, readable: bs.isik != null, on: bs.isik ?? null },
          makaraIsi: bambuMakaraGorunumu(c.id),
          kafadaFilament: bs.kafadaFilament ?? null,
          kafadakiMakara: bs.activeTray,
          hataTemizlenir: !!bs.printError,
          isitmaBitis: isitmaBitisi(c.id),
          speed: {
            percent: BAMBU_SPEED_LEVELS.find((l) => l.level === bs.speedLevel)?.pct ?? null,
            presets: SPEED_PRESETS_PCT,
            levels: BAMBU_SPEED_LEVELS,
            level: bs.speedLevel,
          },
          slots,
          // Parça atlama: baskı sürerken düğme açık; parçalar dosyadan diyalog açılınca okunur
          // (5 sn'lik yoklamaya dosya okuma bindirilmez). Atlananlar rapordaki `s_obj`'dan;
          // devam edince atlanacaklar ve yazıcının atlamadıkları ayrı (bkz. bambu-atlama.ts).
          parts: bStatus === "printing" || bStatus === "paused"
            ? { ...bambuParcaDurumu(c.id, c.host, c.accessCode, c.serial), jobKey: bs.jobKey } : undefined,
          job: bJob,
        };
      }

      if (c.type !== "moonraker") {
        return { ...base, connection: "unsupported", note: "Bu yazıcı uygulamadan yönetilemiyor." };
      }
      if (!c.host) {
        return { ...base, connection: "unconfigured", note: "Kurulum tamamlanmadı — yazıcının IP adresi gerekiyor." };
      }

      if (aktarimSuruyor(c.host)) return { ...bekliyor, note: "Dosya aktarımı bitince durum otomatik güncellenecek." };
      const st = await bekle(getMoonrakerStatusCached(c.host, c.port), null, true);
      if (!st || st.stateMissing || !panelDurumuGuncel(c, st)) return bekliyor;
      if (!st.online) {
        return { ...base, connection: "offline", note: `Yazıcıya ulaşılamadı — ${c.host}` };
      }

      const status = mapState(st.state);
      const hasJob = !!st.filename && (st.state === "printing" || st.state === "paused" || st.state === "complete");
      // Zayıf kartlara iki ağır LAN isteği bindirme. Meta taraması ancak
      // yan bilgiler bütçeyi tüketmediyse başlar. Bulut okumaları eşzamanlıdır.
      const yaziciBilgileri = async () => {
        const extras = await bekle(getMoonrakerExtrasCached(c.host, c.port), emptyMoonrakerExtras());
        const meta = hasJob && st.filename && Date.now() < son && panelDurumuGuncel(c, st)
          ? await bekle(getMoonrakerMetaCached(c.host, c.port, st.filename), null) : null;
        return { extras, meta };
      };
      const [{ extras, meta }, bilgiler, etiketKayitlari] = await Promise.all([
        yaziciBilgileri(),
        hasJob ? urunler() : null,
        st.etiketler?.length ? bekle(makaraEtiketKayitlari(), {}) : null,
      ]);
      if (!panelDurumuGuncel(c, st)) return bekliyor;
      const kanalEtiketi = (slot: number) => {
        const e = st.etiketler?.find((x) => x.kanal === slot);
        const durum = e ? etiketDurumu(etiketKarari(e, etiketKayitlari?.[e.uid])) : null;
        return e && durum ? { uid: e.uid, durum } : undefined;
      };
      let job: PrinterJob | null = null;
      let matchedId: string | null = null;

      if (bilgiler && st.filename) {
        const { matchMap, productMap, modelFileMap } = bilgiler;
        const nowMs = Date.now();
        const eta = moonrakerKalanSure(c.id, st, meta?.estimatedTimeSec ?? null);
        const remainingSec = eta.remainingSec ?? 0;
        const startMs = nowMs - st.printDurationSec * 1000;
        const endMs = nowMs + remainingSec * 1000;

        // Güncel katman: Klipper info.current_layer (slicer yazıyorsa) → yoksa
        // Z yüksekliğinden tahmin (Fluidd gibi): floor((z - ilk_katman) / katman_yük.) + 1.
        // Hesap `@/core/printer-detail`te: telefona giden katman AYNI sayı olsun.
        const totalLayer = st.totalLayer ?? meta?.totalLayer ?? 0;
        const layerCurrent = katmanTahmini({
          current: st.currentLayer,
          zHeight: st.zHeight,
          layerHeight: meta?.layerHeight,
          firstLayerHeight: meta?.firstLayerHeight,
          total: totalLayer,
        });

        matchedId = matchMap.get(`${c.id}::${fileMatchKey(st.filename)}`) ?? null;
        const matched = matchedId ? productMap.get(matchedId) : undefined;
        // MADDE 3: BASILAN PLAKANIN görüntüsü mağaza fotoğrafını YENER — kullanıcı tablada ne
        // olduğunu görmeli. Moonraker'ın ürettiği .thumbs varsa o, yoksa gcode'a gömülü blok.
        // Gcode'a gömülü blok 800×800 olabiliyor (~130 KB) — 5sn'de bir JSON'a gömmek yerine
        // küçük bir URL veriyoruz; görsel ayrı, uzun önbellekli uçtan gelir.
        /**
         * PLAN D sırası: (1) yazıcının ürettiği .thumbs, (2) gcode'a gömülü blok,
         * (3) KENDİ kütüphanemizdeki dosyadan çıkarılan slicer render'ı.
         * Üçüncüsü olmadan görsel üretmeyen kurulumlarda (ölçüldü: Snapmaker U1) kart
         * görselsiz kalıyordu.
         */
        const kutuphaneModelId =
          modelFileMap.dosyaya.get(`${c.id}::${fileMatchKey(st.filename)}`) ??
          modelFileMap.dosyaya.get(`${c.id}::${deepFileMatchKey(st.filename)}`) ??
          (matchedId ? modelFileMap.urune.get(`${matchedId}|${c.id}`) : undefined) ??
          null;
        const plateThumb = meta?.thumbnailRelPath
          ? moonrakerThumbUrl(c.host, c.port, st.filename, meta.thumbnailRelPath)
          : meta?.thumbnailDataUrl
            ? `/api/printers/${c.id}/plate-thumbnail?f=${encodeURIComponent(st.filename)}`
            : kutuphaneModelId
              ? `/api/models/${kutuphaneModelId}/slicer-preview`
              : null;
        // MADDE 12: baskıda kullanılan slot(lar)ın rengi. Tek kafalı yazıcıda dilimleyicinin
        // yazdığı renk kullanılır (yazıcıda slot kavramı yok).
        const activeSlots = extras.activeSlots;
        const activeSlot = activeSlots.length ? extras.slots.find((s) => s.slot === activeSlots[0]) : undefined;
        const filamentColor =
          (activeSlot && !activeSlot.empty ? activeSlot.color : null) ??
          meta?.filamentColours[0] ??
          "";
        job = {
          ...emptyJobExtras(),
          productName: matched?.name || cleanFilename(st.filename),
          productImage: plateThumb || matched?.imageUrl || null,
          plateThumbnail: plateThumb,
          storeImage: matched?.imageUrl ?? null,
          startedAt: new Date(startMs).toISOString(),
          endsAt: new Date(endMs).toISOString(),
          progress: st.progress,
          remainingSec,
          remainingKnown: eta.remainingSec != null,
          progressSource: st.progressSource,
          etaSource: eta.source,
          layerCurrent,
          layerTotal: totalLayer,
          // Bilinmiyorsa boş — UI uydurma "PLA" çipi göstermesin.
          filamentType: meta?.filamentType || activeSlot?.type || "",
          filamentColor,
          filamentGrams: meta?.filamentGrams ?? null,
          activeSlots,
          live: {
            filePosition: st.filePosition,
            fileSize: st.fileSize,
            zHeight: st.zHeight,
            nozzleX: st.posX,
            nozzleY: st.posY,
          },
        };
      }

      const atlama = moonrakerAtlamaGorunumu(c.host, c.port, st);
      return {
        ...base,
        online: true,
        connection: "ok",
        raporYasiSn: panelRaporYasiSn(c),
        status,
        bosaltma: bosaltmaGorunumu(c.id),
        bitince: bitincePlani(c.id),
        isitmaBitis: isitmaBitisi(c.id),
        siradaKomut: siradakiKomut(c.host),
        // Duraklatma/hata NEDENİ (örn. "Filament runout") kartta görünsün.
        statusMessage: status === "error" || status === "paused" ? st.message : null,
        // MADDE 14 + 22: duraklatma nedeni ve firmware uyarıları (spagetti / kirli tabla dahil)
        // panele düşer — eskiden yalnız telefona gidiyordu.
        warnings: [
          ...(atlama.failed.length ? [{ code: null, level: "serious" as const, text: "Parça iptali uygulanmadı. Yazıcı parçayı basmaya devam edebilir." }] : []),
          ...(atlama.unconfirmed.length ? [{ code: null, level: "common" as const, text: "Parça iptali doğrulanamadı. Yazıcıyı kontrol et." }] : []),
          ...((status === "error" || status === "paused") && st.message
            ? [{ code: null, level: status === "error" ? ("serious" as const) : ("common" as const), text: st.message }]
            : []),
          ...extras.alerts
            .filter((a) => a.text !== st.message)
            .map((a) => ({ code: a.code, level: "common" as const, text: a.text })),
        ],
        currentFilename: st.filename,
        matchedProductId: matchedId,
        temps: {
          nozzle: st.nozzle, nozzleTarget: st.nozzleTarget, bed: st.bed, bedTarget: st.bedTarget,
          // Tek kafalıda ek bilgi yok — diziyi boş bırakıp arayüzü kalabalıklaştırmayalım.
          nozzles: st.nozzles.length > 1 ? st.nozzles : undefined,
        },
        caps: {
          pauseResume: true,
          speed: extras.caps.speed,
          light: extras.caps.lightKind !== "none",
          lightReadable: extras.light.readable,
          pauseAtLayer: extras.caps.pauseAtLayer,
          filamentChange: extras.caps.filamentChange,
          defectDetection: extras.caps.defectDetection,
        },
        speed: { percent: st.speedPercent, presets: SPEED_PRESETS_PCT, levels: null, level: null },
        light: extras.light,
        pauseAtLayer: extras.pauseAtLayer,
        defectWatch: extras.defectWatch.supported ? extras.defectWatch : null,
        slots: extras.slots.map((s) => {
          const etiket = kanalEtiketi(s.slot);
          return etiket ? { ...s, etiket } : s;
        }),
        // Boşsa GÖNDERME — arayüz eşleme yokken kimliğe düşer (tek kafalı yazıcılar).
        toolMap: extras.toolMap.length ? extras.toolMap : undefined,
        // Nesne tanımlı değilse alan HİÇ gönderilmez → arayüz düğmeyi çizmez.
        parts: st.currentObject || st.excludedObjects.length || atlama.pending.length || atlama.failed.length || atlama.unconfirmed.length
          ? { current: st.currentObject, excluded: st.excludedObjects, count: 0, jobKey: st.jobKey, ...atlama }
          : undefined,
        job,
      };
    }
  }

  olcer.damga("yazicilar");
  olcer.bitir(`yazici=${configs.length} fresh=${fresh ? 1 : 0}`);
  // Hepsi birden ulaşılamazsa ve VPN açıksa neden odur; tek tek yazıcı aratma.
  const vpnEngeli = printers.length > 0 && printers.every((p) => p.connection === "offline") && vpnAcikMi();
  return NextResponse.json({ printers, simulated: false, configured: true, refreshing, vpnEngeli });
}
