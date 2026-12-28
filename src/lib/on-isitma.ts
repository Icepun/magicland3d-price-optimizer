import { kucukKayit } from "@/lib/kucuk-kayit";
import { baskiGunlugu } from "@/lib/print-transfer";
import { processSingleton } from "@/core/printers/process-singleton";

/**
 * ÖN ISITMA EMNİYETİ — uygulamadan ısıtılan yazıcı unutulursa 30 dk sonra soğutulur.
 *
 * U1'de süreyi yazıcının KENDİSİ tutar (`SET_IDLE_TIMEOUT`, bkz. moonrakerSicaklik). Bambu'da böyle bir
 * ayar yok: süre burada, dosyada durur; relay her turda bakar. Uygulama kapanıp açılırsa ilk turda soğutur.
 */
export const ISITMA_DK = 30;
const bellek = () => processSingleton("on_isitma", () => ({ v: null as Record<string, number> | null }));
const dosyasi = kucukKayit<number>("on-isitma.json");
const kayitlar = (): Record<string, number> => (bellek().v ??= dosyasi.oku());

/** Isıtma başladıysa bitiş anını yazar, soğutulduysa siler. */
export function isitmaKaydet(printerId: string, isitiliyor: boolean, simdi = Date.now()): void {
  const v = { ...kayitlar() };
  if (isitiliyor) v[printerId] = simdi + ISITMA_DK * 60_000;
  else delete v[printerId];
  bellek().v = v;
  dosyasi.yaz(v);
}

export function isitmaBitisi(printerId: string): number | null {
  return kayitlar()[printerId] ?? null;
}

/** Relay turu: süre dolduysa bir kez soğut. Baskı başladıysa ısıyı baskı yönetir, kayıt düşer. */
export function isitmayiIzle(y: { id: string; name: string }, basiyor: boolean, sogut: () => Promise<void>, simdi = Date.now()): void {
  const bitis = isitmaBitisi(y.id);
  if (bitis == null) return;
  if (basiyor) return isitmaKaydet(y.id, false);
  if (simdi < bitis) return;
  isitmaKaydet(y.id, false);
  baskiGunlugu({ olay: "on-isitma-suresi-doldu", yazici: y.name });
  void sogut().catch(() => { isitmaKaydet(y.id, true, simdi - (ISITMA_DK - 1) * 60_000); }); // 1 dk sonra yeniden dene
}
