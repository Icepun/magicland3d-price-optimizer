import fs from "node:fs";
import path from "node:path";
import { buildFileBackupPayload } from "./backup-payload";
import { prisma } from "./prisma";
import { processSingleton } from "@/core/printers/process-singleton";
import { gucNesli, turGuncel } from "@/core/printers/guc-durumu";
import { watchOrdersSource } from "./orders-cache";
import { writeBackupFile } from "./backup-file";

/**
 * Günlük otomatik yedek.
 *
 * NEDEN: masaüstü tarafındaki eski yedekleme sürüm başına BİR KEZ çalışıyordu ve yalnız
 * yerel SQLite dosyasını kopyalıyordu. Kullanıcı bulut (Turso) modunda olduğu için o dosya
 * gerçek veriyi içermiyor → pratikte hiçbir otomatik yedek yoktu. Bu iş, gerçek veriden
 * taşınabilir JSON üretip günde bir kez diske yazar ve son 30 dosyayı saklar.
 *
 * Tasarım kararları:
 * - Zamanlama ölçüsü YEREL yedek dosyalarının tarihi. Bulutta tutulan tek bir damga
 *   kullanılsaydı, Mac yedek aldığında Windows kendini "yedeklenmiş" sayıp o makinede
 *   hiç dosya oluşmazdı. Yine de son yedek zamanı ayrıca ayarlara yazılır.
 * - Açılışta hemen çalışmaz (ağır okuma) ve uyku/askı korumasında atlanır.
 * - Hiçbir hata uygulamayı etkilemez; bir sonraki kontrol tekrar dener.
 */

export const KEEP_FILES = 30;
/**
 * Yedek klasörünün toplam boyut tavanı. Yalnız DOSYA SAYISI sınırlamak yetmiyordu: veri
 * büyüdükçe 30 tam kopya kullanıcı klasöründe sessizce yüzlerce megabayta çıkabiliyor.
 * Tavan aşılırsa en eskiden başlayarak budanır (en az bir yedek her zaman kalır).
 */
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

/** Tavan (test valfi: MLHUB_BACKUP_MAX_BYTES). */
export function maxTotalBytes(): number {
  const raw = Number(process.env.MLHUB_BACKUP_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : MAX_TOTAL_BYTES;
}
const DAY_MS = 24 * 60 * 60_000;
/** Aynı güne denk gelen ufak sapmalar yüzünden bir günün atlanmaması için küçük pay. */
const DUE_SLACK_MS = 10 * 60_000;
const FIRST_RUN_MS = 6 * 60_000; // açılış telaşı (şema, ilk ekranlar, pazaryeri çekimi) bitsin
const CHECK_MS = 60 * 60_000; // saatte bir "sırası geldi mi" bakar
const FILE_PREFIX = "yedek-";
const LAST_BACKUP_SETTING_KEY = "lastBackupAt";

const job = processSingleton("daily_backup", () => ({
  started: false,
  running: null as { task: Promise<BackupFileInfo>; check: () => void } | null,
}));

export interface BackupFileInfo {
  /** Dosya adı (ör. yedek-2026-08-10-0312.json) */
  name: string;
  /** Oluşturulma zamanı (ISO) */
  at: string;
  /** Dosya boyutu (bayt) */
  size: number;
}

/**
 * Yedeklerin yazılacağı klasör. Masaüstü uygulaması kullanıcı verisi klasörünü zaten
 * birkaç env değişkeniyle bildiriyor; onlardan türetilir. Hiçbiri yoksa (geliştirme)
 * yedekleme sessizce kapalıdır — geliştirme makinesinde çöp dosya üretmez.
 */
export function backupDir(): string | null {
  const explicit = process.env.MLHUB_BACKUP_DIR?.trim();
  if (explicit) return explicit;

  const routeCacheDir = process.env.MLHUB_ROUTE_CACHE_DIR?.trim();
  if (routeCacheDir) return path.join(path.dirname(routeCacheDir), "backups");

  const ordersCacheFile = process.env.MLHUB_ORDERS_CACHE_FILE?.trim();
  if (ordersCacheFile) return path.join(path.dirname(ordersCacheFile), "backups");

  return null;
}

/** Otomatik yedekleme bu kurulumda çalışabiliyor mu? */
export function isBackupEnabled(): boolean {
  return backupDir() !== null;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** yedek-YYYY-AA-GG-SSdd.json (yerel saat — kullanıcı dosyayı kendi saatiyle arar). */
export function backupFileName(date: Date): string {
  return (
    `${FILE_PREFIX}${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}` +
    `-${two(date.getHours())}${two(date.getMinutes())}.json`
  );
}

/** Klasördeki yedekler — en yeniden eskiye. */
export function listBackups(): BackupFileInfo[] {
  const dir = backupDir();
  if (!dir) return [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Yedek klasörü okunamadı.");
  }
  const files: BackupFileInfo[] = [];
  for (const name of names) {
    // Kullanıcının kendi yedek-*.json dosyalarını saklama sınırına dahil etme.
    if (!/^yedek-\d{4}-\d{2}-\d{2}-\d{4}(?:-\d{3})?\.json$/.test(name)) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (!stat.isFile() || !stat.size) continue;
      files.push({ name, at: new Date(stat.mtimeMs).toISOString(), size: stat.size });
    } catch {
      /* okunamayan dosya listelenmez */
    }
  }
  // Tarihi aynı olan dosyalarda sıra numarası büyük olan önce gelir.
  files.sort((a, b) => b.at.localeCompare(a.at) || b.name.slice(0, -5).localeCompare(a.name.slice(0, -5)));
  return files;
}

/** En eski dosyaları silerek son KEEP_FILES kaydı VE toplam boyut tavanını korur. */
function pruneOldBackups(dir: string, saved: string): void {
  const files = listBackups();
  const current = files.find(f => f.name === saved);
  if (!current) return; // Eksik bir dizin okuması önceki yedekleri riske atmasın.
  const limit = maxTotalBytes();
  let total = current.size;
  let count = 1;
  for (const file of files) {
    if (file.name === saved) continue;
    total += file.size;
    if (++count <= KEEP_FILES && total <= limit) continue;
    try {
      fs.unlinkSync(path.join(dir, file.name));
    } catch {
      /* silinemeyen dosya bir sonraki turda tekrar denenir */
    }
  }
}

export function backupsTotalBytes(files = listBackups()): number {
  return files.reduce((sum, f) => sum + f.size, 0);
}

/** Başka bir bilgisayarın bulut damgası bu cihazda dosya bulunduğunu göstermez. */
export function getLastBackupAt(files = listBackups()): string | null {
  return files[0]?.at ?? null;
}

async function stampLastBackup(date: Date): Promise<void> {
  const value = date.toISOString();
  try {
    await prisma.appSetting.upsert({
      where: { key: LAST_BACKUP_SETTING_KEY },
      create: { key: LAST_BACKUP_SETTING_KEY, value },
      update: { value },
    });
  } catch {
    /* damga yazılamazsa yedek yine de alınmıştır; zamanlama yerel dosyalara bakar */
  }
}

/** Son yedeğin üzerinden 24 saat geçti mi? */
function isDue(): boolean {
  const files = listBackups();
  if (files.length === 0) return true;
  const newest = Date.parse(files[0].at);
  if (!Number.isFinite(newest) || newest > Date.now() + DUE_SLACK_MS) return true;
  return Date.now() - newest >= DAY_MS - DUE_SLACK_MS;
}

/** Aynı süreçte zamanlayıcı ve Ayarlar ekranı aynı dosya işini paylaşır. */
export async function runBackupNow(sequential = true): Promise<BackupFileInfo> {
  const dir = backupDir();
  if (!dir) throw new Error("Yedek klasörü bulunamadı.");
  if (job.running) {
    job.running.check();
    return job.running.task;
  }
  const nesil = gucNesli();
  const sameSource = watchOrdersSource();
  const check = () => {
    if (!turGuncel(nesil) || !sameSource() || dir !== backupDir()) {
      throw new Error("Yedekleme sırasında oturum değişti. Lütfen yeniden deneyin.");
    }
  };
  check();
  const task = saveBackup(dir, sequential, check);
  job.running = { check, task };
  try {
    return await task;
  } finally {
    job.running = null;
  }
}

async function saveBackup(dir: string, sequential: boolean, check: () => void): Promise<BackupFileInfo> {
  let payload;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    check();
    payload = await buildFileBackupPayload({ sequential, check });
  } catch (e) {
    console.error("[backup] veri okunamadı:", e);
    check();
    throw new Error("Yedek alınamadı, birazdan tekrar deneyin.");
  }

  const now = new Date();
  let saved;
  try {
    saved = await writeBackupFile(dir, backupFileName(now), payload, check);
  } catch (e) {
    console.error("[backup] dosya yazılamadı:", e);
    check();
    throw new Error("Yedek dosyası kaydedilemedi.");
  }

  check();
  try {
    pruneOldBackups(dir, saved.name);
  } catch {
    // Klasör listelenemediğinde tamamlanmış yedek durur. Temizlik sonraki işte tekrar denenir.
  }
  await stampLastBackup(now);
  return { ...saved, at: now.toISOString() };
}

async function tick(): Promise<void> {
  if (job.running || !turGuncel(gucNesli()) || !isBackupEnabled()) return;
  try {
    if (isDue()) await runBackupNow();
  } catch {
    /* sonraki kontrol tekrar dener */
  }
}

/** Günlük yedek işini başlat (sunucu açılışında bir kez). */
export function startBackupJob(): void {
  if (job.started || !isBackupEnabled()) return;
  job.started = true;
  setTimeout(() => {
    void tick();
  }, FIRST_RUN_MS);
  setInterval(() => {
    void tick();
  }, CHECK_MS);
}
