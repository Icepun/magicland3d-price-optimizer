import { NextRequest, NextResponse } from "next/server";
import { chunkIds, affectsProfitInputs } from "@/lib/bulk-update-helpers";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { batchUpdateCount } from "@/lib/libsql-batch";
import { bustProductViewCaches, bustProfitInputCaches } from "@/lib/cache-busting";
import { jsonError } from "@/lib/api-error";
import { toDbDate } from "@/core/sqlite-date";
import { z } from "zod";

/**
 * Seçili ürünlere TOPLU düzenleme — desi, kategori ve "sipariş üzerine üretilir" bayrağı.
 *
 * ⚠️ MALİYET ALANLARI BİLEREK YOK. Maliyet şablonu / hedef marjla fiyatlama bu uçtan
 * yapılamaz: kullanıcı maliyet-kâr rakamını değiştiren işlemleri ayrıca onaylamak istiyor.
 * Buraya maliyet alanı eklemeden önce ona sor.
 */

/** Kargo bareni en fazla bu desiye kadar anlamlı; üstü veri girişi hatasıdır. */
const MAX_DESI = 30;

/** SQLite değişken sınırına (999) dayanmasın diye kimlikler dilimlenir. */

const Schema = z
  .object({
    ids: z.array(z.string().min(1)).min(1, "En az bir ürün seç"),
    expected: z.union([
      z.object({
        desi: z.union([z.number().nullable(), z.array(z.number().nullable())]).optional(),
        categoryName: z.union([z.string(), z.array(z.string())]).optional(),
        madeToOrder: z.union([z.boolean(), z.array(z.boolean())]).optional(),
      }).strict(),
      // Açık kalan önceki ekranlar alanları satır satır gönderir.
      z.array(z.object({
        id: z.string().min(1),
        desi: z.number().nullable().optional(),
        categoryName: z.string().optional(),
        madeToOrder: z.boolean().optional(),
      }).strict()),
    ]).optional(),
    desi: z.number().min(0).max(MAX_DESI).optional(),
    categoryName: z.string().trim().min(1).max(120).optional(),
    madeToOrder: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.desi !== undefined ||
      value.categoryName !== undefined ||
      value.madeToOrder !== undefined,
    { message: "Değiştirilecek bir alan seç" }
  );

type BulkUpdateInput = Omit<z.infer<typeof Schema>, "ids" | "expected">;

/** Yazılacak kolonlar → SQL parçası + değer. Sıra ikisinde de aynı olmak zorunda. */
function updateColumns(input: BulkUpdateInput): { sql: string[]; values: unknown[] } {
  const sql: string[] = [];
  const values: unknown[] = [];
  if (input.desi !== undefined) {
    sql.push(`"desi" = ?`);
    values.push(input.desi);
  }
  if (input.categoryName !== undefined) {
    sql.push(`"categoryName" = ?`);
    values.push(input.categoryName);
  }
  if (input.madeToOrder !== undefined) {
    sql.push(`"madeToOrder" = ?`);
    // SQLite'ta mantıksal değer 0/1 tamsayıdır.
    values.push(input.madeToOrder ? 1 : 0);
  }
  // updatedAt ham SQL'de kendiliğinden işlenmez; KANONİK biçimde yazılır (bkz. core/sqlite-date).
  // Eskiden sabit epoch-ms yazılıyordu: veritabanı ISO metin kullanırken aynı kolona iki biçim
  // karışıyor, tarih sıralaması/filtresi o satırları sessizce yanlış yere koyuyordu.
  sql.push(`"updatedAt" = ?`);
  values.push(toDbDate(new Date()));
  return { sql, values };
}

export async function POST(req: NextRequest) {
  try {
    await ensureRuntimeSchema();
    const { ids, expected, ...input } = Schema.parse(await req.json());
    const { sql: setSql, values: setValues } = updateColumns(input);

    const invalidate = affectsProfitInputs(input)
      ? () => bustProfitInputCaches({ inventoryChanged: input.madeToOrder !== undefined })
      : bustProductViewCaches;
    if (expected) {
      // Değerlerin sırasını kimliklerden ayırma. Eksik bilgi korumasız yazmaya düşemez.
      const fields = (["desi", "categoryName", "madeToOrder"] as const).filter(k => input[k] !== undefined);
      const unique = new Set(ids);
      const eksik = () => NextResponse.json({ error: "Toplu düzenlemenin başlangıç bilgileri eksik." }, { status: 400 });
      if (Array.isArray(expected)) {
        if (expected.length !== unique.size || expected.some(row =>
          !unique.delete(row.id) || fields.some(k => row[k] === undefined))) return eksik();
      } else if (ids.length !== unique.size || Object.keys(expected).length !== fields.length ||
          fields.some(k => expected[k] === undefined || (Array.isArray(expected[k]) && expected[k].length !== ids.length))) {
        return eksik();
      }

      // Ortak değerler birer parametre. Karışık sütunlarda [kimlik, ...değerler] dizileri
      // kullanılır. Aynı JSON iki yerde de aynı parametreyle okunur.
      const karisik = fields.filter(k => Array.isArray(expected) || Array.isArray(expected[k]));
      const rows = Array.isArray(expected)
        ? expected.map(row => [row.id, ...fields.map(k => row[k])])
        : karisik.length
          ? ids.map((id, i) => [id, ...karisik.map(k => (expected[k] as unknown[])[i])])
          : ids;
      const args = [...setValues, JSON.stringify(rows)];
      const param = "?" + args.length;
      const key = karisik.length ? "json_extract(e.value, '$[0]')" : "e.value";
      const checks = fields.map((k, i) => {
        const index = karisik.indexOf(k);
        if (index < 0 && !Array.isArray(expected)) {
          const value = expected[k];
          args.push(typeof value === "boolean" ? Number(value) : value);
        }
        const once = index < 0 ? "?" : `json_extract(e.value, '$[${index + 1}]')`;
        return `(p."${k}" IS ${once} OR p."${k}" IS ?${i + 1})`;
      });
      const sql = `UPDATE Product SET ${setSql.join(", ")}
        WHERE id IN (SELECT ${key} FROM json_each(${param}) e)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${param}) e LEFT JOIN Product p ON p.id = ${key}
          WHERE p.id IS NULL OR NOT (${checks.join(" AND ")})
        )`;
      try {
        const updated = await batchUpdateCount([{ sql, args }]) ?? await prisma.$executeRawUnsafe(sql, ...args);
        if (!updated) return NextResponse.json({
          error: "Seçilen ürünlerden biri değişti veya silindi. Hiçbiri güncellenmedi. Listeyi kontrol et.",
        }, { status: 409 });
        return NextResponse.json({ updated });
      } finally {
        invalidate();
      }
    }

    const chunks = chunkIds(ids);
    const statements = chunks.map((chunk) => ({
      sql: `UPDATE "Product" SET ${setSql.join(", ")} WHERE "id" IN (${chunk
        .map(() => "?")
        .join(",")})`,
      args: [...setValues, ...chunk],
    }));

    // Kimlikler sadece SQL parametre sınırı için bölünür. Uzak ve yerel yazmalar
    // tek işlemde tamamlanır. Son dilim hata verirse ilk dilimler de geri alınır.
    let updated = await batchUpdateCount(statements).catch(error => {
      // Yanıt yolda kaybolduysa uzak işlem tamamlanmış olabilir.
      invalidate();
      throw error;
    });
    if (updated === null) {
      const results = await prisma.$transaction(chunks.map(chunk =>
        prisma.product.updateMany({ where: { id: { in: chunk } }, data: input })
      ));
      updated = results.reduce((sum, result) => sum + result.count, 0);
    }

    invalidate();
    return NextResponse.json({ updated });
  } catch (error) {
    return jsonError(error, error instanceof SyntaxError ? 400 : 500);
  }
}
