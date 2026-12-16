import { remotePrisma } from "./prisma";
import { toDbDate } from "./sqlite-date";
import { bustCache, swr, swrKayitZamani } from "./route-cache";
import { buildFilamentAlerts, filamentAyarlariniCoz, groupSpools } from "@/core/filament-groups";
import { okunmamisBildirimBellegi } from "./okunmamis-bildirimler";

export type WatchSeverity = "critical" | "warning" | "success";

export interface WatchNotification {
  id: string;
  type: string;
  severity: WatchSeverity;
  title: string;
  body: string;
  href: string;
}

export interface ScanInventory {
  lowStock: Array<{ id: string; name: string; stock: number }>;
  siteOutOfStock: Array<{ productId: string; name: string }>;
  /**
   * Filament uyarıları — ZİLLE AYNI ÇEKİRDEKTEN (`buildFilamentAlerts`) gelir.
   * Burada eşik yeniden hesaplanmaz; iki uç aynı kimlikleri üretmezse zil aynı filamenti
   * iki ayrı uyarı olarak gösterir (bkz. buildInventoryNotifications başlığı).
   */
  filament: Array<{ id: string; severity: "critical" | "warning"; title: string; body: string; href: string }>;
  /** Bu turda gerçekten okunabilen uyarı türleri — temizlik yalnız bunlara dokunur. */
  readTypes: string[];
}

/**
 * Stok/filament kaynaklı kalıcı satırların tipleri — eşik düşünce bu tipler temizlenir.
 *
 * "spool" ARTIK ÜRETİLMİYOR ama listede KALMALI: filament uyarısı gram eşiğinden kapalı-makara
 * sayısı eşiğine geçtiğinde kimlik düzeni de değişti (`spool-<makara>` → `filament-<grup>`).
 * Tip listeden çıkarılsaydı, sahada birikmiş eski `spool-…` satırları hiçbir zaman silinmez ve
 * zilde çelişkili bir ikinci filament uyarısı olarak asılı kalırdı.
 */
export const INVENTORY_TYPES = ["stock", "site-stock", "spool", "filament"];

export function buildInventoryNotifications(inv: ScanInventory): WatchNotification[] {
  const out: WatchNotification[] = [];
  for (const p of inv.lowStock) {
    const empty = p.stock <= 0;
    out.push({
      id: `stock-${p.id}`,
      type: "stock",
      severity: empty ? "critical" : "warning",
      title: empty ? "Stok bitti" : "Stok kritik",
      body: `${p.name} — ${p.stock} adet`,
      href: `/products/${p.id}`,
    });
  }
  for (const l of inv.siteOutOfStock) {
    out.push({
      id: `site-stock-${l.productId}`,
      type: "site-stock",
      severity: "warning",
      title: "Sitede stok bitti",
      body: `${l.name} — mağaza sayfası satışa kapandı`,
      href: `/products/${l.productId}`,
    });
  }
  for (const f of inv.filament) {
    out.push({
      id: f.id,
      type: "filament",
      severity: f.severity,
      title: f.title,
      body: f.body,
      href: f.href,
    });
  }
  return out;
}

/** Şu an geçerli olan stok/filament bildirim kimlikleri — bunun dışındaki eski satırlar silinir. */
export function inventoryNotificationIds(inv: ScanInventory): string[] {
  return buildInventoryNotifications(inv).map((n) => n.id);
}

const KEY = "notifications-inventory:v3";
const MARKS = "notifications-inventory:marks";
const TTL = 90_000;

/** Bildirim zili ve arka plan aynı bulut verisini kullanır. İzleyici eski
 * disk kopyasıyla kayıt silmez, eşzamanlı tarama varsa sonucunu bekler. */
export function bildirimEnvanteri(izleyici = false) {
  const yas = Date.now() - (swrKayitZamani(KEY) ?? 0);
  return swr(KEY, TTL, oku, { bayatSiniriMs: TTL - 1, tazeZorla: izleyici && yas > 5000 });
}

async function oku() {
  // İlk 50'ye girmeyen bir ürünün uyarısı çözülmüş sayılmamalı.
  const urun = { isActive: true, hidden: false, madeToOrder: false };
  const [stock, listings, spools, settings] = await Promise.all([
    remotePrisma.product.findMany({
      where: { ...urun, stock: { lte: 1 } }, select: { id: true, name: true, stock: true },
      orderBy: [{ stock: "asc" }, { id: "asc" }],
    }).catch(() => null),
    remotePrisma.listing.findMany({
      where: { platform: "shopify", isActive: true, stock: { lte: 0 }, product: urun },
      select: { product: { select: { id: true, name: true } } },
    }).catch(() => null),
    remotePrisma.filamentSpool.findMany({
      where: { isActive: true },
      select: {
        id: true, name: true, material: true, brand: true,
        colorName: true, colorHex: true, colorKey: true,
        totalGrams: true, remainingGrams: true, openedAt: true,
      },
    }).catch(() => null),
    remotePrisma.appSetting.findMany({
      where: { key: { startsWith: "filament" } }, select: { key: true, value: true },
    }).catch(() => null),
  ]);
  const readTypes = [
    ...(stock ? ["stock"] : []),
    ...(listings ? ["site-stock"] : []),
    ...(spools && settings ? ["filament", "spool"] : []),
  ];
  if (!readTypes.length) throw new Error("Envanter bilgileri okunamadı.");
  const rows = buildInventoryNotifications({
    readTypes,
    lowStock: stock ?? [],
    siteOutOfStock: (listings ?? []).flatMap(({ product }) =>
      product ? [{ productId: product.id, name: product.name }] : []),
    filament: spools && settings ? buildFilamentAlerts(groupSpools(spools),
      filamentAyarlariniCoz(Object.fromEntries(settings.map((s) => [s.key, s.value])))) : [],
  });
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  return { rows: unique, readTypes };
}

// Tepsi modunda zil çizilmez. Her taramada okundu geçmişini okumak yerine
// yalnızca arayüz veya gerçekten yazılacak bir eşitleme olduğunda yükle.
export function envanterKayitlari(esitleme = false) {
  return swr(MARKS, TTL, async () => remotePrisma.notification.findMany({
    where: { type: { in: INVENTORY_TYPES } },
    select: { id: true, type: true, severity: true, title: true, body: true, acknowledgedAt: true },
  }), { bayatSiniriMs: TTL - 1, tazeZorla: esitleme });
}

export function envanterKayitlariniDusur() {
  bustCache(MARKS);
}

type Envanter = Awaited<ReturnType<typeof oku>>;

/** Aynı kimlikte "azaldı" ve "bitti" farklı olaylardır. */
export function envanterIcerikIzi(env: Envanter) {
  return JSON.stringify([env.rows.map((r) => [r.id, r.severity, r.title, r.body]).sort(), env.readTypes]);
}

/** Silme yalnız eksiksiz okunan kaynaklarda ve önceden görülen kimliklerde yapılır.
 * Yazma başarısızsa üst katman izi ilerletmez, sonraki tur yeniden dener. */
export async function envanteriEsitle({ rows, readTypes }: Envanter) {
  const stored = await envanterKayitlari(true);
  const known = new Map(stored.map((s) => [s.id, s]));
  const changed = rows.filter((r) => {
    const s = known.get(r.id);
    return !s || s.severity !== r.severity || s.title !== r.title || s.body !== r.body;
  });
  const valid = new Set(rows.map((r) => r.id));
  const resolved = stored.filter((s) => readTypes.includes(s.type) && !valid.has(s.id)).map((s) => s.id);
  if (!changed.length && !resolved.length) return;
  try {
    const now = toDbDate(new Date());
    for (let i = 0; i < changed.length; i += 50) {
      const chunk = changed.slice(i, i + 50);
      const params = chunk.flatMap((n) => [n.id, n.type, n.severity, n.title, n.body, n.href, now]);
      await remotePrisma.$executeRawUnsafe(
        `INSERT INTO "Notification" ("id","type","severity","title","body","href","createdAt")
         VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")}
         ON CONFLICT("id") DO UPDATE SET
           "acknowledgedAt" = CASE WHEN severity <> excluded.severity THEN NULL ELSE acknowledgedAt END,
           "createdAt" = CASE WHEN severity <> excluded.severity THEN excluded.createdAt ELSE createdAt END,
           "severity" = excluded.severity, "title" = excluded.title, "body" = excluded.body, "href" = excluded.href
         WHERE type = excluded.type`, ...params
      );
      okunmamisBildirimBellegi.dusur();
    }
    for (let i = 0; i < resolved.length; i += 400) {
      await remotePrisma.notification.deleteMany({
        where: { type: { in: readTypes }, id: { in: resolved.slice(i, i + 400) } },
      });
      okunmamisBildirimBellegi.dusur();
    }
  } finally {
    envanterKayitlariniDusur();
  }
}
