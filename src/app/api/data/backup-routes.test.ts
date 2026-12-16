import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import packageJson from "../../../../package.json";
import {
  calculateManualOrder,
  type ManualOrderCalculationInput,
} from "@/core/manual-order";
import { tlToKurus } from "@/lib/monthly-finance";

const tempDir = mkdtempSync(path.join(tmpdir(), "magicland-backup-test-"));
process.env.DATABASE_URL = `file:${path.join(tempDir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let importBackup: typeof import("./import/route").POST;
let exportBackup: typeof import("./export/route").GET;
let consumeSpool: typeof import("../spools/[id]/consume/route").POST;
let db: typeof import("@/lib/prisma").prisma;
// Yedek modülü prisma'yı içe aktarır → üstteki geçici DATABASE_URL'den ÖNCE yüklenmemeli (dinamik).
let BACKUP_FORMAT_VERSION: number;
let YEDEK_ESKI_UYARISI: string;

async function postBackup(payload: unknown) {
  const request = new Request("http://localhost/api/data/import", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }) as NextRequest;
  return importBackup(request);
}

type StreamEvent = {
  stage: string;
  label?: string;
  done?: number;
  total?: number;
  pct?: number;
  message?: string;
  stats?: Record<string, number>;
  warnings?: string[];
};

/** NDJSON ilerleme akışını satır satır okur (print-flow'daki runPrintStream ile aynı desen). */
async function postBackupStream(payload: unknown): Promise<StreamEvent[]> {
  const request = new Request("http://localhost/api/data/import?stream=1", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }) as NextRequest;
  const response = await importBackup(request);
  expect(response.status).toBe(200);
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as StreamEvent);
}

beforeAll(async () => {
  ({ POST: importBackup } = await import("./import/route"));
  ({ GET: exportBackup } = await import("./export/route"));
  ({ POST: consumeSpool } = await import("../spools/[id]/consume/route"));
  ({ prisma: db } = await import("@/lib/prisma"));
  ({ BACKUP_FORMAT_VERSION, YEDEK_ESKI_UYARISI } = await import("@/lib/backup-payload"));
});

afterAll(async () => {
  await db?.$disconnect();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("portable backup routes", () => {
  it("aynı dosyaya geri yüklemede eski ham siparişleri ve süren raporu geçersiz kılar", async () => {
    const orders = await import("@/lib/orders-cache");
    const { swr } = await import("@/lib/route-cache");
    orders.hamCekimYaz([{ id: "önceki" }]);
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const report = swr("finance-monthly:restore-test", 60_000, async () => {
      await wait;
      return 100;
    });
    const oldOrders = orders.computeOrdersShared(async () => {
      await wait;
      return { orders: ["önceki"] };
    });
    const response = await postBackup({
      version: 2,
      products: [{ id: "restore-test", barcode: "restore-test", name: "Örnek", categoryName: "Test", currentSalePrice: 1 }],
    });
    finish();
    const results = await Promise.allSettled([report, oldOrders]);
    expect(response.status).toBe(200);
    expect(orders.hamCekimAl(60_000)).toBeNull();
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(orders.getOrdersCache()).toBeNull();
  });

  it("ürün ID eşleşmesini tüm ilişkilere taşır ve genişletilmiş veriyi round-trip eder", async () => {
    const initial = await postBackup({
      version: 2,
      products: [
        {
          id: "target-product",
          barcode: "same-barcode",
          sku: "old",
          name: "Eski ürün",
          categoryName: "Dekor",
          currentSalePrice: 100,
        },
      ],
    });
    expect(initial.status).toBe(200);

    // Mobil v1 satırları `kind` yazmaz. Backend parser'ı mode/productId üzerinden
    // okuyabilmeli ve versioned hesap zarfını aynen round-trip etmelidir.
    const manualDraft: ManualOrderCalculationInput = {
      saleTotal: 600,
      vatRate: 20,
      mode: "freeform",
      items: [
        {
          id: "manual-line-1",
          productId: null,
          name: "Özel baskı",
          imageUrl: null,
          quantity: 1,
          costKnown: true,
          productionCost: 0,
          packagingCost: 0,
          filamentCost: 0,
          packagingComponents: null,
          manualUnitCost: 120,
          manualCostHasVatInvoice: true,
        },
      ],
      includeProductCost: true,
      includePackaging: false,
      commission: { amount: 0, hasVatInvoice: false },
      cargo: { amount: 30, hasVatInvoice: false },
      expenseRules: [],
      customExpenses: [],
    };
    const manualBreakdown = calculateManualOrder(manualDraft);
    const manualItemsJson = JSON.stringify({
      version: 1,
      items: manualDraft.items,
    });
    const manualBreakdownJson = JSON.stringify({
      version: 1,
      draft: manualDraft,
      breakdown: manualBreakdown,
    });

    const response = await postBackup({
      version: 2,
      variantGroups: [{ id: "vg-1", name: "Varyantlar", shareModels: true }],
      filamentTypes: [{ id: "filament-1", name: "PLA", costPerGram: 0.5 }],
      // ⚠️ BİLEREK BURADA: maliyet şablonu özelliği kaldırıldı (arayüzü hiç yoktu, motor
      // okumuyordu). ESKİ yedekler bu alanı ve `productCosts[].templateId`'yi taşıyor —
      // yükleme HATA VERMEMELİ, veri de sessizce canlanmamalı. Bu satırı silmeyin: eski bir
      // yedeğin hâlâ açılabildiğinin tek koruması budur.
      costTemplates: [{ id: "template-1", name: "Standart" }],
      products: [
        {
          id: "source-product",
          barcode: "same-barcode",
          sku: "new",
          name: "Yeni ürün",
          alias: "takma ad",
          categoryName: "İç Mekan",
          currentSalePrice: 250,
          imageManual: true,
          madeToOrder: true,
          variantGroupId: "vg-1",
          variantLabel: "Kırmızı",
        },
      ],
      productCosts: [
        {
          id: "cost-1",
          productId: "source-product",
          costMode: "detailed",
          templateId: "template-1",
          filamentTypeId: "filament-1",
          filamentWeight: 42,
        },
      ],
      listings: [
        {
          id: "listing-1",
          productId: "source-product",
          platform: "shopify",
          salePrice: 250,
          barcode: "shop-barcode",
        },
      ],
      priceHistory: [
        {
          id: "history-1",
          productId: "source-product",
          oldPrice: 200,
          newPrice: 250,
          changeSource: "test",
          changedAt: "2026-07-22T10:00:00.000Z",
        },
      ],
      filamentSpools: [{ id: "spool-1", name: "Siyah PLA", remainingGrams: 700 }],
      filamentUsages: [
        {
          id: "usage-1",
          spoolId: "spool-1",
          productId: "source-product",
          grams: 42,
        },
      ],
      printerConfigs: [
        {
          id: "printer-1",
          name: "Yazıcı",
          brand: "elegoo",
          host: "192.0.2.1",
        },
      ],
      printFileProducts: [
        {
          id: "mapping-1",
          printerConfigId: "printer-1",
          filename: "model.gcode",
          productId: "source-product",
        },
      ],
      productModelFiles: [
        {
          id: "model-r2",
          productId: "source-product",
          printerConfigId: "printer-1",
          originalName: "remote.3mf",
          storedPath: "/must/not/be/imported",
          r2Key: "models/remote.3mf",
          fileType: "3mf",
        },
        {
          id: "model-local",
          productId: "source-product",
          printerConfigId: "printer-1",
          originalName: "local.3mf",
          storedPath: "/local/file.3mf",
          r2Key: null,
          fileType: "3mf",
        },
        {
          id: "model-custom-r2",
          productId: "__custom__",
          printerConfigId: "printer-1",
          originalName: "custom-order.3mf",
          storedPath: "",
          r2Key: "models/custom-order.3mf",
          fileType: "3mf",
        },
      ],
      actualExpenses: [
        {
          id: "expense-1",
          name: "Muhasebe ödemesi",
          category: "Ofis",
          amountKurus: 12_345,
          paidAt: "2026-07-10T09:00:00.000Z",
        },
      ],
      orderFinanceSnapshots: [
        {
          id: "finance-1",
          platform: "shopify",
          externalOrderId: "sh-1003",
          orderNumber: "#1003",
          orderedAt: "2026-07-08T10:00:00.000Z",
          revenueKurus: 34_498,
          profitKurus: 7_333,
          profitPartial: true,
          statusKind: "processing",
          currency: "TRY",
          calculationVersion: 2,
          profitSource: "platform",
          estimatedCommissionKurus: 7_000,
          actualCommissionKurus: 6_500,
        },
      ],
      platformOrderFinancials: [
        {
          id: "pof-1",
          platform: "trendyol",
          externalOrderId: "ty-77",
          orderNumber: "1003",
          grossRevenueKurus: 34_498,
          commissionKurus: 6_500,
          sellerRevenueKurus: 27_998,
          transactionCount: 2,
          sourceUpdatedAt: "2026-07-10T10:00:00.000Z",
          syncedAt: "2026-07-10T11:00:00.000Z",
        },
      ],
      manualOrders: [
        {
          id: "manual-order-1",
          orderNumber: "M-TEST-1",
          mode: "freeform",
          orderedAt: "2026-07-09T10:00:00.000Z",
          statusKind: "processing",
          customerName: "Manuel müşteri",
          currency: "TRY",
          revenueKurus: tlToKurus(manualBreakdown.grossRevenue),
          netRevenueKurus: tlToKurus(manualBreakdown.netRevenue),
          totalCostKurus: tlToKurus(manualBreakdown.totalCost),
          inputVatCreditKurus: tlToKurus(manualBreakdown.inputVatCredit),
          profitKurus:
            manualBreakdown.netProfit == null
              ? null
              : tlToKurus(manualBreakdown.netProfit),
          profitPartial: manualBreakdown.profitPartial,
          itemsJson: manualItemsJson,
          breakdownJson: manualBreakdownJson,
          calculationVersion: 1,
          note: "Mobil uyum testi",
        },
      ],
    });

    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.complete).toBe(false);
    expect(result.stats.productModelFiles).toBe(2);
    expect(result.stats.productModelFilesSkipped).toBe(1);
    expect(result.stats.actualExpenses).toBe(1);
    expect(result.stats.orderFinanceSnapshots).toBe(1);
    expect(result.stats.platformOrderFinancials).toBe(1);
    expect(result.stats.manualOrders).toBe(1);
    // Biçim 2 yedek: "eski sürüm" satırı + yerel model dosyası uyarısı.
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toBe(YEDEK_ESKI_UYARISI);

    const product = await db.product.findUniqueOrThrow({
      where: { barcode: "same-barcode" },
      include: { cost: true, listings: true, priceHistory: true },
    });
    expect(product.id).toBe("target-product");
    expect(product).toMatchObject({
      alias: "takma ad",
      imageManual: true,
      madeToOrder: true,
      variantGroupId: "vg-1",
      variantLabel: "Kırmızı",
    });
    expect(product.cost?.productId).toBe("target-product");
    expect(product.listings[0]).toMatchObject({
      productId: "target-product",
      barcode: "shop-barcode",
    });
    expect(product.priceHistory[0].productId).toBe("target-product");
    expect(await db.filamentUsage.findUniqueOrThrow({ where: { id: "usage-1" } })).toMatchObject({
      productId: "target-product",
    });
    expect(
      await db.printFileProduct.findUniqueOrThrow({ where: { id: "mapping-1" } })
    ).toMatchObject({ productId: "target-product" });
    expect(await db.productModelFile.findUniqueOrThrow({ where: { id: "model-r2" } })).toMatchObject(
      { productId: "target-product", storedPath: "", r2Key: "models/remote.3mf" }
    );
    expect(await db.productModelFile.findUnique({ where: { id: "model-local" } })).toBeNull();
    expect(
      await db.productModelFile.findUniqueOrThrow({ where: { id: "model-custom-r2" } })
    ).toMatchObject({
      productId: "__custom__",
      storedPath: "",
      r2Key: "models/custom-order.3mf",
    });
    expect(
      await db.manualOrder.findUniqueOrThrow({ where: { id: "manual-order-1" } })
    ).toMatchObject({
      orderNumber: "M-TEST-1",
      revenueKurus: 60_000,
      profitPartial: false,
      itemsJson: manualItemsJson,
      breakdownJson: manualBreakdownJson,
    });
    expect(
      await db.platformOrderFinancial.findUniqueOrThrow({
        where: { id: "pof-1" },
      })
    ).toMatchObject({
      externalOrderId: "ty-77",
      commissionKurus: 6_500,
      transactionCount: 2,
    });
    await db.orderFinanceSnapshot.create({
      data: {
        id: "legacy-manual-snapshot",
        platform: "manual",
        externalOrderId: "manual-order-1",
        orderNumber: "M-TEST-1",
        orderedAt: new Date("2026-07-09T10:00:00.000Z"),
        revenueKurus: 60_000,
        profitKurus:
          manualBreakdown.netProfit == null
            ? null
            : tlToKurus(manualBreakdown.netProfit),
        profitPartial: false,
        statusKind: "processing",
        currency: "TRY",
      },
    });

    const exported = await exportBackup();
    expect(exported.status).toBe(200);
    const backup = await exported.json();
    expect(backup.version).toBe(BACKUP_FORMAT_VERSION);
    expect(backup.appVersion).toBe(packageJson.version);
    expect(backup.priceHistory).toHaveLength(1);
    expect(backup.filamentSpools).toHaveLength(1);
    expect(backup.filamentUsages).toHaveLength(1);
    expect(backup.printerConfigs).toHaveLength(1);
    expect(backup.printFileProducts).toHaveLength(1);
    expect(backup.actualExpenses).toEqual([
      expect.objectContaining({ id: "expense-1", amountKurus: 12_345 }),
    ]);
    expect(backup.orderFinanceSnapshots).toEqual([
      expect.objectContaining({
        externalOrderId: "sh-1003",
        revenueKurus: 34_498,
        profitKurus: 7_333,
        profitSource: "platform",
        estimatedCommissionKurus: 7_000,
        actualCommissionKurus: 6_500,
      }),
    ]);
    expect(backup.platformOrderFinancials).toEqual([
      expect.objectContaining({
        id: "pof-1",
        externalOrderId: "ty-77",
        commissionKurus: 6_500,
      }),
    ]);
    expect(
      backup.orderFinanceSnapshots.find(
        (snapshot: { platform: string }) => snapshot.platform === "manual"
      )
    ).toBeUndefined();
    expect(backup.manualOrders).toEqual([
      expect.objectContaining({
        id: "manual-order-1",
        orderNumber: "M-TEST-1",
        revenueKurus: 60_000,
        itemsJson: manualItemsJson,
        breakdownJson: manualBreakdownJson,
      }),
    ]);
    expect(
      backup.productModelFiles.find((file: { id: string }) => file.id === "model-r2")
    ).toMatchObject({
      storedPath: "",
      storageKind: "r2-reference",
      fileBytesIncluded: false,
    });
    expect(
      backup.productModelFiles.find((file: { id: string }) => file.id === "model-custom-r2")
    ).toMatchObject({
      productId: "__custom__",
      storedPath: "",
      storageKind: "r2-reference",
      fileBytesIncluded: false,
    });
    expect(backup.metadata.localModelFileBytesIncluded).toBe(false);
  });

  it("ürünü silinmiş satırları atlar ama yedeğin geri kalanını geri yükler", async () => {
    const response = await postBackup({
      version: 2,
      products: [
        {
          id: "survives-import",
          barcode: "orphan-neighbour",
          currentSalePrice: 100,
        },
      ],
      listings: [
        {
          id: "bad-listing",
          productId: "missing-product",
          platform: "shopify",
          salePrice: 100,
        },
      ],
      productCosts: [
        { id: "bad-cost", productId: "missing-product", manualCost: 10 },
      ],
      priceHistory: [
        {
          id: "bad-history",
          productId: "missing-product",
          oldPrice: 10,
          newPrice: 20,
          changeSource: "test",
          changedAt: "2026-07-22T10:00:00.000Z",
        },
      ],
      filamentUsages: [
        { id: "bad-usage", spoolId: "missing-spool", grams: 5 },
      ],
      productModelFiles: [
        {
          id: "bad-model",
          productId: "missing-product",
          printerConfigId: "missing-printer",
          originalName: "orphan.3mf",
          r2Key: "models/orphan.3mf",
          fileType: "3mf",
        },
      ],
    });

    expect(response.status).toBe(200);
    const result = await response.json();
    // Yedeğin sağlam kısmı yazıldı; yetim satırlar sessizce değil, SAYILARAK atlandı.
    expect(result.stats.products).toBe(1);
    expect(result.stats.skipped).toBe(5);
    expect(result.warnings.some((w: string) => w.includes("5 kayıt atlandı"))).toBe(true);
    expect(
      await db.product.findUniqueOrThrow({ where: { barcode: "orphan-neighbour" } })
    ).toMatchObject({ id: "survives-import" });
    expect(await db.listing.findUnique({ where: { id: "bad-listing" } })).toBeNull();
    expect(await db.productCost.findUnique({ where: { id: "bad-cost" } })).toBeNull();
    expect(await db.priceHistory.findUnique({ where: { id: "bad-history" } })).toBeNull();
    expect(await db.filamentUsage.findUnique({ where: { id: "bad-usage" } })).toBeNull();
    expect(await db.productModelFile.findUnique({ where: { id: "bad-model" } })).toBeNull();
  });

  it("aynı yedeği ikinci kez almak satırları kopyalamaz", async () => {
    const payload = {
      version: 3,
      products: [
        {
          id: "idempotent-product",
          barcode: "idempotent-barcode",
          name: "Tekrar",
          currentSalePrice: 150,
        },
      ],
      listings: [
        {
          id: "idempotent-listing",
          productId: "idempotent-product",
          platform: "trendyol",
          salePrice: 150,
        },
      ],
      priceHistory: [
        {
          id: "idempotent-history",
          productId: "idempotent-product",
          oldPrice: 100,
          newPrice: 150,
          changeSource: "test",
          changedAt: "2026-07-22T10:00:00.000Z",
        },
      ],
    };

    expect((await postBackup(payload)).status).toBe(200);
    const second = await postBackup(payload);
    expect(second.status).toBe(200);
    expect((await second.json()).stats.skipped).toBe(0);

    expect(await db.product.count({ where: { barcode: "idempotent-barcode" } })).toBe(1);
    expect(
      await db.listing.count({ where: { platform: "trendyol", barcode: null } })
    ).toBeGreaterThanOrEqual(1);
    expect(await db.priceHistory.count({ where: { id: "idempotent-history" } })).toBe(1);
  });

  /**
   * Geri yükleme ifadeleri DOĞAL anahtarı hedefliyor ama satır kendi id'sini de taşıyor
   * (ör. ProductCost → çakışma hedefi productId, birincil anahtar id). Yedekteki bir kayıt,
   * veritabanında BAŞKA bir ürüne bağlı aynı id ile duruyorsa çakışma birincil anahtarda olur.
   * Sıralı yedek yol veri kaybını zaten önlüyordu; hedefsiz cümle o dilimin geri alınıp
   * satır satır yeniden yazılmasını önler (uzak modda dakikalarca fark eder).
   */
  it("id'si başka satırda kullanılan kaydı atlar ama yedeğin geri kalanını yazar", async () => {
    // Hazırlık: "pk-cost" id'si ZATEN başka bir ürüne ait.
    expect(
      (
        await postBackup({
          version: 3,
          products: [{ id: "pk-onceki", barcode: "pk-onceki-barkod", currentSalePrice: 10 }],
          productCosts: [{ id: "pk-cost", productId: "pk-onceki", manualCost: 11 }],
        })
      ).status
    ).toBe(200);

    const response = await postBackup({
      version: 3,
      products: [
        { id: "pk-yeni", barcode: "pk-yeni-barkod", currentSalePrice: 20 },
        { id: "pk-komsu", barcode: "pk-komsu-barkod", currentSalePrice: 30 },
      ],
      // Aynı id, FARKLI ürün → birincil anahtar çakışması.
      productCosts: [{ id: "pk-cost", productId: "pk-yeni", manualCost: 99 }],
    });

    expect(response.status).toBe(200);
    // Sağlam satırlar yazıldı — çakışan kayıt dilimi düşürmedi.
    expect(
      await db.product.findUniqueOrThrow({ where: { barcode: "pk-komsu-barkod" } })
    ).toMatchObject({ id: "pk-komsu" });
    // Çakışan kayıt eski sahibinde kaldı, ezilmedi.
    expect(await db.productCost.findUniqueOrThrow({ where: { id: "pk-cost" } })).toMatchObject({
      productId: "pk-onceki",
    });
  });

  it("çok satırlı yedeği gruplar hâlinde yazar ve ilerlemeyi aşama aşama bildirir", async () => {
    const products = Array.from({ length: 620 }, (_, index) => ({
      id: `bulk-${index}`,
      barcode: `bulk-barcode-${index}`,
      name: `Toplu ürün ${index}`,
      currentSalePrice: 10 + index,
    }));

    const events = await postBackupStream({ version: 3, products });

    const steps = events.filter((event) => event.stage === "step");
    const finished = events.find((event) => event.stage === "done");
    expect(steps.length).toBeGreaterThan(1);
    // 500'lük gruplar → tek seferde değil, en az iki ara ilerleme raporlanmalı.
    expect(steps.filter((step) => step.label === "Ürünler").length).toBeGreaterThanOrEqual(3);
    expect(steps.every((step) => (step.pct ?? -1) >= 0 && (step.pct ?? 101) <= 100)).toBe(true);
    expect(steps[steps.length - 1]).toMatchObject({ done: 620, total: 620, pct: 100 });
    expect(finished?.stats?.products).toBe(620);
    expect(finished?.stats?.skipped).toBe(0);
    expect(await db.product.count({ where: { id: { startsWith: "bulk-" } } })).toBe(620);
  });

  it("yerel grup geri alınırsa sağlam satırları yükler ve yazma hatasını ayrı bildirir", async () => {
    await db.$executeRawUnsafe(`CREATE TRIGGER reject_backup_fixture BEFORE INSERT ON Product
      WHEN NEW.id = 'reject-import' BEGIN SELECT RAISE(ABORT, 'constraint failed: fixture-private'); END`);
    try {
      const products = ["valid-before", "reject-import", "valid-after"].map(id => ({
        id, barcode: id, name: id, currentSalePrice: 12,
      }));
      const result = await (await postBackup({ version: BACKUP_FORMAT_VERSION, products })).json();
      expect(result.stats).toMatchObject({ products: 2, skipped: 1 });
      expect(result.warnings.join(" ")).toContain("1 kayıt yazılamadı");
      expect(result.warnings.join(" ")).not.toMatch(/makara|fixture-private/);
      expect(await db.product.count({ where: { id: { in: products.map(p => p.id) } } })).toBe(2);
      expect(await db.product.findUnique({ where: { id: "reject-import" } })).toBeNull();
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER reject_backup_fixture");
    }
  });

  it("bozuk yedekte akış açmadan anlaşılır hata döner", async () => {
    const request = new Request("http://localhost/api/data/import?stream=1", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: 3, products: [{ id: "", barcode: "" }] }),
    }) as NextRequest;
    const response = await importBackup(request);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Yedek biçimi geçersiz");
  });

  it("tahrif edilmiş manuel sipariş hesabını içeri almadan önce reddeder", async () => {
    const before = await db.product.count();
    const draft: ManualOrderCalculationInput = {
      saleTotal: 120,
      vatRate: 20,
      mode: "freeform",
      items: [
        {
          id: "tampered-line",
          productId: null,
          name: "Serbest kalem",
          imageUrl: null,
          quantity: 1,
          costKnown: true,
          productionCost: 0,
          packagingCost: 0,
          filamentCost: 0,
          manualUnitCost: 20,
        },
      ],
      includeProductCost: true,
      includePackaging: false,
      commission: { amount: 0, hasVatInvoice: false },
      cargo: { amount: 0, hasVatInvoice: false },
      expenseRules: [],
      customExpenses: [],
    };
    const breakdown = calculateManualOrder(draft);
    const response = await postBackup({
      version: 2,
      products: [
        {
          id: "must-not-import",
          barcode: "manual-rollback",
          currentSalePrice: 100,
        },
      ],
      manualOrders: [
        {
          id: "tampered-order",
          orderNumber: "M-TAMPERED",
          mode: "freeform",
          orderedAt: "2026-07-09T10:00:00.000Z",
          statusKind: "processing",
          currency: "TRY",
          revenueKurus: 12_001,
          netRevenueKurus: tlToKurus(breakdown.netRevenue),
          totalCostKurus: tlToKurus(breakdown.totalCost),
          inputVatCreditKurus: tlToKurus(breakdown.inputVatCredit),
          profitKurus:
            breakdown.netProfit == null ? null : tlToKurus(breakdown.netProfit),
          profitPartial: breakdown.profitPartial,
          itemsJson: JSON.stringify({ version: 1, items: draft.items }),
          breakdownJson: JSON.stringify({ version: 1, draft, breakdown }),
          calculationVersion: 1,
        },
      ],
    });

    expect(response.status).toBe(400);
    expect(await db.product.count()).toBe(before);
    expect(
      await db.product.findUnique({ where: { barcode: "manual-rollback" } })
    ).toBeNull();
    expect(
      await db.manualOrder.findUnique({ where: { id: "tampered-order" } })
    ).toBeNull();
  });

  it("eşzamanlı makara tüketimlerini lost-update olmadan atomik uygular", async () => {
    await db.filamentSpool.create({
      data: { id: "concurrent-spool", name: "Concurrency", remainingGrams: 100 },
    });
    const consume = () =>
      consumeSpool(
        new Request("http://localhost/api/spools/concurrent-spool/consume", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ grams: 60 }),
        }) as NextRequest,
        { params: Promise.resolve({ id: "concurrent-spool" }) }
      );

    const responses = await Promise.all([consume(), consume()]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(
      await db.filamentSpool.findUniqueOrThrow({ where: { id: "concurrent-spool" } })
    ).toMatchObject({ remainingGrams: 0 });
    expect(await db.filamentUsage.count({ where: { spoolId: "concurrent-spool" } })).toBe(2);
  });
});
