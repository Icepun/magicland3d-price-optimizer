import { execute, query, writeBatch } from "@/lib/turso";
import { PREP_READ_SQL, prepReadSince, prepStatements } from "@core/prep-writer";

/**
 * Paketleme "hazırlandı" işaretleri — masaüstüyle ORTAK (şema v46, `PrepDone`).
 *
 * Kullanıcı kararı: masaüstünde başlayıp telefonda bitirebilmek. Eskiden bu işaretler
 * masaüstünde tarayıcının oturum deposundaydı; yani yalnız o cihazda, yalnız o oturumda
 * yaşıyordu. Artık iki cihaz aynı satırları görüyor.
 *
 * Sipariş, platform ve adet değiştiğinde eski işaret yeni kaleme taşınmaz.
 */

/** Eski kurulumda eksik tabloyu ilk erişimde oluştur. Bağlantı hatasında yazmayı tekrarlama. */
async function withPrepTable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error) || !/no such table:\s*(?:main\.)?PrepDone\b/i.test(error.message)) throw error;
    await execute(`CREATE TABLE IF NOT EXISTS "PrepDone" (
      "key" TEXT NOT NULL PRIMARY KEY,
      "doneAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    return run();
  }
}

export async function getPrepDone(): Promise<string[]> {
  const rows = await withPrepTable(() => query<{ key: string }>(PREP_READ_SQL, [prepReadSince()]));
  return rows.map((r) => r.key);
}

export async function setPrepDone(keys: string[], done: boolean): Promise<void> {
  const stmts = prepStatements(keys, done);
  if (!stmts.length) return;
  await withPrepTable(async () => {
    if (stmts.length === 1) await execute(stmts[0].sql, stmts[0].args);
    else await writeBatch(stmts);
  });
}
