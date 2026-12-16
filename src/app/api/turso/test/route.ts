import { NextResponse } from "next/server";
import { createClient } from "@libsql/client";
import { getTursoConnection } from "@/services/turso-settings";

const headers = { "Cache-Control": "no-store" };
function failure(error: string, status: number) {
  return NextResponse.json({ ok: false, error }, { status, headers });
}

/** Yalnız kaydedilmiş bilgilerle yeni bir istemci aç. Aktif bağlantıyı değiştirme. */
export async function POST() {
  const saved = await getTursoConnection().catch(() => null);
  if (!saved?.url || !saved.authToken) {
    return failure("Önce Turso adresini ve erişim anahtarını kaydet.", 400);
  }

  let client: ReturnType<typeof createClient> | undefined;
  try {
    client = createClient(saved);
    const result = await client.execute("SELECT 1 AS ok");
    if (Number(result.rows?.[0]?.ok) !== 1) return failure("Turso beklenen yanıtı vermedi.", 502);
    return NextResponse.json({
      ok: true,
      message: "Turso bağlantısı başarılı. Kayıtlı ayarlar yeniden başlatınca etkinleşir.",
      activeMode: process.env.TURSO_DATABASE_URL ? "turso" : "local",
    }, { headers });
  } catch {
    // Sürücü hatası URL, sorgu veya anahtar içerebilir.
    return failure("Turso bağlantısı kurulamadı. Adresi, erişim anahtarını ve internet bağlantısını kontrol et.", 502);
  } finally {
    try { client?.close(); } catch { /* Bağlantı sonucunu değiştirme. */ }
  }
}
