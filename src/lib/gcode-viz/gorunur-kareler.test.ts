import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gorunurKareler } from "./gorunur-kareler";

const pencere = vi.hoisted(() => ({ gizli: false, degis: new Set<() => void>() }));
vi.mock("@/lib/pencere-gorunur", () => ({
  pencereGizliMi: () => pencere.gizli,
  gizlilikAbone: (fn: () => void) => { pencere.degis.add(fn); return () => pencere.degis.delete(fn); },
}));

const istekler = new Map<number, FrameRequestCallback>();
let id = 0;
function gizle(gizli: boolean) {
  pencere.gizli = gizli;
  for (const fn of pencere.degis) fn();
}
function kare(t: number) {
  for (const [key, fn] of [...istekler]) {
    istekler.delete(key);
    fn(t);
  }
}

beforeEach(() => {
  pencere.gizli = false;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    istekler.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => istekler.delete(key));
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(istekler.size).toBe(0);
  expect(pencere.degis.size).toBe(0);
});

describe("3B önizleme kareleri", () => {
  it("gizli sahnelerde istek bırakmaz, dönüşte geçen süreyi oynatmaz", () => {
    const draw = vi.fn();
    const stop = gorunurKareler(draw);
    kare(100);
    kare(120);
    gizle(true);
    expect(istekler.size).toBe(0);
    kare(90_000);
    gizle(false);
    gizle(false);
    expect(istekler.size).toBe(1);
    kare(90_100);
    expect(draw.mock.calls).toEqual([[100, 0], [120, 0.02], [90_100, 0]]);
    stop();
    stop();
  });

  it("ekran dışında kalan kart için görünürlük sinyali tek başına yetmez", () => {
    let gor!: (entries: { isIntersecting: boolean }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof gor) { gor = cb; }
      observe() {}
      disconnect = disconnect;
    });
    const draw = vi.fn();
    const stop = gorunurKareler(draw, { hedef: {} as HTMLElement, aralikMs: 40 });
    expect(istekler.size).toBe(0);
    gor([{ isIntersecting: true }]);
    kare(20);
    kare(30);
    kare(60);
    expect(draw.mock.calls).toEqual([[20, 0], [60, 0.04]]);
    gor([{ isIntersecting: true }, { isIntersecting: false }]);
    gizle(true);
    gizle(false);
    expect(istekler.size).toBe(0);
    gizle(true);
    gor([{ isIntersecting: true }]);
    expect(istekler.size).toBe(0);
    gizle(false);
    kare(2000);
    expect(draw).toHaveBeenLastCalledWith(2000, 0);
    stop();
    gor([{ isIntersecting: true }]);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("gizli başlayan oynatıcı bittiğinde dinleyici ve bekleyen kare bırakmaz", () => {
    gizle(true);
    const once = vi.fn(() => false as const);
    gorunurKareler(once);
    expect(istekler.size).toBe(0);
    gizle(false);
    kare(3000);
    gizle(true);
    gizle(false);
    kare(3100);
    expect(once).toHaveBeenCalledOnce();
  });
});
