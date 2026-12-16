import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { encodeVizPack, scanGcodeText } from "./parse-gcode";

type Cikti = { ok: boolean; type?: string; pack: ArrayBuffer | null; totalSegments: number; error?: string };
const mesaj = vi.fn((veri: Cikti, aktar: Transferable[]) => structuredClone(veri, { transfer: aktar }));
const ortam = {
  postMessage: mesaj,
  onmessage: undefined as unknown as (event: { data: { fileId: string; pack?: ArrayBuffer } }) => Promise<void>,
};
const icerik = "M83\n;LAYER_CHANGE\nG1 X1 Y1 F1500\nG1 X2 Y3 E0.1\nG1 X5 Y8 E0.1\n";
const paket = new Uint8Array(encodeVizPack(scanGcodeText(icerik)));

beforeAll(async () => {
  vi.stubGlobal("self", ortam);
  await import("./gcode.worker");
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function calistir(pack?: ArrayBuffer) {
  vi.stubGlobal("self", ortam);
  await ortam.onmessage({ data: { fileId: "ornek", pack } });
  return mesaj.mock.results.at(-1)!.value as Cikti;
}

function yanit(headers: Record<string, string>) {
  return new Response(new ReadableStream({
    start(c) {
      c.enqueue(paket.slice(0, 1));
      c.enqueue(paket.slice(1, 100));
      c.enqueue(paket.slice(100));
      c.close();
    },
  }), { headers });
}

describe("G-code iş parçacığı", () => {
  it.each([
    { "Content-Length": String(paket.byteLength) },
    {},
    { "Content-Length": "42", "Content-Encoding": "gzip" },
  ] as Record<string, string>[])("paket parçalarını kayıpsız aktarır %j", async headers => {
    const istek = vi.fn().mockResolvedValue(yanit(headers));
    vi.stubGlobal("fetch", istek);
    const sonuc = await calistir();
    expect(sonuc.type).toBe("done");
    expect(sonuc.totalSegments).toBe(2);
    expect(new Uint8Array(sonuc.pack!)).toEqual(paket);
    expect(istek).toHaveBeenCalledOnce();
  });

  it("geçerli yerel paketi ağ isteği yapmadan açar", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const sonuc = await calistir(paket.slice().buffer);
    expect(sonuc.type).toBe("done");
    expect(sonuc.pack).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("eksik paketi kaydetmez ve ham dosyadan yeniden üretir", async () => {
    const istek = vi.fn()
      .mockResolvedValueOnce(yanit({ "Content-Length": String(paket.length + 1) }))
      .mockResolvedValueOnce(new Response(icerik));
    vi.stubGlobal("fetch", istek);
    const sonuc = await calistir();
    expect(sonuc.type).toBe("done");
    expect(new Uint8Array(sonuc.pack!)).toEqual(paket);
    expect(istek.mock.calls[1][0]).toBe("/api/models/ornek/file");
  });

  it("çok büyük olarak işaretlenen dosyayı ikinci kez indirmez", async () => {
    const istek = vi.fn().mockResolvedValue(Response.json({ error: "3B önizleme için çok büyük", cokBuyuk: true }, { status: 422 }));
    vi.stubGlobal("fetch", istek);
    const sonuc = await calistir();
    expect(sonuc.ok).toBe(false);
    expect(sonuc.error).toMatch(/çok büyük/);
    expect(istek).toHaveBeenCalledOnce();
  });
});
