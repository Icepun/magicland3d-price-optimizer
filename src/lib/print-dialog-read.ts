import { processSingleton } from "@/core/printers/process-singleton";
import { getObjectRange, type R2Config } from "./r2";

/** Birden fazla Next rota paketinde yalnız devam eden okumayı paylaş. Sonucu tutma. */
export function sharedDialogRead<T>(name: string) {
  const pending = processSingleton("dialogRead:" + name, () => new Map<string, Promise<T>>());
  return (key: string, read: () => Promise<T>): Promise<T> => {
    const current = pending.get(key);
    if (current) return current;
    const task = read().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  };
}

const getRange = sharedDialogRead<Buffer>("range");

// İki rota aynı ZIP dizinini veya küçük dosyayı isterse ağdan yalnız bir kez al.
export function dialogRange(
  model: { id: string; sizeBytes: number; contentMd5: string | null },
  key: string, cfg: R2Config, start: number, end: number,
) {
  const id = JSON.stringify([cfg.accountId, cfg.bucket, key, model.id, model.sizeBytes, model.contentMd5, start, end]);
  return getRange(id, async () => {
    const bytes = await getObjectRange(key, cfg, start, end);
    if (bytes.length !== end - start + 1) throw new Error("Eksik dosya");
    return bytes;
  });
}
