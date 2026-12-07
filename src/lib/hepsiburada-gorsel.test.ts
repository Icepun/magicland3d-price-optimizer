import { describe, expect, it } from "vitest";
import { hbEslesmisGorseller, hbGorselAdresi, hbGorselleriTopla } from "./hepsiburada-gorsel";
import { thumbUrl } from "./image";
import { thumbUrl as mobilThumbUrl } from "../../mobile/src/lib/image";

const SABLON = "https://productimages.hepsiburada.net/s/777/{size}/110002200351850.jpg";

describe("hbGorselAdresi", () => {
  it("şablondaki {size} yerine saklanan boyutu koyar", () => {
    expect(hbGorselAdresi(SABLON)).toBe("https://productimages.hepsiburada.net/s/777/500-500/110002200351850.jpg");
    expect(hbGorselAdresi(SABLON, "200-200")).toBe("https://productimages.hepsiburada.net/s/777/200-200/110002200351850.jpg");
  });

  it("katalogdaki çıplak dosya adını, başka alan adını, http'yi ve boşu reddeder", () => {
    expect(hbGorselAdresi("_0001_agacSiyah1.jpg")).toBeNull();
    expect(hbGorselAdresi("https://example.com/s/1/{size}/a.jpg")).toBeNull();
    expect(hbGorselAdresi("http://productimages.hepsiburada.net/s/1/{size}/a.jpg")).toBeNull();
    expect(hbGorselAdresi("")).toBeNull();
    expect(hbGorselAdresi(null)).toBeNull();
    expect(hbGorselAdresi(42)).toBeNull();
  });
});

describe("hbEslesmisGorseller", () => {
  it("merchantSku → ilk geçerli görsel; görselsiz ve stok kodsuz ürün atlanır", () => {
    const harita = hbEslesmisGorseller({
      data: [
        { merchantSku: "M3DKKR", matchedHbProductInfo: [{ images: ["kirik.jpg", SABLON, "https://productimages.hepsiburada.net/s/777/{size}/2.jpg"] }] },
        { merchantSku: "BOS", matchedHbProductInfo: [{ images: [] }] },
        { merchantSku: "", matchedHbProductInfo: [{ images: [SABLON] }] },
        { merchantSku: "IKINCI", matchedHbProductInfo: [{ images: [] }, { images: [SABLON] }] },
        { merchantSku: "M3DKKR", matchedHbProductInfo: [{ images: ["https://productimages.hepsiburada.net/s/1/{size}/baska.jpg"] }] },
      ],
    });
    expect([...harita.keys()]).toEqual(["M3DKKR", "IKINCI"]);
    expect(harita.get("M3DKKR")).toContain("/500-500/110002200351850.jpg");
  });

  it("beklenmeyen yanıt biçiminde boş döner", () => {
    expect(hbEslesmisGorseller(null).size).toBe(0);
    expect(hbEslesmisGorseller({ data: "x" }).size).toBe(0);
    expect(hbEslesmisGorseller([]).size).toBe(0);
  });
});

describe("hbGorselleriTopla", () => {
  const sayfa = (no: number, toplam: number, son = false) => ({
    totalPages: toplam,
    last: son,
    data: [{ merchantSku: `S${no}`, matchedHbProductInfo: [{ images: [SABLON] }] }],
  });

  it("totalPages kadar sayfa gezer", async () => {
    const istenen: number[] = [];
    const harita = await hbGorselleriTopla(async (n) => (istenen.push(n), sayfa(n, 3)));
    expect(istenen).toEqual([0, 1, 2]);
    expect(harita.size).toBe(3);
  });

  it("last:true ya da boş sayfada durur, üst sınırı aşmaz", async () => {
    const a: number[] = [];
    await hbGorselleriTopla(async (n) => (a.push(n), sayfa(n, 99, n === 1)));
    expect(a).toEqual([0, 1]);
    const b: number[] = [];
    await hbGorselleriTopla(async (n) => (b.push(n), n === 2 ? { data: [] } : sayfa(n, Number.NaN)));
    expect(b).toEqual([0, 1, 2]);
    const c: number[] = [];
    await hbGorselleriTopla(async (n) => (c.push(n), sayfa(n, Number.NaN)), 4);
    expect(c).toEqual([0, 1, 2, 3]);
  });

  it("istek hatası dışarı çıkar (çağıran yutar)", async () => {
    await expect(hbGorselleriTopla(async () => { throw new Error("429"); })).rejects.toThrow("429");
  });
});

describe("thumbUrl — Hepsiburada CDN", () => {
  const saklanan = "https://productimages.hepsiburada.net/s/777/500-500/110002200351850.jpg";

  it("boyut parçasını kutucuk boyuna çevirir (masaüstü ve telefon aynı)", () => {
    expect(thumbUrl(saklanan, 80)).toBe("https://productimages.hepsiburada.net/s/777/80-80/110002200351850.jpg");
    expect(mobilThumbUrl(saklanan, 160)).toBe("https://productimages.hepsiburada.net/s/777/160-160/110002200351850.jpg");
  });

  it("öteki adreslere dokunmaz", () => {
    expect(thumbUrl("https://images.hepsiburada.net/cst/a.pdf", 80)).toBe("https://images.hepsiburada.net/cst/a.pdf");
    expect(thumbUrl("/api/images/abc", 80)).toBe("/api/images/abc");
    expect(thumbUrl("https://cdn.dsmcdn.com/ty1/a.jpg", 80)).toBe("https://cdn.dsmcdn.com/mnresize/80/80/ty1/a.jpg");
  });
});
