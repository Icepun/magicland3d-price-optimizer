import { gizlilikAbone, pencereGizliMi } from "@/lib/pencere-gorunur";

/**
 * Gizliyken sonraki kareyi bile isteme. Görünür olunca ilk adımın süresi
 * sıfırdır, tepside geçen süre elle oynatılan önizlemeyi ileri sarmaz.
 * Canlı konum yine yazıcının kendi zamanına göre hesaplanır.
 */
export function gorunurKareler(
  ciz: (t: number, saniye: number) => void | false,
  { hedef, aralikMs = 0 }: { hedef?: HTMLElement; aralikMs?: number } = {},
): () => void {
  let bitti = false;
  let bekleyen: number | null = null;
  let son: number | null = null;
  let ekranda = !hedef || typeof IntersectionObserver === "undefined";

  function duraklat() {
    if (bekleyen !== null) cancelAnimationFrame(bekleyen);
    bekleyen = null;
    son = null;
  }

  function guncelle() {
    if (bitti) return;
    if (!ekranda || pencereGizliMi()) return duraklat();
    if (bekleyen === null) bekleyen = requestAnimationFrame(adim);
  }

  function adim(t: number) {
    bekleyen = null;
    if (bitti || !ekranda || pencereGizliMi()) return duraklat();
    if (son === null || t - son >= aralikMs) {
      const dt = son === null ? 0 : Math.max(0, (t - son) / 1000);
      son = t;
      if (ciz(t, dt) === false) return birak();
    }
    guncelle();
  }

  const aboneligiBirak = gizlilikAbone(guncelle);
  let gozlemci: IntersectionObserver | undefined;
  if (hedef && !ekranda) {
    gozlemci = new IntersectionObserver(kayitlar => {
      const sonKayit = kayitlar.at(-1);
      if (!sonKayit) return;
      ekranda = sonKayit.isIntersecting;
      guncelle();
    }, { threshold: 0.01 });
    gozlemci.observe(hedef);
  }
  guncelle();

  function birak() {
    if (bitti) return;
    bitti = true;
    duraklat();
    gozlemci?.disconnect();
    aboneligiBirak();
  }
  return birak;
}
