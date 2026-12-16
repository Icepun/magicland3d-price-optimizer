import { NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { z } from "zod";
import { getR2Config, headBucket, presignPutUrl, testIcinR2 } from "@/lib/r2";

export const dynamic = "force-dynamic";

/**
 * "Bağlantıyı test et": (1) sunucu tarafı — creds + bucket doğru mu (HeadBucket); (2) tarayıcının
 * CORS round-trip'ini yapabilmesi için minik bir imzalı PUT URL döndür. İstemci o URL'e birkaç
 * bayt PUT ederek CORS'un açık olduğunu doğrular (yoksa gerçek yüklemede patlardı).
 */
export async function POST(req: Request) {
  await ensureRuntimeSchema();
  let cfg;
  if (req.body) {
    const body = z.object({
      r2AccountId: z.string().trim().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)?$/i),
      r2Bucket: z.string().trim().regex(/^[a-z0-9][a-z0-9.-]*$/i),
      r2AccessKeyId: z.string().trim(),
      r2SecretKey: z.string().trim(),
    }).safeParse(await req.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: "Hesap ve depolama alanını kontrol et." }, { status: 400 });
    const d = body.data;
    cfg = await testIcinR2({
      accountId: d.r2AccountId, bucket: d.r2Bucket,
      accessKeyId: d.r2AccessKeyId, secretAccessKey: d.r2SecretKey,
    });
  } else {
    cfg = await getR2Config();
  }
  if (!cfg) {
    return NextResponse.json(
      { ok: false, error: "R2 bilgileri eksik — Account ID, Bucket, Access Key ve Secret'ı doldur." },
      { status: 400 }
    );
  }
  try {
    await headBucket(cfg);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json(
      { ok: false, error: `Kimlik/bucket hatası: ${msg}` },
      { status: 400 }
    );
  }
  // Sabit anahtar → her testte üzerine yazılır, bucket'ı şişirmez.
  const corsTestUrl = await presignPutUrl("models/_cors-test.txt", cfg);
  return NextResponse.json({ ok: true, corsTestUrl }, { headers: { "Cache-Control": "no-store" } });
}
