import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Windows Actions üzerinde eşzamanlı SQLite şema kurulumları 30 saniyeyi
// aşabiliyor. Erken sonlandırma, açık dosyaların temizliğini de engelliyor.
// Sınır TEK YERDE: dosyada elle yazılan kısa süre bunu eziyordu ve yayını düşürdü (v0.19.333, 24 Ara 2026).
const testLimit = 120_000;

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
    setupFiles: ["./vitest.setup.ts"],
    hookTimeout: testLimit,
    testTimeout: testLimit,
  },
});
