import fs from "node:fs";
import path from "node:path";
import { getUserDataDir } from "@/lib/storage";
import { baskiGunlugu, kisaSebep, yaziciIsiBaslat, yaziciSorunuBildir } from "@/lib/print-transfer";
import { moonrakerFilamentBosalt, yarimBosaltmayiKapat } from "@/core/printers/moonraker";
import { processSingleton } from "@/core/printers/process-singleton";
import { releasePrintLock, tryAcquirePrintLock } from "@/core/printers/print-lock";
import { bumpMoonrakerStatus } from "@/core/printers/status-cache";
import { bosaltmaYuzdesi, type BosaltmaGorunumu } from "@/core/printers/bosaltma-durumu";

/**
 * FİLAMENT BOŞALTMA İŞİ — pencereden bağımsız arka plan işi.
 *
 * Eskiden iş isteğin yanıt akışına bağlıydı: pencere kapanınca yazıcı çalışmaya devam ediyor ama
 * kullanıcı ne olduğunu göremiyor, hata olursa da haberi olmuyordu. Boşaltmayı kafa kafa BİZ
 * yürüttüğümüz için uygulama ortada kapanırsa sıradaki kafalar hiç boşalmıyor ve yazıcıda yarım
 * oturum kalıyordu (`doing` bayrağı → sonraki baskı başlamaz). Artık:
 *   • Durum burada tutulur; pencere istediği an açılıp kaldığı yerden izler, kartta da görünür.
 *   • Sürerken güncelleme kurulmaz, bilgisayar uyumaz, "Çık" önce sorar (yaziciIsiBaslat).
 *   • Hata kalıcı bildirimdir. Uygulama yine de kapanırsa sonraki açılış yazıcıdaki yarım oturumu
 *     kapatır (ısıtıcılar kapanır) ve haber verir.
 */

interface Is {
  kafalar: BosaltmaGorunumu["kafalar"];
  durum: BosaltmaGorunumu["durum"];
  durdur: boolean;
  mesaj: string | null;
  bitti: number | null;
}

const isler = processSingleton("bosaltma_isleri", () => new Map<string, Is>());

/** Biten iş kartta bu kadar kalır; hata daha uzun, kullanıcı görmeden kaybolmasın. */
const SONUC_MS = { tamam: 60_000, hata: 15 * 60_000 } as const;

export interface BosaltmaYazicisi { id: string; name: string; host: string; port: number }

export function bosaltmaGorunumu(printerId: string, simdi = Date.now()): BosaltmaGorunumu | undefined {
  const is = isler.get(printerId);
  if (!is) return undefined;
  if (is.durum !== "suruyor" && is.bitti != null && simdi - is.bitti > SONUC_MS[is.durum]) {
    isler.delete(printerId);
    return undefined;
  }
  return {
    kafalar: is.kafalar, durum: is.durum, durduruluyor: is.durdur && is.durum === "suruyor", mesaj: is.mesaj,
    yuzde: bosaltmaYuzdesi(is.kafalar, simdi),
  };
}

/** Süren iş varsa kalan kafalardan vazgeç; bitmiş iş varsa sonucu ekrandan kaldır. */
export function bosaltmayiDurdur(printerId: string): BosaltmaGorunumu | undefined {
  const is = isler.get(printerId);
  if (is && is.durum !== "suruyor") isler.delete(printerId);
  else if (is) is.durdur = true;
  return bosaltmaGorunumu(printerId);
}

/** İşi başlatır ve hemen döner. Yazıcıda başka iş varsa null. */
export function bosaltmaBaslat(yazici: BosaltmaYazicisi, secilen: number[]): { bitis: Promise<void> } | null {
  if (!tryAcquirePrintLock(yazici.id)) return null;
  const is: Is = {
    kafalar: [...new Set(secilen)].sort((a, b) => a - b).map((kafa) => ({ kafa, durum: { asama: "bekliyor" } })),
    durum: "suruyor", durdur: false, mesaj: null, bitti: null,
  };
  isler.set(yazici.id, is);
  const isiBitir = yaziciIsiBaslat();
  yarimYaz({ ...yarimOku(), [yazici.id]: { pid: process.pid, printerName: yazici.name, host: yazici.host, port: yazici.port } });
  const basla = Date.now();
  baskiGunlugu({ olay: "bosaltma-basladi", yazici: yazici.name, kafalar: is.kafalar.map((k) => k.kafa + 1) });

  const bitis = (async () => {
    try {
      await moonrakerFilamentBosalt(yazici.host, yazici.port, is.kafalar.map((k) => k.kafa), (o) => {
        const satir = is.kafalar.find((k) => k.kafa === o.kafa);
        if (!satir) return;
        const onceki = satir.durum;
        const basladi = "basladi" in onceki && onceki.asama === o.asama ? onceki.basladi : Date.now();
        satir.durum = o.asama === "isiniyor" ? { asama: "isiniyor", sicaklik: o.sicaklik, hedef: o.hedef, basladi }
          : o.asama === "cekiliyor" ? { asama: "cekiliyor", basladi } : { asama: "bitti" };
      }, () => is.durdur);
      for (const k of is.kafalar) if (k.durum.asama === "bekliyor") k.durum = { asama: "atlandi" };
      is.durum = "tamam";
    } catch (e) {
      is.durum = "hata";
      is.mesaj = e instanceof Error ? e.message : "Filament boşaltılamadı.";
    } finally {
      is.bitti = Date.now();
      releasePrintLock(yazici.id);
      bumpMoonrakerStatus(yazici.host, yazici.port);
      isiBitir();
      const kalan = yarimOku();
      delete kalan[yazici.id];
      yarimYaz(kalan);
      baskiGunlugu({
        olay: is.durum === "tamam" ? "bosaltma-bitti" : "bosaltma-hata", yazici: yazici.name,
        sureSn: Math.round((is.bitti - basla) / 1000), ...(is.mesaj ? { sebep: is.mesaj } : {}),
      });
    }
    if (is.durum === "hata") {
      await yaziciSorunuBildir("Filament boşaltılamadı ⚠️", `${yazici.name} · ${kisaSebep(is.mesaj ?? "")}`);
    }
  })();
  return { bitis };
}

// ── Uygulama boşaltma ortasında kapandıysa ──────────────────────────────────

interface Yarim { pid: number; printerName: string; host: string; port: number }

const yarimYolu = () => path.join(getUserDataDir(), "filament-bosaltma.json");

function yarimOku(): Record<string, Yarim> {
  try {
    const j = JSON.parse(fs.readFileSync(yarimYolu(), "utf8")) as unknown;
    return j && typeof j === "object" ? (j as Record<string, Yarim>) : {};
  } catch {
    return {};
  }
}
function yarimYaz(v: Record<string, Yarim>): void {
  try {
    if (Object.keys(v).length === 0) fs.rmSync(yarimYolu(), { force: true });
    else fs.writeFileSync(yarimYolu(), JSON.stringify(v));
  } catch { /* kritik değil */ }
}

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
