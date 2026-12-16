import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Windows Actions üzerinde eşzamanlı SQLite şema kurulumları 30 saniyeyi
// aşabiliyor. Erken sonlandırma, açık dosyaların temizliğini de engelliyor.
const testLimit = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" ? 120_000 : 30_000;

export default defineConfig({
  // Kök testleri mobilin saf işlevlerini de yükler. Temiz masaüstü kurulumunda
  // Vite'ın her dosya için ayrı tsconfig araması Expo'yu gerektiriyordu.
  esbuild: { tsconfigRaw: readFileSync(new URL("./tsconfig.json", import.meta.url), "utf8") },
  resolve: {
    alias: {
      "@": path.resolve(fileURLToPath(new URL(".", import.meta.url)), "src"),
      // Mobil modülleri kökten test edebilmek için: mobilin `@core/…` takma adı masaüstündeki
      // `src/core`'un bayt kopyasıdır (check-core doğrular), aynı yere çözülür.
      "@core": path.resolve(fileURLToPath(new URL(".", import.meta.url)), "src/core"),
    },
  },
  test: {
    hookTimeout: testLimit,
    testTimeout: testLimit,
  },
});
