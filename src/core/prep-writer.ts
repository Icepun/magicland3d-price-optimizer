import { nowDbDateSql, toDbDate } from "./sqlite-date";

/** Hazırlık işaretleri masaüstü ve telefonda aynı anahtarla, aynı SQL ile tutulur.
 * Eski ürün işaretinin hangi siparişe ait olduğu bilinmez. Geçmişi silmeden yalnızca
 * son 90 günün sipariş bazlı işaretlerini taşı (sipariş ekranı 30 gün). */
export const PREP_READ_SQL = `SELECT "key" FROM "PrepDone"
  WHERE "key" LIKE 'v2:%' AND "doneAt" >= ?`;

export function prepReadSince() {
  return toDbDate(new Date(Date.now() - 90 * 86_400_000));
}

export function prepStatements(keys: string[], done: boolean) {
  const unique = [...new Set(keys)];
  const values = done ? `(?, ${nowDbDateSql()})` : "";
  const stmts: { sql: string; args: string[] }[] = [];
  for (let i = 0; i < unique.length; i += 400) {
    const args = unique.slice(i, i + 400);
    const sql = done
      ? `INSERT INTO "PrepDone" ("key", "doneAt") VALUES ${args.map(() => values).join(",")}
         ON CONFLICT("key") DO UPDATE SET "doneAt" = excluded."doneAt"`
      : `DELETE FROM "PrepDone" WHERE "key" IN (${args.map(() => "?").join(",")})`;
    stmts.push({ sql, args });
  }
  return stmts;
}

export function patchPrep(current: string[], changes: ReadonlyMap<string, boolean>): string[] {
  const next = new Set(current);
  for (const [key, done] of changes) {
    if (done) next.add(key);
    else next.delete(key);
  }
  return [...next];
}

/** Aynı işareti etkileyen işlemler sırayla gider. Diğer ürünler ağ yanıtını beklemez.
 * Önceki işlem başarısızsa en son doğrulanmış değeri koru. */
export class PrepWriter {
  private tails = new Map<string, Promise<boolean>>();
  private confirmed = new Map<string, boolean>();

  get pending() { return this.tails.size > 0; }

  write(keys: string[], done: boolean, current: ReadonlySet<string>,
    apply: (changes: ReadonlyMap<string, boolean>) => void, save: () => Promise<boolean>): Promise<boolean> {
    if (!keys.length) return Promise.resolve(true);
    const wait = new Set<Promise<boolean>>();
    for (const key of keys) {
      const previous = this.tails.get(key);
      if (previous) wait.add(previous);
      else this.confirmed.set(key, current.has(key));
    }
    const task = Promise.all(wait).then(async () => {
      let ok = false;
      try { ok = await save(); } catch { /* Kesinti de başarısız bir kayıt. */ }
      const rollback = new Map<string, boolean>();
      for (const key of keys) {
        if (ok) this.confirmed.set(key, done);
        if (this.tails.get(key) !== task) continue;
        if (!ok) rollback.set(key, this.confirmed.get(key)!);
        this.tails.delete(key);
        this.confirmed.delete(key);
      }
      if (rollback.size) apply(rollback);
      return ok;
    });
    for (const key of keys) this.tails.set(key, task);
    apply(new Map(keys.map((key) => [key, done])));
    return task;
  }
}
