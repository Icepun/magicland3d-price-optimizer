/**
 * STANT SATIŞI (fuar/stant "satış modu") — masaüstü ve telefonun ORTAK kuralları.
 *
 * Stok: `HazirlikKalemi.hazirAdet` stanta GETİRİLEN toplam adettir; stantta kalan = getirilen − satılan.
 * Satış getirilen adedi değiştirmez ki "Hazırlık" görünümü satılan ürünü "eksik, basılacak" sanmasın.
 * Ürünün online stoğu bu işin parçası değildir.
 *
 * Kâr: her satış, satıldığı andaki fiyat ve maliyeti kendi üzerinde taşır; fiyat ya da maliyet sonradan
 * değişse de yapılmış satışın kârı kaymaz. Nakit/kart farkı `hazirlikKarHesapla`'dan gelir.
 *
 * Fuar alanında internet kopar: cihaz her işlemi sıraya yazar ve bağlantı gelince aynı sırayla gönderir.
 * Ekran = sunucudaki durum + gönderilmemiş işlemler (`stantIslemleriUygula`). Satışın kimliğini cihaz
 * verir; aynı işlem iki kez gitse de tek satış yazılır.
 */
import { hazirlikKarHesapla } from "./ozel-hazirlik";

export type StantOdeme = "nakit" | "kart";

export interface StantSatisi {
  id: string;
  kalemId: string;
  ad: string;
  adet: number;
  /** KDV dahil, satıldığı fiyat. */
  birimFiyat: number;
  odeme: StantOdeme;
  satisAniMs: number;
  /** Adet başı, satış anındaki değerler. */
  uretimMaliyeti: number;
  filamentMaliyeti: number;
  paketlemeMaliyeti: number;
  maliyetBiliniyor: boolean;
  /** Yüzde (20 = %20). */
  kdvOrani: number;
  posOrani: number;
}

export interface StantDurumu {
  satislar: StantSatisi[];
  /** Kalem → stanta getirilen toplam adet. */
  getirilen: Record<string, number>;
}

export type StantIslemi =
  | { tur: "sat"; satis: StantSatisi }
  | { tur: "sil"; id: string }
  | { tur: "duzenle"; id: string; odeme?: StantOdeme; birimFiyat?: number }
  | { tur: "stok"; kalemId: string; kalan: number };

export const STANT_AZAMI_ADET = 100_000;
export const STANT_AZAMI_FIYAT = 10_000_000;

export function stantSatilanlar(satislar: readonly StantSatisi[]): Map<string, number> {
  const sonuc = new Map<string, number>();
  for (const s of satislar) sonuc.set(s.kalemId, (sonuc.get(s.kalemId) ?? 0) + s.adet);
  return sonuc;
}

/** Sayılmamış ürün de satılabilir → kalan eksiye düşmez, 0 görünür. */
export function stantKalan(getirilen: number, satilan: number): number {
  return Math.max(0, getirilen - satilan);
}

/** Gönderilmemiş işlemleri sunucudan gelen durumun üstüne sırayla uygula. Girdiyi değiştirmez. */
export function stantIslemleriUygula(durum: StantDurumu, islemler: readonly StantIslemi[]): StantDurumu {
  if (islemler.length === 0) return durum;
  let satislar = durum.satislar;
  let getirilen = durum.getirilen;
  for (const i of islemler) {
    if (i.tur === "sat") {
      if (!satislar.some((s) => s.id === i.satis.id)) satislar = [i.satis, ...satislar];
    } else if (i.tur === "sil") {
      satislar = satislar.filter((s) => s.id !== i.id);
    } else if (i.tur === "duzenle") {
      satislar = satislar.map((s) =>
        s.id === i.id ? { ...s, odeme: i.odeme ?? s.odeme, birimFiyat: i.birimFiyat ?? s.birimFiyat } : s
      );
    } else {
      getirilen = { ...getirilen, [i.kalemId]: i.kalan + (stantSatilanlar(satislar).get(i.kalemId) ?? 0) };
    }
  }
  return { satislar, getirilen };
}

/** Satışın kârı (TL). Maliyeti bilinmeyen ürünün kârı da bilinmez → null (0 değil). */
export function stantSatisKari(s: StantSatisi): number | null {
  if (!s.maliyetBiliniyor) return null;
  const k = hazirlikKarHesapla({
    satisFiyati: s.birimFiyat,
    uretimMaliyeti: s.uretimMaliyeti,
    filamentMaliyeti: s.filamentMaliyeti,
    paketlemeMaliyeti: s.paketlemeMaliyeti,
    kdvOrani: s.kdvOrani,
    posOrani: s.posOrani,
  });
  return (s.odeme === "kart" ? k.kartKar : k.nakitKar) * s.adet;
}

export interface StantUrunOzeti {
  kalemId: string;
  ad: string;
  adet: number;
  ciro: number;
  /** null = hiçbir satışının maliyeti bilinmiyor. */
  kar: number | null;
}

export interface StantOzeti {
  adet: number;
  ciro: number;
  nakitCiro: number;
  kartCiro: number;
  /** Maliyeti bilinen satışların kârı; hiçbiri bilinmiyorsa null. */
  kar: number | null;
  /** Kârın, AYNI satışların cirosuna oranı (0.4 = %40); hesaplanamıyorsa null. */
  karOrani: number | null;
  /** Maliyeti girilmemiş ürünlerden satılan adet — kâra katılmadı. */
  maliyetsizAdet: number;
  /** Çok satılandan aza. */
  urunler: StantUrunOzeti[];
}

export function stantOzeti(satislar: readonly StantSatisi[]): StantOzeti {
  const urunler = new Map<string, StantUrunOzeti>();
  let adet = 0, ciro = 0, nakitCiro = 0, kar = 0, bilinenCiro = 0, maliyetsizAdet = 0;
  for (const s of satislar) {
    const tutar = s.birimFiyat * s.adet;
    const satisKari = stantSatisKari(s);
    adet += s.adet;
    ciro += tutar;
    if (s.odeme === "nakit") nakitCiro += tutar;
    if (satisKari == null) maliyetsizAdet += s.adet;
    else {
      kar += satisKari;
      bilinenCiro += tutar;
    }
    const u = urunler.get(s.kalemId) ?? { kalemId: s.kalemId, ad: s.ad, adet: 0, ciro: 0, kar: null };
    u.adet += s.adet;
    u.ciro += tutar;
    if (satisKari != null) u.kar = (u.kar ?? 0) + satisKari;
    urunler.set(s.kalemId, u);
  }
  const bilinen = adet > maliyetsizAdet;
  return {
    adet,
    ciro,
    nakitCiro,
    kartCiro: ciro - nakitCiro,
    kar: bilinen ? kar : null,
    karOrani: bilinen && bilinenCiro > 0 ? kar / bilinenCiro : null,
    maliyetsizAdet,
    urunler: [...urunler.values()].sort((a, b) => b.adet - a.adet || b.ciro - a.ciro || a.ad.localeCompare(b.ad, "tr")),
  };
}

/** Türkiye takvim günü ("2026-12-26") — satışları güne göre ayırmak için. */
export function stantGunu(ms: number): string {
  return new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Pazaryeri başlığını kartta okunur hâle getir: model kodu ve "one size" atılır; seçenek (boy, renk,
 * model) ayrı döner — uzun ad kesilince "15 cm" ile "25 cm" karışmasın. Başlıkta da yazan seçenek
 * tekrarlanmaz ("… Pasta 15 cm · 15 cm" → "… Pasta" + "15 cm").
 */
export function stantAdiParcala(ham: string): { ad: string; secenek: string | null } {
  const kirp = (t: string) => t.replace(/\s{2,}/g, " ").replace(/^[\s,·—-]+|[\s,·—-]+$/g, "");
  const duz = (t: string) => t.toLocaleLowerCase("tr-TR").replace(/[^\p{L}\p{N}]/gu, "");
  const temiz = kirp(ham.replace(/,?\s*\bone size\b/gi, "").replace(/\bM(?:L)?3D[A-Z0-9]*(?:-[A-Z0-9]+)*\b/g, "").replace(/\s+,/g, ","));
  const ayrac = temiz.lastIndexOf(" · ");
  if (ayrac < 0) return { ad: temiz || ham.trim(), secenek: null };
  const secenek = kirp(temiz.slice(ayrac + 3));
  let ad = kirp(temiz.slice(0, ayrac));
  // Seçenek adın sonunda da yazıyorsa oradan at (sondan kısalt, düz hâli eşleşen en kısa parça).
  if (secenek && duz(ad).endsWith(duz(secenek)) && duz(ad) !== duz(secenek)) {
    let i = ad.length;
    while (i > 0 && duz(ad.slice(i)) !== duz(secenek)) i--;
    ad = kirp(ad.slice(0, i));
  }
  return { ad: ad || ham.trim(), secenek: secenek || null };
}

export function stantAdi(ham: string): string {
  const { ad, secenek } = stantAdiParcala(ham);
  return secenek ? `${ad} · ${secenek}` : ad;
}

/** Güvenli bağlam olmayan sayfada da çalışan kimlik (`crypto.randomUUID` orada yok). */
export function stantKimlik(): string {
  const r = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `s${Date.now().toString(36)}${r()}${r()}`;
}

/** Cihazda saklanan işlem sırasını oku; bozuk satır atılır, gerisi korunur. */
export function stantIslemleriOku(metin: string | null | undefined): StantIslemi[] {
  if (!metin) return [];
  try {
    const ham: unknown = JSON.parse(metin);
    if (!Array.isArray(ham)) return [];
    return ham.filter((i): i is StantIslemi => {
      if (!i || typeof i !== "object") return false;
      const x = i as Record<string, unknown>;
      if (x.tur === "sat") {
        const s = x.satis as Partial<StantSatisi> | undefined;
        return typeof s?.id === "string" && typeof s.kalemId === "string" && Number.isFinite(s.birimFiyat);
      }
      if (x.tur === "stok") return typeof x.kalemId === "string" && Number.isInteger(x.kalan);
      return (x.tur === "sil" || x.tur === "duzenle") && typeof x.id === "string";
    });
  } catch {
    return [];
  }
}
