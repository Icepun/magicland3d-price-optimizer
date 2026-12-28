/**
 * YAZICI AYRINTISI — masaüstü aktarıcısının `PrinterSnapshot.detail` kolonuna yazdığı, telefonun
 * yazıcı ekranında okuduğu JSON.
 *
 * NEDEN VAR: telefon yazıcıya doğrudan ulaşamıyor (LAN), gördüğü her şey aktarıcının yazdığı
 * satır. Satırda yalnız durum/yüzde/sıcaklık vardı; masaüstü kartındaki katman, başlangıç saati,
 * kafalar, yüklü filamentler ve uyarılar telefona hiç gitmiyordu.
 *
 * NEDEN TEK KOLON JSON: telefon bu alanları yalnız GÖSTERİYOR (sıralama/filtre yok). Her alan
 * için ayrı kolon, her eklemede şema sürümü + iki cihazda göç demek. JSON'a alan eklemek eski
 * telefonu bozmaz (tanımadığını yok sayar); eski masaüstü alanı hiç yazmaz (telefon "—" gösterir).
 *
 * ⚠️ PAYLAŞILIYOR: `npm run sync-core` ile telefona kopyalanır — yalnız saf TS, node API yok.
 */

export interface YaziciKafasi {
  /** 0 tabanlı kafa indeksi (T0 = 0). */
  index: number;
  temp: number;
  target: number;
  /** Baskıyı şu an bu kafa mı yapıyor. */
  active: boolean;
}

export interface YaziciSlotu {
  slot: number;
  /** "#RRGGBB" — bilinmiyorsa boş. */
  color: string;
  type: string;
  empty: boolean;
  /** Bu baskıda kullanılan slot mu. */
  active: boolean;
}

export type UyariSeviyesi = "fatal" | "serious" | "common" | "info";

export interface YaziciUyarisi {
  /** Üreticinin kodu (Bambu HMS "0700-8001-…") — destek aramasında işe yarar. */
  code: string | null;
  level: UyariSeviyesi;
  text: string;
}

/** Telefondaki 3B izleyicinin paketi — masaüstü R2'ye koyar (core/printers/viz-relay.ts). */
export interface YaziciViz {
  /** İmzalı okuma adresi (~24 sa geçerli, masaüstü yarı ömürde tazeler). */
  url: string;
  /** İçerik anahtarı — adres tazelense de paket aynıysa yeniden indirilmesin. */
  key: string;
}

/**
 * Tabladaki parça — telefondan "bozulan parçayı iptal et" için.
 * `ad` yazıcıya giden addır (Klipper nesne adı / Bambu identify_id) ve EKRANDA GÖSTERİLMEZ;
 * kullanıcı `no` görür. Numara masaüstü seçicisiyle AYNI kuralla verilir (ön→arka, sol→sağ),
 * masaüstünde hesaplanıp yazılır → iki ekran aynı parçaya aynı numarayı söyler.
 */
export interface YaziciParca {
  ad: string;
  no: number;
  /** Tepeden kutu, tabla mm: [x0, y0, x1, y1]. */
  kutu: [number, number, number, number];
}

/** Canlı ölçüm (yalnız Moonraker) — 3B'de nozulu gerçek yerinde akıtmak için. */
export interface YaziciCanliOlcum {
  /** Dosyada okunan bayt (virtual_sdcard.file_position). */
  filePosition: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
}

export interface YaziciDetay {
  /** Biçim sürümü. Alanların ANLAMI değişirse artır; telefon tanımadığı sürümü okumaz. */
  v: 1;
  /** Yazıcı modeli ("A1 Combo", "U1") — ayarlardan. */
  model: string | null;
  layer: number | null;
  totalLayers: number | null;
  /** Baskının başladığı an (ms). DAKİKAYA yuvarlı — her turda kayıp yeni yazma üretmesin. */
  startedAt: number | null;
  nozzleTarget: number | null;
  bedTarget: number | null;
  /** YALNIZ çok kafalı yazıcıda (U1) dolu; tek kafalıda boş dizi. */
  heads: YaziciKafasi[];
  /** Okunur hız: "Standart", "%120". Bilinmiyorsa null. */
  speed: string | null;
  filamentType: string | null;
  /** Dilimleyicinin bildirdiği toplam filament (gram) — yalnız gösterim. */
  filamentGrams: number | null;
  slots: YaziciSlotu[];
  warnings: YaziciUyarisi[];
  /** Şu an basılan nesne (dilimleyici nesneleri işaretlediyse). */
  currentObject: string | null;
  /** 3B paketi hazırsa (masaüstü v0.19.233+). */
  viz: YaziciViz | null;
  /** Basılan plakanın dilimleyici görseli — imzalı R2 adresi (yoksa null). */
  plateUrl: string | null;
  live: YaziciCanliOlcum | null;
  /** 3B'de takım (T0, T1…) başına gerçek filament rengi; bilinmeyen null. */
  toolColors: (string | null)[];
  /** Parça iptali yapılabilen baskıda (2+ etiketli parça) parçalar; değilse boş. */
  parcalar: YaziciParca[];
  /** Klipper'da seçimin ait olduğu iş. Bambu anahtarı doğrudan parça adında taşır. */
  partJobKey: string | null;
  /** Pause, resume ve cancel hedefi. Bambu parça adı zaten kendi kimliğini içerir. */
  controlJobKey?: string | null;
  /** İptal edilmiş parçaların adları (`YaziciParca.ad`). */
  iptalParcalar: string[];
  /** Baskı devam edince iptal edilecek parçalar (Bambu: duraklatılmışken istenen). */
  bekleyenParcalar: string[];
  /** Yazıcının atlamadığı — iptal istendiği hâlde basılmaya devam eden parçalar. */
  atlanmayanParcalar: string[];
}

export const BOS_DETAY: YaziciDetay = {
  v: 1,
  model: null,
  layer: null,
  totalLayers: null,
  startedAt: null,
  nozzleTarget: null,
  bedTarget: null,
  heads: [],
  speed: null,
  filamentType: null,
  filamentGrams: null,
  slots: [],
  warnings: [],
  currentObject: null,
  viz: null,
  plateUrl: null,
  live: null,
  toolColors: [],
  parcalar: [],
  partJobKey: null,
  controlJobKey: null,
  iptalParcalar: [],
  bekleyenParcalar: [],
  atlanmayanParcalar: [],
};

const DAKIKA_MS = 60_000;

/** Başlangıç anını dakikaya yuvarla — saniyelik oynama satırı her turda "değişti" saydırmasın. */
export function dakikayaYuvarla(ms: number | null | undefined): number | null {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return null;
  return Math.round(ms / DAKIKA_MS) * DAKIKA_MS;
}

/**
 * Güncel katman — yazıcı söylüyorsa o; söylemiyorsa Z yüksekliğinden tahmin (Fluidd ile aynı:
 * floor((z − ilk katman) / katman yüksekliği) + 1). Masaüstü paneli ve telefon aynı sayıyı
 * göstersin diye tek yerde.
 */
export function katmanTahmini(g: {
  current: number | null | undefined;
  zHeight: number | null | undefined;
  layerHeight: number | null | undefined;
  firstLayerHeight: number | null | undefined;
  total: number | null | undefined;
}): number | null {
  if (g.current != null && g.current > 0) return g.current;
  if (g.zHeight == null || !g.layerHeight || g.layerHeight <= 0) return g.current ?? null;
  const ilk = g.firstLayerHeight ?? g.layerHeight;
  const tahmin = Math.floor((g.zHeight - ilk) / g.layerHeight + 1e-4) + 1;
  const toplam = g.total ?? 0;
  return toplam > 0 ? Math.max(1, Math.min(tahmin, toplam)) : Math.max(1, tahmin);
}

const SEVIYELER: readonly UyariSeviyesi[] = ["fatal", "serious", "common", "info"];

function sayi(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function metin(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

/**
 * Kolondaki JSON'u oku — bozuk, boş ya da tanınmayan sürüm → null (ekran "—" gösterir).
 * Her alan tek tek doğrulanır: yarım yazılmış ya da elle bozulmuş satır ekranı çökertmemeli.
 */
export function yaziciDetayOku(json: string | null | undefined): YaziciDetay | null {
  if (!json) return null;
  let ham: unknown;
  try {
    ham = JSON.parse(json);
  } catch {
    return null;
  }
  if (!ham || typeof ham !== "object") return null;
  const d = ham as Record<string, unknown>;
  if (d.v !== 1) return null;
  const dizi = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
  return {
    v: 1,
    model: metin(d.model),
    layer: sayi(d.layer),
    totalLayers: sayi(d.totalLayers),
    startedAt: sayi(d.startedAt),
    nozzleTarget: sayi(d.nozzleTarget),
    bedTarget: sayi(d.bedTarget),
    heads: dizi(d.heads).map((h, i) => ({
      index: sayi(h.index) ?? i,
      temp: sayi(h.temp) ?? 0,
      target: sayi(h.target) ?? 0,
      active: h.active === true,
    })),
    speed: metin(d.speed),
    filamentType: metin(d.filamentType),
    filamentGrams: sayi(d.filamentGrams),
    slots: dizi(d.slots).map((s, i) => ({
      slot: sayi(s.slot) ?? i,
      color: typeof s.color === "string" ? s.color : "",
      type: typeof s.type === "string" ? s.type : "",
      empty: s.empty === true,
      active: s.active === true,
    })),
    warnings: dizi(d.warnings)
      .filter((w) => typeof w.text === "string" && w.text.trim())
      .map((w) => ({
        code: metin(w.code),
        level: SEVIYELER.includes(w.level as UyariSeviyesi) ? (w.level as UyariSeviyesi) : "common",
        text: String(w.text),
      })),
    currentObject: metin(d.currentObject),
    viz: vizOku(d.viz),
    plateUrl: guvenliAdres(d.plateUrl),
    live: canliOku(d.live),
    toolColors: Array.isArray(d.toolColors)
      ? d.toolColors.map((c) => (typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c : null))
      : [],
    parcalar: parcalarOku(d.parcalar),
    partJobKey: metin(d.partJobKey),
    controlJobKey: metin(d.controlJobKey) ?? metin(d.partJobKey),
    iptalParcalar: adListesi(d.iptalParcalar),
    // Eski masaüstü bu alanları yazmaz → boş.
    bekleyenParcalar: adListesi(d.bekleyenParcalar),
    atlanmayanParcalar: adListesi(d.atlanmayanParcalar),
  };
}

/** Eski masaüstü yalnız ham adı alabilir. Yeni ekran iş anahtarını seçim anında sabitler. */
export function parcaKomutu(ad: string, jobKey: string | null) {
  return jobKey ? "part-v1:" + JSON.stringify([jobKey, ad]) : ad;
}

export function parcaKomutuOku(param: string): { ad: string; jobKey?: string } {
  if (!param.startsWith("part-v1:")) return { ad: param };
  const veri: unknown = JSON.parse(param.slice("part-v1:".length));
  if (!Array.isArray(veri) || veri.length !== 2 || !veri.every(v => typeof v === "string" && v.length)) {
    throw new Error("Baskı ve parça seçimi doğrulanamadı.");
  }
  return { jobKey: veri[0], ad: veri[1] };
}

/** Masaüstü birden çok parçayı ve geri almayı tek komutta anlıyor mu (`printRelayCaps`). */
export const COKLU_PARCA_YETENEGI = "parcalar";

/** Birden çok parça tek komutta. Tek parça eski biçimde gider (eski masaüstü de anlar). */
export function parcaKomutlari(adlar: readonly string[], jobKey: string | null): string {
  return adlar.length === 1 ? parcaKomutu(adlar[0], jobKey) : "parts-v1:" + JSON.stringify([jobKey, adlar]);
}
/** Bir parçanın iptalini geri al (yalnız U1/Klipper). */
export function parcaGeriAlKomutu(ad: string, jobKey: string): string {
  return "undo-v1:" + JSON.stringify([jobKey, ad]);
}

export function parcaKomutlariOku(param: string): { adlar: string[]; jobKey?: string; geriAl?: boolean } {
  const onek = /^(parts|undo)-v1:/.exec(param);
  if (!onek) {
    const { ad, jobKey } = parcaKomutuOku(param);
    return { adlar: [ad], jobKey };
  }
  const veri: unknown = JSON.parse(param.slice(onek[0].length));
  const gecersiz = () => new Error("Baskı ve parça seçimi doğrulanamadı.");
  if (!Array.isArray(veri) || veri.length !== 2) throw gecersiz();
  const [is, secim] = veri as [unknown, unknown];
  const adlar = onek[1] === "undo" ? [secim] : secim;
  if ((is !== null && (typeof is !== "string" || !is)) || !Array.isArray(adlar) || !adlar.length || adlar.length > 300 ||
      !adlar.every((v): v is string => typeof v === "string" && v.length > 0)) throw gecersiz();
  return { adlar: [...new Set(adlar)], ...(is ? { jobKey: is as string } : {}), ...(onek[1] === "undo" ? { geriAl: true } : {}) };
}

function adListesi(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

/** Parça listesi — bozuk/eksik kayıt atlanır (eski masaüstü bu alanı hiç yazmaz → boş). */
function parcalarOku(v: unknown): YaziciParca[] {
  if (!Array.isArray(v)) return [];
  const out: YaziciParca[] = [];
  for (const p of v) {
    if (!p || typeof p !== "object") continue;
    const o = p as Record<string, unknown>;
    const k = o.kutu;
    if (
      typeof o.ad !== "string" || !o.ad ||
      typeof o.no !== "number" || !Number.isFinite(o.no) ||
      !Array.isArray(k) || k.length !== 4 || !k.every((x) => typeof x === "number" && Number.isFinite(x))
    ) continue;
    out.push({ ad: o.ad, no: o.no, kutu: [k[0], k[1], k[2], k[3]] as [number, number, number, number] });
  }
  return out;
}

/** Yalnız https adresi kabul edilir — satıra yanlışlıkla LAN adresi ya da çöp yazılırsa kırık görsel olmasın. */
function guvenliAdres(v: unknown): string | null {
  return typeof v === "string" && /^https:\/\//i.test(v) ? v : null;
}

function vizOku(v: unknown): YaziciViz | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const url = guvenliAdres(o.url);
  const key = metin(o.key);
  return url && key ? { url, key } : null;
}

function canliOku(v: unknown): YaziciCanliOlcum | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const olcum = { filePosition: sayi(o.filePosition), x: sayi(o.x), y: sayi(o.y), z: sayi(o.z) };
  return Object.values(olcum).some((x) => x != null) ? olcum : null;
}
