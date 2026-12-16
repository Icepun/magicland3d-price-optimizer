import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { giderKurali } from "@/lib/satis-gider-kurali";
import { bustProfitInputCaches } from "@/lib/cache-busting";

export async function GET() {
  await ensureRuntimeSchema();
  const rules = await prisma.expenseRule.findMany({
    orderBy: [{ isActive: "desc" }, { priority: "desc" }, { name: "asc" }],
  });
  return NextResponse.json(rules);
}

export async function POST(req: NextRequest) {
  const parsed = giderKurali.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }
  await ensureRuntimeSchema();
  const data = parsed.data;
  const rule = await prisma.expenseRule.create({ data });
  bustProfitInputCaches(); // komisyon/gider değişti → sipariş kârı taze hesaplansın
  return NextResponse.json(rule, { status: 201 });
}
