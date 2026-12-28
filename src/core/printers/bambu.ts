/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Bambu Lab LAN MQTT adaptörü — A1 / A1 Combo (ve P/X serisi).
 * Protokol OpenBambuAPI'den doğrulandı:
 *   Bağlantı: mqtts://<ip>:8883  (TLS self-signed → rejectUnauthorized:false)
 *   Kullanıcı: "bblp"  ·  Şifre: yazıcı LAN access code
 *   Subscribe: device/<serial>/report   ·  Publish: device/<serial>/request
 *   Tam durum: { pushing: { sequence_id:"0", command:"pushall", version:1, push_target:1 } }
 *   Kontrol:   { print: { sequence_id:"0", command:"pause|resume|stop", param:"" } }  (QoS 1)
 *   Durum (print.*): gcode_state, mc_percent, mc_remaining_time (DAKİKA),
 *                    layer_num, total_layer_num, nozzle_temper, bed_temper,
 *                    nozzle_target_temper, bed_target_temper, subtask_name / gcode_file
 *
 * MQTT kalıcı bir bağlantı olduğu için, polled API route'unda her seferinde
 * yeniden bağlanmak yerine MODÜL DÜZEYİNDE bir bağlantı havuzu tutulur (Next
 * server Electron main'de tek instance → singleton kalıcı). Yazıcı sürekli
 * "report" push'lar; route sadece bellekteki son durumu okur.
 */
import { amsDurumunuCoz, makaraIsisi, makaraKomutu, type MakaraAdimi } from "./bambu-makara";
import { iptalKaydiAl, iptalKaydiYaz } from "./bambu-iptal-kaydi";
import type { SilmeIlerlemesi, SilmeSonucu } from "./silme-sonucu";
import mqtt, { type MqttClient } from "mqtt";
import * as tls from "node:tls";
import { gucNesli, komutNesliniDogrula } from "./guc-durumu";
import { processSingleton } from "./process-singleton";
import { hedefiDogrula } from "../printer-command";
import type { PrintTrace } from "./print-start";
import { bambuIsEslesiyor, bitisBeklemesiMs, isBittiMi, type BaslatmaOncesi } from "./bambu-baslatma";
import { bambuHataAciklamasi, bambuHataKodu, bambuModelOneki, hmsAciklamasi } from "./bambu-hms";
import { uyariKisalt } from "../yazici-uyari";
import { BAMBU_FILAMENT_PROFILI, renkKodu } from "./filament-tipleri";
import {
  atlamaBeklet, atlamaGonderildi, atlamaGorunumu, atlamaRaporuIsle, atlamaYaniti, dizinGerekli,
  yazdiriyorMu, yeniAtlamaDurumu, type AtlamaDurumu, type AtlamaGorunumu, type SatirDizini,
} from "./bambu-atlama";
import * as net from "node:net";
import crypto from "node:crypto";
import { printDigest } from "@/lib/print-download";

export interface BambuStatus {
  online: boolean;
  /** Aynı dosyanın iki ayrı baskısı için iki ayrı anahtar. */
  jobKey?: string;
  /**
   * Yazıcının son raporundan bu yana geçen süre (ms). Bağlantı açık ama yazıcı susmuşsa (Bambu
   * Studio bağlandı → "son bağlanan kazanır") kart bunu "bilgi X sn önce" diye söyler.
   */
  raporYasiMs?: number | null;
  gcodeState: string | null;
  percent: number; // 0..100
  remainingSec: number | null;
  /** Baskının gerçekten başladığı an (print.gcode_start_time, unix sn) — geçen süre için. */
  startedAtMs: number | null;
  layerNum: number | null;
  totalLayerNum: number | null;
  nozzle: number;
  nozzleTarget: number;
  bed: number;
  bedTarget: number;
  filename: string | null;
  printError: number | null; // print.print_error (0 = sorun yok)
  /** print_error'ın üreticideki açıklaması ("AMS lite filamenti tükendi. …") — kod tanınmıyorsa null. */
  printErrorText: string | null;
  hmsCount: number; // print.hms[] uzunluğu (aktif uyarı sayısı)
  hmsCodes: string[]; // print.hms[] → okunur HMS kodları (ör. "0700-8001-0002-0008")
  /** Panele düşecek uyarılar — sade Türkçe metin + ham kod (MADDE 14). */
  warnings: BambuWarning[];
  /** Hız profili (1 sessiz · 2 standart · 3 hızlı · 4 çok hızlı). Bilinmiyorsa null. */
  speedLevel: number | null;
  /** AMS'te o an takılı slot (tray_now). 254/255 = harici makara. */
  activeTray: number | null;
  /** Kafada filament var mı (AMS'ten ya da dış makaradan). Bilinmiyorsa null. */
  kafadaFilament?: boolean | null;
  /** Kartın boyutu ve boş alanı (bayt); yazıcı bildirmiyorsa null. */
  kart?: { toplam: number; bos: number | null } | null;
  /** Işık: açık/kapalı; yazıcı bildirmiyorsa null. */
  isik?: boolean | null;
  /** Baskıları kendiliğinden videoya alıyor mu; bildirmiyorsa null. */
  kamerakaydi?: boolean | null;
  /** Duraklatma/hata NEDENİ — sade Türkçe (yoksa null). */
  statusReason: string | null;
}

export interface BambuWarning {
  /** "0700-8001-0002-0008" — üreticinin HMS kodu (destek araması için). */
  code: string;
  level: "fatal" | "serious" | "common" | "info";
  /** Son kullanıcıya gösterilecek kısa metin. */
  text: string;
}

/** Bambu HMS girişini ({attr,code}) okunur koda çevir: AAAA-BBBB-CCCC-DDDD (hex). */
function formatHms(attr: number, code: number): string {
  const h = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(4, "0");
  return `${h((attr >>> 16) & 0xffff)}-${h(attr & 0xffff)}-${h((code >>> 16) & 0xffff)}-${h(code & 0xffff)}`;
}

/**
 * Kod sözlükte YOKSA kullanılan genel cümleler (bkz. bambu-hms.ts — normalde resmi açıklama yazılır).
 *
 * ⚠️ Üreticinin "serious" (2) düzeyi "ciddi arıza" DEĞİL, "müdahale bekliyor" demek: filamentin
 * bitmesi de bu düzeyde. Eskiden "Yazıcı ciddi bir uyarı veriyor" yazıyordu; kullanıcı yazıcının
 * başına gidince makaranın bittiğini görüyordu. Gerçek donanım arızaları "fatal" (1) düzeyinde.
 */
const HMS_LEVEL_TEXT: Record<BambuWarning["level"], string> = {
  fatal: "Yazıcı durdu — donanım arızası bildiriyor",
  serious: "Yazıcı bir sorun bildiriyor",
  common: "Yazıcı uyarı veriyor",
  info: "Yazıcı bilgi veriyor",
};

/**
 * HMS kodunun ilk 2 hanesi hangi birimden geldiğini söyler — kullanıcıya ANLAMLI kısım budur.
 *
 * ⚠️ Eski eşleme dördünde de yanlıştı: 0300'e "AMS / filament" diyordu. 23 Eyl 2026'da AMS'si
 * olmayan A2L "0300-2E00-0003-0001" (motor gürültü kalibrasyonu) verdi ve panel bunu AMS uyarısı
 * gösterdi. Üreticinin kod sayfalarıyla doğrulandı: 0300 hareket kartı (fan, tabla, motor),
 * 0500 ana kart (kamera, depolama), 07xx AMS (A-D birimleri), 12xx A serisinin AMS'i,
 * 0C00 kamera algılaması. 0800 baskı kafası (dilimleyicinin modül listesi).
 */
function hmsModuleText(code: string): string | null {
  const birim = code.slice(0, 2).toUpperCase();
  if (birim === "03") return "Yazıcı mekaniği";
  if (birim === "05") return "Ana kart";
  if (birim === "07" || birim === "12") return "AMS";
  if (birim === "08") return "Baskı kafası";
  if (birim === "0C") return "Kamera";
  return null;
}

/**
 * HMS girişini kullanıcı diline çevir: önce üreticinin RESMİ açıklaması ("AMS lite yuva 2'deki
 * filament tükendi; lütfen yeni bir filament takın."). Kod sözlükte yoksa uydurmuyoruz: birim +
 * önem düzeyi + kodun kendisi (destek araması için).
 */
export function toWarning(attr: number, code: number, modelOneki?: string | null): BambuWarning {
  const kod = formatHms(attr, code);
  const sev = (code >>> 16) & 0xffff;
  const level: BambuWarning["level"] =
    sev === 1 ? "fatal" : sev === 2 ? "serious" : sev === 3 ? "common" : "info";
  const resmi = hmsAciklamasi(kod, modelOneki);
  if (resmi) return { code: kod, level, text: resmi };
  // Değişken adı `module` OLAMAZ — Next derlemesi bunu hata sayıyor (@next/next/no-assign-module-variable).
  const part = hmsModuleText(kod);
  return { code: kod, level, text: `${part ? `${part} — ` : ""}${HMS_LEVEL_TEXT[level]} (kod ${kod})` };
}

interface Conn {
  nesil: number;
  host: string;
  serial: string;
  client: MqttClient;
  jobKey?: string;
  /** Diskteki bekleyen iptaller bu bağlantıda okundu mu. */
  iptalYuklendi?: boolean;
  yenidenBaglanti?: { jobKey: string; takip: AtlamaDurumu; katman: number };
  print: Record<string, any>;
  connected: boolean;
  retired?: boolean;
  stateAt?: number; // Sıcaklık farkı, tek başına yeni bir boşta raporu sayılmaz.
  lastError: string | null;
  hasData: boolean; // ilk "report" geldi mi (Object.keys taraması yerine ucuz bayrak)
  lastMessageAt: number; // son report zamanı — veri-bayatlığı bekçisi (çok-istemci açlığı) için
  disconnectedAt: number; // ilk kopma anı, yalnız başarılı bağlantıdan sonra sıfırlanır
  connectedAt: number; // son BAŞARILI bağlanma zamanı — "bağlandı ama hiç veri gelmedi" bekçisi için
  lastPushallAt: number; // pushall istek sıklığı sınırı (A1 donanımı sık pushall sevmez)
  /** Son işin bittiği/durdurulduğu an (gcode_state geçişi) — yeni iş bundan sonra kısa süre gönderilmez. */
  bitisAni: number;
}

/**
 * Bağlantı havuzu SÜREÇ GENELİNDE tektir (`globalThis`) — modül kapsamında DEĞİL.
 * Sebebi ve ölçümü: `process-singleton.ts`. Kısaca: bu dosya iki ayrı pakete kopyalanıyordu,
 * her kopya kendi havuzunu açıyordu ve yazıcıya iki MQTT istemcisi bağlanıyordu; Bambu yalnız
 * son bağlanana veri gönderdiği için iki kopya birbirini susturup sonsuz gel-git yaratıyordu.
 */
const conns = processSingleton("bambuConns", () => new Map<string, Conn>());
// accessCode anahtarın PARÇASI: kod değişince eski bağlantı (bayat şifreyle sonsuz reconnect
// deneyen) kapatılıp yenisi kurulur. Eski davranış: yanlış/eski kod uygulama yeniden
// başlatılana dek geçerli kalıyordu.
const connKey = (host: string, serial: string, accessCode: string) => `${host}|${serial}|${accessCode}`;

function baglantiyiKapat(k: string, c: Conn): void {
  if (conns.get(k) !== c) return;
  conns.delete(k);
  c.retired = true;
  c.connected = false;
  try { c.client.end(true); } catch { /* zaten kapalı */ }
}

/** Yalnız güncel ve başarılı ayar okumasından çağrılır. Önceki ayarla geç
 * açılmış bir oturumu da bulur, doğru kodla açılmış yeni oturumu kesmez. */
export function kullanilmayanBambulariKapat(
  ayarlar: readonly { type: string; host: string; serial: string | null; accessCode: string | null }[],
): void {
  if (!conns.size) return;
  const etkin = new Set<string>();
  for (const c of ayarlar) {
    if (c.type === "bambu" && c.serial && c.accessCode) etkin.add(connKey(c.host, c.serial, c.accessCode));
  }
  for (const [k, c] of conns) {
    if (etkin.has(k)) continue;
    atlamaDurumlari.delete(atlamaAnahtari(c.host, c.serial));
    baglantiyiKapat(k, c);
  }
}

/** Bir yazıcının MQTT bağlantısını kapat + havuzdan düş (config silme/düzenleme sonrası zombie
 *  reconnect kalmasın). host/serial eşleşen TÜM anahtarlar (eski access code'lular dahil) düşer. */
export function dropBambuConns(host: string, serial: string): void {
  atlamaDurumlari.delete(atlamaAnahtari(host, serial));
  const prefix = `${host}|${serial}|`;
  for (const [k, c] of conns) {
    if (k.startsWith(prefix)) baglantiyiKapat(k, c);
  }
}

function ensureConn(host: string, accessCode: string, serial: string): Conn {
  const k = connKey(host, serial, accessCode);
  const existing = conns.get(k);
  const nesil = gucNesli();
  if (existing?.nesil === nesil) return existing;
  if (existing) {
    // Uykuda aynı dosya yeniden başlamış olabilir. Parça takibi ancak yeni
    // bağlantıdaki iş kimliği ve katman doğrulamasından sonra geri alınabilir.
    raporuYenile(existing, host, serial);
    baglantiyiKapat(k, existing);
  }
  // Aynı yazıcı için FARKLI access code'lu eski bağlantı varsa kapat (kod güncellendi).
  for (const [ok, oc] of conns) {
    if (ok.startsWith(`${host}|${serial}|`) && ok !== k) {
      baglantiyiKapat(ok, oc);
    }
  }

  const client = mqtt.connect(`mqtts://${host}:8883`, {
    username: "bblp",
    password: accessCode,
    rejectUnauthorized: false,
    reconnectPeriod: 5000,
    // Bu süre TCP, TLS ve MQTT onayının tamamını kapsar. Kayıplı ağda
    // TCP'nin ancak 7. saniyede kurulabildiği bağlantıyı hemen kesme.
    connectTimeout: 15_000,
    keepalive: 30,
    clientId: `mg3d_${Math.random().toString(16).slice(2, 10)}`,
    // Bağlantı yokken publish KUYRUĞA ALINMAZ (hayalet-komut koruması): varsayılan true,
    // kopukken yayınlanan komutu bellekte tutup yeniden bağlanınca gönderiyordu.
    queueQoSZero: false,
  });

  const conn: Conn = {
    nesil, yenidenBaglanti: existing?.yenidenBaglanti,
    host, serial, client, print: {}, connected: false, lastError: null, hasData: false,
    lastMessageAt: 0, disconnectedAt: 0, connectedAt: 0, lastPushallAt: 0, bitisAni: 0,
  };
  conns.set(k, conn);

  const reportTopic = `device/${serial}/report`;
  const requestTopic = `device/${serial}/request`;

  client.on("connect", () => {
    if (nesil !== gucNesli() || conns.get(k) !== conn) return;
    // Kopukken aynı dosya yeniden başlatılmış olabilir. Eski işin komutunu,
    // yeni bağlantıdaki ilk sıcaklık farkı raporuyla göndermemeliyiz.
    if (conn.connectedAt) raporuYenile(conn, host, serial);
    else atlamaDurumlari.delete(atlamaAnahtari(host, serial));
    conn.connected = true;
    conn.connectedAt = Date.now();
    conn.disconnectedAt = 0;
    conn.lastError = null;
    // HAYALET-KOMUT SİGORTASI: bağlantı anında bekleyen (kuyruklanmış) publish varsa TEMİZLE —
    // hiçbir komut gecikmeli teslim edilmemeli (2023 Bambu bulut kesintisindeki dünya çapında
    // hayalet baskılar bu sınıftandı). queueQoSZero:false + QoS 0 zaten engelliyor; bu son perde.
    try {
      const q = (client as unknown as { queue?: unknown[] }).queue;
      if (Array.isArray(q) && q.length > 0) {
        console.warn(`[bambu] bağlantıda ${q.length} bekleyen mesaj TEMİZLENDİ (gecikmeli teslim engellendi)`);
        q.length = 0;
      }
    } catch { /* iç yapı değişmişse sessiz geç */ }
    client.subscribe(reportTopic, { qos: 0 });
    conn.lastPushallAt = Date.now();
    client.publish(
      requestTopic,
      JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }),
      { qos: 0 }
    );
  });
  // Her yeniden bağlanma DENEMESİNDE eski hatayı temizle — bayat lastError, sağlıklı reconnect
  // sürerken ilk-veri beklemesini kalıcı kısa devre yapıp yazıcıyı sürekli "çevrimdışı" gösteriyordu.
  client.on("reconnect", () => { conn.lastError = null; });
  client.on("message", (_topic, payload) => {
    if (nesil !== gucNesli() || conns.get(k) !== conn || !conn.connected) return;
    try {
      const msg = JSON.parse(payload.toString());
      if (msg?.print && typeof msg.print === "object") {
        // Komut makbuzu yeni bir durum ölçümü değildir.
        if (["project_file", "gcode_file"].includes(msg.print.command) && !msg.print.gcode_state) return;
        if (msg.print.command === "skip_objects" && msg.print.sequence_id != null) {
          atlamaYanitiAl(host, serial, String(msg.print.sequence_id), msg.print.result);
          if (!Array.isArray(msg.print.s_obj) && !msg.print.gcode_state) return;
        }
        // TCP kopmadan da rapor akışı kesilebilir. Uzun boşlukta önceki
        // yazdırıyor bilgisiyle bir parça iptali yollama.
        if (conn.jobKey && conn.lastMessageAt && Date.now() - conn.lastMessageAt > 75_000) {
          raporuYenile(conn, host, serial);
          if (!msg.print.gcode_state) publishPushall(conn, serial);
        }
        // İŞ BİTTİ mi? (bkz. bambu-baslatma.ts: biter bitmez gönderilen iş başlamıyor.)
        if (typeof msg.print.gcode_state === "string" && isBittiMi(conn.print.gcode_state, msg.print.gcode_state)) {
          conn.bitisAni = Date.now();
        }
        const eski = conn.jobKey;
        baskiRaporuBirlestir(conn, msg.print, serial);
        if (typeof msg.print.gcode_state === "string") conn.stateAt = Date.now();
        if (eski !== conn.jobKey) {
          const k = atlamaAnahtari(host, serial);
          atlamaDurumlari.delete(k);
          const onceki = conn.yenidenBaglanti;
          if (onceki && conn.jobKey) {
            // Rastgele anahtar tekrar üretilemez. Yalnız aynı başlangıç,
            // seri no, dosya, kesintisiz katman ve taze atlama listesiyle sürdür.
            if (onceki.jobKey === conn.jobKey && Number(conn.print.layer_num) >= onceki.katman &&
                Array.isArray(conn.print.s_obj)) {
              onceki.takip.calismaBasi = null;
              atlamaDurumlari.set(k, onceki.takip);
            }
            conn.yenidenBaglanti = undefined;
          }
        }
        conn.hasData = true;
        conn.lastMessageAt = Date.now();
        atlamaTuru(conn, host, serial);
        // Baskı bitti ama sırada iptal kalmış (uygulama kapalıyken bitti ya da hiç basmaya geçmedi).
        const durumu = String(conn.print.gcode_state ?? "").toUpperCase();
        if (["FINISH", "FAILED", "IDLE"].includes(durumu)) iptalKaydiAl(serial, isAdi(conn.print), conn.print, false, atlananParcalar(conn.print));
      }
    } catch {
      /* JSON olmayan mesajları yok say */
    }
  });
  client.on("error", (err: Error) => { conn.lastError = err?.message || "mqtt hata"; });
  // MQTT, başarısız olan her denemede tekrar close/offline yayabilir. Süreyi
  // son olaydan ölçmek eski bir raporu saatlerce canlı gösterebiliyordu.
  const koptu = () => {
    if (!conn.connected) return;
    conn.connected = false;
    conn.disconnectedAt = Date.now();
  };
  client.on("close", koptu);
  client.on("offline", koptu);

  return conn;
}

/** Açık oturumu gözlemler. Bağlantı açmaz, yazıcıya istek göndermez. */
export function bambuDurumGeldi(host: string, accessCode: string, serial: string): boolean {
  const c = conns.get(connKey(host, serial, accessCode));
  return !!c && c.nesil === gucNesli() && c.connected && c.client.connected !== false &&
    !!c.print.gcode_state && Date.now() - c.lastMessageAt <= BAMBU_FRESH_MS;
}

export async function getBambuStatus(host: string, accessCode: string, serial: string): Promise<BambuStatus> {
  const conn = ensureConn(host, accessCode, serial);
  const key = connKey(host, serial, accessCode);
  const sessizBaglantiyiKapat = () => {
    baglantiyiKapat(key, conn);
    return offlineBambuStatus();
  };

  // İlk bağlantıda ilk "report" gelene kadar kısa bekle (en fazla ~2.2sn).
  // Bağlantı hatası (yanlış kod / kapalı yazıcı) gelirse beklemeyi ERKEN kes —
  // çevrimdışı yazıcı her sorguda 2.2sn yakmasın.
  // Yeniden bağlanınca ilk veri yalnızca sıcaklık olabilir. Durum gelene
  // kadar tam rapor istemeyi sürdür, aksi halde kart "Bekleniyor"da kalır.
  if (!conn.hasData || !conn.print.gcode_state) {
    // ⚠️ KURTARMA (kök neden düzeltmesi): pushall QoS 0 ile "ateşle-unut" gönderiliyor ve
    // ESKİDEN yalnız bağlantı anında BİR KEZ atılıyordu. O tek paket kaybolursa (kablosuz,
    // yazıcı meşgul, firmware'in "son istemci kazanır" davranışı) yazıcı kendiliğinden rapor
    // göndermediği sürece hasData HİÇ true olmuyordu. Aşağıdaki bayatlık bekçisi de
    // `hasData` ŞARTINA bağlı olduğu için hiç çalışmıyor → kart SÜRESİZ "Bağlantı yok"ta
    // kalıyordu; uygulamayı kapatıp açmak yalnızca YENİ pushall tuttuğunda düzeltiyordu
    // ("bazen düzeliyor bazen düzelmiyor" şikâyetinin birebir sebebi).
    // Çözüm: bağlıyken ve hâlâ veri yokken pushall'ı TEKRARLA (≥4sn arayla — A1 sık pushall
    // sevmez; panel 5sn'de bir yokladığı için pratikte her yoklamada bir deneme olur).
    if (conn.connected && Date.now() - conn.lastPushallAt > 4_000) publishPushall(conn, serial);
    // İKİNCİ PERDE: bağlıyız, defalarca pushall istedik ama 45sn'dir HİÇ rapor yok → büyük
    // olasılıkla Bambu Studio/Handy bağlandı ve firmware "son istemci kazanır" ile bizi susturdu
    // (BambuStudio#2404). Çare, hasData=true dalında zaten kullanılan yöntem: bağlantıyı düşür,
    // sonraki sorgu taze kurar → YENİDEN son istemci biz oluruz ve veri geri gelir.
    if (conn.connected && !conn.hasData && conn.connectedAt > 0 && Date.now() - conn.connectedAt > 45_000) {
      return sessizBaglantiyiKapat();
    }
    const deadline = Date.now() + 2200;
    while (Date.now() < deadline && !conn.hasData) {
      if (conn.lastError || conns.get(key) !== conn) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  if (conn.nesil !== gucNesli() || conns.get(key) !== conn) return offlineBambuStatus();
  const p = conn.print;
  const now = Date.now();

  // VERİ-BAYATLIĞI BEKÇİSİ (Bambu firmware "SON istemci kazanır": Studio/Handy bağlanırsa biz
  // bağlı kalırız ama rapor almayı KESERİZ — BambuStudio#2404). Bağlıyız ama uzun süredir rapor
  // yoksa: önce nazikçe pushall iste (≥5dk arayla — A1 sık pushall sevmez), hâlâ sessizse
  // bağlantıyı yenile (yeniden bağlanan son istemci oluruz → veri geri gelir).
  if (conn.connected && conn.hasData && conn.lastMessageAt > 0) {
    const stale = now - conn.lastMessageAt;
    // BASKI SÜRERKEN daha sabırsız: yazıcı basarken saniyede birkaç rapor gönderir; 25 sn sessizlik
    // susturulduğumuz demek. Eskiden ilk pushall 2 dk, bağlantı yenilemesi 6 dk sonraydı ve bu
    // arada kart donmuş yüzdeyi canlı gibi gösteriyordu (denetim, 23 Kas 2026).
    const basiyor = conn.print?.gcode_state === "RUNNING" || conn.print?.gcode_state === "PREPARE";
    if (basiyor && stale > 75_000) {
      return sessizBaglantiyiKapat();
    } else if (basiyor && stale > 25_000 && now - conn.lastPushallAt > 60_000) {
      conn.lastPushallAt = now;
      try {
        conn.client.publish(
          `device/${serial}/request`,
          JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }),
          { qos: 0 }
        );
      } catch { /* ignore */ }
    } else if (stale > 6 * 60_000) {
      return sessizBaglantiyiKapat();
    } else if (stale > 2 * 60_000 && now - conn.lastPushallAt > 5 * 60_000) {
      conn.lastPushallAt = now;
      try {
        conn.client.publish(
          `device/${serial}/request`,
          JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }),
          { qos: 0 }
        );
      } catch { /* ignore */ }
    }
  }

  // ONLINE (debounce'lu): veri gelmiş VE (bağlı YA DA kopalı ≤15sn — reconnect penceresi).
  // Eski hali `connected` anlık false olunca hemen "çevrimdışı" diyordu; mqtt.js her yeniden
  // bağlanma denemesinde close/offline yayar → 5-10sn'lik ağ dalgalanması 30sn'lik önbellek
  // backoff'uyla birleşip kartı uzun uzun "Bağlantı yok"ta tutuyordu (pybambu deseni: kısa
  // kopuşta son bilinen durumla devam, kalıcı kopuşta dürüst çevrimdışı).
  const hasData = conn.hasData && (conn.connected || now - conn.disconnectedAt < 15_000);
  if (!hasData) return offlineBambuStatus();

  const modelOneki = bambuModelOneki(serial);
  const hmsArr = Array.isArray(p.hms) ? p.hms : [];
  const warnings: BambuWarning[] = hmsArr
    .map((h: any) =>
      h && typeof h.attr === "number" && typeof h.code === "number" ? toWarning(h.attr, h.code, modelOneki) : null
    )
    .filter((x: BambuWarning | null): x is BambuWarning => !!x);

  const remainingMin = typeof p.mc_remaining_time === "number" ? p.mc_remaining_time : null;
  const startSec = Number(p.gcode_start_time);
  const gcodeState = typeof p.gcode_state === "string" ? p.gcode_state : null;
  const printError = typeof p.print_error === "number" ? p.print_error : null;
  const printErrorText = bambuHataAciklamasi(printError, modelOneki);
  // AMS'siz yazıcı da `tray_now: "0"` gönderiyor (A2L) — o zaman takılı makara yok.
  const trayNow = amsDurumuCoz(p).amsVar === false ? NaN : Number(p.ams?.tray_now);
  const aktif = aktifYuva(trayNow, amsYuvalariCoz(p));
  return {
    online: true,
    jobKey: conn.connected ? conn.jobKey : undefined,
    raporYasiMs: conn.lastMessageAt > 0 ? Math.max(0, now - conn.lastMessageAt) : null,
    gcodeState,
    percent: typeof p.mc_percent === "number" ? p.mc_percent : 0,
    remainingSec: remainingMin != null ? Math.round(remainingMin * 60) : null, // Bambu: DAKİKA
    startedAtMs: Number.isFinite(startSec) && startSec > 1_000_000_000 ? startSec * 1000 : null,
    layerNum: typeof p.layer_num === "number" ? p.layer_num : null,
    totalLayerNum: typeof p.total_layer_num === "number" ? p.total_layer_num : null,
    nozzle: Math.round(p.nozzle_temper ?? 0),
    nozzleTarget: Math.round(p.nozzle_target_temper ?? 0),
    bed: Math.round(p.bed_temper ?? 0),
    bedTarget: Math.round(p.bed_target_temper ?? 0),
    filename: p.subtask_name || p.gcode_file || null,
    printError,
    printErrorText,
    hmsCount: hmsArr.length,
    hmsCodes: warnings.map((w) => w.code),
    // Yazıcının atlamadığı parça uyarısı HMS listesine KARIŞMAZ (kod yok, duraklatma nedeni değil).
    warnings: atlamaUyarisiEkle(warnings, host, serial),
    speedLevel: typeof p.spd_lvl === "number" ? p.spd_lvl : null,
    activeTray: aktif,
    kafadaFilament: p.ams?.tray_now == null ? null : Number(p.ams.tray_now) !== 255,
    isik: bambuIsikDurumu(p),
    kamerakaydi: bambuKayitDurumu(p),
    kart: bambuKartBoyutu(p),
    statusReason: bambuStatusReason(gcodeState, printError, warnings, printErrorText),
  };
}

/** İptal edilen parça yazıcı tarafından atlanmadıysa kartta/telefonda görünen uyarı. */
export const ATLANMADI_UYARISI = "Parça iptali doğrulanamadı. Yazıcı parçayı basmaya devam ediyor olabilir.";

function atlamaUyarisiEkle(warnings: BambuWarning[], host: string, serial: string): BambuWarning[] {
  const d = atlamaDurumlari.get(atlamaAnahtari(host, serial));
  if (!d?.atlanmayan.size) return warnings;
  return [...warnings, { code: "", level: "serious", text: ATLANMADI_UYARISI }];
}

/**
 * Hata/duraklama nedeni — panel ve telefon AYNI metni göstersin. Eskiden masaüstü kodu onaltılık
 * ("kod 0x0300…"), telefon ondalık ("kod: 50348…") yazıyordu.
 */
export function bambuDurumMesaji(durum: string, bs: Pick<BambuStatus, "statusReason" | "printError">): string | null {
  if (bs.statusReason) return bs.statusReason;
  if (durum !== "error") return null;
  return `Baskı hatayla durdu${bs.printError ? ` (kod 0x${(bs.printError >>> 0).toString(16).toUpperCase()})` : ""}`;
}

function offlineBambuStatus(): BambuStatus {
  return {
    online: false, gcodeState: null, percent: 0, remainingSec: null, startedAtMs: null,
    layerNum: null, totalLayerNum: null, nozzle: 0, nozzleTarget: 0, bed: 0, bedTarget: 0, filename: null,
    printError: null, printErrorText: null, hmsCount: 0, hmsCodes: [], warnings: [], speedLevel: null, activeTray: null,
    statusReason: null,
  };
}

/**
 * MADDE 14 — "neden durdu / ne uyarıyor" panele, telefona ve bildirime düşsün.
 *
 * Yalnız NEDEN döner ("AMS lite yuva 2'deki filament tükendi; lütfen yeni bir filament takın.");
 * "Duraklatıldı" / "Baskı hatayla durdu" sözünü gösteren yer kendi ekler. Eskiden önek burada
 * yazılıyordu ve kartta "Duraklatıldı · Duraklatıldı · …" diye iki kez çıkıyordu.
 *
 * Öncelik: müdahale isteyen HMS uyarısı (yuva numarasını söyler) → yazıcının ekranındaki hata
 * cümlesi (`print_error`) → kalan en önemli uyarı. Hiçbiri yoksa uydurma sebep yazılmaz.
 */
export function bambuStatusReason(
  gcodeState: string | null,
  printError: number | null,
  warnings: BambuWarning[],
  printErrorText: string | null = null,
): string | null {
  const order: BambuWarning["level"][] = ["fatal", "serious", "common", "info"];
  const top = order.map((lvl) => warnings.find((w) => w.level === lvl)).find(Boolean) ?? null;
  const agir = top && (top.level === "fatal" || top.level === "serious") ? top : null;
  const kisa = (metin: string | null | undefined) => (metin ? uyariKisalt(metin, 220) : null);
  const state = (gcodeState || "").toUpperCase();
  if (state === "FAILED" || state === "PAUSE") {
    const neden = kisa(agir?.text) ?? kisa(printErrorText) ?? kisa(top?.text);
    if (neden) return neden;
    // Kod var ama sözlükte yok: en azından kodu söyle (kullanıcı elle duraklattıysa kod 0'dır).
    const kod = bambuHataKodu(printError);
    return kod ? `Yazıcı bir sorun bildirdi (kod ${kod.slice(0, 4)}-${kod.slice(4)})` : null;
  }
  // NORMAL DURUMDA yalnız müdahale isteyen uyarı sebep olur. HMS listesinde kalıcı düşük önemli
  // girişler duruyor; bunları sebep yapmak sorunsuz basan yazıcı için telefonda kalıcı sahte
  // uyarı üretiyordu. Uyarılar zaten ayrı `warnings[]` dizisinde gidiyor.
  return kisa(agir?.text);
}

/** Komuttan sonra yazıcının olması gereken gcode_state değerleri. */
const BAMBU_EXPECTED_STATES: Record<"pause" | "resume" | "cancel", string[]> = {
  pause: ["PAUSE"],
  resume: ["RUNNING", "PREPARE", "SLICING"],
  cancel: ["IDLE", "FINISH", "FAILED"],
};
const BAMBU_ACTION_LABEL: Record<"pause" | "resume" | "cancel", string> = {
  pause: "Duraklatma", resume: "Devam ettirme", cancel: "İptal",
};
/** Durum değişimi için tanınan süre — A1 rapor aralığı ~1sn, iptal makrosu daha uzun sürer. */
const BAMBU_VERIFY_MS: Record<"pause" | "resume" | "cancel", number> = {
  pause: 12_000, resume: 12_000, cancel: 20_000,
};

/**
 * Komut GÖNDERİLMEDEN ÖNCE yazıcının olması gereken durumları.
 * Bambu firmware "son istemci kazanır" ile bizi susturduğunda `conn.print` önceki işten kalma
 * değerde DONUYOR. Ön koşul olmadan boşta/bitmiş bir yazıcıya "İptal" gönderiliyor, donmuş
 * "FINISH" değeri beklenen listede olduğu için de anında "iptal edildi" deniyordu.
 */
const BAMBU_REQUIRED_STATES: Record<"pause" | "resume" | "cancel", string[]> = {
  pause: ["RUNNING", "PREPARE", "SLICING"],
  resume: ["PAUSE"],
  cancel: ["RUNNING", "PREPARE", "SLICING", "PAUSE"],
};

const BAMBU_NOT_APPLICABLE: Record<"pause" | "resume" | "cancel", string> = {
  pause: "Duraklatma yapılamadı — yazıcı şu an basmıyor.",
  resume: "Devam ettirme yapılamadı — duraklatılmış bir baskı yok.",
  cancel: "İptal yapılamadı — süren bir baskı yok.",
};

/** Rapor bu süreden eskiyse yazıcının bildirdiği duruma GÜVENİLMEZ (susturulmuş olabiliriz). */
const BAMBU_FRESH_MS = 20_000;

/** Tam durum isteği — beş çağrı yeriyle AYNI biçim (`version`/`push_target` şart). */
function publishPushall(conn: Conn, serial: string): void {
  try {
    conn.client.publish(
      `device/${serial}/request`,
      JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }),
      { qos: 0 }
    );
    conn.lastPushallAt = Date.now();
  } catch { /* gitmezse normal raporlar zaten gelecek */ }
}

export interface BambuControlResult {
  verified: boolean;
  state: string | null;
}

/**
 * MADDE 9 — Duraklat / devam / iptal ve KOMUTUN UYGULANDIĞININ DOĞRULANMASI.
 *
 * Eski davranış: publish geri çağrısı hatasız dönünce başarı sayılıyordu. MQTT QoS 0'da bu
 * yalnız "paket sokete yazıldı" demektir — yazıcı komutu reddetse bile arayüz "Duraklatıldı"
 * yazıyordu. Artık komuttan sonra yazıcının BİLDİRDİĞİ durum beklenir; geçmezse net hata döner.
 */
export async function bambuControl(
  host: string,
  accessCode: string,
  serial: string,
  action: "pause" | "resume" | "cancel",
  hedef?: string | null,
): Promise<BambuControlResult> {
  const conn = ensureConn(host, accessCode, serial);
  // BAĞLI DEĞİLKEN reddet: mqtt.js QoS-1 publish'i kuyruğa alır → çevrimdışıyken basılan
  // "duraklat" saatler sonra yeniden bağlanınca uygulanabilirdi (bayat komut tehlikesi).
  if (!conn.connected) throw new Error("Yazıcı bağlı değil — komut gönderilmedi.");

  // TAZELİK: `conn.print` yalnız MQTT raporu geldiğinde tazelenir ve yeniden bağlanmada
  // TEMİZLENMEZ. Bayat durum üzerinden komut yollamak ya da doğrulamak, olmamış bir işlemi
  // "başarılı" gösteriyordu. Önce tam durum iste, kısa süre bekle; hâlâ taze veri yoksa net hata.
  if (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS) {
    publishPushall(conn, serial);
    const wait = Date.now() + 3000;
    while (Date.now() < wait && (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS)) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS) {
      throw new Error("Yazıcı şu an durumunu bildirmiyor — komut gönderilmedi.");
    }
  }

  komutNesliniDogrula(conn.nesil);
  if (!conn.connected) throw new Error("Yazıcı bağlantısı kesildi. Komut gönderilmedi.");
  hedefiDogrula(hedef, conn.jobKey, isAdi(conn.print));
  const stateBefore = typeof conn.print.gcode_state === "string" ? conn.print.gcode_state.toUpperCase() : null;
  if (!stateBefore || !BAMBU_REQUIRED_STATES[action].includes(stateBefore)) {
    throw new Error(BAMBU_NOT_APPLICABLE[action]);
  }
  // Doğrulama YALNIZ bu damgadan SONRA gelen raporlara bakar — komut öncesi durum "doğrulama"
  // sayılmaz.
  const sentAfterMs = conn.lastMessageAt;

  const command = action === "cancel" ? "stop" : action;
  // QoS 0 ile bir kez gönder. Kayıp callback'te yalnız yeni durum raporunu bekle.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 4000);
    try {
      conn.client.publish(
        `device/${serial}/request`,
        JSON.stringify({ print: { sequence_id: "0", command, param: "" } }),
        { qos: 0 },
        (err) => {
          clearTimeout(timer);
          if (err) console.warn(`[bambu] ${action} publish hatası:`, err);
          resolve();
        }
      );
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  // A1/P1 delta raporlar; durum geçişini beklemeden görebilmek için tam durum iste.
  publishPushall(conn, serial);

  const expected = BAMBU_EXPECTED_STATES[action];
  const deadline = Date.now() + BAMBU_VERIFY_MS[action];
  for (;;) {
    const state = typeof conn.print.gcode_state === "string" ? conn.print.gcode_state.toUpperCase() : null;
    // Rapor KOMUTTAN SONRA gelmiş olmalı: eski (donmuş) durum doğrulama sayılmaz.
    if (conn.connected && conn.lastMessageAt > sentAfterMs && state && expected.includes(state)) {
      if (action !== "cancel") hedefiDogrula(hedef, conn.jobKey, isAdi(conn.print), true);
      return { verified: true, state };
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`${BAMBU_ACTION_LABEL[action]} komutunun sonucu doğrulanamadı. Yazıcıyı kontrol et.`);
}

/** Raporun `s_obj` alanı → atlanmış parça kimlikleri (identify_id). */
export function atlananParcalar(print: Record<string, unknown> | undefined): number[] {
  const ham = print?.s_obj;
  if (!Array.isArray(ham)) return [];
  return ham.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
}

// ── Parça atlama: bekletme + gerçekten atlandı mı denetimi (mantık: bambu-atlama.ts) ─────────

/** Yazıcı başına atlama durumu — süreç genelinde tek (bağlantı havuzuyla aynı gerekçe). */
const atlamaDurumlari = processSingleton("bambuAtlamaDurumlari", () => new Map<string, AtlamaDurumu>());
const atlamaAnahtari = (host: string, serial: string) => `${host}|${serial}`;

function atlamaDurumuAl(host: string, serial: string): AtlamaDurumu {
  const k = atlamaAnahtari(host, serial);
  let d = atlamaDurumlari.get(k);
  if (!d) {
    d = yeniAtlamaDurumu();
    atlamaDurumlari.set(k, d);
  }
  return d;
}

function isAdi(print: Record<string, unknown>): string | null {
  const ad = print.subtask_name || print.gcode_file;
  return typeof ad === "string" && ad ? ad : null;
}

function raporuYenile(conn: Conn, host: string, serial: string) {
  const k = atlamaAnahtari(host, serial);
  const takip = atlamaDurumlari.get(k);
  if (conn.jobKey && takip) {
    conn.yenidenBaglanti = { jobKey: conn.jobKey, takip, katman: Number(conn.print.layer_num ?? 0) };
  }
  atlamaDurumlari.delete(k);
  conn.jobKey = undefined;
  conn.print = {};
  conn.hasData = false;
  conn.lastMessageAt = 0;
  conn.stateAt = undefined;
}

/** MQTT yalnız değişen alanları gönderir. İlk kez gelen başlangıç zamanı işi
 * zenginleştirir, bilinen bir zamanın değişmesi ise aynı adlı yeni bir iştir. */
function baskiRaporuBirlestir(conn: Conn, fark: Record<string, unknown>, serial: string) {
  const p = conn.print;
  const once = String(p.gcode_state ?? "").toUpperCase();
  const sonra = String(fark.gcode_state ?? once).toUpperCase();
  const etkin = (s: string) => s === "RUNNING" || s === "PAUSE";
  const hazirlik = sonra === "PREPARE" || sonra === "SLICING";
  const ad = isAdi(p);
  const yeniAd = typeof fark.subtask_name === "string" && fark.subtask_name
    ? fark.subtask_name : !p.subtask_name ? fark.gcode_file : null;
  const adDegisti = ad && yeniAd && yeniAd !== ad;
  const baslangicDegisti = Number(p.gcode_start_time) > 0 && fark.gcode_start_time != null &&
    Number(p.gcode_start_time) !== Number(fark.gcode_start_time);
  const katmanSifirlandi = etkin(once) && Number(p.layer_num) > 1 && fark.layer_num != null && Number(fark.layer_num) <= 1;
  const yeniIs = adDegisti || baslangicDegisti || (etkin(once) && hazirlik) ||
    (["FINISH", "FAILED", "IDLE"].includes(once) && (etkin(sonra) || hazirlik)) ||
    katmanSifirlandi;
  if (yeniIs) {
    conn.jobKey = undefined;
    for (const alan of ["mc_percent", "mc_remaining_time", "layer_num", "total_layer_num",
      "print_error", "stg_cur", "mc_print_line_number", "s_obj", "gcode_start_time"]) delete p[alan];
  }
  // Kamera alanı parça parça gelebilir; kayıt ayarı, içinde olmadığı bir farkla kaybolmasın.
  const kamera = p.ipcam && fark.ipcam ? { ...(p.ipcam as object), ...(fark.ipcam as object) } : undefined;
  Object.assign(p, fark, kamera && { ipcam: kamera });
  if (["FINISH", "IDLE", "FAILED"].includes(sonra) || hazirlik) conn.yenidenBaglanti = undefined;
  if (!etkin(sonra) || !isAdi(p)) conn.jobKey = undefined;
  else if (!conn.jobKey) {
    // Windows ve Mac aynı cihazdan aynı güvenilir başlangıcı aldıysa telefon
    // komutunu hangisi sahiplenirse sahiplensin aynı işi doğrulayabilsin.
    const t = Number(p.gcode_start_time);
    conn.jobKey = Number.isSafeInteger(t) && t > 1_000_000_000 && !katmanSifirlandi
      ? crypto.createHash("sha256").update(JSON.stringify([serial, isAdi(p), t])).digest("base64url").slice(0, 22)
      : crypto.randomUUID();
  }
}

function satirNo(print: Record<string, unknown>): number | null {
  const n = Number(print.mc_print_line_number);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * `skip_objects` — Bambu Studio'nun gönderdiği biçim: yalnız yeni kimlikler, kendi sıra numarası
 * (yanıt bununla eşlenir). QoS 0: diğer kontrol komutlarıyla aynı hayalet-komut koruması (QoS 1'de
 * onayı kaybolan komut yeniden bağlanınca, belki başka bir baskıda, tekrar giderdi). Ölçüldü:
 * QoS'un yazıcıda fark yarattığına dair iz yok; kabul `s_obj`'dan ve yanıttan okunuyor.
 */
let atlamaSiraNo = Date.now() % 1_000_000;
function skipKomutu(conn: Conn, serial: string, liste: number[], cb?: (err?: Error) => void): string {
  const sira = String(++atlamaSiraNo);
  conn.client.publish(
    `device/${serial}/request`,
    JSON.stringify({ print: { sequence_id: sira, command: "skip_objects", obj_list: liste } }),
    { qos: 0 },
    cb,
  );
  return sira;
}

function atlamaYanitiAl(host: string, serial: string, sira: string, sonuc: unknown): void {
  const d = atlamaDurumlari.get(atlamaAnahtari(host, serial));
  if (!d) return;
  const basarili = typeof sonuc !== "string" || sonuc.toLowerCase() === "success";
  if (!basarili) console.warn(`[bambu] ${host}: yazıcı parça atlamayı reddetti (sıra ${sira}, sonuç ${String(sonuc)})`);
  atlamaYaniti(d, sira, basarili);
}

/**
 * Her raporda: sıradaki atlamayı yazıcı gerçekten basmaya geçince gönder, atlanmış parçanın
 * basılıp basılmadığına bak. Dönüş: ŞİMDİ gönderilen kimlikler (yoksa null).
 */
function atlamaTuru(conn: Conn, host: string, serial: string): number[] | null {
  if (!conn.connected || !conn.jobKey) return null;
  const sObj = atlananParcalar(conn.print);
  // Durum her yazıcı için tutulur (küçük): "ne zamandan beri basıyor" bilgisi, baskı ortasında
  // istenen atlamanın beklemeden gidebilmesi için istekten ÖNCE de izlenmeli.
  const d = atlamaDurumuAl(host, serial);
  const gcodeState = typeof conn.print.gcode_state === "string" ? conn.print.gcode_state : null;
  if (!conn.iptalYuklendi) {
    conn.iptalYuklendi = true;
    // Uygulama bu baskı sürerken yeniden açıldı: diskteki sıra kaldığı yerden devam eder.
    const kayit = iptalKaydiAl(serial, isAdi(conn.print), conn.print, true, sObj);
    if (kayit) {
      if (kayit.tumIdler) d.tumIdler = kayit.tumIdler;
      atlamaBeklet(d, isAdi(conn.print), kayit.ids, sObj);
      if (kayit.tumIdler) d.tumIdler = kayit.tumIdler;
    }
  }
  const gonder = atlamaRaporuIsle(
    d,
    { is: isAdi(conn.print), durum: gcodeState, yazdiriyor: yazdiriyorMu(conn.print), satir: satirNo(conn.print), sObj },
    Date.now(),
  );
  iptalKaydiYaz(serial, d.is, conn.print, [...d.bekleyen.keys()], d.tumIdler);
  if (!gonder || !conn.connected) return null;
  console.log(`[bambu] ${host}: parça atlaması gönderiliyor (${gonder.join(",")})`);
  const sira = skipKomutu(conn, serial, gonder, (err) => {
    if (err) console.warn(`[bambu] ${host}: parça atlaması gönderilemedi:`, err.message);
  });
  atlamaGonderildi(d, sira, gonder);
  // Kuyruktan çıkan gruplar da tek tam raporla doğrulansın.
  publishPushall(conn, serial);
  return gonder;
}

/** Atlama görünümü: atlanan / devam edince atlanacak / yazıcının atlamadığı (bellekten — ağ yok). */
export function bambuAtlamaGorunumu(host: string, accessCode: string, serial: string): AtlamaGorunumu {
  const conn = conns.get(connKey(host, serial, accessCode));
  if (conn?.nesil !== gucNesli()) return { atlanan: [], bekleyen: [], atlanmayan: [] };
  const sObj = conn.hasData ? atlananParcalar(conn.print) : [];
  return atlamaGorunumu(atlamaDurumlari.get(atlamaAnahtari(host, serial)), sObj);
}

/** Şu an atlanmış parçalar — yazıcının atlamadığı kanıtlananlar HARİÇ (bellekten — ağ yok). */
export function bambuAtlananlar(host: string, accessCode: string, serial: string): number[] {
  return bambuAtlamaGorunumu(host, accessCode, serial).atlanan;
}

/**
 * Denetim için dosyanın satır dizini gerekiyor mu? Gerekiyorsa işin adını döner (dizin o işe
 * bağlanır). Atlanmış ya da bekleyen parça yokken hiçbir şey okunmaz.
 */
export function bambuAtlamaDiziniGerekli(host: string, accessCode: string, serial: string): string | null {
  const conn = conns.get(connKey(host, serial, accessCode));
  if (conn?.nesil !== gucNesli() || !conn.hasData) return null;
  const d = atlamaDurumlari.get(atlamaAnahtari(host, serial));
  return dizinGerekli(d, atlananParcalar(conn.print)) ? d!.is : null;
}

/** Okunan satır dizinini işe bağla (iş bu arada değiştiyse yok sayılır). */
export function bambuAtlamaDiziniVer(host: string, serial: string, is: string, dizin: SatirDizini): void {
  const d = atlamaDurumlari.get(atlamaAnahtari(host, serial));
  if (!d || d.is !== is) return;
  d.dizin = dizin;
  d.dizinIs = is;
  d.sonSatir = null;
}

/** Yazıcının atlamadığı ve henüz bildirilmemiş parçalar — döndürülenler bildirildi sayılır. */
export function bambuAtlanmayanBildirimleri(host: string, serial: string): number[] {
  const d = atlamaDurumlari.get(atlamaAnahtari(host, serial));
  if (!d) return [];
  const yeni = [...d.atlanmayan].filter((id) => !d.bildirilen.has(id));
  for (const id of yeni) d.bildirilen.add(id);
  return yeni;
}

/**
 * PARÇA ATLA — baskı sürerken tek parçayı iptal eder (diğerleri devam eder). GERİ ALINAMAZ.
 *
 * Komut: `{ print: { command: "skip_objects", obj_list: [identify_id…], sequence_id } }` — yalnız
 * yeni kimlikler (Bambu Studio gibi). Kabul: raporun `s_obj` alanında kimliğin görünmesi.
 * Ölçüldü (23 Eyl 2026): A1 yazılımı 01.08'in raporu `s_obj` taşıyor.
 *
 * İstek önce SIRAYA girer; yazıcı gerçekten basıyorsa (bkz. `yazdiriyorMu`) hemen gider,
 * duraklatılmışsa / baskı başı hazırlığındaysa / filament değiştiriyorsa basmaya geçince gider
 * (`bekliyor: true`). O anlarda gönderilen atlama yazıcıda kabul görünüp UYGULANMIYOR ve bir daha
 * da uygulanmıyor (bkz. bambu-atlama.ts "TEK ŞANS").
 */
export async function bambuSkipObjects(
  host: string,
  accessCode: string,
  serial: string,
  ids: number[],
  secim?: { jobKey: string; tumIdler?: number[]; hemenDon?: boolean },
): Promise<{ verified: boolean; bekliyor?: boolean }> {
  const conn = ensureConn(host, accessCode, serial);
  const anahtar = secim?.jobKey ?? conn.jobKey;
  const ayniBaski = () => conn.nesil === gucNesli() && anahtar && anahtar === conn.jobKey && conn.connected &&
    conns.get(connKey(host, serial, accessCode)) === conn;
  if (!conn.connected) throw new Error("Yazıcı bağlı değil — komut gönderilmedi.");
  if (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS) {
    publishPushall(conn, serial);
    const bekle = Date.now() + 3000;
    while (Date.now() < bekle && (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS)) {
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS) {
      throw new Error("Yazıcı şu an durumunu bildirmiyor — komut gönderilmedi.");
    }
  }
  const durum = typeof conn.print.gcode_state === "string" ? conn.print.gcode_state.toUpperCase() : null;
  if (durum !== "RUNNING" && durum !== "PAUSE") throw new Error("Parça yalnız baskı sürerken atlanabilir.");

  if (!ayniBaski()) throw new Error("Baskı değişti veya doğrulanamadı. Parça listesini yeniden aç.");
  const hedef = [...new Set(ids)];
  if (!hedef.length || hedef.some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error("Geçersiz parça seçimi.");

  const d = atlamaDurumuAl(host, serial);
  const sObj = atlananParcalar(conn.print);
  if (hedef.some(id => d.atlanmayan.has(id))) throw new Error("Bu parça bu baskıda artık iptal edilemiyor.");
  const tumIdler = secim?.tumIdler ?? d.tumIdler;
  if (tumIdler) {
    if (hedef.some(id => !tumIdler.includes(id))) throw new Error("Bu parça şu anki baskıda bulunamadı.");
    // Doğrulama ve sıraya koyma arasında await yok. Diğer pencerenin henüz
    // s_obj'a yansımayan isteğini de hesaba kat.
    const kapali = new Set([...sObj, ...d.bekleyen.keys(), ...hedef]);
    if (!tumIdler.some(id => !kapali.has(id))) throw new Error("Son parça iptal edilemez.");
    d.tumIdler = tumIdler;
  }
  const sirada = atlamaBeklet(d, isAdi(conn.print), hedef, sObj);
  if (!sirada.length) return { verified: true };
  // Gönderme kararı rapor işleyicisinde: yazıcı basıyorsa bu tur gider, değilse sırada bekler.
  const giden = atlamaTuru(conn, host, serial);
  iptalKaydiYaz(serial, d.is, conn.print, [...d.bekleyen.keys()], d.tumIdler);
  if (!yazdiriyorMu(conn.print) || secim?.hemenDon) return { verified: false, bekliyor: true };

  if (!giden) publishPushall(conn, serial);
  const son = Date.now() + 12_000;
  while (Date.now() < son) {
    if (!ayniBaski()) throw new Error("Baskı değişti veya doğrulanamadı.");
    if (sirada.some((id) => d.atlanmayan.has(id))) throw new Error("Yazıcı parçayı iptal etmedi.");
    if (sirada.every((id) => atlananParcalar(conn.print).includes(id))) return { verified: true };
    await new Promise((r) => setTimeout(r, 400));
  }
  // Henüz onay yok: istek sırada kalır, yanıtsızsa birkaç kez yeniden denenir.
  if (!ayniBaski()) throw new Error("Baskı değişti veya doğrulanamadı.");
  return { verified: false, bekliyor: true };
}

/** Canlı seçimde dosyayı okurken veya teyit beklerken baskı değişebilir. */
export function bambuAyniBaski(host: string, accessCode: string, serial: string, jobKey: string) {
  const conn = conns.get(connKey(host, serial, accessCode));
  return !!jobKey && conn?.nesil === gucNesli() && conn.connected && conn.jobKey === jobKey;
}

/** Telefonda 'done' için aynı işin atlama listesi beklenir. Ek ağ yoklaması yapmaz. */
export async function bambuIptalTeyidi(host: string, accessCode: string, serial: string, jobKey: string, id: number) {
  const son = Date.now() + 15 * 60_000;
  while (Date.now() < son) {
    const conn = conns.get(connKey(host, serial, accessCode));
    if (!conn || (conn.jobKey ?? conn.yenidenBaglanti?.jobKey) !== jobKey) break;
    if (conn.nesil !== gucNesli() || !conn.connected || !conn.jobKey) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    const g = bambuAtlamaGorunumu(host, accessCode, serial);
    if (g.atlanmayan.includes(id)) return "red" as const;
    if (g.atlanan.includes(id)) return "atlandi" as const;
    if (!g.bekleyen.includes(id)) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return "belirsiz" as const;
}

/**
 * AMS MAKARASININ RENGİ / TÜRÜ — Bambu Studio'daki "filament düzenle"nin LAN karşılığı.
 *
 * Komut: `{ print: { command: "ams_filament_setting", ams_id, tray_id, tray_info_idx,
 * tray_color: "RRGGBBFF", nozzle_temp_min, nozzle_temp_max, tray_type } }`. Yazıcının ekranı sabit
 * bir paletle sınırlı; komut her onaltılık rengi kabul ediyor. `ams_id` raporun birim numarası
 * (A2L'nin AMS Lite'ı 16), `tray_id` birim içi makara. Tür DEĞİŞMİYORSA makaranın kendi profili
 * (`tray_info_idx`) ve sıcaklıkları korunur. Bambu'nun etiketli (RFID) makarası değiştirilmez —
 * bilgisi etiketten okunuyor (Bambu Studio da kilitliyor). Sonuç bir sonraki raporda doğrulanır.
 */
export async function bambuFilamentAyarla(
  host: string,
  accessCode: string,
  serial: string,
  slot: number,
  ayar: { renk?: string | null; tip?: string | null },
): Promise<void> {
  const renk = ayar.renk != null ? renkKodu(ayar.renk) : null;
  if (ayar.renk != null && !renk) throw new Error("Renk tanınmadı.");
  const tip = ayar.tip ?? null;
  if (tip != null && !BAMBU_FILAMENT_PROFILI[tip]) throw new Error("Bu malzeme türü seçilemiyor.");
  if (!renk && !tip) throw new Error("Değişiklik yok.");

  const conn = await tazeBaglanti(host, accessCode, serial);
  if (!bosta(conn)) throw new Error("Baskı sürerken değiştirilemez.");

  const { komut, yeniRenk, yeniTip } = bambuFilamentKomutu(conn.print, slot, { renk, tip });
  komutNesliniDogrula(conn.nesil);
  // Yazıcı bu komuta AYRI bir yanıt döner ({command, result, err_code}); eşleştirmek için benzersiz
  // sıra numarası. Ret sessiz değil — 10 Kas 2026'da üç yazıcı da 0x05024001 ile reddetti
  // ("bu baskı işinde mevcut filament kullanılacak") ve uygulama yalnız "güncellemedi" diyebiliyordu.
  const seq = String(20000 + Math.floor(Math.random() * 9_000_000));
  komut.print.sequence_id = seq;
  let yanit: Record<string, unknown> | null = null;
  const dinle = (_topic: string, payload: Buffer) => {
    try {
      const p = JSON.parse(payload.toString())?.print;
      if (p?.command === "ams_filament_setting" && (p.sequence_id == null || String(p.sequence_id) === seq)) yanit = p;
    } catch { /* JSON olmayan mesaj */ }
  };
  conn.client.on("message", dinle);
  try {
    const sentAfterMs = conn.lastMessageAt;
    // QoS 0 — diğer kontrol komutlarıyla aynı hayalet-komut koruması (bkz. bambuControl).
    await new Promise<void>((resolve, reject) => {
      conn.client.publish(`device/${serial}/request`, JSON.stringify(komut), { qos: 0 }, (err) =>
        err ? reject(new Error("Komut yazıcıya iletilemedi.")) : resolve(),
      );
    });
    publishPushall(conn, serial);
    const son = Date.now() + 8000;
    while (Date.now() < son) {
      const ret = bambuKomutReddi(yanit, serial);
      if (ret) throw new Error(ret);
      if (conn.lastMessageAt > sentAfterMs) {
        const simdi = amsMakarasiBul(conn.print, slot)?.tray;
        const renkTamam = typeof simdi?.tray_color === "string" && simdi.tray_color.slice(0, 6).toUpperCase() === yeniRenk;
        const tipTamam = simdi?.tray_type === yeniTip;
        if (renkTamam && tipTamam) return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    // Yazıcı "tamam" dedi ama rapor henüz yansıtmadı → kabul et (Studio da raporu bir süre bekletir).
    if ((yanit as Record<string, unknown> | null)?.result === "success") return;
    throw new Error("Yazıcı yanıt vermedi — ekranını kontrol et.");
  } finally {
    conn.client.off("message", dinle);
  }
}

/** Komut öncesi: bağlantı var ve elimizdeki rapor taze mi. Değilse tam rapor isteyip kısa süre bekler. */
async function tazeBaglanti(host: string, accessCode: string, serial: string): Promise<Conn> {
  const conn = ensureConn(host, accessCode, serial);
  if (!conn.connected) throw new Error("Yazıcı bağlı değil. Komut gönderilmedi.");
  const bayat = () => !conn.hasData || Date.now() - conn.lastMessageAt > BAMBU_FRESH_MS;
  if (bayat()) {
    publishPushall(conn, serial);
    const son = Date.now() + 3000;
    while (Date.now() < son && bayat()) await new Promise((r) => setTimeout(r, 200));
    if (bayat()) throw new Error("Yazıcı şu an durumunu bildirmiyor. Komut gönderilmedi.");
  }
  komutNesliniDogrula(conn.nesil);
  return conn;
}

/** QoS 0 ile BİR KEZ gönderir (hayalet komut koruması, bkz. bambuControl). */
async function birKezGonder(conn: Conn, serial: string, govde: object): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    conn.client.publish(`device/${serial}/request`, JSON.stringify(govde), { qos: 0 }, (err) =>
      err ? reject(new Error("Komut yazıcıya iletilemedi.")) : resolve());
  });
}

const bosta = (conn: Conn) => {
  const durum = mapBambuState(typeof conn.print.gcode_state === "string" ? conn.print.gcode_state : null);
  return durum !== "printing" && durum !== "paused";
};

/**
 * KAFADAKİ FİLAMENTİ BOŞALT / MAKARA YÜKLE (bkz. bambu-makara.ts). Yazıcı işi kendisi yürütür: uygulama
 * kapansa da biter. Sonuç `tray_now`'dan doğrulanır; komut kabul edilmiş ama iş başlamamışsa hata olur.
 */
export async function bambuMakaraDegistir(
  host: string, accessCode: string, serial: string, hedefNo: number | null,
  onOlay: (o: { adim: MakaraAdimi; sicaklik: number | null; hedefIsi: number | null }) => void,
  opts: { yoklamaMs?: number; azamiMs?: number; baslamaMs?: number } = {},
): Promise<void> {
  const conn = await tazeBaglanti(host, accessCode, serial);
  if (!bosta(conn)) throw new Error("Baskı sürerken yapılamaz.");
  const yuvalar = amsYuvalariCoz(conn.print);
  const kafadaki = () => {
    const n = Number(conn.print?.ams?.tray_now);
    return { bos: !Number.isFinite(n) || n === 255, dis: n === 254, slot: aktifYuva(n, yuvalar) };
  };
  const once = kafadaki();
  const hedef = hedefNo == null ? null : yuvalar.find((s) => s.slot === hedefNo) ?? null;
  if (hedefNo != null) {
    if (!hedef) throw new Error("Makara bulunamadı.");
    if (hedef.empty) throw new Error("Bu yuvada makara yok.");
    if (once.slot === hedefNo) throw new Error("Bu makara zaten kafada.");
  } else if (once.bos) throw new Error("Kafada filament yok.");

  const aktif = once.slot != null ? yuvalar.find((s) => s.slot === once.slot) : undefined;
  const isi = makaraIsisi(once.slot != null ? amsMakarasiBul(conn.print, once.slot)?.tray : null);
  const hataOnce = Number(conn.print.print_error) || 0;
  await birKezGonder(conn, serial, makaraKomutu(hedef, aktif ?? "dis", isi));
  publishPushall(conn, serial);

  const basla = Date.now();
  let basladi = false;
  let durdu = 0;
  let adim: MakaraAdimi = "bekliyor";
  for (;;) {
    const p = conn.print;
    const ams = amsDurumunuCoz(p.ams_status);
    if (ams.degisiyor) { basladi = true; durdu = 0; }
    const sayi = (v: unknown) => (typeof v === "number" ? Math.round(v) : null);
    if (ams.adim) adim = ams.adim;
    onOlay({ adim, sicaklik: sayi(p.nozzle_temper), hedefIsi: sayi(p.nozzle_target_temper) || null });
    const hata = Number(p.print_error) || 0;
    if (hata && hata !== hataOnce) {
      throw new Error(bambuHataAciklamasi(hata, bambuModelOneki(serial)) ?? "Yazıcı işlemi tamamlayamadı. Ekranını kontrol et.");
    }
    const simdi = kafadaki();
    if (!ams.degisiyor && (hedef ? simdi.slot === hedefNo : simdi.bos)) return;
    const gecen = Date.now() - basla;
    if (!basladi && gecen > (opts.baslamaMs ?? 25_000)) throw new Error("Yazıcı işlemi başlatmadı. Ekranını kontrol et.");
    if (basladi && !ams.degisiyor) {
      durdu ||= Date.now();
      if (Date.now() - durdu > (opts.baslamaMs ?? 25_000)) throw new Error("İşlem yarıda kaldı. Yazıcının ekranını kontrol et.");
    }
    if (gecen > (opts.azamiMs ?? 8 * 60_000)) throw new Error("İşlem çok uzun sürdü. Yazıcının ekranını kontrol et.");
    if (!conn.connected && Date.now() - conn.disconnectedAt > 60_000) throw new Error("Bağlantı koptu. Yazıcının ekranını kontrol et.");
    await new Promise((r) => setTimeout(r, opts.yoklamaMs ?? 700));
  }
}

/**
 * Kartın gerçek boyutu ve boş alanı (bayt) — Bambu Studio'nun okuduğu alanlar
 * (`device.cam.tl_external_total_kb` / `_free_kb`). Her model bildirmiyor → null.
 */
export function bambuKartBoyutu(print: Record<string, any> | undefined | null): { toplam: number; bos: number | null } | null {
  const cam = print?.device?.cam;
  const kb = (v: unknown) => { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? n * 1024 : null; };
  const toplam = kb(cam?.tl_external_total_kb);
  if (!toplam) return null;
  const bos = kb(cam?.tl_external_free_kb);
  return { toplam, bos: bos != null && bos <= toplam ? bos : null };
}

/** Raporun ışık durumu; yazıcı ışık bildirmiyorsa null (düğme çizilmez). */
export function bambuIsikDurumu(print: Record<string, any> | undefined | null): boolean | null {
  const l = Array.isArray(print?.lights_report) ? print.lights_report.find((x: any) => x?.node === "chamber_light") : null;
  return l && typeof l.mode === "string" ? l.mode !== "off" : null;
}

/** Işığı aç/kapat ve rapordan doğrula. */
export async function bambuIsik(host: string, accessCode: string, serial: string, ac: boolean): Promise<boolean> {
  const conn = await tazeBaglanti(host, accessCode, serial);
  if (bambuIsikDurumu(conn.print) == null) throw new Error("Bu yazıcının ışığı uygulamadan yönetilemiyor.");
  await birKezGonder(conn, serial, { system: {
    sequence_id: "0", command: "ledctrl", led_node: "chamber_light", led_mode: ac ? "on" : "off",
    led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0,
  } });
  if (!(await rapordaGorundu(conn, serial, () => bambuIsikDurumu(conn.print) === ac))) {
    throw new Error("Işık komutu gönderildi ama yazıcı uygulamadı.");
  }
  return ac;
}

/** Taze rapor iste ve koşul sağlanana kadar (en çok 6 sn) bekle. */
async function rapordaGorundu(conn: Conn, serial: string, kosul: () => boolean): Promise<boolean> {
  publishPushall(conn, serial);
  const son = Date.now() + 6000;
  while (Date.now() < son) {
    if (kosul()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** Kameranın her baskıyı karta kaydetme ayarı (`ipcam.ipcam_record`); bildirilmiyorsa null. */
export function bambuKayitDurumu(print: Record<string, any> | undefined | null): boolean | null {
  const d = print?.ipcam?.ipcam_record;
  return d === "enable" ? true : d === "disable" ? false : null;
}

/** Baskı kaydını aç/kapat ve rapordan doğrula — Bambu Studio'nun gönderdiği komut. Canlı görüntüye dokunmaz. */
export async function bambuKayit(host: string, accessCode: string, serial: string, ac: boolean): Promise<boolean> {
  const conn = await tazeBaglanti(host, accessCode, serial);
  if (bambuKayitDurumu(conn.print) == null) throw new Error("Bu yazıcının kamera kaydı uygulamadan yönetilemiyor.");
  await birKezGonder(conn, serial, { camera: { sequence_id: "0", command: "ipcam_record_set", control: ac ? "enable" : "disable" } });
  if (!(await rapordaGorundu(conn, serial, () => bambuKayitDurumu(conn.print) === ac))) {
    throw new Error("Komut gönderildi ama yazıcı kayıt ayarını değiştirmedi.");
  }
  return ac;
}

/** Ekranda kalan hata uyarısını kapat (yazıcının "Tamam"ı). Süren baskıyı etkilemez. */
export async function bambuHataTemizle(host: string, accessCode: string, serial: string): Promise<void> {
  const conn = await tazeBaglanti(host, accessCode, serial);
  await birKezGonder(conn, serial, { print: {
    sequence_id: "0", command: "clean_print_error", subtask_id: String(conn.print.subtask_id ?? "0"), print_error: Number(conn.print.print_error) || 0,
  } });
  publishPushall(conn, serial);
}

/** Nozul ve/veya tabla hedef sıcaklığı — yalnız yazıcı boştayken. */
export async function bambuSicaklik(
  host: string, accessCode: string, serial: string, isi: { nozul?: number; tabla?: number },
): Promise<void> {
  const conn = await tazeBaglanti(host, accessCode, serial);
  if (!bosta(conn)) throw new Error("Baskı sürerken sıcaklık buradan değiştirilemez.");
  const satirlar = [
    ...(isi.tabla != null ? [`M140 S${isi.tabla}`] : []),
    ...(isi.nozul != null ? [`M104 S${isi.nozul}`] : []),
  ];
  if (!satirlar.length) return;
  await birKezGonder(conn, serial, { print: { sequence_id: "0", command: "gcode_line", param: satirlar.join("\n") + "\n" } });
  publishPushall(conn, serial);
  const son = Date.now() + 8000;
  while (Date.now() < son) {
    const p = conn.print;
    if ((isi.tabla == null || Number(p.bed_target_temper) === isi.tabla) && (isi.nozul == null || Number(p.nozzle_target_temper) === isi.nozul)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("Sıcaklık komutu gönderildi ama yazıcı uygulamadı.");
}

/**
 * `ams_filament_setting` yanıtı ret ise kullanıcıya dönük mesaj, değilse null (saf — test edilir).
 * Kod, uygulamadaki resmi Bambu sözlüğünden açıklanır.
 */
export function bambuKomutReddi(yanit: Record<string, unknown> | null | undefined, serial?: string | null): string | null {
  if (!yanit || String(yanit.result ?? "").toLowerCase() !== "fail") return null;
  const sayi = Number(yanit.err_code);
  const kod = Number.isFinite(sayi) ? bambuHataKodu(sayi) : null;
  if (kod === "05024001") return "Yazıcı bir baskı işinde — filament ayarı baskı bitince değiştirilebilir.";
  if (kod) {
    const aciklama = bambuHataAciklamasi(sayi, bambuModelOneki(serial));
    return aciklama ? `Yazıcı kabul etmedi: ${aciklama}` : `Yazıcı kabul etmedi (kod ${kod}).`;
  }
  return "Yazıcı bu ayarı kabul etmedi.";
}

/**
 * `ams_filament_setting` komutunu hazırla (saf — test edilir). Makara bulunamazsa ya da etiketliyse
 * (RFID: `tag_uid` sıfırdan farklı) kullanıcıya dönük hata fırlatır.
 */
export function bambuFilamentKomutu(
  print: Record<string, any> | undefined | null,
  slot: number,
  ayar: { renk: string | null; tip: string | null },
): { komut: { print: Record<string, unknown> }; yeniRenk: string; yeniTip: string } {
  const hedef = amsMakarasiBul(print, slot);
  if (!hedef) throw new Error("Makara bulunamadı.");
  const t = hedef.tray;
  if (typeof t.tag_uid === "string" && /[1-9a-f]/i.test(t.tag_uid)) {
    throw new Error("Bu makaranın bilgisi etiketinden okunuyor — değiştirilemez.");
  }
  const mevcutTip = typeof t.tray_type === "string" && t.tray_type ? t.tray_type : null;
  const yeniTip = ayar.tip ?? mevcutTip ?? "PLA";
  const tipDegisti = yeniTip !== mevcutTip;
  const profil = BAMBU_FILAMENT_PROFILI[yeniTip] ?? BAMBU_FILAMENT_PROFILI.PLA;
  const sayi = (v: unknown) =>
    (typeof v === "string" || typeof v === "number") && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  const yeniRenk = ayar.renk ?? (typeof t.tray_color === "string" ? t.tray_color.slice(0, 6).toUpperCase() : "FFFFFF");
  return {
    yeniRenk,
    yeniTip,
    komut: {
      print: {
        sequence_id: "0",
        command: "ams_filament_setting",
        ams_id: hedef.amsId,
        tray_id: hedef.yuva,
        tray_info_idx: !tipDegisti && typeof t.tray_info_idx === "string" && t.tray_info_idx ? t.tray_info_idx : profil.idx,
        tray_color: `${yeniRenk}FF`,
        nozzle_temp_min: (!tipDegisti && sayi(t.nozzle_temp_min)) || profil.min,
        nozzle_temp_max: (!tipDegisti && sayi(t.nozzle_temp_max)) || profil.max,
        tray_type: yeniTip,
      },
    },
  };
}

/** Ekrandaki makara numarası → rapordaki ham makara + birim numarası (amsYuvalariCoz ile aynı numaralama). */
export function amsMakarasiBul(
  print: Record<string, any> | undefined | null,
  slot: number,
): { amsId: number; yuva: number; tray: Record<string, any> } | null {
  const units = print?.ams?.ams;
  if (!Array.isArray(units)) return null;
  for (let sira = 0; sira < units.length; sira++) {
    const unit = units[sira];
    const birim = Number(unit?.id);
    const amsId = Number.isFinite(birim) ? birim : sira;
    const trays = Array.isArray(unit?.tray) ? unit.tray : [];
    for (let i = 0; i < trays.length; i++) {
      const t = trays[i];
      const idNum = Number(t?.id);
      const yuva = Number.isFinite(idNum) ? idNum : i;
      const no = units.length === 1 ? yuva : sira * 4 + yuva;
      if (no === slot) return { amsId, yuva, tray: t ?? {} };
    }
  }
  return null;
}

/**
 * BAŞLANGIÇTA PARÇA ATLA — kullanıcı baskıyı başlatırken "bu parçaları basma" dediyse.
 *
 * Başlatma sonrası önce `PREPARE` (dosya hazırlanıyor), sonra `RUNNING` gelir; bu anda yazıcı
 * hâlâ başlangıç hazırlığındadır (ısınma, tesviye, temizlik). O sırada gönderilen atlama yazıcıda
 * kabul görünüp UYGULANMADI (6 Ara 2026, A1 Eski — parça basıldı). Bu yüzden burada yalnız yeni
 * iş görülene dek beklenir ve istek SIRAYA konur; yazıcı ilk katmana geçince rapor işleyicisi
 * gönderir (bkz. `bambuSkipObjects`, bambu-atlama.ts).
 *
 * `onceki`: baskı komutundan hemen önceki durum. Durdurulan baskıdan kalan FAILED (ya da biten
 * baskının FINISH'i) yeni iş başlayana dek raporlarda durur — bu "baskı bitti/başarısız" sayılırsa
 * sıra hiç kurulmaz ve seçilmeyen parçalar basılır (6 Ara 2026, A1 Eski).
 */
export async function bambuBaslangictaAtla(
  host: string,
  accessCode: string,
  serial: string,
  ids: number[],
  opts: {
    azamiMs?: number; onBekle?: () => void; isAdi?: string | null; onceki?: BaslatmaOncesi | null;
    /** Başlaması henüz doğrulanmamışsa beklenen adı tüm süre boyunca bekle. */
    kesinAd?: boolean;
  } = {},
): Promise<{ ok: boolean }> {
  const son = Date.now() + (opts.azamiMs ?? 180_000);
  let farkliAdBasi: number | null = null;
  const bayatBitis = (opts.onceki?.gcodeState ?? "").toUpperCase();
  let isGoruldu = false;
  let hazir: string | undefined;
  while (Date.now() < son) {
    const s = await getBambuStatus(host, accessCode, serial);
    const durum = (s.gcodeState ?? "").toUpperCase();
    if (durum === "RUNNING" || durum === "PAUSE" || durum === "PREPARE" || durum === "SLICING") isGoruldu = true;
    if (durum === "RUNNING" || durum === "PAUSE") {
      // Yeni işin adı görülmeden sıraya koyma: ad sonradan değişirse sıra "başka iş" diye silinirdi.
      if (s.jobKey && (!opts.isAdi || bambuIsEslesiyor(s.filename, opts.isAdi))) { hazir = s.jobKey; break; }
      // Eski ad birkaç rapor kalabilir. Süre dolması farklı işe izin vermez.
      farkliAdBasi ??= Date.now();
      if (!opts.kesinAd && Date.now() - farkliAdBasi >= 20_000) return { ok: false };
    }
    // Komuttan önceki bitiş durumu, yeni iş görülene dek bu işin sonu DEĞİL.
    if ((durum === "FAILED" || durum === "FINISH") && (isGoruldu || durum !== bayatBitis)) return { ok: false };
    opts.onBekle?.();
    await new Promise((r) => setTimeout(r, 2000));
  }
  // İş süre içinde başlamadı: sıra KURMA — sonradan aynı dosya elle başlatılırsa parçalar habersiz atlanırdı.
  if (!hazir) return { ok: false };
  try {
    await bambuSkipObjects(host, accessCode, serial, ids, { jobKey: hazir });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * MADDE 10 — Bambu'da hız "profil" ile ayarlanır (serbest yüzde yok):
 *   1 sessiz (%50) · 2 standart (%100) · 3 hızlı (%124) · 4 çok hızlı (%166)
 * Komut: `{ print: { command: "print_speed", param: "<1-4>" } }`. Uygulandığı `spd_lvl`'den doğrulanır.
 */
export const BAMBU_SPEED_LEVELS: readonly { level: number; label: string; pct: number }[] = [
  { level: 1, label: "Sessiz", pct: 50 },
  { level: 2, label: "Standart", pct: 100 },
  { level: 3, label: "Hızlı", pct: 124 },
  { level: 4, label: "Çok hızlı", pct: 166 },
];

export async function bambuSetSpeedLevel(
  host: string, accessCode: string, serial: string, level: number,
): Promise<number> {
  if (!BAMBU_SPEED_LEVELS.some((l) => l.level === level)) {
    throw new Error("Geçersiz hız profili.");
  }
  const conn = ensureConn(host, accessCode, serial);
  if (!conn.connected) throw new Error("Yazıcı bağlı değil — komut gönderilmedi.");
  await new Promise<void>((resolve, reject) => {
    conn.client.publish(
      `device/${serial}/request`,
      JSON.stringify({ print: { sequence_id: "0", command: "print_speed", param: String(level) } }),
      { qos: 0 },
      (err) => {
        if (!err) { resolve(); return; }
        console.warn("[bambu] print_speed publish hatası:", err);
        reject(new Error("Hız değiştirilemedi."));
      }
    );
  });
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (typeof conn.print.spd_lvl === "number" && conn.print.spd_lvl === level) return level;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("Hız komutu gönderildi ama yazıcı yeni değeri uygulamadı.");
}

/**
 * Yazıcının bir SONRAKİ raporunu bekler (en fazla `tavanMs`).
 *
 * Baskı doğrulaması eskiden her turda körlemesine 1600 ms uyuyordu; A1 saniyede bir rapor
 * bastığı için bu, hiçbir işe yaramadan garanti gecikme demekti. Şimdi rapor gelir gelmez
 * devam ediliyor. Damga karşılaştırması korunuyor: komuttan ÖNCEKİ (bayat) durum okunursa
 * döngü "yazıcı reddetti" diye yanlış alarm veriyordu.
 *
 * Bağlantı yoksa/rapor gelmezse tavana kadar bekler — yani en kötü ihtimalde eski davranış.
 */
/** Son işin bitişinden sonra yeni iş için daha ne kadar beklenmeli (ms). Bitiş görülmediyse 0. */
export function bambuBitisBeklemesiMs(host: string, accessCode: string, serial: string): number {
  return bitisBeklemesiMs(ensureConn(host, accessCode, serial).bitisAni || null, Date.now());
}

export async function bambuRaporBekle(
  host: string,
  accessCode: string,
  serial: string,
  sonrasi: number,
  tavanMs: number,
): Promise<number> {
  const conn = ensureConn(host, accessCode, serial);
  const bitis = Date.now() + tavanMs;
  while (Date.now() < bitis) {
    if (conn.lastMessageAt > sonrasi) return conn.lastMessageAt;
    await new Promise((r) => setTimeout(r, 80));
  }
  return conn.lastMessageAt;
}


export interface BambuSlot {
  /** Ekranda ve eşlemede kullanılan makara numarası (0 tabanlı, yazıcı içinde TEK). */
  slot: number;
  color: string;
  type: string;
  remain: number | null;
  empty: boolean;
  /** Makaranın takılı olduğu AMS biriminin yazıcıdaki numarası (A2L'nin AMS Lite'ı: 16). */
  amsId: number;
  /** Birim içindeki makara (0-3). */
  yuva: number;
}

function hexFromBambu(c?: unknown): string {
  if (typeof c === "string" && c.replace(/[^0-9a-fA-F]/g, "").length >= 6) return `#${c.slice(0, 6)}`;
  return "#9ca3af";
}

/**
 * Rapordaki AMS birimleri → makaralar. Makara numarası birim SIRASI × 4 + birim içi makara:
 * tek AMS'li yazıcıda 0-3 (A1'deki gibi), birden çok birimde çakışmaz. Birimin yazıcıdaki
 * GERÇEK numarası ayrıca tutulur — baskı komutu onu ister (A2L'nin AMS Lite'ı 16 numaralı).
 */
export function amsYuvalariCoz(print: Record<string, any> | undefined | null): BambuSlot[] {
  const units = print?.ams?.ams;
  if (!Array.isArray(units)) return [];
  const slots: BambuSlot[] = [];
  units.forEach((unit: any, sira: number) => {
    const birim = Number(unit?.id);
    const amsId = Number.isFinite(birim) ? birim : sira;
    const trays = Array.isArray(unit?.tray) ? unit.tray : [];
    trays.forEach((t: any, i: number) => {
      const idNum = Number(t?.id);
      const yuva = Number.isFinite(idNum) ? idNum : i;
      const type = typeof t?.tray_type === "string" ? t.tray_type : "";
      slots.push({
        slot: units.length === 1 ? yuva : sira * 4 + yuva,
        color: hexFromBambu(t?.tray_color),
        type,
        remain: typeof t?.remain === "number" ? t.remain : null,
        empty: !type,
        amsId,
        yuva,
      });
    });
  });
  return slots;
}

/** A2L'ye bağlanan AMS Lite'ın birim numarası — diğer AMS'ler 0-3, AMS HT 128-135. */
export const A2L_AMS_LITE_ID = 16;

/**
 * BASKI KOMUTUNUN AMS EŞLEMESİ — düz dizi (`ams_mapping`) + ayrıntılı dizi (`ams_mapping2`).
 *
 * ⚠️ 25 Eyl 2026: A2L'ye AMS Lite takılınca baskı yazıcıya gidiyor ama PREPARE'de takılıp
 * kalıyordu. Birim 16 numaralı; yalnız düz eşleme ("makara 3") gönderince yazıcı hangi birimi
 * kastettiğimizi bilemiyor. Dilimleyicinin gönderdiği gibi `ams_mapping2`
 * ({ams_id, slot_id}) de gönderilir. Kurallar yazıcının kendi eşlemesiyle doğrulanmış kaynaktan
 * (bambuddy): A2L AMS Lite'ta düz değer birim içi makara (0-3), ayrıntılıda {16, makara};
 * normal AMS'te düz = birim×4+makara; AMS HT'de düz = birim numarası, makara 0; kullanılmayan
 * renk -1 / {255, 255}.
 */
export function bambuAmsEslemesi(
  eslem: readonly number[],
  yuvalar: readonly BambuSlot[],
): { duz: number[]; ayrintili: Array<{ ams_id: number; slot_id: number }> } {
  const duz: number[] = [];
  const ayrintili: Array<{ ams_id: number; slot_id: number }> = [];
  for (const v of eslem) {
    if (!Number.isFinite(v) || v < 0) {
      duz.push(-1);
      ayrintili.push({ ams_id: 255, slot_id: 255 });
      continue;
    }
    const y = yuvalar.find((s) => s.slot === v);
    const amsId = y ? y.amsId : Math.floor(v / 4);
    const yuva = y ? y.yuva : v % 4;
    if (amsId >= 128 && amsId < 254) {
      duz.push(amsId);
      ayrintili.push({ ams_id: amsId, slot_id: 0 });
    } else if (amsId === A2L_AMS_LITE_ID) {
      duz.push(yuva);
      ayrintili.push({ ams_id: amsId, slot_id: yuva });
    } else {
      duz.push(amsId * 4 + yuva);
      ayrintili.push({ ams_id: amsId, slot_id: yuva });
    }
  }
  return { duz, ayrintili };
}

/**
 * Raporun `tray_now`'ı → makara numarası. Normal AMS'te tray_now birim×4+makara; A2L'nin AMS
 * Lite'ında birim içi makara (0-3) geliyor. 254/255 = dış makara → null.
 */
export function aktifYuva(trayNow: number, yuvalar: readonly BambuSlot[]): number | null {
  if (!Number.isFinite(trayNow) || trayNow < 0 || trayNow >= 254) return null;
  if (yuvalar.length === 0) return trayNow < 250 ? trayNow : null;
  const bul = (amsId: number, yuva: number) => yuvalar.find((s) => s.amsId === amsId && s.yuva === yuva)?.slot ?? null;
  if (trayNow >= 128) return bul(trayNow, 0);
  return bul(Math.floor(trayNow / 4), trayNow % 4) ?? (trayNow < 4 ? bul(A2L_AMS_LITE_ID, trayNow) : null);
}

/** AMS slotları (numara + renk + materyal) — baskı öncesi yüklü filamentleri göstermek için. */
export async function getBambuAmsSlots(host: string, accessCode: string, serial: string): Promise<BambuSlot[]> {
  const conn = ensureConn(host, accessCode, serial);
  // TAZELİK: renk-eşleme ekranı her açıldığında makinedeki GÜNCEL AMS renkleri görünmeli.
  // Bağlıysak ve son tam-durum eskiyse pushall iste (≤60sn'de bir — A1 sık pushall sevmez;
  // aradaki filament değişiklikleri zaten delta raporla anında düşer) ve taze raporu kısaca bekle.
  if (conn.connected && conn.hasData && Date.now() - conn.lastPushallAt > 60_000) {
    conn.lastPushallAt = Date.now();
    const askedAt = Date.now();
    try {
      conn.client.publish(
        `device/${serial}/request`,
        JSON.stringify({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } }),
        { qos: 0 }
      );
    } catch { /* istek gitmezse eldeki veriyle devam */ }
    const freshDeadline = Date.now() + 1200;
    while (Date.now() < freshDeadline && conn.lastMessageAt < askedAt) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  if (!conn.print?.ams) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !conn.print?.ams) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return amsYuvalariCoz(conn.print);
}

export interface BambuAmsDurumu {
  /** AMS takılı mı? Rapor henüz gelmediyse ya da alan yoksa null (bilinmiyor → karar verme). */
  amsVar: boolean | null;
  /** Dış makara (AMS'siz baskıda filament buradan gelir) — rapor veriyorsa. */
  harici: { renk: string; tip: string } | null;
}

/**
 * Rapordan AMS durumu. Ölçüldü (23 Eyl 2026, AMS'siz A2L): `ams.ams: []`, `ams_exist_bits: "0"`;
 * dış makara yeni biçimde `vir_slot` dizisinde (id "255"), eski biçimdeki `vt_tray` yok.
 * A1 (AMS lite takılı) `ams.ams` içinde birim + 4 makara, `ams_exist_bits: "1"` gönderir.
 */
export function amsDurumuCoz(print: Record<string, any> | undefined | null): BambuAmsDurumu {
  const ams = print?.ams;
  let amsVar: boolean | null = null;
  if (ams && typeof ams === "object") {
    if (Array.isArray(ams.ams)) amsVar = ams.ams.length > 0;
    else if (typeof ams.ams_exist_bits === "string") {
      const bitler = parseInt(ams.ams_exist_bits, 16);
      if (Number.isFinite(bitler)) amsVar = bitler > 0;
    }
  }
  const disKaynak = Array.isArray(print?.vir_slot) ? print.vir_slot : print?.vt_tray ? [print.vt_tray] : [];
  const dis = disKaynak.find((t: any) => t && typeof t.tray_type === "string" && t.tray_type) ?? null;
  return {
    amsVar,
    harici: dis ? { renk: hexFromBambu(dis.tray_color), tip: dis.tray_type } : null,
  };
}

/** Yazıcının AMS durumu + makaraları — renk ekranı ve baskı başlatma kararı için (taze rapor). */
export async function getBambuAmsDurumu(
  host: string, accessCode: string, serial: string,
): Promise<BambuAmsDurumu & { slots: BambuSlot[] }> {
  const slots = await getBambuAmsSlots(host, accessCode, serial);
  return { slots, ...amsDurumuCoz(conns.get(connKey(host, serial, accessCode))?.print) };
}

/** Bağlantı hatası ile yazıcının açık reddini ayır. Yalnız FTP adımı tekrarlanabilir. */
class BambuFtpKesintisi extends Error {
  constructor(mesaj: string, readonly sadeceBoyut: boolean) {
    super(mesaj);
  }
}

function ftpAgKesintisi(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const kod = (e as NodeJS.ErrnoException).code || "";
  return /^(ECONNRESET|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ECONNREFUSED)$/.test(kod) ||
    /zaman aşımı|bağlantı(sı)? kapandı|veri bağlantısı kesildi/i.test(e.message);
}

/** Bir soket olayını promise'e çevir (timeout + tek seferlik error guard ile). */
function onceEvt(em: NodeJS.EventEmitter, ev: string, timeoutMs: number, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { cleanup(); reject(new Error(`${label} zaman aşımı`)); }, timeoutMs);
    const ok = () => { cleanup(); resolve(); };
    const er = (e: Error) => { cleanup(); reject(e); };
    const closed = () => er(new Error(label + " sırasında bağlantı kapandı"));
    const cleanup = () => {
      clearTimeout(to);
      em.removeListener(ev, ok);
      em.removeListener("error", er);
      em.removeListener("close", closed);
    };
    if (ev !== "close") em.once("close", closed);
    em.once(ev, ok);
    em.once("error", er);
  });
}

/** Türkçe/özel karakterleri temizleyip güvenli ASCII uzak dosya adı üretir.
 *  ".gcode.3mf" → ".3mf". stem = yazıcının subtask_name olarak raporladığı ad (ürün eşleştirme anahtarı). */
const TR_MAP: Record<string, string> = { "ç": "c", "Ç": "C", "ğ": "g", "Ğ": "G", "ı": "i", "İ": "I", "ö": "o", "Ö": "O", "ş": "s", "Ş": "S", "ü": "u", "Ü": "U" };
function safeRemoteName(original: string): { remote: string; stem: string } {
  const low = original.toLowerCase();
  const ext = low.endsWith(".gcode.3mf") || low.endsWith(".3mf") ? ".3mf"
    : low.endsWith(".gcode") ? ".gcode"
    : low.endsWith(".gco") ? ".gco"
    : low.endsWith(".g") ? ".g"
    : (original.match(/\.[^.]+$/)?.[0]?.toLowerCase() ?? "");
  const cutLen = low.endsWith(".gcode.3mf") ? ".gcode.3mf".length : ext.length;
  let stem = original.slice(0, original.length - cutLen);
  stem = stem.replace(/[çÇğĞıİöÖşŞüÜ]/g, (ch) => TR_MAP[ch] ?? ch);
  stem = stem.normalize("NFKD").replace(/[^\x20-\x7E]/g, "");
  stem = stem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^[_.-]+|[_.-]+$/g, "");
  if (!stem) stem = "print";
  return { remote: `${stem}${ext}`, stem };
}

/**
 * Bambu deposuna (A1: dahili eMMC = FTP kökü) implicit FTPS (990) ile RAW Node-`tls` upload.
 * basic-ftp'nin upload yolu Bambu vsftpd ile çalışmıyordu: LIST/indirme TLS-1.2 ile çalışıyor ama
 * STOR/yükleme veri bağlantısı asılıyor (basic-ftp upload'ta data secureConnect'i kendi akışında
 * bekliyor; vsftpd ssl_session_reuse + implicit data ile uyumsuz). Bu yüzden soketleri elle sürüyoruz:
 *   - Kontrol: implicit TLS 1.2 (vsftpd ssl_session_reuse_required), self-signed cert.
 *   - PASV → port'u al, host'u YOK SAY (0.0.0.0 olabilir) → bilinen yazıcı IP'sine bağlan.
 *   - Veri soketi: kontrol TLS OTURUMUNU yeniden kullan (session) → vsftpd kabul eder.
 *   - STOR → 150 → veriyi parça parça yaz (onProgress) → 226.
 * Access code asla loglanmaz (trace'te PASS***).
 */
async function bambuFtpUpload(
  host: string,
  accessCode: string,
  fileBuf: Buffer,
  remoteName: string,
  onProgress?: (pct: number) => void,
  timing?: PrintTrace,
): Promise<void> {
  timing?.enter("baglanti");
  if (timing) timing.attempts++;
  const trace: string[] = [];
  const total = fileBuf.length;
  const baseTls: tls.ConnectionOptions = { rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2", servername: host };
  let ctrl: tls.TLSSocket | null = null;
  let dataPlain: net.Socket | null = null;
  let data: tls.TLSSocket | null = null;
  let inbuf = "";
  let ctrlUyandir: (() => boolean) | null = null;
  let ctrlErr: Error | null = null;
  let dataErr: Error | null = null;
  let stage = "connect";

  // Kontrol yanıtını oku (FTP final satırı: "NNN <metin>"; çok satırlı yanıtta öncekiler atılır).
  const nextReply = (timeoutMs = 20000): Promise<{ code: number; text: string }> =>
    new Promise((resolve, reject) => {
      /**
       * ⚠️ 40 ms'lik yoklama DEĞİL, olay tabanlı. Ölçüldü (20 Ağu 2026): yanıt başına 42-48 ms,
       * oysa yazıcıya gidiş-dönüş 3-5 ms — aradaki fark tamamen yoklama aralığıydı. Bir yükleme
       * yedi yanıt bekliyor, yani her baskıda boşa giden ~0,3 sn.
       */
      let zamanlayici: ReturnType<typeof setTimeout> | null = null;
      const bitir = () => {
        if (zamanlayici) clearTimeout(zamanlayici);
        ctrlUyandir = null;
      };
      const dene = (): boolean => {
        if (ctrlErr) { bitir(); reject(ctrlErr); return true; }
        const m = inbuf.match(/^(\d{3}) ([^\r\n]*)\r?\n/m);
        if (!m) return false;
        bitir();
        inbuf = inbuf.slice(inbuf.indexOf(m[0]) + m[0].length);
        // 421 ile sunucu kontrol kanalını kapatıyor. Yalnız dosya gönderimi
        // başlamadan bunu geçici kesinti say. 530 erişim reddi olarak kalır.
        if (m[1] === "421" && (stage === "connect" || stage === "login" || stage === "pasv")) {
          trace.push("FTP»421");
          reject(new BambuFtpKesintisi("Yazıcının FTP hizmeti geçici olarak kullanılamıyor.", false));
          return true;
        }
        resolve({ code: parseInt(m[1], 10), text: m[2] });
        return true;
      };
      // Veri zaten tampondaysa beklemeden dön; değilse soket olayı uyandırsın.
      if (dene()) return;
      zamanlayici = setTimeout(() => {
        bitir();
        reject(new Error("kontrol yanıtı zaman aşımı"));
      }, timeoutMs);
      ctrlUyandir = dene;
    });

  const cmd = async (line: string, label?: string): Promise<{ code: number; text: string }> => {
    if (!ctrl) throw new Error("kontrol soketi yok");
    ctrl.write(line + "\r\n");
    const r = await nextReply();
    trace.push(`${label ?? line.split(" ")[0]}»${r.code}`);
    return r;
  };

  try {
    ctrl = tls.connect({ ...baseTls, host, port: 990 });
    ctrl.on("error", (e: Error) => { ctrlErr = e; ctrlUyandir?.(); });
    ctrl.once("close", () => { ctrlErr ??= new Error("FTP bağlantısı kapandı"); ctrlUyandir?.(); });
    ctrl.on("data", (d: Buffer) => { inbuf += d.toString("latin1"); ctrlUyandir?.(); });
    await onceEvt(ctrl, "secureConnect", 15000, "kontrol TLS");
    ctrl.setTimeout(0);
    if ((await nextReply()).code !== 220) throw new Error("FTP hazır değil");
    timing?.enter("oturum");
    stage = "login";
    const user = await cmd("USER bblp");
    if (user.code !== 230 && (user.code !== 331 || (await cmd("PASS " + accessCode, "PASS***")).code !== 230)) {
      throw new Error("FTP girişi reddedildi");
    }
    if ((await cmd("TYPE I")).code !== 200) throw new Error("İkili aktarım açılamadı");
    timing?.enter("veriKanali");
    stage = "pasv";
    const pasv = await cmd("PASV");
    const mm = pasv.text.match(/(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/);
    if (!mm) throw new Error("PASV ayrıştırılamadı");
    const dataPort = (+mm[5]) * 256 + (+mm[6]);
    if (pasv.code !== 227 || !dataPort || dataPort > 65535) throw new Error("Geçersiz veri portu");
    stage = "data-conn";
    dataPlain = net.connect(dataPort, host);
    dataPlain.on("error", (e: Error) => { dataErr = e; });
    await onceEvt(dataPlain, "connect", 15000, "veri soketi");
    stage = "data-tls";
    // Veri soketini kontrol TLS OTURUMUYLA sar (vsftpd oturum yeniden kullanımı şart koşuyor).
    data = tls.connect({
      ...baseTls,
      socket: dataPlain,
      session: ctrl.getSession() ?? undefined,
      secureContext: tls.createSecureContext({ minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }),
    });
    data.on("error", (e: Error) => { dataErr = e; });
    await onceEvt(data, "secureConnect", 15000, "veri TLS");
    trace.push(`DATA-TLS${data.isSessionReused() ? "+reuse" : ""}`);
    stage = "stor";
    ctrl.write(`STOR ${remoteName}\r\n`);
    const r150 = await nextReply();
    trace.push(`STOR»${r150.code}`);
    if (![125, 150].includes(r150.code)) throw new Error("Yükleme kabul edilmedi");
    timing?.enter("yukleme");
    stage = "upload";
    /**
     * Ölçüldü: Bambu'nun FTP'si 183 KB/sn veriyor — yazıcının kendi sınırı, hızlandıramayız.
     * Ama 256 KB'lık parçalarla ilerleme çubuğu 1,6 MB'lık dosyada yalnız 7 kez sıçrıyordu.
     * Küçük parça hızı değiştirmez, çubuğu akıtır. Yüzde DEĞİŞMEDİKÇE olay gönderilmez —
     * dev dosyada binlerce gereksiz mesaj birikmesin.
     */
    const CHUNK = 32 * 1024;
    let sonPct = -1;
    for (let off = 0; off < total; off += CHUNK) {
      if (dataErr || ctrlErr || data.destroyed) throw new Error("Veri bağlantısı kesildi");
      const chunk = fileBuf.subarray(off, Math.min(off + CHUNK, total));
      if (!data.write(chunk)) await onceEvt(data, "drain", 30000, "veri akış");
      if (timing) timing.bytesSent += chunk.length;
      const pct = Math.min(99, Math.round(((off + chunk.length) / total) * 100));
      if (pct !== sonPct) { sonPct = pct; onProgress?.(pct); }
    }
    if (dataErr || ctrlErr || data.destroyed) throw new Error("Veri bağlantısı kesildi");
    const kapanis = onceEvt(data, "close", 30000, "veri kapanış");
    data.end();
    await kapanis;
    if (dataErr) throw dataErr;
    data = null;
    const done = await nextReply(30000);
    trace.push("DONE»" + done.code);
    if (![226, 250].includes(done.code)) throw new Error("Aktarım tamamlanmadı");
    timing?.enter("dosyaDogrulama");
    stage = "verify";
    // Aynı oturumda ikili SIZE. Yalnız komutu açıkça desteklemeyen sürümlerde 226/250 ile yetin.
    const size = await cmd("SIZE " + remoteName);
    if ([500, 502, 504].includes(size.code)) {
      if (timing) timing.sizeUnsupported = true;
    } else if (ftpBoyutu(size) !== total) {
      throw new Error("Dosya boyutu doğrulanamadı");
    }
    onProgress?.(100);
    try { ctrl.write("QUIT\r\n"); } catch { /* yoksay */ }
  } catch (e) {
    // Etiketler ve sayısal yanıtlar dışında FTP konuşmasını kaydetme.
    console.error("[bambu-ftp]", stage, trace.join(" "));
    if (e instanceof BambuFtpKesintisi) throw e;
    const message = stage === "connect" ? "Yazıcıya FTP bağlantısı kurulamadı. Ağı ve yazıcının yerel bağlantısını kontrol et."
      : stage === "login" ? "FTP oturumu açılamadı. Yazıcının erişim kodunu kontrol et."
      : stage === "verify" ? "Yazıcıdaki dosya boyutu doğrulanamadı. Baskı komutu gönderilmedi."
      : "Dosya aktarımı tamamlanamadı. Yazıcı bağlantısını ve depolama alanını kontrol et.";
    if (ftpAgKesintisi(e)) {
      throw new BambuFtpKesintisi(stage === "login" ? "FTP oturumu sırasında bağlantı koptu." : message, stage === "verify");
    }
    throw new Error(message);
  } finally {
    try { data?.destroy(); } catch { /* yoksay */ }
    try { dataPlain?.destroy(); } catch { /* yoksay */ }
    try { ctrl?.destroy(); } catch { /* yoksay */ }
  }
}

/**
 * SIZE/DELE/LIST için HAFİF FTP oturumu — kanıtlanmış upload istemcisine DOKUNMADAN ayrı, küçük
 * istemci (aynı TLS 1.2 + oturum-yeniden-kullanım kuralları). SIZE ve DELE yalnız kontrol kanalı
 * kullanır (veri bağlantısı YOK — en güvenli); LIST tek veri bağlantısı açar (ilk veri bağlantısı
 * kontrol oturumunu yeniden kullanır — v0.19.2'de doğrulanan çalışan desen).
 */
async function bambuFtpQuery<T>(
  host: string,
  accessCode: string,
  run: (io: {
    cmd: (line: string | Buffer) => Promise<{ code: number; text: string }>;
    nextReply: (timeoutMs?: number) => Promise<{ code: number; text: string }>;
    openData: () => Promise<tls.TLSSocket>;
    readDataToEnd: (d: tls.TLSSocket, timeoutMs?: number) => Promise<string>;
  }) => Promise<T>
): Promise<T> {
  const baseTls: tls.ConnectionOptions = { rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2", servername: host };
  let ctrl: tls.TLSSocket | null = null;
  let dataPlain: net.Socket | null = null;
  let data: tls.TLSSocket | null = null;
  let inbuf = "";
  let ctrlUyandir: (() => boolean) | null = null;
  let ctrlErr: Error | null = null;

  const nextReply = (timeoutMs = 15000): Promise<{ code: number; text: string }> =>
    new Promise((resolve, reject) => {
      /**
       * ⚠️ 40 ms'lik yoklama DEĞİL, olay tabanlı. Ölçüldü (20 Ağu 2026): yanıt başına 42-48 ms,
       * oysa yazıcıya gidiş-dönüş 3-5 ms — aradaki fark tamamen yoklama aralığıydı. Bir yükleme
       * yedi yanıt bekliyor, yani her baskıda boşa giden ~0,3 sn.
       */
      let zamanlayici: ReturnType<typeof setTimeout> | null = null;
      const bitir = () => {
        if (zamanlayici) clearTimeout(zamanlayici);
        ctrlUyandir = null;
      };
      const dene = (): boolean => {
        if (ctrlErr) { bitir(); reject(ctrlErr); return true; }
        const m = inbuf.match(/^(\d{3}) ([^\r\n]*)\r?\n/m);
        if (!m) return false;
        bitir();
        inbuf = inbuf.slice(inbuf.indexOf(m[0]) + m[0].length);
        resolve({ code: parseInt(m[1], 10), text: m[2] });
        return true;
      };
      // Veri zaten tampondaysa beklemeden dön; değilse soket olayı uyandırsın.
      if (dene()) return;
      zamanlayici = setTimeout(() => {
        bitir();
        reject(new Error("FTP yanıtı zaman aşımı"));
      }, timeoutMs);
      ctrlUyandir = dene;
    });

  const cmd = async (line: string | Buffer): Promise<{ code: number; text: string }> => {
    if (!ctrl) throw new Error("kontrol soketi yok");
    ctrl.write(typeof line === "string" ? line + "\r\n" : Buffer.concat([line, Buffer.from("\r\n")])); // metin UTF-8 gider
    return nextReply();
  };

  const openData = async (): Promise<tls.TLSSocket> => {
    const pasv = await cmd("PASV");
    const mm = pasv.text.match(/(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/);
    if (!mm) throw new Error("PASV ayrıştırılamadı");
    const dataPort = (+mm[5]) * 256 + (+mm[6]); // host YOK SAYILIR (0.0.0.0 olabilir)
    dataPlain = net.connect(dataPort, host);
    await onceEvt(dataPlain, "connect", 10000, "veri soketi");
    data = tls.connect({
      ...baseTls,
      socket: dataPlain,
      session: ctrl!.getSession() ?? undefined,
      secureContext: tls.createSecureContext({ minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }),
    });
    await onceEvt(data, "secureConnect", 10000, "veri TLS");
    return data;
  };

  const readDataToEnd = (d: tls.TLSSocket, timeoutMs = 20000): Promise<string> =>
    new Promise((resolve, reject) => {
      let out = "";
      const to = setTimeout(() => reject(new Error("veri okuma zaman aşımı")), timeoutMs);
      d.on("data", (c: Buffer) => { out += c.toString("latin1"); });
      d.once("close", () => { clearTimeout(to); resolve(out); });
      d.once("error", (e: Error) => { clearTimeout(to); reject(e); });
    });

  try {
    ctrl = tls.connect({ ...baseTls, host, port: 990 });
    ctrl.on("error", (e: Error) => { ctrlErr = e; ctrlUyandir?.(); });
    ctrl.once("close", () => { ctrlErr ??= new Error("FTP bağlantısı kapandı"); ctrlUyandir?.(); });
    ctrl.on("data", (d: Buffer) => { inbuf += d.toString("latin1"); ctrlUyandir?.(); });
    await onceEvt(ctrl, "secureConnect", 10000, "kontrol TLS");
    ctrl.setTimeout(0);
    await nextReply(); // 220
    if ((await cmd("USER bblp")).code >= 400) throw new Error("USER reddedildi");
    if ((await cmd(`PASS ${accessCode}`)).code >= 400) throw new Error("FTP girişi reddedildi (access code?)");
    await cmd("TYPE I");
    const result = await run({ cmd, nextReply, openData, readDataToEnd });
    try { ctrl.write("QUIT\r\n"); } catch { /* yoksay */ }
    return result;
  } finally {
    // (cast: data/dataPlain closure içinde atanıyor — TS akış analizi burada null sanıyor)
    try { (data as tls.TLSSocket | null)?.destroy(); } catch { /* yoksay */ }
    try { (dataPlain as net.Socket | null)?.destroy(); } catch { /* yoksay */ }
    try { ctrl?.destroy(); } catch { /* yoksay */ }
  }
}

function ftpBoyutu(reply: { code: number; text: string }) {
  const value = reply.text.trim();
  if (reply.code !== 213 || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/** Yazıcıdaki dosyanın boyutu (yalnız kontrol kanalı — SIZE). Yoksa/hata → null. */
export async function bambuRemoteFileSize(
  host: string,
  accessCode: string,
  uploadName: string
): Promise<{ remote: string; stem: string; size: number | null }> {
  const { remote, stem } = safeRemoteName(uploadName);
  const size = await bambuFtpQuery(host, accessCode, async ({ cmd }) => {
    const r = await cmd(`SIZE ${remote}`);
    return ftpBoyutu(r);
  }).catch(() => null);
  return { remote, stem, size };
}

export interface BambuStorageFile { name: string; size: number; modified: number | null }

// A1 kullanıcı baskı dosyalarını /cache'te tutar (kök dizinde YALNIZ klasörler var: logger,
// recorder, cache, model, image, ipcam, timelapse...). Canlı FTP tanılamasıyla doğrulandı:
// kökte LIST → 8 klasör (hepsi elenir → "0 dosya" bug'ı); /cache'te → gerçek baskı dosyaları.
const BAMBU_FILES_DIR = "cache";

const LS_LINE = /^([-dl])[\w.+-]{9,}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\w{3}\s+\d+\s+[\d:]{4,5})\s+(.+?)\r?$/;

/**
 * FTP metni bayt bayt (latin1) okunur, ad ise UTF-8'dir. Çevrilmezse "bıçaksız" → "bÄ±Ã§aksÄ±z" görünüyor
 * ve silme komutu yazıcının tanımadığı bir adla gidiyordu (28 Ara 2026: A1'de 11 dosya hiç silinemiyordu).
 * Geçerli UTF-8 değilse olduğu gibi kalır.
 */
export function ftpAdiCoz(ham: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(ham, "latin1"));
  } catch {
    return ham;
  }
}

const duzAd = (n: string) => !!n && n !== "." && n !== ".." && !/[\\/\r\n]/.test(n);

/**
 * Dosyaları tek oturumda sil (yalnız kontrol kanalı). `yollar`: denenecek yerler. Oturum ortada koparsa
 * kalanlar için bir kez daha bağlanılır; o ana dek silinenler sayılır.
 */
async function ftpSil(
  host: string, accessCode: string, names: string[], yollar: (ad: string) => string[], onIlerle?: SilmeIlerlemesi,
): Promise<SilmeSonucu> {
  const adlar = [...new Set(names)];
  const kalan: string[] = adlar.filter((n) => !duzAd(n));
  const sira = adlar.filter(duzAd);
  let i = 0;
  let silinen = 0;
  let sonHata: unknown = null;
  for (let oturum = 0; oturum < 3 && i < sira.length; oturum++) {
    if (oturum) await new Promise((r) => setTimeout(r, 700));
    try {
      await bambuFtpQuery(host, accessCode, async ({ cmd }) => {
        for (; i < sira.length; i++) {
          let oldu = false;
          for (const yol of yollar(sira[i])) {
            // Önce UTF-8; olmazsa ham baytlar (adı UTF-8 olmayan dosya ya da eski pencereden gelen bozuk ad).
            const ham = Buffer.from(yol, "latin1");
            oldu = (await cmd(`DELE ${yol}`)).code < 400 ||
              (/[^\x00-\x7f]/.test(yol) && !/[^\x00-\xff]/.test(yol) && (await cmd(Buffer.concat([Buffer.from("DELE "), ham]))).code < 400);
            if (oldu) break;
          }
          if (oldu) silinen++;
          else kalan.push(sira[i]);
          onIlerle?.(i + 1, sira.length);
        }
      });
    } catch (e) {
      sonHata = e;
    }
  }
  if (sonHata && i === 0) throw sonHata; // hiç başlanamadı: yazıcıya ulaşılamıyor
  return { silinen, kalan: [...kalan, ...sira.slice(i)] };
}

/** Baskı dosyalarını sil. Önce /cache, olmazsa kök denenir (dosya iki yerden birinde). */
export function bambuDeleteFiles(host: string, accessCode: string, names: string[], onIlerle?: SilmeIlerlemesi): Promise<SilmeSonucu> {
  return ftpSil(host, accessCode, names, (n) => [`${BAMBU_FILES_DIR}/${n}`, n], onIlerle);
}

// ── Depolama dökümü ──────────────────────────────────────────────────────────────────────────

export interface BambuStorageFolder {
  /** Klasör adı; "/" = kök dizindeki dosyalar. */
  name: string;
  bytes: number;
  count: number;
}

export interface BambuStorageSummary {
  /** Silinebilen baskı dosyaları (/cache + kök) — eski `bambuStorageList` ile aynı liste. */
  files: BambuStorageFile[];
  /** Klasör klasör doluluk. */
  folders: BambuStorageFolder[];
  /** Yazıcının kendi kamera kayıtları (/ipcam) — en yeniden eskiye. */
  ipcamFiles: BambuStorageFile[];
}

/**
 * Listelemesi çok yavaş ama neredeyse boş klasörler — atlanır.
 * Ölçüldü (23 Eyl 2026, A1): /image 591 dosya · 2,4 MB · 11,5 sn (diğer klasörlerin toplamı ~5 sn).
 */
const ATLANAN_KLASORLER: readonly string[] = ["image"];

const AYLAR: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** `ls -l` tarihi ("Sep 22 14:05" / "Sep 22  2025") → epoch ms (yaklaşık; sıralama için yeter). */
export function lsTarihi(metin: string, simdi: Date = new Date()): number | null {
  const m = /^(\w{3})\s+(\d{1,2})\s+(?:(\d{1,2}):(\d{2})|(\d{4}))$/.exec(metin.trim());
  if (!m) return null;
  const ay = AYLAR[m[1].toLowerCase()];
  if (ay === undefined) return null;
  const gun = Number(m[2]);
  if (m[5]) return Date.UTC(Number(m[5]), ay, gun);
  // Saatli biçimde yıl yok: bu yıl say, gelecekte kalıyorsa geçen yıl.
  let t = Date.UTC(simdi.getUTCFullYear(), ay, gun, Number(m[3]), Number(m[4]));
  if (t > simdi.getTime() + 2 * 86_400_000) t = Date.UTC(simdi.getUTCFullYear() - 1, ay, gun, Number(m[3]), Number(m[4]));
  return t;
}

/**
 * KARTIN GERÇEK DOLULUĞU — klasör klasör.
 *
 * SORUN (ölçüldü 23 Eyl 2026): depolama göstergesi yalnız /cache + kökü sayıyordu: 2,3 GB. Kartta
 * gerçekte 12,3 GB vardı; farkın 8,9 GB'ı yazıcının her baskıyı kaydettiği kamera videoları
 * (/ipcam), gerisi yazıcı günlükleri (/logger 750 MB, /recorder 400 MB) ve timelapse'ti.
 * Kart KAPASİTESİ FTP'den okunamıyor (boş alan komutlarının hepsi 502). Bazı modeller/yazılımlar MQTT
 * raporunda bildiriyor (bambuKartBoyutu); bildirmeyende kullanıcı bir kez girer.
 */
export async function bambuStorageSummary(host: string, accessCode: string): Promise<BambuStorageSummary> {
  return bambuFtpQuery(host, accessCode, async ({ cmd, nextReply, openData, readDataToEnd }) => {
    const listele = async (dir: string): Promise<RegExpExecArray[] | null> => {
      const d = await openData();
      const r150 = await cmd(`LIST ${dir}`);
      if (r150.code >= 400) {
        try { d.destroy(); } catch { /* yoksay */ }
        return null;
      }
      const text = await readDataToEnd(d);
      await nextReply(); // 226
      const out: RegExpExecArray[] = [];
      for (const line of text.split("\n")) {
        const m = LS_LINE.exec(line);
        if (!m) continue;
        const ad = ftpAdiCoz(m[4].trim());
        if (!ad || ad === "." || ad === "..") continue;
        m[4] = ad;
        out.push(m);
      }
      return out;
    };

    const kok = (await listele("/")) ?? [];
    const dosyalar = new Map<string, BambuStorageFile>();
    const klasorler: BambuStorageFolder[] = [];
    const ipcam: BambuStorageFile[] = [];
    let kokBayt = 0;
    let kokAdet = 0;
    const altKlasorler: string[] = [];
    for (const m of kok) {
      const ad = m[4].trim();
      if (m[1] === "d") {
        altKlasorler.push(ad);
        continue;
      }
      if (m[1] !== "-") continue;
      const boyut = Number(m[2]) || 0;
      kokBayt += boyut;
      kokAdet++;
      if (!ad.startsWith(".")) dosyalar.set(ad, { name: ad, size: boyut, modified: lsTarihi(m[3]) });
    }
    klasorler.push({ name: "/", bytes: kokBayt, count: kokAdet });

    for (const dir of altKlasorler) {
      if (ATLANAN_KLASORLER.includes(dir)) continue;
      try {
        const satirlar = await listele(dir);
        if (!satirlar) continue;
        let bayt = 0;
        let adet = 0;
        for (const m of satirlar) {
          if (m[1] !== "-") continue;
          const ad = m[4].trim();
          const boyut = Number(m[2]) || 0;
          bayt += boyut;
          adet++;
          // /cache'teki ad kökteki aynı adı ezer (baskı dosyasının asıl yeri /cache).
          if (dir === BAMBU_FILES_DIR && !ad.startsWith(".")) dosyalar.set(ad, { name: ad, size: boyut, modified: lsTarihi(m[3]) });
          if (dir === "ipcam") ipcam.push({ name: ad, size: boyut, modified: lsTarihi(m[3]) });
        }
        klasorler.push({ name: dir, bytes: bayt, count: adet });
      } catch { /* klasör okunamadı → atla, toplam biraz eksik kalır */ }
    }

    ipcam.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || b.name.localeCompare(a.name));
    return {
      files: [...dosyalar.values()].sort((a, b) => b.size - a.size),
      folders: klasorler,
      ipcamFiles: ipcam,
    };
  });
}

/** Kamera kayıtlarını sil (/ipcam). */
export function bambuDeleteIpcam(host: string, accessCode: string, names: string[], onIlerle?: SilmeIlerlemesi): Promise<SilmeSonucu> {
  return ftpSil(host, accessCode, names, (n) => [`ipcam/${n}`], onIlerle);
}

/**
 * Bambu'da baskı başlat: PREFLIGHT (durum/IDLE) → güvenli ad → FTPS yükle+doğrula → MQTT.
 *  .3mf → project_file (plate + ams_mapping, url ftp:///<ad>); .gcode → gcode_file (ham, /<ad>).
 * A1'de SD yok → dosya FTP kökünde (dahili eMMC), url ftp şeması. bed_leveling tek-L (firmware böyle bekliyor).
 * Döndürür { matchName }: yazıcının subtask_name olarak raporlayacağı ad (ürün eşleştirme anahtarı).
 */
export async function bambuUploadAndPrint(
  host: string,
  accessCode: string,
  serial: string,
  fileBuf: Buffer,
  originalName: string,
  opts: {
    signal?: AbortSignal; onReconnect?: () => void;
    trace?: PrintTrace; amsMapping?: number[]; useAms?: boolean; plateParam?: string;
    /** Sunucuda aynı tampon için hesaplandıysa tekrar bütün dosyayı tarama. */
    md5?: string;
    /** Doğrulanmış dosyayı, MQTT başlatma komutundan önce gerçek görev adıyla kaydet. */
    beforeStart?: (stem: string) => Promise<void>;
    onProgress?: (pct: number) => void;
    onRetry?: (attempt: number, max: number) => void;
    prefs?: { timelapse?: boolean; bedLeveling?: boolean; flowCali?: boolean };
  } = {}
): Promise<{ matchName: string; onceki: BaslatmaOncesi }> {
  const nesil = gucNesli();
  // PREFLIGHT: yazıcı çevrimiçi + boşta mı? (UI butonu gizlese de 2. istemci / bayat poll'a karşı sunucu kontrolü)
  const pre = await getBambuStatus(host, accessCode, serial);
  if (!pre.online) throw new Error("Yazıcıya bağlanılamadı (MQTT). IP ve access code'u kontrol edin.");
  const preState = mapBambuState(pre.gcodeState);
  if (preState === "printing" || preState === "paused") {
    throw new Error("Yazıcı şu an meşgul (baskı sürüyor veya duraklatılmış).");
  }

  const isGcode = /\.(gcode|gco|g)$/i.test(originalName) && !/\.3mf$/i.test(originalName);
  const { remote: remoteName, stem } = safeRemoteName(originalName);

  const fileMd5 = opts.md5 ?? await printDigest(fileBuf, "md5");
  const aktar = () => {
    komutNesliniDogrula(nesil);
    return bambuFtpUpload(host, accessCode, fileBuf, remoteName, opts.onProgress, opts.trace);
  };
  try {
    await aktar();
  } catch (e) {
    if (!(e instanceof BambuFtpKesintisi)) throw e;
    // Yalnız dosya işlemi. Başlatma yayını bu kapsamın dışında ve yalnız bir kez yapılır.
    if (e.sadeceBoyut) {
      // 226/250 geldi ama SIZE yanıtı kayboldu. Veriyi tekrar göndermeden yeni oturumda doğrula.
      const probe = await bambuRemoteFileSize(host, accessCode, originalName);
      if (probe.size !== fileBuf.length) throw e;
      opts.onProgress?.(100);
    } else {
      opts.onRetry?.(2, 2);
      await new Promise(resolve => setTimeout(resolve, 1000));
      const durum = await getBambuStatus(host, accessCode, serial);
      const baglanti = ensureConn(host, accessCode, serial);
      if (!baglanti.connected || baglanti.client.connected === false || !durum.online ||
          durum.raporYasiMs == null || durum.raporYasiMs > BAMBU_FRESH_MS ||
          !["IDLE", "FINISH", "FAILED"].includes(String(durum.gcodeState).toUpperCase())) {
        throw new Error("Yazıcının boşta olduğu doğrulanamadı. FTP aktarımı tekrarlanmadı.");
      }
      await aktar();
    }
  }

  komutNesliniDogrula(nesil);
  if (opts.beforeStart) {
    await opts.beforeStart(stem);
    komutNesliniDogrula(nesil);
  }
  const conn = ensureConn(host, accessCode, serial);
  const onceki = await publishBambuStart(conn, serial, () =>
    buildBambuStartPayload(remoteName, stem, isGcode, fileMd5, opts, amsYuvalariCoz(conn.print)), opts);

  return { matchName: stem, onceki };
}

/** Bambu baskı-başlat MQTT payload'u — upload sonrası VE yazıcıda-hazır (reuse) yolunun ORTAK üreticisi. */
export function buildBambuStartPayload(
  remoteName: string,
  stem: string,
  isGcode: boolean,
  fileMd5: string,
  opts: { amsMapping?: number[]; useAms?: boolean; plateParam?: string; prefs?: { timelapse?: boolean; bedLeveling?: boolean; flowCali?: boolean } },
  yuvalar: readonly BambuSlot[] = [],
): Record<string, unknown> {
  // AMS kullanılıyorsa eşleme ayrıntılı da gider (A2L'nin 16 numaralı AMS Lite'ı onsuz başlamıyor).
  const eslem = opts.useAms && opts.amsMapping ? bambuAmsEslemesi(opts.amsMapping, yuvalar) : null;
  // 32 bit işaretli sınırın altında ve sıfırdan farklı olmalı (yazıcı büyüğünü kırpıyor, 0'ı reddediyor).
  const isNo = String(Date.now() % 2_147_483_647 || 1);
  return isGcode
    ? { print: { sequence_id: "0", command: "gcode_file", param: `/${remoteName}` } }
    : {
        print: {
          sequence_id: "0",
          command: "project_file",
          // GERÇEK plate gcode yolu (Studio gibi) — sabit plate_1 değil; yanlışsa A1 reddeder.
          param: opts.plateParam || "Metadata/plate_1.gcode",
          // Her gönderimde YENİ iş numarası (Studio gibi). Sabit "0"da yazıcı yeni işi bir öncekinin
          // devamı sanabiliyor: bitmiş/durdurulmuş baskıdan sonra gönderilen iş hazırlıkta kalıyordu.
          project_id: isNo, profile_id: "0", task_id: isNo, subtask_id: isNo,
          subtask_name: stem,
          file: "",
          url: `ftp:///${remoteName}`,
          md5: fileMd5,
          timelapse: opts.prefs?.timelapse ?? false, bed_type: "auto", bed_leveling: opts.prefs?.bedLeveling ?? false,
          flow_cali: opts.prefs?.flowCali ?? false, vibration_cali: false, layer_inspect: false,
          // ams_mapping: TÜM proje filamentleri üzerinden, kullanılmayan = -1 (route'ta dolduruldu).
          ams_mapping: eslem ? eslem.duz : opts.amsMapping ?? [0],
          ...(eslem ? { ams_mapping2: eslem.ayrintili } : {}),
          use_ams: opts.useAms ?? false,
        },
      };
}

/** Baskı-başlat komutunu güvenle yayınla (upload + reuse yollarının ORTAK son adımı).
 *  🔴 HAYALET BASKI FIX: baskı-başlat ASLA QoS 1 olamaz. QoS 1'de ACK (PUBACK) kaybolursa
 *  mqtt.js mesajı bellekte tutar ve HER yeniden bağlanışta TEKRAR GÖNDERİR (DUP) → uyku/uyanma
 *  sonrası "son dosya kendi kendine baştan basılıyor" (sahada yaşandı). QoS 0 = protokol
 *  seviyesinde YENİDEN İLETİM YOK; teslim doğrulaması print route'un durum-izleme döngüsünde.
 *  FTP upload dakikalar sürebildiği için yayınlamadan önce bağlantı + meşguliyet YENİDEN kontrol edilir.
 *  Döner: komuttan HEMEN önceki durum — doğrulama bayat FAILED'ı red sanmasın (bkz. bambu-baslatma.ts). */
async function publishBambuStart(
  conn: Conn, serial: string, makePayload: () => Record<string, unknown>,
  opts: { trace?: PrintTrace; signal?: AbortSignal; onReconnect?: () => void },
): Promise<BaslatmaOncesi> {
  opts.trace?.enter("baslatma");
  // FTPS açıkken MQTT kopabilir. Sadece mevcut istemcinin toparlanmasını bekle.
  // Bu döngüde dosya veya baskı komutu gönderilmez. MQTT kuyruğuna iş eklenmez.
  const baslangic = Date.now();
  // Bağlı ama eski bir rapor için önceki 3 sn sınırı geçerli. Yalnız
  // bağlantı veya ilk durum eksikse yeniden bağlanma süresini tanı.
  let son = baslangic + 3000;
  let bekliyor = false;
  for (;;) {
    komutNesliniDogrula(conn.nesil);
    if (opts.signal?.aborted) throw new Error("İstek kapatıldı. Baskı komutu gönderilmedi.");
    const now = Date.now();
    if (conn.retired || now >= son) {
      throw new Error("Yazıcının güncel durumu alınamadı. Baskı komutu gönderilmedi.");
    }
    const bagli = conn.connected && conn.client.connected !== false;
    if (!bagli || !conn.print.gcode_state) son = baslangic + 15_000;
    if (bagli && conn.hasData && conn.print.gcode_state && now - conn.lastMessageAt <= BAMBU_FRESH_MS &&
        (!bekliyor || (conn.stateAt ?? 0) >= baslangic)) break;
    if (!bekliyor) opts.onReconnect?.();
    bekliyor = true;
    if (bagli && now - conn.lastPushallAt >= 4_000) publishPushall(conn, serial);
    await new Promise(r => setTimeout(r, 100));
  }
  if (!["IDLE", "FINISH", "FAILED"].includes(String(conn.print.gcode_state).toUpperCase())) {
    throw new Error("Yazıcının boşta olduğu doğrulanamadı. Baskı komutu gönderilmedi.");
  }
  const payload = makePayload();
  const onceki: BaslatmaOncesi = {
    gcodeState: typeof conn.print.gcode_state === "string" ? conn.print.gcode_state : null,
    printError: typeof conn.print.print_error === "number" ? conn.print.print_error : null,
  };
  // Yerel gönderim geri çağrısı teslim kanıtı değildir. Yanıt gelmezse route
  // aynı işi durum raporundan doğrular, ikinci bir yayın yapılmaz.
  const iletildi = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 4000);
    try {
      conn.client.publish(`device/${serial}/request`, JSON.stringify(payload), { qos: 0 }, err => {
        clearTimeout(timer);
        resolve(!err);
      });
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
  if (!iletildi) onceki.yayinBelirsiz = true;
  publishPushall(conn, serial);
  return onceki;
}

/**
 * Yazıcıda ZATEN duran (içerik-hash'li adla yüklenmiş) dosyayı indirmeden/yüklemeden başlat.
 * Kimlik: ad içindeki MD5 + SIZE eşleşmesi route'ta doğrulandı; md5 DB'den gelir (payload için).
 */
export async function bambuStartExisting(
  host: string,
  accessCode: string,
  serial: string,
  uploadName: string,
  opts: { trace?: PrintTrace; signal?: AbortSignal; onReconnect?: () => void; md5: string; amsMapping?: number[]; useAms?: boolean; plateParam?: string; prefs?: { timelapse?: boolean; bedLeveling?: boolean; flowCali?: boolean } }
): Promise<{ matchName: string; onceki: BaslatmaOncesi }> {
  const pre = await getBambuStatus(host, accessCode, serial);
  if (!pre.online) throw new Error("Yazıcıya bağlanılamadı (MQTT). IP ve access code'u kontrol edin.");
  const preState = mapBambuState(pre.gcodeState);
  if (preState === "printing" || preState === "paused") {
    throw new Error("Yazıcı şu an meşgul (baskı sürüyor veya duraklatılmış).");
  }
  const isGcode = /\.(gcode|gco|g)$/i.test(uploadName) && !/\.3mf$/i.test(uploadName);
  const { remote, stem } = safeRemoteName(uploadName);
  const conn = ensureConn(host, accessCode, serial);
  const onceki = await publishBambuStart(conn, serial, () =>
    buildBambuStartPayload(remote, stem, isGcode, opts.md5, opts, amsYuvalariCoz(conn.print)), opts);
  return { matchName: stem, onceki };
}

/** gcode_state → panel durumu. */
export function mapBambuState(state: string | null): "printing" | "finished" | "idle" | "paused" | "error" {
  switch ((state || "").toUpperCase()) {
    case "RUNNING":
    case "PREPARE":
    case "SLICING":
      return "printing";
    case "PAUSE":
      return "paused";
    case "FINISH":
      return "finished";
    case "FAILED":
      return "error";
    default:
      return "idle"; // IDLE, vb.
  }
}

// ── Timelapse videoları ──────────────────────────────────────────────────
// Bambu timelapse'i FTP kökündeki `timelapse` klasörüne yazar (canlı FTPS LIST ile doğrulandı:
// 3 video + `thumbnail` alt klasörü). NOT: `ipcam` klasörü SÜREKLİ kamera kaydıdır (onlarca GB
// olabilir) — timelapse DEĞİL, bilerek dışarıda bırakıldı.
// Format .avi: tarayıcı <video> ile OYNATAMAZ → arayüzde yalnız indirme sunulur.
const BAMBU_TIMELAPSE_DIR = "timelapse";
const BAMBU_VIDEO_RE = /\.(avi|mp4|mov|mkv)$/i;

export interface BambuTimelapse {
  name: string;
  size: number;
  /** LIST'ten gelen ham tarih metni ("Feb 10 21:51") — yıl içermeyebilir. */
  modifiedText: string | null;
}

/**
 * Timelapse videosunu SİL — küçük resmiyle birlikte.
 *
 * Bambu videoların küçük resmini `timelapse/thumbnail/<ad>.jpg` olarak yazıyor; video
 * silinip o kalırsa yazıcıda yetim dosyalar birikir. Küçük resmin silinememesi hata
 * sayılmaz (her videonun kapağı olmayabilir).
 */
export async function bambuTimelapseSil(
  host: string,
  accessCode: string,
  name: string,
): Promise<boolean> {
  // Yalnız düz dosya adı — dizin geçişine izin verme.
  if (!name || name.includes("/") || name.includes("\\") || name.startsWith(".")) return false;
  return bambuFtpQuery(host, accessCode, async ({ cmd }) => {
    const r = await cmd(`DELE ${BAMBU_TIMELAPSE_DIR}/${name}`);
    if (r.code >= 400) return false;
    const kapak = name.replace(/\.[^.]+$/, ".jpg");
    try { await cmd(`DELE ${BAMBU_TIMELAPSE_DIR}/thumbnail/${kapak}`); } catch { /* kapak yoksa sorun değil */ }
    return true;
  });
}

/** Yazıcıdaki timelapse videoları (yalnız /timelapse; klasörler ve kamera kayıtları hariç). */
export async function bambuTimelapseList(
  host: string,
  accessCode: string
): Promise<BambuTimelapse[]> {
  return bambuFtpQuery(host, accessCode, async ({ cmd, nextReply, openData, readDataToEnd }) => {
    const out: BambuTimelapse[] = [];
    try {
      const d = await openData();
      const r = await cmd(`LIST ${BAMBU_TIMELAPSE_DIR}`);
      if (r.code >= 400) return out;
      const text = await readDataToEnd(d);
      await nextReply(); // 226
      for (const line of text.split("\n")) {
        const m = LS_LINE.exec(line);
        if (!m || m[1] !== "-") continue; // klasörleri (thumbnail) atla
        const name = m[4].trim();
        if (!name || !BAMBU_VIDEO_RE.test(name)) continue;
        out.push({ name, size: Number(m[2]) || 0, modifiedText: m[3] ?? null });
      }
    } catch {
      /* klasör yok / erişilemedi → boş liste */
    }
    // Ad zaman damgası içeriyor (video_2026-02-10_18-33-42.avi) → ada göre tersten = en yeni önce.
    return out.sort((a, b) => b.name.localeCompare(a.name));
  });
}

/**
 * Timelapse videosunu AKIŞ olarak indir (FTPS RETR → web ReadableStream).
 *
 * Neden akış: Bambu'nun FTP'si yavaş (ÖLÇÜLDÜ: 4.5MB ≈ 34sn) ve videolar 55MB'ı bulabiliyor.
 * Tüm dosyayı belleğe alıp öyle göndermek (a) ana süreçte onlarca MB tutuyor, (b) tarayıcı
 * transferi ancak bittiğinde görüyor → ilerleme çubuğu 0'da donup sona 100'e sıçrıyordu.
 * Akışla byte'lar geldikçe iletilir; kullanıcı GERÇEK yüzdeyi görür.
 *
 * Soket ömrü: bambuFtpQuery callback dönünce soketleri kapattığı için burada BAĞIMSIZ bir
 * bağlantı kurulur; akış bitince, hata olunca veya iptal edilince temizlenir.
 */
export async function bambuStreamTimelapse(
  host: string,
  accessCode: string,
  name: string,
  /** "video" = /timelapse/<ad> · "thumb" = /timelapse/thumbnail/<ad>.jpg (kapak, ~100KB). */
  kind: "video" | "thumb" = "video"
): Promise<{ stream: ReadableStream<Uint8Array>; size: number | null }> {
  if (!name || name.includes("/") || name.includes("\\") || name.startsWith(".")) {
    throw new Error("Geçersiz dosya adı");
  }
  // Kapak, videoyla AYNI adı taşır (uzantı .jpg) ve `thumbnail` alt klasöründedir — canlı FTPS
  // listesiyle doğrulandı. Kapak sayesinde kullanıcı 50MB'lık videoyu indirmeden ne olduğunu görür.
  const remotePath =
    kind === "thumb"
      ? `${BAMBU_TIMELAPSE_DIR}/thumbnail/${name.replace(/\.[^.]+$/, "")}.jpg`
      : `${BAMBU_TIMELAPSE_DIR}/${name}`;
  const baseTls: tls.ConnectionOptions = {
    rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2", servername: host,
  };
  let inbuf = "";
  let ctrlUyandir: (() => boolean) | null = null;
  let ctrlErr: Error | null = null;
  const ctrl = tls.connect({ ...baseTls, host, port: 990 });
  ctrl.on("error", (e: Error) => { ctrlErr = e; });
  ctrl.on("data", (d: Buffer) => { inbuf += d.toString("latin1"); ctrlUyandir?.(); });

  const nextReply = (timeoutMs = 15000): Promise<{ code: number; text: string }> =>
    new Promise((resolve, reject) => {
      /**
       * ⚠️ 40 ms'lik yoklama DEĞİL, olay tabanlı. Ölçüldü (20 Ağu 2026): yanıt başına 42-48 ms,
       * oysa yazıcıya gidiş-dönüş 3-5 ms — aradaki fark tamamen yoklama aralığıydı. Bir yükleme
       * yedi yanıt bekliyor, yani her baskıda boşa giden ~0,3 sn.
       */
      let zamanlayici: ReturnType<typeof setTimeout> | null = null;
      const bitir = () => {
        if (zamanlayici) clearTimeout(zamanlayici);
        ctrlUyandir = null;
      };
      const dene = (): boolean => {
        if (ctrlErr) { bitir(); reject(ctrlErr); return true; }
        const m = inbuf.match(/^(\d{3}) ([^\r\n]*)\r?\n/m);
        if (!m) return false;
        bitir();
        inbuf = inbuf.slice(inbuf.indexOf(m[0]) + m[0].length);
        resolve({ code: parseInt(m[1], 10), text: m[2] });
        return true;
      };
      // Veri zaten tampondaysa beklemeden dön; değilse soket olayı uyandırsın.
      if (dene()) return;
      zamanlayici = setTimeout(() => {
        bitir();
        reject(new Error("FTP yanıtı zaman aşımı"));
      }, timeoutMs);
      ctrlUyandir = dene;
    });
  const cmd = async (line: string) => { ctrl.write(line + "\r\n"); return nextReply(); };

  let dataPlain: net.Socket | null = null;
  let data: tls.TLSSocket | null = null;
  const cleanup = () => {
    try { data?.destroy(); } catch { /* yoksay */ }
    try { dataPlain?.destroy(); } catch { /* yoksay */ }
    try { ctrl.write("QUIT\r\n"); } catch { /* yoksay */ }
    try { ctrl.destroy(); } catch { /* yoksay */ }
  };

  try {
    await onceEvt(ctrl, "secureConnect", 10000, "kontrol TLS");
    ctrl.setTimeout(0);
    await nextReply(); // 220
    if ((await cmd("USER bblp")).code >= 400) throw new Error("USER reddedildi");
    if ((await cmd(`PASS ${accessCode}`)).code >= 400) throw new Error("FTP girişi reddedildi (access code?)");
    await cmd("TYPE I");

    // Boyut (Content-Length → tarayıcı gerçek yüzde gösterir). Desteklenmezse null.
    let size: number | null = null;
    const sz = await cmd(`SIZE ${remotePath}`);
    if (sz.code < 400) {
      const n = parseInt(sz.text.trim(), 10);
      if (Number.isFinite(n) && n > 0) size = n;
    }

    const pasv = await cmd("PASV");
    const mm = pasv.text.match(/(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3}),(\d{1,3})/);
    if (!mm) throw new Error("PASV ayrıştırılamadı");
    dataPlain = net.connect((+mm[5]) * 256 + (+mm[6]), host);
    await onceEvt(dataPlain, "connect", 10000, "veri soketi");
    data = tls.connect({
      ...baseTls, socket: dataPlain, session: ctrl.getSession() ?? undefined,
      secureContext: tls.createSecureContext({ minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }),
    });
    await onceEvt(data, "secureConnect", 10000, "veri TLS");

    const r = await cmd(`RETR ${remotePath}`);
    if (r.code >= 400) throw new Error(`Video okunamadı (FTP ${r.code})`);

    const sock = data;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        sock.on("data", (c: Buffer) => {
          try { controller.enqueue(new Uint8Array(c)); } catch { /* kapanmış */ }
        });
        sock.once("close", () => { try { controller.close(); } catch { /* zaten kapalı */ } cleanup(); });
        sock.once("error", (e: Error) => { try { controller.error(e); } catch { /* yoksay */ } cleanup(); });
      },
      cancel() { cleanup(); }, // kullanıcı indirmeyi iptal etti → soketleri bırak
    });
    return { stream, size };
  } catch (e) {
    cleanup();
    throw e;
  }
}
