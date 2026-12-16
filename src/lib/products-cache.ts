import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { TopluDegisim } from "./bulk-update-helpers";
import { stoklariTopla, type Stok } from "@/core/stock-sync";

// ── Bayatlığı koruyan yama ─────────────────────────────────────────────────────────────────

/** Aynı uzunlukta ve her eleman aynı nesne → değişiklik yok. */
function ayniDizi(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Önbelleğe yama — "BAYAT" İŞARETİ KORUNUR, değişmeyen önbelleğe dokunulmaz.
 *
 * NEDEN (Ürünler denetimi, 23 Kas 2026): React Query'de `setQueryData` sorguyu taze işaretler
 * (`isInvalidated = false`). Ürün listesi `staleTime: Infinity` olduğu için tek tazelik işareti
 * budur. Bir sekmede toplu desi girilip liste geçersiz kılındıktan sonra gelen tek bir stok yaması
 * bu işareti TÜM sekmelerde siliyordu → diğer sekmeye geçince liste yeniden çekilmiyor, eski
 * "Desi eksik" satırları duruyordu. Burada önceden bayat olan sorgu yamadan sonra yine bayat
 * işaretlenir (yeniden çekim tetiklemeden); değişmeyen dizide `setQueryData` hiç çağrılmaz.
 */
export function yamalaBayatligiKoru<T>(qc: QueryClient, anahtar: QueryKey, yama: (eski: T) => T): void {
  for (const q of qc.getQueryCache().findAll({ queryKey: anahtar })) {
    const eski = q.state.data as T | undefined;
    if (eski === undefined) continue;
    const yeni = yama(eski);
    if (yeni === eski) continue;
    if (Array.isArray(eski) && Array.isArray(yeni) && ayniDizi(eski, yeni)) continue;
    const bayatti = q.state.isInvalidated;
    qc.setQueryData(q.queryKey, yeni);
    if (bayatti) void qc.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: "none" });
  }
}

/** Ürün listesi önbelleklerinin (`["products", *]`) hepsine yama; dizi olmayanlar atlanır. */
export function urunListesiniYamala<T>(qc: QueryClient, yama: (eski: T[]) => T[]): void {
  yamalaBayatligiKoru<unknown>(qc, ["products"], (eski) => (Array.isArray(eski) ? yama(eski as T[]) : eski));
}

/**
 * İyimser güncellemeden ÖNCE süren liste çekimini durdurur (eski yanıt yamanın üstüne yazmasın).
 * Bir çekim durdurulduysa true döner: çağıran işlem bitince listeyi yeniden çekmeli — yoksa
 * "Yenile"nin sonucu sessizce kaybolur (denetim bulgusu).
 */
export async function listeCekiminiDurdur(qc: QueryClient): Promise<boolean> {
  const suruyordu = qc.isFetching({ queryKey: ["products"] }) > 0;
  await qc.cancelQueries({ queryKey: ["products"] });
  return suruyordu;
}

type Duzenlenen = { id: string; alias?: string | null; name?: string; madeToOrder?: boolean };

/** Yalnız düzenlenen hücreyi geri al. Bu sırada değişen stok, diğer ürünler ve aynı
 * hücreye sonradan girilen yeni değer yerinde kalır. Her sekmenin eski değeri ayrıdır. */
export function urunAlaniniDegistir<K extends "name" | "alias" | "madeToOrder">(
  qc: QueryClient, id: string, alan: K, deger: Duzenlenen[K]
) {
  const geriAl: Array<(guncel?: Duzenlenen[K]) => void> = [];
  const onbellek = qc.getQueryCache();
  for (const q of [
    ...onbellek.findAll({ queryKey: ["products"] }),
    ...onbellek.findAll({ queryKey: ["product", id], exact: true }),
  ]) {
    type Veri = Duzenlenen | Duzenlenen[];
    const bul = (veri?: Veri) => Array.isArray(veri) ? veri.find(p => p.id === id) : veri?.id === id ? veri : undefined;
    const eski = bul(q.state.data as Veri | undefined);
    if (!eski) continue;
    const yaz = (deger: Duzenlenen[K]) => {
      const veri = q.state.data as Veri | undefined;
      const urun = bul(veri);
      if (!urun || urun[alan] === deger) return;
      const yeni = { ...urun, [alan]: deger };
      q.setState({ data: Array.isArray(veri) ? veri.map(p => p === urun ? yeni : p) : yeni });
    };
    yaz(deger);
    geriAl.push(guncel => {
      if (bul(q.state.data as Veri | undefined)?.[alan] === deger) {
        yaz(guncel === undefined ? eski[alan] : guncel);
      }
    });
  }
  return (guncel?: Duzenlenen[K]) => geriAl.forEach(uygula => uygula(guncel));
}

/** Başarısız gizleme/silme işleminde sadece o işlemle kaldırılan satırları ekle.
 * Yenilenmiş satırı değiştirme, eşzamanlı başka bir silmeyi diriltme. */
export function kaldirilanlariGeriKoy(
  qc: QueryClient, once: [QueryKey, unknown][] | undefined, ids: readonly string[]
) {
  if (!once?.length || !ids.length) return;
  const hedefler = new Set(ids);
  for (const [anahtar, eski] of once) {
    if (!Array.isArray(eski)) continue;
    const q = qc.getQueryCache().find({ queryKey: anahtar, exact: true });
    const simdi = q?.state.data;
    if (!q || !Array.isArray(simdi)) continue;
    const mevcut = new Set(simdi.map(p => p.id));
    const eksikler = eski.filter(p => hedefler.has(p.id) && !mevcut.has(p.id));
    if (!eksikler.length) continue;
    const sira = new Map(eski.map((p, i) => [p.id, i]));
    let i = 0;
    const yeni = [];
    for (const p of simdi) {
      const index = sira.get(p.id);
      while (index !== undefined && i < eksikler.length && sira.get(eksikler[i].id)! < index) {
        yeni.push(eksikler[i++]);
      }
      yeni.push(p);
    }
    q.setState({ data: yeni.concat(eksikler.slice(i)) });
  }
}

// ── Liste yanıtı: gövdenin hesaplandığı an ────────────────────────────────────────────────

/**
 * Liste anahtarı → sunucunun gövdeyi HESAPLADIĞI an. Sunucu açılışta diskteki eski bir gövdeyi
 * hemen verebiliyor; stok tazelemesi istemcinin yanıtı ALDIĞI andan değil bu andan devam etmeli,
 * yoksa aradaki (ör. telefonda yapılan) stok değişiklikleri hiç gelmez (denetim bulgusu).
 */
const listeZamanlari = new Map<string, number>();
/** Bayat gövde için otomatik yeniden çekim — anahtar başına en çok 5 dakikada bir. */
const sonOtomatikTazeleme = new Map<string, number>();

export function listeZamani(anahtar: QueryKey): number | undefined {
  return listeZamanlari.get(JSON.stringify(anahtar));
}

/**
 * Ürün listesini çeker; gövdenin hesaplandığı anı kaydeder. Sunucu bayat (diskten) bir gövde
 * verdiyse ve arkada tazeliyorsa listeyi ~20 sn sonra bir kez daha çeker.
 */
export async function urunListesiGetir<T>(
  qc: QueryClient,
  anahtar: QueryKey,
  url: string,
  signal?: AbortSignal,
): Promise<T> {
  const istekAni = Date.now();
  const res = await fetch(url, { signal });
  if (!res.ok) await yanitHatasiFirlat(res);
  const veri = (await res.json()) as T;
  const zaman = Number(res.headers.get("x-liste-zamani")) || istekAni;
  const k = JSON.stringify(anahtar);
  listeZamanlari.set(k, zaman);
  // Yeni gövde önceki yamaların yerine geçti: stok tazelemesi gövdenin anından yeniden başlar.
  const durum = stokDurumu(qc);
  durum.sonMs = Math.min(durum.sonMs || zaman, zaman);
  durum.listeSurumu++;
  if (res.headers.get("x-liste-bayat") === "1") {
    const son = sonOtomatikTazeleme.get(k) ?? 0;
    if (Date.now() - son > 5 * 60_000) {
      sonOtomatikTazeleme.set(k, Date.now());
      setTimeout(() => void qc.invalidateQueries({ queryKey: anahtar, exact: true }), 20_000);
    }
  }
  return Array.isArray(veri) && durum.bekleyen.size
    ? veri.map(p => bekleyeniKoru(durum, p)) as T : veri;
}

/** `fetchJson` ile aynı hata dili: sunucunun açıklaması varsa o, yoksa sade bir cümle. */
async function yanitHatasiFirlat(res: Response): Promise<never> {
  const payload: unknown = await res.json().catch(() => null);
  const detail =
    payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : null;
  throw new Error(detail || (res.status >= 500 ? "Sunucuda bir sorun oluştu, tekrar dene." : "İstek tamamlanamadı."));
}

/**
 * MİNİMUM DB OKUMA: yalnız verilen ürün(ler)i `/api/products?ids=` ile çek (TÜM listeyi değil),
 * dönen güncel kâr/fiyat satırlarını TÜM `["products", *]` cache'lerine yamala.
 *
 * Neden: bir ürünün maliyeti/listing'i (kâr-etkileyen) değişince 368 ürünü baştan çekmek
 * uygulamayı donduruyordu. Artık yalnız o ürün(ler) çekilir → liste anında güncel, donma yok.
 *
 * NE ZAMAN: SADECE kâr/fiyat hesabını değiştiren işlemler (maliyet, listing fiyat/komisyon/kargo,
 * varyanta-maliyet-uygula). Kâr-etkilemeyen değişiklikler (alias/stok/gizle/M2O) için GEREKMEZ —
 * onlar optimistic `setQueriesData` ile zaten anında güncellenir, ekstra okuma yapılmaz.
 */
export async function patchProductsInCache(
  qc: QueryClient,
  ids: Array<string | null | undefined>
): Promise<void> {
  const valid = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (valid.length === 0) return;
  try {
    const res = await fetch(`/api/products?ids=${valid.map(encodeURIComponent).join(",")}`);
    if (!res.ok) return;
    const fresh = (await res.json()) as Array<{ id: string }>;
    if (!Array.isArray(fresh) || fresh.length === 0) return;
    const durum = stokDurumu(qc);
    const byId = new Map(fresh.map((p) => [p.id, bekleyeniKoru(durum, p)]));
    urunListesiniYamala<{ id: string }>(qc, (old) => old.map((p) => byId.get(p.id) ?? p));
  } catch {
    /* sessiz: liste bir sonraki global tazelemede/"Yenile"de güncellenir */
  }
}

type ListeSatiri = { id: string; isActive: boolean; hidden: boolean; madeToOrder: boolean };

/** Değişiklik onaylandıktan sonra yalnız etkilenen satırları yenile. Üyeliğin veya
 * kâr hesabının filtreye bağlı olduğu görünümler sunucudan tam olarak okunur. */
export async function topluDuzenlemeSonrasi(
  qc: QueryClient, anahtar: QueryKey, liste: readonly ListeSatiri[], ids: readonly string[], patch: TopluDegisim,
): Promise<void> {
  const tamListe = () => qc.invalidateQueries({ queryKey: ["products"] });
  const hedef = qc.getQueryCache().find({ queryKey: anahtar, exact: true });
  const uygun = () => hedef && hedef.state.data === liste && !hedef.state.isInvalidated &&
    hedef.state.fetchStatus === "idle" && hedef.state.status === "success";
  if (!hedef || !uygun() || anahtar.length !== 2 || anahtar[0] !== "products" || anahtar[1] !== "active" || !ids.length) return tamListe();
  const secim = new Set(ids);
  if (secim.size !== ids.length || liste.reduce((n, p) => n + Number(secim.has(p.id)), 0) !== secim.size) return tamListe();

  let sonuc: ListeSatiri[];
  if (patch.desi === undefined && patch.categoryName === undefined && patch.madeToOrder !== undefined) {
    // Kâr ve aktif liste üyeliği değişmez. Onaylanan değer zaten elimizde.
    const madeToOrder = patch.madeToOrder;
    sonuc = liste.map(p => secim.has(p.id) && p.madeToOrder !== madeToOrder ? { ...p, madeToOrder } : p);
  } else {
    if (ids.length > 100 || ids.length * 4 > liste.length ||
        ids.some(id => !id || id.includes(",") || id !== id.trim())) return tamListe();
    try {
      const param = ids.map(encodeURIComponent).join(",");
      if (param.length > 6000) return tamListe();
      const r = await fetch("/api/products?ids=" + param, { signal: AbortSignal.timeout(12_000) });
      if (!r.ok) return tamListe();
      const yeni: ListeSatiri[] = await r.json();
      if (!uygun() || !Array.isArray(yeni) || yeni.length !== secim.size ||
          yeni.some(p => p?.isActive !== true || p.hidden !== false || !secim.has(p.id) ||
            typeof p.madeToOrder !== "boolean" || !("desi" in p) || !("categoryName" in p))) return tamListe();
      const durum = stokDurumu(qc);
      const guncel = new Map(yeni.map(p => [p.id, bekleyeniKoru(durum, p)]));
      if (guncel.size !== secim.size) return tamListe();
      sonuc = liste.map(p => guncel.get(p.id) ?? p);
    } catch {
      return tamListe();
    }
  }
  // Veri zamanı tam listeye ait. Tüm satırlar yeniden okunmuş gibi işaretleme.
  hedef.setState({ data: sonuc });
  await qc.invalidateQueries({ queryKey: ["products"], predicate: q => q !== hedef });
}

// ── Stok yaması ──────────────────────────────────────────────────────────────────────────────

type StokluUrun = Stok;
/** Ürün detayı önbelleği — varyant grubu üyelerinin stoğu BURADA da kopya durur. */
type StokluDetay = StokluUrun & { variantGroup?: { products?: StokluUrun[] } | null };

/**
 * Kullanıcının az önce değiştirdiği ve henüz sunucuya yazılmamış stoklar. Uzaktan gelen tazeleme
 * bunların üstüne yazmaz — yoksa "-1'e bastım, eski değere geri döndü" titremesi olurdu.
 * `useStockWriter` doldurur/boşaltır.
 */
type Durum = {
  sonMs: number;
  listeSurumu: number;
  bekleyen: Map<string, number>;
  tur: { istek: Promise<number>; dokunulan: Set<string> } | null;
};
const durumlar = new WeakMap<QueryClient, Durum>();

function stokDurumu(qc: QueryClient): Durum {
  let d = durumlar.get(qc);
  if (!d) {
    d = { sonMs: 0, listeSurumu: 0, bekleyen: new Map(), tur: null };
    durumlar.set(qc, d);
  }
  return d;
}

function bekleyeniKoru<T extends { id: string }>(durum: Durum, p: T): T {
  const stock = durum.bekleyen.get(p.id);
  return stock === undefined ? p : { ...p, stock };
}

export function markStockWritePending(qc: QueryClient, id: string, stock: number | null): void {
  const d = stokDurumu(qc);
  if (stock == null) d.bekleyen.delete(id);
  else d.bekleyen.set(id, stock);
  // Yanıt gelene kadar yazım bitse bile eski sayfa yeni değeri ezmemeli.
  d.tur?.dokunulan.add(id);
}

/**
 * Verilen stokları TÜM ürün önbelleklerine yamala: liste (`["products", *]`), ürün detayı
 * (`["product", id]`) ve detaylardaki varyant grubu kopyaları. Değişmeyen satırın nesnesi
 * korunur (gereksiz yeniden çizim yok).
 */
export function patchStocksInCache(
  qc: QueryClient,
  stoklar: StokluUrun[],
  secenek: { bekleyenleriAtla?: boolean } = {},
): void {
  const harita = new Map<string, number>();
  const durum = stokDurumu(qc);
  for (const s of stoklar) {
    if (secenek.bekleyenleriAtla && (durum.bekleyen.has(s.id) || durum.tur?.dokunulan.has(s.id))) continue;
    harita.set(s.id, s.stock);
  }
  if (harita.size === 0) return;
  const yama = <T extends StokluUrun>(p: T): T => {
    const yeni = harita.get(p.id);
    return yeni === undefined || yeni === p.stock ? p : { ...p, stock: yeni };
  };
  urunListesiniYamala<StokluUrun>(qc, (old) => old.map(yama));
  yamalaBayatligiKoru<StokluDetay | undefined>(qc, ["product"], (old) => {
    if (!old || typeof old !== "object" || !("id" in old)) return old;
    let sonuc = yama(old);
    const uyeler = old.variantGroup?.products;
    if (uyeler?.some((p) => harita.has(p.id) && harita.get(p.id) !== p.stock)) {
      sonuc = { ...sonuc, variantGroup: { ...old.variantGroup!, products: uyeler.map(yama) } };
    }
    return sonuc;
  });
}

/** Tek turda aynı anda istenen tazelemeler birleştirilir. İşaret yalnız bütün
 * sayfalar okunup önbelleğe birlikte uygulandıktan sonra ilerler. */
export function refreshChangedStocks(qc: QueryClient, enErken: number): Promise<number> {
  const durum = stokDurumu(qc);
  if (durum.tur) return durum.tur.istek;
  // Yarım turdan sonra başka bir ekranın daha yeni dataUpdatedAt'i boşluk bırakmamalı.
  if (!durum.sonMs) durum.sonMs = enErken;
  const since = Math.max(1, Math.floor(durum.sonMs) - 15_000);
  const surum = durum.listeSurumu;
  const dokunulan = new Set(durum.bekleyen.keys());
  const istek = stoklariTopla(async (after, until) => {
    const params = new URLSearchParams({ since: String(since) });
    if (after && until) {
      params.set("until", String(until));
      params.set("afterMs", String(after.ms));
      params.set("afterId", after.id);
    }
    const res = await fetch(`/api/products/stock?${params}`, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error("Stok alınamadı");
    return res.json();
  }).then(({ items, now }) => {
    if (durum.listeSurumu !== surum) return 0; // yeni tam liste kendi anından tekrar okur
    patchStocksInCache(qc, items, { bekleyenleriAtla: true });
    if (!items.some(p => dokunulan.has(p.id))) durum.sonMs = now;
    return items.length;
  }).catch(() => 0).finally(() => { durum.tur = null; }).then(n =>
    // Tam liste tazelemesi sürmekte olan eski tura katılmışsa güncel gövdeyle bir kez daha oku.
    durum.listeSurumu === surum ? n : refreshChangedStocks(qc, durum.sonMs)
  );
  durum.tur = { istek, dokunulan };
  return istek;
}
