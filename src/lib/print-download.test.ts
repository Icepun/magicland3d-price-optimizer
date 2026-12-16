import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getObjectBytesWithProgress, getPrintObject } from "./r2";
import { downloadPrintBytes, printDigest, verifyPrintFile } from "./print-download";

const get = vi.hoisted(() => vi.fn());
vi.mock("./prisma", () => ({ prisma: {} }));
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class { send = get; },
  GetObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
}));
vi.mock("@aws-sdk/s3-request-presigner", () => ({}));
const cfg = { accountId: "local", bucket: "test", accessKeyId: "mock", secretAccessKey: "mock" };
const kesinti = Object.assign(new Error("kopma"), { code: "ECONNRESET" });
const kaynak = (metin: string, opts: { kes?: boolean; boyut?: number; etag?: string; aralik?: string } = {}) => ({
  ContentLength: opts.boyut ?? 8, ETag: opts.etag, ContentRange: opts.aralik,
  Body: (async function* () {
    yield Buffer.from(metin);
    if (opts.kes) throw kesinti;
  })(),
});
const etag = '"dosya-v1"';
const devam = { etag, boyut: 5, aralik: "bytes 3-7/8" };

beforeEach(() => {
  get.mockReset();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
});
afterEach(() => vi.useRealTimers());

describe("baskı dosyasının buluttan alınması", () => {
  it.each([true, false])("kopunca veya kısa gövdede yalnız kalan aralığı ve aynı sürümü ister (hata=%s)", async kes => {
    get.mockResolvedValueOnce(kaynak("abc", { kes, etag })).mockResolvedValueOnce(kaynak("defgh", devam));
    const yuzde = vi.fn(), tekrar = vi.fn();
    const is = getObjectBytesWithProgress("test", cfg, yuzde, { expectedSize: 8, onRetry: tekrar });
    await vi.advanceTimersByTimeAsync(501);
    expect(String(await is)).toBe("abcdefgh");
    expect(get.mock.calls[1][0].input).toMatchObject({ Range: "bytes=3-", IfMatch: etag });
    expect(tekrar).toHaveBeenCalledWith(2, 2, 37);
    expect(yuzde.mock.calls.map(([n]) => n)).toEqual([37, 99, 100]);
  });

  it.each([
    { ...devam, etag: '"v2"' },
    { ...devam, aralik: "bytes 2-6/8" },
    { ...devam, aralik: undefined },
    { ...devam, boyut: 6 },
  ])("değişmiş sürümü veya geçersiz aralığı birleştirmez (%j)", async hatali => {
    get.mockResolvedValueOnce(kaynak("abc", { etag })).mockResolvedValueOnce(kaynak("defgh", hatali));
    const yuzde = vi.fn();
    const bekle = expect(getObjectBytesWithProgress("test", cfg, yuzde)).rejects.toThrow(/devamı/);
    await vi.advanceTimersByTimeAsync(501);
    await bekle;
    expect(yuzde).not.toHaveBeenCalledWith(100);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("sürüm etiketi yoksa bir kez baştan alır, eski baytları bırakır", async () => {
    get.mockResolvedValueOnce(kaynak("xxx", { kes: true })).mockResolvedValueOnce(kaynak("abcdefgh"));
    const is = getObjectBytesWithProgress("test", cfg);
    await vi.advanceTimersByTimeAsync(501);
    expect(String(await is)).toBe("abcdefgh");
    expect(get.mock.calls[1][0].input.Range).toBeUndefined();
  });

  it("ikinci kesintide durur", async () => {
    get.mockResolvedValueOnce(kaynak("abc", { etag })).mockResolvedValueOnce(kaynak("d", devam));
    const bekle = expect(getObjectBytesWithProgress("test", cfg)).rejects.toThrow(/eksik/);
    await vi.advanceTimersByTimeAsync(501);
    await bekle;
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("yetki hatasında ve boyut uyuşmazlığında tekrar denemez", async () => {
    get.mockRejectedValueOnce(Object.assign(new Error("erişim"), { $metadata: { httpStatusCode: 403 } }));
    await expect(getObjectBytesWithProgress("test", cfg)).rejects.toThrow(/erişim/);
    get.mockResolvedValueOnce(kaynak("abcdefgh"));
    await expect(getObjectBytesWithProgress("test", cfg, undefined, { expectedSize: 7 })).rejects.toThrow(/boyutu/);
    get.mockResolvedValueOnce(kaynak("fazla bayt"));
    await expect(getObjectBytesWithProgress("test", cfg)).rejects.toThrow(/eksik/);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("bilinmeyen boyutu destekler, aynı boydaki farklı içeriği imzadan yakalar", async () => {
    get.mockResolvedValueOnce(kaynak("test", { boyut: 0 }));
    const b = await getObjectBytesWithProgress("test", cfg);
    const md5 = await verifyPrintFile(b);
    expect(md5).toBe("098f6bcd4621d373cade4e832627b4f6");
    await expect(verifyPrintFile(Buffer.from("fark"), md5)).rejects.toThrow(/içeriği/);
    await expect(verifyPrintFile(Buffer.alloc(0))).rejects.toThrow(/eksik/);
  });

  it("yalnız koşullu 304 yanıtında önceki dosyayı kullanır, 200 ile sürümü değiştirir", async () => {
    get.mockResolvedValueOnce(kaynak("abcdefgh", { etag }))
      .mockRejectedValueOnce({ $metadata: { httpStatusCode: 304 } })
      .mockResolvedValueOnce(kaynak("hgfedcba", { etag: '"v2"' }));
    const first = await getPrintObject("test", cfg);
    const cached = await getPrintObject("test", cfg, {}, first);
    expect(cached).toBe(first);
    expect(get.mock.calls[1][0].input).toEqual({ Key: "test", Bucket: "test", IfNoneMatch: etag });
    const changed = await getPrintObject("test", cfg, {}, first);
    expect(changed).not.toBe(first);
    expect(changed.etag).toBe('"v2"');
    expect(changed.bytes.toString()).toBe("hgfedcba");
  });

  it.each([undefined, 'W/"v1"', "*"])("geçersiz sürümde 304 ile devam etmez (%s)", async value => {
    get.mockRejectedValueOnce({ $metadata: { httpStatusCode: 304 } });
    const prev = { bytes: Buffer.from("abcdefgh"), etag: value };
    await expect(getPrintObject("test", cfg, {}, prev)).rejects.toBeDefined();
    expect(get.mock.calls[0][0].input.IfNoneMatch).toBeUndefined();
  });

  it("izin hatasını ve değişen dosyada kopmayı eski kopyayla gizlemez", async () => {
    const prev = { bytes: Buffer.from("abcdefgh"), etag };
    get.mockRejectedValueOnce({ $metadata: { httpStatusCode: 403 } });
    await expect(getPrintObject("test", cfg, {}, prev)).rejects.toBeDefined();
    get.mockResolvedValueOnce(kaynak("xyz", { kes: true, etag: '"v2"' }))
      .mockRejectedValueOnce({ $metadata: { httpStatusCode: 304 } });
    const failed = expect(getPrintObject("test", cfg, {}, prev)).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(501);
    await failed;
    expect(get.mock.calls[2][0].input).toEqual({ Key: "test", Bucket: "test", Range: "bytes=3-", IfMatch: '"v2"' });
  });

  it.each([0, 9])("boyut sınırını hem başlıkta hem akan baytlarda uygular (%i)", async boyut => {
    const body = Object.assign(kaynak("abcdefghi").Body, { destroy: vi.fn() });
    get.mockResolvedValueOnce({ ContentLength: boyut, Body: body });
    await expect(getPrintObject("test", cfg, { maxBytes: 8 })).rejects.toThrow(/sınır/);
    expect(body.destroy).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
  });

  it("seçim iptalinde devam eden akışı keser ve yeniden denemez", async () => {
    const ctrl = new AbortController();
    const body = Object.assign((async function* () {
      yield Buffer.from("abc");
      ctrl.abort();
      throw kesinti;
    })(), { destroy: vi.fn() });
    get.mockResolvedValueOnce({ ContentLength: 8, ETag: etag, Body: body });
    await expect(getPrintObject("test", cfg, { signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(get.mock.calls[0][1].abortSignal).toBe(ctrl.signal);
    expect(body.destroy).toHaveBeenCalled();
    expect(get).toHaveBeenCalledOnce();
  });

  it("iptal edilen isteği açmaz, devam eden özeti de bırakır", async () => {
    const open = vi.fn(), ctrl = new AbortController();
    const digest = printDigest(Buffer.alloc(3 * 1024 * 1024), "md5", ctrl.signal);
    ctrl.abort();
    await expect(downloadPrintBytes(open, undefined, { signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(open).not.toHaveBeenCalled();
    await expect(digest).rejects.toMatchObject({ name: "AbortError" });
  });

  it("çok parçalı özet tek tamponla aynı sonucu üretir", async () => {
    const b = Buffer.alloc(5 * 1024 * 1024, 5);
    b[0] = 2;
    expect(await printDigest([b.subarray(0, 33), b.subarray(33)], "sha256")).toBe(
      createHash("sha256").update(b).digest("hex"),
    );
  });
});
