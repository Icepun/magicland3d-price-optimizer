/**
 * Seçili plaka kütüphanede bulunmaz. Gönderilen kopyanın parça geometrisini ve
 * satır dizinini birlikte sakla. Çalışan iş, iptaller ve komutlar buradan geri yüklenmez.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { SatirDizini } from "@/core/printers/bambu-atlama";
import type { BambuNesneBilgisi } from "@/core/printers/bambu-objects";
import { processSingleton } from "@/core/printers/process-singleton";
import { cacheSourceId } from "./cache-source";
import { fileBaseName } from "./print-file-signature";

type Secim = { bilgi: BambuNesneBilgisi; dizin: SatirDizini };
type Kayit = { veri: Promise<Secim | null>; tekrar: number };
const bellek = processSingleton("bambuSeciliPlakalar", () => new Map<string, Kayit>());
const SINIR = 8 * 1024 * 1024;
const DOSYA_ADEDI = 8;
const ozet = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");

/** Bambu hem subtask_name hem de /cache/...3mf bildirebilir. Yaklaşık ad eşleştirmesi yok. */
export function bambuSecimAdi(filename: string): string | null {
  const ad = fileBaseName(filename).replace(/\.3mf$/i, "");
  return /^(?:[A-Za-z0-9._-]+-)?secim-[0-9a-f]{10}$/.test(ad) ? ad : null;
}

export function bambuParcaAnahtari(printerId: string, filename: string) {
  return JSON.stringify([cacheSourceId(), printerId, bambuSecimAdi(filename) ?? filename]);
}

function konum(printerId: string, ad: string) {
  const source = cacheSourceId();
  const root = process.env.MLHUB_ROUTE_CACHE_DIR?.trim();
  const grup = ozet(JSON.stringify([source, printerId]));
  const id = ozet(JSON.stringify([grup, ad]));
  const dir = source && root ? path.join(root, "bambu-secim-v1", grup.slice(0, 32)) : null;
  return { id, dir, key: JSON.stringify([dir, id]) };
}

function bellekteTut(key: string, kayit: Kayit) {
  bellek.delete(key);
  bellek.set(key, kayit);
  if (bellek.size > 32) bellek.delete(bellek.keys().next().value!);
}

const sayi = z.number().int().positive().max(0x7fffffff);
const plaka = z.object({
  id: z.string(),
  md5: z.string().regex(/^[a-f0-9]{32}$/),
  bilgi: z.object({
    etiketli: z.literal(true),
    plaka: sayi,
    nesneler: z.array(z.object({
      id: z.number().int().positive().safe(),
      ad: z.string(),
      bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    })).min(1),
  }),
  satirSayisi: sayi,
  katmanlar: z.array(sayi).min(1),
  bloklar: z.array(z.tuple([z.number().int().positive().safe(), z.array(sayi).min(2)])),
});

function coz(govde: Buffer, id: string, ad: string): Secim | null {
  if (govde.length > SINIR || govde[64] !== 10) return null;
  const json = govde.subarray(65);
  if (ozet(json) !== govde.toString("utf8", 0, 64)) return null;
  const { data: p } = plaka.safeParse(JSON.parse(json.toString("utf8")));
  if (!p || p.id !== id || !ad.endsWith("-" + p.md5.slice(0, 10))) return null;
  const { bilgi, satirSayisi, katmanlar } = p;
  const kalan = new Set(bilgi.nesneler.map(n => n.id));
  const sirali = (d: number[]) => d.every((s, i) => s <= satirSayisi && (!i || s > d[i - 1]));
  if (kalan.size !== bilgi.nesneler.length || !sirali(katmanlar)) return null;
  const bloklar = new Map<number, Int32Array>();
  for (const [nesne, satirlar] of p.bloklar) {
    if (!kalan.delete(nesne) || satirlar.length % 2 || !sirali(satirlar)) return null;
    bloklar.set(nesne, Int32Array.from(satirlar));
  }
  if (kalan.size) return null;
  return { bilgi, dizin: { satirSayisi, katmanlar: Int32Array.from(katmanlar), bloklar } };
}

async function disktenOku(dir: string, id: string, ad: string) {
  const dosya = await fs.open(path.join(dir, id + ".idx"), "r");
  try {
    const stat = await dosya.stat();
    if (!stat.isFile() || stat.size > SINIR) return null;
    return coz(await dosya.readFile(), id, ad);
  } finally {
    await dosya.close();
  }
}

/** Liste ve satır denetimi eşzamanlı isterse tek okuma. Geçici hatayı kısa süre tut. */
export function bambuSecimiOku(printerId: string, ad: string): Promise<Secim | null> {
  const { dir, id, key } = konum(printerId, ad);
  const onceki = bellek.get(key);
  if (onceki && Date.now() < onceki.tekrar) {
    bellekteTut(key, onceki);
    return onceki.veri;
  }
  if (!dir) return Promise.resolve(null);
  const kayit: Kayit = {
    veri: disktenOku(dir, id, ad).catch(() => null),
    tekrar: Infinity,
  };
  bellekteTut(key, kayit);
  void kayit.veri.then(secim => { if (!secim) kayit.tekrar = Date.now() + 30_000; });
  return kayit.veri;
}

// Yalnız aynı veritabanı ve yazıcının eski seçim kayıtlarını sınırla.
// Uzun bir baskının ortasında saat dolduğu için kayıt silinmez.
async function eskileriAyikla(dir: string, yeni: string) {
  const eski = (await fs.readdir(dir)).filter(ad => ad !== yeni && /^[0-9a-f]{64}\.idx$/.test(ad));
  if (eski.length < DOSYA_ADEDI) return;
  const kayitlar = await Promise.all(eski.map(async ad => {
    const yol = path.join(dir, ad);
    return { yol, at: (await fs.stat(yol)).mtimeMs };
  }));
  kayitlar.sort((a, b) => b.at - a.at);
  for (const eski of kayitlar.slice(DOSYA_ADEDI - 1)) await fs.unlink(eski.yol);
}

/** Kayıt hatası yazıcıya ikinci bir gönderim başlatmamalı. Bellek kopyasını koru. */
export async function bambuSeciminiYaz(printerId: string, ad: string, md5: string, secim: Secim): Promise<boolean> {
  if (!/^[a-f0-9]{32}$/.test(md5) || !ad.endsWith("-" + md5.slice(0, 10))) return false;
  const { dir, id, key } = konum(printerId, ad);
  bellekteTut(key, { veri: Promise.resolve(secim), tekrar: Infinity });
  if (!dir) return false;
  const adIdx = id + ".idx";
  const gecici = path.join(dir, randomUUID() + ".tmp");
  try {
    const { satirSayisi, katmanlar, bloklar } = secim.dizin;
    const json = JSON.stringify({
      id, md5, bilgi: secim.bilgi, satirSayisi, katmanlar: Array.from(katmanlar),
      bloklar: Array.from(bloklar, ([n, d]) => [n, Array.from(d)]),
    });
    if (Buffer.byteLength(json) + 65 > SINIR) return false;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(gecici, ozet(json) + "\n" + json, { flag: "wx", mode: 0o600 });
    await fs.rename(gecici, path.join(dir, adIdx));
  } catch {
    await fs.unlink(gecici).catch(() => {});
    return false;
  }
  await eskileriAyikla(dir, adIdx).catch(() => {});
  return true;
}
