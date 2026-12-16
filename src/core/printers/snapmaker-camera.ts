/**
 * SNAPMAKER U1 KAMERASI.
 *
 * U1'in kamerası standart Moonraker/crowsnest yolunda DEĞİL: `/webcam/` adresi nginx'te
 * tanımlı ama her koşulda 502 veriyor (boştayken de, baskı sürerken de ölçüldü). Kamera
 * bunun yerine Moonraker'ın dosya yolundan tek bir kare olarak sunuluyor:
 *
 *   GET /server/files/camera/monitor.jpg
 *
 * ⚠️ KAMERA BOŞTA UYUYOR. Kimse istemezse kare tazelenmeyi bırakıyor ve adres son (bayat)
 * görüntüyü döndürmeye devam ediyor — yani "200 + JPEG" almak canlı olduğu anlamına gelmez.
 * Uyandırmak için Moonraker'ın WebSocket'ine şu istek gönderilmeli ve periyodik olarak
 * TEKRARLANMALI:
 *
 *   {"jsonrpc":"2.0","method":"camera.start_monitor","params":{"domain":"lan","interval":0}}
 *
 * Yazıcı `notify_camera_status_change` ile `monitoring: true` diye yanıtlıyor.
 *
 * ÖLÇÜLDÜ (23 Ağu 2026, gerçek cihazda): uyandırıldıktan sonra kare ~480 ms'de bir değişiyor
 * (≈2,1 fps), tek istek ~51 ms sürüyor, kare ~80-88 KB. Bu yüzden 480 ms'de bir çekiyoruz —
 * daha sık çekmek AYNI kareyi tekrar indirmek ve yazıcıyı boşuna yormak olurdu.
 *
 * Kaynak: SimplyPrint'in U1 kamera kılavuzu ve Snapmaker forumundaki topluluk çalışmaları.
 */
import crypto from "node:crypto";
import { moonrakerBase } from "./moonraker";

/** Kare adresi — hem 7125 hem 80 üzerinden çalışıyor (nginx aynı yere veriyor). */
function kareUrl(host: string, port: number): string {
  return `${moonrakerBase(host, port)}/server/files/camera/monitor.jpg`;
}

/** Kamera uyanıkken kare dosyası JPEG olarak duruyor mu? */
async function kareHazir(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  const ctrl = new AbortController();
  const zaman = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(kareUrl(host, port), {
      signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
    });
    if (!r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) {
      await r.body?.cancel();
      return false;
    }
    const b = Buffer.from(await r.arrayBuffer());
    return b.length > 3 && b[0] === 0xff && b[1] === 0xd8;
  } catch {
    return false;
  } finally {
    clearTimeout(zaman);
  }
}

/** Moonraker'da "camera" dosya kökü var mı? (U1'in kamerası orada — uyurken de durur.) */
async function kameraKokuVar(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  const ctrl = new AbortController();
  const zaman = setTimeout(() => ctrl.abort(), 3000);
  try {
    const r = await fetch(`${moonrakerBase(host, port)}/server/files/roots`, {
      signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
    });
    if (!r.ok) {
      await r.body?.cancel();
      return false;
    }
    const j = (await r.json()) as { result?: unknown } | unknown[];
    const kokler = Array.isArray(j) ? j : (j as { result?: unknown }).result;
    return Array.isArray(kokler) && kokler.some((k) => (k as { name?: unknown })?.name === "camera");
  } catch {
    return false;
  } finally {
    clearTimeout(zaman);
  }
}

/**
 * Bu yazıcıda kamera var mı?
 *
 * ⚠️ Kare dosyasına bakmak YETMEZ (ölçüldü 23 Eyl 2026, iki U1'de, 1.6 ve 2.0 yazılımı): kamera
 * uyurken `monitor.jpg` SİLİNİYOR (404). Eski kontrol yalnız ona baktığı için kamera düğmesi
 * "Bu yazıcıda kamera bulunamadı" diye sönük kalıyordu — kamerayı da uyandıran kimse olmadığı
 * için sonsuza dek. Uyurken de duran "camera" dosya kökü kameranın varlığını söyler; akış
 * açılınca kamera uyandırılır.
 */
export async function snapmakerKameraVar(host: string, port: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (await kareHazir(host, port, signal)) return true;
  return !signal?.aborted && kameraKokuVar(host, port, signal);
}

export interface KameraAkisi {
  durdur: () => void;
}

/** Uyandırma isteğinin tekrar aralığı — yazıcı bu gelmezse kamerayı uykuya alıyor. */
const UYANDIRMA_MS = 8_000;
/** Kare çekme aralığı — ölçülen tazelenme hızıyla aynı (daha sık çekmek boşuna). */
const KARE_MS = 480;
/**
 * Uyandırma komutundan sonra ilk kare bu süre içinde gelmezse akış hatayla biter. Ölçülen:
 * 1,5-2 sn. Sınır olmadan kamera hiç uyanmadığında pencere sonsuza dek "açılıyor" kalıyordu.
 */
const ILK_KARE_SINIRI_MS = 15_000;

/**
 * Canlı akış: kamerayı uyanık tutar ve değişen her kareyi verir.
 *
 * `durdur()` çağrılınca uyandırma da durur → kamera kendiliğinden uykuya döner ve yazıcı
 * boşuna meşgul kalmaz.
 */
export function snapmakerKameraAkisi(
  host: string,
  port: number,
  onKare: (jpeg: Buffer) => void,
  onHata: (mesaj: string) => void,
): KameraAkisi {
  let kapandi = false;
  let sonHash = "";
  const kapatma = new AbortController();
  let kareSiniri: ReturnType<typeof setTimeout>;
  let soket: { close: () => void; send: (v: string) => void; on: (o: string, f: (...a: never[]) => void) => void; readyState: number } | null = null;
  let uyandirmaZamanlayici: ReturnType<typeof setInterval> | null = null;
  let kareZamanlayici: ReturnType<typeof setTimeout> | null = null;

  const bitir = (mesaj: string) => {
    if (kapandi) return;
    kapandi = true;
    temizle();
    onHata(mesaj);
  };

  const temizle = () => {
    clearTimeout(kareSiniri);
    kapatma.abort();
    if (uyandirmaZamanlayici) { clearInterval(uyandirmaZamanlayici); uyandirmaZamanlayici = null; }
    if (kareZamanlayici) { clearTimeout(kareZamanlayici); kareZamanlayici = null; }
    try { soket?.close(); } catch { /* zaten kapalı */ }
    soket = null;
  };

  const uyandir = () => {
    try {
      soket?.send(JSON.stringify({
        jsonrpc: "2.0",
        method: "camera.start_monitor",
        params: { domain: "lan", interval: 0 },
        id: Date.now() % 100000,
      }));
    } catch {
      /* soket düştüyse kare çekimi zaten bayatlığı fark eder */
    }
  };

  // WebSocket yalnız sunucuda ve yalnız gerektiğinde yüklenir (Moonraker'ın durum bağlantısıyla aynı desen).
  void (async () => {
    try {
      const m = (await import("ws")) as unknown as { default?: new (url: string) => unknown };
      const WS = (m.default ?? (m as unknown as new (url: string) => unknown));
      if (kapandi) return;
      soket = new WS(`ws://${host}:${port}/websocket`) as unknown as typeof soket;
      soket!.on("open", (() => {
        if (kapandi || uyandirmaZamanlayici) return;
        uyandir();
        uyandirmaZamanlayici = setInterval(uyandir, UYANDIRMA_MS);
      }) as (...a: never[]) => void);
      // Bağlantı düşerse kare çekimi devam eder ama görüntü bayatlar; sessizce yalan
      // söylememek için akışı bitiriyoruz.
      soket!.on("error", (() => bitir("Kamera bağlantısı kurulamadı.")) as (...a: never[]) => void);
      soket!.on("close", (() => bitir("Kamera bağlantısı kapandı.")) as (...a: never[]) => void);
    } catch {
      bitir("Kamera bağlantısı kurulamadı.");
    }
  })();

  // İlk kareden sonra da kopuk, bozuk veya hep aynı görüntüde sonsuza kadar sorgulama.
  kareSiniri = setTimeout(() => bitir("Kameradan görüntü gelmiyor."), ILK_KARE_SINIRI_MS);
  const kareCek = async () => {
    if (kapandi) return;
    try {
      // Yanıt takılırsa döngü donar ve "görüntü gelmiyor" denetimleri hiç çalışmaz → 3 sn sınır.
      const r = await fetch(kareUrl(host, port), {
        signal: AbortSignal.any([kapatma.signal, AbortSignal.timeout(3_000)]),
      });
      if (r.ok) {
        const b = Buffer.from(await r.arrayBuffer());
        if (kapandi) return;
        if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8) {
          const h = crypto.createHash("md5").update(b).digest("hex");
          // Aynı kareyi tekrar yollamak bant genişliği israfı; tarayıcı da boşuna çizer.
          if (h !== sonHash) {
            sonHash = h;
            clearTimeout(kareSiniri);
            kareSiniri = setTimeout(() => bitir("Kameradan yeni görüntü gelmiyor."), 20_000);
            onKare(b);
          }
        }
      } else {
        // Uyurken kare dosyası YOK (404) — uyandırma birkaç saniye sürer, gövdeyi tüket ve bekle.
        await r.body?.cancel();
      }
    } catch {
      /* tek düşen istek akışı bitirmesin — bir sonraki tur dener */
    }

    if (!kapandi) kareZamanlayici = setTimeout(kareCek, KARE_MS);
  };
  void kareCek();

  return {
    durdur: () => {
      kapandi = true; // bilinçli kapatma: hata geri çağrısı tetiklenmesin
      temizle();
    },
  };
}
