import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetProcessSingleton } from "@/core/printers/process-singleton";

const h = vi.hoisted(() => ({
  liste: vi.fn(), kargo: vi.fn(), envanter: vi.fn(), bildir: vi.fn(),
  ara: vi.fn(), sil: vi.fn(), oku: vi.fn(), iste: vi.fn(),
}));
vi.mock("./prisma", () => ({ prisma: { $queryRaw: async () => [] }, remotePrisma: {
  orderLineLink: { findMany: async () => [] },
  $queryRaw: async () => [],
  notification: { findMany: h.ara, deleteMany: h.sil, updateMany: h.oku },
  product: { findMany: async () => [] },
} }));
vi.mock("./runtime-schema", () => ({ ensureRuntimeSchema: vi.fn() }));
vi.mock("./bildirim-envanter", () => ({
  bildirimEnvanteri: h.envanter, envanterIcerikIzi: () => "sabit", envanteriEsitle: vi.fn(),
  buildInventoryNotifications: vi.fn(), inventoryNotificationIds: vi.fn(), INVENTORY_TYPES: [],
}));
vi.mock("./order-notify", () => ({
  notifyNewOrders: h.bildir,
  yeniSiparisAdayKimlikleri: (liste: { id: string }[]) => liste.map(s => s.id),
}));
vi.mock("./kargo/kargo-otomatik", () => ({ otomatikKargoTuru: h.kargo }));
vi.mock("@/services/shopify-client", () => ({ ShopifyClient: class { listOrders = h.liste; } }));
vi.mock("@/services/shopify-settings", () => ({ getShopifyCredentials: vi.fn() }));
vi.mock("@/services/trendyol-settings", () => ({ getTrendyolCredentials: async () => { throw Error("eksik"); } }));
vi.mock("@/services/hepsiburada-settings", () => ({ getHepsiburadaCredentials: async () => { throw Error("eksik"); } }));
vi.mock("@/services/n11-settings", () => ({ n11KimligiVarsa: async () => null }));
vi.mock("./server-perf-log", () => ({ perfYaz: vi.fn() }));
vi.mock("./okunmamis-bildirimler", () => ({ okunmamisBildirimBellegi: { dusur: vi.fn() } }));

const siparis = { id: "A", name: "#A", createdAt: "2026-12-16T08:00:00Z", lines: [{ title: "E30", quantity: 1 }] };
const istekler = (yontem: string) => h.iste.mock.calls.filter(([, secenek]) => secenek.method === yontem);
function temizle() {
  for (const ad of ["ow_basladi", "ow_bilinenSiparisBildirimleri", "ow_envanterIzi", "ow_sonHataGunlugu"]) {
    resetProcessSingleton(ad);
  }
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T08:00:00Z"));
  vi.resetAllMocks();
  vi.resetModules();
  temizle();
  h.liste.mockResolvedValue([]);
  h.ara.mockResolvedValue([]);
  h.envanter.mockResolvedValue({});
  h.iste.mockImplementation(async () => new Response(null));
  vi.stubGlobal("fetch", h.iste);
  (await import("./order-watch")).startOrderWatch();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  temizle();
});

it("ikinci paket aynı sürece yüklense de bir saatte tek tarama ve ısıtma dizisi çalışır", async () => {
  vi.resetModules();
  (await import("./order-watch")).startOrderWatch();
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(h.liste).toHaveBeenCalledTimes(41);
  expect(h.envanter).toHaveBeenCalledTimes(41);
  expect(istekler("HEAD")).toHaveLength(13);
  // Finans turu: HB kesintileri, Trendyol komisyonları, n11 ilanları, boş komisyonları doldurma.
  expect(istekler("POST")).toHaveLength(4);
  expect(h.iste).toHaveBeenCalledTimes(17);
  expect(h.sil).toHaveBeenCalledOnce();
  expect(h.oku).toHaveBeenCalledOnce();
});

it("yeni siparişi ilk taramada bildirir, listeyi gövdesiz yeniler ve önceki kargo listesini kullanmaz", async () => {
  h.liste.mockResolvedValueOnce([siparis]).mockRejectedValueOnce(Error("kesinti"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.bildir).toHaveBeenCalledOnce();
  expect(h.kargo).toHaveBeenCalledWith([siparis]);
  expect(h.iste).toHaveBeenCalledWith(expect.stringMatching(/\/api\/orders\?fresh=1$/), expect.objectContaining({ method: "HEAD" }));
  await vi.advanceTimersByTimeAsync(70_000);
  expect(h.kargo).toHaveBeenCalledOnce();
  expect(h.bildir).toHaveBeenCalledOnce();
});

it("uyku öncesi yanıt kargo veya bildirim başlatmaz, yeni tur normal işler", async () => {
  let tamamla!: (liste: typeof siparis[]) => void;
  h.liste.mockImplementationOnce(() => new Promise(resolve => { tamamla = resolve; })).mockResolvedValueOnce([siparis]);
  await vi.advanceTimersByTimeAsync(20_000);
  vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
  tamamla([siparis]);
  await vi.advanceTimersByTimeAsync(1);
  expect(h.ara).not.toHaveBeenCalled();
  expect(h.kargo).not.toHaveBeenCalled();
  expect(h.envanter).not.toHaveBeenCalled();
  expect(h.iste).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(69_999);
  expect(h.kargo).toHaveBeenCalledOnce();
  expect(h.bildir).toHaveBeenCalledOnce();
});

it("uykuya geçilen finans turu diğer platformlara istek göndermeden durur", async () => {
  h.iste.mockImplementation(async (_, secenek: RequestInit) => {
    if (secenek.method === "POST") vi.stubGlobal("__MLHUB_DB_PAUSED__", true);
    return new Response(null);
  });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(istekler("POST")).toHaveLength(1);
  expect(istekler("HEAD")).toHaveLength(1);
  expect(h.liste).toHaveBeenCalledTimes(3);
});

it("budama sırasında oturum değişirse ikinci yazım sonraki tura bırakılır", async () => {
  h.sil.mockImplementationOnce(async () => { vi.stubGlobal("__MLHUB_POWER_GEN__", 2); });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(h.oku).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(210_000);
  expect(h.sil).toHaveBeenCalledTimes(2);
  expect(h.oku).toHaveBeenCalledOnce();
});
