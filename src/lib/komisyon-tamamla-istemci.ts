import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { patchProductsInCache } from "@/lib/products-cache";

const ETIKET = { trendyol: "Trendyol", hepsiburada: "Hepsiburada" } as const;

/**
 * İlan bağlandıktan / ürün eklendikten sonra boş komisyonu doldurur ve ekranı tazeler.
 * İsteğe bağlı adım: ekleme akışını bekletmez, başarısızsa kart "Komisyon gir" demeye devam eder.
 */
export async function komisyonTamamla(qc: QueryClient, urunIdleri: string[]): Promise<void> {
  if (urunIdleri.length === 0) return;
  let tamamlanan: { urunId: string; platform: keyof typeof ETIKET; oran: number }[] = [];
  try {
    const res = await fetch("/api/komisyon/tamamla", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urunIdleri }),
    });
    if (res.ok) tamamlanan = ((await res.json()) as { tamamlanan?: typeof tamamlanan }).tamamlanan ?? [];
  } catch {
    /* ağ yok — arka plan turu sonra dener */
  }
  if (tamamlanan.length === 0) return;
  for (const id of new Set(tamamlanan.map((t) => t.urunId))) {
    void qc.invalidateQueries({ queryKey: ["product", id] });
    void qc.invalidateQueries({ queryKey: ["profit-preview", id] });
    void qc.invalidateQueries({ queryKey: ["price-lab", id] });
  }
  void qc.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
  await patchProductsInCache(qc, [...new Set(tamamlanan.map((t) => t.urunId))]);
  for (const t of tamamlanan) {
    const yuzde = (t.oran * 100).toLocaleString("tr-TR", { maximumFractionDigits: 2 });
    toast.success(`${ETIKET[t.platform]} komisyonu eklendi: %${yuzde}`);
  }
}
