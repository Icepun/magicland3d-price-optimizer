import { describe, expect, it } from "vitest";
import { gunAnahtari, gunlereBol } from "./gun-basliklari";
import { gunOzetleri } from "./gun-ozetleri";

const siparis = { date: "2026-11-30T21:00:00Z", statusKind: "delivered", total: 80, profit: 25 };

describe("Panel ve Siparişler için İstanbul gün sınırı", () => {
  it("yerel gece yarısında ay değişse de gün başlıklarıyla toplamlar eşleşir", () => {
    const once = { ...siparis, date: "2026-11-30T20:59:59Z", total: 42, previousMonth: true };
    const simdi = Date.parse(siparis.date);
    const bugun = gunAnahtari(simdi);
    const dun = gunAnahtari(simdi - 86400000);
    expect(bugun).toBe("2026-12-01");
    expect(dun).toBe("2026-11-30");
    const liste = [siparis, once];
    const sonuc = gunOzetleri(liste, bugun, dun);
    expect(sonuc.today.revenue).toBe(80);
    expect(sonuc.yesterday.revenue).toBe(42);
    expect(gunOzetleri(liste, bugun).today).toEqual(sonuc.today);
    const basliklar = gunlereBol(liste, simdi).filter(s => s.tur === "gun");
    expect(basliklar.map(b => b.etiket)).toEqual(["Bugün", "Dün"]);
  });

  it("iptalde yalnız iade zararını düşer, yabancı para ve bozuk tarihi saymaz", () => {
    const liste = [
      siparis, { ...siparis, profit: null },
      { ...siparis, statusKind: "cancelled", returnLoss: { loss: 7 } },
      { ...siparis, currency: "EUR" }, { ...siparis, dataIncomplete: true },
      { ...siparis, statusUnknown: true }, { ...siparis, outsideWindow: true },
      { ...siparis, date: "abc" },
    ];
    expect(gunOzetleri(liste, "2026-12-01").today).toEqual({
      revenue: 160, orderCount: 2, profit: 18, incompleteOrders: 1,
    });
    expect(gunOzetleri(liste, null).today.orderCount).toBe(0);
  });
});
