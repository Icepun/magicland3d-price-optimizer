import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { stokCakisti, stokSayfasi, stokSorgusu, stokSonucu, type StokKaydi, type StokSatiri } from "@/core/stock-sync";
import { bustStockCaches } from "@/lib/cache-busting";

export const dynamic = "force-dynamic";

/** Aynı turdaki bütün sayfalarda sabit üst sınır. Ayrıca kayıp PATCH yanıtında tek ürün ve
 * işlem kimliği okunabilir. İki yol da ağır ürün/kâr hesabını çalıştırmaz. */
export async function GET(req: NextRequest) {
  try {
    const params = req.nextUrl.searchParams;
    const id = params.get("id");
    if (id) {
      await ensureRuntimeSchema();
      const sorgu = stokSonucu(id, params.get("operationId") ?? "");
      const [satir] = await prisma.$queryRawUnsafe<StokKaydi[]>(sorgu.sql, ...sorgu.args);
      if (!satir) return NextResponse.json({ error: "Ürün bulunamadı" }, { status: 404 });
      if (satir.kind) bustStockCaches();
      if (stokCakisti(satir)) {
        return NextResponse.json({ id, stock: Number(satir.stock), applied: false, code: "STOCK_CONFLICT" });
      }
      return NextResponse.json({ id, stock: Number(satir.stock), applied: satir.kind !== null });
    }

    const simdi = Date.now();
    const since = Number(params.get("since"));
    if (!Number.isSafeInteger(since) || since < 1) return NextResponse.json({ now: simdi, items: [], next: null });
    const until = Number(params.get("until") ?? simdi);
    const after = params.has("afterId") || params.has("afterMs")
      ? { ms: Number(params.get("afterMs")), id: params.get("afterId") ?? "" } : undefined;
    if (!Number.isSafeInteger(until) || until <= 0 || until > simdi ||
      (after && (!after.id || !Number.isSafeInteger(after.ms) || after.ms < since || after.ms > until || !params.has("until")))) {
      return NextResponse.json({ error: "Geçersiz stok sayfası" }, { status: 400 });
    }
    await ensureRuntimeSchema();
    const { sql, args } = stokSorgusu(since, until, after);
    const sayfa = stokSayfasi(await prisma.$queryRawUnsafe<StokSatiri[]>(sql, ...args), until);
    if (!after && sayfa.items.length) bustStockCaches();
    return NextResponse.json(sayfa);
  } catch (error) {
    return jsonError(error);
  }
}
