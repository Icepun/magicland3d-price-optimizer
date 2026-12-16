import { promises as fs } from "node:fs";
import path from "node:path";

// Üst düzey anahtarları ve tablo satırlarını sırayla kodla. Tek bir dev JSON metni
// ve onun UTF-8 kopyasını bellekte tutma. Her disk yazımı diğer işlere sıra verir.
export async function* backupJsonChunks(payload: Record<string, unknown>): AsyncGenerator<string> {
  let buffer = "{";
  let comma = "";
  for (const [key, value] of Object.entries(payload)) {
    const prefix = comma + JSON.stringify(key) + ":";
    const pages = Array.isArray(value) ? [value]
      : value && typeof value === "object" && Symbol.asyncIterator in value
        ? value as AsyncIterable<unknown[]> : null;
    if (pages) {
      buffer += prefix + "[";
      let separator = "";
      for await (const page of pages) {
        for (const row of page) {
          buffer += separator + (JSON.stringify(row) ?? "null");
          separator = ",";
          if (buffer.length >= 128 * 1024) {
            yield buffer;
            buffer = "";
          }
        }
      }
      buffer += "]";
    } else {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) continue;
      buffer += prefix + encoded;
    }
    comma = ",";
  }
  yield buffer + "}";
}

/** Aynı dakikadaki dosyalar ayrı kalır. Geçici dosyayı yalnız açan işlem kaldırabilir. */
export async function writeBackupFile(
  dir: string,
  base: string,
  payload: Record<string, unknown>,
  check: () => void,
): Promise<{ name: string; size: number }> {
  for (let i = 0; i < 1000; i++) {
    check();
    const name = i === 0 ? base : base.replace(/\.json$/, `-${String(i).padStart(3, "0")}.json`);
    const target = path.join(dir, name);
    const temp = path.join(dir, `.${name}.tmp`);
    const file = await fs.open(temp, "wx", 0o600).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "EEXIST") return null;
      throw e;
    });
    if (!file) continue;
    let committed = false;
    let size = 0;
    try {
      try {
        // Aynı adı kullanan başka bir iş temp dosyasını bırakmış olabilir.
        const exists = await fs.lstat(target).catch((e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (exists) continue;
        for await (const chunk of backupJsonChunks(payload)) {
          check();
          await file.writeFile(chunk, "utf8");
          size += Buffer.byteLength(chunk);
        }
        await file.sync();
        if ((await file.stat()).size !== size) throw new Error("Yedek dosyası eksik yazıldı.");
      } finally {
        await file.close();
      }
      check();
      await fs.rename(temp, target);
      committed = true;
      return { name, size };
    } finally {
      if (!committed) await fs.unlink(temp).catch(() => {});
    }
  }
  throw new Error("Yedek dosyası için boş ad bulunamadı.");
}
