/**
 * Orca-ailesi (OrcaSlicer / Snapmaker Orca / Bambu Studio / Prusa / Cura) gcode → viz-pack.
 *
 * AKIŞ TABANLI: dosya parça parça (`push`) verilir, bellek SABİT kalır. Eski sürümdeki
 * `MAX_SEG = 900_000` tavanı ve `segCount < MAX_SEG` döngü koşulu kaldırıldı — o tavan dolunca
 * ayrıştırma dosyanın ORTASINDA sessizce duruyor, 178 MB'lık bir modelin yalnız alt %17'si
 * çiziliyordu. Artık tavan yerine NOKTA BÜTÇESİ var: bütçe dolunca tarama durmaz, o ana kadar
 * biriken yollar daha büyük toleransla yeniden sadeleştirilir (çözünürlük düşer, model TAM kalır).
 *
 * Ayrıca:
 *  • Aktif araç (`T0`/`T1`/…) izlenir → segment başına araç indeksi (gerçek filament renkleri).
 *  • Katmanın DOSYADAKİ BAYT KONUMU kaydedilir → `virtual_sdcard.file_position` → katman.
 *  • Bayt düzeyinde ayrıştırma (satır başına string üretilmez) — 187 MB'ı tek geçişte tarar.
 *  • PARÇALAR: dilimleyicinin parça etiketleri izlenir → yol başına parça. Parça seçici bununla
 *    tabladaki parçayı 3B'de gösterir. Biçimler (kullanıcının dosyalarında doğrulandı, 24 Eyl 2026):
 *      Bambu:   `; start printing object, unique label id: 281` … `; stop printing object, …`
 *               (id = yazıcıya giden identify_id)
 *      Klipper: `EXCLUDE_OBJECT_START NAME=…` … `EXCLUDE_OBJECT_END` (dilimleyici yazdıysa)
 *      Orca/Prusa yorumu: `; printing object <ad>` … `; stop printing object <ad>` — komut yoksa
 *               yükleme sırasında bu adla komut EKLENİYOR (core/printers/exclude-object).
 */
import {
  FEATURE_INFILL, FEATURE_OTHER, FEATURE_SKIRT, FEATURE_SUPPORT,
  featureCode, expandPack,
  type ParsedGcode, type VizPack,
} from "./viz-pack";

export {
  FEATURE_OUTER, FEATURE_INNER, FEATURE_INFILL, FEATURE_SUPPORT, FEATURE_OTHER,
  FEATURE_SOLID, FEATURE_SKIRT, isBodyFeature, featureCode,
  encodeVizPack, decodeVizPack, expandPack, layerAtBytePosition, PACK_VERSION,
} from "./viz-pack";
export type { ParsedGcode, VizPack, VizBounds } from "./viz-pack";

export interface ScanOptions {
  /**
   * Nokta bütçesi. Aşılırsa model KESİLMEZ — tolerans iki katına çıkar ve biriken yollar
   * yeniden sadeleştirilir. Varsayılan 3 milyon nokta: 178 MB'lık gerçek dosyada 2,07 M segment,
   * 0,08 mm tolerans (ekstrüzyon genişliğinin 1/5'i) ve ~15 MB paket verir.
   */
  maxPoints?: number;
  /**
   * YOL tavanı. Nokta bütçesi yolları kısaltır ama her yol en az 2 nokta taşır; yol sayısı bu
   * tavanı aşan dosyanın paketi çizilemeyecek kadar büyür (ölçüldü: 2,4 M yol → 89 MB paket).
   * Aşılınca tarama `ModelCokBuyukHatasi` ile durur — önizleme yerine plaka görseli gösterilir.
   */
  maxPaths?: number;
  /** Başlangıç sadeleştirme toleransı (mm). 0.02 mm ≈ kayıpsız (ekstrüzyon genişliği 0.4 mm). */
  epsilon?: number;
  /** Dosya boyutu (bilinmiyorsa taranan bayt sayısı kullanılır). */
  fileSize?: number;
}

/** Dolgu/destek/etek daha kaba sadeleştirilir: bütçe GÖVDEYE ayrılsın. */
const COARSE_FACTOR = 3;

/**
 * Sadeleştirme toleransının tavanı (mm). Bunun üstünde şekil bozulur; ayrıca bütçenin altına
 * inilemeyen dosyada tolerans her denemede ikiye katlanıp sonsuza gidiyordu.
 */
const EPS_TAVAN = 0.64;

function coarse(feature: number): boolean {
  return feature === FEATURE_INFILL || feature === FEATURE_SUPPORT || feature === FEATURE_SKIRT;
}

/** B noktasının A→C doğrusuna dik uzaklığının karesi (mm²). */
function perpDist2(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const ux = cx - ax, uy = cy - ay;
  const len2 = ux * ux + uy * uy;
  const vx = bx - ax, vy = by - ay;
  if (len2 <= 1e-12) return vx * vx + vy * vy; // A ile C çakışık → B'nin A'ya uzaklığı
  const cross = ux * vy - uy * vx;
  return (cross * cross) / len2;
}

/** ASCII kalıp eşleşmesi — satırı string'e çevirmeden (5 milyon satırda string üretmek pahalı). */
function matchAscii(buf: Uint8Array, s: number, e: number, pat: string): number {
  const n = pat.length;
  if (s + n > e) return -1;
  for (let i = 0; i < n; i++) if (buf[s + i] !== pat.charCodeAt(i)) return -1;
  return s + n;
}

const LATIN = new TextDecoder("utf-8", { fatal: false });

/**
 * `EXCLUDE_OBJECT_START NAME=…` satırının kalanından parça adı. Tırnaklı ad (boşluk içerebilir)
 * ters bölü kaçışlarıyla çözülür — yazma tarafı `klipperParamKacisla` ile aynı kural.
 */
export function klipperAdOku(kalan: string): string | null {
  const m = /\bNAME=/i.exec(kalan);
  if (!m) return null;
  let i = m.index + 5;
  if (kalan[i] === '"') {
    let ad = "";
    for (i++; i < kalan.length; i++) {
      const c = kalan[i];
      if (c === "\\" && i + 1 < kalan.length) { ad += kalan[++i]; continue; }
      if (c === '"') break;
      ad += c;
    }
    return ad || null;
  }
  const bosluk = kalan.slice(i).search(/\s/);
  const ad = (bosluk < 0 ? kalan.slice(i) : kalan.slice(i, i + bosluk)).trim();
  return ad || null;
}

/** Varsayılan yol tavanı: ~37 MB paket (telefona gönderilebilen en büyük paket 40 MB). */
export const VARSAYILAN_AZAMI_YOL = 1_000_000;

/** Dosya 3B önizleme için fazla büyük — tarama durduruldu (arayüz plaka görseline düşer). */
export class ModelCokBuyukHatasi extends Error {
  constructor(readonly yolSayisi: number) {
    super("Bu baskı 3B önizleme için çok büyük");
    this.name = "ModelCokBuyukHatasi";
  }
}

export class GcodeScanner {
  private readonly maxPoints: number;
  private readonly maxPaths: number;
  private eps: number;
  private epsSq: number;
  /**
   * Bütçe denetiminin yeniden yapılacağı nokta sayısı. Sadeleştirme bütçenin altına inemezse
   * (kısa yollu dev dosya: her yol en az 2 nokta) bir sonraki deneme ancak nokta sayısı %50
   * artınca yapılır — bkz. butceyeIn.
   */
  private sonrakiKontrol = 0;
  private epsSqCoarse: number;
  private thinLevel = 0;
  private declaredFileSize: number;

  // Nokta havuzu (mm, kuantizasyon en sonda)
  private cap = 1 << 18;
  private xs = new Float32Array(this.cap);
  private ys = new Float32Array(this.cap);
  private pointCount = 0;

  // Yol tablosu
  private pathCap = 1 << 15;
  private pathStartArr = new Uint32Array(this.pathCap);
  private pathLenArr = new Uint32Array(this.pathCap);
  private pathFeatArr = new Uint8Array(this.pathCap);
  private pathToolArr = new Uint8Array(this.pathCap);
  /** Yolun parçası: anahtar tablosunda indeks + 1 (0 = parça dışı: başlangıç çizgisi, etek). */
  private pathObjArr = new Uint16Array(this.pathCap);
  private pathCount = 0;

  // Yol zaman çizelgesi — CANLI KONUM için: yolun dosyadaki bayt aralığı (Moonraker
  // file_position → yol) ve dilimleyici hızlarından tahmini süre aralığı (iki yoklama arası akış).
  private pathByteStartArr = new Uint32Array(this.pathCap);
  private pathByteEndArr = new Uint32Array(this.pathCap);
  private pathTimeStartArr = new Float32Array(this.pathCap);
  private pathTimeEndArr = new Float32Array(this.pathCap);
  private curPathByteStart = 0;
  private curPathByteEnd = 0;
  private curPathTimeStart = 0;
  private curPathTimeEnd = 0;
  /** İşlenen satırın dosyadaki başı ve hareketin başladığı andaki süre (yol açılırken okunur). */
  private curLineAbs = 0;
  private curMoveT0 = 0;
  /** G0/G1 hızı (mm/dk, kalıcı) ve dosya başından tahmini süre (sn). İvme yok sayılır. */
  private feed = 0;
  private time = 0;

  // Katman tablosu
  private layerCap = 2048;
  private layerZArr = new Float32Array(this.layerCap);
  private layerStartArr = new Uint32Array(this.layerCap);
  private layerEndArr = new Uint32Array(this.layerCap);
  private layerByteArr = new Float64Array(this.layerCap);
  private layerCount = 0;

  // Açık katman
  private curLayerPathStart = 0;
  private curLayerZ = 0;
  private curLayerByte = 0;
  private layerMarkersSeen = 0;
  private sawLayerMarker = false;

  // Açık yol
  private pathOpen = false;
  private curPathStart = 0;
  private curPathFeature = FEATURE_OTHER;
  private curPathTool = 0;
  private curPathObject = 0;
  private anchorX = 0;
  private anchorY = 0;
  private pendX = 0;
  private pendY = 0;
  private hasPend = false;

  // Yazıcı durumu
  private x = 0;
  private y = 0;
  private z = 0;
  private e = 0;
  private absE = true;
  private tool = 0;
  private maxTool = 0;
  private feature = FEATURE_OTHER;

  private minX = Infinity; private maxX = -Infinity;
  private minY = Infinity; private maxY = -Infinity;
  private minZ = Infinity; private maxZ = -Infinity;

  private scannedSegments = 0;

  // Parça etiketleri
  private nesne = 0;
  private nesneAnahtarlari: string[] = [];
  private nesneIndeksi = new Map<string, number>();
  /** Dosyada Klipper komutları var → yorum etiketleri yok sayılır (aynı parça iki adla sayılmasın). */
  private nesneKomutlu = false;
  private filamentColors: string[] = [];

  // Akış tamponu
  // Bir sonraki parçayla yalnız yarım satır birleştirilir. Girdi tamponu
  // çağıran tarafından tekrar kullanılabildiği için satırı kendi alanımızda tut.
  private tail = new Uint8Array(256);
  private tailLength = 0;
  private uzunSatir = false;
  private totalBytes = 0;
  private numEnd = 0;

  constructor(opts?: ScanOptions) {
    this.maxPoints = Math.max(2_000, opts?.maxPoints ?? 3_000_000);
    this.sonrakiKontrol = this.maxPoints;
    this.maxPaths = Math.max(1_000, opts?.maxPaths ?? VARSAYILAN_AZAMI_YOL);
    this.eps = opts?.epsilon ?? 0.02;
    this.epsSq = this.eps * this.eps;
    this.epsSqCoarse = this.epsSq * COARSE_FACTOR * COARSE_FACTOR;
    this.declaredFileSize = opts?.fileSize ?? 0;
  }

  /** Taranan bayt sayısı (ilerleme göstergesi için). */
  get bytesScanned(): number {
    return this.totalBytes;
  }

  private satirEkle(parca: Uint8Array): void {
    const boy = this.tailLength + parca.length;
    if (boy > 8 * 1024 * 1024) {
      this.tailLength = 0;
      this.uzunSatir = true; // satır sonuna kadar kalanını da yok say
      return;
    }
    if (boy > this.tail.length) {
      const yeni = new Uint8Array(Math.min(8 * 1024 * 1024, Math.max(boy, this.tail.length * 2)));
      yeni.set(this.tail.subarray(0, this.tailLength));
      this.tail = yeni;
    }
    this.tail.set(parca, this.tailLength);
    this.tailLength = boy;
  }

  /** Bir parça bayt ver. Satır sınırları ve mutlak bayt konumları korunur. */
  push(chunk: Uint8Array): void {
    const base = this.totalBytes;
    this.totalBytes += chunk.length;
    let lineStart = 0;
    if (this.tailLength || this.uzunSatir) {
      const end = chunk.indexOf(10);
      if (end < 0) {
        if (!this.uzunSatir) this.satirEkle(chunk);
        return;
      }
      const abs = base - this.tailLength;
      if (!this.uzunSatir) this.satirEkle(chunk.subarray(0, end));
      if (!this.uzunSatir) this.handleLine(this.tail, 0, this.tailLength, abs);
      this.tailLength = 0;
      this.uzunSatir = false;
      lineStart = end + 1;
    }
    for (let i = lineStart; i < chunk.length; i++) {
      if (chunk[i] === 10) {
        if (i - lineStart <= 8 * 1024 * 1024) this.handleLine(chunk, lineStart, i, base + lineStart);
        lineStart = i + 1;
      }
    }
    if (lineStart < chunk.length) this.satirEkle(chunk.subarray(lineStart));
  }

  /** Taramayı bitir ve kompakt paketi üret. */
  finish(): VizPack {
    if (this.tailLength) {
      this.handleLine(this.tail, 0, this.tailLength, this.totalBytes - this.tailLength);
      this.tailLength = 0;
    }
    this.closePath();
    if (this.layerMarkersSeen > 0 || this.pathCount > 0) this.pushLayer();

    if (this.pointCount === 0) {
      return {
        points: new Uint16Array(0),
        pathStart: new Uint32Array(0), pathLen: new Uint32Array(0),
        pathFeature: new Uint8Array(0), pathTool: new Uint8Array(0),
        pathByteStart: new Uint32Array(0), pathByteEnd: new Uint32Array(0),
        pathTimeStart: new Float32Array(0), pathTimeEnd: new Float32Array(0),
        layerZ: new Float32Array(0), layerPathStart: new Uint32Array(0),
        layerPathEnd: new Uint32Array(0), layerByteOffset: new Float64Array(0),
        originX: 0, originY: 0, scaleXY: 1,
        bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
        segmentCount: 0, scannedSegments: this.scannedSegments, toolCount: 1,
        filamentColors: this.filamentColors,
        fileSize: this.declaredFileSize || this.totalBytes,
        thinLevel: this.thinLevel, epsilon: this.eps,
      };
    }

    // Kuantizasyon: model sınırlarına göre 16 bit → 260 mm'lik modelde 0.004 mm çözünürlük.
    const spanX = Math.max(1e-3, this.maxX - this.minX);
    const spanY = Math.max(1e-3, this.maxY - this.minY);
    const scaleXY = Math.max(spanX, spanY) / 65535;
    const points = new Uint16Array(this.pointCount * 2);
    for (let i = 0; i < this.pointCount; i++) {
      const qx = Math.round((this.xs[i] - this.minX) / scaleXY);
      const qy = Math.round((this.ys[i] - this.minY) / scaleXY);
      points[i * 2] = qx < 0 ? 0 : qx > 65535 ? 65535 : qx;
      points[i * 2 + 1] = qy < 0 ? 0 : qy > 65535 ? 65535 : qy;
    }

    let segmentCount = 0;
    for (let i = 0; i < this.pathCount; i++) segmentCount += this.pathLenArr[i] - 1;
    const nesne = this.nesneTablosu();

    return {
      points,
      pathStart: this.pathStartArr.slice(0, this.pathCount),
      pathLen: this.pathLenArr.slice(0, this.pathCount),
      pathFeature: this.pathFeatArr.slice(0, this.pathCount),
      pathTool: this.pathToolArr.slice(0, this.pathCount),
      pathByteStart: this.pathByteStartArr.slice(0, this.pathCount),
      pathByteEnd: this.pathByteEndArr.slice(0, this.pathCount),
      pathTimeStart: this.pathTimeStartArr.slice(0, this.pathCount),
      pathTimeEnd: this.pathTimeEndArr.slice(0, this.pathCount),
      layerZ: this.layerZArr.slice(0, this.layerCount),
      layerPathStart: this.layerStartArr.slice(0, this.layerCount),
      layerPathEnd: this.layerEndArr.slice(0, this.layerCount),
      layerByteOffset: this.layerByteArr.slice(0, this.layerCount),
      originX: this.minX,
      originY: this.minY,
      scaleXY,
      bounds: {
        minX: this.minX, maxX: this.maxX,
        minY: this.minY, maxY: this.maxY,
        minZ: Number.isFinite(this.minZ) ? this.minZ : 0,
        maxZ: Number.isFinite(this.maxZ) ? this.maxZ : 0,
      },
      segmentCount,
      scannedSegments: this.scannedSegments,
      toolCount: this.maxTool + 1,
      filamentColors: this.filamentColors,
      fileSize: this.declaredFileSize || this.totalBytes,
      thinLevel: this.thinLevel,
      epsilon: this.eps,
      ...(nesne ? { pathObject: nesne.pathObject, objects: nesne.objects } : {}),
    };
  }

  // ── Satır işleme ──────────────────────────────────────────────────────────

  private handleLine(buf: Uint8Array, s: number, eIn: number, abs: number): void {
    let e = eIn;
    if (e > s && buf[e - 1] === 13) e--; // CRLF
    while (s < e && (buf[s] === 32 || buf[s] === 9)) s++;
    if (s >= e) return;
    const b0 = buf[s];

    if (b0 === 59 /* ';' */) { this.handleComment(buf, s, e, abs); return; }
    if (b0 === 71 /* 'G' */) { this.handleG(buf, s, e, abs); return; }
    if (b0 === 69 /* 'E' */) { this.handleExclude(buf, s, e); return; }
    if (b0 === 77 /* 'M' */) {
      if (matchAscii(buf, s, e, "M82") > 0) this.absE = true;
      else if (matchAscii(buf, s, e, "M83") > 0) this.absE = false;
      return;
    }
    if (b0 === 84 /* 'T' */) {
      const v = this.readNum(buf, s + 1, e);
      // T-1 / T255 = "araç yok" işaretleri; yalnız gerçek kafa indekslerini al.
      if (Number.isFinite(v) && v >= 0 && v < 64) {
        const t = v | 0;
        if (t !== this.tool) {
          this.closePath();
          this.tool = t;
          if (t > this.maxTool) this.maxTool = t;
        }
      }
    }
  }

  private handleComment(buf: Uint8Array, s: number, e: number, abs: number): void {
    // Katman başlangıcı — Orca/Bambu ";LAYER_CHANGE", Prusa "; CHANGE_LAYER", Cura ";LAYER:".
    if (matchAscii(buf, s, e, ";LAYER_CHANGE") > 0 || matchAscii(buf, s, e, "; CHANGE_LAYER") > 0) {
      this.newLayer(this.z, abs, true);
      return;
    }
    let p = matchAscii(buf, s, e, ";LAYER:");
    if (p > 0) { this.newLayer(this.z, abs, true); return; }

    p = matchAscii(buf, s, e, ";Z:");
    if (p > 0) {
      const zv = this.readNum(buf, p, e);
      if (Number.isFinite(zv)) this.setLayerZ(zv);
      return;
    }
    p = matchAscii(buf, s, e, "; start printing object, unique label id:");
    if (p > 0) {
      while (p < e && buf[p] === 32) p++;
      const id = this.readNum(buf, p, e);
      if (Number.isFinite(id)) this.nesneSec(String(Math.round(id)));
      return;
    }
    if (matchAscii(buf, s, e, "; stop printing object, unique label id:") > 0) { this.nesneSec(null); return; }
    if (!this.nesneKomutlu) {
      p = matchAscii(buf, s, e, "; printing object ");
      if (p > 0) {
        const ad = LATIN.decode(buf.subarray(p, e)).trim();
        if (ad) this.nesneSec(ad);
        return;
      }
      if (matchAscii(buf, s, e, "; stop printing object") > 0) { this.nesneSec(null); return; }
    }
    p = matchAscii(buf, s, e, ";TYPE:");
    if (p < 0) p = matchAscii(buf, s, e, "; FEATURE:");
    if (p > 0) {
      const f = featureCode(LATIN.decode(buf.subarray(p, e)));
      if (f !== this.feature) { this.closePath(); this.feature = f; }
      return;
    }
    if (this.filamentColors.length === 0) {
      let c = matchAscii(buf, s, e, "; filament_colour");
      if (c < 0) c = matchAscii(buf, s, e, ";filament_colour");
      if (c < 0) c = matchAscii(buf, s, e, "; filament colour");
      if (c > 0) {
        const eq = LATIN.decode(buf.subarray(c, e));
        const val = eq.slice(eq.indexOf("=") + 1);
        const cols = val.split(";").map((t) => t.trim()).filter((t) => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(t));
        if (cols.length) this.filamentColors = cols.map((t) => t.slice(0, 7).toUpperCase());
      }
    }
  }

  private handleG(buf: Uint8Array, s: number, e: number, abs: number): void {
    if (s + 1 >= e) return;
    const c1 = buf[s + 1];
    const c2 = s + 2 < e ? buf[s + 2] : 0;
    // G4 bekleme (P ms / S sn) — süre tahminine eklenir.
    if (c1 === 52 && !(c2 >= 48 && c2 <= 57)) { this.handleDwell(buf, s + 2, e); return; }
    if (c1 !== 48 && c1 !== 49) return; // yalnız G0/G1
    if (c2 >= 48 && c2 <= 57) return; // G10/G17/G92… değil

    let nx = this.x, ny = this.y, nz = this.z, ne = NaN;
    let j = s + 2;
    while (j < e) {
      const ch = buf[j];
      if (ch === 59) break; // satır içi yorum
      if (ch === 88 || ch === 89 || ch === 90 || ch === 69 || ch === 70) {
        const v = this.readNum(buf, j + 1, e);
        j = this.numEnd;
        if (Number.isFinite(v)) {
          if (ch === 88) nx = v;
          else if (ch === 89) ny = v;
          else if (ch === 90) nz = v;
          else if (ch === 69) ne = v;
          else if (v > 0) this.feed = v;
        }
      } else j++;
    }

    const eOnce = this.e;
    const extruding = Number.isFinite(ne) ? (this.absE ? ne > this.e + 1e-6 : ne > 1e-6) : false;
    if (Number.isFinite(ne)) this.e = this.absE ? ne : this.e + ne;

    // SÜRE: yol / hız. İvme yok sayılır (gerçek süre biraz uzundur; canlı takipçi oranı
    // yazıcının bildirdiği konumlardan düzeltir). Yalnız E hareketi (geri çekme) E yolunu sayar.
    const dx = nx - this.x, dy = ny - this.y, dz = nz - this.z;
    let yol = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (yol === 0 && Number.isFinite(ne)) yol = Math.abs(this.absE ? ne - eOnce : ne);
    this.curMoveT0 = this.time;
    this.curLineAbs = abs;
    if (yol > 0) this.time += yol / (this.feed > 0 ? this.feed / 60 : 50);

    if (extruding && (nx !== this.x || ny !== this.y)) {
      // Katman işareti olmayan dosyalar (bazı Cura/legacy çıktıları): Z arttıkça katman aç.
      // Bayrak AÇIK işaretten (";LAYER_CHANGE"/";LAYER:") gelir; bu yedek yol onu SET ETMEZ,
      // yoksa ilk Z artışında kendini kapatır ve dosyanın tamamı tek katmana yığılırdı.
      if (!this.sawLayerMarker && nz !== this.curLayerZ && this.pointCount > 0) this.newLayer(nz, abs, false);
      this.scannedSegments++;
      if (nz < this.minZ) this.minZ = nz;
      if (nz > this.maxZ) this.maxZ = nz;
      if (!this.pathOpen) this.startPath(this.x, this.y);
      this.addPoint(nx, ny);
      this.curPathByteEnd = abs + (e - s);
      this.curPathTimeEnd = this.time;
    } else if (this.pathOpen) {
      this.closePath(); // seyahat/geri çekme → yol biter
    }
    this.x = nx; this.y = ny; this.z = nz;
  }

  /** Klipper parça komutları. DEFINE başlıkta gelir: komut varsa yorum etiketleri yok sayılır. */
  private handleExclude(buf: Uint8Array, s: number, e: number): void {
    if (matchAscii(buf, s, e, "EXCLUDE_OBJECT_DEFINE") > 0) { this.nesneKomutlu = true; return; }
    const p = matchAscii(buf, s, e, "EXCLUDE_OBJECT_START");
    if (p > 0) {
      this.nesneKomutlu = true;
      this.nesneSec(klipperAdOku(LATIN.decode(buf.subarray(p, e))));
      return;
    }
    if (matchAscii(buf, s, e, "EXCLUDE_OBJECT_END") > 0) { this.nesneKomutlu = true; this.nesneSec(null); }
  }

  /** Basılan parçayı değiştir. Yol parçalar arasında bölünür: bir yol tek parçaya aittir. */
  private nesneSec(anahtar: string | null): void {
    let i = 0;
    if (anahtar) {
      i = this.nesneIndeksi.get(anahtar) ?? 0;
      if (!i) {
        if (this.nesneAnahtarlari.length >= 65534) return; // Uint16 sınırı
        this.nesneAnahtarlari.push(anahtar);
        i = this.nesneAnahtarlari.length;
        this.nesneIndeksi.set(anahtar, i);
      }
    }
    if (i !== this.nesne) { this.closePath(); this.nesne = i; }
  }

  /**
   * Kullanılan parçaların tablosu. Hiç yolu olmayan anahtar (ör. komuttan önce görülen yorum adı)
   * atılır, indeksler sıkıştırılır. Etiket yoksa null — paket parçasız (eski biçim) kalır.
   */
  private nesneTablosu(): { pathObject: Uint16Array; objects: string[] } | null {
    if (this.nesneAnahtarlari.length === 0) return null;
    const kullanim = new Uint32Array(this.nesneAnahtarlari.length + 1);
    for (let i = 0; i < this.pathCount; i++) kullanim[this.pathObjArr[i]]++;
    const yeni = new Uint16Array(this.nesneAnahtarlari.length + 1);
    const objects: string[] = [];
    for (let k = 1; k < kullanim.length; k++) {
      if (kullanim[k] === 0) continue;
      objects.push(this.nesneAnahtarlari[k - 1]);
      yeni[k] = objects.length;
    }
    if (objects.length === 0) return null;
    const pathObject = new Uint16Array(this.pathCount);
    for (let i = 0; i < this.pathCount; i++) pathObject[i] = yeni[this.pathObjArr[i]];
    return { pathObject, objects };
  }

  /** G4 P<ms> / S<sn> — yazıcı bekler; süreye eklenir. */
  private handleDwell(buf: Uint8Array, i: number, e: number): void {
    let j = i;
    while (j < e) {
      const ch = buf[j];
      if (ch === 59) break;
      if (ch === 80 || ch === 83) {
        const v = this.readNum(buf, j + 1, e);
        j = this.numEnd;
        if (Number.isFinite(v) && v > 0) this.time += ch === 80 ? v / 1000 : v;
      } else j++;
    }
  }

  /** Bayt dizisinden sayı oku (parseFloat + string dilimi yerine — 5 M satırda fark eder). */
  private readNum(buf: Uint8Array, i: number, e: number): number {
    let j = i;
    let sign = 1;
    if (j < e && (buf[j] === 45 || buf[j] === 43)) { if (buf[j] === 45) sign = -1; j++; }
    let v = 0;
    let seen = false;
    while (j < e) {
      const d = buf[j];
      if (d >= 48 && d <= 57) { v = v * 10 + (d - 48); j++; seen = true; } else break;
    }
    if (j < e && buf[j] === 46) {
      j++;
      let f = 0, scale = 1;
      while (j < e) {
        const d = buf[j];
        if (d >= 48 && d <= 57) { f = f * 10 + (d - 48); scale *= 10; j++; seen = true; } else break;
      }
      v += f / scale;
    }
    this.numEnd = j > i ? j : i + 1; // ilerleme garantisi (sonsuz döngü olmasın)
    return seen ? sign * v : NaN;
  }

  // ── Katman / yol yönetimi ────────────────────────────────────────────────

  /** ";Z:" katman yüksekliğini netleştirir (LAYER_CHANGE anında Z henüz eski değerdedir). */
  private setLayerZ(z: number): void {
    this.curLayerZ = z;
    if (z < this.minZ) this.minZ = z;
    if (z > this.maxZ) this.maxZ = z;
  }

  /** `fromMarker`: dilimleyicinin AÇIK katman yorumundan mı geldi (Z yedeği değil). */
  private newLayer(z: number, byteOffset: number, fromMarker: boolean): void {
    this.closePath();
    if (fromMarker) this.sawLayerMarker = true;
    if (this.layerMarkersSeen === 0) {
      // İlk katman işareti: başlangıç gcode'undaki purge/prime çizgileri katman 0'a KATILIR.
      // Böylece katman sayımız dilimleyicininkiyle (ve yazıcının current_layer'ıyla) 1:1 eşleşir.
      this.curLayerPathStart = 0;
      this.curLayerByte = 0;
      this.curLayerZ = z;
    } else {
      this.pushLayer();
      this.curLayerPathStart = this.pathCount;
      this.curLayerByte = byteOffset;
      this.curLayerZ = z;
    }
    this.layerMarkersSeen++;
  }

  private pushLayer(): void {
    if (this.layerCount >= this.layerCap) {
      this.layerCap *= 2;
      const z = new Float32Array(this.layerCap); z.set(this.layerZArr); this.layerZArr = z;
      const a = new Uint32Array(this.layerCap); a.set(this.layerStartArr); this.layerStartArr = a;
      const b = new Uint32Array(this.layerCap); b.set(this.layerEndArr); this.layerEndArr = b;
      const c = new Float64Array(this.layerCap); c.set(this.layerByteArr); this.layerByteArr = c;
    }
    this.layerZArr[this.layerCount] = this.curLayerZ;
    this.layerStartArr[this.layerCount] = this.curLayerPathStart;
    this.layerEndArr[this.layerCount] = this.pathCount;
    this.layerByteArr[this.layerCount] = this.curLayerByte;
    this.layerCount++;
  }

  private startPath(x: number, y: number): void {
    this.curPathStart = this.pointCount;
    this.curPathFeature = this.feature;
    this.curPathTool = this.tool;
    this.curPathObject = this.nesne;
    this.curPathByteStart = this.curLineAbs;
    this.curPathByteEnd = this.curLineAbs;
    this.curPathTimeStart = this.curMoveT0;
    this.curPathTimeEnd = this.curMoveT0;
    this.commitPoint(x, y);
    this.anchorX = x; this.anchorY = y;
    this.hasPend = false;
    this.pathOpen = true;
  }

  private addPoint(x: number, y: number): void {
    if (this.hasPend) {
      const epsSq = coarse(this.curPathFeature) ? this.epsSqCoarse : this.epsSq;
      if (perpDist2(this.anchorX, this.anchorY, this.pendX, this.pendY, x, y) <= epsSq) {
        this.pendX = x; this.pendY = y; // ara nokta doğrusal → at
        return;
      }
      this.commitPoint(this.pendX, this.pendY);
      this.anchorX = this.pendX; this.anchorY = this.pendY;
    }
    this.pendX = x; this.pendY = y;
    this.hasPend = true;
    // Tek bir yol havuzu şişirmesin (kapanmadan bütçe kontrolü yapılamaz).
    if (this.pointCount - this.curPathStart > 200_000) {
      const lx = this.pendX, ly = this.pendY;
      this.closePath();
      this.startPath(lx, ly); // kesintisiz devam (görsel olarak fark yok)
    }
  }

  private closePath(): void {
    if (!this.pathOpen) return;
    if (this.hasPend) { this.commitPoint(this.pendX, this.pendY); this.hasPend = false; }
    const len = this.pointCount - this.curPathStart;
    if (len >= 2) {
      if (this.pathCount >= this.pathCap) {
        this.pathCap *= 2;
        const a = new Uint32Array(this.pathCap); a.set(this.pathStartArr); this.pathStartArr = a;
        const b = new Uint32Array(this.pathCap); b.set(this.pathLenArr); this.pathLenArr = b;
        const c = new Uint8Array(this.pathCap); c.set(this.pathFeatArr); this.pathFeatArr = c;
        const d = new Uint8Array(this.pathCap); d.set(this.pathToolArr); this.pathToolArr = d;
        const o = new Uint16Array(this.pathCap); o.set(this.pathObjArr); this.pathObjArr = o;
        const b1 = new Uint32Array(this.pathCap); b1.set(this.pathByteStartArr); this.pathByteStartArr = b1;
        const b2 = new Uint32Array(this.pathCap); b2.set(this.pathByteEndArr); this.pathByteEndArr = b2;
        const t1 = new Float32Array(this.pathCap); t1.set(this.pathTimeStartArr); this.pathTimeStartArr = t1;
        const t2 = new Float32Array(this.pathCap); t2.set(this.pathTimeEndArr); this.pathTimeEndArr = t2;
      }
      this.pathStartArr[this.pathCount] = this.curPathStart;
      this.pathLenArr[this.pathCount] = len;
      this.pathFeatArr[this.pathCount] = this.curPathFeature;
      this.pathToolArr[this.pathCount] = this.curPathTool;
      this.pathObjArr[this.pathCount] = this.curPathObject;
      this.pathByteStartArr[this.pathCount] = Math.min(0xffffffff, this.curPathByteStart);
      this.pathByteEndArr[this.pathCount] = Math.min(0xffffffff, Math.max(this.curPathByteStart, this.curPathByteEnd));
      this.pathTimeStartArr[this.pathCount] = this.curPathTimeStart;
      this.pathTimeEndArr[this.pathCount] = Math.max(this.curPathTimeStart, this.curPathTimeEnd);
      this.pathCount++;
      if (this.pathCount > this.maxPaths) throw new ModelCokBuyukHatasi(this.pathCount);
    } else {
      this.pointCount = this.curPathStart; // tek noktalı yol → geri al
    }
    this.pathOpen = false;

    // Bütçe kontrolü YALNIZ burada güvenli: açık yol yokken tüm noktalar bir yola aittir.
    if (this.pointCount > this.sonrakiKontrol) this.butceyeIn();
  }

  /**
   * Nokta bütçesini aşan birikimi sadeleştir.
   *
   * ⚠️ SAHADA KİLİTLENDİ (29 Eyl 2026, 50'li anahtarlık, 425 MB gcode): eski kod bütçe aşıldığı
   * sürece HER yol kapanışında tüm modeli 14 kez baştan sadeleştiriyordu. Kısa yollu dosyada
   * her yol zaten 2 noktaya inmiş olduğundan sayı bütçenin altına hiç inmiyor, iş karesel
   * büyüyor ve tarama saatlerce bitmiyordu — aynı olay döngüsündeki uygulamanın tamamı donuyordu.
   * Artık: tolerans tavanı aşılmaz (en çok ~5 geçiş) ve sonraki deneme ancak nokta sayısı %50
   * artınca yapılır — toplam iş doğrusal kalır.
   */
  private butceyeIn(): void {
    let guard = 0;
    while (this.pointCount > this.maxPoints && guard++ < 14 && this.eps < EPS_TAVAN) this.thinOnce();
    this.sonrakiKontrol = Math.max(this.maxPoints, Math.ceil(this.pointCount * 1.5));
  }

  private commitPoint(x: number, y: number): void {
    if (this.pointCount >= this.cap) {
      this.cap *= 2;
      const nx = new Float32Array(this.cap); nx.set(this.xs); this.xs = nx;
      const ny = new Float32Array(this.cap); ny.set(this.ys); this.ys = ny;
    }
    this.xs[this.pointCount] = x;
    this.ys[this.pointCount] = y;
    this.pointCount++;
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
  }

  /**
   * Bütçe dolunca: toleransı iki katına çıkar ve BİRİKMİŞ yolları yeniden sadeleştir.
   * Hiçbir yol atılmaz (her yol en az ilk+son noktasını korur) → katman aralıkları geçerli kalır,
   * modelin üst kısmı ASLA kaybolmaz. Yalnız çözünürlük düşer.
   */
  private thinOnce(): void {
    this.thinLevel++;
    this.eps *= 2;
    this.epsSq = this.eps * this.eps;
    this.epsSqCoarse = this.epsSq * COARSE_FACTOR * COARSE_FACTOR;

    const xs = this.xs, ys = this.ys;
    let w = 0;
    for (let i = 0; i < this.pathCount; i++) {
      const s = this.pathStartArr[i];
      const len = this.pathLenArr[i];
      const epsSq = coarse(this.pathFeatArr[i]) ? this.epsSqCoarse : this.epsSq;
      const newStart = w;
      let ax = xs[s], ay = ys[s];
      xs[w] = ax; ys[w] = ay; w++;
      let bx = 0, by = 0, hasPend = false;
      for (let k = 1; k < len; k++) {
        const cx = xs[s + k], cy = ys[s + k];
        if (hasPend) {
          if (perpDist2(ax, ay, bx, by, cx, cy) <= epsSq) { bx = cx; by = cy; continue; }
          xs[w] = bx; ys[w] = by; w++;
          ax = bx; ay = by;
        }
        bx = cx; by = cy; hasPend = true;
      }
      if (hasPend) { xs[w] = bx; ys[w] = by; w++; }
      this.pathStartArr[i] = newStart;
      this.pathLenArr[i] = w - newStart; // >= 2 her zaman (ilk + son korunur)
    }
    this.pointCount = w;
  }
}

/**
 * Tek seferde metinden ayrıştır (küçük dosyalar, testler). Büyük dosyalarda `GcodeScanner`
 * akışını kullan — bu sarmalayıcı tüm metni bellekte tutar.
 */
export function scanGcodeText(text: string, opts?: ScanOptions): VizPack {
  // Dosya konumları UTF-8 baytlarıdır. Metindeki karakter sayısını boyut sanma.
  const sc = new GcodeScanner(opts);
  sc.push(new TextEncoder().encode(text));
  return sc.finish();
}

/** Geriye dönük uyumlu kısa yol: metin → çizilebilir segment geometrisi. */
export function parseGcode(text: string, opts?: ScanOptions): ParsedGcode {
  return expandPack(scanGcodeText(text, opts));
}
