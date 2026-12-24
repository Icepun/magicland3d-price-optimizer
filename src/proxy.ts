import { NextResponse, type NextRequest } from "next/server";
import { stantUzakIstegiMi, yerelIstekMi } from "@/lib/yerel-istek";

/**
 * Uygulama içi API yalnız bu bilgisayardan ve uygulamanın kendi sayfalarından kullanılabilir.
 * Tek istisna: stant ekranının uçları, kullanıcının kendi Tailscale ağındaki telefondan.
 * Kural ve gerekçe: `@/lib/yerel-istek`.
 */
export function proxy(request: NextRequest) {
  const basliklar = {
    host: request.headers.get("host"),
    origin: request.headers.get("origin"),
    secFetchSite: request.headers.get("sec-fetch-site"),
  };
  const izin =
    yerelIstekMi(basliklar) ||
    stantUzakIstegiMi({
      ...basliklar,
      tailscaleKullanici: request.headers.get("tailscale-user-login"),
      yontem: request.method,
      yol: request.nextUrl.pathname,
    });
  if (!izin) {
    return NextResponse.json({ error: "Bu istek bu bilgisayardan gelmiyor." }, { status: 403 });
  }
  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
