/**
 * İPTAL EDİLEN PARÇADA BEKLEME — çok kafalı Klipper yazıcıda (Snapmaker U1) ön ısıtma telafisi.
 *
 * SORUN (ölçüldü, 4 Ara 2026, U1 Üst, 3 parçalı iki renkli baskı, bir parça iptal):
 *   Orca "ooze prevention" açıkken boştaki kafa 70 °C'ye soğur (`standby_temperature_delta = -150`)
 *   ve sıradaki kafa değişiminden ~30 sn ÖNCE (`preheat_time = 30`) zamanlanmış bir ön ısıtma komutu
 *   dosyaya yazılır: `M104 S220 T1 ; preheat T1 time: 30s`. Kafa değişiminde `M109 S220 T1` kafanın
 *   ısınmasını BEKLER. Orca bu komutu sürenin denk geldiği satıra koyar — çoğu zaman bir PARÇANIN
 *   içine. Klipper iptal edilen parçanın yalnız HAREKETLERİNİ atlar (M104 yine çalışır), yani o
 *   parçanın baskı süresi aradan çıkar: 30 sn'lik ön ısıtma birkaç saniyeye iner ve M109 kafanın
 *   70 → 220 °C ısınmasını bekler. Parçalar her katmanda aynı sırayla basıldığı için bu HER
 *   katmanda olur. Bambu'da (tek nozul) bu mekanizma yok — farkın nedeni bu.
 *
 * ÇÖZÜM: dosya bir kez okunur, her kafa değişimi için "iptal edilen parçalar düşülünce ön ısıtmanın
 * verilmesi gereken yer" hesaplanır; baskı o noktaya gelince uygulama aynı `M104`'ü KENDİSİ gönderir.
 * Dosyaya dokunulmaz, hiçbir sıcaklık değeri değişmez — yalnız ZAMANI öne çekilir.
 *
 * ZAMAN ÖLÇEĞİ: süre tahmini kaba (mesafe / hız, ivme yok). Ama karşılaştırma hep AYNI ölçekle
 * yapılır: Orca'nın ön ısıtma komutuyla M109 arasındaki süre bizim ölçeğimizde W ise, iptal
 * düşüldükten sonra da M109'dan geriye W kadar baskı süresi kalan nokta aranır. Tahmin hatası iki
 * tarafta da aynı olduğu için birbirini götürür — ayrı bir kalibrasyona gerek kalmaz.
 */

const NL = 0x0a;
/** Kopyaya bizim eklediğimiz ısıtma satırının işareti (bkz. u1-dosya-yaz). */
export const TELAFI_IMI = "mlhub-telafi";
/** Zaman çizelgesine en az bu sıklıkta (tahmini saniye) nokta düşülür. */
const ADIM_SN = 0.5;
/** İptal yüzünden kaybolan ön ısıtma süresi bundan azsa hiçbir şey yapılmaz (tahmini saniye). */
const ESIK_SN = 2;
/**
 * Aranan pencereye eklenen pay: biraz erken ısınmak beklemekten iyidir. Ölçüldü (4 Ara 2026, U1 Üst):
 * 1,1× + 1 ile atış M109'dan gerçekte 24,7–27,1 sn önceye düştü; kafa 105 → 220 °C'ye ~20 sn'de
 * çıkıyor. Pay, dilimleyicinin kendi 30 sn'sine yaklaşacak kadar büyütüldü.
 */
const PAY_ORAN = 1.3;
const PAY_SN = 2;

export interface KafaDegisimi {
  /** `M109 S… T…` satırının bayt konumu (Klipper'ın `virtual_sdcard.file_position` ölçüsü). */
  pos: number;
  kafa: number;
  sicaklik: number;
  /** Dilimleyicinin kendi ön ısıtma komutunun bayt konumu. */
  onIsitmaPos: number;
  /** Dilimleyicinin yazdığı ön ısıtma süresi (sn) — bilgi amaçlı. */
  onIsitmaSn: number;
  /** Bu kafanın bu M109'dan önceki SON sıcaklık komutu (soğutma) — ısıtma bundan önce verilemez. */
  altSinirPos: number;
  /** Zaman çizelgesindeki indeksler. */
  kM109: number;
  kOnIsitma: number;
  kAltSinir: number;
}

export interface IsitmaPlani {
  /** Nokta k: bayt konumu, o ana kadar birikmiş tahmini süre, k→k+1 aralığının sahibi parça (-1 = yok). */
  pos: Float64Array;
  sn: Float64Array;
  sahip: Int32Array;
  n: number;
  /** Parça adları (Klipper gibi BÜYÜK harfle). */
  parcalar: string[];
  degisimler: KafaDegisimi[];
}

export interface IsitmaAtisi {
  /** Baskı bu bayta gelince ısıtma gönderilir. */
  atisPos: number;
  /** Dosyanın kendi ön ısıtma komutu okunduktan sonra telafiye gerek kalmaz. */
  onIsitmaPos: number;
  /** Bu kafa değişiminin M109 konumu — buna gelindiyse artık geç. */
  m109Pos: number;
  kafa: number;
  sicaklik: number;
  /** İptal yüzünden kaybolan ön ısıtma süresi (tahmini sn). */
  kayipSn: number;
}

type Kelimeler = Partial<Record<"X" | "Y" | "Z" | "E" | "F" | "I" | "J" | "P" | "S" | "T", number>>;

/**
 * Komut satırının harf+sayı kelimeleri, TEK geçişte (dosyada milyonlarca satır var — satır başına
 * birkaç düzenli ifade çalıştırmak 200 MB'lık dosyada saniyeler tutuyordu). Yorumdan sonrası okunmaz.
 * İlk kelime (komutun kendisi: G1, M104…) atlanır.
 */
function kelimeler(satir: string): Kelimeler {
  const out: Kelimeler = {};
  const n = satir.length;
  let i = 0;
  // komut adını geç
  while (i < n && satir.charCodeAt(i) > 0x20 && satir.charCodeAt(i) !== 0x3b) i++;
  while (i < n) {
    const c = satir.charCodeAt(i);
    if (c === 0x3b) break; // ; yorum
    if (c <= 0x20) { i++; continue; }
    const harf = satir[i];
    let j = i + 1;
    while (j < n && satir.charCodeAt(j) > 0x20 && satir.charCodeAt(j) !== 0x3b) j++;
    if (j > i + 1 && "XYZEFIJPST".includes(harf)) {
      const v = Number(satir.slice(i + 1, j));
      if (Number.isFinite(v)) out[harf as keyof Kelimeler] = v;
    }
    i = j;
  }
  return out;
}

function parcaAdi(satir: string): string | null {
  const m = /\bNAME=("(?:[^"\\]|\\.)*"|\S+)/.exec(satir);
  if (!m) return null;
  const ad = m[1].startsWith('"') ? m[1].slice(1, -1).replace(/\\(["\\])/g, "$1") : m[1];
  return ad ? ad.toUpperCase() : null;
}

/**
 * Akış hâlinde g-code okuyup ısıtma planı çıkaran tarayıcı. Parça parça beslenir (indirme sürerken),
 * dosyanın tamamı bellekte tutulmaz.
 */
export class IsitmaPlanlayici {
  private kalan: Buffer = Buffer.alloc(0);
  private ofset = 0; // kalan'ın dosyadaki başlangıç baytı

  // Zaman çizelgesi (büyüyen diziler)
  private pos: number[] = [];
  private sn: number[] = [];
  private sahip: number[] = [];
  private sonNoktaSn = -Infinity;

  private parcalar: string[] = [];
  private parcaIdx = new Map<string, number>();
  private aktifParca = -1;

  // Hareket durumu
  private x = 0; private y = 0; private z = 0; private e = 0;
  private f = 0; // mm/dk
  private mutlakXYZ = true;
  private mutlakE = true;
  private toplamSn = 0;

  // Kafa durumu
  private aktifKafa = 0;
  /** kafa → bekleyen ön ısıtma (konum, nokta indeksi, süre) */
  private bekleyen = new Map<number, { pos: number; k: number; sn: number }>();
  /** kafa → son ön-ısıtma-DIŞI sıcaklık komutu (konum, nokta indeksi) */
  private sonAyar = new Map<number, { pos: number; k: number }>();
  private degisimler: KafaDegisimi[] = [];

  besle(parca: Buffer): void {
    const buf = this.kalan.length ? Buffer.concat([this.kalan, parca]) : parca;
    let bas = 0;
    for (;;) {
      const son = buf.indexOf(NL, bas);
      if (son < 0) break;
      this.satir(buf, bas, son, this.ofset + bas);
      bas = son + 1;
    }
    this.kalan = Buffer.from(buf.subarray(bas));
    this.ofset += bas;
  }

  bitir(): IsitmaPlani {
    if (this.kalan.length) {
      this.satir(this.kalan, 0, this.kalan.length, this.ofset);
      this.ofset += this.kalan.length;
      this.kalan = Buffer.alloc(0);
    }
    this.nokta(this.ofset);
    return {
      pos: Float64Array.from(this.pos),
      sn: Float64Array.from(this.sn),
      sahip: Int32Array.from(this.sahip),
      n: this.pos.length,
      parcalar: this.parcalar.slice(),
      degisimler: this.degisimler.slice(),
    };
  }

  /** Zaman çizelgesine nokta düş; indeksini döndür. */
  private nokta(p: number): number {
    this.pos.push(p);
    this.sn.push(this.toplamSn);
    this.sahip.push(this.aktifParca);
    this.sonNoktaSn = this.toplamSn;
    return this.pos.length - 1;
  }

  private satir(buf: Buffer, bas: number, son: number, p: number): void {
    // Baştaki boşlukları atla
    let i = bas;
    while (i < son && (buf[i] === 0x20 || buf[i] === 0x09)) i++;
    if (i >= son) return;
    const c = buf[i];
    // Yorum ve tanımadığımız her şey hızlıca geçilir.
    if (c !== 0x47 /* G */ && c !== 0x4d /* M */ && c !== 0x45 /* E */ && c !== 0x54 /* T */) return;

    if (c === 0x47) {
      const c2 = buf[i + 1];
      const c3 = buf[i + 2];
      const tekHane = c3 === 0x20 || c3 === 0x09 || i + 2 >= son || c3 === 0x0d || c3 === 0x3b;
      if (tekHane && (c2 === 0x30 || c2 === 0x31)) { this.dogru(buf.toString("latin1", i, son)); }
      else if (tekHane && (c2 === 0x32 || c2 === 0x33)) { this.yay(buf.toString("latin1", i, son), c2 === 0x32); }
      else if (tekHane && c2 === 0x34) { this.bekle(buf.toString("latin1", i, son)); }
      else {
        const s = buf.toString("latin1", i, Math.min(son, i + 8));
        if (/^G90\b/.test(s)) this.mutlakXYZ = true;
        else if (/^G91\b/.test(s)) this.mutlakXYZ = false;
        else if (/^G92\b/.test(s)) this.g92(buf.toString("latin1", i, son));
      }
      if (this.toplamSn - this.sonNoktaSn >= ADIM_SN) this.nokta(p + (son - bas) + 1);
      return;
    }

    const satir = buf.toString("latin1", i, son);
    if (c === 0x45) {
      if (satir.startsWith("EXCLUDE_OBJECT_START")) {
        const ad = parcaAdi(satir);
        if (ad == null) return;
        let idx = this.parcaIdx.get(ad);
        if (idx == null) { idx = this.parcalar.length; this.parcalar.push(ad); this.parcaIdx.set(ad, idx); }
        this.aktifParca = idx;
        this.nokta(p);
      } else if (satir.startsWith("EXCLUDE_OBJECT_END")) {
        this.aktifParca = -1;
        this.nokta(p);
      }
      return;
    }
    if (c === 0x54) {
      const m = /^T(\d+)\s*(?:;|$)/.exec(satir);
      if (m) this.aktifKafa = Number(m[1]);
      return;
    }
    // M…
    if (/^M83\b/.test(satir)) { this.mutlakE = false; return; }
    if (/^M82\b/.test(satir)) { this.mutlakE = true; return; }
    const m104 = /^M10([49])\b/.exec(satir);
    if (!m104) return;
    const w = kelimeler(satir);
    const s = w.S;
    if (s == null) return;
    const t = w.T;
    const kafa = t == null ? this.aktifKafa : Math.round(t);
    const yorum = satir.indexOf(";") >= 0 ? satir.slice(satir.indexOf(";")) : "";
    // Bizim kopyaya eklediğimiz telafi satırı: plan dilimleyicinin ÖZGÜN ön ısıtmasından çıkar,
    // yoksa baskı sürerken iptal edilen başka bir parça için hesap iki kez öne çekilirdi.
    if (yorum.includes(TELAFI_IMI)) return;
    if (m104[1] === "4") {
      const onIsitma = /preheat/i.test(yorum);
      const k = this.nokta(p);
      if (onIsitma && t != null) {
        const sm = /time:\s*(\d+(?:\.\d+)?)\s*s/i.exec(yorum);
        // Aynı değişim için birden çok ön ısıtma adımı varsa EN ERKENİ esas alınır.
        if (!this.bekleyen.has(kafa)) this.bekleyen.set(kafa, { pos: p, k, sn: sm ? Number(sm[1]) : 30 });
      } else {
        this.sonAyar.set(kafa, { pos: p, k });
        // Ön ısıtmadan SONRA soğutma geldiyse o ön ısıtma artık geçersiz.
        this.bekleyen.delete(kafa);
      }
      return;
    }
    // M109: yalnız dilimleyicinin ön ısıttığı kafa değişimleri ilgilendirir.
    if (t == null) return;
    const on = this.bekleyen.get(kafa);
    const k = this.nokta(p);
    if (on) {
      const alt = this.sonAyar.get(kafa);
      this.degisimler.push({
        pos: p, kafa, sicaklik: s,
        onIsitmaPos: on.pos, onIsitmaSn: on.sn,
        altSinirPos: alt?.pos ?? -1,
        kM109: k, kOnIsitma: on.k, kAltSinir: alt?.k ?? -1,
      });
    }
    this.bekleyen.delete(kafa);
  }

  private dogru(satir: string): void {
    const { X, Y, Z, E, F: fx } = kelimeler(satir);
    if (fx != null && fx > 0) this.f = fx;
    const nx = X == null ? this.x : this.mutlakXYZ ? X : this.x + X;
    const ny = Y == null ? this.y : this.mutlakXYZ ? Y : this.y + Y;
    const nz = Z == null ? this.z : this.mutlakXYZ ? Z : this.z + Z;
    const eRel = !this.mutlakXYZ || !this.mutlakE;
    const ne = E == null ? this.e : eRel ? this.e + E : E;
    const d = Math.hypot(nx - this.x, ny - this.y, nz - this.z);
    const yol = d > 0 ? d : Math.abs(ne - this.e);
    if (yol > 0 && this.f > 0) this.toplamSn += yol / (this.f / 60);
    this.x = nx; this.y = ny; this.z = nz; this.e = ne;
  }

  private yay(satir: string, saatYonu: boolean): void {
    const w = kelimeler(satir);
    const { X, Y, Z, E, F: fx } = w;
    if (fx != null && fx > 0) this.f = fx;
    const I = w.I ?? 0, J = w.J ?? 0;
    const nx = X == null ? this.x : this.mutlakXYZ ? X : this.x + X;
    const ny = Y == null ? this.y : this.mutlakXYZ ? Y : this.y + Y;
    const nz = Z == null ? this.z : this.mutlakXYZ ? Z : this.z + Z;
    const eRel = !this.mutlakXYZ || !this.mutlakE;
    const ne = E == null ? this.e : eRel ? this.e + E : E;
    const cx = this.x + I, cy = this.y + J;
    const r = Math.hypot(I, J);
    let a0 = Math.atan2(this.y - cy, this.x - cx);
    let a1 = Math.atan2(ny - cy, nx - cx);
    if (saatYonu) [a0, a1] = [a1, a0];
    let tarama = a1 - a0;
    while (tarama <= 1e-9) tarama += 2 * Math.PI;
    const yol = Math.hypot(r * tarama, nz - this.z);
    if (yol > 0 && this.f > 0) this.toplamSn += yol / (this.f / 60);
    this.x = nx; this.y = ny; this.z = nz; this.e = ne;
  }

  private bekle(satir: string): void {
    const { P, S } = kelimeler(satir);
    if (P != null && P > 0) this.toplamSn += P / 1000;
    else if (S != null && S > 0) this.toplamSn += S;
  }

  private g92(satir: string): void {
    const { X, Y, Z, E } = kelimeler(satir);
    if (X != null) this.x = X;
    if (Y != null) this.y = Y;
    if (Z != null) this.z = Z;
    if (E != null) this.e = E;
  }
}

/** Testler ve küçük dosyalar için: tamamı elde olan g-code'dan plan. */
export function isitmaPlaniCikar(gcode: Buffer | string): IsitmaPlani {
  const p = new IsitmaPlanlayici();
  p.besle(typeof gcode === "string" ? Buffer.from(gcode, "latin1") : gcode);
  return p.bitir();
}

/**
 * İptal edilen parçalara göre ısıtmanın öne çekilmesi gereken kafa değişimleri.
 * `iptal`: Klipper'ın `exclude_object.excluded_objects` listesi (harf duyarsız eşlenir).
 */
export function isitmaAtislari(plan: IsitmaPlani, iptal: readonly string[]): IsitmaAtisi[] {
  if (!iptal.length || !plan.degisimler.length) return [];
  const iptalSet = new Set(iptal.map((a) => a.toUpperCase()));
  const iptalIdx = new Set<number>();
  plan.parcalar.forEach((ad, i) => { if (iptalSet.has(ad)) iptalIdx.add(i); });
  if (!iptalIdx.size) return [];

  // Etkin süre: iptal edilen parçaların aralıkları sayılmaz.
  const etkin = new Float64Array(plan.n);
  for (let k = 0; k + 1 < plan.n; k++) {
    const dt = plan.sn[k + 1] - plan.sn[k];
    etkin[k + 1] = etkin[k] + (plan.sahip[k] >= 0 && iptalIdx.has(plan.sahip[k]) ? 0 : dt);
  }

  const sonuc: IsitmaAtisi[] = [];
  for (const d of plan.degisimler) {
    const W = plan.sn[d.kM109] - plan.sn[d.kOnIsitma];
    const kalan = etkin[d.kM109] - etkin[d.kOnIsitma];
    const kayip = W - kalan;
    if (!(W > 0) || kayip < ESIK_SN) continue;
    const hedef = etkin[d.kM109] - W * PAY_ORAN - PAY_SN;
    // etkin[k] <= hedef olan EN BÜYÜK k (etkin azalmaz → ikili arama). Yoksa dosyanın başı.
    let lo = 0, hi = d.kM109, bulunan = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (etkin[mid] <= hedef) { bulunan = mid; lo = mid + 1; } else hi = mid - 1;
    }
    let atisPos = plan.pos[bulunan];
    // Soğutmadan önce ısıtmak işe yaramaz (soğutma onu geri alır) → soğutmanın hemen ardı.
    if (d.altSinirPos >= 0 && atisPos <= d.altSinirPos) atisPos = d.altSinirPos + 1;
    if (atisPos >= d.onIsitmaPos) continue; // dilimleyicinin kendi komutundan daha erken olamıyor
    sonuc.push({ atisPos, onIsitmaPos: d.onIsitmaPos, m109Pos: d.pos, kafa: d.kafa, sicaklik: d.sicaklik, kayipSn: Math.round(kayip * 10) / 10 });
  }
  return sonuc;
}

/**
 * Dosyanın sonundaki dilimleyici ayarlarından: bu baskıda boştaki kafa soğutuluyor ve ön ısıtma
 * zamanlanıyor mu? Değilse dosyayı indirmeye gerek yok (bekleme bu yüzden oluşmaz).
 */
export function onIsitmaKullaniyorMu(kuyruk: string): boolean {
  const ooze = /^;\s*ooze_prevention\s*=\s*(\d)/m.exec(kuyruk);
  const sure = /^;\s*preheat_time\s*=\s*(\d+(?:\.\d+)?)/m.exec(kuyruk);
  if (!ooze || ooze[1] !== "1" || !sure || !(Number(sure[1]) > 0)) return false;
  /**
   * Ayar U1 profilinde HEP açık geliyor — tek renkli baskıda da (ölçüldü: U1 Alt'taki tek kafalı
   * dosyada `ooze_prevention = 1`). Kafa değişimi yoksa bekleme de yok; dosyayı boşuna indirme.
   * Orca kullanılan her filamentin miktarını yazar; birden azı sıfırdan büyükse tek kafa demektir.
   */
  const degisim = /^;\s*total filament change\s*=\s*(\d+)/m.exec(kuyruk);
  if (degisim && Number(degisim[1]) === 0) return false;
  const kullanim = /^;\s*filament used \[mm\]\s*=\s*(.+)$/m.exec(kuyruk);
  if (kullanim) {
    const dolu = kullanim[1].split(",").filter((v) => Number(v.trim()) > 0).length;
    if (dolu <= 1) return false;
  }
  return true;
}
