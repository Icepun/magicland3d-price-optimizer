import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { ayniStokIstegi, stoklariTopla, stokYazma, type StokKaydi } from "./stock-sync";

describe("masaüstü ve mobilin ortak stok sorguları", () => {
  it("libSQL toplu isteği kayıp cevaptan sonra tekrarlandığında stoğu iki kez değiştirmez", async () => {
    const db = createClient({ url: "file::memory:" });
    try {
      await db.execute("CREATE TABLE Product(id TEXT PRIMARY KEY, stock INTEGER, updatedAt DATETIME)");
      await db.execute(`CREATE TABLE StockOperation(id TEXT PRIMARY KEY, productId TEXT, kind TEXT,
        amount INTEGER, createdAtMs REAL, applied BOOLEAN DEFAULT false)`);
      await db.execute("INSERT INTO Product (id, stock) VALUES ('urun', 10)");
      const komut = { stockDelta: 1 };
      const ifadeler = stokYazma("urun", "islem", komut);
      await db.batch(ifadeler, "write");
      await db.execute("UPDATE Product SET stock=stock-3");
      const tekrar = await db.batch(ifadeler, "write");
      expect(tekrar[1].rowsAffected).toBe(0);
      const kayit = tekrar[3].rows[0] as unknown as StokKaydi;
      expect(ayniStokIstegi(kayit, komut)).toBe(true);
      expect(kayit.stock).toBe(8);
      const mutlak = await db.batch(stokYazma("urun", "diger", { stock: 0 }), "write");
      expect(mutlak[3].rows[0].stock).toBe(0);
    } finally { db.close(); }
  });

  it("tekrarlanan imleçte sonsuza kadar sorgulamaz", async () => {
    let cagrilar = 0;
    const sonuc = stoklariTopla(async () => {
      cagrilar++;
      return { now: 2000, items: [{ id: "a", stock: 5 }], next: { ms: 1000, id: "a" } };
    });
    await expect(sonuc).rejects.toThrow("ilerlemedi");
    expect(cagrilar).toBe(2);
  });

  it("tur içinde üst zaman sınırı değişirse sonucu geçersiz sayar", async () => {
    await expect(stoklariTopla(async after => ({
      now: after ? 2400 : 2000, items: [{ id: "a", stock: 5 }], next: after ? null : { ms: 1000, id: "a" },
    }))).rejects.toThrow("eksik");
  });
});
