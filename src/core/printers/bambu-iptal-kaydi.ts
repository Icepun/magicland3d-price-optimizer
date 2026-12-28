/**
 * BEKLEYEN PARÇA İPTALİ KAYBOLMASIN (Bambu). Baskı başında, duraklatmada ya da filament değişiminde
 * istenen iptal yazıcı basmaya geçene kadar SIRADA bekliyor (bkz. bambu-atlama.ts) ve sıra yalnız
 * bellekteydi: uygulama o arada kapanırsa istek sessizce kayboluyor, kullanıcı iptal ettiğini sandığı
 * parçanın basıldığını sonradan görüyordu. Sıra diske yazılır; uygulama aynı baskı sürerken açılırsa
 * kaldığı yerden devam eder, baskı bu arada bittiyse açıkça söylenir.
 */
import { kucukKayit } from "@/lib/kucuk-kayit";
import { processSingleton } from "./process-singleton";

interface Kayit { is: string; isNo: string | null; baslangic: number | null; ids: number[]; tumIdler?: number[]; pid: number }

const dosya = kucukKayit<Kayit>("bambu-bekleyen-iptal.json");
const bellek = () => processSingleton("bambu_iptal_kaydi", () => ({ v: null as Record<string, Kayit> | null, kayip: new Map<string, { is: string; adet: number }>() }));
const kayitlar = () => (bellek().v ??= dosya.oku());

function kimlik(print: Record<string, unknown>): { isNo: string | null; baslangic: number | null } {
  const no = String(print.subtask_id ?? "");
  const t = Number(print.gcode_start_time);
  return { isNo: /^[1-9]\d*$/.test(no) ? no : null, baslangic: Number.isSafeInteger(t) && t > 1_000_000_000 ? t : null };
}

/** Aynı baskı mı? Ad yetmez (aynı dosya yeniden basılabilir): iş numarası ya da başlangıç anı da tutmalı. */
function ayniIs(k: Kayit, is: string | null, print: Record<string, unknown>): boolean {
  if (!is || k.is !== is) return false;
  const s = kimlik(print);
  if (k.isNo && s.isNo) return k.isNo === s.isNo;
  if (k.baslangic && s.baslangic) return k.baslangic === s.baslangic;
  return k.pid === process.pid;
}

/** Sıradaki iptaller değiştiyse yaz (değişmediyse diske dokunmaz). */
export function iptalKaydiYaz(serial: string, is: string | null, print: Record<string, unknown>, ids: number[], tumIdler?: number[]): void {
  const v = kayitlar();
  const eski = v[serial];
  if (!ids.length || !is) {
    if (!eski) return;
    const { [serial]: _sil, ...kalan } = v;
    void _sil;
    bellek().v = kalan;
    dosya.yaz(kalan);
    return;
  }
  const yeni: Kayit = { is, ...kimlik(print), ids: [...ids].sort((a, b) => a - b), ...(tumIdler ? { tumIdler } : {}), pid: process.pid };
  if (JSON.stringify(eski) === JSON.stringify(yeni)) return;
  const son = { ...v, [serial]: yeni };
  bellek().v = son;
  dosya.yaz(son);
}

/**
 * Yeni bağlantıda ilk anlamlı raporla bir kez çağrılır. Aynı baskı sürüyorsa sırayı döndürür; baskı
 * bittiyse ya da değiştiyse kaydı siler ve (yazıcıya hiç ulaşmadıysa) kayıp olarak işaretler.
 */
export function iptalKaydiAl(serial: string, is: string | null, print: Record<string, unknown>, suruyor: boolean, atlanan: readonly number[]): { ids: number[]; tumIdler?: number[] } | null {
  const k = kayitlar()[serial];
  if (!k) return null;
  const ayni = ayniIs(k, is, print);
  const kalan = ayni ? k.ids.filter((id) => !atlanan.includes(id)) : k.ids;
  if (suruyor && ayni) return kalan.length ? { ids: kalan, tumIdler: k.tumIdler } : null;
  iptalKaydiYaz(serial, null, print, []);
  // Kullanıcının durdurduğu/hatayla biten baskıda söylenecek bir şey yok.
  const durduruldu = ayni && String(print.gcode_state ?? "").toUpperCase() === "FAILED";
  if (kalan.length && !durduruldu) bellek().kayip.set(serial, { is: k.is, adet: kalan.length });
  return null;
}

/** Yazıcıya ulaşamadan baskısı biten iptaller — döndürülen bildirildi sayılır. */
export function kayipIptalAl(serial: string): { is: string; adet: number } | null {
  const k = bellek().kayip.get(serial) ?? null;
  bellek().kayip.delete(serial);
  return k;
}
