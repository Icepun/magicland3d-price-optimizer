import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { swr } from "@/lib/route-cache";
import { FIYAT_ZAMANI } from "@/core/price-history";

/**
 * Son N günde fiyatı değişen ürünlerin özeti (Panel'deki "Fiyat Hareketleri" kartı).
 *
 * Default: son 30 gün, en son hareket eden 10 ürün.
 */

/** Kuruş altı kayan nokta gürültüsü "farklı fiyat" sayılmasın. */
const PRICE_EPSILON = 0.005;

/**
 * Önbellek ömrü. Fiyat geçmişi yalnızca senkron/elle düzenleme ile değişir ve o rotalar
 * `dashboard:` ön ekini zaten düşürüyor (cache-busting.ts) → uzun TTL güvenli, kart anında açılır.
 */
const TTL_MS = 5 * 60_000;

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const days = Number(url.searchParams.get("days") ?? 30);
    const limit = Number(url.searchParams.get("limit") ?? 10);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return NextResponse.json({ error: "days 1-3650 arasında tam sayı olmalı" }, { status: 400 });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return NextResponse.json({ error: "limit 1-100 arasında tam sayı olmalı" }, { status: 400 });
    }

    // Önceki günün kartını sunma. Eşzamanlı yenilemeler aynı hesaplamayı bekler.
    const now = new Date();
    const since = windowStart(days, now);
    const key = `dashboard:price-changes:v4:${days}:${limit}`;
    const data = await swr(key, TTL_MS, () => computePriceChanges(days, limit, since), {
      tazeZorla: url.searchParams.get("fresh") === "1",
      bayatSiniriMs: now.getTime() - windowStart(1, now).getTime(),
    });
    return NextResponse.json(data);
  } catch (error) {
    // Sarmalanmamış rota GÖVDESİZ 500 döndürüyordu: kullanıcı boş kart görüyor, sebep hiçbir
    // yere yazılmıyordu.
    console.error("[dashboard/price-changes] hesaplanamadı", error);
    return jsonError(error);
  }
}

/**
 * Pencere başlangıcı GÜN BAŞINA yaslanır: bugünün 00:00'ından geriye (days-1) gün.
 * Saat bazlı kayan pencerede aynı kart sabah ve akşam farklı rakam gösteriyordu.
 */
function windowStart(days: number, now: Date = new Date()): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return start;
}

// Tüm görünür ürünlerden toplamı çıkar, yalnız kartta yer alabilecek ürünlerin
// fiyat çizgilerini oku. Son değişim saati eşitse Türkçe ad sırası uygulamada
// belirleneceği için RANK sınırdaki eşitlikleri de içeri alır.
const FIYAT_HAREKETLERI = `
  WITH hareket AS (
    SELECT p.id AS productId, p.name AS productName, p.currentSalePrice,
           MAX(${FIYAT_ZAMANI}) AS lastMs, COUNT(*) AS hareketSayisi
      FROM Product p JOIN PriceHistory h ON h.productId = p.id
     WHERE p.isActive = 1 AND p.hidden = 0 AND ${FIYAT_ZAMANI} >= ?1
     GROUP BY p.id
  ), sirali AS (
    SELECT *, SUM(hareketSayisi) OVER () AS totalChanges, COUNT(*) OVER () AS productsAffected,
           RANK() OVER (ORDER BY lastMs DESC) AS sira
      FROM hareket
  ), cizgi AS (
    SELECT s.productId, s.productName, s.currentSalePrice, s.lastMs, s.totalChanges, s.productsAffected,
           h.changeSource AS source, ${FIYAT_ZAMANI} AS sourceMs,
           FIRST_VALUE(h.oldPrice) OVER kaynak AS firstPrice, h.newPrice AS lastPrice,
           ROW_NUMBER() OVER kaynak AS changeCount, LEAD(h.id) OVER kaynak AS sonraki
      FROM sirali s JOIN PriceHistory h ON h.productId = s.productId
     WHERE s.sira <= ?2 AND ${FIYAT_ZAMANI} >= ?1
    WINDOW kaynak AS (PARTITION BY h.productId, h.changeSource ORDER BY ${FIYAT_ZAMANI}, h.id)
  )
  SELECT * FROM cizgi WHERE sonraki IS NULL`;

type Cizgi = {
  productId: string; productName: string; currentSalePrice: number;
  source: string; firstPrice: number; lastPrice: number;
  sourceMs: number | bigint; lastMs: number | bigint; changeCount: number | bigint;
  totalChanges: number | bigint; productsAffected: number | bigint;
};

async function computePriceChanges(days: number, limit: number, since: Date) {
  await ensureRuntimeSchema();
  const rows = await prisma.$queryRawUnsafe<Cizgi[]>(FIYAT_HAREKETLERI, since.getTime(), limit);
  const byProduct = new Map<string, Cizgi>();
  for (const row of rows) {
    const current = byProduct.get(row.productId);
    if (!current || preferLineage(row, current)) byProduct.set(row.productId, row);
  }

  const items = Array.from(byProduct.values(), row => {
    const { productId, productName, firstPrice, lastPrice, source } = row;
    const comparable = Number.isFinite(firstPrice) && firstPrice > 0 && Number.isFinite(lastPrice);
    return {
      productId,
      productName,
      firstPrice,
      lastPrice,
      changePercent: comparable ? ((lastPrice - firstPrice) / firstPrice) * 100 : null,
      changeCount: Number(row.changeCount),
      lastChangedAt: new Date(Number(row.lastMs)),
      source,
    };
  });

  items.sort((a, b) =>
    b.lastChangedAt.getTime() - a.lastChangedAt.getTime() ||
    a.productName.localeCompare(b.productName, "tr-TR") ||
    a.productId.localeCompare(b.productId)
  );

  return {
    computedAt: new Date().toISOString(),
    days,
    since: since.toISOString(),
    totalChanges: Number(rows[0]?.totalChanges ?? 0),
    productsAffected: Number(rows[0]?.productsAffected ?? 0),
    recent: items.slice(0, limit),
  };
}

/** Farklı platformların fiyatlarını birbirine bağlama. Önce ürünün güncel
 * fiyatıyla biten çizgi, sonra en yeni kaynak, eşitlikte kaynak adı. */
function preferLineage(row: Cizgi, current: Cizgi): boolean {
  const matches = (line: Cizgi) => Math.abs(line.lastPrice - line.currentSalePrice) <= PRICE_EPSILON;
  if (matches(row) !== matches(current)) return matches(row);
  const diff = Number(row.sourceMs) - Number(current.sourceMs);
  return diff === 0 ? row.source < current.source : diff > 0;
}
