import { randomUUID } from "node:crypto";
import { printDigest, strongETag } from "./print-download";
import type { PrintObject } from "./r2";
import { processSingleton } from "@/core/printers/process-singleton";
import { MAX_GCODE, indexU1Gcode, GcodeError, type GcodePreview } from "@/core/printers/u1-gcode";
import { prepareBambuPlate } from "@/core/printers/bambu-plate";

type Source = {
  id: string; contentMd5: string | null; sizeBytes: number;
  storedPath: string; r2Key: string | null;
};
// Bilet yalnız sürüm bilgisini tutar. Kısa süreli kaynak tamponunu yaşatmaz.
type Version = { key: string; etag?: string };
type Prepared = {
  binding: string; version: Version; bytes: Buffer; md5: string; tools: number[];
  preview: Omit<GcodePreview, "token" | "expiresAt">;
  bambu?: Awaited<ReturnType<typeof prepareBambuPlate>>["bambu"];
};
type Ticket = { result: Prepared; expiresAt: number; timer: NodeJS.Timeout };
type Input = {
  file: PrintObject; version: Version;
  index?: Awaited<ReturnType<typeof indexU1Gcode>>;
};

const SOURCE_TTL = 2 * 60_000;
const TICKET_TTL = 20 * 60_000;
const jobs = processSingleton("preparedPartsV2", () => ({
  active: null as { key: string; signal?: AbortSignal; done: Promise<void> } | null,
  input: null as { data: Input; expiresAt: number; timer: NodeJS.Timeout } | null,
  prepared: new Map<string, Ticket>(),
}));

function bind(source: Source, printerId: string, skip: string[]) {
  return JSON.stringify([source.id, source.contentMd5, source.sizeBytes, source.storedPath,
    source.r2Key, printerId, [...skip].sort()]);
}

function forgetInput() {
  if (jobs.input) clearTimeout(jobs.input.timer);
  jobs.input = null;
}

function release(token: string) {
  const ticket = jobs.prepared.get(token);
  if (ticket) clearTimeout(ticket.timer);
  jobs.prepared.delete(token);
}

function outputBytes() {
  let total = 0;
  const seen = new Set<Buffer>();
  for (const { result } of jobs.prepared.values()) {
    if (!seen.has(result.bytes)) total += result.bytes.length;
    seen.add(result.bytes);
  }
  return total;
}

function remember(input: Input) {
  forgetInput();
  const { bytes, etag } = input.file;
  if (!strongETag(etag) || bytes.length > 64 * 1024 * 1024 ||
      outputBytes() + bytes.length > MAX_GCODE) return;
  jobs.input = { data: input, expiresAt: Date.now() + SOURCE_TTL, timer: setTimeout(forgetInput, SOURCE_TTL).unref() };
}

function issue(result: Prepared): GcodePreview {
  // Aynı çıktı birden fazla önizlemede paylaşılabilir. Her onayın bileti yine tek kullanımlık.
  const token = randomUUID();
  const expiresAt = Date.now() + TICKET_TTL;
  jobs.prepared.set(token, { result, expiresAt, timer: setTimeout(() => release(token), TICKET_TTL).unref() });
  for (const key of jobs.prepared.keys()) {
    if (jobs.prepared.size <= 4 && outputBytes() <= MAX_GCODE) break;
    release(key);
  }
  if (jobs.input && outputBytes() + jobs.input.data.file.bytes.length > MAX_GCODE) forgetInput();
  return { token, expiresAt, ...result.preview };
}

async function prepareU1(input: Input, skip: string[], signal?: AbortSignal) {
  const index = input.index ?? await indexU1Gcode(input.file.bytes, signal);
  if (index.blockCount <= 20_000) input.index = index;
  return { ...await index.select(skip, signal), bambu: undefined };
}

export async function prepareParts(
  source: Source, printerId: string, skip: string[],
  read: (previous?: PrintObject) => Promise<PrintObject>, signal?: AbortSignal, model?: string,
  storage?: { accountId: string; bucket: string },
): Promise<GcodePreview> {
  const key = JSON.stringify([storage?.accountId, storage?.bucket, bind(source, "", [])]);
  const binding = bind(source, printerId, skip);
  signal?.throwIfAborted();
  while (jobs.active) {
    if (jobs.active.key !== key && !jobs.active.signal?.aborted) {
      throw new GcodeError("Başka bir baskı dosyası hazırlanıyor. Bitince tekrar dene.");
    }
    // Hızlı seçim değişiminde önceki istek çözülmeden ikinci büyük tamponu açma.
    await jobs.active.done;
    signal?.throwIfAborted();
  }
  let finish!: () => void;
  jobs.active = { key, signal, done: new Promise<void>(resolve => { finish = resolve; }) };
  try {
    if (jobs.input && (jobs.input.data.version.key !== key || jobs.input.expiresAt <= Date.now())) forgetInput();
    const previous = jobs.input?.data;
    const file = await read(previous?.file);
    signal?.throwIfAborted();
    let input: Input;
    if (previous && file === previous.file) {
      // getPrintObject yalnız aynı sürüme gelen 304'te aynı nesneyi döndürür.
      input = previous;
    } else {
      forgetInput();
      // Kaynak bellekten düşmüş olsa da yeni sürüm görüldüğünde eski biletleri geri çek.
      for (const [token, { result }] of jobs.prepared) {
        if (result.version.key === key && result.version.etag !== file.etag) release(token);
      }
      const original = file.bytes;
      if (!original.length || original.length > MAX_GCODE || (source.sizeBytes && source.sizeBytes !== original.length) ||
          (source.contentMd5 && source.contentMd5.toLowerCase() !== await printDigest(original, "md5", signal))) {
        throw new GcodeError("Kayıtlı baskı dosyasının boyutu veya içeriği doğrulanamadı.");
      }
      input = { file, version: { key, etag: file.etag } };
    }
    if (storage && source.r2Key) remember(input);
    for (const [token, ticket] of jobs.prepared) {
      const { result } = ticket;
      if (ticket.expiresAt <= Date.now()) release(token);
      else if (result.version === input.version && result.binding === binding && result.bambu?.model === model) {
        return issue(result);
      }
    }

    const { bytes, bambu, ...preview } = model
      ? await prepareBambuPlate(file.bytes, model, skip, signal)
      : await prepareU1(input, skip, signal);
    signal?.throwIfAborted();
    if (bytes.length > MAX_GCODE) throw new GcodeError("Hazırlanan dosya 256 MB sınırını aştı.");
    const md5 = await printDigest(bytes, "md5", signal);
    signal?.throwIfAborted();
    return issue({ binding, version: input.version, bytes, md5, tools: preview.after.tools, preview, bambu });
  } finally {
    jobs.active = null;
    finish();
  }
}

// Tek kullanımlık bileti baskı kilidi alındıktan sonra tüket. Bayat seçimde özgün dosyaya dönülmez.
export function takePreparedParts(token: unknown, source: Source, printerId: string, skip: string[], mapping?: number[], model?: string, useAms?: boolean) {
  const ticket = typeof token === "string" ? jobs.prepared.get(token) : undefined;
  const job = ticket?.result;
  if (!ticket || !job || job.bambu?.model !== model || ticket.expiresAt <= Date.now() || job.binding !== bind(source, printerId, skip)) {
    throw new GcodeError("Seçim değişti veya önizlemenin süresi doldu. Seçimi yeniden hazırla.");
  }
  const heads = job.tools.map((tool) => mapping?.[tool]);
  if (job.bambu) {
    if ((!useAms && heads.length !== 1) || (useAms && heads.some((v) => v == null || !Number.isInteger(v) || v < 0 || v > 15))) {
      throw new GcodeError("Seçimde kullanılan renklerin AMS yuvalarını kontrol et.");
    }
  } else if (heads.some((head) => head == null || !Number.isInteger(head) || head < 0 || head > 3) ||
      new Set(heads).size !== heads.length) {
    throw new GcodeError("Seçilen renklerin her birini farklı bir U1 kafasına eşleştir.");
  }
  release(String(token));
  return job;
}
