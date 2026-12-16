import { describe, expect, it } from "vitest";
import { buildPrepItems, prepProgressFor, type PrepSourceOrder } from "@/core/prep-list";
import { patchPrep, PrepWriter, prepStatements } from "@/core/prep-writer";

describe("Siparişe özel hazırlık", () => {
  const order = (platform: string, orderNumber: string, quantity: number): PrepSourceOrder => ({
    platform, orderNumber, statusKind: "pending", items: [{ name: "Vazo", quantity, image: null }],
  });
  it("yeni sipariş, platform veya artan miktar eski işareti devralmaz", () => {
    const a = order("manual", "1", 2);
    const old = new Set(buildPrepItems([a])[0].marks.map((part) => part.key));
    const b = order("shopify", "1", 3);
    const both = prepProgressFor(buildPrepItems([b, a]), old);
    expect(both.rows[0]).toMatchObject({ readyQuantity: 2, quantity: 5 });
    expect(both.complete.size).toBe(0);
    expect(both.marked).toEqual([...old]);
    expect(prepProgressFor(buildPrepItems([order("manual", "2", 2), order("manual", "1", 3)]), old).marked).toEqual([]);
    expect(prepProgressFor(buildPrepItems([a]), old).complete.size).toBe(1);
    expect(prepProgressFor(buildPrepItems([a]), new Set(["ad:vazo"])).complete.size).toBe(0);
  });

  it("aynı siparişte bölünmüş kalemlerin toplamını tek işaretle saklar", () => {
    const a = order("shopify", "1", 2);
    expect(buildPrepItems([{ ...a, items: [...a.items, ...a.items] }])[0].marks)
      .toEqual(buildPrepItems([order("shopify", "1", 4)])[0].marks);
  });

  it("çakışan yazmalar sıralanır, bağımsız yazma beklemez, başarısız temizleme son onayı korur", async () => {
    let list: string[] = ["a"];
    const writer = new PrepWriter();
    const apply = (changes: ReadonlyMap<string, boolean>) => { list = patchPrep(list, changes); };
    let finish!: (ok: boolean) => void;
    const waiting = new Promise<boolean>((r) => { finish = r; });
    const calls: string[] = [];
    const first = writer.write(["b"], true, new Set(list), apply, () => waiting);
    const clear = writer.write(["a", "b"], false, new Set(list), apply, async () => { calls.push("clear"); return false; });
    const last = writer.write(["a"], true, new Set(list), apply, async () => { calls.push("a"); throw Error(); });
    await writer.write(["c"], true, new Set(list), apply, async () => { calls.push("c"); return true; });
    expect(calls).toEqual(["c"]);
    expect(list.sort()).toEqual(["a", "c"]);
    finish(true);
    await Promise.all([first, clear, last]);
    expect(calls).toEqual(["c", "clear", "a"]);
    expect(list.sort()).toEqual(["a", "b", "c"]);
    expect(writer.pending).toBe(false);
  });

  it("aynı anahtarı tekrarlamaz ve kullanıcı verisi yalnız parametre olur", () => {
    const key = "x'); --";
    const [stmt] = prepStatements([key, key], true);
    expect(stmt.sql).not.toContain(key);
    expect(stmt.args).toEqual([key]);
    expect(prepStatements([], false)).toEqual([]);
  });
});
