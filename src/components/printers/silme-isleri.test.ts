import { describe, expect, it } from "vitest";
import { silmeIsi, silmeyiYurut } from "./silme-isleri";

describe("süren silme", () => {
  it("ilerleme pencereden bağımsız tutulur, bitince temizlenir", async () => {
    let ilerlet!: (b: number, t: number) => void;
    let bitir!: (v: string) => void;
    const is = silmeyiYurut("p1", "kayit", 161, (ilerle) => { ilerlet = ilerle; return new Promise<string>((r) => { bitir = r; }); });
    expect(silmeIsi("p1")).toEqual({ tur: "kayit", biten: 0, toplam: 161 });
    ilerlet(40, 161);
    expect(silmeIsi("p1")).toEqual({ tur: "kayit", biten: 40, toplam: 161 });
    await expect(silmeyiYurut("p1", "dosya", 3, async () => "x")).rejects.toThrow(/sürüyor/);
    await expect(silmeyiYurut("p2", "dosya", 3, async () => "x")).resolves.toBe("x");
    expect(silmeIsi("p1")?.biten).toBe(40);
    bitir("tamam");
    await expect(is).resolves.toBe("tamam");
    expect(silmeIsi("p1")).toBeNull();
  });
  it("hata olursa da takılı kalmaz", async () => {
    await expect(silmeyiYurut("p1", "dosya", 1, async () => { throw new Error("koptu"); })).rejects.toThrow("koptu");
    expect(silmeIsi("p1")).toBeNull();
  });
});
