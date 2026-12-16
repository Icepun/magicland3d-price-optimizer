import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { productListKey } from "./product-list-key";
import { warmRoute, warmupResponse } from "./route-warmup";
import { bustStockCaches } from "./cache-busting";

vi.mock("./route-cache", () => ({ bustCaches: vi.fn() }));
vi.mock("./orders-cache", () => ({ invalidateOrdersCache: vi.fn() }));

const key = (params: string) => productListKey(new URLSearchParams(params));

describe("Ürün listesi önbelleği", () => {
  it("varsayılan, farklı sıralanmış ve fazladan alanlı sorgular aynı kayda gider", () => {
    expect(key("")).toBe("products:v5:filter=active");
    expect(key("filter=active&platform=&includeHidden=0&yerelGorsel=0")).toBe(key(""));
    expect(key("filter=active&filter=hidden")).toBe(key(""));
    expect(key("filter=hidden&includeHidden=1")).toBe(key("filter=hidden"));
    expect(key("platform=shopify&filter=active")).toBe(key("filter=active&platform=shopify"));
    const ids = new Set(Array.from({ length: 1000 }, (_, i) => key("filter=active&trace=" + i)));
    expect(ids.size).toBe(1);
  });

  it("platform, kapsam ve gerçek filtreleri birbirinden ayırır", () => {
    const keys = ["", "filter=hidden", "filter=all", "filter=negative-profit", "includeHidden=1",
      "platform=shopify", "platform=trendyol", "yerelGorsel=1", "filter=out-of-stock"].map(key);
    expect(keys).not.toContain(null);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("arama, seçili satırlar, ayar provası ve tanımsız filtreler kaydedilmez", () => {
    for (const query of ["search=x", "ids=1", "lite=1", "ayarOnizleme={}", "filter=xx", "platform=xx"]) {
      expect(key(query)).toBeNull();
    }
  });
});

describe("Arka planda önbellek hazırlama", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("MLHUB_PORT", "3777");
    vi.stubEnv("MLHUB_DISABLE_BACKGROUND_TASKS", "");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("yalnız açıkça işaretlenmiş istek gövdesiz döner", () => {
    const url = "http://localhost/api/products";
    expect(warmupResponse(new Request(url))).toBeNull();
    const res = warmupResponse(new Request(url, { headers: { "x-mlhub-isitma": "1" } }));
    expect(res?.status).toBe(204);
    expect(res?.headers.get("cache-control")).toBe("no-store");
    expect(res?.body).toBeNull();
  });

  it("hata yanıtının gövdesini kopyalamaz, uyku sırasında istek atmaz", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValue({ body: { cancel }, status: 500 });
    vi.stubGlobal("fetch", fetch);
    expect(await warmRoute("3777", "/api/dashboard", 500)).toBe(500);
    expect(cancel).toHaveBeenCalledOnce();
    vi.stubGlobal("__MLHUB_DB_PAUSED__", true);
    expect(await warmRoute("3777", "/api/dashboard", 500)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("yavaş bir tur sırasında arka arkaya yapılan yazımlar yalnız bir takip turu oluşturur", async () => {
    let complete!: (res: Response) => void;
    const first = new Promise<Response>(resolve => { complete = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    bustStockCaches();
    await vi.advanceTimersByTimeAsync(3000);
    for (let i = 0; i < 5; i++) {
      bustStockCaches();
      await vi.advanceTimersByTimeAsync(3100);
    }
    expect(fetch).toHaveBeenCalledOnce();
    complete(new Response(null, { status: 204 }));
    await vi.advanceTimersByTimeAsync(1);
    const round = ["http://127.0.0.1:3777/api/dashboard", "http://127.0.0.1:3777/api/products?filter=active"];
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([...round, ...round]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
