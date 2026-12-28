import { kucukKayit } from "@/lib/kucuk-kayit";
import { baskiGunlugu, kisaSebep, yaziciIsiBaslat, yaziciSorunuBildir } from "@/lib/print-transfer";
import {
  moonrakerFilamentAyarla, moonrakerFilamentBosalt, moonrakerFilamentYukle, u1Kanallari, yarimBosaltmayiKapat, type U1Kanali,
} from "@/core/printers/moonraker";
import { processSingleton } from "@/core/printers/process-singleton";
import { releasePrintLock, tryAcquirePrintLock } from "@/core/printers/print-lock";
import { bumpMoonrakerStatus } from "@/core/printers/status-cache";
import {
  bosaltmaYuzdesi, type BosaltmaGorunumu, type FilamentIsTuru, type KafaAsamasi, type KafaSatiri,
} from "@/core/printers/bosaltma-durumu";

/**
 * FİLAMENT İŞİ (U1) — boşaltma ve renk değiştirme, pencereden bağımsız arka plan işi.
 *
 * Eskiden iş isteğin yanıt akışına bağlıydı: pencere kapanınca yazıcı çalışmaya devam ediyor ama
 * kullanıcı ne olduğunu göremiyor, hata olursa da haberi olmuyordu. Boşaltmayı kafa kafa BİZ
 * yürüttüğümüz için uygulama ortada kapanırsa sıradaki kafalar hiç boşalmıyor ve yazıcıda yarım
 * oturum kalıyordu (`doing` bayrağı → sonraki baskı başlamaz). Artık:
 *   • Durum burada tutulur; pencere istediği an açılıp kaldığı yerden izler, kartta da görünür.
 *   • Yazıcı hareket ederken güncelleme kurulmaz, bilgisayar uyumaz, "Çık" önce sorar.
 *   • Hata kalıcı bildirimdir. Uygulama yine de kapanırsa sonraki açılış yazıcıdaki yarım oturumu
 *     kapatır (ısıtıcılar kapanır) ve haber verir.
 *
 * RENK DEĞİŞTİRME: boşalt → kullanıcı makarayı değiştirir → takılan makara görülünce hemen yüklenir.
 * Yükleme normalde baskının başında kafa başına ~68 sn beklettiği için burada yapılır. Makara
 * beklenirken yazıcı KİLİTLİ DEĞİLDİR: kullanıcı baskı başlatırsa iş kendiliğinden biter.
 */

interface Is {
  tur: FilamentIsTuru;
  kafalar: KafaSatiri[];
  durum: BosaltmaGorunumu["durum"];
  durdur: boolean;
  mesaj: string | null;
  bitti: number | null;
  /** Henüz yazıcıya yazılmamış renk seçimleri. */
  yazilacak: Map<number, { renk: string; tip: string | null }>;
}

const isler = processSingleton("bosaltma_isleri", () => new Map<string, Is>());

/** Biten iş kartta bu kadar kalır; hata daha uzun, kullanıcı görmeden kaybolmasın. */
const SONUC_MS = { tamam: 60_000, hata: 15 * 60_000 } as const;
/** Makara bu kadar süre takılmazsa beklemekten vazgeçilir (baskı başında yazıcı yine kendisi yükler). */
const TAKMA_MS = 3 * 60 * 60_000;

export interface BosaltmaYazicisi { id: string; name: string; host: string; port: number }

const surer = (is: Is) => is.durum === "suruyor" || is.durum === "bekliyor";

export function bosaltmaGorunumu(printerId: string, simdi = Date.now()): BosaltmaGorunumu | undefined {
  const is = isler.get(printerId);
  if (!is) return undefined;
  if ((is.durum === "tamam" || is.durum === "hata") && is.bitti != null && simdi - is.bitti > SONUC_MS[is.durum]) {
    isler.delete(printerId);
    return undefined;
  }
  return {
    tur: is.tur, kafalar: is.kafalar, durum: is.durum, durduruluyor: is.durdur && surer(is), mesaj: is.mesaj,
    yuzde: bosaltmaYuzdesi(is.kafalar, simdi, is.tur),
  };
}

/** Süren iş varsa kalanlardan vazgeç; bitmiş iş varsa sonucu ekrandan kaldır. */
export function bosaltmayiDurdur(printerId: string): BosaltmaGorunumu | undefined {
  const is = isler.get(printerId);
  if (is && !surer(is)) isler.delete(printerId);
  else if (is) is.durdur = true;
  return bosaltmaGorunumu(printerId);
}

/** Kafaya takılacak filamentin rengi/türü. Yazıcı meşgulse boşalınca kaydedilir. İş yoksa false. */
export function yeniFilamentSec(printerId: string, kafa: number, renk: string, tip: string | null): boolean {
  const is = isler.get(printerId);
  const satir = is?.kafalar.find((k) => k.kafa === kafa);
  if (!is || !satir || !surer(is)) return false;
  satir.renk = renk;
  if (tip) satir.tip = tip;
  is.yazilacak.set(kafa, { renk, tip });
  return true;
}

/** İşi başlatır ve hemen döner. Yazıcıda başka iş varsa null. */
export function bosaltmaBaslat(
  yazici: BosaltmaYazicisi, secilen: number[],
  opts: { tur?: FilamentIsTuru; hizli?: boolean; bosalinca?: () => void; yoklamaMs?: number } = {},
): { bitis: Promise<void> } | null {
  const onceki = isler.get(yazici.id);
  if (onceki && surer(onceki)) return null;
  if (!tryAcquirePrintLock(yazici.id)) return null;
  const is: Is = {
    tur: opts.tur ?? "bosalt",
    kafalar: [...new Set(secilen)].sort((a, b) => a - b).map((kafa) => ({ kafa, durum: { asama: "bekliyor" } })),
    durum: "suruyor", durdur: false, mesaj: null, bitti: null, yazilacak: new Map(),
  };
  isler.set(yazici.id, is);
  const basla = Date.now();
  baskiGunlugu({ olay: "bosaltma-basladi", yazici: yazici.name, tur: is.tur, hizli: !!opts.hizli, kafalar: is.kafalar.map((k) => k.kafa + 1) });

  const bitis = (async () => {
    try {
      await hareket(yazici, () => moonrakerFilamentBosalt(yazici.host, yazici.port, is.kafalar.map((k) => k.kafa), (o) => {
        const satir = is.kafalar.find((k) => k.kafa === o.kafa);
        if (!satir) return;
        satir.durum = o.asama === "isiniyor" ? { asama: "isiniyor", sicaklik: o.sicaklik, hedef: o.hedef, basladi: baslangic(satir.durum, "isiniyor") }
          : o.asama === "cekiliyor" ? (o.yeniden ? { asama: "cekiliyor", yeniden: true, basladi: Date.now() } : { asama: "cekiliyor", basladi: baslangic(satir.durum, "cekiliyor") }) : { asama: "bitti" };
      }, () => is.durdur, {
        hizli: opts.hizli,
        olcum: ({ kafa, hizli, mm, takildi }) => baskiGunlugu({ olay: "bosaltma-olcum", yazici: yazici.name, kafa: kafa + 1, hizli, yuruyenMm: mm, takildi }),
      }));
      baskiGunlugu({ olay: "bosaltma-bitti", yazici: yazici.name, sureSn: Math.round((Date.now() - basla) / 1000) });
      opts.bosalinca?.();
      if (is.tur === "degistir") await makaralariYukle(yazici, is, opts.yoklamaMs ?? 1500);
      const yuklenemeyen = is.kafalar.filter((k) => k.durum.asama === "yuklenemedi").map((k) => k.kafa + 1);
      if (yuklenemeyen.length) throw new Error(`${yuklenemeyen.join(" ve ")}. kafa yüklenemedi. Yazıcının ekranını kontrol et.`);
      is.durum = "tamam";
    } catch (e) {
      is.durum = "hata";
      is.mesaj = e instanceof Error ? e.message : "Filament boşaltılamadı.";
    } finally {
      for (const k of is.kafalar) {
        if (!["bitti", "yuklendi", "yuklenemedi"].includes(k.durum.asama) && is.durum === "tamam") k.durum = { asama: "atlandi" };
      }
      is.bitti = Date.now();
      if (is.mesaj) baskiGunlugu({ olay: "bosaltma-hata", yazici: yazici.name, sebep: is.mesaj });
    }
    if (is.durum === "hata") await yaziciSorunuBildir("Filament işlemi yarım kaldı ⚠️", `${yazici.name} · ${kisaSebep(is.mesaj ?? "")}`);
  })();
  return { bitis };
}

function baslangic(d: KafaAsamasi, asama: KafaAsamasi["asama"], adim?: string): number {
  return "basladi" in d && d.asama === asama && (!adim || (d.asama === "yukleniyor" && d.adim === adim)) ? d.basladi : Date.now();
}

/** Yazıcının hareket ettiği bölüm: baskı kilidi + güncelleme/uyku koruması + "yarım kaldı" kaydı. */
async function hareket(yazici: BosaltmaYazicisi, is: () => Promise<void>): Promise<void> {
  const isiBitir = yaziciIsiBaslat();
  yarimYaz({ ...yarimOku(), [yazici.id]: { pid: process.pid, printerName: yazici.name, host: yazici.host, port: yazici.port } });
  try {
    await is();
  } finally {
    releasePrintLock(yazici.id);
    bumpMoonrakerStatus(yazici.host, yazici.port);
    isiBitir();
    const kalan = yarimOku();
    delete kalan[yazici.id];
    yarimYaz(kalan);
  }
}

/** Kanalın yeni hâline göre "çıkar → tak → alınıyor → hazır". Eski filament yeni sanılmaz. */
export function takmaAsamasi(onceki: KafaAsamasi, kanal: U1Kanali): KafaAsamasi {
  const d = kanal.durum ?? "";
  // Hızlı değişimde "boş" anı iki okuma arasına düşebilir; yazıcının içeri alması yalnız YENİ makarada olur.
  const bosaldi = onceki.asama !== "cikar" || d === "preload_prepare" || d === "preload_feeding";
  if (kanal.takili === false || d === "wait_insert") {
    return onceki.asama === "tak" ? onceki : { asama: "tak" };
  }
  if (!bosaldi) return onceki; // eski filament hâlâ besleyicide
  if (d === "preload_prepare" || d === "preload_feeding") return { asama: "aliniyor" };
  if (d === "preload_fail") return { asama: "tak", tekrar: true };
  if (d === "preload_finish") return { asama: "hazir" };
  if (d === "load_finish") return { asama: "yuklendi" }; // kullanıcı yazıcının ekranından yüklemiş
  return onceki;
}

async function makaralariYukle(yazici: BosaltmaYazicisi, is: Is, yoklamaMs: number): Promise<void> {
  for (const k of is.kafalar) k.durum = k.durum.asama === "bitti" ? { asama: "cikar" } : { asama: "atlandi" };
  is.durum = "bekliyor";
  const son = Date.now() + TAKMA_MS;
  const acik = (k: KafaSatiri) => ["cikar", "tak", "aliniyor", "hazir"].includes(k.durum.asama);
  while (!is.durdur && Date.now() < son && (is.kafalar.some(acik) || is.yazilacak.size)) {
    const y = await u1Kanallari(yazici.host, yazici.port);
    if (y?.basiyor) break; // kullanıcı baskıya geçti; kalan kafaları yazıcı baskı başında yükler
    if (y) {
      for (const k of is.kafalar) if (acik(k) && y.kanallar[k.kafa]) k.durum = takmaAsamasi(k.durum, y.kanallar[k.kafa]);
      await renkleriYaz(yazici, is);
      const siradaki = is.kafalar.find((k) => k.durum.asama === "hazir");
      if (siradaki && tryAcquirePrintLock(yazici.id)) {
        is.durum = "suruyor";
        await yukle(yazici, siradaki);
        is.durum = "bekliyor";
        continue; // sıradaki hazırsa beklemeden
      }
    }
    await new Promise((r) => setTimeout(r, yoklamaMs));
  }
  await renkleriYaz(yazici, is);
}

async function yukle(yazici: BosaltmaYazicisi, satir: KafaSatiri): Promise<void> {
  const basla = Date.now();
  satir.durum = { asama: "yukleniyor", adim: "besleniyor", sicaklik: null, hedef: null, basladi: basla };
  try {
    await hareket(yazici, () => moonrakerFilamentYukle(yazici.host, yazici.port, satir.kafa, (o) => {
      satir.durum = {
        asama: "yukleniyor", adim: o.asama,
        sicaklik: o.asama === "isiniyor" ? o.sicaklik : null, hedef: o.asama === "isiniyor" ? o.hedef : null,
        basladi: baslangic(satir.durum, "yukleniyor", o.asama),
      };
    }));
    satir.durum = { asama: "yuklendi" };
    baskiGunlugu({ olay: "yukleme-bitti", yazici: yazici.name, kafa: satir.kafa + 1, sureSn: Math.round((Date.now() - basla) / 1000) });
  } catch (e) {
    satir.durum = { asama: "yuklenemedi" };
    baskiGunlugu({ olay: "yukleme-hata", yazici: yazici.name, kafa: satir.kafa + 1, sebep: e instanceof Error ? e.message : String(e) });
  }
}

/** Seçilen renkleri yazıcıya yaz (yazıcı boştayken). Yazılamayan renk işi durdurmaz. */
async function renkleriYaz(yazici: BosaltmaYazicisi, is: Is): Promise<void> {
  if (!is.yazilacak.size) return;
  for (const [kafa, r] of [...is.yazilacak]) {
    if (is.yazilacak.get(kafa) === r) is.yazilacak.delete(kafa);
    await moonrakerFilamentAyarla(yazici.host, yazici.port, kafa, r)
      .catch((e) => { baskiGunlugu({ olay: "renk-yazilamadi", yazici: yazici.name, kafa: kafa + 1, sebep: e instanceof Error ? e.message : String(e) }); });
  }
  bumpMoonrakerStatus(yazici.host, yazici.port);
}

// ── Uygulama boşaltma ortasında kapandıysa ──────────────────────────────────

interface Yarim { pid: number; printerName: string; host: string; port: number }

const yarimDosya = kucukKayit<Yarim>("filament-bosaltma.json");
const yarimOku = () => yarimDosya.oku();
const yarimYaz = (v: Record<string, Yarim>) => yarimDosya.yaz(v);

/**
 * Önceki oturumdan kalan boşaltma → yazıcıdaki yarım oturumu kapat ve haber ver (açılışta bir kez).
 * Son kafa hâlâ boşalıyor olabilir: o zaman bitmesi beklenir. Yazıcı kapalıysa baskı başlatma zaten
 * aynı temizliği yapıyor.
 */
export async function yarimKalanBosaltmalariTopla(opts: { beklemeMs?: number; deneme?: number } = {}): Promise<number> {
  const kayitlar = yarimOku();
  const eskiler = Object.entries(kayitlar).filter(([, k]) => k.pid !== process.pid);
  if (!eskiler.length) return 0;
  for (const [id] of eskiler) delete kayitlar[id];
  yarimYaz(kayitlar);
  await Promise.all(eskiler.map(async ([, k]) => {
    baskiGunlugu({ olay: "bosaltma-yarida-kaldi", yazici: k.printerName });
    await yaziciSorunuBildir("Filament boşaltma yarıda kaldı ⚠️", `${k.printerName} · Kafaları kontrol edip kalanları yeniden boşalt.`);
    for (let i = 0; i < (opts.deneme ?? 10); i++) {
      try {
        await yarimBosaltmayiKapat(k.host, k.port);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, opts.beklemeMs ?? 20_000));
      }
    }
  }));
  return eskiler.length;
}
