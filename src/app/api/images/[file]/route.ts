import { NextRequest, NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getImagesDir } from "@/lib/storage";

export const dynamic = "force-dynamic";

const CONTENT_TYPE: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/**
 * Kullanıcının yüklediği ürün görselini sun. Yalnızca images klasöründeki dosyalar
 * (path-traversal'a karşı basename + klasör-içi doğrulaması). Yerel dosya → bu cihazda
 * yoksa 404 (görsel başka bilgisayarda yüklenmiş olabilir).
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const safe = path.basename(file);
  const ext = path.extname(safe).slice(1).toLowerCase();
  if (safe !== file || /[\\/:\0]/.test(file) || !Object.hasOwn(CONTENT_TYPE, ext)) {
    return NextResponse.json({ error: "Desteklenmeyen tür" }, { status: 400 });
  }

  const dir = getImagesDir({ create: false });
  const full = path.join(dir, safe);
  if (path.relative(dir, full) !== safe) {
    return NextResponse.json({ error: "Görsel bulunamadı" }, { status: 404 });
  }
  let buf;
  try {
    buf = await readFile(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR") throw error;
    return NextResponse.json({ error: "Görsel bulunamadı" }, { status: 404 });
  }
  return new NextResponse(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
    headers: {
      "Content-Type": CONTENT_TYPE[ext],
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
