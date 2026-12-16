import { describe, expect, it, vi } from "vitest";
import { bitti, durumOku, kilitli, type Takip } from "../../mobile/src/lib/yazici-komut-takibi";

const takip: Takip = {
  id: "komut-1", ad: "Far", eylem: "start", yazici: "U1",
  baslangic: Date.now() - 95_000, durum: "pending",
};
const satir = (status: string, expired = 1) => ({ status, error: null, expired });

describe("mobil yazıcı komutları", () => {
  it("geri çekme hatasını geri çekildi saymaz ve sonraki turda tekrar kontrol eder", async () => {
    const oku = vi.fn(async () => satir("pending"));
    const cek = vi.fn().mockRejectedValueOnce(new Error("ağ")).mockResolvedValueOnce(true);
    const ara = await durumOku(takip, oku, cek);
    expect(ara.durum).toBe("belirsiz");
    expect(kilitli([ara], "U1", true)).toBe(true);
    const son = await durumOku(ara, oku, cek);
    expect(son.hata).toContain("geri çekildi");
    expect(bitti(son)).toBe(true);
    expect(cek).toHaveBeenCalledTimes(2);
  });

  it.each(["running", "done", "error"])("geri çekme yarışını kaybedince yeni durumu okur (%s)", async durum => {
    const oku = vi.fn().mockResolvedValueOnce(satir("pending")).mockResolvedValueOnce(satir(durum));
    const son = await durumOku(takip, oku, async () => false);
    expect(son.durum).toBe(durum);
    expect(oku).toHaveBeenLastCalledWith(takip.id);
    expect(bitti(son)).toBe(durum !== "running");
  });

  it("telefonun saati ileride olsa bile veritabanında süresi dolmayan komuta dokunmaz", async () => {
    const cek = vi.fn();
    expect((await durumOku(takip, async () => satir("pending", 0), cek)).durum).toBe("pending");
    expect((await durumOku(takip, async () => satir("running"), cek)).durum).toBe("running");
    expect(cek).not.toHaveBeenCalled();
  });

  it("kayıp gönderim cevabından sonra aynı kimliğin kesin sonucunu alır", async () => {
    const cek = vi.fn();
    const oku = vi.fn().mockRejectedValueOnce(new Error("ağ")).mockResolvedValueOnce(satir("done"));
    const ara = await durumOku({ ...takip, durum: "belirsiz" }, oku, cek);
    expect(bitti(ara)).toBe(false);
    expect((await durumOku(ara, oku, cek)).durum).toBe("done");
    expect(oku.mock.calls).toEqual([[takip.id], [takip.id]]);
    expect(cek).not.toHaveBeenCalled();
  });

  it("süresi dolmuş kayıp satır ile bağlantı kesintisini ayırır", async () => {
    const cek = vi.fn();
    const kayip = await durumOku(takip, async () => null, cek);
    expect(kayip.durum).toBe("kayip");
    expect(bitti(kayip)).toBe(true);
    const ara = await durumOku({ ...takip, baslangic: Date.now() }, async () => null, cek);
    expect(ara.durum).toBe("belirsiz");
    expect(cek).not.toHaveBeenCalled();
  });

  it("yazma sürerken yalnız aynı yazıcı kilitlenir ve parça onayında devam edilebilir", () => {
    const ilk: Takip = { ...takip, durum: "yaziliyor" };
    expect(kilitli([ilk], "U1", true)).toBe(true);
    expect(kilitli([ilk], "A1", true)).toBe(false);
    const parca: Takip = { ...takip, eylem: "exclude", durum: "running" };
    expect(kilitli([parca], "U1", true)).toBe(false);
    expect(kilitli([parca], "U1", false)).toBe(true);
    expect(kilitli([parca, { ...ilk, id: "komut-2", eylem: "resume" }], "U1", true)).toBe(true);
  });
});
