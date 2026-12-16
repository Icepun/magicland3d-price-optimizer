/**
 * GET önbelleği. Taze gövde hemen döner. Bayat gövdeyi kabul eden ekranlar onu
 * gösterirken tek hesap arka planda yeniler. Aynı anahtarı bekleyenler hesabı paylaşır.
 * Bir kaynak değişiminde RAM, bekleyen hesaplar ve disk kayıtları birbirinden ayrılır.
 */
import { createHash } from "node:crypto";
import { processSingleton } from "@/core/printers/process-singleton";
import fs from "node:fs";
import path from "node:path";
import { cacheSourceId, writeCacheFile } from "./cache-source";
import { okunmamisBildirimBellegi } from "./okunmamis-bildirimler";

type Entry = { at: number; data: unknown };
type Scope = {
  source: string | null;
  dir: string | null;
  store: Map<string, Entry>;
  inflight: Map<string, Promise<unknown>>;
  diskChecked: Set<string>;
};

const DISK_FORMAT = 2;
const MAX_DISK_AGE_MS = 30 * 24 * 60 * 60_000;
const HEAD_BYTES = 4096;
// İzleyici ve sayfa uçları farklı Next paketlerinde çalışsa da aynı süreçte
// devam eden okumaları ve yazma sonrası önbellek temizliğini paylaşmalı.
const cache = processSingleton("route_cache_v2", () => ({ active: undefined as Scope | undefined }));

function scope(): Scope {
  const source = cacheSourceId();
  const dir = source ? process.env.MLHUB_ROUTE_CACHE_DIR?.trim() || null : null;
  if (!cache.active || cache.active.source !== source || cache.active.dir !== dir) {
    cache.active = { source, dir, store: new Map(), inflight: new Map(), diskChecked: new Set() };
  }
  return cache.active;
}

const hash = (key: string) => createHash("sha256").update(key).digest("hex");

// İlk bölümün özeti, "products:" gibi sık temizliklerde ilgisiz dosyaları açmayı önler.
function group(key: string): string {
  const colon = key.indexOf(":");
  return hash(colon < 0 ? key : key.slice(0, colon + 1)).slice(0, 16);
}

function cacheFile(s: Scope, key: string): string | null {
  return s.dir ? path.join(s.dir, `${s.source}-${group(key)}-${hash(key)}.json`) : null;
}

function loadDiskOnce(s: Scope, key: string): void {
  if (s.diskChecked.has(key)) return;
  s.diskChecked.add(key);
  const file = cacheFile(s, key);
  if (!file) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = Date.now() - parsed.at;
    if (
      parsed.format === DISK_FORMAT && parsed.source === s.source && parsed.key === key &&
      Number.isSafeInteger(parsed.at) && age >= 0 && age <= MAX_DISK_AGE_MS && parsed.data !== undefined
    ) {
      s.store.set(key, { at: parsed.at, data: parsed.data });
    }
  } catch {
    // Dosya yok/yarım/eski biçim. İlk başarılı hesap diski yeniden doldurur.
  }
}

function persistDisk(s: Scope, key: string, entry: Entry): void {
  const file = cacheFile(s, key);
  if (!file) return;
  writeCacheFile(file, { format: DISK_FORMAT, source: s.source, key, ...entry });
}

function runAndStore<T>(s: Scope, key: string, compute: () => Promise<T>): Promise<T> {
  const p: Promise<T> = compute()
    .then((data) => {
      // Eski bir isteğin sonucunu yeni bağlantıdaki ekrana veya diske taşıma.
      if (s !== scope()) throw new Error("Veritabanı değişti. Ekranı yenile.");
      // Aynı veritabanında yazma sırasında düşürülen hesap çağırana döner ama saklanmaz.
      if (s.inflight.get(key) === p) {
        const entry = { at: Date.now(), data };
        s.diskChecked.add(key);
        s.store.set(key, entry);
        persistDisk(s, key, entry);
      }
      return data;
    })
    .finally(() => {
      if (s.inflight.get(key) === p) s.inflight.delete(key);
    });
  s.inflight.set(key, p);
  return p;
}

export interface SwrSecenek {
  /** Daha eski sonuçları sunmadan önce yeni hesabı bekle. */
  bayatSiniriMs?: number;
  /** Kullanıcının Yenile isteği. Devam eden aynı hesap varsa paylaşılır. */
  tazeZorla?: boolean;
}

/** Ürün listesinin stok okuma başlangıcı için gövdenin hesaplanma anı. */
export function swrKayitZamani(key: string): number | null {
  const s = scope();
  loadDiskOnce(s, key);
  return s.store.get(key)?.at ?? null;
}

export async function swr<T>(key: string, ttlMs: number, compute: () => Promise<T>, secenek?: SwrSecenek): Promise<T> {
  const s = scope();
  if (!secenek?.tazeZorla) {
    loadDiskOnce(s, key);
    const hit = s.store.get(key);
    if (hit) {
      const age = Date.now() - hit.at;
      if (age >= 0 && (secenek?.bayatSiniriMs == null || age <= secenek.bayatSiniriMs)) {
        if (age >= ttlMs && !s.inflight.has(key)) {
          void runAndStore(s, key, compute).catch(() => { /* son başarılı yanıt korunur */ });
        }
        return hit.data as T;
      }
    }
  }
  const existing = s.inflight.get(key) as Promise<T> | undefined;
  return existing ?? runAndStore(s, key, compute);
}

/** Kısmi ön eklerde yalnız dosyanın başını oku. Gövde birkaç MB olabilir. */
function readKey(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const read = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    const found = /"key"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.toString("utf8", 0, read));
    return found ? JSON.parse(`"${found[1]}"`) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* kapatılmamış dosya */ }
    }
  }
}

/** Bu oturumda hiç okunmamış disk kayıtlarını da temizle. Eski ve başka kaynaklara ait
 * dosyalar, aynı dizindeki yedekler ve diğer JSON dosyaları bu işlemden etkilenmez. */
function clearDisk(s: Scope, prefixes?: string[]): void {
  if (!s.dir || !s.source) return;
  const whole = new Set(prefixes?.filter(p => /^[^:]+:$/.test(p)).map(group));
  const partial = prefixes?.filter(p => !/^[^:]+:$/.test(p)) ?? [];
  // "products:profitability" yalnız kendi grubuna ait olabilir. "prod" gibi
  // tamamlanmamış bir grup adı ise birden çok grupla eşleşebilir.
  const groups = partial.every(p => p.includes(":")) ? new Set(partial.map(group)) : null;
  let names: string[];
  try { names = fs.readdirSync(s.dir); } catch { return; }
  const pattern = new RegExp(`^${s.source}-([a-f0-9]{16})-[a-f0-9]{64}\\.json$`);
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    const file = path.join(s.dir, name);
    if (prefixes && !whole.has(match[1])) {
      if (groups && !groups.has(match[1])) continue;
      const key = readKey(file);
      if (!key || !partial.some(p => key.startsWith(p))) continue;
    }
    try { fs.unlinkSync(file); } catch { /* bellek yine temizlenir */ }
  }
}

/** Basit gösterim değişiklikleri için gövdeyi silmeden yeniden hesaplat. */
export function swrBayatla(prefix: string): void {
  if (!prefix) return;
  const s = scope();
  for (const [key, entry] of s.store) {
    if (key.startsWith(prefix)) s.store.set(key, { ...entry, at: 0 });
  }
}

export function bustCache(prefix?: string): void {
  if (prefix) return bustCaches([prefix]);
  const s = scope();
  // Tam geri yüklemede eski yanıtı bekleyen çağrılar da yeni verilerle karışmasın.
  cache.active = undefined;
  okunmamisBildirimBellegi.dusur();
  clearDisk(s);
}

/** Birden çok ön eki tek disk taramasıyla temizle. Aynı sırada biten eski hesaplar yazılamaz. */
export function bustCaches(prefixes: string[]): void {
  const list = prefixes.filter(p => p.length > 0);
  if (!list.length) return;
  const s = scope();
  const matches = (key: string) => list.some(p => key.startsWith(p));
  for (const key of s.inflight.keys()) if (matches(key)) s.inflight.delete(key);
  for (const key of s.store.keys()) if (matches(key)) s.store.delete(key);
  for (const key of s.diskChecked) if (matches(key)) s.diskChecked.delete(key);
  clearDisk(s, list);
}
