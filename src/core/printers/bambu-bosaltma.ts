/**
 * SEÇİLMEYEN PARÇAYI DOSYADA BOŞALT (Bambu).
 *
 * Atlama komutu (`skip_objects`) ancak ilk katman başladıktan sonra gönderilebiliyor
 * (bambu-atlama.ts): daha önce giden komutu yazıcı uygulamıyor. İlk katmanda seçilmeyen parça
 * sırada önce geliyorsa komut ulaşana kadar o parçanın ilk katmanından bir parça basılıyor ve
 * tabladan ayrıca temizlenmesi gerekiyordu (6 Ara 2026, A1 Eski).
 *
 * Çözüm: yazıcıya giden 3MF'in plaka gcode'unda seçilmeyen parçaların bloklarındaki
 * (`; start printing object, unique label id: N` … `; stop printing object`) BASKI hareketlerinden
 * filament (E) kaldırılır. Kafa komut ulaşmadan o bloğa girse bile filament akmaz; komut ulaşınca
 * yazıcı bloğu zaten bütünüyle geçer.
 *
 * Kurallar — gerçek dosyalarda ölçüldü (6 Ara 2026; A1 ve A2L, tek ve çok renk, 12 dosya):
 *  - Parça baskısının tamamı bloklar içinde; renk değişimi (M620…M621) blok DIŞINDA.
 *    Yine de bir blok içinde renk değişimi görülürse oraya dokunulmaz (temizleme hareketleri).
 *  - Bambu gcode'u göreli E kullanıyor (M83). Mutlak E (M82) görülürse dosyaya DOKUNULMAZ:
 *    orada E silmek, sonraki hareketin aradaki farkı tek seferde basmasına (topak) yol açar.
 *  - Yalnız X/Y/I/J içeren ve E'si POZİTİF G0-G3 satırlarından ` E…` kelimesi silinir. Geri
 *    çekme (E<0, silme hareketleri dahil) ve yalnız-E hareketleri (geri çekmeyi geri alma)
 *    KORUNUR → bloktan çıkışta filamentin konumu özgün dosyadakiyle aynı; sonraki parça eksik ya
 *    da fazla filamentle başlamaz.
 *  - Satır sayısı DEĞİŞMEZ: yazıcının bildirdiği `mc_print_line_number` ve satır dizini
 *    (bambu-atlama) özgün dosyayla aynı kalır.
 *  - `Metadata/plate_N.gcode.md5` (gcode'un md5'i, gerçek dosyalarda BÜYÜK harf) yeni gcode'un
 *    md5'iyle aynı harf büyüklüğünde güncellenir. gcode'un md5'i başka hiçbir girişte geçmiyor.
 *  - Zip yeniden yazılırken öteki girişler SIKIŞTIRILMIŞ hâlleriyle kopyalanır; yalnız gcode yeniden
 *    sıkıştırılır ve bu iş zlib iş parçacığında yapılır — 425 MB'lık plakalar var, sunucu donmasın.
 *    Gerçek dosyalar "veri tanımlayıcı" bayrağıyla (bit 3) yazılmış: yerel başlıkta boyut yok,
 *    değerler merkez dizinden okunur; yeni dosyada bayrak kalkar, boyutlar başlığa yazılır.
 *  - Desteklenmeyen her durumda (zip64, şifreli giriş, gcode yok, eşleşen blok yok) `null` döner:
 *    özgün dosya gönderilir, atlama komutu yine çalışır.
 */

import { promisify } from "node:util";
import zlib from "node:zlib";
import crypto from "node:crypto";

const inflateRaw = promisify(zlib.inflateRaw);
const deflateRaw = promisify(zlib.deflateRaw);

// ── 1) gcode: blok içindeki baskı hareketlerinden filamenti kaldır ──────────────────────────────

const BLOK_BAS = Buffer.from("; start printing object, unique label id: ", "latin1");
const BLOK_SON = Buffer.from("; stop printing object", "latin1");
const LF = 0x0a;
const BOSLUK = 0x20;
const NOKTALI_VIRGUL = 0x3b;
const CR = 0x0d;

const rakamMi = (c: number) => c >= 0x30 && c <= 0x39;

/** `\nM82`/`\nM83` (ya da dosya başında) — ardından rakam gelmeyen (M820 değil) bir komut var mı? */
function komutVarMi(veri: Buffer, komut: string): boolean {
  const aranan = Buffer.from(komut, "latin1");
  let i = 0;
  while (i < veri.length) {
    const k = veri.indexOf(aranan, i);
    if (k < 0) return false;
    const satirBasi = k === 0 || veri[k - 1] === LF;
    const sonraki = veri[k + aranan.length];
    if (satirBasi && (sonraki === undefined || !rakamMi(sonraki))) return true;
    i = k + 1;
  }
  return false;
}

export interface BosaltmaSonucu {
  /** Değiştirilmiş gcode (girdi tamponunun başı — yerinde sıkıştırıldı). */
  veri: Buffer;
  /** Filamenti kaldırılan hareket sayısı. */
  kaldirilan: number;
  /** Dosyada bloğu bulunan (ve boşaltılan) kimlikler. */
  bulunan: number[];
}

/**
 * Seçilen kimliklerin bloklarında, baskı hareketlerinden ` E…` kelimesini siler.
 * DİKKAT: girdi tamponu YERİNDE değiştirilir (425 MB'lık plakada ikinci kopya açılmasın).
 * Dokunulacak bir şey yoksa ya da dosya mutlak E kullanıyorsa `null`.
 */
export function bloklardanFilamentiKaldir(gcode: Buffer, idler: ReadonlySet<number>): BosaltmaSonucu | null {
  if (!idler.size) return null;
  if (komutVarMi(gcode, "M82") || !komutVarMi(gcode, "M83")) return null;

  const uzunluk = gcode.length;
  let w = 0; // yazma imleci (yerinde sıkıştırma)
  let r = 0; // henüz kopyalanmamış ilk bayt
  let kaldirilan = 0;
  const bulunan = new Set<number>();

  /** [bas, son) aralığını çıkar. */
  const kes = (bas: number, son: number) => {
    if (bas > r) {
      if (w !== r) gcode.copyWithin(w, r, bas);
      w += bas - r;
    }
    r = son;
  };

  const satirlariBosalt = (bas: number, son: number) => {
    let p = bas;
    let renkDegisimi = false;
    while (p < son) {
      let e = gcode.indexOf(LF, p);
      if (e < 0 || e > son) e = son;
      const c0 = gcode[p];
      if (c0 === 0x4d /* M */ && gcode[p + 1] === 0x36 && gcode[p + 2] === 0x32 && gcode[p + 4] === BOSLUK) {
        if (gcode[p + 3] === 0x30) renkDegisimi = true; //  M620 …
        else if (gcode[p + 3] === 0x31) renkDegisimi = false; // M621 …
      } else if (
        !renkDegisimi && c0 === 0x47 /* G */ &&
        gcode[p + 1] >= 0x30 && gcode[p + 1] <= 0x33 && gcode[p + 2] === BOSLUK
      ) {
        // Kod kısmı: yorumdan (;) ya da satır sonundan önce.
        let kodSonu = p + 3;
        while (kodSonu < e && gcode[kodSonu] !== NOKTALI_VIRGUL && gcode[kodSonu] !== CR) kodSonu++;
        let konumlu = false;
        let eBas = -1;
        let eSon = -1;
        let eNegatif = false;
        for (let k = p + 2; k < kodSonu - 1; k++) {
          if (gcode[k] !== BOSLUK) continue;
          const harf = gcode[k + 1];
          if (harf === 0x58 || harf === 0x59 || harf === 0x49 || harf === 0x4a) konumlu = true; // X Y I J
          else if (harf === 0x45 /* E */) {
            eBas = k;
            let q = k + 2;
            eNegatif = gcode[q] === 0x2d; // -
            if (eNegatif || gcode[q] === 0x2b) q++;
            while (q < kodSonu && (rakamMi(gcode[q]) || gcode[q] === 0x2e)) q++;
            eSon = q;
          }
        }
        if (konumlu && eBas >= 0 && !eNegatif) {
          kes(eBas, eSon);
          kaldirilan++;
        }
      }
      p = e + 1;
    }
  };

  let i = 0;
  while (i < uzunluk) {
    const b = gcode.indexOf(BLOK_BAS, i);
    if (b < 0) break;
    if (b > 0 && gcode[b - 1] !== LF) { i = b + 1; continue; }
    let k = b + BLOK_BAS.length;
    let id = 0;
    let rakamVar = false;
    while (k < uzunluk && rakamMi(gcode[k])) { id = id * 10 + (gcode[k] - 0x30); k++; rakamVar = true; }
    let satirSonu = gcode.indexOf(LF, k);
    if (satirSonu < 0) satirSonu = uzunluk;
    // Blok sonu: ilk "stop" — bozuk dosyada bir sonraki "start"tan öteye taşma.
    const dur = gcode.indexOf(BLOK_SON, satirSonu);
    const sonrakiBas = gcode.indexOf(BLOK_BAS, satirSonu);
    let blokSonu = dur < 0 ? uzunluk : dur;
    if (sonrakiBas >= 0 && sonrakiBas < blokSonu) blokSonu = sonrakiBas;
    if (rakamVar && idler.has(id)) {
      bulunan.add(id);
      satirlariBosalt(satirSonu + 1, blokSonu);
    }
    i = Math.max(blokSonu, satirSonu + 1);
  }

  if (!kaldirilan) return null;
  if (r < uzunluk) {
    if (w !== r) gcode.copyWithin(w, r, uzunluk);
    w += uzunluk - r;
  }
  return { veri: gcode.subarray(0, w), kaldirilan, bulunan: [...bulunan] };
}

// ── 2) zip: yalnız gcode ve md5 girişleri yenilenir ─────────────────────────────────────────────

interface ZipGirisi {
  adBayt: Buffer;
  ad: string;
  surumYapan: number;
  bayrak: number;
  yontem: number;
  saat: number;
  tarih: number;
  crc: number;
  sikisik: number;
  acik: number;
  icOz: number;
  disOz: number;
  yerelOfset: number;
}

const U32_TAVAN = 0xffffffff;

function zipGirisleri(z: Buffer): ZipGirisi[] | null {
  let son = -1;
  for (let i = z.length - 22; i >= Math.max(0, z.length - 22 - 0xffff); i--) {
    if (z.readUInt32LE(i) === 0x06054b50) { son = i; break; }
  }
  if (son < 0) return null;
  const adet = z.readUInt16LE(son + 10);
  const dizinOfset = z.readUInt32LE(son + 16);
  if (adet === 0xffff || dizinOfset === U32_TAVAN) return null; // zip64
  const girisler: ZipGirisi[] = [];
  let p = dizinOfset;
  for (let n = 0; n < adet; n++) {
    if (p + 46 > z.length || z.readUInt32LE(p) !== 0x02014b50) return null;
    const bayrak = z.readUInt16LE(p + 8);
    const adUz = z.readUInt16LE(p + 28);
    const ekUz = z.readUInt16LE(p + 30);
    const notUz = z.readUInt16LE(p + 32);
    const g: ZipGirisi = {
      surumYapan: z.readUInt16LE(p + 4),
      bayrak,
      yontem: z.readUInt16LE(p + 10),
      saat: z.readUInt16LE(p + 12),
      tarih: z.readUInt16LE(p + 14),
      crc: z.readUInt32LE(p + 16),
      sikisik: z.readUInt32LE(p + 20),
      acik: z.readUInt32LE(p + 24),
      icOz: z.readUInt16LE(p + 36),
      disOz: z.readUInt32LE(p + 38),
      yerelOfset: z.readUInt32LE(p + 42),
      adBayt: Buffer.from(z.subarray(p + 46, p + 46 + adUz)),
      ad: z.toString("utf8", p + 46, p + 46 + adUz),
    };
    if (bayrak & 0x0001) return null; // şifreli
    if (g.sikisik === U32_TAVAN || g.acik === U32_TAVAN || g.yerelOfset === U32_TAVAN) return null; // zip64
    girisler.push(g);
    p += 46 + adUz + ekUz + notUz;
  }
  return girisler;
}

/** Girişin sıkıştırılmış baytları (yerel başlığın kendi ad/ek uzunluklarıyla). */
function hamVeri(z: Buffer, g: ZipGirisi): Buffer | null {
  const lo = g.yerelOfset;
  if (lo + 30 > z.length || z.readUInt32LE(lo) !== 0x04034b50) return null;
  const bas = lo + 30 + z.readUInt16LE(lo + 26) + z.readUInt16LE(lo + 28);
  if (bas + g.sikisik > z.length) return null;
  return z.subarray(bas, bas + g.sikisik);
}

let crcTablosu: Int32Array | null = null;
function crc32(veri: Uint8Array): number {
  const yerel = (zlib as { crc32?: (d: Uint8Array) => number }).crc32;
  if (typeof yerel === "function") return yerel(veri) >>> 0;
  if (!crcTablosu) {
    crcTablosu = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTablosu[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < veri.length; i++) c = crcTablosu[(c ^ veri[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

interface YazilacakGiris {
  g: ZipGirisi;
  veri: Buffer; // sıkıştırılmış
  yontem: number;
  crc: number;
  acik: number;
}

function zipYaz(girisler: YazilacakGiris[]): Buffer | null {
  const parcalar: Buffer[] = [];
  const dizin: Buffer[] = [];
  let ofset = 0;
  for (const { g, veri, yontem, crc, acik } of girisler) {
    if (ofset > U32_TAVAN || veri.length > U32_TAVAN || acik > U32_TAVAN) return null;
    const bayrak = g.bayrak & ~0x0008; // veri tanımlayıcı yok: boyutlar başlıkta
    const yerel = Buffer.alloc(30);
    yerel.writeUInt32LE(0x04034b50, 0);
    yerel.writeUInt16LE(20, 4);
    yerel.writeUInt16LE(bayrak, 6);
    yerel.writeUInt16LE(yontem, 8);
    yerel.writeUInt16LE(g.saat, 10);
    yerel.writeUInt16LE(g.tarih, 12);
    yerel.writeUInt32LE(crc, 14);
    yerel.writeUInt32LE(veri.length, 18);
    yerel.writeUInt32LE(acik, 22);
    yerel.writeUInt16LE(g.adBayt.length, 26);
    yerel.writeUInt16LE(0, 28);
    const merkez = Buffer.alloc(46);
    merkez.writeUInt32LE(0x02014b50, 0);
    merkez.writeUInt16LE(g.surumYapan, 4);
    merkez.writeUInt16LE(20, 6);
    merkez.writeUInt16LE(bayrak, 8);
    merkez.writeUInt16LE(yontem, 10);
    merkez.writeUInt16LE(g.saat, 12);
    merkez.writeUInt16LE(g.tarih, 14);
    merkez.writeUInt32LE(crc, 16);
    merkez.writeUInt32LE(veri.length, 20);
    merkez.writeUInt32LE(acik, 24);
    merkez.writeUInt16LE(g.adBayt.length, 28);
    merkez.writeUInt16LE(g.icOz, 36);
    merkez.writeUInt32LE(g.disOz, 38);
    merkez.writeUInt32LE(ofset, 42);
    parcalar.push(yerel, g.adBayt, veri);
    dizin.push(merkez, g.adBayt);
    ofset += 30 + g.adBayt.length + veri.length;
  }
  const dizinUz = dizin.reduce((t, b) => t + b.length, 0);
  if (ofset > U32_TAVAN || girisler.length >= 0xffff) return null;
  const sonKayit = Buffer.alloc(22);
  sonKayit.writeUInt32LE(0x06054b50, 0);
  sonKayit.writeUInt16LE(girisler.length, 8);
  sonKayit.writeUInt16LE(girisler.length, 10);
  sonKayit.writeUInt32LE(dizinUz, 12);
  sonKayit.writeUInt32LE(ofset, 16);
  return Buffer.concat([...parcalar, ...dizin, sonKayit]);
}

/** Seçim hazırlanırken yalnız plaka ve doğrulanmış metaverileri açılır.
 * Diğer girdiler hiç açılmadan kendi sıkıştırılmış biçimlerinde kalır. */
export function bambuPlakaArsivi(dosya: Buffer) {
  const entries = zipGirisleri(dosya);
  if (!entries || new Set(entries.map((g) => g.ad.toLowerCase())).size !== entries.length) return null;
  const plates = entries.filter((g) => /\.gcode$/i.test(g.ad));
  if (plates.length !== 1 || !/^Metadata\/plate_\d+\.gcode$/.test(plates[0].ad)) return null;
  return {
    path: plates[0].ad,
    async read(name: string, limit = 2 * 1024 * 1024) {
      const g = entries.find((x) => x.ad === name);
      if (!g || g.acik > limit || (g.yontem !== 0 && g.yontem !== 8)) return null;
      const raw = hamVeri(dosya, g);
      if (!raw) return null;
      const data = g.yontem === 8 ? await inflateRaw(raw, { maxOutputLength: limit }) : raw;
      return data.length === g.acik && crc32(data) === g.crc ? data : null;
    },
    async write(changes: Map<string, Buffer>) {
      const output: YazilacakGiris[] = [];
      for (const g of entries) {
        const data = changes.get(g.ad);
        const veri = data ? (g.yontem === 8 ? await deflateRaw(data) : data) : hamVeri(dosya, g);
        if (!veri) return null;
        output.push({ g, veri, yontem: g.yontem, crc: data ? crc32(data) : g.crc, acik: data?.length ?? g.acik });
      }
      return zipYaz(output);
    },
  };
}

/**
 * Yazıcıya gidecek 3MF: seçilmeyen parçaların filamenti kaldırılmış hâli.
 * `gcodeYolu`: plaka gcode'unun zip içindeki adı (örn. `Metadata/plate_1.gcode`).
 * Yapılacak bir şey yoksa ya da dosya desteklenmiyorsa `null` (özgün dosya gönderilir).
 */
export async function secilmeyenParcalariBosalt(
  dosya: Buffer,
  gcodeYolu: string,
  idler: readonly number[],
): Promise<{ veri: Buffer; kaldirilan: number; bulunan: number[] } | null> {
  if (!idler.length) return null;
  const girisler = zipGirisleri(dosya);
  if (!girisler) return null;
  const gGiris = girisler.find((g) => g.ad === gcodeYolu);
  if (!gGiris || (gGiris.yontem !== 0 && gGiris.yontem !== 8)) return null;
  const ham = hamVeri(dosya, gGiris);
  if (!ham) return null;
  // Yerinde değiştirileceği için saklanan (sıkıştırılmamış) giriş KOPYALANIR.
  const gcode = gGiris.yontem === 8 ? await inflateRaw(ham) : Buffer.from(ham);
  if (gcode.length !== gGiris.acik) return null;

  const sonuc = bloklardanFilamentiKaldir(gcode, new Set(idler));
  if (!sonuc) return null;

  const yeniGcode = sonuc.veri;
  const md5Giris = girisler.find((g) => g.ad === `${gcodeYolu}.md5`);
  let md5Metni: Buffer | null = null;
  if (md5Giris) {
    const eskiHam = hamVeri(dosya, md5Giris);
    if (!eskiHam || (md5Giris.yontem !== 0 && md5Giris.yontem !== 8)) return null;
    const eski = md5Giris.yontem === 8 ? await inflateRaw(eskiHam) : eskiHam;
    const hex = crypto.createHash("md5").update(yeniGcode).digest("hex");
    md5Metni = Buffer.from(/[A-F]/.test(eski.toString("latin1")) ? hex.toUpperCase() : hex, "latin1");
  }

  const yeniSikisik = await deflateRaw(yeniGcode);
  const yazilacak: YazilacakGiris[] = [];
  for (const g of girisler) {
    if (g === gGiris) {
      yazilacak.push({ g, veri: yeniSikisik, yontem: 8, crc: crc32(yeniGcode), acik: yeniGcode.length });
    } else if (g === md5Giris && md5Metni) {
      yazilacak.push({ g, veri: md5Metni, yontem: 0, crc: crc32(md5Metni), acik: md5Metni.length });
    } else {
      const ham2 = hamVeri(dosya, g);
      if (!ham2) return null;
      yazilacak.push({ g, veri: ham2, yontem: g.yontem, crc: g.crc, acik: g.acik });
    }
  }
  const veri = zipYaz(yazilacak);
  if (!veri) return null;
  return { veri, kaldirilan: sonuc.kaldirilan, bulunan: sonuc.bulunan };
}
