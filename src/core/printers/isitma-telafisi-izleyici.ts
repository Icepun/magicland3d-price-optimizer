/**
 * ÖN ISITMA TELAFİSİ — çalışma zamanı (sorun ve hesap: ./isitma-telafisi).
 *
 * Relay her turda Moonraker yazıcılarını buraya bildirir; saniyelik döngü yalnız BELLEKTEKİ
 * kalıcı bağlantı durumunu okur (ağa çıkmaz). Ağa yalnız şu üç durumda çıkılır:
 *   1) baskıda iptal edilmiş parça VARSA, dosyanın kuyruğu bir kez okunur (ön ısıtma kullanılıyor mu?),
 *   2) kullanılıyorsa dosya bir kez akış hâlinde okunup plan çıkarılır (47 MB ≈ 20 sn),
 *   3) baskı hesaplanan noktaya gelince tek `M104` gönderilir (kafa değişimi başına bir kez).
 * İptal edilmiş parça yoksa hiçbir şey yapılmaz — normal baskıya dokunulmaz.
 *
 * Bu iş yalnız masaüstü uygulaması açıkken yapılır (yazıcılarla aynı ağdaki tek süreç o).
 * Uygulama kapalıysa yazıcı eskisi gibi bekler; bir şey bozulmaz.
 */
import { gucNesli } from "./guc-durumu";
import { processSingleton } from "./process-singleton";
import { wsDurumAl } from "./moonraker-ws";
import {
  moonrakerGcodeAkisi, moonrakerGcodeKuyrugu, moonrakerOnIsit, moonrakerPortu,
} from "./moonraker";
import {
  IsitmaPlanlayici, isitmaAtislari, onIsitmaKullaniyorMu,
  type IsitmaAtisi, type IsitmaPlani,
} from "./isitma-telafisi";

const TUR_MS = 1_000;
/**
 * Relay bu kadar süre bildirmezse yazıcı listeden çıkar (silindi / adresi değişti). UZUN tutuldu:
 * relay turu veritabanı takılınca dakikalarca atlanabiliyor; telafi veritabanına hiç ihtiyaç
 * duymuyor ve baskının ortasında susmamalı. Unutulmamış ama kapanmış bir kayıt ağa çıkmaz
 * (kalıcı bağlantı yoksa tur boş geçer).
 */
const UNUTMA_MS = 30 * 60_000;
/** Plan çıkarılamadıysa yeniden deneme aralığı. */
const YENIDEN_MS = 2 * 60_000;

type PlanDurumu = "yok" | "yukleniyor" | "hazir" | "gereksiz" | "hata";

interface Izlenen {
  host: string;
  port: number;
  sonBildirim: number;
  dosya: string | null;
  is: string;
  sira: number;
  planDurum: PlanDurumu;
  plan: IsitmaPlani | null;
  hataZamani: number;
  iptalAnahtari: string;
  atislar: IsitmaAtisi[];
  /** Gönderilmiş (ya da gönderilmekte olan) kafa değişimleri — M109 konumuyla. */
  gonderilen: Set<number>;
  /** Bu baskıda öne çekilen ısıtma sayısı + tahmini kazanılan süre — günlük için. */
  sayac: number;
}

const izlenenler = processSingleton("it_izlenenler", () => new Map<string, Izlenen>());
const dongu = processSingleton("it_dongu", () => ({ id: null as ReturnType<typeof setInterval> | null }));

/** Relay her turda çağırır — ucuz; döngüyü gerekirse başlatır. */
export function isitmaTelafisiniIzle(host: string, port: number): void {
  if (process.env.MLHUB_ISITMA_TELAFISI === "0") return;
  const k = `${host}:${port}`;
  const iz = izlenenler.get(k);
  if (iz) iz.sonBildirim = Date.now();
  else {
    izlenenler.set(k, {
      host, port, sonBildirim: Date.now(), dosya: null, is: "", sira: 0, planDurum: "yok", plan: null, hataZamani: 0,
      iptalAnahtari: "", atislar: [], gonderilen: new Set(), sayac: 0,
    });
  }
  if (!dongu.id) {
    dongu.id = setInterval(() => { for (const iz of izlenenler.values()) tur(iz); }, TUR_MS);
    // Süreç kapanırken döngü onu ayakta tutmasın.
    (dongu.id as { unref?: () => void }).unref?.();
  }
}

function sifirla(iz: Izlenen, dosya: string | null): void {
  if (iz.sayac > 0) {
    console.info(`[isitma-telafisi] ${iz.host} ${iz.dosya}: ${iz.sayac} kafa değişiminde ısıtma öne çekildi`);
  }
  iz.dosya = dosya;
  iz.sira = 0;
  iz.planDurum = "yok";
  iz.plan = null;
  iz.hataZamani = 0;
  iz.iptalAnahtari = "";
  iz.atislar = [];
  iz.gonderilen = new Set();
  iz.sayac = 0;
}

function tur(iz: Izlenen): void {
  if (Date.now() - iz.sonBildirim > UNUTMA_MS) {
    izlenenler.delete(`${iz.host}:${iz.port}`);
    if (!izlenenler.size && dongu.id) { clearInterval(dongu.id); dongu.id = null; }
    return;
  }
  const st = wsDurumAl(iz.host, moonrakerPortu(iz.host, iz.port));
  if (!st) return; // canlı bağlantı yok → bu tur pas (bekleme en kötü ihtimalle eskisi gibi olur)

  const ps = (st.print_stats ?? {}) as { state?: unknown; filename?: unknown; total_duration?: unknown };
  const vs = (st.virtual_sdcard ?? {}) as { file_position?: unknown };
  const eo = (st.exclude_object ?? {}) as { excluded_objects?: unknown };
  const durum = typeof ps.state === "string" ? ps.state : "";
  const dosya = typeof ps.filename === "string" && ps.filename ? ps.filename : null;

  // Aynı adla tekrarlanan baskı, önceki dosyanın bekleyen planını kullanmasın.
  const baslangic = typeof st.printStatsEventtime === "number" && typeof ps.total_duration === "number"
    ? Math.round((st.printStatsEventtime - ps.total_duration) * 1000) : null;
  const is = JSON.stringify([gucNesli(), dosya, baslangic]);
  if (is !== iz.is) {
    sifirla(iz, dosya);
    iz.is = is;
  }
  if (durum !== "printing" || !dosya) {
    // Baskı bitti/iptal → aynı adla yeniden basılsa da her şey baştan (dosya değişmiş olabilir).
    if (durum !== "paused" && iz.planDurum !== "yok") sifirla(iz, dosya);
    return;
  }
  const iptal = Array.isArray(eo.excluded_objects)
    ? eo.excluded_objects.filter((x: unknown): x is string => typeof x === "string")
    : [];
  if (!iptal.length) return;

  if (iz.planDurum === "yok" || (iz.planDurum === "hata" && Date.now() - iz.hataZamani > YENIDEN_MS)) {
    void planYukle(iz, dosya);
    return;
  }
  if (iz.planDurum !== "hazir" || !iz.plan) return;

  const anahtar = [...iptal].map((a) => a.toUpperCase()).sort().join("|");
  if (anahtar !== iz.iptalAnahtari) {
    iz.iptalAnahtari = anahtar;
    iz.sira = 0;
    // Döngü konuma göre erken çıkıyor → atış konumuna göre SIRALI olmalı (çok kafada sıra karışabilir).
    iz.atislar = isitmaAtislari(iz.plan, iptal).sort((a, b) => a.atisPos - b.atisPos);
  }
  const fp = typeof vs.file_position === "number" ? vs.file_position : null;
  if (fp == null) return;
  while (iz.sira < iz.atislar.length) {
    const a = iz.atislar[iz.sira];
    if (a.atisPos > fp) break;
    iz.sira++;
    if (fp >= a.onIsitmaPos || iz.gonderilen.has(a.m109Pos)) continue;
    iz.gonderilen.add(a.m109Pos);
    iz.sayac += 1;
    if (process.env.MLHUB_ISITMA_GUNLUK === "1") {
      console.info(`[isitma-telafisi] ${iz.host} T${a.kafa} → ${a.sicaklik} °C (konum ${fp}, değişim ${a.m109Pos}, kayıp ~${a.kayipSn})`);
    }
    /**
     * YENİDEN DENENMEZ. Klipper başka bir kafanın `M109` beklemesi sürerken gelen komutu o bekleme
     * bitene kadar kuyrukta tutar; istek zaman aşımına düşse de komut yazıcıda çalışır. Tekrar
     * göndermek aynı komutu kuyruğa yığardı. Gerçekten gitmediyse yazıcı yalnız eskisi gibi bekler.
     */
    moonrakerOnIsit(iz.host, iz.port, a.kafa, a.sicaklik).catch((e) => {
      console.warn(`[isitma-telafisi] ${iz.host} T${a.kafa} ısıtma isteği yanıtsız:`, e instanceof Error ? e.message : e);
    });
  }
}

async function planYukle(iz: Izlenen, dosya: string): Promise<void> {
  iz.planDurum = "yukleniyor";
  const baski = iz.gonderilen;
  const guncel = () => iz.gonderilen === baski && izlenenler.get(`${iz.host}:${iz.port}`) === iz;
  const bas = Date.now();
  try {
    const kuyruk = await moonrakerGcodeKuyrugu(iz.host, iz.port, dosya);
    if (!guncel()) return;
    if (!onIsitmaKullaniyorMu(kuyruk)) { iz.planDurum = "gereksiz"; return; }
    const planlayici = new IsitmaPlanlayici();
    const bayt = await moonrakerGcodeAkisi(iz.host, iz.port, dosya, (b) => planlayici.besle(b));
    if (!guncel()) return; // indirme sürerken baskı değişti
    const plan = planlayici.bitir();
    iz.plan = plan;
    iz.planDurum = plan.degisimler.length ? "hazir" : "gereksiz";
    iz.iptalAnahtari = "";
    console.info(
      `[isitma-telafisi] ${iz.host} ${dosya}: ${(bayt / 1e6).toFixed(1)} MB ${((Date.now() - bas) / 1000).toFixed(1)} sn'de okundu, ` +
      `${plan.degisimler.length} kafa değişimi`,
    );
  } catch (e) {
    if (!guncel()) return;
    iz.planDurum = "hata";
    iz.hataZamani = Date.now();
    console.warn(`[isitma-telafisi] ${iz.host} ${dosya} okunamadı:`, e instanceof Error ? e.message : e);
  }
}

/** Testler için. */
export function isitmaTelafisiSifirla(): void {
  if (dongu.id) { clearInterval(dongu.id); dongu.id = null; }
  izlenenler.clear();
}
