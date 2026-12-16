/**
 * Panel ve telefon aktarıcısı aynı baskının ölçümlerini paylaşır. Aynı dosya
 * yeniden başladığında veya bilgisayar uyandığında önceki hız taşınmaz.
 */
import type { BambuStatus } from "./bambu";
import { bitisCapasi } from "./bitis-capasi";
import { pickProgress, resolveEta, type EtaResult } from "./eta";
import { gucNesli } from "./guc-durumu";
import type { MoonrakerStatus } from "./moonraker";
import { processSingleton } from "./process-singleton";

type Nokta = { progress: number; elapsed: number };
interface Olcum extends Nokta {
  key: string;
  eta: EtaResult;
  tahmin: number | null;
  iptaldenSonra?: Nokta;
}

const olcumler = processSingleton("baskiSureOlcumleri", () => new Map<string, Olcum>());

function kaydet(id: string, olcum: Olcum) {
  olcumler.set(id, olcum);
  if (olcumler.size > 200) olcumler.delete(olcumler.keys().next().value!);
}

type MoonVerisi = Pick<MoonrakerStatus, "jobKey" | "filename" | "state" | "progress" | "progressSource" |
  "printDurationSec" | "excludedObjects">;

export function moonrakerKalanSure(id: string, st: MoonVerisi, tahmin: number | null): EtaResult {
  const { progress, printDurationSec: elapsed } = st;
  const iptal = [...new Set(st.excludedObjects ?? [])].sort();
  const key = JSON.stringify([gucNesli(), st.filename, st.jobKey, st.progressSource, iptal]);
  let onceki = olcumler.get(id);
  if (onceki && (onceki.key !== key || elapsed < onceki.elapsed || progress < onceki.progress)) onceki = undefined;
  const ilkTahmin = tahmin ?? onceki?.tahmin ?? null;
  const ayniAdim = onceki && onceki.progress === progress && onceki.tahmin === ilkTahmin ? onceki : null;
  const eta = resolveEta({
    progress, elapsedSec: elapsed, slicerEstimateSec: ilkTahmin,
    prev: ayniAdim?.eta.totalSec ? { progress, totalSec: ayniAdim.eta.totalSec } : null,
  });
  if (st.state !== "printing" && st.state !== "paused") {
    olcumler.delete(id);
    if (st.state === "complete") return { ...eta, remainingSec: 0, totalSec: elapsed };
    return eta;
  }

  // İptal edilen parça sayısından süre düşme. Yalnız yazıcının doğruladığı
  // atlamadan sonraki M73 hızını ölç. Kule, kafa ve ısı beklemeleri bu süreye dahildir.
  const ilk = iptal.length && st.progressSource === "slicer"
    ? onceki?.iptaldenSonra ?? { progress, elapsed } : undefined;
  if (ayniAdim && ayniAdim.eta.totalSec === eta.totalSec) eta.source = ayniAdim.eta.source;
  if (!ayniAdim && ilk && eta.source === "measured" && eta.remainingSec && progress < 1) {
    const fark = progress - ilk.progress;
    const sure = elapsed - ilk.elapsed;
    // Yüzde yuvarlaması ve tek bir hızlı katmanın etkisini sınırla.
    if (fark >= 0.03 && sure >= 30) {
      const yeni = sure / fark * (1 - progress);
      const oran = Math.min(1.5, Math.max(0.5, yeni / eta.remainingSec));
      const agirlik = Math.min(1, (fark - 0.02) / 0.06);
      eta.remainingSec = Math.round(eta.remainingSec * (1 + (oran - 1) * agirlik));
      eta.totalSec = Math.round(elapsed + eta.remainingSec);
    }
  }
  kaydet(id, { key, progress, elapsed, tahmin: ilkTahmin, eta, iptaldenSonra: ilk });
  return eta;
}

type BambuVerisi = Pick<BambuStatus, "filename" | "jobKey" | "startedAtMs" | "percent" | "remainingSec">;

type BambuOlcum = {
  key: string;
  beklemeMs: number;
  durdu: number | null;
  son: number;
  olcum: { progress: number; totalSec: number } | null;
};
const bambuOlcumler = processSingleton("bambuSureOlcumleri", () => new Map<string, BambuOlcum>());

export function bambuKalanSure(id: string, bs: BambuVerisi, durum: string, simdi: number) {
  const picked = pickProgress({ printerPercent: bs.percent });
  const key = JSON.stringify([gucNesli(), id, bs.filename, bs.jobKey ?? bs.startedAtMs]);
  const gecenMs = bs.startedAtMs == null ? null : Math.max(0, simdi - bs.startedAtMs);
  let kayit = bambuOlcumler.get(id);
  if (!kayit || kayit.key !== key || kayit.son > simdi) {
    if (kayit) bitisCapasi(kayit.key, null, null, simdi);
    kayit = { key, beklemeMs: 0, durdu: null, son: simdi, olcum: null };
  }
  // Yazıcı dakika bildirmediğinde kullanılan hız, gözlenen duraklamaları içermez.
  if (kayit.durdu != null) kayit.beklemeMs += simdi - kayit.durdu;
  kayit.son = simdi;
  kayit.durdu = durum === "paused" ? simdi : null;
  const eta = resolveEta({
    progress: picked.progress,
    elapsedSec: gecenMs == null ? null : Math.max(0, gecenMs - kayit.beklemeMs) / 1000,
    printerRemainingSec: bs.remainingSec,
    prev: kayit.olcum,
  });
  if (durum !== "printing" && durum !== "paused") {
    bitisCapasi(key, null, null, simdi);
    bambuOlcumler.delete(id);
    eta.remainingSec = durum === "finished" ? 0 : null;
    return { picked, eta };
  }
  kayit.olcum = eta.source === "measured" && eta.totalSec
    ? { progress: picked.progress, totalSec: eta.totalSec } : null;
  bambuOlcumler.set(id, kayit);
  if (bambuOlcumler.size > 200) bambuOlcumler.delete(bambuOlcumler.keys().next().value!);
  // Hazırlıkta gelen sıfır, yazıcıdan alınmış geçerli bir dakika değeri değildir.
  const bitis = bitisCapasi(key, eta.source === "printer" ? bs.remainingSec : null,
    eta.remainingSec, simdi, durum === "paused");
  if (bitis != null) eta.remainingSec = Math.max(0, Math.round((bitis - simdi) / 1000));
  return { picked, eta };
}
