import type { QueryClient } from "@tanstack/react-query";
import type { StokIstegi } from "@/core/stock-sync";
import { markStockWritePending, patchStocksInCache } from "./products-cache";

type UrunSirasi = {
  gorunen: number;
  dogrulanan?: number;
  bekleyen?: StokIstegi;
  yaziliyor: boolean;
  // Sunucuya gönderilen isteğin ekranda beklenen sonucu. Arkasından gelen elle giriş
  // bunu karşılaştırır, araya giren cihazın bildirdiği yeni değeri onaylamış sayılmaz.
  yolda?: number;
  bekleyenler?: Array<(stock?: number) => void>;
  timer?: ReturnType<typeof setTimeout>;
};

type Sonuc = { ok: boolean; stock?: number; hata?: string };

const istekLimiti = () => AbortSignal.timeout(10_000);
const bekle = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Yerel ağda HTTP ile açılan tarayıcılarda randomUUID kullanılamayabilir. */
function islemKimligi() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
}

async function kaydet(id: string, degisim: StokIstegi): Promise<Sonuc> {
  // Yeni kullanıcı işlemi yeni kimlik alır. Ağ tekrarları hep aynı kimliği taşır.
  const operationId = islemKimligi();
  const body = JSON.stringify({ operationId, ...degisim });
  const url = "/api/products/stock?" + new URLSearchParams({ id, operationId });
  const cakisma = (stock: number): Sonuc => ({
    ok: false, stock, hata: `Stok başka bir yerde değişti. Güncel adet ${stock}. Girişin kaydedilmedi.`,
  });
  let sonStok: number | undefined;
  for (let deneme = 0; deneme < 3; deneme++) {
    let kalici = false;
    try {
      const res = await fetch(`/api/products/${encodeURIComponent(id)}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body, signal: istekLimiti(),
      });
      kalici = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      if (res.ok || res.status === 409) {
        const data = await res.json();
        if (data.id === id && data.operationId === operationId && Number.isSafeInteger(data.stock)) {
          if (res.status === 409 && data.code === "STOCK_CONFLICT") return cakisma(data.stock);
          if (res.ok) return { ok: true, stock: data.stock };
        }
      }
    } catch { /* Bağlantı kopsa da değişiklik uygulanmış olabilir. */ }
    try {
      const res = await fetch(url, { cache: "no-store", signal: istekLimiti() });
      if (res.ok) {
        const data = await res.json();
        if (data.id === id && Number.isSafeInteger(data.stock)) {
          if (data.code === "STOCK_CONFLICT") return cakisma(data.stock);
          sonStok = data.stock;
          if (!kalici && data.applied === true) return { ok: true, stock: data.stock };
        }
      }
    } catch { /* Aynı işlem kimliğiyle tekrar denenecek. */ }
    if (kalici) return { ok: false, stock: sonStok, hata: "Stok değişikliği reddedildi. Ürünü ve miktarı kontrol et." };
    if (deneme < 2) await bekle(400 * (deneme + 1));
  }
  return { ok: false, stock: sonStok };
}

function uygula(stok: number, istek: StokIstegi) {
  return "stock" in istek ? istek.stock : Math.max(0, stok + istek.stockDelta);
}

/** Aynı QueryClient içindeki liste ve detay tek ürün kuyruğunu paylaşır. */
export function stokYaziciOlustur(qc: QueryClient, hata: (mesaj: string) => void) {
  const siralar = new Map<string, UrunSirasi>();

  function goster(id: string, s: UrunSirasi) {
    markStockWritePending(qc, id, s.gorunen);
    patchStocksInCache(qc, [{ id, stock: s.gorunen }]);
  }

  async function gonder(id: string, s: UrunSirasi) {
    if (s.yaziliyor) return;
    s.yaziliyor = true;
    let basarili = true;
    try {
      while (s.bekleyen) {
        const istek = s.bekleyen;
        s.bekleyen = undefined;
        s.yolda = uygula(s.dogrulanan ?? s.gorunen, istek);
        // Gönderilmiş olanı kuyruktan ayır. Bu sırada gelen dokunuşlar sonraki isteğe aittir.
        const sonuc: Sonuc = await kaydet(id, istek).catch(() => ({ ok: false }));
        s.yolda = undefined;
        if (!sonuc.ok) {
          basarili = false;
          hata(sonuc.hata ?? "Stok değişikliği doğrulanamadı. Bağlantı gelince stoğu kontrol et.");
        }
        if (sonuc.stock !== undefined) s.dogrulanan = sonuc.stock;
        if (s.dogrulanan !== undefined) {
          s.gorunen = s.bekleyen ? uygula(s.dogrulanan, s.bekleyen) : s.dogrulanan;
          goster(id, s);
        }
        if (!sonuc.ok && sonuc.stock === undefined) {
          // Okuma da kesildiyse son bilinen değeri koru, bir sonraki açılışta yenile.
          for (const key of [["product", id], ["products"]]) {
            void qc.invalidateQueries({ queryKey: key, refetchType: "none" });
          }
        }
      }
    } finally {
      s.yaziliyor = false;
      if (s.timer) clearTimeout(s.timer);
      if (s.bekleyen) void gonder(id, s);
      else {
        siralar.delete(id);
        markStockWritePending(qc, id, null);
        for (const tamamla of s.bekleyenler ?? []) tamamla(basarili ? s.dogrulanan : undefined);
      }
    }
  }

  function planla(id: string, s: UrunSirasi) {
    siralar.set(id, s);
    goster(id, s);
    if (s.timer) clearTimeout(s.timer);
    if (!s.yaziliyor) s.timer = setTimeout(() => void gonder(id, s), 450);
  }

  function yazimSonucu(id: string, hedef: number): Promise<boolean> {
    const s = siralar.get(id);
    if (!s) return Promise.resolve(false);
    return new Promise(resolve => {
      s.bekleyenler ??= [];
      s.bekleyenler.push(stock => resolve(stock === hedef));
    });
  }

  function setStock(id: string, value: number, current: number): Promise<boolean> {
    const stock = Math.max(0, Math.round(value));
    if (!Number.isSafeInteger(stock) || stock > 2_147_483_647) {
      hata("Geçersiz stok miktarı.");
      return Promise.resolve(false);
    }
    const s = siralar.get(id) ?? { gorunen: current, dogrulanan: current, yaziliyor: false };
    if (s.gorunen !== current) {
      hata("Bu üründe yeni bir stok değişikliği var. Güncel adedi kontrol et.");
      return Promise.resolve(false);
    }
    // Gönderilmemiş farkın yerine mutlak değer yazılırsa sunucuda hâlâ ilk adet vardır.
    const expectedStock = s.bekleyen ? s.yolda ?? s.dogrulanan ?? current : current;
    s.gorunen = stock;
    s.bekleyen = { stock, expectedStock };
    planla(id, s);
    return yazimSonucu(id, stock);
  }

  function adjustStock(id: string, delta: number, current: number) {
    const s = siralar.get(id) ?? { gorunen: current, dogrulanan: current, yaziliyor: false };
    const yeni = Math.max(0, s.gorunen + delta);
    if (yeni === s.gorunen) return yeni;
    const fark = yeni - s.gorunen;
    s.gorunen = yeni;
    if (s.bekleyen && "stock" in s.bekleyen) s.bekleyen = { ...s.bekleyen, stock: yeni };
    else {
      const stockDelta = (s.bekleyen?.stockDelta ?? 0) + fark;
      s.bekleyen = stockDelta ? { stockDelta } : undefined;
    }
    planla(id, s);
    return yeni;
  }

  function bekleyenleriGonder() {
    for (const [id, s] of siralar) {
      if (s.timer) clearTimeout(s.timer);
      void gonder(id, s);
    }
  }

  return { setStock, adjustStock, bekleyenleriGonder, yazimSonucu };
}

/** Yalnız birbirinin devamı olan yerel girişler tek geri alma işlemidir.
 * Örneğin 5 → 7 reddedilip 13 gelirse sonraki 13 → 17, geri alınırken 13'e döner. */
export function stokGeriAlmaBildirimleri(
  bildir: (id: string, ad: string, ilk: number, son: number) => void,
) {
  type Bekleyen = { ilk: number; son: number; timer: ReturnType<typeof setTimeout> };
  const bekleyen = new Map<string, Bekleyen>();

  function planla(id: string, ad: string, once: number, son: number, onay: Promise<boolean>) {
    const eski = bekleyen.get(id);
    if (eski) clearTimeout(eski.timer);
    const ilk = eski?.son === once ? eski.ilk : once;
    const timer = setTimeout(async () => {
      const basarili = await onay;
      if (bekleyen.get(id)?.timer !== timer) return;
      bekleyen.delete(id);
      if (basarili && ilk !== son) bildir(id, ad, ilk, son);
    }, 800);
    bekleyen.set(id, { ilk, son, timer });
    // Telefonun kaydettiği adet reddedilen girişle aynı bile olsa zincir burada kesilir.
    void onay.then(basarili => {
      if (!basarili && bekleyen.get(id)?.timer === timer) {
        clearTimeout(timer);
        bekleyen.delete(id);
      }
    });
  }

  function temizle() {
    bekleyen.forEach(kayit => clearTimeout(kayit.timer));
    bekleyen.clear();
  }
  return { planla, temizle };
}

const yazicilar = new WeakMap<QueryClient, ReturnType<typeof stokYaziciOlustur>>();
export function stokYazicisi(qc: QueryClient, hata: (mesaj: string) => void) {
  let yazici = yazicilar.get(qc);
  if (!yazici) {
    yazici = stokYaziciOlustur(qc, hata);
    yazicilar.set(qc, yazici);
  }
  return yazici;
}
