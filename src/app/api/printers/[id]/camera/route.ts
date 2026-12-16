import { NextRequest, NextResponse } from "next/server";
import { snapmakerKameraVar, snapmakerKameraAkisi } from "@/core/printers/snapmaker-camera";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { printerCfgCached } from "@/core/printers/config-cache";
import { bambuKameraAkisi } from "@/core/printers/bambu-camera";
import { kameraAbone, type KameraKaynagi } from "@/core/printers/camera-hub";
import { moonrakerBase } from "@/core/printers/moonraker";
import { aktarimSuruyor } from "@/core/printers/transfer-state";

export const dynamic = "force-dynamic";

/**
 * CANLI KAMERA — Bambu ve Moonraker yazıcılar için tek uç.
 *
 * Tarayıcıya `multipart/x-mixed-replace` (MJPEG) gönderiliyor: `<img src="…">` bunu doğrudan
 * oynatıyor, ek kütüphane ya da video kod çözücü gerekmiyor. Pencere kapanınca tarayıcı
 * bağlantıyı düşürüyor, biz de yazıcıyla olan bağlantıyı hemen kapatıyoruz.
 *
 * ⚠️ AÇIK KALDIĞI SÜRECE YAZICIYA YÜK BİNER. Bugün (21 Ağu 2026) Snapmaker U1'in aktarım
 * sırasında ağdan düştüğünü ölçtük; sebebi kartın üstüne bindirdiğimiz ek sorgulardı.
 * Bu yüzden kamera akışı: (a) yalnız pencere açıkken çalışır, (b) dosya aktarımı sürerken
 * hiç başlamaz.
 *
 * `?bilgi=1` → yalnız "bu yazıcıda kamera var mı" sorusunu yanıtlar (akış açmaz).
 */

type Cfg = { id: string; enabled: boolean; type: string; brand: string | null; host: string; port: number; accessCode: string | null; serial: string | null };

/** Moonraker kamerası VAR MI — nginx `/webcam/` yolunu tanıyor ama servis kapalı olabilir. */
const moonrakerKameraOnbellek = new Map<string, { at: number; var: boolean }>();
const KAMERA_TTL_MS = 60_000;

async function moonrakerKameraVar(host: string, port: number, signal: AbortSignal): Promise<boolean> {
  const k = `${host}:${port}`;
  const hit = moonrakerKameraOnbellek.get(k);
  if (hit && Date.now() - hit.at < KAMERA_TTL_MS) return hit.var;

  // ÖNCE Snapmaker yolu: U1'in kamerası `/webcam/`de değil, Moonraker'ın dosya yolunda.
  if (await snapmakerKameraVar(host, port, signal)) {
    moonrakerKameraOnbellek.set(k, { at: Date.now(), var: true });
    return true;
  }

  if (signal.aborted || aktarimSuruyor(host)) return false;
  const ctrl = new AbortController();
  const zaman = setTimeout(() => ctrl.abort(), 2500);
  let sonuc = false;
  try {
    const r = await fetch(`${moonrakerBase(host, port)}/webcam/?action=snapshot`, {
      signal: AbortSignal.any([signal, ctrl.signal]),
    });
    // 502 = nginx yolu tanıyor ama kamera servisi çalışmıyor (U1'de baskı yokken böyle).
    sonuc = r.ok && (r.headers.get("content-type") || "").startsWith("image/");
    await r.body?.cancel().catch(() => {});
  } catch {
    sonuc = false;
  } finally {
    clearTimeout(zaman);
  }
  if (!signal.aborted && !aktarimSuruyor(host)) moonrakerKameraOnbellek.set(k, { at: Date.now(), var: sonuc });
  return sonuc;
}

const SINIR = "mlhubkamera";

function mjpegBasliklari(): HeadersInit {
  return {
    "Content-Type": `multipart/x-mixed-replace; boundary=${SINIR}`,
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Pragma: "no-cache",
    Connection: "close",
  };
}

/** Akışın ilk sınır satırı — her parça bunun ARDINDAN gelir. */
function acilis(): Uint8Array {
  return new Uint8Array(Buffer.from(`--${SINIR}\r\n`, "ascii"));
}

/**
 * Tek kareyi multipart parçasına sar — SINIR KARENİN HEMEN ARDINDAN gönderilir.
 *
 * ⚠️ NEDEN SONA: tarayıcı bir parçayı ancak bir SONRAKİ sınırı görünce "bitti" sayıp çiziyor.
 * Sınır eskiden parçanın BAŞINDAYDI; Bambu 2,5 sn'de bir kare gönderdiği için ilk görüntü
 * ancak ikinci kare gelince (~5 sn) çiziliyordu ve pencere o süre "açılıyor"da kalıyordu
 * (ölçüldü 23 Eyl 2026). Sınırı karenin sonuna koymak her kareyi GELDİĞİ AN gösterir.
 */
function parca(jpeg: Buffer): Uint8Array {
  const bas = Buffer.from(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`, "ascii");
  return Buffer.concat([bas, jpeg, Buffer.from(`\r\n--${SINIR}\r\n`, "ascii")]);
}

/**
 * Yayın merkezinden beslenen MJPEG akışı.
 *
 * Telefon aynı yazıcıyı izliyorsa (camera-relay) yazıcıya İKİNCİ bağlantı açılmaz; pencere
 * mevcut yayına katılır ve elde taze kare varsa onu hemen gösterir. Pencere kapanınca yalnız
 * bu abonelik bırakılır — kaynak, son izleyici de ayrılınca kapanır.
 */
function mjpegYayini(req: NextRequest, yaziciId: string, kaynak: KameraKaynagi): ReadableStream<Uint8Array> {
  // Okuyucu beklemiyorsa yalnız en yeni JPEG'i tut. Her abone kendi hızında
  // okur. Yavaş bir pencere için eski kareleri paketleyip biriktirme.
  let son: Buffer | null = null;
  let bekliyor = false;
  let kapandi = false;
  let birak: (() => void) | undefined;
  let kontrol: ReadableStreamDefaultController<Uint8Array>;

  const kapat = () => {
    if (kapandi) return;
    kapandi = true;
    req.signal.removeEventListener("abort", kapat);
    son = null;
    birak?.();
    birak = undefined;
    try { kontrol.close(); } catch { /* okuyucu zaten iptal etti */ }
  };
  const aktar = () => {
    if (!bekliyor || !son || kapandi) return;
    const kare = son;
    son = null;
    bekliyor = false;
    try { kontrol.enqueue(parca(kare)); } catch { kapat(); }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      kontrol = controller;
      if (req.signal.aborted) return kapat();
      kontrol.enqueue(acilis());
      birak = kameraAbone(yaziciId, kaynak, {
        onKare(jpeg) {
          if (kapandi) return;
          son = jpeg;
          aktar();
        },
        onHata: kapat,
      });
      if (req.signal.aborted) kapat();
      else req.signal.addEventListener("abort", kapat, { once: true });
    },
    pull() {
      bekliyor = true;
      aktar();
    },
    cancel: kapat,
  }, { highWaterMark: 0 });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const cfg = await printerCfgCached<Cfg>(id);
    if (req.signal.aborted) return new Response(null, { status: 204 });
    if (!cfg || cfg.enabled === false) {
      return NextResponse.json({ error: "Yazıcı bulunamadı veya devre dışı." }, { status: 404 });
    }

    const bambu = cfg.type === "bambu" || (cfg.brand || "").toLowerCase() === "bambu";
    const bilgi = req.nextUrl.searchParams.get("bilgi") === "1";

    if (bilgi) {
      /**
       * Düğme HER ZAMAN çiziliyor; kamera yoksa sönük duruyor. O yüzden "yok" cevabı yetmez,
       * kullanıcıya NEDEN olmadığını da söylemeliyiz — sönük bir düğmeye tıklayıp hiçbir şey
       * olmaması en sinir bozucu hâli.
       */
      if (bambu) {
        const varMi = !!(cfg.accessCode && cfg.serial);
        return NextResponse.json({
          var: varMi,
          neden: varMi ? null : "Bu yazıcı için erişim kodu girilmemiş.",
        });
      }
      const aktarimBilgisi = () => NextResponse.json({
        var: false, aktarim: true, neden: "Dosya aktarımı bitince kamera kontrol edilecek.",
      });
      if (aktarimSuruyor(cfg.host)) return aktarimBilgisi();
      const varMi = await moonrakerKameraVar(cfg.host, cfg.port, req.signal);
      if (aktarimSuruyor(cfg.host)) return aktarimBilgisi();
      return NextResponse.json({
        var: varMi,
        neden: varMi ? null : "Bu yazıcıda kamera bulunamadı.",
      });
    }

    // Dosya aktarımı sürerken kamera açma — yazıcıyı o an meşgul etmemek öğrenilmiş bir ders.
    const aktarimHatasi = () => NextResponse.json(
      { error: "Dosya aktarılırken kamera açılamıyor. Aktarım bitince tekrar dene." },
      { status: 409 },
    );
    if (aktarimSuruyor(cfg.host)) return aktarimHatasi();

    if (bambu) {
      if (!cfg.accessCode) {
        return NextResponse.json({ error: "Bu yazıcı için erişim kodu girilmemiş." }, { status: 400 });
      }
      const kod = cfg.accessCode;
      const host = cfg.host;

      const akis = mjpegYayini(
        req,
        cfg.id,
        (onKare, onHata) => bambuKameraAkisi(host, kod, onKare, onHata),
      );
      return new Response(akis, { headers: mjpegBasliklari() });
    }

    // ── Snapmaker U1: kamerayı uyanık tutup kareleri biz birleştiriyoruz ──
    const snapmaker = await snapmakerKameraVar(cfg.host, cfg.port, req.signal);
    if (req.signal.aborted) return new Response(null, { status: 204 });
    // Kamera tespiti birkaç saniye sürebilir. Bu arada yükleme başlamış olabilir.
    if (aktarimSuruyor(cfg.host)) return aktarimHatasi();
    if (snapmaker) {
      const host = cfg.host;
      const port = cfg.port;
      // Pencere kapanınca (ve telefon da izlemiyorsa) uyandırma durur → kamera uykuya döner.
      const akis = mjpegYayini(
        req,
        cfg.id,
        (onKare, onHata) => snapmakerKameraAkisi(host, port, onKare, onHata),
      );
      return new Response(akis, { headers: mjpegBasliklari() });
    }

    // ── Diğer Moonraker yazıcılar: kendi MJPEG akışını aynen geçir ──
    const yukari = await fetch(`${moonrakerBase(cfg.host, cfg.port)}/webcam/?action=stream`, {
      signal: req.signal,
    }).catch(() => null);

    if (!yukari || !yukari.ok || !yukari.body) {
      await yukari?.body?.cancel().catch(() => {});
      return NextResponse.json(
        { error: "Kamera görüntüsü alınamadı. Yazıcının kamerası kapalı olabilir." },
        { status: 502 },
      );
    }
    return new Response(yukari.body, {
      headers: {
        "Content-Type": yukari.headers.get("content-type") || `multipart/x-mixed-replace; boundary=${SINIR}`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    });
  } catch (error) {
    return jsonError(error);
  }
}
