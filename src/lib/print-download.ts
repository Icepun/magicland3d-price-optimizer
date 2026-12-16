import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export class PrintDownloadError extends Error {}

export interface PrintDownloadOptions {
  expectedSize?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, max: number, pct: number) => void;
}

export type PrintRange = { offset: number; etag: string };
export interface PrintSource {
  body: AsyncIterable<Uint8Array> & { destroy?: () => void };
  size: number;
  etag?: string;
  range?: string;
}

export function strongETag(etag?: string): etag is string {
  return !!etag && /^"[^"\r\n]+"$/.test(etag);
}

const MAX_ATTEMPTS = 2;
const incomplete = () => new PrintDownloadError("Baskı dosyası eksik indirildi. Yazıcıya gönderilmedi.");

function transient(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const err = e as NodeJS.ErrnoException & { $metadata?: { httpStatusCode?: number } };
  const code = err.$metadata?.httpStatusCode;
  if (code != null) return [408, 429, 500, 502, 503, 504].includes(code);
  return /^(ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE|TimeoutError)$/.test(err.code || err.name);
}

/** R2 → Hub. Bir deneme daha yalnız indirme için yapılır, yazıcı komutu bu kapsamda değildir. */
export async function downloadPrintBytes(
  open: (range?: PrintRange) => Promise<PrintSource>,
  onPct?: (pct: number) => void,
  opts: PrintDownloadOptions = {},
): Promise<Buffer> {
  const { signal, maxBytes } = opts;
  const checkLimit = (size: number) => {
    if (maxBytes != null && size > maxBytes) throw new PrintDownloadError("Baskı dosyası boyut sınırını aşıyor.");
  };
  let total = opts.expectedSize || 0;
  checkLimit(total);
  let target: Buffer | null = null;
  const chunks: Buffer[] = [];
  let got = 0;
  let lastPct = -1;
  let etag: string | undefined;
  let resume: PrintRange | undefined;
  for (let attempt = 1; ; attempt++) {
    let source: PrintSource | undefined;
    let short = false;
    let stopped = false;
    const stop = () => {
      if (!stopped) source?.body.destroy?.();
      stopped = true;
    };
    try {
      signal?.throwIfAborted();
      source = await open(resume);
      signal?.throwIfAborted();
      signal?.addEventListener("abort", stop, { once: true });
      checkLimit(got + source.size);
      if (resume) {
        // Farklı sürüm, tam gövde veya kaymış aralık eski baytlarla birleştirilemez.
        if (source.etag !== resume.etag || source.range !== `bytes ${got}-${total - 1}/${total}` ||
            (source.size && source.size !== total - got)) {
          throw new PrintDownloadError("Buluttaki dosyanın devamı doğrulanamadı. Yazıcıya gönderilmedi.");
        }
      } else {
        if (source.range || (total && source.size && total !== source.size)) {
          throw new PrintDownloadError("Buluttaki dosya boyutu kayıtla uyuşmuyor. Yazıcıya gönderilmedi.");
        }
        total = source.size || total;
        etag = source.etag;
        // Olağan baskı boyutlarında tek tampon. Boyutu bilinmeyen veya aşırı büyük
        // bir yanıtın başlığına bakarak sınırsız bellek ayırma.
        if (!target && Number.isSafeInteger(total) && total > 0 && total <= 512 * 1024 * 1024) {
          target = Buffer.allocUnsafe(total);
        }
      }
      for await (const chunk of source.body) {
        signal?.throwIfAborted();
        if (!chunk.length) continue;
        checkLimit(got + chunk.length);
        if (total && got + chunk.length > total) throw incomplete();
        if (target) target.set(chunk, got);
        else chunks.push(Buffer.from(chunk));
        got += chunk.length;
        if (total && onPct) {
          const pct = Math.min(99, Math.floor(got * 100 / total));
          if (pct !== lastPct) { lastPct = pct; onPct(pct); }
        }
      }
      signal?.throwIfAborted();
      if (!got || (total && got !== total)) {
        short = true;
        throw incomplete();
      }
      const bytes = target ?? Buffer.concat(chunks, got);
      onPct?.(100);
      return bytes;
    } catch (e) {
      stop();
      signal?.throwIfAborted();
      if (attempt >= MAX_ATTEMPTS || (!short && !transient(e))) throw e;
      // Sürümü sabitleyemiyorsak farklı dosyaların parçalarını birleştirmek yerine başa dön.
      if (strongETag(etag) && got > 0 && got < total) {
        resume = { offset: got, etag };
      } else {
        resume = undefined;
        chunks.length = 0;
        lastPct = -1;
        got = 0;
      }
      opts.onRetry?.(attempt + 1, MAX_ATTEMPTS, Math.max(0, lastPct));
      if (signal) await delay(500, undefined, { signal });
      else await new Promise(resolve => setTimeout(resolve, 500));
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }
}

/** Tek büyük hash çağrısının sunucu ve pencereyi bekletmesini önle. */
export async function printDigest(bytes: Buffer | readonly Buffer[], algorithm: "md5" | "sha256", signal?: AbortSignal): Promise<string> {
  const hash = createHash(algorithm);
  const step = 2 * 1024 * 1024;
  let done = 0;
  for (const part of Buffer.isBuffer(bytes) ? [bytes] : bytes) {
    for (let off = 0; off < part.length; off += step) {
      if (done >= step) {
        await new Promise<void>(resolve => setImmediate(resolve));
        done = 0;
      }
      signal?.throwIfAborted();
      const chunk = part.subarray(off, off + step);
      hash.update(chunk);
      done += chunk.length;
    }
  }
  return hash.digest("hex");
}

export async function verifyPrintFile(bytes: Buffer, expectedMd5?: string | null): Promise<string> {
  if (!bytes.length) throw incomplete();
  const md5 = await printDigest(bytes, "md5");
  if (expectedMd5 && /^[a-f\d]{32}$/i.test(expectedMd5) && md5 !== expectedMd5.toLowerCase()) {
    throw new Error("Baskı dosyasının içeriği kayıtla uyuşmuyor. Yazıcıya gönderilmedi.");
  }
  return md5;
}
