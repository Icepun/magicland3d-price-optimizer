import { execute, query } from "@/lib/turso";

let cargoVatSchemaPromise: Promise<void> | null = null;
let financeSchemaPromise: Promise<void> | null = null;
let manualOrderSchemaPromise: Promise<void> | null = null;

/**
 * OrderFinanceSnapshot'ın gerçek-komisyon kolonları. Tablo eski bir sürümde bu kolonlar olmadan
 * oluşturulmuş olabilir (mobilin kendi CREATE'i ya da eski masaüstü şeması) → tek tek ekle.
 * ⚠️ CREATE TABLE ifadesindeki kolon listesi bunları içerse bile bu adım GEREKLİ: CREATE yalnız
 * tablo hiç yoksa çalışır, mevcut tabloya kolon eklemez (Faz 1'de masaüstünde de bu tuzağa düştük).
 */
async function ensureSnapshotCommissionColumns(): Promise<void> {
  const wanted: [string, string][] = [
    ["profitSource", `TEXT NOT NULL DEFAULT 'calculated'`],
    ["estimatedCommissionKurus", "INTEGER"],
    ["actualCommissionKurus", "INTEGER"],
    // Masaüstündeki mevcut finans alanları. Telefonda açılan eski veritabanlarında eksik olabilir.
    ["cargoContext", "TEXT"],
    ["cargoKurus", "INTEGER"],
    ["actualFeesKurus", "INTEGER"],
    ["inputVatCreditKurus", "INTEGER"],
    ["outputVatKurus", "INTEGER"],
    ["returnLossKurus", "INTEGER"],
    ["returnLossVatKurus", "INTEGER"],
  ];
  const columns = await query<{ name: string }>(
    `PRAGMA table_info("OrderFinanceSnapshot")`
  );
  const have = new Set(columns.map((c) => c.name));
  for (const [name, definition] of wanted) {
    if (have.has(name)) continue;
    try {
      await execute(
        `ALTER TABLE "OrderFinanceSnapshot" ADD COLUMN "${name}" ${definition}`
      );
    } catch (error) {
      // İki cihaz aynı anda güncellerse ikinci ALTER "duplicate column" dönebilir.
      const refreshed = await query<{ name: string }>(
        `PRAGMA table_info("OrderFinanceSnapshot")`
      );
      if (!refreshed.some((c) => c.name === name)) throw error;
    }
  }
}

/**
 * `OrderItemSnapshot`'ın sonradan eklenen kolonları — masaüstü şeması v56 (`commissionRate`:
 * siparişte kesilen komisyon oranı) ve v57 (`vatRate`: satırın satış KDV oranı, `dispatchDays`:
 * kargoya verme süresi). Telefon masaüstünden ÖNCE güncellenirse kolonlar henüz yoktur ve kalem
 * yazımı "no such column" ile tümden düşerdi. Tabloyu masaüstü kurar; tablo hiç yoksa burada bir
 * şey yapılmaz.
 */
async function ensureItemCommissionColumn(): Promise<void> {
  const wanted: [string, string][] = [
    ["commissionRate", "REAL"],
    ["vatRate", "REAL"],
    ["dispatchDays", "INTEGER"],
  ];
  const columns = await query<{ name: string }>(`PRAGMA table_info("OrderItemSnapshot")`);
  if (columns.length === 0) return;
  const have = new Set(columns.map((c) => c.name));
  for (const [name, definition] of wanted) {
    if (have.has(name)) continue;
    try {
      await execute(`ALTER TABLE "OrderItemSnapshot" ADD COLUMN "${name}" ${definition}`);
    } catch (error) {
      // İki cihaz aynı anda güncellerse ikinci ALTER "duplicate column" dönebilir.
      const refreshed = await query<{ name: string }>(`PRAGMA table_info("OrderItemSnapshot")`);
      if (!refreshed.some((c) => c.name === name)) throw error;
    }
  }
}

/**
 * Mobil uygulama masaüstü açılmadan önce güncellenebilir. Bu yüzden kargo KDV kolonunu
 * ilk kargo sorgusundan önce Turso'da da güvenle hazırlarız.
 */
export function ensureCargoVatSchema(): Promise<void> {
  if (!cargoVatSchemaPromise) {
    cargoVatSchemaPromise = (async () => {
      const columns = await query<{ name: string }>(`PRAGMA table_info("CargoRule")`);
      if (columns.length === 0) {
        throw new Error("CargoRule tablosu bulunamadı.");
      }
      if (columns.some((column) => column.name === "vatIncluded")) return;

      try {
        await execute(
          `ALTER TABLE "CargoRule"
             ADD COLUMN "vatIncluded" INTEGER NOT NULL DEFAULT 1`
        );
      } catch (error) {
        // İki cihaz aynı anda güncellerse ikinci ALTER "duplicate column" dönebilir.
        const refreshed = await query<{ name: string }>(`PRAGMA table_info("CargoRule")`);
        if (!refreshed.some((column) => column.name === "vatIncluded")) throw error;
      }

      await execute(
        `UPDATE "CargoRule"
            SET "vatIncluded" = 0
          WHERE UPPER(COALESCE("cargoProvider", '')) LIKE '%TEX%'
             OR UPPER("name") LIKE '%TEX%'`
      );
    })().catch((error) => {
      cargoVatSchemaPromise = null;
      throw error;
    });
  }
  return cargoVatSchemaPromise;
}

let commissionPlatformPromise: Promise<void> | null = null;

/**
 * v64: `CommissionRule.platform` (kural hangi pazaryerinin). Telefon masaüstünden önce
 * güncellenirse kolon henüz yoktur; komisyon sorgusundan önce idempotent olarak eklenir.
 */
export function ensureCommissionPlatformSchema(): Promise<void> {
  if (!commissionPlatformPromise) {
    commissionPlatformPromise = (async () => {
      const columns = await query<{ name: string }>(`PRAGMA table_info("CommissionRule")`);
      if (columns.length === 0 || columns.some((c) => c.name === "platform")) return;
      try {
        await execute(`ALTER TABLE "CommissionRule" ADD COLUMN "platform" TEXT`);
      } catch (error) {
        // İki cihaz aynı anda güncellerse ikinci ALTER "duplicate column" dönebilir.
        const refreshed = await query<{ name: string }>(`PRAGMA table_info("CommissionRule")`);
        if (!refreshed.some((c) => c.name === "platform")) throw error;
      }
    })().catch((error) => {
      commissionPlatformPromise = null;
      throw error;
    });
  }
  return commissionPlatformPromise;
}

/**
 * Finans geçmişi masaüstü açılmadan önce de kullanılabilsin diye gerekli tabloları
 * mobilde idempotent olarak hazırlar. AppSetting.schemaVersion masaüstü migration
 * yöneticisine aittir; burada özellikle değiştirilmez.
 */
export function ensureFinanceSchema(): Promise<void> {
  if (!financeSchemaPromise) {
    financeSchemaPromise = (async () => {
      await execute(
        `CREATE TABLE IF NOT EXISTS "ActualExpense" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "name" TEXT NOT NULL,
          "category" TEXT,
          "amountKurus" INTEGER NOT NULL,
          "paidAt" DATETIME NOT NULL,
          "note" TEXT,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL
        )`
      );
      await execute(
        `CREATE INDEX IF NOT EXISTS "ActualExpense_paidAt_idx"
           ON "ActualExpense"("paidAt")`
      );
      await execute(
        `CREATE TABLE IF NOT EXISTS "OrderFinanceSnapshot" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "platform" TEXT NOT NULL,
          "externalOrderId" TEXT NOT NULL,
          "orderNumber" TEXT NOT NULL,
          "orderedAt" DATETIME NOT NULL,
          "revenueKurus" INTEGER NOT NULL,
          "profitKurus" INTEGER,
          "profitPartial" BOOLEAN NOT NULL DEFAULT 0,
          "statusKind" TEXT NOT NULL,
          "currency" TEXT NOT NULL DEFAULT 'TRY',
          "syncedAt" DATETIME NOT NULL,
          "calculationVersion" INTEGER NOT NULL DEFAULT 1,
          "profitSource" TEXT NOT NULL DEFAULT 'calculated',
          "estimatedCommissionKurus" INTEGER,
          "actualCommissionKurus" INTEGER,
          CONSTRAINT "OrderFinanceSnapshot_platform_externalOrderId_key"
            UNIQUE ("platform", "externalOrderId")
        )`
      );
      // Yukarıdaki CREATE yalnız tablo YOKSA çalışır. Tablo daha eski bir sürümde (bu üç kolon
      // olmadan) oluşturulmuşsa kolonları ayrıca ekle — yoksa snapshot yazımı "no such column"
      // ile patlar. Masaüstündeki runtime-schema ensureColumn'un mobil karşılığı.
      await ensureSnapshotCommissionColumns();
      await ensureItemCommissionColumn();
      await execute(
        `CREATE INDEX IF NOT EXISTS "OrderFinanceSnapshot_orderedAt_idx"
           ON "OrderFinanceSnapshot"("orderedAt")`
      );
      await execute(
        `CREATE INDEX IF NOT EXISTS "OrderFinanceSnapshot_statusKind_orderedAt_idx"
           ON "OrderFinanceSnapshot"("statusKind", "orderedAt")`
      );
    })().catch((error) => {
      financeSchemaPromise = null;
      throw error;
    });
  }
  return financeSchemaPromise;
}

/**
 * Manuel siparişler mobil ve masaüstünde aynı Turso tablosunu kullanır. Kalemler ve hesap
 * dökümü sürümlü JSON olarak tek satırda tutulduğu için telefondaki create/update atomiktir.
 */
export function ensureManualOrderSchema(): Promise<void> {
  if (!manualOrderSchemaPromise) {
    manualOrderSchemaPromise = (async () => {
      await execute(
        `CREATE TABLE IF NOT EXISTS "ManualOrder" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "orderNumber" TEXT NOT NULL,
          "mode" TEXT NOT NULL,
          "orderedAt" DATETIME NOT NULL,
          "statusKind" TEXT NOT NULL,
          "customerName" TEXT,
          "currency" TEXT NOT NULL DEFAULT 'TRY',
          "revenueKurus" INTEGER NOT NULL,
          "netRevenueKurus" INTEGER NOT NULL,
          "totalCostKurus" INTEGER NOT NULL,
          "inputVatCreditKurus" INTEGER NOT NULL,
          "profitKurus" INTEGER,
          "profitPartial" BOOLEAN NOT NULL DEFAULT 0,
          "itemsJson" TEXT NOT NULL,
          "breakdownJson" TEXT NOT NULL,
          "calculationVersion" INTEGER NOT NULL DEFAULT 1,
          "note" TEXT,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL,
          CONSTRAINT "ManualOrder_orderNumber_key" UNIQUE ("orderNumber")
        )`
      );
      await execute(
        `CREATE INDEX IF NOT EXISTS "ManualOrder_orderedAt_idx"
           ON "ManualOrder"("orderedAt")`
      );
      await execute(
        `CREATE INDEX IF NOT EXISTS "ManualOrder_statusKind_orderedAt_idx"
           ON "ManualOrder"("statusKind", "orderedAt")`
      );
    })().catch((error) => {
      manualOrderSchemaPromise = null;
      throw error;
    });
  }
  return manualOrderSchemaPromise;
}
