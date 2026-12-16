import {
  buildFilamentAlerts,
  groupSpools,
  filamentAyarlariniCoz,
  type SpoolLike,
} from "@/core/filament-groups";
import { parseDbDate, toDbDate } from "@core/sqlite-date";
import { bildirimleriBirlestir, bildirimSirasi, yaziciUyariMetni } from "@core/bildirim-listesi";
import { YAZICI_BAYAT_MS } from "@/lib/yazici-tazelik";
import { kisaNeden } from "@core/yazici-uyari";
import {
  GIZLI_AYAR_ANAHTARI,
  GIZLI_AZAMI,
  gizliHaritaGuncelle,
  gizliHaritaOku,
  gizliMi,
} from "@/lib/bildirim-gizle";
import { kapaliTurler, kendiKaydim, telefondaKapali, type PushSatiri } from "@/lib/bildirim-tercih";
import { cihazKimligi } from "@/lib/cihaz-kimligi";
import { bilinenPushToken } from "@/lib/push";
import { batch, writeBatch } from "@/lib/turso";

export type AlertType = "stock" | "filament" | "print" | "order";
export type Severity = "critical" | "warning" | "success";

export interface AppAlert {
  id: string;
  type: AlertType;
  severity: Severity;
  title: string;
  body: string;
  productId: string | null; // tıklanınca ürün detayına gitmek için
  /**
   * Dokununca gidilecek MOBİL rota. Kalıcı bildirimler masaüstünün yolunu (`href`) taşıyor
   * (`/products/<id>`, `/spools?g=…`); anlık uyarılarda türe göre türetilir. Rota
   * çözülemezse null → satır dokunulamaz kalır (yanlış ekrana atmaktan iyidir).
   */
  route: string | null;
  /** Kalıcı Notification tablosundan mı (ack'lenebilir) yoksa anlık hesaplanan mı? */
  persistent: boolean;
  /** Anlık durum ile eşleşen kalıcı olay. */
  olayId?: string;
  /** Veritabanındaki ham tür (`printer-done`, `order-new`…) — bildirim tercihi eşlemesi için. */
  hamTip?: string;
  /** Kalıcı bildirimin oluşturulma zamanı (epoch ms) — anlık uyarılarda null. */
  createdAt: number | null;
}

export interface NotificationsResult {
  alerts: AppAlert[];
  counts: { total: number; critical: number; warning: number };
  /** Şu an hesaplanan TÜM anlık uyarıların kimliği (gizliler dahil) — gizli kayıt budaması için. */
  anlikKimlikler?: string[];
}

/**
 * Bildirimler = KALICI tablo + anlık hesaplananlar (masaüstü /api/notifications ile aynı model):
 * - Kalıcı `Notification` (relay + orders route yazar: baskı bitti/hata, stoğu bitene sipariş,
 *   sipariş-üzerine üretim) → acknowledgedAt IS NULL olanlar; "okundu" iki cihazda da düşer.
 * - Anlık: stok ≤ 1, filament grubu (tür + renk) için kapalı makara sayısı eşiğin altında,
 *   yazıcı ERROR/PAUSED canlı durumu (kayan snapshot).
 *   NOT: "finished" artık canlı üretilmez — kalıcı printer-done kaydı taşır (eski davranış uyarıyı
 *   bir sonraki baskıya kadar kapatılamaz şekilde tekrarlıyordu).
 * Tamamı tek ağ isteğinde okunur.
 */
export async function getNotifications(): Promise<NotificationsResult> {
  const [persistentRes, stockRes, spoolRes, filamentSettingsRes, printRes, gizliRes, pushRes, readRes] = await batch([
    {
      sql: `SELECT id, type, severity, title, body, href, createdAt
              FROM Notification
             WHERE acknowledgedAt IS NULL
             ORDER BY createdAt DESC, id ASC LIMIT 100`,
    },
    {
      sql: `SELECT id, name, stock FROM Product
             WHERE isActive = 1 AND hidden = 0 AND madeToOrder = 0 AND stock <= 1
             ORDER BY stock ASC, id ASC`,
    },
    {
      // v37: gram eşiği filtresi KALDIRILDI — uyarı artık grup (tür ailesi + renk tonu) başına
      // KAPALI MAKARA SAYISINA bakıyor; bu yüzden tüm aktif makaralar gerekiyor.
      sql: `SELECT id, name, material, brand, colorName, colorHex, colorKey,
                   totalGrams, remainingGrams, openedAt
              FROM FilamentSpool WHERE isActive = 1`,
    },
    {
      // Eşik + izlenen/susturulan gruplar (masaüstüyle AYNI anahtarlar).
      sql: `SELECT key, value FROM AppSetting WHERE key LIKE 'filament%'`,
    },
    {
      // Yalnız KAYITLI ve açık yazıcılar: silinmiş bir yazıcının son durum satırı "hata"da
      // kalmışsa bildirimlerde sonsuza dek hayalet uyarı olarak duruyordu (masaüstüyle aynı kural).
      sql: `SELECT s.printerConfigId, s.name, s.status, s.statusMessage, s.productName, s.updatedAt
              FROM PrinterSnapshot s
              JOIN PrinterConfig c ON c.id = s.printerConfigId AND c.enabled = 1
             WHERE s.online = 1 AND s.status IN ('error', 'paused')`,
    },
    {
      // Kapatılan anlık uyarılar (iki telefon ortak) — bkz. lib/bildirim-gizle.
      sql: `SELECT value FROM AppSetting WHERE key = ?`,
      args: [GIZLI_AYAR_ANAHTARI],
    },
    {
      // Bu telefonun bildirim tercihi (kapattığı türler) — bkz. lib/bildirim-tercih.
      // `SELECT *`: masaüstü eski sürümse tercih kolonu yok; sorgu düşmesin, hepsi açık sayılsın.
      sql: `SELECT * FROM PushToken`,
    },
    {
      sql: `SELECT id, severity FROM Notification
            WHERE acknowledgedAt IS NOT NULL AND type IN ('stock','site-stock','filament')`,
    },
  ]);
  /**
   * ⚠️ HATA ARTIK YUTULMUYOR (bilinçli değişiklik).
   *
   * Burada `.catch(() => boş satırlar)` vardı: ağ koptuğunda sorgu sessizce boş dönüyor ve ekran
   * "0 uyarı" gösteriyordu. Kullanıcı bunu "her şey yolunda" diye okuyordu — oysa stoğu biten
   * ürün de, hata veren yazıcı da orada duruyordu. Uyarı ekranının yalan söylemesi, hiç
   * göstermemesinden daha kötü. Hata artık çağırana çıkıyor; ekran "Bağlantı yok — tekrar dene"
   * gösteriyor (bkz. components/ConnectionError).
   */

  const alerts: AppAlert[] = [];

  // 1) Kalıcı bildirimler (okunana dek görünür; masaüstü zil + mobil aynı kaynağı okur).
  for (const raw of persistentRes.rows as unknown as {
    id: string;
    type: string;
    severity: string;
    title: string;
    body: string;
    href: string | null;
    createdAt: string | null;
  }[]) {
    const sev: Severity =
      raw.severity === "critical" || raw.severity === "warning" || raw.severity === "success"
        ? raw.severity
        : "warning";
    alerts.push({
      id: raw.id,
      type: raw.type.startsWith("printer") ? "print"
        : raw.type === "stock" || raw.type === "site-stock" ? "stock"
        : raw.type === "filament" || raw.type === "spool" ? "filament" : "order",
      severity: sev,
      title: raw.title,
      body: raw.body,
      productId: raw.href?.match(/^\/products\/(.+)$/)?.[1] ?? null,
      route: mobileRoute(raw.href),
      persistent: true,
      hamTip: raw.type,
      createdAt: parseDbDate(raw.createdAt)?.getTime() ?? null,
    });
  }

  // 2) Anlık: düşük stok
  for (const p of stockRes.rows as unknown as { id: string; name: string; stock: number }[]) {
    const crit = p.stock <= 0;
    alerts.push({
      id: `stock-${p.id}`,
      type: "stock",
      severity: crit ? "critical" : "warning",
      title: crit ? "Stok bitti" : "Stok kritik",
      body: `${p.name} — ${crit ? "0" : p.stock} adet`,
      productId: p.id,
      route: `/product/${p.id}`,
      persistent: false,
      createdAt: null,
    });
  }

  // 3) Anlık: filament — v37 GRUP bazlı (masaüstüyle AYNI ortak fonksiyon → birebir aynı metin
  //    ve sayı; `npm run check-core` iki kopyanın ayrışmasını CI'da durdurur).
  try {
    const settings: Record<string, string> = {};
    for (const row of filamentSettingsRes.rows as unknown as { key: string; value: string }[]) {
      settings[row.key] = row.value;
    }
    const spools = spoolRes.rows as unknown as SpoolLike[];
    // Ayar okuma kuralı çekirdekte TEK yerde (masaüstü sunucu ve Filament sayfasıyla aynı).
    const filamentAlerts = buildFilamentAlerts(groupSpools(spools), filamentAyarlariniCoz(settings));
    for (const a of filamentAlerts) {
      alerts.push({
        id: a.id,
        type: "filament",
        severity: a.severity,
        title: a.title,
        body: a.body,
        productId: null,
        route: "/spools",
        persistent: false,
        createdAt: null,
      });
    }
  } catch (e) {
    // Filament bloğu patlarsa stok/yazıcı/sipariş uyarıları kaybolmasın.
    console.warn("[notifications] filament uyarıları üretilemedi:", e);
  }

  // 4) Anlık: yazıcı CANLI sorun durumu (error/paused) — id yazıcı config id'siyle (ad çakışmaz).
  for (const pr of printRes.rows as unknown as {
    printerConfigId: string;
    name: string;
    status: string;
    statusMessage: string | null;
    productName: string | null;
    updatedAt: string | number | null;
  }[]) {
    const at = parseDbDate(pr.updatedAt)?.getTime();
    if (at == null || Math.abs(Date.now() - at) > YAZICI_BAYAT_MS) continue;
    const err = pr.status === "error";
    // Başlık nedeni söyler ("Filament bitti"); gövde yazıcı + ürün + yazıcının kendi cümlesi.
    const neden = kisaNeden(pr.statusMessage);
    const iptal = neden === "Baskı iptal edildi";
    const body = yaziciUyariMetni(pr);
    alerts.push({
      id: `printer-${pr.printerConfigId}-${pr.status}`,
      type: "print",
      severity: err && !iptal ? "critical" : "warning",
      title: iptal ? neden : (neden ?? (err ? "Baskı hatayla durdu" : "Baskı duraklatıldı")),
      body,
      productId: null,
      route: "/printers",
      persistent: false,
      createdAt: null,
    });
  }

  // Kapatılmış anlık uyarılar (metni değişmediyse) gizli — zil sayısı da onlarsız.
  const gizli = gizliHaritaOku(
    (gizliRes?.rows as unknown as { value: string | null }[] | undefined)?.[0]?.value ?? null
  );
  // Bu telefonda kapatılan türler (Bildirimler → tercih çipleri ya da masaüstü Ayarlar).
  const kapali = kapaliTurler(
    kendiKaydim((pushRes?.rows ?? []) as unknown as PushSatiri[], bilinenPushToken(), cihazKimligi())
  );
  const read = new Map((readRes?.rows ?? []).map((row) => [String(row.id), row.severity]));
  const merged = bildirimleriBirlestir(alerts.filter((a) => !a.persistent), alerts.filter((a) => a.persistent), (a) => a.hamTip);
  const gorunen = merged.filter(
    (a) =>
      read.get(a.id) !== a.severity &&
      (a.persistent || !gizliMi(gizli, a)) &&
      !telefondaKapali({ id: a.id, type: a.hamTip ?? a.type }, kapali)
  );
  gorunen.sort(bildirimSirasi);
  const critical = gorunen.filter((a) => a.severity === "critical").length;
  const success = gorunen.filter((a) => a.severity === "success").length;
  return {
    alerts: gorunen,
    counts: { total: gorunen.length, critical, warning: gorunen.length - critical - success },
    anlikKimlikler: alerts.filter((a) => !a.persistent).map((a) => a.id),
  };
}

/**
 * Masaüstü bildirim yolunu MOBİL rotaya çevir.
 *
 * Kalıcı bildirimler masaüstü tarafından yazılıyor ve masaüstü yollarını taşıyor
 * (`/products/<id>`, `/spools?g=pla__siyah`, `/printers`). Telefonda rota adları farklı;
 * çeviremediğimiz yol için null döneriz — bildirimi yanlış ekrana götürmektense
 * dokunulamaz bırakmak daha dürüst.
 */
export function mobileRoute(href: string | null | undefined): string | null {
  if (!href) return null;
  const yol = href.split("?")[0];
  const urun = yol.match(/^\/products\/(.+)$/);
  if (urun) return `/product/${urun[1]}`;
  if (yol.startsWith("/spools")) return "/spools";
  if (yol.startsWith("/printers")) return "/printers";
  if (yol.startsWith("/orders")) return "/orders";
  if (yol.startsWith("/planner")) return "/planner";
  return null;
}

/**
 * Uyarıları kapat: kalıcılar veritabanında "okundu" (masaüstü ziliyle AYNI tablo, iki cihazda
 * birden düşer), anlıklar metniyle
 * gizlenir (iki telefon ortak; durum değişince yeniden görünür — bkz. lib/bildirim-gizle).
 * `anlikKimlikler`: şu an hesaplanan tüm anlık uyarılar — çözülmüş sorunların kaydı budanır.
 */
export async function bildirimleriKapat(
  kapatilacak: readonly AppAlert[],
  anlikKimlikler: readonly string[]
): Promise<void> {
  const kalicilar = [...new Set(kapatilacak.flatMap((a) => a.persistent ? [a.id] : a.olayId ? [a.olayId] : []))];
  const anliklar = kapatilacak.filter((a) => !a.persistent);
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  for (let i = 0; i < kalicilar.length; i += 400) {
    const ids = kalicilar.slice(i, i + 400);
    stmts.push({
      sql: `UPDATE Notification SET acknowledgedAt = ? WHERE acknowledgedAt IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
      args: [toDbDate(new Date()), ...ids],
    });
  }
  if (anliklar.length > 0) {
    const mevcut = new Set([...anlikKimlikler, ...anliklar.map((a) => a.id)]);
    const ek = gizliHaritaGuncelle({}, anliklar, mevcut);
    // Haritayı işlem içinde birleştir. Başka telefondan gelen bir kapatma,
    // önce oku / sonra tümünü yaz yarışıyla kaybolmasın.
    stmts.push({
      sql: `INSERT INTO AppSetting (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = (
              WITH yeni AS (SELECT key, value, id FROM json_each(excluded.value)),
              onceki AS (SELECT key, value, id FROM json_each(CASE WHEN json_valid(AppSetting.value) THEN AppSetting.value ELSE '{}' END)
                         WHERE type = 'text' AND key IN (SELECT value FROM json_each(?))
                           AND key NOT IN (SELECT key FROM yeni)),
              secilen AS (SELECT key, value, id, 0 AS son FROM onceki UNION ALL
                          SELECT key, value, id, 1 AS son FROM yeni ORDER BY son DESC, id DESC LIMIT ?)
              SELECT json_group_object(key, value) FROM (SELECT key, value FROM secilen ORDER BY son, id)
            )`,
      args: [GIZLI_AYAR_ANAHTARI, JSON.stringify(ek), JSON.stringify([...mevcut]), GIZLI_AZAMI],
    });
  }
  if (stmts.length > 0) await writeBatch(stmts);
}
