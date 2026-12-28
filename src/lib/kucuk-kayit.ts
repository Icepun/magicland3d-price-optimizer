import fs from "node:fs";
import path from "node:path";
import { getUserDataDir } from "@/lib/storage";

/**
 * Bu BİLGİSAYARA ait küçük durum dosyası (userData altında JSON sözlük). Veritabanında durmaz: iki
 * bilgisayar aynı yazıcıları görüyor, her biri yalnız kendi başlattığı işi sürdürmeli.
 * Okunamayan/yazılamayan dosya hiçbir işi durdurmaz.
 */
export interface KucukKayit<T> { oku(): Record<string, T>; yaz(v: Record<string, T>): void }

export function kucukKayit<T>(ad: string): KucukKayit<T> {
  const yol = () => path.join(process.env.MLHUB_KAYIT_DIR || getUserDataDir(), ad);
  return {
    oku() {
      try {
        const j = JSON.parse(fs.readFileSync(yol(), "utf8")) as unknown;
        return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, T>) : {};
      } catch {
        return {};
      }
    },
    yaz(v) {
      try {
        if (Object.keys(v).length === 0) fs.rmSync(yol(), { force: true });
        else fs.writeFileSync(yol(), JSON.stringify(v));
      } catch { /* bir sonraki yazmada yeniden denenir */ }
    },
  };
}
