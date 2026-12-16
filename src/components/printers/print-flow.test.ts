import { afterEach, expect, it, vi } from "vitest";
import { runPrintStream } from "./print-flow";
import { UnconfirmedPrintStart } from "@/core/printers/print-start";

const send = () => runPrintStream("offline", { preparedToken: "test" }, vi.fn());
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  () => Promise.reject(new Error("offline")),
  async () => new Response(null),
  async () => new Response('{"stage":"upload","pct":100}\n'),
  async () => new Response(new ReadableStream({ start(ctrl) { ctrl.error(new Error("reset")); } })),
  async () => new Response("gateway", { status: 504 }),
  async () => new Response('{"stage":"error","belirsiz":true}'),
])("yanıt eksikse başarısız ilan etmez ve tekrar göndermez", async fetchMock => {
  const post = vi.fn(fetchMock);
  vi.stubGlobal("fetch", post);
  await expect(send()).rejects.toThrow(UnconfirmedPrintStart);
  expect(post).toHaveBeenCalledTimes(1);
});

it("kesin reddi kullanıcıya taşır", async () => {
  vi.stubGlobal("fetch", async () => new Response('{"stage":"error","message":"Dosya bozuk"}\n'));
  await expect(send()).rejects.toThrow("Dosya bozuk");
});

it("uyarı ve sonucun ardından bağlantının kapanmasını beklemez", async () => {
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ start(ctrl) {
    ctrl.enqueue(new TextEncoder().encode('{"stage":"warn","message":"Kontrol et"}\n{"stage":"done"}\n'));
  } })));
  await expect(send()).resolves.toEqual({ uyari: "Kontrol et" });
});
