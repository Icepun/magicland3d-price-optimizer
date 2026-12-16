import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stokGeriAlmaBildirimleri, stokYazicisi } from "./stock-writer";
import { patchStocksInCache, refreshChangedStocks, urunListesiGetir } from "./products-cache";

const id = "ürün #1";
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const cevap = (istek: RequestInit, stock: number) => json({ id, operationId: JSON.parse(String(istek.body)).operationId, stock });
function gecikme() {
  let bitir!: (res: Response) => void;
  const yanit = new Promise<Response>(resolve => { bitir = resolve; });
  return { yanit, bitir };
}

function hazirla() {
  const qc = new QueryClient();
  qc.setQueryData(["products", "active"], [{ id, stock: 10 }]);
  qc.setQueryData(["product", id], { id, stock: 10 });
  const hata = vi.fn();
  const yazici = stokYazicisi(qc, hata);
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetch);
  const stok = () => qc.getQueryData<{ stock: number }>(["product", id])!.stock;
  const yazmalar = () => fetch.mock.calls.filter(([, init]) => init.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init.body)));
  return { qc, yazici, hata, fetch, stok, yazmalar };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("stok geri alma", () => {
  it.each([7, 13])("reddedilen 5 → %i işleminden sonra telefonun 13 adedine geri döner", async hedef => {
    const bildir = vi.fn();
    const { planla } = stokGeriAlmaBildirimleri(bildir);
    planla(id, "ürün", 5, hedef, Promise.resolve(false));
    await vi.advanceTimersByTimeAsync(550);
    planla(id, "ürün", 13, 17, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(800);
    expect(bildir).toHaveBeenCalledTimes(1);
    expect(bildir).toHaveBeenCalledWith(id, "ürün", 13, 17);
  });

  it("onaylanmış ilk girişle yeni giriş arasına başka bir adet girerse eski değeri unutuyor", async () => {
    const bildir = vi.fn();
    const { planla } = stokGeriAlmaBildirimleri(bildir);
    planla(id, "ürün", 5, 7, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(510);
    planla(id, "ürün", 13, 17, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(800);
    expect(bildir).toHaveBeenCalledTimes(1);
    expect(bildir).toHaveBeenCalledWith(id, "ürün", 13, 17);
  });

  it("aynı dizideki girişleri tek bildirime toplar, geç onay ve sayfadan ayrılmayı gözetir", async () => {
    const bildir = vi.fn();
    const { planla, temizle } = stokGeriAlmaBildirimleri(bildir);
    let bitir!: (kaydedildi: boolean) => void;
    const yanit = new Promise<boolean>(resolve => { bitir = resolve; });
    planla(id, "ürün", 5, 6, Promise.resolve(false));
    planla(id, "ürün", 6, 7, yanit);
    await vi.advanceTimersByTimeAsync(900);
    expect(bildir).not.toHaveBeenCalled();
    bitir(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(bildir).toHaveBeenCalledWith(id, "ürün", 5, 7);
    planla(id, "ürün", 7, 8, Promise.resolve(true));
    temizle();
    await vi.advanceTimersByTimeAsync(900);
    expect(bildir).toHaveBeenCalledTimes(1);
  });
});

describe("stok yazıcısı", () => {
  it("elle giriş ilk görülen adedi taşır, çakışma cevabıyla iki ekran da tek istekte düzelir", async () => {
    const { yazici, fetch, stok, qc, hata, yazmalar } = hazirla();
    fetch.mockImplementation(async (_, init) => new Response(JSON.stringify({
      id, operationId: JSON.parse(String(init.body)).operationId, stock: 8, code: "STOCK_CONFLICT",
    }), { status: 409 }));
    yazici.setStock(id, 14, 10);
    await vi.advanceTimersByTimeAsync(500);
    expect(yazmalar()[0]).toMatchObject({ stock: 14, expectedStock: 10 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(stok()).toBe(8);
    expect(qc.getQueryData(["products", "active"])).toEqual([{ id, stock: 8 }]);
    expect(hata).toHaveBeenCalledWith(expect.stringContaining("8"));
  });

  it("çakışma yanıtı kaybolursa durum sorgusunda durur, aynı yazmayı yeniden göndermez", async () => {
    const { yazici, fetch, stok, hata } = hazirla();
    fetch.mockRejectedValueOnce(new Error("koptu")).mockResolvedValueOnce(
      json({ id, stock: 6, applied: false, code: "STOCK_CONFLICT" }));
    yazici.setStock(id, 5, 10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(stok()).toBe(6);
    expect(hata).toHaveBeenCalledOnce();
  });
  it("önceki istek sürerken girilen adet, sunucudan gelen farklı adedi onaylamaz", async () => {
    const { yazici, fetch, yazmalar, stok } = hazirla();
    const ilk = gecikme();
    fetch.mockReturnValueOnce(ilk.yanit).mockImplementationOnce(async (_, init) =>
      new Response(JSON.stringify({
        id, stock: 8, code: "STOCK_CONFLICT", operationId: JSON.parse(String(init.body)).operationId,
      }), { status: 409 }));
    yazici.adjustStock(id, 1, 10);
    await vi.advanceTimersByTimeAsync(500);
    const onay = yazici.setStock(id, 29, 11);
    ilk.bitir(cevap(fetch.mock.calls[0][1], 8));
    await vi.advanceTimersByTimeAsync(10);
    expect(yazmalar()[1]).toMatchObject({ stock: 29, expectedStock: 11 });
    expect(stok()).toBe(8);
    expect(await onay).toBe(false);
  });

  it("bekleyen yerel değişiklik eski geri alma işlemiyle değiştirilemez", async () => {
    const { yazici, fetch, stok, yazmalar } = hazirla();
    fetch.mockImplementation(async (_, init) => cevap(init, 11));
    yazici.adjustStock(id, 1, 10);
    const son = yazici.yazimSonucu(id, 11);
    expect(await yazici.setStock(id, 8, 10)).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(await son).toBe(true);
    expect(stok()).toBe(11);
    expect(yazmalar()).toEqual([{ operationId: expect.any(String), stockDelta: 1 }]);
  });

  it("ilk +1 sürerken ikinci +1 bekler, 503 sonrası aynı kimlikle ilkini ve sonra ikinciyi işler", async () => {
    const { qc, yazici, hata, fetch, stok, yazmalar } = hazirla();
    const ilk = gecikme();
    fetch.mockReturnValueOnce(ilk.yanit)
      .mockResolvedValueOnce(json({ id, stock: 10, applied: false }))
      .mockImplementationOnce(async (_, init) => cevap(init, 11))
      .mockImplementationOnce(async (_, init) => cevap(init, 12));
    yazici.adjustStock(id, 1, 10);
    await vi.advanceTimersByTimeAsync(500);
    stokYazicisi(qc, hata).adjustStock(id, 1, 10); // ikinci ekranın henüz eski render'ı
    await vi.advanceTimersByTimeAsync(500);
    expect(stok()).toBe(12);
    expect(yazmalar()).toHaveLength(1);
    ilk.bitir(json({}, 503));
    await vi.advanceTimersByTimeAsync(2500);
    const isler = yazmalar();
    expect(isler.map(x => x.stockDelta)).toEqual([1, 1, 1]);
    expect(isler[0].operationId).toBe(isler[1].operationId);
    expect(isler[1].operationId).not.toBe(isler[2].operationId);
    expect(stok()).toBe(12);
    expect(hata).not.toHaveBeenCalled();
    patchStocksInCache(qc, [{ id, stock: 20 }], { bekleyenleriAtla: true });
    expect(stok()).toBe(20);
  });

  it("sunucuda uygulanmış fakat cevabı kaybolmuş yazma için ikinci PATCH göndermez", async () => {
    const { yazici, hata, fetch, stok, yazmalar } = hazirla();
    fetch.mockRejectedValueOnce(new Error("ağ")).mockResolvedValueOnce(json({ id, stock: 7, applied: true }));
    yazici.adjustStock(id, 1, 10);
    await vi.advanceTimersByTimeAsync(3000);
    expect(yazmalar()).toHaveLength(1);
    expect(new URL(fetch.mock.calls[1][0], "http://localhost").searchParams.get("operationId")).toBe(yazmalar()[0].operationId);
    expect(stok()).toBe(7);
    expect(hata).not.toHaveBeenCalled();
  });

  it("ilk değişiklik tüm denemelerde reddedilse bile gönderilmemiş ikinci farkı kaybetmez", async () => {
    const { yazici, hata, fetch, stok, yazmalar } = hazirla();
    let islem = "";
    fetch.mockImplementation(async (_, init) => {
      if (init.method !== "PATCH") return json({ id, stock: 10, applied: false });
      const k = JSON.parse(String(init.body)).operationId;
      islem ||= k;
      return islem === k ? json({}, 503) : cevap(init, 11);
    });
    yazici.adjustStock(id, 1, 10);
    await vi.advanceTimersByTimeAsync(500);
    yazici.adjustStock(id, 1, 11);
    await vi.advanceTimersByTimeAsync(5000);
    expect(yazmalar()).toHaveLength(4);
    expect(hata).toHaveBeenCalledTimes(1);
    expect(stok()).toBe(11);
  });

  it("veri okunamadığında son bilinen değere geri döner, yazma kilidi kalkar", async () => {
    const { qc, yazici, hata, fetch, stok } = hazirla();
    fetch.mockRejectedValue(new Error("ağ"));
    yazici.setStock(id, 22, 10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(stok()).toBe(10);
    expect(qc.getQueryState(["products", "active"])?.isInvalidated).toBe(true);
    expect(hata).toHaveBeenCalledTimes(1);
    patchStocksInCache(qc, [{ id, stock: 2 }], { bekleyenleriAtla: true });
    expect(stok()).toBe(2);
  });

  it("aynı render içinde +, +, − tek bir fark olur ve sıfırda fazla eksi birikmez", async () => {
    const { yazici, fetch, stok, yazmalar } = hazirla();
    fetch.mockImplementation(async (_, init) => cevap(init, 11));
    expect(yazici.adjustStock(id, 1, 10)).toBe(11);
    expect(yazici.adjustStock(id, 1, 10)).toBe(12);
    yazici.adjustStock(id, -1, 10);
    expect(stok()).toBe(11);
    await vi.advanceTimersByTimeAsync(449);
    expect(yazmalar()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(yazmalar().map(s => s.stockDelta)).toEqual([1]);
    yazici.adjustStock("bos", -1, 0);
    await vi.advanceTimersByTimeAsync(500);
    expect(yazmalar()).toHaveLength(1);
  });

  it("elle girilen değer yalnız gönderilmemiş farkın yerini alır, ekran kapanınca hemen iletilir", async () => {
    const { yazici, fetch, stok, yazmalar } = hazirla();
    fetch.mockImplementation(async (_, init) => cevap(init, 30));
    yazici.adjustStock(id, 1, 10);
    yazici.setStock(id, 29, 11);
    yazici.adjustStock(id, 1, 10);
    yazici.bekleyenleriGonder();
    await vi.advanceTimersByTimeAsync(1);
    expect(yazmalar()).toEqual([{ operationId: expect.any(String), stock: 30, expectedStock: 10 }]);
    expect(stok()).toBe(30);
  });

  it("yeni tam liste bir stok okumasına denk gelirse eski sonuç yerine yeni gövdeyi tazeler", async () => {
    const { qc, fetch, stok } = hazirla();
    const eski = gecikme();
    const simdi = Date.now();
    fetch.mockReturnValueOnce(eski.yanit)
      .mockResolvedValueOnce(json([{ id, stock: 10 }]))
      .mockResolvedValueOnce(json({ now: simdi, next: null, items: [{ id, stock: 14 }] }));
    const tur = refreshChangedStocks(qc, simdi - 60000);
    await urunListesiGetir(qc, ["products", "active"], "/liste");
    eski.bitir(json({ now: simdi, next: null, items: [{ id, stock: 1 }] }));
    await tur;
    expect(stok()).toBe(14);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("ilk istekten geç gelen yanıt ve uzak okuma yeni işlemi ezmez", async () => {
    const { qc, yazici, fetch, stok } = hazirla();
    const okuma = gecikme();
    const ilk = gecikme();
    const son = gecikme();
    fetch.mockReturnValueOnce(okuma.yanit).mockReturnValueOnce(ilk.yanit).mockReturnValueOnce(son.yanit);
    const tur = refreshChangedStocks(qc, Date.now() - 100_000);
    yazici.adjustStock(id, 1, 10);
    await vi.advanceTimersByTimeAsync(500);
    yazici.setStock(id, 45, 11);
    ilk.bitir(cevap(fetch.mock.calls[1][1], 11));
    await vi.advanceTimersByTimeAsync(1);
    expect(stok()).toBe(45);
    expect(JSON.parse(String(fetch.mock.calls[2][1].body))).toMatchObject({ stock: 45, expectedStock: 11 });
    son.bitir(cevap(fetch.mock.calls[2][1], 45));
    await vi.advanceTimersByTimeAsync(1);
    okuma.bitir(json({ now: Date.now(), next: null, items: [{ id, stock: 8 }] }));
    await tur;
    expect(stok()).toBe(45);
  });
});
