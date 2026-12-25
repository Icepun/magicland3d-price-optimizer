import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";

interface UnmatchedRow {
  id: string;
  platform: string;
  externalId: string | null;
  externalSku: string | null;
  barcode: string;
  name: string;
  categoryName: string | null;
  price: number;
  stock: number;
  imageUrl: string | null;
  lastSeenAt: Date | string;
}

/**
 * Henüz hiçbir ürüne bağlanmamış pazaryeri (Trendyol / HB / n11) ilanlarını döndürür.
 */
export async function GET(req: NextRequest) {
  await ensureRuntimeSchema();
  const { searchParams } = new URL(req.url);
  const platform = searchParams.get("platform");
  const search = searchParams.get("search");

  /**
   * ZATEN BAĞLI olan kayıt havuzda gösterilmez. Senkronlar havuzu yalnız ÜRÜN barkoduyla eşleştirdiği
   * için elle eşleştirilmiş ilan (Shopify ürünü + Trendyol/HB ilanı) her senkronda havuza geri
   * yazılıyordu: ölçüldü 10 Ara 2026, gösterilen 200 kaydın Trendyol'da 96'sı, HB'de 105'i bağlıydı —
   * "Ekle" bunlardan ikinci bir ürün yaratabiliyordu. Aynı platformda aynı kimlik/barkod = aynı ilan.
   */
  const filters: string[] = [
    `NOT EXISTS (SELECT 1 FROM Listing l WHERE l.platform = u.platform AND (
       (u.externalId IS NOT NULL AND u.externalId <> '' AND l.externalId = u.externalId)
       OR (u.barcode <> '' AND l.barcode = u.barcode)))`,
  ];
  const params: unknown[] = [];

  if (platform) {
    filters.push("u.platform = ?");
    params.push(platform);
  }
  if (search) {
    filters.push("(u.barcode LIKE ? OR u.externalSku LIKE ? OR u.name LIKE ?)");
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const where = `WHERE ${filters.join(" AND ")}`;
  // Sıra tazelemede DEĞİŞMEZ (ilk görülme + ad): pencere açıkken liste yenilenince satırlar tıklanacak
  // yerden kaymasın. lastSeenAt her tazelemede yeniden yazıldığı için sıralamada kullanılmaz.
  const sql = `SELECT u.* FROM UnmatchedListing u ${where} ORDER BY u.createdAt DESC, u.name, u.id LIMIT 200`;
  const items = await prisma.$queryRawUnsafe<UnmatchedRow[]>(sql, ...params);

  return NextResponse.json(items);
}
