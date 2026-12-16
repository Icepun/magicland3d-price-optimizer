import type { QueryClient } from "@tanstack/react-query";

/**
 * STOĞU TÜM ÖNBELLEKLERE YAMA — saf (ağ yok; kökteki testler doğrudan içe aktarır).
 *
 * Telefonda stok DÖRT ayrı önbellekte duruyor: ürün listesi (`dashboard-data`, Ürünler sekmesi
 * ve Üretim planı), eşleştirme listesi (`match-products`, sipariş kârı), ürün detayı
 * (`product`) ve varyant grubu (`variant-group`, detaydaki "Varyant grubu" bölümü).
 *
 * ⚠️ SAHADA YAŞANDI (23 Eyl 2026): stok değişince yalnız ilk ikisi ve detay güncelleniyordu;
 * varyant grubu listesi ESKİ stoğu göstermeye devam ediyordu (varsayılan tazelik 5 dk). Varyant
 * üründe stok düşüp geri gelince grup listesi eski değerde takılı kalıyordu. Tek fonksiyonun
 * hepsini birden yamaması, bir önbelleğin unutulmasını imkânsız kılar.
 */
export interface StokDegisimi {
  id: string;
  stock: number;
}

type Stoklu = { id: string; stock: number };

type Yazim = { adet: number; dogrulanan?: number };
type StokDurumu = {
  yazilan: Map<string, Yazim>;
  tur: Set<string> | null;
  sonSorgu: number;
  sonDeneme: number;
  suren: Promise<number> | null;
};
const durumlar = new WeakMap<QueryClient, StokDurumu>();

export function stokDurumu(qc: QueryClient): StokDurumu {
  let durum = durumlar.get(qc);
  if (!durum) {
    durum = { yazilan: new Map(), tur: null, sonSorgu: 0, sonDeneme: 0, suren: null };
    durumlar.set(qc, durum);
  }
  return durum;
}

/** Aynı ürünün sıradaki dokunuşları sürerken önceki yanıt ekrandaki toplamı ezmesin. */
export function stokYazimiBaslat(qc: QueryClient, id: string, onceki?: number) {
  const durum = stokDurumu(qc);
  durum.tur?.add(id);
  const yazim = durum.yazilan.get(id) ?? { adet: 0, dogrulanan: onceki };
  durum.yazilan.set(id, yazim);
  yazim.adet++;
  return (sonuc?: number) => {
    if (sonuc !== undefined) yazim.dogrulanan = sonuc;
    if (--yazim.adet > 0) return null;
    durum.yazilan.delete(id);
    return { stock: yazim.dogrulanan };
  };
}

export function stoklariYama(qc: QueryClient, items: readonly StokDegisimi[]): number {
  if (items.length === 0) return 0;
  const harita = new Map(items.map((i) => [i.id, i.stock]));
  const yama = <T extends Stoklu>(p: T): T => {
    const yeni = harita.get(p.id);
    return yeni === undefined || yeni === p.stock ? p : { ...p, stock: yeni };
  };
  // setQueryData stok dışındaki alanların da okuma zamanını ilerletir ve bekleyen
  // tazelemeyi kaldırır. Yalnız değişen veriyi yayınla, sorgunun durumuna dokunma.
  function guncelle<T>(kok: string, degistir: (veri: T) => T) {
    for (const q of qc.getQueryCache().findAll({ queryKey: [kok] })) {
      const eski = q.state.data as T;
      if (!eski) continue;
      const data = degistir(eski);
      if (data !== eski) q.setState({ data });
    }
  }
  const liste = (eski: Stoklu[]) => {
    let yeni: Stoklu[] | undefined;
    for (let i = 0; i < eski.length; i++) {
      const urun = yama(eski[i]);
      if (urun === eski[i]) continue;
      yeni ??= eski.slice();
      yeni[i] = urun;
    }
    return yeni ?? eski;
  };
  guncelle("dashboard-data", liste);
  guncelle("match-products", liste);
  guncelle<Stoklu>("product", yama);
  guncelle<{ members: Stoklu[] }>("variant-group", grup => {
    const members = liste(grup.members);
    return members === grup.members ? grup : { ...grup, members };
  });
  return items.length;
}

/** Önbellekteki stoklu verinin EN ESKİ alınma anı — "bundan sonra ne değişti" sorusunun başı. */
export function enEskiStokOkumasi(qc: QueryClient): number {
  const kokler = new Set(["dashboard-data", "match-products", "product", "variant-group"]);
  let enEski = 0;
  for (const q of qc.getQueryCache().getAll()) {
    const kok = q.queryKey[0];
    if (typeof kok !== "string" || !kokler.has(kok) || q.state.data == null) continue;
    const t = q.state.dataUpdatedAt;
    if (t > 0 && (enEski === 0 || t < enEski)) enEski = t;
  }
  return enEski;
}
