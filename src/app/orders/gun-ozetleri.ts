import { gunAnahtari } from "./gun-basliklari";
import { countsAsSale, type SaleStatus } from "./siparis-filtre";

type GunlukSiparis = SaleStatus & {
  date?: string | null;
  total: number;
  profit?: number | null;
  profitPartial?: boolean;
  returnLoss?: { loss: number } | null;
};

export interface DayBucket {
  orderCount: number;
  revenue: number;
  profit: number;
  /** Maliyeti eksik olduğu için kârı yarım hesaplanan sipariş sayısı. */
  incompleteOrders: number;
}
const emptyDayBucket = (): DayBucket => ({
  orderCount: 0,
  revenue: 0,
  profit: 0,
  incompleteOrders: 0,
});

/** Panel ve Siparişler aynı İstanbul günü ve satış kurallarıyla tek geçişte toplanır. */
export function gunOzetleri(orders: readonly GunlukSiparis[], bugun: string | null, dun?: string | null) {
  const today = emptyDayBucket();
  const yesterday = emptyDayBucket();
  if (!bugun) return { today, yesterday };
  for (const order of orders) {
    if (!order.date) continue;
    const ms = Date.parse(order.date);
    if (!Number.isFinite(ms)) continue;
    const day = gunAnahtari(ms);
    const bucket = day === bugun ? today : day === dun ? yesterday : null;
    if (!bucket) continue;
    if (!countsAsSale(order)) {
      // İade edilen siparişin kargo zararı: ciroya girmez, kârdan düşer (ay özetiyle aynı kural).
      if (
        order.statusKind === "cancelled" &&
        order.returnLoss &&
        !order.dataIncomplete &&
        (order.currency || "TRY").trim().toUpperCase() === "TRY"
      ) {
        bucket.profit -= order.returnLoss.loss;
      }
      continue;
    }
    bucket.orderCount += 1;
    bucket.revenue += order.total;
    bucket.profit += order.profit ?? 0;
    if (order.profit == null || order.profitPartial) bucket.incompleteOrders += 1;
  }
  return { today, yesterday };
}
