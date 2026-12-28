import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";

// Küçük durum dosyaları (lib/kucuk-kayit) testte proje klasörüne yazılmasın.
process.env.MLHUB_KAYIT_DIR ??= path.join(os.tmpdir(), `mlhub-test-${process.pid}`);
fs.mkdirSync(process.env.MLHUB_KAYIT_DIR, { recursive: true });

// Windows Actions'ta disk takılınca `vi.waitFor`un 1 sn'lik varsayılanı doluyor ve sağlam testler yayını
// düşürüyordu (v0.19.336, 28 Ara 2026). Beklenen olay gelince hemen döner; yalnız tavan uzun.
const TAVAN = 45_000;
const asil = vi.waitFor;
vi.waitFor = (fn, opts) => asil(fn, typeof opts === "number" ? Math.max(opts, TAVAN) : { ...opts, timeout: Math.max(opts?.timeout ?? 0, TAVAN) });
