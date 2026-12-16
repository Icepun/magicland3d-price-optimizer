/**
 * Yedek gövdesi testleri.
 *
 * En kritik davranış: bulut depolama şifreleri yedeğe SIZMAMALI. Yedek dosyası
 * (e-posta/USB) elden ele geçebiliyor; içinde düz metin anahtar taşıması olmaz.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tables: {} as Record<string, unknown[]>,
  inFlight: 0,
  reads: [] as string[],
  failure: "",
  pages: null as null | ((sql: string, id?: string) => unknown[]),
  maxInFlight: 0,
}));

async function fakeRead(table: string): Promise<unknown[]> {
  state.reads.push(table);
  if (table === state.failure) throw new Error("veritabanı kesintisi");
  state.inFlight++;
  state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
  await new Promise((resolve) => setTimeout(resolve, 0));
  state.inFlight--;
  return state.tables[table] ?? [];
}

function fakeClient() {
  return new Proxy(
    {},
    {
      get: (_target, model: string) => {
        // Satış geçmişi ham SQL ile okunuyor (Prisma istemcisi bu tabloyu üretilmiş
        // istemcide taşımayabiliyor) → sahte istemci de o yolu tanımalı.
        if (model === "$queryRawUnsafe") {
          return async (sql: string, id?: string) => {
            if (state.pages && sql.includes("OrderItemSnapshot")) return state.pages(sql, id);
            return fakeRead(/OrderItemSnapshot/.test(sql) ? "orderItemSnapshot" : "unknownRawTable");
          };
        }
        return { findMany: () => fakeRead(model) };
      },
    }
  );
}

vi.mock("./prisma", () => ({ prisma: fakeClient(), remotePrisma: fakeClient() }));
vi.mock("./runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));

beforeEach(() => {
  state.tables = {};
  state.reads = [];
  state.failure = "";
  state.pages = null;
  state.inFlight = 0;
  state.maxInFlight = 0;
});

describe("yedek gövdesi", () => {
  it("bulut depolama şifrelerini yedeğe koymaz", async () => {
    state.tables.appSetting = [
      { key: "r2AccessKeyId", value: "AKIA-gizli" },
      { key: "r2SecretKey", value: "cok-gizli" },
      { key: "r2Bucket", value: "magicland" },
      { key: "vatRate", value: "20" },
    ];

    const { buildBackupPayload } = await import("./backup-payload");
    const payload = await buildBackupPayload();

    expect(payload.appSettings.map((s: { key: string }) => s.key)).toEqual(["r2Bucket", "vatRate"]);
    expect(JSON.stringify(payload)).not.toContain("cok-gizli");
    expect(JSON.stringify(payload)).not.toContain("AKIA-gizli");
    expect(payload.metadata.excludedSettingKeys).toEqual(["r2AccessKeyId", "r2SecretKey"]);
    expect(payload.metadata.secretSettingsExcluded).toBe(true);
  });

  it("gizli anahtar yoksa uyarı üretmez", async () => {
    state.tables.appSetting = [{ key: "vatRate", value: "20" }];

    const { buildBackupPayload } = await import("./backup-payload");
    const payload = await buildBackupPayload();

    expect(payload.metadata.excludedSettingKeys).toEqual([]);
    expect(payload.metadata.warnings).toEqual([]);
  });

  it("ad kalıbıyla gizli görünen yeni anahtarları da eler", async () => {
    const { isSecretSettingKey } = await import("./backup-payload");

    expect(isSecretSettingKey("r2SecretKey")).toBe(true);
    expect(isSecretSettingKey("r2AccessKeyId")).toBe(true);
    expect(isSecretSettingKey("shopifyStorefrontAccessToken")).toBe(true);
    expect(isSecretSettingKey("somePassword")).toBe(true);
    expect(isSecretSettingKey("r2Bucket")).toBe(false);
    expect(isSecretSettingKey("r2AccountId")).toBe(false);
    expect(isSecretSettingKey("vatRate")).toBe(false);
  });

  it("model dosyalarının yerel yollarını ve baytlarını dışarı vermez", async () => {
    state.tables.productModelFile = [
      { id: "a", r2Key: "models/x.gcode", storedPath: "C:/Users/Berke/gizli/yol.gcode" },
      { id: "b", r2Key: null, storedPath: "C:/Users/Berke/gizli/yerel.3mf" },
    ];

    const { buildBackupPayload } = await import("./backup-payload");
    const payload = await buildBackupPayload();

    expect(payload.productModelFiles.map((f) => f.storedPath)).toEqual(["", ""]);
    expect(payload.productModelFiles.map((f) => f.storageKind)).toEqual([
      "r2-reference",
      "local-metadata-only",
    ]);
    expect(payload.metadata.localModelFileMetadataCount).toBe(1);
    expect(payload.metadata.r2ModelReferenceCount).toBe(1);
  });

  it("sıralı okumada ilk hatadan sonra diğer tabloları sorgulamaz", async () => {
    state.failure = "product";
    const { buildBackupPayload } = await import("./backup-payload");
    await expect(buildBackupPayload({ sequential: true })).rejects.toThrow("veritabanı kesintisi");
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(state.reads).toEqual(["variantGroup", "product"]);
  });

  it("disk için satış geçmişini yalnız yazarken ve önceki son kimlikten itibaren okur", async () => {
    const { buildFileBackupPayload } = await import("./backup-payload");
    const { backupJsonChunks } = await import("./backup-file");
    const tarih = "2026-01-05T09:30:00.000Z";
    const first = Array.from({ length: 1000 }, (_, i) => ({
      id: "k'" + String(i).padStart(4, "0"), syncedAt: Date.parse(tarih), orderedAt: tarih,
    }));
    const pages = vi.fn((sql: string, id?: string) => {
      expect(sql).toContain('"platform" <> \'manual\'');
      expect(sql).toContain('ORDER BY "id" LIMIT 1000');
      if (id === undefined) return first;
      expect(sql).toContain('"id" > ?');
      expect(sql).not.toContain(id);
      expect(id).toBe("k'0999");
      return [{ id: "son" }];
    });
    state.pages = pages;
    const payload = await buildFileBackupPayload({ sequential: true });
    expect(pages).not.toHaveBeenCalled();
    let text = "";
    for await (const chunk of backupJsonChunks(payload)) text += chunk;
    const rows = JSON.parse(text).orderItemSnapshots;
    expect(pages).toHaveBeenCalledTimes(2);
    expect(rows).toHaveLength(1001);
    expect(rows[0]).toEqual({ id: "k'0000", orderedAt: tarih, syncedAt: tarih });
    expect(rows[999].id).toBe("k'0999");
    expect(rows[1000].id).toBe("son");
  });

  it("parçalı yazımda Unicode, satır sonu, tarih, boş dizi ve isteğe bağlı alanlar aynen korunur", async () => {
    const { backupJsonChunks } = await import("./backup-file");
    const data = { app: "İzmir", boş: [], yok: undefined, metadata: { text: "a\\b\n\"c" },
      satirlar: [{ at: new Date(0), item: "🟠ğ".repeat(50_000) }, null, undefined, { record: 3 }], sonrası: [] };
    const parts: string[] = [];
    for await (const part of backupJsonChunks(data)) parts.push(part);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toEqual(JSON.stringify(data));
  });

  it("sıralı modda tabloları tek tek okur (tek kilidi uzun süre tutmaz)", async () => {
    const { buildBackupPayload } = await import("./backup-payload");

    await buildBackupPayload({ sequential: true });
    expect(state.maxInFlight).toBe(1);

    state.maxInFlight = 0;
    await buildBackupPayload();
    expect(state.maxInFlight).toBeGreaterThan(1);
  });
});

/**
 * REGRESYON: satış geçmişi yedeğe HİÇ girmiyordu. Geri yükleme (yeni bilgisayar, bozulan
 * veritabanı, Turso taşıma) o geçmişi KALICI olarak siler — pazaryeri penceresi 30-60 gün
 * olduğu için geri de getirilemez. Üretim Planı'ndaki satış hızı ve ölü stok boşalırdı.
 */
describe("satış geçmişi yedeğe girer", () => {
  it("kalem satırlarını gövdeye koyar", async () => {
    state.tables.orderItemSnapshot = [
      {
        id: "i1",
        platform: "shopify",
        externalOrderId: "SIP-1",
        lineIndex: 0,
        orderedAt: 1_754_870_000_000,
        productId: "p1",
        productName: "Test ürünü",
        quantity: 2,
        unitPriceKurus: 10_000,
        lineRevenueKurus: 20_000,
        statusKind: "delivered",
        currency: "TRY",
      },
    ];

    const { buildBackupPayload } = await import("./backup-payload");
    const payload = await buildBackupPayload();

    expect(payload.orderItemSnapshots).toHaveLength(1);
    expect(payload.orderItemSnapshots[0]).toMatchObject({
      externalOrderId: "SIP-1",
      lineIndex: 0,
      quantity: 2,
    });
  });
});
