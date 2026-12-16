import { beforeEach, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { computeClientPricing, type ClientPricingInput } from "@/core/client-pricing";
import { GET } from "@/app/api/products/[id]/price-lab/route";
import { POST } from "@/app/api/products/[id]/profit-preview/route";

const fixture = vi.hoisted(() => {
  const listings = ["trendyol", "shopify", "hepsiburada", "n11"].map(platform => ({
    id: platform, platform, salePrice: 300, commissionRate: platform === "shopify" ? null : 0.1,
    commissionFixed: null, cargoCost: null, dispatchDays: 1, isActive: true, vatRate: 20,
  }));
  const product = { id: "p", name: "Deneme", categoryName: "Dekor", currentSalePrice: 300, desi: 2, listings };
  const settings = { vatRate: "20", costMachineWearPerHour: "0", costElectricityPerHour: "0", costLaborPerHour: "0" };
  const cost = { filamentTypeId: "f", filamentWeight: 120, printTimeHours: 0, wasteRate: 0, packagingOptionId: "",
    nylonLevel: "none", tapeUsed: false, desi: 2 };
  const adRates = { all: 0.05, trendyol: 0.01, shopify: 0.02 };
  const input: ClientPricingInput = {
    product, cost, settings, filaments: [{ id: "f", costPerGram: 0.5 }],
    adRates, commissionRules: [], cargoRules: [], expenseRules: [{
      name: "Sipariş gideri", type: "fixed", id: "g", isActive: true, value: 5, priority: 1, minPrice: 0, maxPrice: 250,
    }],
  };
  return { product, cost: { ...cost, costMode: "detailed", costPerGram: 0.5 }, adRates, input, missingAds: false };
});

vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/profit", () => ({ kuralFilamentFiyatlari: () => new Map([["f", 0.5]]) }));
vi.mock("@/lib/filament-fiyatlari", () => ({ filamentFiyatlariOku: async () => new Map([["f", 0.5]]) }));
vi.mock("@/lib/ad-rate", () => ({
  adRateSnapshot: async () => ({
    bilinmiyor: fixture.missingAds,
    bugun: new Map(Object.entries(fixture.adRates).map(([p, oran]) => [p, { oran }])),
  }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  product: { findUnique: async () => fixture.product },
  productCost: { findUnique: async () => ({ ...fixture.cost, filamentType: { costPerGram: 0.5 } }) },
  listing: { findMany: async () => fixture.product.listings },
  appSetting: { findMany: async () => Object.entries(fixture.input.settings).map(([key, value]) => ({ key, value })) },
  commissionRule: { findMany: async () => [] },
  cargoRule: { findMany: async () => [] },
  expenseRule: { findMany: async () => fixture.input.expenseRules },
} }));

const ctx = { params: Promise.resolve({ id: "p" }) };
const request = () => new Request("http://localhost/api/products/p/profit-preview", {
  method: "POST", body: JSON.stringify(fixture.input.cost),
}) as NextRequest;

beforeEach(() => { fixture.missingAds = false; });

it("dört kanalda mobil, sunucu ve masaüstü aynı hedefleri ve kampanya marjını verir", async () => {
  const path = "../../mobile/src/lib/price-lab";
  const { computePriceLab } = await import(/* @vite-ignore */ path);
  const mobile = computePriceLab({ ...fixture.product, cost: fixture.cost }, {
    commission: [], cargo: [], expense: fixture.input.expenseRules,
    adBudgets: Object.entries(fixture.adRates).map(([platform, oran]) => ({ platform, oran, dailyAmount: 10 })),
  }, fixture.input.settings);
  const { preview, priceLab } = computeClientPricing(fixture.input);
  expect(mobile.targets).toHaveLength(4);
  expect(mobile.targets).toEqual(priceLab.targets);
  expect(mobile.campaign).toEqual(priceLab.campaign);
  expect(await (await GET(request(), ctx)).json()).toEqual(priceLab);
  const live = await (await POST(request(), ctx)).json();
  expect(live.platforms[0].result.adCost).toBeCloseTo(18);
  expect(live).toEqual(JSON.parse(JSON.stringify(preview)));
});

it("reklam verisi okunamadığında sunucu sıfır giderli hedef ve kâr döndürmez", async () => {
  fixture.missingAds = true;
  expect((await GET(request(), ctx)).status).toBe(503);
  expect((await POST(request(), ctx)).status).toBe(503);
});
