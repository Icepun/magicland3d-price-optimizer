/**
 * Telefondan başlatmada kafa seçimi: bilgisayardaki son seçim, yoksa açık renk uyumu, o da yoksa RED.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { guvenliKafaEslemesi, type PrinterSlot } from "@/core/printers/slot-assignment";

const h = vi.hoisted(() => ({ deger: null as string | null }));
vi.mock("@/lib/prisma", () => ({
  prisma: { appSetting: {
    findUnique: vi.fn(async () => (h.deger ? { value: h.deger } : null)),
    upsert: vi.fn(async (a: { update: { value: string } }) => { h.deger = a.update.value; }),
  } },
}));
const { kafaEslesmesiOku, kafaEslesmesiYaz } = await import("./kafa-eslesmesi");

const s = (slot: number, color: string, type = "PLA", empty = false): PrinterSlot => ({ slot, color, type, empty });
/** U1 Alt'tan canlı okunan renkler (28 Ara 2026). */
const kafalar = [s(0, "#161616"), s(1, "#6F4C2F"), s(2, "#FEE5A5"), s(3, "#E0E0E0")];
const dosya = { id: "f1", contentMd5: "abc" };

beforeEach(() => { h.deger = null; });

describe("güvenli kafa eşlemesi", () => {
  it("renkler açıkça uyuyorsa doğru kafaya, dilimlendiği sıraya değil", () => {
    expect(guvenliKafaEslemesi([{ index: 0, hex: "#C0C0C0" }, { index: 5, hex: "#000000" }], kafalar, null)).toEqual([3, -1, -1, -1, -1, 0]);
  });
  it("uymayan renk, boş kafa, farklı malzeme ya da aynı kafaya iki renk → null", () => {
    expect(guvenliKafaEslemesi([{ index: 0, hex: "#00FF00" }], kafalar, null)).toBeNull();
    expect(guvenliKafaEslemesi([{ index: 0, hex: "#000000" }], [s(0, "#161616", "PLA", true), kafalar[1]], null)).toBeNull();
    expect(guvenliKafaEslemesi([{ index: 0, hex: "#000000", type: "PETG" }], kafalar, null)).toBeNull();
    expect(guvenliKafaEslemesi([{ index: 0, hex: "#000000" }, { index: 1, hex: "#0A0A0A" }], [kafalar[0]], null)).toBeNull();
    expect(guvenliKafaEslemesi([], kafalar, null)).toBeNull();
  });
  it("bilgisayardaki seçim saklanır ve filamentler değişmediyse aynen kullanılır", async () => {
    const renkler = [{ index: 0, hex: "#00FF00" }, { index: 2, hex: "#FF0000" }];
    await kafaEslesmesiYaz("u1", dosya, [2, -1, 1], kafalar);
    const hafiza = await kafaEslesmesiOku("u1", dosya);
    expect(guvenliKafaEslemesi(renkler, kafalar, hafiza)).toEqual([2, -1, 1]);
    // 2. kafaya başka renk takıldı → eski seçim artık güvenli değil.
    const degisti = kafalar.map((k) => (k.slot === 1 ? s(1, "#FF00FF") : k));
    expect(guvenliKafaEslemesi(renkler, degisti, hafiza)).toBeNull();
    expect(await kafaEslesmesiOku("baska", dosya)).toBeNull();
  });
  it("bozuk kayıt başlatmayı bozmaz", async () => {
    h.deger = "{bozuk";
    expect(await kafaEslesmesiOku("u1", dosya)).toBeNull();
  });
});
