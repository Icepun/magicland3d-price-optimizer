// Electron ile aynı süreçteki Next paketleri ortak sayacı görür. Web sunucusunda hep 0.
const guc = globalThis as { __MLHUB_DB_PAUSED__?: boolean; __MLHUB_POWER_GEN__?: number };

export function gucNesli(): number {
  return guc.__MLHUB_POWER_GEN__ ?? 0;
}

export function turGuncel(nesil: number): boolean {
  return !guc.__MLHUB_DB_PAUSED__ && nesil === gucNesli();
}

// Uzak veritabanı beklenirken yerel ağdaki yeni bir kullanıcı işlemini engelleme.
// Yalnız önceki uyku döneminden kalan hazırlığın kendiliğinden komuta dönüşmesini önle.
export function komutNesliniDogrula(nesil: number): void {
  if (nesil !== gucNesli()) throw new Error("Bilgisayar uykuya geçti. Komut gönderilmedi. Yazıcıyı kontrol edin.");
}
