import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { snapmakerKameraAkisi, snapmakerKameraVar } from "./snapmaker-camera";

const socket = new EventEmitter();
const close = vi.fn();
const send = vi.fn();
const frame = vi.fn();
const error = vi.fn();

vi.mock("./moonraker", () => ({ moonrakerBase: () => "http://127.0.0.1" }));
vi.mock("ws", () => ({
  default: class {
    on = socket.on.bind(socket);
    send = send;
    close = close;
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => {
  socket.removeAllListeners();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function start() {
  const control = snapmakerKameraAkisi("127.0.0.1", 7125, frame, error);
  await vi.waitFor(() => expect(socket.listenerCount("open")).toBe(1));
  return control;
}

describe("U1 kamera bağlantı ömrü", () => {
  it("iptal, sürmekte olan indirmeyi de keser ve geç açılan soket zamanlayıcı kurmaz", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(Error("iptal"))));
    }));
    const control = await start();
    control.durdur();
    expect(signal?.aborted).toBe(true);
    socket.emit("open");
    socket.emit("close");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["donuk", "404", "bozuk"])("ilk kareden sonra %s yanıtlar süresiz izleme başlatmaz", async mode => {
    const valid = () => new Response(new Uint8Array([255, 216, 0, 255, 217]));
    vi.stubGlobal("fetch", vi.fn(async () => mode === "donuk" ? valid()
      : mode === "404" ? new Response(null, { status: 404 }) : new Response("bad"))
      .mockResolvedValueOnce(valid()));
    await start();
    socket.emit("open");
    await vi.advanceTimersByTimeAsync(19_000);
    expect(frame).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    expect(error).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    const count = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetch).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("yeni kare geldikçe süre yenilenir, soket kapanınca istekler durur", async () => {
    let index = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([255, 216, ++index, 255, 217]))));
    await start();
    socket.emit("open");
    await vi.advanceTimersByTimeAsync(32_000);
    expect(frame.mock.calls.length).toBeGreaterThan(40);
    expect(error).not.toHaveBeenCalled();
    socket.emit("close");
    expect(error).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("iptal edilen kamera araştırması ikinci adrese istek göndermez", async () => {
    const c = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => { c.abort(); return new Response(null, { status: 404 }); }));
    expect(await snapmakerKameraVar("127.0.0.1", 7125, c.signal)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
