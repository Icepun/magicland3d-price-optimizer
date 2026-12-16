import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { getR2Config, openObjectStream } from "@/lib/r2";
import path from "node:path";
import zlib from "node:zlib";
import { prisma } from "@/lib/prisma";
import { processSingleton } from "@/core/printers/process-singleton";
import { getUserDataDir } from "@/lib/storage";
import { resolveModelFileLocal } from "@/lib/model-files";
import { zipDizini } from "@/lib/slicer-preview";
import { GcodeScanner, ModelCokBuyukHatasi, encodeVizPack } from "./parse-gcode";
import { decodeVizPack, PACK_ANAHTAR_ETIKETI } from "./viz-pack";

/**
 * Sunucu tarafı "viz-pack" üreticisi.
 *
 * NEDEN SUNUCUDA: dosyalar R2'de duruyor. Eski akışta 178 MB'lık gcode olduğu gibi tarayıcıya
 * indiriliyordu (ölçüldü: 24 sn) ve worker 180 sn'lik zaman aşımına yaklaşıyordu. Artık dosya
 * BİR KEZ burada akışla taranıp ~15 MB'lık pakete dönüşür, paket diske yazılır; sonraki
 * açılışlar R2'ye hiç gitmez.
 *
 * ⚠️ Bu süreç veritabanı sorgularıyla ve TÜM uygulama sunucusuyla aynı olay döngüsünü paylaşır.
 * Bu yüzden: (1) dosya hiçbir zaman tümüyle belleğe açılmaz — .3mf içindeki plaka gcode'u da
 * akışla çözülür (sıkıştırma çözücü iş parçacığı havuzunda çalışır), (2) her parçadan sonra olay
 * döngüsüne nefes aldırılır, (3) önizleme için fazla büyük dosya bir kez işaretlenir ve bir daha
 * taranmaz. 29 Eyl 2026: 106 MB'lık bir .3mf (içinde 425 MB gcode, 50'li anahtarlık) eski
 * tarayıcıda saatlerce bitmedi ve uygulamayı tamamen dondurdu.
 */

const CACHE_DIR_NAME = "viz-packs";
const CHUNK = 256 * 1024;
/**
 * Paket önbelleği BOYUTLA sınırlanır (eskiden 40 dosya). 19 Kas 2026 ölçümü: klasörde tam 40 paket
 * vardı ve hepsi son 2,2 günde kullanılmıştı; son 3 günde 67 farklı dosya basıldı → yeniden basılan
 * dosya her seferinde baştan indirilip taranıyordu. Paketlerin ortalaması ~2,6 MB; 600 MB ≈ 230 paket.
 * Çok büyük tek paket sınırı zaten AZAMI_PAKET_BAYT.
 */
const ONBELLEK_AZAMI_BAYT = 600 * 1024 * 1024;
/** Boyut sınırına bakmadan en az bu kadar son paket tutulur. */
const ONBELLEK_ASGARI_DOSYA = 40;
/** Bundan büyük paket ne kartta ne telefonda rahat çizilir → "çok büyük" sayılır. */
export const AZAMI_PAKET_BAYT = 40 * 1024 * 1024;

export interface PackResult {
  bytes: Uint8Array<ArrayBuffer>;
  /** Diskteki paketten mi geldi (yeniden taranmadı)? */
  fromCache: boolean;
  cacheKey: string;
}

function cacheDir(): string {
  const dir = path.join(getUserDataDir(), CACHE_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Paket anahtarı — istemcideki IndexedDB anahtarıyla AYNI kural (md5 ilk 10 hex).
 * Sonunda paket biçim sürümü var: biçim değişince eski diskteki paketler ARTIK OKUNMAZ,
 * yeniden üretilir. (Sürüm 1 paketleri hizalama hatası yüzünden çözülemiyordu ve `fs.existsSync`
 * onları sonsuza dek geri veriyordu → dosya bir daha asla açılamıyordu.)
 */
export function packCacheKey(mf: { id: string; contentMd5?: string | null; sizeBytes?: number | null }): string {
  const base = mf.contentMd5 && /^[0-9a-f]{32}$/i.test(mf.contentMd5)
    ? `md5-${mf.contentMd5.slice(0, 10).toLowerCase()}`
    : `file-${mf.id}-${mf.sizeBytes ?? 0}`;
  return `${base}-${PACK_ANAHTAR_ETIKETI}`;
}

/** "Önizleme için çok büyük" işareti — dosya bir daha taranmasın (her deneme dakikalar sürerdi). */
function buyukIsaretYolu(dir: string, key: string): string {
  return path.join(dir, `${key}.buyuk`);
}

/** Bu dosya daha önce "önizleme için çok büyük" diye işaretlendi mi? (Ucuz: tek dosya varlığı.) */
export function vizPaketiCokBuyuk(mf: { id: string; contentMd5?: string | null; sizeBytes?: number | null }): boolean {
  try {
    return fs.existsSync(buyukIsaretYolu(cacheDir(), packCacheKey(mf)));
  } catch {
    return false;
  }
}

/** Olay döngüsüne nefes aldır — tarama sırasında veritabanı sorguları aç kalmasın. */
function breathe(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

/**
 * .3mf (zip) içindeki EN BÜYÜK plaka gcode'unu akışla tara.
 *
 * Eskiden dosyanın tamamı okunup `unzipSync` ile plaka BELLEKTE açılıyordu: 425 MB'lık plaka
 * hem o kadar bellek hem de olay döngüsünü saniyelerce kilitleyen tek bir eşzamanlı çağrı
 * demekti. Artık yalnız zip dizini okunur, plaka verisi diskten parça parça çözülür.
 */
async function scan3mfToPack(file: string, fileSize: number): Promise<Uint8Array<ArrayBuffer>> {
  const fd = await fs.promises.open(file, "r");
  let plaka: { veriBas: number; sikisik: number; yontem: number; acik: number } | null = null;
  try {
    const oku = async (a: number, b: number): Promise<Buffer> => {
      const uz = Math.max(0, b - a + 1);
      const buf = Buffer.alloc(uz);
      const { bytesRead } = await fd.read(buf, 0, uz, a);
      return buf.subarray(0, bytesRead);
    };
    const girdiler = (await zipDizini(oku, fileSize)) ?? [];
    const plakalar = girdiler
      .filter((g) => /^Metadata\/plate_\d+\.gcode$/i.test(g.ad))
      .sort((a, b) => b.sikisikBoyut - a.sikisikBoyut);
    const g = plakalar[0];
    if (!g) throw new Error("3MF içinde plaka gcode'u yok (dilimlenmiş .3mf olmalı)");
    const yerelBas = await oku(g.yerelOfset, g.yerelOfset + 29);
    if (yerelBas.length < 30) throw new Error("3MF okunamadı");
    plaka = {
      veriBas: g.yerelOfset + 30 + yerelBas.readUInt16LE(26) + yerelBas.readUInt16LE(28),
      sikisik: g.sikisikBoyut,
      yontem: g.yontem,
      acik: g.acikBoyut,
    };
  } finally {
    await fd.close();
  }
  if (plaka.yontem !== 0 && plaka.yontem !== 8) throw new Error("3MF sıkıştırması tanınmadı");

  const kaynak = fs.createReadStream(file, {
    start: plaka.veriBas,
    end: plaka.veriBas + plaka.sikisik - 1,
    highWaterMark: CHUNK,
  });
  const cozucu = plaka.yontem === 8 ? zlib.createInflateRaw({ chunkSize: CHUNK }) : null;
  if (cozucu) kaynak.on("error", (err) => cozucu.destroy(err));
  const akis = cozucu ? kaynak.pipe(cozucu) : kaynak;
  const scanner = new GcodeScanner({ fileSize: plaka.acik });
  try {
    for await (const parca of akis) {
      scanner.push(parca as Buffer);
      await breathe();
    }
  } finally {
    kaynak.destroy();
    cozucu?.destroy();
  }
  if (scanner.bytesScanned !== plaka.acik) throw new Error("3MF plaka verisi eksik");
  return new Uint8Array(encodeVizPack(scanner.finish()));
}

/**
 * Düz G-code'u R2'den gelirken tara. Yalnız rastgele erişim gerektiren ZIP için
 * geçici dosya açılır. Türü uzantı yerine ilk iki bayttan belirle.
 */
async function scanCloudToPack(key: string, declaredSize: number): Promise<Uint8Array<ArrayBuffer>> {
  const cfg = await getR2Config();
  if (!cfg) throw new Error("Bulut depolama (R2) ayarlı değil — Ayarlar → Cloud Depolama'dan gir.");
  const { body, size } = await openObjectStream(key, cfg);
  const beklenen = size || declaredSize;
  let scanner: GcodeScanner | undefined;
  let zip: fs.promises.FileHandle | undefined;
  let tmp: string | undefined;
  let ilkBayt: number | undefined;
  let okunan = 0;
  let tur = 0;
  try {
    for await (const chunk of body) {
      if (!chunk.length) continue;
      okunan += chunk.length;
      if (!scanner && !zip) {
        if (ilkBayt === undefined && chunk.length === 1) {
          ilkBayt = chunk[0];
          continue;
        }
        const pk = ilkBayt === undefined
          ? chunk[0] === 0x50 && chunk[1] === 0x4b
          : ilkBayt === 0x50 && chunk[0] === 0x4b;
        if (pk) {
          const hedef = path.join(os.tmpdir(), `mlviz-${randomUUID()}.3mf`);
          zip = await fs.promises.open(hedef, "wx");
          tmp = hedef;
          if (ilkBayt !== undefined) await zip.writeFile(Uint8Array.of(ilkBayt));
        } else {
          scanner = new GcodeScanner({ fileSize: beklenen });
          if (ilkBayt !== undefined) scanner.push(Uint8Array.of(ilkBayt));
        }
      }
      if (zip) {
        await zip.writeFile(chunk);
      } else if (scanner) {
        for (let i = 0; i < chunk.length; i += CHUNK) {
          const parca = chunk.subarray(i, i + CHUNK);
          scanner.push(parca);
          tur += parca.length;
          if (tur >= CHUNK) { tur = 0; await breathe(); }
        }
      }
    }
    if (beklenen > 0 && okunan !== beklenen) throw new Error("Bulut dosyasının indirilmesi tamamlanamadı");
    if (zip && tmp) {
      await zip.close();
      zip = undefined;
      return await scan3mfToPack(tmp, okunan);
    }
    if (!scanner) throw new Error("G-code dosyası boş veya eksik");
    return new Uint8Array(encodeVizPack(scanner.finish()));
  } finally {
    await zip?.close().catch(() => {});
    if (tmp) await fs.promises.unlink(tmp).catch(() => {});
  }
}

/**
 * Yerel dosyayı akışla tara → paket baytları.
 * gcode ASLA tamamen belleğe alınmaz (178 MB dosya var).
 */
async function scanFileToPack(file: string, declaredSize: number): Promise<Uint8Array<ArrayBuffer>> {
  const fd = await fs.promises.open(file, "r");
  let isZip = false;
  try {
    // ZIP imzası (PK) → .3mf. Yalnız 4 bayt okunur; gcode belleğe alınmaz.
    const head = Buffer.alloc(4);
    const { bytesRead: headLen } = await fd.read(head, 0, 4, 0);
    isZip = headLen >= 2 && head[0] === 0x50 && head[1] === 0x4b;
    if (!isZip) {
      const scanner = new GcodeScanner({ fileSize: declaredSize });
      const buf = Buffer.allocUnsafe(CHUNK);
      let pos = 0;
      for (;;) {
        const { bytesRead } = await fd.read(buf, 0, CHUNK, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        scanner.push(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
        await breathe();
      }
      return new Uint8Array(encodeVizPack(scanner.finish()));
    }
  } finally {
    await fd.close();
  }
  const boyut = declaredSize > 0 ? declaredSize : (await fs.promises.stat(file)).size;
  return scan3mfToPack(file, boyut);
}

/** Saf: hangi paketler silinmeli? (en eski önce; en yeni `asgari` dosya ve sınır içi kalanlar tutulur) */
export function silinecekPaketler(
  paketler: ReadonlyArray<{ ad: string; boyut: number; zaman: number }>,
  azamiBayt: number,
  asgari: number
): string[] {
  const yeniden = [...paketler].sort((a, b) => b.zaman - a.zaman);
  let toplam = 0;
  const sil: string[] = [];
  yeniden.forEach((p, i) => {
    toplam += p.boyut;
    if (i >= asgari && toplam > azamiBayt) sil.push(p.ad);
  });
  return sil;
}

/** Paket listesi yüzlerce dosya olabilir. Durum sorgularını eşzamanlı disk işleriyle bekletme. */
async function pruneCache(dir: string): Promise<void> {
  const adlar = (await fs.promises.readdir(dir)).filter(ad => ad.endsWith(".mlvz"));
  if (adlar.length <= ONBELLEK_ASGARI_DOSYA) return;
  const paketler: { ad: string; boyut: number; zaman: number }[] = [];
  for (let i = 0; i < adlar.length; i += 16) {
    await Promise.all(adlar.slice(i, i + 16).map(async ad => {
      const st = await fs.promises.stat(path.join(dir, ad)).catch(() => null);
      if (st?.isFile()) paketler.push({ ad, boyut: st.size, zaman: st.mtimeMs });
    }));
  }
  for (const ad of silinecekPaketler(paketler, ONBELLEK_AZAMI_BAYT, ONBELLEK_ASGARI_DOSYA)) {
    await fs.promises.unlink(path.join(dir, ad)).catch(() => {});
  }
}

/** Son adına yalnız tamamı yazılmış paket geçebilir. Kota hatasında üretim sonucu yine kullanılır. */
async function paketiSakla(out: string, bytes: Uint8Array): Promise<void> {
  const taslak = `${out}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(taslak, bytes);
    await fs.promises.rename(taslak, out);
  } catch {
    await fs.promises.unlink(taslak).catch(() => {});
    return;
  }
  await pruneCache(path.dirname(out)).catch(() => {});
}

/** Yarım kalmış veya eski biçimdeki kaydı tekrar tekrar istemciye göndermek yerine yenile. */
async function paketiOku(out: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const st = await fs.promises.stat(out);
    if (st.size < 8 || st.size > AZAMI_PAKET_BAYT) return null;
    const buf = await fs.promises.readFile(out);
    // Küçük dosya ortak Node tamponuna denk gelirse yalnız kendi baytlarını al.
    const bytes = buf.byteLength === buf.buffer.byteLength
      ? new Uint8Array(buf.buffer as ArrayBuffer) : new Uint8Array(buf);
    const p = decodeVizPack(bytes.buffer);
    if (p.segmentCount !== p.points.length / 2 - p.pathLen.length) return null;
    const now = new Date();
    void fs.promises.utimes(out, now, now).catch(() => {});
    return bytes;
  } catch {
    return null;
  }
}

// Aynı dosya için eşzamanlı istekler tek taramada birleşir (aynı anda iki 178 MB taraması olmasın).
// ⚠️ Süreç geneli ŞART: Next, telefon aktarıcısını (relay) ve kartın rotasını AYRI paketlere
// derliyor; modül kapsamındaki harita iki kopya oluyor ve her yeni baskıda aynı dosya iki kez
// indirilip taranıyordu (19 Kas 2026 denetimi: derleme çıktısında iki ayrı modül).
const inflight = processSingleton("viz_paket_ucusta", () => new Map<string, Promise<PackResult>>());

// Birden çok ürün kaydı aynı içeriğe işaret edebilir. Aynı paketi iki kez tarayıp yazma.
const paketIsleri = processSingleton("viz_icerik_ucusta", () => new Map<string, Promise<PackResult>>());

type PaketDosyasi = {
  id: string; contentMd5: string | null; sizeBytes: number;
  fileType: string; r2Key: string | null; storedPath: string;
};

async function paketHazirla(mf: PaketDosyasi, key: string): Promise<PackResult> {
  const dir = cacheDir();
  const out = path.join(dir, `${key}.mlvz`);
  const isaret = buyukIsaretYolu(dir, key);
  // İlk baskıda içerik özeti kaydedilince eski paketi ve boyut kararını yeniden kullan.
  if (mf.contentMd5 && !fs.existsSync(out) && !fs.existsSync(isaret)) {
    const eski = packCacheKey({ id: mf.id, sizeBytes: mf.sizeBytes });
    if (eski !== key) {
      const eskiIsaret = buyukIsaretYolu(dir, eski);
      if (fs.existsSync(eskiIsaret)) await fs.promises.rename(eskiIsaret, isaret).catch(() => {});
      else await fs.promises.rename(path.join(dir, `${eski}.mlvz`), out).catch(() => {});
    }
  }
  if (fs.existsSync(isaret)) {
    await fs.promises.unlink(out).catch(() => {});
    throw new ModelCokBuyukHatasi(0);
  }
  const hazir = await paketiOku(out);
  if (hazir) return { bytes: hazir, fromCache: true, cacheKey: key };

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    if (mf.r2Key) {
      bytes = await scanCloudToPack(mf.r2Key, mf.sizeBytes);
    } else {
      const local = await resolveModelFileLocal(mf);
      try {
        bytes = await scanFileToPack(local.path, mf.sizeBytes);
      } finally {
        local.cleanup();
      }
    }
    if (bytes.byteLength > AZAMI_PAKET_BAYT) throw new ModelCokBuyukHatasi(0);
  } catch (e) {
    if (e instanceof ModelCokBuyukHatasi) {
      await fs.promises.writeFile(isaret, `${e.yolSayisi || "?"} yol`).catch(() => {});
    }
    throw e;
  }
  await paketiSakla(out, bytes);
  return { bytes, fromCache: false, cacheKey: key };
}

/** Model dosyasının görselleştirme paketini getir (diskte varsa oradan, yoksa üretip yazar). */
export function getVizPack(modelFileId: string): Promise<PackResult> {
  const existing = inflight.get(modelFileId);
  if (existing) return existing;
  const job = (async (): Promise<PackResult> => {
    const mf = await prisma.productModelFile.findUnique({
      where: { id: modelFileId },
      select: { id: true, contentMd5: true, sizeBytes: true, fileType: true, r2Key: true, storedPath: true },
    });
    if (!mf) throw new Error("Model dosyası bulunamadı");
    const key = packCacheKey(mf);
    const bekleyen = paketIsleri.get(key);
    if (bekleyen) return bekleyen;
    const is = paketHazirla(mf, key).finally(() => paketIsleri.delete(key));
    paketIsleri.set(key, is);
    return is;
  })().finally(() => inflight.delete(modelFileId));
  inflight.set(modelFileId, job);
  return job;
}
