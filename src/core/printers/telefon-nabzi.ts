import { gucNesli, turGuncel } from "./guc-durumu";
import { AKTIF_KOMUT, SURESI_DOLAN_KOMUT } from "./command-queue";
import { remotePrisma } from "@/lib/prisma";
import { processSingleton } from "./process-singleton";

/**
 * TELEFON NABZI — "telefondan bekleyen iş var mı?" sorusunun TEK sorgusu.
 *
 * ── 19 Kas 2026 denetimi ─────────────────────────────────────────────────────────────────────
 * Aynı soruyu üç ayrı zamanlayıcı soruyordu ve neredeyse her seferinde cevap "yok"tu:
 *   - kamera isteği   3 sn'de bir  (günde 7.500 sorgu)
 *   - etiket isteği   5 sn'de bir  (günde 9.900 sorgu)
 *   - baskı komutu   10 sn'de bir  (günde 4.800 sorgu)
 * Hepsi arka plan şeridinde, relay'in yazmalarıyla aynı kuyrukta.
 *
 * Şimdi 3 sn'de bir TEK küçük sayım sorgusu çalışır; yalnız sayısı sıfırdan büyük olan işin
 * kendi (ayrıntı) sorgusu tetiklenir. Kamera aynı hızda fark edilir (≤3 sn); etiket ve komut
 * DAHA HIZLI (5 ve 10 sn yerine ≤3 sn).
 *
 * Sayım desteklenmiyorsa dinleyiciler kendi sorgularına döner. Bağlantı hatasında
 * aynı sunucuya üç ayrı sorgu daha çıkmaz. Sonraki 3 saniyelik yoklama korunur.
 */
export interface TelefonNabzi {
  kamera: number;
  etiket: number;
  komut: number;
  komutTemizle: boolean;
}

export const NABIZ_MS = 3_000;

export function nabizSql(): string {
  return `SELECT
    (SELECT COUNT(*) FROM "PrinterCamera" WHERE "wantedUntilMs" > ?1) AS "kamera",
    (SELECT COUNT(*) FROM "LabelPrintRequest" WHERE "status" = 'pending') AS "etiket",
    COUNT(CASE WHEN status = 'pending' THEN 1 END) AS "komut",
    COALESCE(MAX(${SURESI_DOLAN_KOMUT}), 0) AS "komutTemizle"
    FROM "PrintCommand" WHERE ${AKTIF_KOMUT}`;
}

type Dinleyici = (nabiz: TelefonNabzi | null) => void | Promise<void>;

const durum = processSingleton("telefon_nabzi", () => ({
  basladi: false,
  turda: null as number | null,
  /** Son TAMAMLANAN tur (başarılı ya da değil) — relay "nabız yaşıyor mu" diye bakar. */
  sonAt: 0,
  dinleyiciler: new Map<string, Dinleyici>(),
}));

/** Bir iş türünü nabza bağla. Aynı adla yeniden bağlamak öncekinin yerine geçer. */
export function nabizDinle(ad: string, dinleyici: Dinleyici): void {
  durum.dinleyiciler.set(ad, dinleyici);
}

/** Son turun bittiği an (epoch-ms); hiç tur dönmediyse 0. */
export function nabizSonAt(): number {
  return durum.sonAt;
}

// Prisma, libSQL ve fetch hatayı farklı katmanlara koyabilir. Tanımadığımız
// bir hata (özellikle eksik tablo/kolon) bağımsız sorguları engellemesin.
function baglantiKesildi(hata: unknown): boolean {
  for (let i = 0; i < 5 && hata && typeof hata === "object"; i++) {
    const e = hata as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; meta?: { message?: unknown } };
    if (e.name === "AbortError" || e.name === "TimeoutError") return true;
    const bilgi = [e.code, e.message, e.meta?.message].filter(v => typeof v === "string").join(" ");
    if (/\b(?:ENOTFOUND|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|P1001|P1002|P1017|fetch failed)\b/i.test(bilgi)) return true;
    hata = e.cause;
  }
  return false;
}

/** null: her işi ayrı kontrol et. undefined: sunucuya erişilemedi, bir sonraki turu bekle. */
export async function telefonNabziOku(simdi: number): Promise<TelefonNabzi | null | undefined> {
  try {
    const satirlar = await remotePrisma.$queryRawUnsafe<Record<string, unknown>[]>(nabizSql(), simdi);
    const s = satirlar[0];
    if (!s) return null;
    return {
      kamera: Number(s.kamera ?? 0), etiket: Number(s.etiket ?? 0),
      komut: Number(s.komut ?? 0), komutTemizle: Number(s.komutTemizle ?? 0) === 1,
    };
  } catch (hata) {
    return baglantiKesildi(hata) ? undefined : null;
  }
}

/** Tek tur: sayımı oku, dinleyicilere dağıt. Dinleyiciler BEKLENMEZ — uzun süren bir iş
 *  (etiket basımı, kamera oturumu açma) diğerlerinin fark edilmesini geciktirmesin; her
 *  dinleyicinin kendi "önceki bitmeden başlama" koruması var. */
export async function nabizTuru(): Promise<void> {
  // Uyku/askı korumasındayken veritabanına dokunma (relay ile aynı kural).
  const nesil = gucNesli();
  if (!turGuncel(nesil) || durum.turda === nesil) return;
  durum.turda = nesil;
  try {
    const nabiz = await telefonNabziOku(Date.now());
    if (nabiz === undefined || !turGuncel(nesil)) return;
    for (const dinleyici of durum.dinleyiciler.values()) {
      try {
        void Promise.resolve(dinleyici(nabiz)).catch(() => {
          /* dinleyici kendi hatasını yönetir; nabız durmaz */
        });
      } catch {
        /* eşzamanlı fırlatan dinleyici de nabzı durdurmaz */
      }
    }
  } finally {
    if (turGuncel(nesil)) durum.sonAt = Date.now();
    if (durum.turda === nesil) durum.turda = null;
  }
}

/** Nabzı başlat (süreçte bir kez; birden çok yerden çağrılabilir). */
export function startTelefonNabzi(): void {
  if (durum.basladi) return;
  durum.basladi = true;
  const zamanlayici = setInterval(() => {
    void nabizTuru().catch(() => {
      /* sonraki tur dener */
    });
  }, NABIZ_MS);
  zamanlayici.unref?.();
}

/** Testler için. */
export function nabizSifirla(): void {
  durum.dinleyiciler.clear();
  durum.sonAt = 0;
  durum.turda = null;
}
