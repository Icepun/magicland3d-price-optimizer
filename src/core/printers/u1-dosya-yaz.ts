/**
 * BASILACAK KOPYAYA EKLENEN SATIRLAR (Snapmaker U1). Yazıcıdaki ya da kütüphanedeki dosyaya
 * dokunulmaz; yalnız gönderilecek kopya değişir. Hiçbir hareket satırı değişmez, satır eklenir.
 *
 *  • isitmayiOneCek — seçilen parçalarla hazırlanan dosyada ön ısıtma M109'a çok yakın kalıyor:
 *    `M104 … ; preheat` satırı çıkarılan parçanın içindeydi, süresi gidince 30 sn'lik ısınma birkaç
 *    saniyeye iniyor ve kafa her değişimde soğuktan bekliyor (ölçüldü: seçimli baskılar tahminden
 *    %0–14 UZUN, normal çok renkliler %7 KISA sürüyor).
 *  • parcalariBastanAtla — parça iptali dosyanın içine yazılır (`EXCLUDE_OBJECT`), yazıcı baştan
 *    atlar: bağlantıya ve zamanlamaya bağlı değil.
 *  • tablaKontrolunuAtla — "tablayı temizledim" denince yazıcının ~1 dk süren boş tabla kontrolü
 *    (`DEFECT_DETECTION_DETECT_BED`) yoruma çevrilir. Yazıcı ayarına dokunulmaz: yalnız bu baskı.
 */
import { setImmediate as yieldLoop } from "node:timers/promises";
import { createHash } from "node:crypto";
import { buildSignedUploadName } from "@/lib/print-file-signature";
import { IsitmaPlanlayici, isitmaAtislari, TELAFI_IMI, type IsitmaPlani } from "./isitma-telafisi";
import { excludeObjectEkleAsync, klipperParamKacisla } from "./exclude-object";

const DILIM = 1024 * 1024;
const PAY_ORAN = 1.3;
const PAY_SN = 2;
const ESIK_SN = 2;

async function planla(kaynak: Buffer, signal?: AbortSignal): Promise<IsitmaPlani> {
  const p = new IsitmaPlanlayici();
  for (let i = 0; i < kaynak.length; i += DILIM) {
    p.besle(kaynak.subarray(i, i + DILIM));
    await yieldLoop();
    signal?.throwIfAborted();
  }
  return p.bitir();
}

/** Dilimleyicinin bu dosyada verdiği ön ısıtma süresi (bizim zaman ölçeğimizde, ortanca). */
export async function onIsitmaPenceresi(kaynak: Buffer, signal?: AbortSignal): Promise<number | null> {
  const plan = await planla(kaynak, signal);
  const w = plan.degisimler.map((d) => plan.sn[d.kM109] - plan.sn[d.kOnIsitma]).filter((v) => v > 0).sort((a, b) => a - b);
  return w.length ? w[w.length >> 1] : null;
}

interface Ek { konum: number; metin: string }

/** `konum`dan sonraki ilk satır başı. */
function sonrakiSatir(kaynak: Buffer, konum: number): number {
  const nl = kaynak.indexOf(0x0a, konum);
  return nl < 0 ? kaynak.length : nl + 1;
}

const isitSatiri = (sicaklik: number, kafa: number) => `M104 S${sicaklik} T${kafa} ; preheat T${kafa} time: 30s\n`;

/** Ekleri konum sırasıyla araya koyar; büyük dosyada olay döngüsünü tutmaz. */
async function ekle(kaynak: Buffer, ekler: Ek[], signal?: AbortSignal): Promise<Buffer> {
  if (!ekler.length) return kaynak;
  const sirali = [...ekler].sort((a, b) => a.konum - b.konum);
  const parcalar = sirali.map((e) => Buffer.from(e.metin, "utf8"));
  const cikti = Buffer.allocUnsafe(kaynak.length + parcalar.reduce((n, p) => n + p.length, 0));
  let oku = 0, yaz = 0, son = 0;
  const kopyala = async (bitis: number) => {
    while (oku < bitis) {
      const n = Math.min(DILIM * 4, bitis - oku);
      kaynak.copy(cikti, yaz, oku, oku + n);
      oku += n; yaz += n;
      if (yaz - son > DILIM * 16) { son = yaz; await yieldLoop(); signal?.throwIfAborted(); }
    }
  };
  for (let i = 0; i < sirali.length; i++) {
    await kopyala(sirali[i].konum);
    parcalar[i].copy(cikti, yaz);
    yaz += parcalar[i].length;
  }
  await kopyala(kaynak.length);
  return cikti;
}

/**
 * Ön ısıtması kısalmış kafa değişimlerinde ısıtmayı öne alır. `pencere`: özgün dosyadaki süre
 * (onIsitmaPenceresi). Isıtma o kafanın son soğutmasından ve ilk katmandan önceye konmaz.
 */
export async function isitmayiOneCek(
  kaynak: Buffer, pencere: number | null, signal?: AbortSignal,
): Promise<{ bytes: Buffer; sayi: number }> {
  if (!pencere) return { bytes: kaynak, sayi: 0 };
  const ilkKatman = kaynak.indexOf("\n;LAYER_CHANGE") + 1;
  if (!ilkKatman) return { bytes: kaynak, sayi: 0 };
  const plan = await planla(kaynak, signal);
  const ekler: Ek[] = [];
  for (const d of plan.degisimler) {
    const m109 = plan.sn[d.kM109];
    if (pencere - (m109 - plan.sn[d.kOnIsitma]) < ESIK_SN) continue;
    const hedef = m109 - pencere * PAY_ORAN - PAY_SN;
    let lo = 0, hi = d.kM109, k = 0;
    while (lo <= hi) {
      const orta = (lo + hi) >> 1;
      if (plan.sn[orta] <= hedef) { k = orta; lo = orta + 1; } else hi = orta - 1;
    }
    const enErken = Math.max(ilkKatman, d.altSinirPos >= 0 ? sonrakiSatir(kaynak, d.altSinirPos) : 0);
    const konum = Math.max(plan.pos[k], enErken);
    if (konum >= d.onIsitmaPos) continue;
    ekler.push({ konum, metin: isitSatiri(d.sicaklik, d.kafa) });
  }
  return { bytes: await ekle(kaynak, ekler, signal), sayi: ekler.length };
}

/**
 * Parça iptalini dosyaya yazar: tanımların hemen ardına `EXCLUDE_OBJECT NAME=…`, kafa değişimlerine
 * öne alınmış ısıtma. Dosyada parça tanımı yoksa ya da adlar uymuyorsa null (eski yol kullanılır).
 */
export async function parcalariBastanAtla(
  kaynak: Buffer, atlanacak: readonly string[], signal?: AbortSignal,
): Promise<Buffer | null> {
  const ilkKatman = kaynak.indexOf("\n;LAYER_CHANGE");
  if (!atlanacak.length || ilkKatman < 0) return null;
  const son = kaynak.lastIndexOf("\nEXCLUDE_OBJECT_DEFINE ", ilkKatman);
  if (son < 0) return null;
  const bas = kaynak.toString("latin1", 0, ilkKatman);
  const tanimli = new Set([...bas.matchAll(/^EXCLUDE_OBJECT_DEFINE .*?\bNAME=("(?:[^"\\]|\\.)*"|\S+)/gm)]
    .map((m) => (m[1].startsWith('"') ? m[1].slice(1, -1).replace(/\\(["\\])/g, "$1") : m[1]).toUpperCase()));
  const latin = (ad: string) => Buffer.from(ad, "utf8").toString("latin1").toUpperCase();
  if (atlanacak.length >= tanimli.size || !atlanacak.every((ad) => tanimli.has(latin(ad)))) return null;

  const ekler: Ek[] = [{
    konum: sonrakiSatir(kaynak, son + 1),
    metin: atlanacak.map((ad) => `EXCLUDE_OBJECT NAME=${klipperParamKacisla(ad)}\n`).join(""),
  }];
  const plan = await planla(kaynak, signal);
  for (const a of isitmaAtislari(plan, atlanacak.map(latin))) {
    // Atış konumu soğutma satırının içine düşebiliyor (konum + 1) → bir sonraki satır başı.
    const konum = a.atisPos === 0 || kaynak[a.atisPos - 1] === 0x0a ? a.atisPos : sonrakiSatir(kaynak, a.atisPos);
    if (konum <= ilkKatman || konum >= a.onIsitmaPos) continue;
    ekler.push({ konum, metin: `M104 S${a.sicaklik} T${a.kafa} ; ${TELAFI_IMI}\n` });
  }
  return ekle(kaynak, ekler, signal);
}

/** Dosyada kontrol satırı yoksa null. Uzunluk değişmez, kaynak tampona dokunulmaz. */
export function tablaKontrolunuAtla(kaynak: Buffer): Buffer | null {
  const komut = "\nDEFECT_DETECTION_DETECT_BED";
  const i = kaynak.indexOf(komut);
  const ilkKatman = kaynak.indexOf("\n;LAYER_CHANGE");
  if (i < 0 || (ilkKatman >= 0 && i > ilkKatman)) return null;
  const sonraki = kaynak[i + komut.length];
  if (sonraki !== 0x0a && sonraki !== 0x0d && sonraki !== 0x20 && sonraki !== undefined) return null;
  const cikti = Buffer.from(kaynak);
  cikti[i + 1] = 0x3b; // ;
  return cikti;
}

export interface KopyaIstegi { atlanacak: readonly string[]; tablaTemiz: boolean }

/** İstenenleri dosyaya yazar; yapılamayan sonuçta işaretlenmez (çağıran eski yola döner). */
export async function u1KopyaHazirla(kaynak: Buffer, istek: KopyaIstegi, signal?: AbortSignal) {
  let bytes = kaynak;
  const yapilan: KopyaIstegi = { atlanacak: [], tablaTemiz: false };
  if (istek.atlanacak.length) {
    // Etiketsiz dosyada parça komutları yüklemede ekleniyordu; burada önce onlar gerekli.
    const etiketli = (await excludeObjectEkleAsync(kaynak))?.cikti ?? kaynak;
    const sonuc = await parcalariBastanAtla(etiketli, istek.atlanacak, signal);
    if (sonuc) { bytes = sonuc; yapilan.atlanacak = istek.atlanacak; }
  }
  if (istek.tablaTemiz) {
    const sonuc = tablaKontrolunuAtla(bytes);
    if (sonuc) { bytes = sonuc; yapilan.tablaTemiz = true; }
  }
  return { bytes, yapilan };
}

/**
 * Kopyanın yazıcıdaki adı. Sonda ÖZGÜN içeriğin imzası durur (kart modeli onunla bulur); ek,
 * kopyayı özgün dosyadan ayırır. Aynı seçim aynı adı verir → tekrar basarken yükleme atlanır.
 */
export function kopyaAdi(originalName: string, md5: string, k: KopyaIstegi): string {
  const secim = k.atlanacak.length
    ? "-secili-" + createHash("md5").update([...k.atlanacak].sort().join("\n")).digest("hex").slice(0, 8) : "";
  const ek = secim + (k.tablaTemiz ? "-temiz" : "");
  const m = /^(.*?)(\.[^.]+)$/.exec(originalName);
  return buildSignedUploadName(m ? m[1] + ek + m[2] : originalName + ek, md5);
}
