/** Son aylar için sıfır çizgisini de kapsayan 320 × 56 görünüm. */
export function karEgrisi(degerler: readonly number[]) {
  if (degerler.length < 2 || !degerler.every(Number.isFinite)) return null;
  const alt = Math.min(0, ...degerler);
  const ust = Math.max(0, ...degerler);
  const y = (v: number) => ust === alt ? 28 : 4 + 48 * ((ust - v) / (ust - alt));
  const adim = 312 / (degerler.length - 1);
  let cizgi = `M4,${y(degerler[0])}`;
  for (let i = 1; i < degerler.length; i++) {
    // İki kontrol noktası komşu değerlerin arasında kalır. Grafik daha yüksek
    // bir kâr ya da daha büyük bir zarar ima etmez.
    const x = 4 + i * adim;
    const orta = x - adim / 2;
    cizgi += ` C${orta},${y(degerler[i - 1])} ${orta},${y(degerler[i])} ${x},${y(degerler[i])}`;
  }
  return { cizgi, alan: `${cizgi} L316,${y(0)} L4,${y(0)} Z` };
}

/** Sabit aralıkları önce düş. Kalan açıyı pozitif ciro paylarına göre dağıt.
 * Satış tutarı olmayan satırlar listede kalır, halkada dilim oluşturmaz. */
export function ciroDilimleri<T extends { ciro: number }>(satirlar: readonly T[]) {
  const dolu = satirlar.filter(s => Number.isFinite(s.ciro) && s.ciro > 0);
  const toplam = dolu.reduce((t, s) => t + s.ciro, 0);
  const bosluk = dolu.length > 1 ? Math.min(2.5, 180 / dolu.length) : 0;
  const aci = 360 - bosluk * dolu.length;
  let baslangic = 0;
  return dolu.map(satir => {
    const pay = aci * (satir.ciro / toplam);
    const dilim = { satir, baslangic, pay };
    baslangic += pay + bosluk;
    return dilim;
  });
}
