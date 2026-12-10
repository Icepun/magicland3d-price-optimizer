import type { QueryClient } from "@tanstack/react-query";
import { patchProductsInCache } from "@/lib/products-cache";

/**
 * n11 ilanlarını HEMEN eşitle — eşleştirme ya da pazaryeri ürünü ekleme sonrası çağrılır.
 *
 *  - Elle eşleştirilen n11 ilanının komisyonu/KDV'si boş geliyordu (havuz bunları taşımaz); 3 saatlik
 *    otomatik turu beklemeden yazılır.
 *  - Trendyol/HB ilanı bir ürüne bağlanınca ya da o ilandan yeni ürün eklenince, aynı stok koduyla
 *    n11'de duran ilan kendiliğinden bağlanır (10 Ara 2026: önce Ürünler'den elle eşleştirmek gerekiyordu).
 *
 * Tek istek ~1,6 sn (ölçüldü). Sunucu senkronları sıraya alır; n11 bağlı değilse uç 400 döner → sessiz.
 */
export async function n11IlanlariniEsitle(
  qc: QueryClient,
  urunIdleri: string[] = [],
  /** Ürün listesi her hâlde (TEK kez, eşitlemeden sonra) tazelensin — yeni ürün eklendiğinde. */
  secenek: { tumListe?: boolean } = {}
): Promise<void> {
  let sonuc: { linked?: number; changed?: number } | null = null;
  try {
    const res = await fetch("/api/n11/sync-products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    });
    if (res.ok) sonuc = (await res.json()) as { linked?: number; changed?: number };
  } catch {
    /* ağ/sunucu meşgul — otomatik tur sonra dener */
  }
  if (!sonuc) {
    if (secenek.tumListe) await qc.invalidateQueries({ queryKey: ["products"] });
    return;
  }
  for (const id of urunIdleri) {
    void qc.invalidateQueries({ queryKey: ["product", id] });
    void qc.invalidateQueries({ queryKey: ["profit-preview", id] });
    void qc.invalidateQueries({ queryKey: ["price-lab", id] });
  }
  // Yeni bağlanan ilan başka ürünlerde de olabilir → yalnız o zaman tüm liste; değilse yalnız bu ürünler.
  if (secenek.tumListe || (sonuc.linked ?? 0) > 0) await qc.invalidateQueries({ queryKey: ["products"] });
  else await patchProductsInCache(qc, urunIdleri);
  void qc.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
}
