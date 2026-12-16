import { NextResponse } from "next/server";
import { warmupResponse } from "@/lib/route-warmup";
import { kisaNeden } from "@/core/yazici-uyari";
import { remotePrisma } from "@/lib/prisma";
import { bildirimleriBirlestir, bildirimSirasi, yaziciUyariMetni } from "@/core/bildirim-listesi";
import { yaziciDurumuGuncel } from "@/lib/panel-bugun";
import { parseDbDate } from "@/core/sqlite-date";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { bildirimEnvanteri, envanterKayitlari, envanterKayitlariniDusur } from "@/lib/bildirim-envanter";
import { masaustuKapaliOku, masaustundeKapali } from "@/lib/bildirim-tercihleri";
import { okunmamisBildirimBellegi } from "@/lib/okunmamis-bildirimler";

/** Masaüstü zili ve arka plan, okunmamış olayları 8 saniye ve envanter
 * taramasını 90 saniye paylaşır. Yazıcıların canlı durumu her zil isteğinde okunur. */
export type AlertSeverity = "critical" | "warning" | "success";

export interface AppAlert {
  id: string;
  type: "stock" | "filament" | "printer" | "order";
  severity: AlertSeverity;
  title: string;
  body: string;
  href: string;
  /** Kalıcı bildirimlerde oluşturulma zamanı (ISO) — istemci ESKİ birikmişleri OS bildirimi
      olarak PATLATMASIN diye yaş sınırında kullanılır (anlık stok/filament uyarılarında yok). */
  createdAt?: string;
  /** Bu bilgisayarda kapatılmış türde (yalnız scope=events): arka plan ekrana çıkarmadan
      "bildirildi" sayar — tür sonradan açılınca eski olaylar birden patlamasın. */
  sessiz?: boolean;
  olayId?: string;
  hamTip?: string;
  anlik?: boolean;
}

/** Kalıcı satırın tipi → zildeki simge grubu. */
function alertTypeOf(type: string | null | undefined): AppAlert["type"] {
  const t = type ?? "";
  if (t.startsWith("printer")) return "printer";
  if (t === "spool" || t === "filament") return "filament";
  if (t === "stock" || t === "site-stock") return "stock";
  return "order";
}

async function inventoryAlerts(): Promise<AppAlert[]> {
  const [{ rows }, stored] = await Promise.all([bildirimEnvanteri(), envanterKayitlari()]);
  const read = new Map(stored.filter((n) => n.acknowledgedAt).map((n) => [n.id, n.severity]));
  return rows.filter((r) => read.get(r.id) !== r.severity)
    .map((r) => ({ ...r, type: alertTypeOf(r.type), anlik: true }));
}

async function printerAlerts(): Promise<AppAlert[]> {
  // Durum ve etkin cihazı aynı anda kontrol et. Silinmiş bir yazıcının
  // eski hata satırı veya ulaşılamayan bir ayar kaydı canlı uyarı olmasın.
  const printers = await remotePrisma.$queryRaw<Array<{
    printerConfigId: string; name: string; status: string; statusMessage: string | null;
    productName: string | null; updatedAt: Date | string | number;
  }>>`SELECT s.printerConfigId, s.name, s.status, s.statusMessage, s.productName, s.updatedAt
      FROM PrinterSnapshot s JOIN PrinterConfig c ON c.id = s.printerConfigId
      WHERE c.enabled = 1 AND s.online = 1 AND s.status IN ('error', 'paused')`;
  const alerts: AppAlert[] = [];
  const now = Date.now();
  for (const pr of printers) {
    if (!yaziciDurumuGuncel(parseDbDate(pr.updatedAt)?.getTime() ?? null, now)) continue;
    const body = yaziciUyariMetni(pr);
    // Neden biliniyorsa başlık onu söyler ("Filament bitti") — telefon bildirimiyle aynı kural.
    const neden = kisaNeden(pr.statusMessage);
    if (pr.status === "error") {
      alerts.push({
        id: `printer-${pr.printerConfigId}-error`,
        type: "printer",
        severity: "critical",
        title: neden === "Baskı iptal edildi" ? neden : "Baskı hatayla durdu",
        body,
        anlik: true,
        href: "/printers",
      });
    } else if (pr.status === "paused") {
      alerts.push({
        id: `printer-${pr.printerConfigId}-paused`,
        type: "printer",
        severity: "warning",
        title: neden ?? "Baskı duraklatıldı",
        body,
        anlik: true,
        href: "/printers",
      });
    }
  }
  return alerts;
}

/**
 * Kalıcı olay-anı bildirimleri (sipariş, baskı, eşiği geçen stok/filament) — okunmamışlar.
 *
 * Aynı listeyi iki yoklayıcı okuyor: masaüstü bildirimini üreten ana süreç (12 sn) ve zil
 * (20 sn) — günde 6.180 sorgu (Turso dökümü, 18 Kas 2026). Birkaç saniyelik ortak bellek ikisini
 * tek okumaya indirir; ana sürecin yoklaması her seferinde taze okuduğu için bildirim gecikmez.
 */
async function storedAlerts(): Promise<AppAlert[]> {
  const stored = await okunmamisBildirimBellegi.al(() =>
    remotePrisma.notification
      .findMany({
        where: { acknowledgedAt: null }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 100,
        select: { id: true, type: true, severity: true, title: true, body: true, href: true, createdAt: true },
      })
  );
  return stored.map((n) => ({
    id: n.id,
    type: alertTypeOf(n.type),
    hamTip: n.type ?? undefined,
    severity: (n.severity === "critical"
      ? "critical"
      : n.severity === "success"
        ? "success"
        : "warning") as AlertSeverity,
    title: n.title,
    body: n.body,
    href: n.href,
    createdAt: n.createdAt instanceof Date ? n.createdAt.toISOString() : String(n.createdAt ?? ""),
  }));
}

function withCounts(alerts: AppAlert[]) {
  // Sıralama: kritik (kırmızı) → uyarı (sarı) → başarı (yeşil)
  const sorted = [...alerts].sort(bildirimSirasi);
  const critical = sorted.filter((a) => a.severity === "critical").length;
  const warning = sorted.filter((a) => a.severity === "warning").length;
  const success = sorted.filter((a) => a.severity === "success").length;
  return {
    alerts: sorted,
    counts: { total: sorted.length, critical, warning, success },
  };
}

export async function GET(req: Request) {
  // scope=events: yalnız kalıcı OLAY satırları (tek sorgu). Masaüstü uygulamasının arka planı
  // işletim sistemi bildirimini bundan üretir — pencere kapalıyken bile çalışır.
  const eventsOnly = new URL(req.url).searchParams.get("scope") === "events";
  const options = { headers: { "Cache-Control": "no-store" } };

  try {
    await ensureRuntimeSchema();

    // Bu bilgisayarda kapatılan türler (Ayarlar → Bildirimler): zilde görünmez, ekrana düşmez.
    const kapali = masaustuKapaliOku();

    if (eventsOnly) {
      const olaylar = (await storedAlerts()).map((a) =>
        masaustundeKapali(a, kapali) ? { ...a, sessiz: true } : a
      );
      return NextResponse.json(withCounts(olaylar), options);
    }

    const warmed = warmupResponse(req);
    if (warmed) {
      await inventoryAlerts();
      return warmed;
    }
    const [inventory, printers, stored] = await Promise.all([inventoryAlerts(), printerAlerts(), storedAlerts()]);
    const all = bildirimleriBirlestir([...inventory, ...printers], stored, (a) => a.hamTip);
    return NextResponse.json(withCounts(all.filter((a) => !masaustundeKapali(a, kapali))), options);
  } catch {
    // Başarısız okumayı "hiç bildirim yok" sayma. İstemci son başarılı listeyi korur.
    return NextResponse.json({ error: "Bildirimler okunamadı." }, { status: 503 });
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null) as { ids?: unknown } | null;
  if (!Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 25_000 ||
      !body.ids.every((id) => typeof id === "string" && id.trim() && id.length <= 4096)) {
    return NextResponse.json({ error: "Bildirim seçimi geçersiz." }, { status: 400 });
  }
  const ids = [...new Set<string>(body.ids)];
  try {
    await ensureRuntimeSchema();
    const queries = [];
    const acknowledgedAt = new Date();
    for (let i = 0; i < ids.length; i += 400) {
      queries.push(remotePrisma.notification.updateMany({
        where: { acknowledgedAt: null, id: { in: ids.slice(i, i + 400) } },
        data: { acknowledgedAt },
      }));
    }
    if (queries.length === 1) await queries[0];
    else await remotePrisma.$transaction(queries);
    okunmamisBildirimBellegi.dusur();
    if (ids.some((id) => /^(stock|site-stock|filament|spool)-/.test(id))) envanterKayitlariniDusur();
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Bildirimler okundu olarak kaydedilemedi." }, { status: 503 });
  }
}
