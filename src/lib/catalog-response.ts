import { createHash } from "node:crypto";
import { NextResponse } from "next/server";

/**
 * Her okumada güncel listeyi sunucuda doğrula. Tarayıcı içeriği zaten biliyorsa
 * gövdeyi tekrar göndermeyip yalnız tazelik başlıklarını yenile.
 * Tarih veya satır sayısı aynı kalırken içerik (örn. stok) değişebilir.
 */
export function catalogResponse(request: Request, data: object) {
  const body = JSON.stringify(data);
  const tag = '"' + createHash("sha256").update(body).digest("hex") + '"';
  const headers = new Headers({
    "Cache-Control": "private, no-cache, must-revalidate",
    ETag: "W/" + tag,
  });
  const validators = request.headers.get("if-none-match");
  if (validators?.trim() === "*" || validators?.split(",").some(value => value.trim().replace(/^W\//, "") === tag)) {
    return new NextResponse(null, { status: 304, headers });
  }
  headers.set("Content-Type", "application/json");
  return new NextResponse(body, { headers });
}
