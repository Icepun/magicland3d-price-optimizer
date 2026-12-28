import { baskiGunlugu, kisaSebep, yaziciSorunuBildir } from "@/lib/print-transfer";
import { bambuMakaraDegistir } from "@/core/printers/bambu";
import type { BambuMakaraIsi } from "@/core/printers/bambu-makara";
import { processSingleton } from "@/core/printers/process-singleton";
import { releasePrintLock, tryAcquirePrintLock } from "@/core/printers/print-lock";
import { bumpBambuStatus } from "@/core/printers/status-cache";

/**
 * Bambu'da boşalt / makara yükle — arka plan işi. Hareketi yazıcı kendisi yürütür (uygulama kapansa da
 * biter), burada yalnız durumu izlenir: pencere kapansa da kartta görünür, hata bildirim olur.
 */
type Is = BambuMakaraIsi & { bitti: number | null };
const isler = processSingleton("bambu_makara_isleri", () => new Map<string, Is>());
const SONUC_MS = { tamam: 45_000, hata: 15 * 60_000 } as const;

export function bambuMakaraGorunumu(printerId: string, simdi = Date.now()): BambuMakaraIsi | undefined {
  const is = isler.get(printerId);
  if (!is) return undefined;
  if (is.durum !== "suruyor" && is.bitti != null && simdi - is.bitti > SONUC_MS[is.durum]) {
    isler.delete(printerId);
    return undefined;
  }
  const { hedef, durum, adim, sicaklik, hedefIsi, mesaj } = is;
  return { hedef, durum, adim, sicaklik, hedefIsi, mesaj };
}

export function bambuMakaraSonucunuKapat(printerId: string): void {
  if (isler.get(printerId)?.durum !== "suruyor") isler.delete(printerId);
}

/** Yazıcıda başka işlem sürüyorsa null. */
export function bambuMakaraBaslat(
  y: { id: string; name: string; host: string; accessCode: string; serial: string }, hedef: number | null,
): { bitis: Promise<void> } | null {
  if (!tryAcquirePrintLock(y.id)) return null;
  const is: Is = { hedef, durum: "suruyor", adim: "bekliyor", sicaklik: null, hedefIsi: null, mesaj: null, bitti: null };
  isler.set(y.id, is);
  const basla = Date.now();
  const bitis = (async () => {
    try {
      await bambuMakaraDegistir(y.host, y.accessCode, y.serial, hedef, (o) => Object.assign(is, o));
      is.durum = "tamam";
    } catch (e) {
      is.durum = "hata";
      is.mesaj = e instanceof Error ? e.message : "İşlem tamamlanamadı.";
    } finally {
      is.bitti = Date.now();
      releasePrintLock(y.id);
      bumpBambuStatus(y.host, y.serial);
      baskiGunlugu({ olay: `makara-${is.durum}`, yazici: y.name, hedef: hedef == null ? "bosalt" : hedef + 1, sureSn: Math.round((is.bitti - basla) / 1000), ...(is.mesaj ? { sebep: is.mesaj } : {}) });
    }
    // İlk saniyelerde gelen hata zaten açık pencerede görünür; geç gelen için kullanıcı başında olmayabilir.
    if (is.durum === "hata" && Date.now() - basla > 30_000) {
      await yaziciSorunuBildir("Filament işlemi yarım kaldı ⚠️", `${y.name} · ${kisaSebep(is.mesaj ?? "")}`);
    }
  })();
  return { bitis };
}
