import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const fake = vi.hoisted(() => ({ model: vi.fn(), akis: vi.fn() }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { productModelFile: { findUnique: fake.model } } }));
vi.mock("@/lib/r2", () => ({ getR2Config: async () => ({}), openObjectStream: fake.akis }));

const dosya = fileURLToPath(import.meta.url);
const isim = "Örnek parçalar.gcode";
const oku = () => GET(new Request("http://localhost/api/models/a/file"), { params: Promise.resolve({ id: "a" }) });

beforeEach(() => {
  vi.clearAllMocks();
  fake.model.mockResolvedValue({ originalName: isim, storedPath: "", r2Key: "ornek.gcode" });
});

describe("önizlemenin yedek dosya akışı", () => {
  it("yerel dosyayı bayt kaybetmeden ve doğru boyutla okur", async () => {
    fake.model.mockResolvedValue({ originalName: isim, storedPath: dosya, r2Key: null });
    const res = await oku();
    const beklenen = await readFile(dosya);
    expect(res.headers.get("content-length")).toBe(String(beklenen.length));
    expect(decodeURIComponent(res.headers.get("x-file-name")!)).toBe(isim);
    expect(Buffer.from(await res.arrayBuffer()).equals(beklenen)).toBe(true);
    expect(fake.akis).not.toHaveBeenCalled();
  });

  it("yavaş okuyucu dosyanın tamamını çektirmez, kapatınca indirme durur", async () => {
    let okunan = 0;
    let kapandi = false;
    const body = (async function* () {
      try {
        for (let i = 0; i < 200; i++) {
          okunan++;
          yield Buffer.alloc(64 * 1024, 7);
        }
      } finally {
        kapandi = true;
      }
    })();
    fake.akis.mockResolvedValue({ size: 200 * 64 * 1024, body });
    const res = await oku();
    const reader = res.body!.getReader();
    expect((await reader.read()).value![0]).toBe(7);
    await new Promise(resolve => setImmediate(resolve));
    expect(okunan).toBeLessThan(20);
    await reader.cancel();
    await vi.waitFor(() => expect(kapandi).toBe(true));
    expect(okunan).toBeLessThan(20);
  });

  it("uzunluk bilinmiyorsa sıfır uzunluk ilan etmeden aktarır", async () => {
    const body = (async function* () { yield Buffer.from("G1 "); yield Buffer.from("X10"); })();
    fake.akis.mockResolvedValue({ size: 0, body });
    const res = await oku();
    expect(res.headers.has("content-length")).toBe(false);
    expect(await res.text()).toBe("G1 X10");
  });

  it("kayıt veya dosya yoksa 404 döner", async () => {
    fake.model.mockResolvedValueOnce(null);
    expect((await oku()).status).toBe(404);
    fake.model.mockResolvedValueOnce({ storedPath: "", r2Key: null, originalName: isim });
    expect((await oku()).status).toBe(404);
    expect(fake.akis).not.toHaveBeenCalled();
  });
});
