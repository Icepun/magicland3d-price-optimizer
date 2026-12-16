/**
 * Bambu'da ŞU AN basılan işin parça listesi (atlama için) — sunucu tarafı.
 *
 * Basılan dosya, yükleme adına gömülü içerik imzasıyla kütüphanedeki kayda eşlenir (kart
 * görseliyle aynı yol: `api/printers/[id]/print-model`). Dosyanın yalnız iki küçük girdisi okunur:
 * bulut dosyasında aralıklı okuma, yerelde tek açma. Sonuç baskı boyunca değişmediği için
 * önbellekte tutulur. Dosya kütüphanede yoksa (ör. Bambu Studio'dan başlatılmış iş) null döner.
 *
 * Aynı dosyadan ATLAMA DENETİMİNİN satır dizini de çıkar (bkz. core/printers/bambu-atlama.ts):
 * yalnız atlanmış ya da bekleyen parça varken, iş başına bir kez, arka planda.
 */
import fs from "node:fs";
import { prisma } from "./prisma";
import { bambuParcaAnahtari, bambuSecimAdi, bambuSecimiOku, bambuSeciminiYaz } from "./bambu-selection-store";
import { getR2Config, getObjectRange } from "./r2";
import { zipDizini, zipGirdiVerisiTam, type AralikOkuyucu } from "./slicer-preview";
import { extractContentSignature, matchPrintedModel } from "./print-file-signature";
import { familyMemberIds } from "@/core/printers/printer-family";
import { bambuNesneleriniCoz, type BambuNesneBilgisi } from "@/core/printers/bambu-objects";
import { bambuNesneGirdileri, bambuNesneGirdileriAralikli } from "@/core/printers/model-colors";
import { processSingleton } from "@/core/printers/process-singleton";
import { satirDiziniCikar, type SatirDizini } from "@/core/printers/bambu-atlama";
import {
  bambuAtlamaDiziniGerekli, bambuAtlamaDiziniVer, bambuAtlamaGorunumu, bambuAyniBaski,
  bambuSkipObjects, getBambuStatus,
} from "@/core/printers/bambu";
import type { ExcludeSonucu } from "@/core/printers/moonraker";

const TTL_MS = 6 * 60 * 60_000;
const onbellek = processSingleton("bambuParcaBilgisi", () => new Map<string, { at: number; bilgi: BambuNesneBilgisi | null }>());
const dosyaOnbellegi = processSingleton("bambuBasilanDosya", () => new Map<string, { at: number; dosya: KutuphaneDosyasi | null }>());
const dizinOnbellegi = processSingleton("bambuSatirDizini", () => new Map<string, { at: number; dizin: SatirDizini | null }>());
const dizinYukleniyor = processSingleton("bambuSatirDiziniYukleniyor", () => new Set<string>());

/** Masaüstü ve telefon aynı dosya, iş ve son parça kontrolünden geçer. */
export async function bambuCanliIptal(
  printerId: string, host: string, accessCode: string, serial: string, jobKey: string, names: string[],
): Promise<{ name: string; durum: ExcludeSonucu }[]> {
  const s = await getBambuStatus(host, accessCode, serial);
  if (!jobKey || s.jobKey !== jobKey || !s.filename) throw new Error("Baskı değişti. Parça listesini yeniden aç.");
  const bilgi = await bambuParcaBilgisi(printerId, s.filename);
  const hedef = [...new Set(names)];
  if (!bilgi?.etiketli || !hedef.length || hedef.some(ad => !/^[1-9]\d*$/.test(ad))) {
    throw new Error("Bu baskının parça listesi doğrulanamadı.");
  }
  const tumIdler = bilgi.nesneler.filter(n => n.bbox).map(n => n.id);
  await bambuSkipObjects(host, accessCode, serial, hedef.map(Number), { jobKey, tumIdler, hemenDon: true });
  if (!bambuAyniBaski(host, accessCode, serial, jobKey)) throw new Error("Baskı değişti. İptal doğrulanamadı.");
  bambuAtlamaDenetiminiHazirla(printerId, host, accessCode, serial);
  const g = bambuAtlamaGorunumu(host, accessCode, serial);
  return hedef.map(name => {
    const id = Number(name);
    return { name, durum: g.atlanan.includes(id) ? "atlandi" : g.bekleyen.includes(id) ? "sirada"
      : g.atlanmayan.includes(id) ? "red" : "belirsiz" };
  });
}

// Seçimli plaka kendi içerik imzasıyla gönderilir. Satırlar ve kimlikler
// kütüphanedeki tam plakadan tekrar okunursa canlı atlama yanlış olur.
export async function rememberBambuSelection(
  printerId: string, filename: string, info: BambuNesneBilgisi, index: SatirDizini, md5?: string,
): Promise<boolean> {
  const ad = bambuSecimAdi(filename);
  if (ad) return bambuSeciminiYaz(printerId, ad, md5 ?? "", { bilgi: info, dizin: index });

  // İmzasız eski işlerin bilgisi yalnızca o oturumda kullanılabilir.
  const key = bambuParcaAnahtari(printerId, filename);
  const at = Date.now();
  onbellek.set(key, { at, bilgi: info });
  dizinOnbellegi.set(key, { at, dizin: index });
  return false;
}

const SECIM = { id: true, originalName: true, contentMd5: true, sizeBytes: true, r2Key: true, storedPath: true } as const;

interface KutuphaneDosyasi {
  sizeBytes: number;
  r2Key: string | null;
  storedPath: string | null;
}

/** Basılan dosyanın kütüphanedeki kaydı (iş başına önbellekli). */
async function basilanDosya(printerId: string, filename: string): Promise<KutuphaneDosyasi | null> {
  const anahtar = bambuParcaAnahtari(printerId, filename);
  const hit = dosyaOnbellegi.get(anahtar);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.dosya;

  const aile = familyMemberIds(
    await prisma.printerConfig.findMany({ select: { id: true, type: true, brand: true, model: true } }),
    printerId,
  );
  const imza = extractContentSignature(filename);
  const daraltilmis = imza
    ? await prisma.productModelFile.findMany({
        where: { printerConfigId: { in: aile }, contentMd5: { startsWith: imza } },
        select: SECIM,
        take: 50,
      })
    : [];
  let eslesme = daraltilmis.length ? matchPrintedModel(filename, daraltilmis) : null;
  if (!eslesme?.hit) {
    const satirlar = await prisma.productModelFile.findMany({
      where: { printerConfigId: { in: aile }, fileType: "3mf" },
      select: SECIM,
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    eslesme = matchPrintedModel(filename, satirlar);
  }
  const h = eslesme?.hit ?? null;
  const dosya = h ? { sizeBytes: h.sizeBytes, r2Key: h.r2Key, storedPath: h.storedPath } : null;
  dosyaOnbellegi.set(anahtar, { at: Date.now(), dosya });
  return dosya;
}

export async function bambuParcaBilgisi(printerId: string, filename: string): Promise<BambuNesneBilgisi | null> {
  const ad = bambuSecimAdi(filename);
  if (ad) return (await bambuSecimiOku(printerId, ad))?.bilgi ?? null;
  const anahtar = bambuParcaAnahtari(printerId, filename);
  const hit = onbellek.get(anahtar);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.bilgi;

  const dosya = await basilanDosya(printerId, filename);
  let bilgi: BambuNesneBilgisi | null = null;
  if (dosya) {
    let girdiler = null;
    if (dosya.r2Key) {
      const cfg = await getR2Config();
      if (cfg) {
        const r2Key = dosya.r2Key;
        girdiler = await bambuNesneGirdileriAralikli((a, b) => getObjectRange(r2Key, cfg, a, b), dosya.sizeBytes);
      }
    } else if (dosya.storedPath && fs.existsSync(dosya.storedPath)) {
      girdiler = bambuNesneGirdileri(await fs.promises.readFile(dosya.storedPath));
    }
    if (girdiler) bilgi = bambuNesneleriniCoz(girdiler.sliceInfo, girdiler.plakaJsonlari);
  }
  onbellek.set(anahtar, { at: Date.now(), bilgi });
  return bilgi;
}

/** Dosyayı (bulut ya da yerel) bayt aralığıyla oku — iş bitince `kapat`. */
async function aralikOkuyucu(dosya: KutuphaneDosyasi): Promise<{ oku: AralikOkuyucu; boyut: number; kapat: () => Promise<void> } | null> {
  if (dosya.r2Key) {
    const cfg = await getR2Config();
    if (!cfg) return null;
    const r2Key = dosya.r2Key;
    return { oku: (a, b) => getObjectRange(r2Key, cfg, a, b), boyut: dosya.sizeBytes, kapat: async () => {} };
  }
  if (!dosya.storedPath || !fs.existsSync(dosya.storedPath)) return null;
  const fh = await fs.promises.open(dosya.storedPath, "r");
  const boyut = (await fh.stat()).size;
  return {
    boyut,
    oku: async (a, b) => {
      const uz = Math.max(0, Math.min(b, boyut - 1) - a + 1);
      const buf = Buffer.alloc(uz);
      if (uz > 0) await fh.read(buf, 0, uz, a);
      return buf;
    },
    kapat: () => fh.close(),
  };
}

/** Basılan plakanın gcode satır dizini (iş başına önbellekli). Dosya kütüphanede yoksa null. */
export async function bambuSatirDizini(printerId: string, filename: string): Promise<SatirDizini | null> {
  const ad = bambuSecimAdi(filename);
  if (ad) return (await bambuSecimiOku(printerId, ad))?.dizin ?? null;
  const anahtar = bambuParcaAnahtari(printerId, filename);
  const hit = dizinOnbellegi.get(anahtar);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.dizin;

  let dizin: SatirDizini | null = null;
  const dosya = await basilanDosya(printerId, filename);
  const okuyucu = dosya ? await aralikOkuyucu(dosya) : null;
  if (okuyucu) {
    try {
      const girdiler = (await zipDizini(okuyucu.oku, okuyucu.boyut)) ?? [];
      const gcodeler = girdiler.filter((g) => /Metadata\/plate_\d+\.gcode$/i.test(g.ad));
      let secilen = gcodeler.length === 1 ? gcodeler[0] : undefined;
      if (!secilen && gcodeler.length > 1) {
        const plaka = (await bambuParcaBilgisi(printerId, filename))?.plaka;
        secilen = plaka != null ? gcodeler.find((g) => g.ad.toLowerCase().endsWith(`plate_${plaka}.gcode`)) : undefined;
      }
      const veri = secilen ? await zipGirdiVerisiTam(okuyucu.oku, secilen) : null;
      if (veri) dizin = satirDiziniCikar(veri);
    } finally {
      await okuyucu.kapat().catch(() => {});
    }
  }
  dizinOnbellegi.set(anahtar, { at: Date.now(), dizin });
  return dizin;
}

/**
 * Atlama denetimi için gereken dizini HAZIRLA — beklemez, ağ/dosya işi arka planda.
 * Yazıcı kartının, parça listesinin ve telefon aktarıcısının her turunda çağrılabilir: atlanmış ya
 * da bekleyen parça yokken ya da dizin zaten verildiyse hiçbir şey yapmaz.
 */
export function bambuAtlamaDenetiminiHazirla(printerId: string, host: string, accessCode: string, serial: string): void {
  const is = bambuAtlamaDiziniGerekli(host, accessCode, serial);
  if (!is) return;
  const anahtar = bambuParcaAnahtari(printerId, is);
  const hit = dizinOnbellegi.get(anahtar);
  if (hit && Date.now() - hit.at < TTL_MS) {
    if (hit.dizin) bambuAtlamaDiziniVer(host, serial, is, hit.dizin);
    return;
  }
  if (dizinYukleniyor.has(anahtar)) return;
  dizinYukleniyor.add(anahtar);
  void bambuSatirDizini(printerId, is)
    .then((dizin) => {
      if (dizin) bambuAtlamaDiziniVer(host, serial, is, dizin);
    })
    .catch((e: unknown) => {
      // Geçici hata (bulut/ağ): kart 5 sn'de bir sorduğu için hemen yeniden denenmesin — 5 dk sonra.
      dizinOnbellegi.set(anahtar, { at: Date.now() - TTL_MS + 5 * 60_000, dizin: null });
      console.warn("[bambu] atlama denetimi için dosya okunamadı:", e instanceof Error ? e.message : e);
    })
    .finally(() => dizinYukleniyor.delete(anahtar));
}
