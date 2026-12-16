import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stokOkumalariniIzle } from "./use-fresh-stocks";

let belge: EventTarget & { hidden: boolean };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  belge = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", belge);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("ağ ilk okuma bitmeden dönünce bekleyen sinyaller tek takip okumasında birleşir", async () => {
  let bitir!: (n: number) => void;
  const oku = vi.fn(async () => 1).mockImplementationOnce(() => new Promise<number>(r => { bitir = r; }));
  const durdur = stokOkumalariniIzle(oku);
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(3000);
  bitir(0);
  await vi.advanceTimersByTimeAsync(1999);
  expect(oku).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(oku).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event("online"));
  durdur();
  await vi.advanceTimersByTimeAsync(5500);
  expect(oku).toHaveBeenCalledTimes(2);
});

it("gizli ekranda ağ dönünce stok görünür olana kadar bekler", async () => {
  const oku = vi.fn(async () => 1);
  const durdur = stokOkumalariniIzle(oku);
  belge.hidden = true;
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(6000);
  expect(oku).toHaveBeenCalledOnce();
  belge.hidden = false;
  belge.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  expect(oku).toHaveBeenCalledTimes(2);
  durdur();
});
