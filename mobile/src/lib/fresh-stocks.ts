import type { QueryClient } from "@tanstack/react-query";

import { stoklariTopla, stokSayfasi, stokSorgusu, type StokSatiri } from "@core/stock-sync";
import { invalidateProductSuperset } from "@/lib/db/dashboard";
import { enEskiStokOkumasi, stokDurumu, stoklariYama } from "@/lib/stock-cache";
import { query } from "@/lib/turso";

/**
 * DEĞİŞEN STOKLARI ÇEK — masaüstündeki `refreshChangedStocks`'ın telefondaki karşılığı.
 *
 * Stok başka yerde de değişiyor: masaüstünde, siparişle, diğer telefonda. Telefonun önbelleği
 * bunları görmüyordu; uygulama açıkken liste ve varyant grubu eski stoğu gösteriyordu. Uygulamaya
 * ve ürün ekranlarına dönüşte TEK küçük sorgu atılır (kâr hesabı yok): son okumadan beri
 * güncellenen ürünlerin yalnız stoğu, sonra dört önbelleğe birden yama.
 */
const EN_SIK_MS = 5_000;
/**
 * Telefonla masaüstünün saati birebir aynı değil; `updatedAt`'i hangisi yazdıysa onun saatiyle
 * yazılı. Pay bol tutulur — aynı ürünü iki kez yamamak zararsız, bir değişikliği kaçırmak değil.
 */
const SAAT_PAYI_MS = 2 * 60_000;

export function refreshChangedStocks(qc: QueryClient): Promise<number> {
  const d = stokDurumu(qc);
  if (d.suren) return d.suren;
  const simdi = Date.now();
  if (simdi - d.sonDeneme < EN_SIK_MS) return Promise.resolve(0);
  if (!d.sonSorgu) d.sonSorgu = enEskiStokOkumasi(qc);
  if (!d.sonSorgu) return Promise.resolve(0);
  d.sonDeneme = simdi;
  const bas = Math.max(1, Math.floor(d.sonSorgu - SAAT_PAYI_MS));
  const dokunulan = new Set(d.yazilan.keys());
  d.tur = dokunulan;
  d.suren = stoklariTopla(async after => {
    const { sql, args } = stokSorgusu(bas, simdi, after);
    return stokSayfasi(await query<StokSatiri>(sql, args), simdi);
  }).then(({ items, now }) => {
    const n = stoklariYama(qc, items.filter(p => !dokunulan.has(p.id)));
    if (n === items.length) d.sonSorgu = now;
    // Ürün tamponu bayat sonuçla yeni yamayı ezmesin.
    if (n > 0) invalidateProductSuperset();
    return n;
  }).catch(() => 0).finally(() => {
    d.suren = null;
    d.tur = null;
  });
  return d.suren;
}
