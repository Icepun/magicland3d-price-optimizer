/**
 * STOK YAMASI — "stok düşüp ürünler sayfasına geri gelince o ürün hâlâ güncellenmemiş" (23 Eyl 2026).
 *
 * Liste bilinçli olarak kendiliğinden yeniden çekilmiyor; telefonda değişen stok hafif bir uçtan
 * gelip önbelleklere YAMALANIYOR. Bu test yamanın her kopyaya ulaştığını ve kullanıcının az
 * önce değiştirdiği (henüz yazılmamış) stoğun uzaktan gelen eski değerle ezilmediğini sabitler.
 */
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { kaldirilanlariGeriKoy, markStockWritePending, patchStocksInCache, topluDuzenlemeSonrasi, urunAlaniniDegistir } from "./products-cache";

describe("toplu düzenlemenin listeye yansıması", () => {
  const anahtar = ["products", "active"];
  const diger = ["products", "missing-desi"];
  const hazirla = (n = 12) => {
    const qc = new QueryClient();
    const liste = Array.from({ length: n }, (_, i) => ({
      id: "id" + i, isActive: true, hidden: false, desi: 0, categoryName: "Araç", stock: 9, madeToOrder: false,
    }));
    qc.setQueryData(anahtar, liste, { updatedAt: 1234 });
    qc.setQueryData(diger, []);
    const oku = () => qc.getQueryData<typeof liste>(anahtar)!;
    return { qc, liste: oku(), oku };
  };
  afterEach(() => vi.unstubAllGlobals());

  it("1.001 üründen üçünü çeker, yanıt sırasına bağlı kalmaz ve bekleyen stoğu korur", async () => {
    const { qc, liste, oku } = hazirla(1001);
    markStockWritePending(qc, "id5", 1);
    const getir = vi.fn(async () => Response.json([5, 1, 1000].map(i => ({ ...liste[i], desi: 2, stock: 4 }))));
    vi.stubGlobal("fetch", getir);
    await topluDuzenlemeSonrasi(qc, anahtar, liste, ["id1", "id1000", "id5"], { desi: 2 });
    expect(getir).toHaveBeenCalledTimes(1);
    expect(getir).toHaveBeenCalledWith("/api/products?ids=id1,id1000,id5", expect.anything());
    expect(oku()[0]).toBe(liste[0]);
    expect(oku()[1]).toMatchObject({ id: "id1", stock: 4, desi: 2 });
    expect(oku()[5]).toMatchObject({ id: "id5", stock: 1, desi: 2 });
    expect(oku()[1000].desi).toBe(2);
    expect(qc.getQueryState(anahtar)).toMatchObject({ dataUpdatedAt: 1234, isInvalidated: false });
    expect(qc.getQueryState(diger)?.isInvalidated).toBe(true);
  });

  it("sipariş üzerine üretim onayında yeni istek yapmaz", async () => {
    const { qc, liste, oku } = hazirla();
    const getir = vi.fn();
    vi.stubGlobal("fetch", getir);
    await topluDuzenlemeSonrasi(qc, anahtar, liste, liste.map(p => p.id), { madeToOrder: true });
    expect(getir).not.toHaveBeenCalled();
    expect(oku().every(p => p.madeToOrder)).toBe(true);
    expect(qc.getQueryState(anahtar)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(diger)?.isInvalidated).toBe(true);
  });

  it("filtre, büyük seçim ve değişen liste için tam yenilemeye döner", async () => {
    const getir = vi.fn();
    vi.stubGlobal("fetch", getir);
    for (const durum of ["filtre", "büyük", "yeni", "bayat", "kayıp"]) {
      const { qc, liste } = hazirla();
      const key = durum === "filtre" ? [...anahtar, "n11"] : anahtar;
      if (durum === "filtre") qc.setQueryData(key, liste);
      if (durum === "yeni") patchStocksInCache(qc, [{ id: "id1", stock: 10 }]);
      if (durum === "bayat") await qc.invalidateQueries({ queryKey: key });
      const ids = durum === "büyük" ? liste.map(p => p.id) : [durum === "kayıp" ? "yok" : "id1"];
      await topluDuzenlemeSonrasi(qc, key, liste, ids, { desi: 1 });
      expect(qc.getQueryState(key)?.isInvalidated, durum).toBe(true);
      expect(qc.getQueryState(diger)?.isInvalidated, durum).toBe(true);
    }
    expect(getir).not.toHaveBeenCalled();
  });

  it("eksik, tekrarlı, gizli veya hatalı yanıtta kısmi sonuç işlenmez", async () => {
    for (const durum of ["eksik", "çift", "gizli", "hata", "kesinti"]) {
      const { qc, liste, oku } = hazirla();
      vi.stubGlobal("fetch", async () => {
        if (durum === "hata") return new Response(null, { status: 503 });
        if (durum === "kesinti") throw new Error("Bağlantı kesildi");
        const ilk = { ...liste[0], desi: 2 };
        return Response.json(durum === "eksik" ? [ilk] :
          [ilk, durum === "çift" ? ilk : { ...liste[1], hidden: true }]);
      });
      await topluDuzenlemeSonrasi(qc, anahtar, liste, ["id0", "id1"], { desi: 2 });
      expect(oku()).toBe(liste);
      expect(qc.getQueryState(anahtar)?.isInvalidated, durum).toBe(true);
    }
  });

  it("yanıt beklenirken değişen satırı geri almaz", async () => {
    const { qc, liste, oku } = hazirla();
    vi.stubGlobal("fetch", async () => Response.json([{ ...liste[0], desi: 2 }]));
    const istek = topluDuzenlemeSonrasi(qc, anahtar, liste, ["id0"], { desi: 2 });
    patchStocksInCache(qc, [{ id: "id0", stock: 7 }]);
    await istek;
    expect(oku()[0].stock).toBe(7);
    expect(qc.getQueryState(anahtar)?.isInvalidated).toBe(true);
  });
});

describe("eşzamanlı ürün düzenlemeleri", () => {
  it("takma ad geri alınırken değişen stok ve sonradan düzenlenen diğer satır korunur", () => {
    const qc = istemci();
    const geriAl = urunAlaniniDegistir(qc, "a", "alias", "Kırmızı");
    urunAlaniniDegistir(qc, "b", "alias", "Yeni");
    patchStocksInCache(qc, [{ id: "a", stock: 17 }]);
    geriAl("Mavi");
    expect(qc.getQueryData(["products", "active"])).toMatchObject([
      { id: "a", stock: 17, alias: "Mavi" }, { id: "b", alias: "Yeni" },
    ]);
    expect(qc.getQueryData(["product", "a"])).toMatchObject({ stock: 17, alias: "Mavi" });
  });

  it("gecikmiş ilk hatanın geri alması yeni adı veya bayatlık işaretini bozmaz", async () => {
    const qc = istemci();
    await qc.invalidateQueries({ queryKey: ["products"] });
    const geriAl = urunAlaniniDegistir(qc, "a", "name", "Bir");
    urunAlaniniDegistir(qc, "a", "name", "İki");
    geriAl();
    expect(qc.getQueryData(["product", "a"])).toMatchObject({ name: "İki" });
    expect(qc.getQueryState(["products", "active"])?.isInvalidated).toBe(true);
  });

  it("başarısız gizleme başka ürünü diriltmez, güncellenen satırı ezmez", () => {
    const qc = new QueryClient();
    const key = ["products", "active"];
    qc.setQueryData(key, ["a", "b", "c", "d"].map(id => ({ id, stock: 5 })));
    const once = qc.getQueriesData({ queryKey: ["products"] });
    qc.setQueryData(key, [{ id: "b", stock: 8 }, { id: "d", stock: 9 }]);
    kaldirilanlariGeriKoy(qc, once, ["a", "d"]);
    expect(qc.getQueryData(key)).toEqual([{ id: "a", stock: 5 }, { id: "b", stock: 8 }, { id: "d", stock: 9 }]);
  });
});

function istemci() {
  const qc = new QueryClient();
  qc.setQueryData(["products", "active"], [
    { id: "a", stock: 5 },
    { id: "b", stock: 2 },
  ]);
  qc.setQueryData(["product", "a"], { id: "a", stock: 5, variantGroup: null });
  qc.setQueryData(["product", "b"], {
    id: "b",
    stock: 2,
    variantGroup: { products: [{ id: "a", stock: 5 }, { id: "b", stock: 2 }] },
  });
  return qc;
}

describe("patchStocksInCache", () => {
  it("liste, ürün detayı ve varyant kardeşinin kopyası birlikte güncellenir", () => {
    const qc = istemci();
    patchStocksInCache(qc, [{ id: "a", stock: 4 }]);

    expect(qc.getQueryData<Array<{ id: string; stock: number }>>(["products", "active"])).toEqual([
      { id: "a", stock: 4 },
      { id: "b", stock: 2 },
    ]);
    expect(qc.getQueryData<{ stock: number }>(["product", "a"])?.stock).toBe(4);
    const b = qc.getQueryData<{ variantGroup: { products: Array<{ id: string; stock: number }> } }>(["product", "b"]);
    expect(b?.variantGroup.products.find((p) => p.id === "a")?.stock).toBe(4);
  });

  it("değişmeyen satırın nesnesi korunur (gereksiz yeniden çizim yok)", () => {
    const qc = istemci();
    const once = qc.getQueryData<Array<{ id: string }>>(["products", "active"])!;
    patchStocksInCache(qc, [{ id: "a", stock: 4 }]);
    const sonra = qc.getQueryData<Array<{ id: string }>>(["products", "active"])!;
    expect(sonra[1]).toBe(once[1]);
  });

  it("henüz yazılmamış kullanıcı değişikliği uzaktan gelen eski değerle EZİLMEZ", () => {
    const qc = istemci();
    patchStocksInCache(qc, [{ id: "a", stock: 3 }]); // kullanıcı -2'ye bastı (iyimser)
    markStockWritePending(qc, "a", 3);
    patchStocksInCache(qc, [{ id: "a", stock: 5 }], { bekleyenleriAtla: true }); // sunucu henüz eski
    expect(qc.getQueryData<{ stock: number }>(["product", "a"])?.stock).toBe(3);
    markStockWritePending(qc, "a", null);
    patchStocksInCache(qc, [{ id: "a", stock: 3 }], { bekleyenleriAtla: true });
    expect(qc.getQueryData<{ stock: number }>(["product", "a"])?.stock).toBe(3);
  });
});

/**
 * BAYATLIK KORUNUR (Ürünler denetimi, 23 Kas 2026): `setQueryData` sorguyu taze işaretliyordu;
 * liste `staleTime: Infinity` olduğu için tek tazelik işareti silinince geçersiz kılınmış sekme
 * bir daha çekilmiyordu. Değişmeyen önbelleğe de hiç dokunulmamalı (stok tazeleme döngüsü).
 */
describe("yamalaBayatligiKoru / urunListesiniYamala", () => {
  it("bayat işaretli liste yamadan sonra da bayat kalır", async () => {
    const { urunListesiniYamala } = await import("./products-cache");
    const qc = istemci();
    qc.setQueryData(["products", "inactive"], [{ id: "a", stock: 5 }]);
    await qc.invalidateQueries({ queryKey: ["products", "inactive"], refetchType: "none" });
    expect(qc.getQueryState(["products", "inactive"])?.isInvalidated).toBe(true);

    urunListesiniYamala<{ id: string; stock: number }>(qc, (eski) => eski.map((p) => (p.id === "a" ? { ...p, stock: 9 } : p)));

    expect(qc.getQueryData<Array<{ stock: number }>>(["products", "inactive"])?.[0]?.stock).toBe(9);
    expect(qc.getQueryState(["products", "inactive"])?.isInvalidated).toBe(true);
    // Bayat olmayan liste taze kalır.
    expect(qc.getQueryState(["products", "active"])?.isInvalidated).toBe(false);
  });

  it("değişmeyen önbelleğe dokunulmaz (veri zamanı ve bayat işareti yerinde)", async () => {
    const { urunListesiniYamala, patchStocksInCache: yamala } = await import("./products-cache");
    const qc = istemci();
    await qc.invalidateQueries({ queryKey: ["products", "active"], refetchType: "none" });
    const once = qc.getQueryState(["products", "active"])!.dataUpdatedAt;
    const onceVeri = qc.getQueryData(["products", "active"]);

    urunListesiniYamala<{ id: string; stock: number }>(qc, (eski) => eski.map((p) => p));
    yamala(qc, [{ id: "a", stock: 5 }]); // aynı stok

    expect(qc.getQueryData(["products", "active"])).toBe(onceVeri);
    expect(qc.getQueryState(["products", "active"])!.dataUpdatedAt).toBe(once);
    expect(qc.getQueryState(["products", "active"])!.isInvalidated).toBe(true);
  });
});

describe("urunListesiGetir", () => {
  it("gövdenin hesaplandığı anı kaydeder; bayat gövdede bir kez yeniden çeker", async () => {
    const { urunListesiGetir, listeZamani } = await import("./products-cache");
    const qc = new QueryClient();
    const gercekFetch = globalThis.fetch;
    let sayac = 0;
    globalThis.fetch = (async () => {
      sayac += 1;
      return new Response(JSON.stringify([{ id: "a", stock: 1 }]), {
        status: 200,
        headers: { "x-liste-zamani": "1700000000000", "x-liste-bayat": "1" },
      });
    }) as typeof fetch;
    const zamanlayicilar: Array<() => void> = [];
    const gercekSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      zamanlayicilar.push(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      const anahtar = ["products", "active", "test"];
      const veri = await urunListesiGetir<Array<{ id: string }>>(qc, anahtar, "/api/products?filter=active");
      expect(veri).toEqual([{ id: "a", stock: 1 }]);
      expect(listeZamani(anahtar)).toBe(1_700_000_000_000);
      expect(zamanlayicilar).toHaveLength(1); // ~20 sn sonra tek yeniden çekim
      // İkinci bayat yanıt 5 dk içinde yeni bir zamanlayıcı kurmaz (döngü yok).
      await urunListesiGetir(qc, anahtar, "/api/products?filter=active");
      expect(zamanlayicilar).toHaveLength(1);
      expect(sayac).toBe(2);
    } finally {
      globalThis.fetch = gercekFetch;
      globalThis.setTimeout = gercekSetTimeout;
    }
  });

  it("hata gövdesini okunur bir hataya çevirir", async () => {
    const { urunListesiGetir } = await import("./products-cache");
    const gercekFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Veritabanı meşgul" }), { status: 500 })) as typeof fetch;
    try {
      await expect(urunListesiGetir(new QueryClient(), ["products", "x"], "/api/products")).rejects.toThrow("Veritabanı meşgul");
    } finally {
      globalThis.fetch = gercekFetch;
    }
  });
});
