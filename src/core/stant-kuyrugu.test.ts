import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STANT_YENIDEN_DENEME_MS, StantKuyrugu } from "./stant-kuyrugu";
import type { StantIslemi } from "./stant-satis";

const sil = (id: string): StantIslemi => ({ tur: "sil", id });
function kur(kayit: string | null = null) {
  const d = { kayit, giden: [] as string[], hata: null as Error | null, red: [] as string[], islenen: [] as string[] };
  const k = new StantKuyrugu({
    oku: () => d.kayit,
    yaz: (m) => { d.kayit = m; },
    gonder: async (i) => { if (d.hata) throw d.hata; d.giden.push((i as { id: string }).id); },
    kaliciHata: (e) => (e as { status?: number }).status === 404,
    gonderildi: (i) => { d.islenen.push((i as { id: string }).id); },
    reddedildi: (i) => { d.red.push((i as { id: string }).id); },
  });
  return { d, k };
}
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("işlemler sırayla gider, giden sıradan ve cihazdan düşer", async () => {
  const { d, k } = kur();
  k.ekle(sil("a"), sil("b"));
  k.ekle(sil("c"));
  await vi.runAllTimersAsync();
  expect(d).toMatchObject({ giden: ["a", "b", "c"], islenen: ["a", "b", "c"], kayit: "[]" });
});

it("internet yokken kaybolmaz: sırada bekler, gelince aynı sırayla gider", async () => {
  const { d, k } = kur();
  d.hata = new Error("Failed to fetch");
  k.ekle(sil("a"), sil("b"));
  await vi.advanceTimersByTimeAsync(STANT_YENIDEN_DENEME_MS * 3);
  expect(k.anlik()).toMatchObject({ bekliyor: true, islemler: [sil("a"), sil("b")] });
  expect(JSON.parse(d.kayit!)).toHaveLength(2);
  d.hata = null;
  await vi.advanceTimersByTimeAsync(STANT_YENIDEN_DENEME_MS);
  expect(d.giden).toEqual(["a", "b"]);
  expect(k.anlik()).toMatchObject({ bekliyor: false, islemler: [] });
});

it("uygulama kapanıp açılınca sıradaki işlemler gönderilir", async () => {
  const { d, k } = kur(JSON.stringify([sil("eski")]));
  expect(k.anlik().islemler).toHaveLength(1);
  k.baslat();
  await vi.runAllTimersAsync();
  expect(d.giden).toEqual(["eski"]);
});

it("kesin reddedilen işlem bildirilir ve arkasındakileri tıkamaz", async () => {
  const { d, k } = kur();
  d.hata = Object.assign(new Error("Bu ürün artık listede değil."), { status: 404 });
  k.ekle(sil("a"));
  await vi.runAllTimersAsync();
  d.hata = null;
  k.ekle(sil("b"));
  await vi.runAllTimersAsync();
  expect(d).toMatchObject({ red: ["a"], giden: ["b"] });
});

it("durdurulunca yeniden denemez", async () => {
  const { d, k } = kur();
  d.hata = new Error("ağ");
  k.ekle(sil("a"));
  await vi.advanceTimersByTimeAsync(0);
  k.durdur();
  d.hata = null;
  await vi.runAllTimersAsync();
  expect(d.giden).toEqual([]);
});
