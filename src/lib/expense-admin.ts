import { GIDER_ISTEK_KIMLIGI, giderOdemeTarihi } from "@/core/gider-odeme";
import { tlToKurus } from "./monthly-finance";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { remotePrisma } from "@/lib/prisma";
import { parseDbDate, toDbDate } from "@/lib/sqlite-date";
import { gecerliGiderKdvOrani } from "@/core/gider-kdv";
import { GiderKdvOraniInput, tekParcaYaz } from "./actual-expenses";
import { KATEGORI_RENKLERI } from "./expense-admin-shared";

/**
 * Gider kategorileri ve tekrarlayan sabit giderler — ortak okuma/yazma yardımcıları.
 *
 * HAM SQL kullanılıyor: `ExpenseCategory` ve `RecurringExpense` şemaya bu sürümde eklendi,
 * üretilmiş Prisma istemcisi henüz tanımıyor (aynı yol `planner-insights` ucunda da var).
 *
 * ⚠️ Rota dosyaları yalnız istek işleyicisi dışa açabildiği için mantık BURADA duruyor
 * (Next 16; `tsc` bunu yakalamaz, yalnız `next build` görür).
 */

/* ─────────────────────────── Kategoriler ─────────────────────────── */

export { KATEGORI_RENKLERI } from "./expense-admin-shared";

export const CategoryInput = z.object({
  name: z.string().trim().min(1, "Kategori adı boş olamaz").max(60),
  color: z.string().trim().max(40).nullable().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

export interface KategoriSatiri {
  id: string;
  name: string;
  color: string | null;
  sortOrder: number;
}

export async function listCategories(): Promise<KategoriSatiri[]> {
  const rows = await remotePrisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT "id","name","color","sortOrder" FROM "ExpenseCategory"
      ORDER BY "sortOrder" ASC, "name" ASC`
  );
  return rows.map((r, i) => ({
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    // Renk girilmemişse sıraya göre sabit bir renk ver: aynı kategori her açılışta
    // AYNI rengi alsın, yoksa grafik her yenilemede renk değiştirir.
    color: r.color == null ? KATEGORI_RENKLERI[i % KATEGORI_RENKLERI.length] : String(r.color),
    sortOrder: Number(r.sortOrder ?? 0),
  }));
}

export async function createCategory(input: z.infer<typeof CategoryInput>) {
  const now = toDbDate(new Date());
  const id = randomUUID();
  await remotePrisma.$executeRawUnsafe(
    `INSERT OR IGNORE INTO "ExpenseCategory" ("id","name","color","sortOrder","createdAt","updatedAt")
     VALUES (?,?,?,?,?,?)`,
    id, input.name, input.color ?? null, input.sortOrder ?? 0, now, now
  );
  return listCategories();
}

export async function updateCategory(id: string, input: z.infer<typeof CategoryInput>) {
  await remotePrisma.$executeRawUnsafe(
    `UPDATE "ExpenseCategory" SET "name"=?, "color"=?, "sortOrder"=?, "updatedAt"=? WHERE "id"=?`,
    input.name, input.color ?? null, input.sortOrder ?? 0, toDbDate(new Date()), id
  );
  return listCategories();
}

export async function deleteCategory(id: string) {
  // Gider kayıtlarındaki kategori METNİ korunur: kategori silinince geçmiş harcamanın
  // nereye gittiği kaybolmasın.
  await remotePrisma.$executeRawUnsafe(`DELETE FROM "ExpenseCategory" WHERE "id"=?`, id);
  return listCategories();
}

/* ─────────────────────── Tekrarlayan giderler ─────────────────────── */

const tekrarTarihi = z.string().trim().transform(giderOdemeTarihi).pipe(z.date({ message: "Ödeme tarihi geçersiz." }));
export const RecurringInput = z.object({
  name: z.string().trim().min(1, "Gider adı boş olamaz").max(120),
  category: z.string().trim().max(60).nullable().optional(),
  amount: z.number().finite().min(0.005, "Tutar en az bir kuruşa yuvarlanmalı").max(21_474_836.47),
  dayOfMonth: z.number().int().min(1).max(31),
  startsAt: tekrarTarihi,
  endsAt: tekrarTarihi.nullable().optional(),
  isActive: z.boolean().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  /** Üretilen kayıtların KDV oranı (Yok / %1 / %10 / %20). Boş = KDV indirilmez. */
  vatRate: GiderKdvOraniInput,
}).refine(v => v.endsAt == null || v.endsAt >= v.startsAt, "Bitiş başlangıçtan önce olamaz.");

export const NewRecurringInput = RecurringInput.and(z.object({
  requestId: z.string().regex(GIDER_ISTEK_KIMLIGI, "İşlem kimliği geçersiz.").optional(),
}));

class TekrarHatasi extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface TekrarSatiri {
  id: string;
  name: string;
  category: string | null;
  amount: number;
  dayOfMonth: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  note: string | null;
  vatRate: number | null;
}

function tekrarSatiri(r: Record<string, unknown>): TekrarSatiri {
  const kurus = typeof r.amountKurus === "bigint" ? Number(r.amountKurus) : Number(r.amountKurus ?? 0);
  return {
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    category: r.category == null ? null : String(r.category),
    amount: kurus / 100,
    dayOfMonth: Number(r.dayOfMonth ?? 1),
    startsAt: parseDbDate(r.startsAt)?.toISOString() ?? null,
    endsAt: parseDbDate(r.endsAt)?.toISOString() ?? null,
    isActive: Number(r.isActive ?? 0) !== 0,
    note: r.note == null ? null : String(r.note),
    vatRate: gecerliGiderKdvOrani(r.vatRate),
  };
}

export async function listRecurring(): Promise<TekrarSatiri[]> {
  const rows = await remotePrisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT "id","name","category","amountKurus","dayOfMonth","startsAt","endsAt","isActive","note","vatRate"
       FROM "RecurringExpense" ORDER BY "isActive" DESC, "name" ASC`
  );
  return rows.map(tekrarSatiri);
}

export async function createRecurring(input: z.infer<typeof RecurringInput>) {
  return (await createRecurringOnce(input)).rows;
}

/** Ağ yanıtı kaybolunca aynı formun tekrar gönderimi ikinci bir aylık kural oluşturmamalı. */
export async function createRecurringOnce(input: z.infer<typeof NewRecurringInput>) {
  const now = toDbDate(new Date());
  const id = input.requestId ? "rec:" + input.requestId : randomUUID();
  const amountKurus = tlToKurus(input.amount);
  const vatRate = gecerliGiderKdvOrani(input.vatRate);
  const inserted = await remotePrisma.$executeRawUnsafe(
    `INSERT INTO "RecurringExpense"
       ("id","name","category","amountKurus","dayOfMonth","startsAt","endsAt","isActive","note","vatRate","createdAt","updatedAt")
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT("id") DO NOTHING`,
    id, input.name, input.category ?? null, amountKurus, input.dayOfMonth, toDbDate(input.startsAt),
    input.endsAt ? toDbDate(input.endsAt) : null, input.isActive === false ? 0 : 1,
    input.note ?? null, vatRate, now, now
  );
  const rows = await listRecurring();
  if (!inserted) {
    const saved = rows.find(row => row.id === id);
    if (!saved || saved.name !== input.name || saved.category !== (input.category ?? null)
      || saved.amount !== amountKurus / 100 || saved.dayOfMonth !== input.dayOfMonth
      || saved.startsAt !== input.startsAt.toISOString() || saved.endsAt !== (input.endsAt?.toISOString() ?? null)
      || saved.isActive !== (input.isActive !== false) || saved.note !== (input.note ?? null)
      || saved.vatRate !== vatRate) {
      throw new TekrarHatasi("Sabit gider farklı bilgilerle kaydedilmiş. Listeyi yenileyip kontrol et.", 409);
    }
  }
  return { rows, created: inserted === 1 };
}

export async function updateRecurring(id: string, input: z.infer<typeof RecurringInput>) {
  const updated = await remotePrisma.$executeRawUnsafe(
    `UPDATE "RecurringExpense"
        SET "name"=?, "category"=?, "amountKurus"=?, "dayOfMonth"=?, "startsAt"=?, "endsAt"=?,
            "isActive"=?, "note"=?, "vatRate"=?, "updatedAt"=?
      WHERE "id"=?`,
    input.name,
    input.category ?? null,
    tlToKurus(input.amount),
    input.dayOfMonth,
    toDbDate(input.startsAt),
    input.endsAt ? toDbDate(input.endsAt) : null,
    input.isActive === false ? 0 : 1,
    input.note ?? null,
    gecerliGiderKdvOrani(input.vatRate),
    toDbDate(new Date()),
    id
  );
  if (!updated) throw new TekrarHatasi("Sabit gider bulunamadı. Listeyi yenile.", 404);
  return listRecurring();
}

/**
 * Kuralı silen ifadeler — TEK işlemde uygulanmalı (`tekParcaYaz`).
 *
 * Şimdiye kadar ÜRETİLMİŞ gider kayıtlarına DOKUNMAZ — onlar gerçekten ödenmiş paradır; kural
 * kaldırıldı diye geçmiş aylardaki kâr değişmemeli. Yalnız bağları koparılır ki kayıtlar artık
 * "otomatik" rozetiyle görünmesin; kuralın "bu ayı açma" (atla) satırları da gider.
 *
 * ⚠️ SIRA ve TEK PARÇA (denetim, 23 Kas 2026): eskiden önce bağ koparılıp sonra kural ayrı istekle
 * siliniyordu. İkincisi düşerse kural kalıyor, bağsız kayıtları artık "kendi dönemi" saymıyor ve
 * tüm ayları YENİDEN açıyordu → aynı gider iki kez sayılıyordu. Şimdi hepsi tek işlemde; işlem
 * dışı bir yolda bile önce kural gider (bağı kalan kayıt zararsızdır, kuralı kalan bağsız kayıt değil).
 */
export function kuralSilmeIfadeleri(id: string) {
  return [
    { sql: `DELETE FROM "RecurringExpense" WHERE "id"=?`, args: [id] },
    {
      sql: `UPDATE "ActualExpense" SET "recurringId"=NULL, "periodKey"=NULL WHERE "recurringId"=?`,
      args: [id],
    },
    { sql: `DELETE FROM "RecurringExpenseSkip" WHERE "recurringId"=?`, args: [id] },
  ];
}

export async function deleteRecurring(id: string) {
  await tekParcaYaz(kuralSilmeIfadeleri(id));
  return listRecurring();
}

export function expenseAdminValidationError(error: unknown) {
  if (error instanceof TekrarHatasi) return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof SyntaxError) return NextResponse.json({ error: "Geçersiz bilgi" }, { status: 400 });
  if (!(error instanceof z.ZodError)) return null;
  return NextResponse.json(
    { error: error.issues[0]?.message ?? "Geçersiz bilgi" },
    { status: 400 }
  );
}
