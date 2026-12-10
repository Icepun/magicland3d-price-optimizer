/**
 * n11 ANINDA EŞİTLEME — eşleştirme / pazaryeri ürünü ekleme sonrası.
 *
 * 10 Ara 2026: Trendyol'dan yeni eklenen ürünün n11 ilanı 3 saatlik tura kadar bağlanmıyordu (Berke
 * Ürünler'den elle eşleştirdi), elle eşleşen n11 ilanının komisyonu boş kalıp "Komisyon gir" diyordu,
 * ürün detayında n11 kartı ilan yoksa hiç görünmüyordu ve havuz zaten bağlı ilanları da listeliyordu.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const patch = vi.fn(async () => {});
vi.mock("@/lib/products-cache", () => ({ patchProductsInCache: patch }));

const { n11IlanlariniEsitle } = await import("./n11-esitle-istemci");

function sahteQc() {
  const anahtarlar: unknown[][] = [];
  return {
    anahtarlar,
    invalidateQueries: vi.fn(async (f: { queryKey: unknown[] }) => {
      anahtarlar.push(f.queryKey);
    }),
  };
}

const yanit = (govde: unknown, ok = true) =>
  vi.fn(async () => ({ ok, json: async () => govde }) as unknown as Response);

describe("n11IlanlariniEsitle", () => {
  beforeEach(() => patch.mockClear());
  afterEach(() => vi.unstubAllGlobals());

  it("tam eşitleme ister ve ürünün detay önbelleklerini tazeler", async () => {
    const f = yanit({ linked: 0, changed: 0 });
    vi.stubGlobal("fetch", f);
    const qc = sahteQc();
    await n11IlanlariniEsitle(qc as never, ["u1"]);
    expect(f).toHaveBeenCalledWith("/api/n11/sync-products", expect.objectContaining({ method: "POST", body: JSON.stringify({ mode: "full" }) }));
    expect(qc.anahtarlar).toEqual(expect.arrayContaining([["product", "u1"], ["profit-preview", "u1"], ["price-lab", "u1"]]));
    // Yeni bağlantı yoksa tüm liste ÇEKİLMEZ — yalnız bu ürün yamalanır.
    expect(qc.anahtarlar).not.toContainEqual(["products"]);
    expect(patch).toHaveBeenCalledWith(qc, ["u1"]);
  });

  it("yeni ilan bağlandıysa ürün listesi tazelenir", async () => {
    vi.stubGlobal("fetch", yanit({ linked: 2 }));
    const qc = sahteQc();
    await n11IlanlariniEsitle(qc as never, ["u1"]);
    expect(qc.anahtarlar).toContainEqual(["products"]);
    expect(patch).not.toHaveBeenCalled();
  });

  it("n11 bağlı değilse (400) sessiz geçer, önbelleğe dokunmaz", async () => {
    vi.stubGlobal("fetch", yanit({ error: "x" }, false));
    const qc = sahteQc();
    await n11IlanlariniEsitle(qc as never, ["u1"]);
    expect(qc.invalidateQueries).not.toHaveBeenCalled();
  });

  it("yeni ürün eklendiyse eşitleme düşse bile liste bir kez tazelenir", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ağ yok"); }));
    const qc = sahteQc();
    await n11IlanlariniEsitle(qc as never, [], { tumListe: true });
    expect(qc.anahtarlar).toEqual([["products"]]);
  });
});

const oku = (yol: string) => readFileSync(join(process.cwd(), yol), "utf8");

describe("akışa bağlı mı", () => {
  it("eşleştirme penceresi detayı tazeler ve n11'i hemen eşitler", () => {
    const s = oku("src/components/products/MatchListingModal.tsx");
    expect(s).toContain(`qc.invalidateQueries({ queryKey: ["product", productId] })`);
    expect(s).toContain("void n11IlanlariniEsitle(qc, [productId])");
    // İki eşleştirme yolu da (listeden seç + barkodla hızlı) ortak tazelemeyi kullanır.
    expect(s.match(/eslesmeSonrasi\(\);/g)?.length).toBe(2);
  });

  it("pazaryeri ürünü eklenince kapanışta n11 eşitlenir", () => {
    const s = oku("src/app/products/page.tsx");
    expect(s).toContain("n11IlanlariniEsitle(qc, [], { tumListe: true })");
  });

  it("ürün detayında n11 kartı hesap bağlıysa ilan olmadan da görünür", () => {
    const s = oku("src/app/products/[id]/page.tsx");
    expect(s).toContain(`baglantilar?.n11 || product.listings.some((l) => l.platform === "n11")`);
  });

  it("havuz zaten bağlı ilanı göstermez", () => {
    const s = oku("src/app/api/unmatched-listings/route.ts");
    expect(s).toMatch(/NOT EXISTS \(SELECT 1 FROM Listing l WHERE l\.platform = u\.platform/);
  });

  it("zaten bağlı ilandan ikinci ürün yaratılmaz", () => {
    const s = oku("src/app/api/unmatched-listings/[id]/promote/route.ts");
    expect(s).toContain("Bu ilan zaten bir ürüne bağlı.");
  });

  it("n11 senkronu sıralı çalışır ve bağlı ilanı havuza geri yazmaz", () => {
    const s = oku("src/app/api/n11/sync-products/route.ts");
    expect(s).toContain("return await sirayla(() => senkronla(input.mode))");
    expect(s).toContain("if (bagliIlanlar.has(ilan.externalId) || bagliIlanlar.has(ilan.stockCode)) continue;");
    // Rota dosyası yalnız işleyici dışa açar (derleme başka dışa aktarımı reddeder).
    expect(s).not.toMatch(/export (async )?function (sirayla|senkronla)/);
  });
});
