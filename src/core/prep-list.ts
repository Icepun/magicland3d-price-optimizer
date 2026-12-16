/**
 * HAZIRLIK LİSTESİ ÇEKİRDEĞİ — "bugün hangi üründen kaç adet?" (masaüstü + mobil ORTAK).
 *
 * Paketleme sırasında sipariş sipariş okumak yerine kalemler ürün bazında toplanır.
 * ⚠️ Bu dosya `src/core` altında ve `npm run sync-core` ile telefona kopyalanır: gruplama kuralı
 * iki cihazda AYNI olmalı, yoksa masaüstünde "3 adet" görünen ürün telefonda 2 görünür ve
 * paketleme yanlış yapılır. Kalıcılık (kimin işaretlediği) burada DEĞİL — o platforma özgü.
 */
export type PrepStatusKind =
  | "pending"
  | "processing"
  | "shipped"
  | "delivered"
  | "cancelled"
  | "other";

export interface PrepSourceItem {
  name: string;
  quantity: number;
  image: string | null;
  productId?: string | null;
  madeToOrder?: boolean;
  costMissing?: boolean;
}

export interface PrepSourceOrder {
  platform?: string;
  orderNumber: string;
  statusKind: PrepStatusKind;
  items: PrepSourceItem[];
}

export interface PrepItem {
  key: string;
  name: string;
  image: string | null;
  productId: string | null;
  quantity: number;
  orderNumbers: string[];
  /** Bir ürünün hangi siparişte kaç adet toplandığı. */
  marks: { key: string; quantity: number }[];
  readyQuantity: number;
  madeToOrder: boolean;
  costMissing: boolean;
}

/** Filtreli görünüm de aynı sipariş işaretlerini kullanır. */
export function prepProgressFor(items: PrepItem[], keys: ReadonlySet<string>) {
  const marked: string[] = [];
  const complete = new Set<string>();
  const rows = items.map((item) => {
    let readyQuantity = 0;
    let done = true;
    for (const part of item.marks) {
      if (keys.has(part.key)) {
        readyQuantity += part.quantity;
        marked.push(part.key);
      } else done = false;
    }
    if (done) complete.add(item.key);
    return { ...item, readyQuantity };
  });
  return { rows, marked, complete };
}

/** Henüz gönderilmemiş siparişler hazırlık kapsamındadır. */
export const PREP_STATUSES: PrepStatusKind[] = ["pending", "processing"];

/**
 * Gönderilmeyi bekleyen siparişlerin kalemlerini ürün bazında toplar.
 * Aynı ürün farklı siparişlerde geçtiğinde tek satırda birleşir; ürün eşleşmemişse
 * (productId yok) ada göre gruplanır ki liste yine tek satır göstersin.
 */
export function buildPrepItems(orders: PrepSourceOrder[]): PrepItem[] {
  const rows = new Map<string, PrepItem>();
  const quantities = new Map<PrepItem, Map<string, number>>();
  const numbers = new Map<PrepItem, Set<string>>();
  for (const order of orders) {
    if (!PREP_STATUSES.includes(order.statusKind)) continue;
    for (const item of order.items ?? []) {
      const name = item.name?.trim() || "Adı olmayan ürün";
      const key = item.productId ? `id:${item.productId}` : `ad:${name.toLowerCase()}`;
      let row = rows.get(key);
      if (!row) {
        row = {
          key,
          name,
          image: item.image ?? null,
          productId: item.productId ?? null,
          quantity: 0,
          orderNumbers: [],
          marks: [],
          readyQuantity: 0,
          madeToOrder: false,
          costMissing: false,
        };
        rows.set(key, row);
        quantities.set(row, new Map());
        numbers.set(row, new Set());
      }
      // Adet bozuk gelirse kalemi listeden düşürmektense 1 sayarız: eksik paketlemek,
      // fazladan bakmaktan daha kötü.
      const qty = Number.isFinite(item.quantity) && item.quantity > 0 ? item.quantity : 1;
      row.quantity += qty;
      if (!row.image && item.image) row.image = item.image;
      numbers.get(row)!.add(order.orderNumber);
      const scope = JSON.stringify([key, order.platform ?? "", order.orderNumber]);
      const parts = quantities.get(row)!;
      parts.set(scope, (parts.get(scope) ?? 0) + qty);
      if (item.madeToOrder) row.madeToOrder = true;
      if (item.costMissing) row.costMissing = true;
    }
  }
  // Çok adetli ürün önce: rafa giderken en çok toplanacak şeyi en üstte gör.
  for (const row of rows.values()) {
    row.orderNumbers = [...numbers.get(row)!];
    row.marks = [...quantities.get(row)!].map(([scope, qty]) => ({ key: `v2:${scope}:${qty}`, quantity: qty }));
  }
  return [...rows.values()].sort(
    (a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name, "tr")
  );
}

