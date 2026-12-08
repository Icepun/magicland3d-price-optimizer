import { NextResponse } from "next/server";
import { sonGonderiler } from "@/lib/kargo/kargo-gonderileri";
import { onayBekleyenler } from "@/lib/kargo/kargo-onay";
import { kargoHataYaniti } from "@/lib/kargo/api-yanit";

export const dynamic = "force-dynamic";

/**
 * Shopify siparişlerinin HepsiJet gönderileri: { gonderiler: { "sh-<no>": özet } } + otomatik kargonun
 * onay bekleyen siparişleri: { onaylar: { "sh-<no>": { siparisId, no, neden, an } } }. İki hafif sorgu.
 */
export async function GET() {
  try {
    const [gonderiler, onaylar] = await Promise.all([sonGonderiler("shopify"), onayBekleyenler().catch(() => ({}))]);
    return NextResponse.json({ gonderiler, onaylar }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return kargoHataYaniti(error);
  }
}
