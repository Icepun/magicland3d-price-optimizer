import { kargoFirmasiKodu, kesintiTarihi, tarifeDonemiBul, type KargoBaglami } from "./kargo-tarife";

/**
 * TRENDYOL PLATFORM HİZMET BEDELİ — döneme göre tutar (KDV DAHİL, sipariş başına).
 *
 * Kullanıcının gider kuralı tek tutar taşıyor; tarihi yok. Kural elle değiştirilse geçmiş siparişlerin
 * kârı da değişirdi. Bu yüzden kural Trendyol'un bilinen tutarlarından birini taşıyorsa, siparişin
 * kargoya verildiği günün tutarı kullanılır; kullanıcının girdiği başka bir tutara dokunulmaz.
 *
 * Kaynak: satıcı maili, 30 Ara 2026 — 1 Şubat 2027'den itibaren taşımaya verilen pakette 13,99 + KDV
 * (önce 10,99 + KDV). "Bugün Kargoda" indirimi (4,99 + KDV) kullanılmıyor (Berke, 2 Oca 2027).
 */
export const TRENDYOL_HIZMET_BEDELLERI: readonly { baslangic: Date | null; tutar: number }[] = [
  { baslangic: null, tutar: 13.19 },
  { baslangic: new Date("2027-02-01T00:00:00+03:00"), tutar: 16.79 },
];

interface GiderKurali {
  platform?: string | null;
  type: string;
  value: number;
}

const ayniTutar = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** Kural Trendyol'un kendi hizmet bedeli mi (bilinen tutarlardan biri)? */
export function trendyolHizmetBedeliMi(kural: GiderKurali): boolean {
  return (
    kural.platform === "trendyol" &&
    (kural.type === "fixed" || kural.type === "per_order") &&
    TRENDYOL_HIZMET_BEDELLERI.some((d) => ayniTutar(d.tutar, kural.value))
  );
}

function donemTutari(tarih: Date): number {
  const t = tarih.getTime();
  let tutar = TRENDYOL_HIZMET_BEDELLERI[0].tutar;
  for (const d of TRENDYOL_HIZMET_BEDELLERI) if (d.baslangic && t >= d.baslangic.getTime()) tutar = d.tutar;
  return tutar;
}

/** Kuralları verilen günün hizmet bedeliyle döndürür; değişen kural yoksa aynı dizi. */
export function giderKurallariTarihli<T extends GiderKurali>(kurallar: T[], tarih: Date): T[] {
  const tutar = donemTutari(tarih);
  if (!kurallar.some((k) => trendyolHizmetBedeliMi(k) && !ayniTutar(k.value, tutar))) return kurallar;
  return kurallar.map((k) => (trendyolHizmetBedeliMi(k) ? { ...k, value: tutar } : k));
}

/** Kuralın bugünden sonraki ilk tutar değişikliği (ekranda göstermek için); yoksa null. */
export function siradakiHizmetBedeli(kural: GiderKurali, simdi: Date): { baslangic: Date; tutar: number } | null {
  if (!trendyolHizmetBedeliMi(kural)) return null;
  const sonraki = TRENDYOL_HIZMET_BEDELLERI.find((d) => d.baslangic && d.baslangic.getTime() > simdi.getTime());
  return sonraki?.baslangic ? { baslangic: sonraki.baslangic, tutar: sonraki.tutar } : null;
}

/**
 * Kayıtlı siparişin kargo bilgisi, kesilecek BEDELİ değiştirecek biçimde mi değişti? Sipariş ilk
 * yakalandığında firma ve kargoya veriliş günü belli değil; sonradan firma değişince (Trendyol Express →
 * DHL) ya da paket yeni tarifede yola çıkınca kayıtlı kâr eski bedelle kalıyordu. Bedeli etkilemeyen
 * farklar (yalnız yeni alan eklenmesi gibi) geçmiş kârı yeniden AÇMAZ.
 */
export function kargoBedeliDegisti(
  platform: string,
  siparisTarihi: Date,
  eski: KargoBaglami | null,
  yeni: KargoBaglami | null
): boolean {
  if (!eski || !yeni) return false;
  const ozet = (b: KargoBaglami) => {
    // Saklanan bağlamda "henüz verilmedi" ayrı yazılmaz → sipariş tarihiyle karşılaştırılır.
    const kargolanma = b.kargolanma ?? undefined;
    const donem = tarifeDonemiBul(platform, siparisTarihi, kargolanma);
    return [
      donem?.id,
      kargoFirmasiKodu(b.firma) ?? donem?.varsayilanFirma,
      b.hizliTeslimat === true && b.gecKargolandi !== true,
      platform === "trendyol" ? donemTutari(kesintiTarihi(siparisTarihi, kargolanma)) : null,
    ].join("|");
  };
  return ozet(eski) !== ozet(yeni);
}
