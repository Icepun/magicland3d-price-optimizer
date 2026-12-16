import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Prisma ile aynı öncelik sırası. Dosya adları ve gövdeleri bağlantı adresini içermez.
 * Erişim anahtarını yenilemek veritabanını değiştirmez. Göreli dosya adları için çalışma
 * dizinini de ayır. Kimliği belirsiz veya geçici veritabanları diskte kalıcı kayıt kullanmaz.
 */
export function cacheSourceId(): string | null {
  const remote = process.env.TURSO_DATABASE_URL?.trim();
  const url = remote || process.env.DATABASE_URL?.trim();
  if (!url || /^(?:file:)?(?::memory:|$)|[?&]mode=memory(?:&|$)/i.test(url)) return null;
  const replica = remote && process.env.TURSO_DISABLE_EMBEDDED_REPLICA?.trim() !== "1"
    ? process.env.TURSO_REPLICA_PATH?.trim() : null;
  const cwd = url.startsWith("file:") && !path.isAbsolute(url.slice(5)) ? process.cwd() : null;
  return createHash("sha256")
    .update(JSON.stringify([remote ? "turso" : "sqlite", url, cwd, replica ? path.resolve(replica) : null]))
    .digest("hex");
}

/** Eski biçimdeki tek sipariş dosyasını başka bir kaynağa mal etme. */
export function ordersCachePath(source: string | null): string | null {
  const target = process.env.MLHUB_ORDERS_CACHE_FILE?.trim();
  if (!target || !source) return null;
  const parsed = path.parse(target);
  return path.join(parsed.dir, `${parsed.name}.${source}.json`);
}

/** Kesinti veya serileştirme hatası son sağlam dosyayı yarım gövdeyle değiştirmesin. */
export function writeCacheFile(file: string, value: unknown): void {
  const dir = path.dirname(file);
  const temp = path.join(dir, `${randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(value), "utf8");
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch { /* geçici dosya oluşmamış olabilir */ }
  }
}
