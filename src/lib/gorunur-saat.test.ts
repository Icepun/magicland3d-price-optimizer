import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gorunurSaat } from "./gorunur-saat";

const belge = Object.assign(new EventTarget(), { hidden: false });
const gizle = (gizli: boolean) => {
  belge.hidden = gizli;
  belge.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  belge.hidden = false;
  vi.stubGlobal("document", belge);
  vi.useFakeTimers();
  vi.setSystemTime(59_900);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([1000, 30_000, 60_000])("%i ms saatinin 100 abonesi tek zamanlayıcı kullanır, tam sınırda yenilenir", aralik => {
  const saat = gorunurSaat(aralik);
  const say = vi.fn();
  const birak = Array.from({ length: 100 }, () => saat.abone(say));
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(99);
  expect(say).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(say).toHaveBeenCalledTimes(100);
  expect(saat.oku()).toBe(60_000);
  for (const b of birak) { b(); b(); }
  expect(vi.getTimerCount()).toBe(0);
  gizle(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("kilitli geçen sekiz saati yeniden oynatmaz, görünür olur olmaz gerçek saate geçer", () => {
  const saat = gorunurSaat(1000);
  const say = vi.fn();
  gizle(true);
  const birak = saat.abone(say);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(8 * 3_600_000);
  expect(say).not.toHaveBeenCalled();
  gizle(false);
  expect(say).toHaveBeenCalledOnce();
  expect(saat.oku()).toBe(28_859_000);
  vi.advanceTimersByTime(100);
  expect(say).toHaveBeenCalledTimes(2);
  gizle(true);
  expect(vi.getTimerCount()).toBe(0);
  birak();
});

it("100 sayfa giriş ve çıkışından sonra boşta zamanlayıcı bırakmaz", () => {
  const saat = gorunurSaat(1000);
  const say = vi.fn();
  for (let i = 0; i < 100; i++) {
    const birak = saat.abone(say);
    vi.advanceTimersByTime(1000);
    birak();
    vi.advanceTimersByTime(5000);
  }
  expect(say).toHaveBeenCalledTimes(100);
  expect(vi.getTimerCount()).toBe(0);
});
