import { dehydrate, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stoklariYama } from "../../mobile/src/lib/stock-cache";
import { ONBELLEK_BICIMI, ONBELLEK_MAKSIMUM_YAS_MS as omur } from "../../mobile/src/lib/offline-cache-policy";

const disk = vi.hoisted(() => ({ veri: "", yazim: 0 }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "deneme" },
  File: class {
    get exists() { return Boolean(disk.veri); }
    textSync() { return disk.veri; }
    write(v: string) { disk.veri = v; disk.yazim++; }
    delete() { disk.veri = ""; }
  },
}));
vi.mock("@/lib/offline-cache-policy", () => import("../../mobile/src/lib/offline-cache-policy"));

const liste = { orders: [{ id: "a", platform: "trendyol", items: [] }], errors: [] };
const simdi = 1_800_000_000_000;
let kaydet: (q: QueryClient) => void;
let izle: (q: QueryClient) => () => void;
let yukle: (q: QueryClient) => void;
function ac() {
  const qc = new QueryClient();
  yukle(qc);
  return qc;
}
beforeEach(async () => {
  disk.veri = ""; disk.yazim = 0;
  vi.useFakeTimers({ now: simdi });
  const yol = "../../mobile/src/lib/offline-cache";
  ({ loadOfflineCache: yukle, flushOfflineCache: kaydet, startOfflineCachePersist: izle } =
    await import(/* @vite-ignore */ yol));
});
afterEach(() => { vi.useRealTimers(); });

it("başarısız yenileme son sağlıklı listeyi silmez ve saati ileri almaz", async () => {
  const q = ac();
  q.setQueryData(["orders"], liste, { updatedAt: simdi - 3000 });
  q.setQueryData(["settings"], { vatRate: "20" });
  await expect(q.fetchQuery({ queryKey: ["orders"], queryFn: async () => { throw new Error("ağ"); } })).rejects.toThrow();
  kaydet(q);
  const yeni = ac();
  expect(yeni.getQueryData(["orders"])).toEqual(liste);
  expect(yeni.getQueryState(["orders"])).toMatchObject({
    status: "success", error: null, isInvalidated: true, dataUpdatedAt: simdi - 3000,
  });
});
it("yeni yazılmış dosya eski ya da gelecekteki veriyi güncel saymaz", () => {
  const q = ac();
  q.setQueryData(["orders"], liste, { updatedAt: simdi - omur - 1 });
  q.setQueryData(["spools"], [], { updatedAt: simdi + 90_000 });
  q.setQueryData(["settings"], { vatRate: "20" });
  kaydet(q);
  const yeni = ac();
  expect(yeni.getQueryData(["settings"])).toEqual({ vatRate: "20" });
  expect(yeni.getQueryData(["orders"])).toBeUndefined();
  expect(yeni.getQueryData(["spools"])).toBeUndefined();
});
it("eski dosyadaki anlık durum, bozuk anahtar ve bekleyen komut yeni oturuma taşınmaz", () => {
  const q = ac();
  q.setQueryData(["printer-snapshots"], [{ percent: 62 }]);
  q.setQueryData(["settings"], { vatRate: "20" });
  q.setQueryData(["dashboard-data"], []);
  q.setQueryData(["spools"], [], { updatedAt: simdi - omur - 1 });
  q.setQueryData(["orders"], { orders: "bozuk" });
  const durum = dehydrate(q);
  durum.queries[2].queryHash = '["rules"]';
  disk.veri = JSON.stringify({ bicim: ONBELLEK_BICIMI, yazilma: simdi, durum: {
    ...durum, mutations: [{ state: { isPaused: true, status: "pending", variables: "iptal" } }],
  } });
  const yeni = ac();
  expect(yeni.getQueryCache().getAll().map(s => s.queryKey)).toEqual([["settings"]]);
  expect(yeni.getMutationCache().getAll()).toHaveLength(0);
});
it("diskten gelen sipariş önce doğrulanır, veri aynı kalsa bile başarılı yenileme engeli kaldırır", async () => {
  const q = ac();
  q.setQueryData(["orders"], liste);
  kaydet(q);
  const yeni = ac();
  expect(yeni.getQueryState(["orders"])?.isInvalidated).toBe(true);
  const al = vi.fn(async () => liste);
  await yeni.fetchQuery({ queryKey: ["orders"], queryFn: al, staleTime: 60_000 });
  expect(al).toHaveBeenCalledOnce();
  expect(yeni.getQueryState(["orders"])?.isInvalidated).toBe(false);
});
it("stok yaması fiyatları ve eşleştirmeyi yeniden okunmuş saymaz", async () => {
  const q = ac();
  q.setQueryData(["match-products"], [{ id: "a", stock: 5 }], { updatedAt: simdi - 90_000 });
  await q.invalidateQueries({ queryKey: ["match-products"] });
  stoklariYama(q as unknown as Parameters<typeof stoklariYama>[0], [{ id: "a", stock: 2 }]);
  expect(q.getQueryData(["match-products"])).toEqual([{ id: "a", stock: 2 }]);
  expect(q.getQueryState(["match-products"])).toMatchObject({ dataUpdatedAt: simdi - 90_000, isInvalidated: true });
});
it("aynı arka plan geçişi ile bekleyen zamanlayıcı toplamda tek yazma yapar", () => {
  const q = ac();
  const durdur = izle(q);
  q.setQueryData(["orders"], liste);
  kaydet(q); kaydet(q);
  vi.advanceTimersByTime(5000);
  expect(disk.yazim).toBe(1);
  q.setQueryData(["printer-snapshots"], []);
  vi.advanceTimersByTime(5000);
  expect(disk.yazim).toBe(1);
  durdur();
});
it("kaydedilmemiş değişiklik disk kopyasına geçmez, sonuçlanınca yazılır", async () => {
  const q = ac();
  const durdur = izle(q);
  q.setQueryData(["prep-done"], ["a"]);
  kaydet(q);
  let bitir!: () => void;
  const is = new Promise<void>(r => { bitir = r; });
  const bekle = q.getMutationCache().build(q, { mutationFn: () => is }).execute(undefined);
  q.setQueryData(["prep-done"], ["a", "b"]);
  kaydet(q);
  const bekleyen = ac().getQueryData(["prep-done"]);
  bitir();
  await bekle;
  vi.advanceTimersByTime(5000);
  expect(bekleyen).toEqual(["a"]);
  expect(ac().getQueryData(["prep-done"])).toEqual(["a", "b"]);
  durdur();
});
