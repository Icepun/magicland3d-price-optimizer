/**
 * HEPSİBURADA ÜRÜN GÖRSELLERİ.
 *
 * Katalog listesi (`all-products-of-merchant`) görseli yalnız YÜKLENEN DOSYANIN ADIYLA verir
 * (`_0001_agacSiyah1.jpg`) — çözülebilir adres yok, bu yüzden eşleştirme penceresinde HB ilanları
 * görselsiz kalıyordu. Ürün sayfası (www.hepsiburada.com) otomatik isteğe 403 döner.
 *
 * Ölçüldü (8 Ara 2026, canlı): `products-by-merchant-and-status?productStatus=MATCHED` her ürün
 * için `matchedHbProductInfo[].images` içinde CDN ŞABLONU verir:
 *   https://productimages.hepsiburada.net/s/777/{size}/110002200351850.jpg
 * 502 ürün / 6 sayfa (~0,4 sn/sayfa); 319 aktif ilanın 319'u kapsandı. `{size}` serbest:
 * 100, 200-200, 500-500, 1500 hepsi 200 döner; geçersiz boyut 400.
 */

/** Saklanan boyut: kutucuklar `thumbUrl` ile küçültür; ilandan ürün yaratılınca ürün görseli olur. */
export const HB_GORSEL_BOYUTU = "500-500";

/** CDN şablonu → gerçek adres. Hepsiburada alan adında olmayan ya da https olmayan değer: null. */
export function hbGorselAdresi(sablon: unknown, boyut: string = HB_GORSEL_BOYUTU): string | null {
  if (typeof sablon !== "string") return null;
  const s = sablon.trim();
  if (!/^https:\/\/[\w.-]+\.hepsiburada\.net\/\S+$/i.test(s)) return null;
  return s.split("{size}").join(boyut);
}

/** Bir MATCHED sayfası → merchantSku (satıcı stok kodu) ↦ ilk geçerli görsel adresi. */
export function hbEslesmisGorseller(yanit: unknown): Map<string, string> {
  const sonuc = new Map<string, string>();
  const veri = (yanit as { data?: unknown } | null)?.data;
  if (!Array.isArray(veri)) return sonuc;
  for (const urun of veri) {
    const sku = typeof urun?.merchantSku === "string" ? urun.merchantSku.trim() : "";
    if (!sku || sonuc.has(sku)) continue;
    const bilgiler = Array.isArray(urun?.matchedHbProductInfo) ? urun.matchedHbProductInfo : [];
    for (const bilgi of bilgiler) {
      const gorseller: unknown[] = Array.isArray(bilgi?.images) ? bilgi.images : [];
      const adres = gorseller.map((g) => hbGorselAdresi(g)).find((a): a is string => a != null);
      if (adres) {
        sonuc.set(sku, adres);
        break;
      }
    }
  }
  return sonuc;
}

/**
 * Bütün MATCHED sayfalarını gezip görselleri toplar. Sayfa sayısı `totalPages`/`last` ile biter;
 * boş sayfa da biter. İSTEĞE BAĞLI veri: çağıran hatayı yutar, senkronu bloklamaz.
 */
export async function hbGorselleriTopla(
  sayfaGetir: (sayfa: number) => Promise<unknown>,
  enCokSayfa = 60
): Promise<Map<string, string>> {
  const tum = new Map<string, string>();
  for (let sayfa = 0; sayfa < enCokSayfa; sayfa++) {
    const yanit = (await sayfaGetir(sayfa)) as { data?: unknown; last?: unknown; totalPages?: unknown } | null;
    const veri = Array.isArray(yanit?.data) ? yanit.data : [];
    for (const [sku, adres] of hbEslesmisGorseller(yanit)) if (!tum.has(sku)) tum.set(sku, adres);
    const toplamSayfa = Number(yanit?.totalPages);
    if (yanit?.last === true || veri.length === 0 || (Number.isFinite(toplamSayfa) && sayfa + 1 >= toplamSayfa)) break;
  }
  return tum;
}
