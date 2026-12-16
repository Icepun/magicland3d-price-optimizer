import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TelefonKomutKuyrugu, type Komut } from "./command-queue";
import { baskiHedefi, hedefiDogrula } from "../printer-command";
import { nowDbDateSql } from "../sqlite-date";

const temp = mkdtempSync(path.join(tmpdir(), "hub-komut-"));
process.env.DATABASE_URL = `file:${path.join(temp, "commands.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let db: typeof import("@/lib/prisma").prisma;
type Depo = ConstructorParameters<typeof TelefonKomutKuyrugu>[0];
const depo: Depo = {
  oku: sql => db.$queryRawUnsafe(sql),
  yaz: (sql, ...args) => db.$executeRawUnsafe(sql, ...args),
};

beforeAll(async () => {
  ({ prisma: db } = await import("@/lib/prisma"));
  // Önceki sürümde var olan tabloya iki yeni alanın gerçekten eklenmesi de sınanır.
  await db.$executeRawUnsafe(`CREATE TABLE PrintCommand (id TEXT PRIMARY KEY, printerConfigId TEXT,
    action TEXT, modelFileId TEXT, param TEXT, status TEXT, error TEXT, source TEXT, createdAt DATETIME, processedAt DATETIME)`);
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
});
afterAll(async () => { await db.$disconnect(); });
beforeEach(async () => { await db.printCommand.deleteMany(); });

async function ekle(id: string, printerConfigId = "U1", action = "start", tarih = nowDbDateSql()) {
  await depo.yaz(`INSERT INTO PrintCommand (id, printerConfigId, action, status, createdAt)
    VALUES (?,?,?,'pending',${tarih})`, id, printerConfigId, action);
}

const kayit = (id: string) => db.printCommand.findUniqueOrThrow({ where: { id } });
const bekle = (id: string, durum: string) => vi.waitFor(async () => {
  expect((await kayit(id)).status).toBe(durum);
}, { timeout: 9000, interval: 40 });

describe("telefon komut kuyruğu", () => {
  it("uyku öncesi sahiplenmenin geç onayı cihazı çalıştırmaz ve kayıt tekrar denenmez", async () => {
    await ekle("a");
    const uygula = vi.fn(async () => {});
    const kuyruk = new TelefonKomutKuyrugu({ ...depo, yaz: async (sql, ...args) => {
      const n = await depo.yaz(sql, ...args);
      if (sql.includes("SET status = 'running'")) vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
      return n;
    } }, uygula);
    try {
      await kuyruk.tara(false);
      await vi.waitFor(async () => expect(["done", "error"]).toContain((await kayit("a")).status));
      await kuyruk.tara(false);
      expect(uygula).not.toHaveBeenCalled();
      expect(await kayit("a")).toMatchObject({ status: "error", claimToken: null, error: expect.stringMatching(/uyku/i) });
    } finally { vi.unstubAllGlobals(); }
  });

  it("ağ beklenirken kuyruk taramaz, eski turun adaylarını sahiplenmez", async () => {
    const yaz = vi.fn(depo.yaz);
    const oku = vi.fn(async () => {
      vi.stubGlobal("__MLHUB_POWER_GEN__", 3);
      return [{ id: "a", printerConfigId: "U1", action: "pause", modelFileId: null, param: null }];
    });
    try {
      const q = new TelefonKomutKuyrugu({ yaz, oku }, vi.fn());
      vi.stubGlobal("__MLHUB_DB_PAUSED__", true);
      await q.tara();
      expect(oku).not.toHaveBeenCalled();
      vi.stubGlobal("__MLHUB_DB_PAUSED__", false);
      await q.tara(false);
      expect(oku).toHaveBeenCalledOnce();
      expect(yaz).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("iki masaüstünde aynı satırı bir kez yürütür", async () => {
    await ekle("a");
    const uygula = vi.fn(async () => {});
    // Her iki koşucu da aynı bekleyen satırı görsün.
    const oku = vi.fn().mockResolvedValue([{ id: "a", printerConfigId: "U1", action: "start" }]);
    const tara = () => new TelefonKomutKuyrugu({ ...depo, oku }, uygula).tara();
    await Promise.all([tara(), tara()]);
    await bekle("a", "done");
    expect(uygula).toHaveBeenCalledTimes(1);
    expect(await kayit("a")).toMatchObject({ claimToken: null, leaseUntilMs: null, error: null });
  });

  it("süresi seçimden sonra dolan komutta sahiplenme anını esas alır", async () => {
    await ekle("a");
    const uygula = vi.fn(async () => {});
    const yaz = vi.fn(depo.yaz);
    const kuyruk = new TelefonKomutKuyrugu({ yaz, oku: async sql => {
      const satirlar = await depo.oku(sql);
      await depo.yaz("UPDATE PrintCommand SET createdAt=datetime('now','-3 minutes') WHERE id='a'");
      return satirlar;
    } }, uygula);
    await kuyruk.tara(false);
    await vi.waitFor(() => expect(yaz).toHaveBeenCalledTimes(1));
    expect((await kayit("a")).status).toBe("pending");
    await kuyruk.tara(true);
    expect((await kayit("a")).status).toBe("error");
    expect(uygula).not.toHaveBeenCalled();
  });

  it("telefonun arada geri çektiği komutu uygulamaz ve sonucunu ezmez", async () => {
    await ekle("a");
    const uygula = vi.fn(async () => {});
    await new TelefonKomutKuyrugu({ ...depo, oku: async sql => {
      const satirlar = await depo.oku(sql);
      await depo.yaz("UPDATE PrintCommand SET status='error', error='geri' WHERE id='a' AND status='pending'");
      return satirlar;
    } }, uygula).tara();
    expect(await kayit("a")).toMatchObject({ status: "error", error: "geri" });
    expect(uygula).not.toHaveBeenCalled();
  });

  it("sahiplenme yanıtı kaybolursa yürütmez, bağlantı dönünce de tekrar göndermez", async () => {
    await ekle("a");
    const uygula = vi.fn(async () => {});
    const kuyruk = new TelefonKomutKuyrugu({ ...depo, yaz: async (sql, ...args) => {
      const sayi = await depo.yaz(sql, ...args);
      if (sql.includes("SET status = 'running'")) throw new Error("yanıt kayboldu");
      return sayi;
    } }, uygula);
    await kuyruk.tara();
    await bekle("a", "running");
    await depo.yaz("UPDATE PrintCommand SET leaseUntilMs=0 WHERE id='a'");
    await kuyruk.tara();
    expect(await kayit("a")).toMatchObject({ status: "error", error: expect.stringContaining("doğrulanamadı") });
    expect(uygula).not.toHaveBeenCalled();
  });

  it.each([false, true])("sonuç yazması kesilince yalnız kaydı tekrar dener, cihaz hatası %s", async hata => {
    await ekle("a");
    const uygula = vi.fn(async () => { if (hata) throw new Error("Kayıtlı cihaz hatası"); });
    let sonucSayisi = 0;
    const kuyruk = new TelefonKomutKuyrugu({ ...depo, yaz: async (sql, ...args) => {
      if (sql.includes("claimToken = NULL") && ++sonucSayisi === 1) throw new Error("çevrimdışı");
      return depo.yaz(sql, ...args);
    } }, uygula);
    await kuyruk.tara();
    await vi.waitFor(() => expect(sonucSayisi).toBe(1));
    expect((await kayit("a")).status).toBe("running");
    await kuyruk.tara();
    await bekle("a", hata ? "error" : "done");
    expect((await kayit("a")).error).toBe(hata ? "Kayıtlı cihaz hatası" : null);
    expect(sonucSayisi).toBe(2);
    expect(uygula).toHaveBeenCalledTimes(1);
  });

  it("90 sn geçmiş ve ileri tarihli komutları eler, güncel ISO tarihini kabul eder", async () => {
    await ekle("a", "U1", "cancel", nowDbDateSql("epoch-ms") + " - 90000");
    await ekle("b", "U1", "resume", "datetime('now', '-2 minutes')");
    await ekle("c", "U1", "pause", "datetime('now', '+1 hour')");
    await ekle("d", "U1", "pause", nowDbDateSql("iso-text"));
    const uygulanan: string[] = [];
    await new TelefonKomutKuyrugu(depo, async cmd => { uygulanan.push(cmd.id); }).tara();
    await bekle("d", "done");
    expect(uygulanan).toEqual(["d"]);
    expect(await db.printCommand.count({ where: { status: "error" } })).toBe(3);
  });

  it("aynı yazıcıyı sırada tutarken sonraki turda diğer yazıcıya geçer", async () => {
    await ekle("z");
    await ekle("a");
    const liste: string[] = [];
    let bitir!: () => void;
    const bekliyor = new Promise<void>(resolve => { bitir = resolve; });
    const uygula = async (k: Komut) => {
      liste.push(k.id);
      if (k.id === "z") await bekliyor;
    };
    const kuyruk = new TelefonKomutKuyrugu(depo, uygula);
    await kuyruk.tara();
    await bekle("z", "running");
    await ekle("b", "A1", "pause");
    await new TelefonKomutKuyrugu(depo, uygula).tara();
    await bekle("b", "done");
    expect(liste).toEqual(["z", "b"]);
    bitir();
    await bekle("z", "done");
    await kuyruk.tara();
    await bekle("a", "done");
    expect(liste).toEqual(["z", "b", "a"]);
  });

  it("parça onayı beklerken devam komutu ayrı izlenir, onay kaybı başarı sayılmaz", async () => {
    await ekle("parca", "A1", "exclude");
    let reddet!: () => void;
    const teyit = new Promise<never>((_, reject) => { reddet = () => reject(new Error("ağ")); });
    const kuyruk = new TelefonKomutKuyrugu(depo, async cmd => {
      if (cmd.action === "exclude") return { teyit };
    });
    await kuyruk.tara();
    await bekle("parca", "running");
    await ekle("diger", "A1", "exclude");
    await ekle("devam", "A1", "resume");
    await kuyruk.tara();
    await bekle("devam", "done");
    expect((await kayit("diger")).status).toBe("pending");
    expect((await kayit("parca")).status).toBe("running");
    reddet();
    await bekle("parca", "error");
    expect((await kayit("parca")).error).toContain("doğrulanamadı");
  });

  it("eski istemcide sadece dosya varsa onu kontrol eder, bozuk hedefe izin vermez", () => {
    expect(() => hedefiDogrula(baskiHedefi(null, "a"), "abc", "a")).not.toThrow();
    expect(() => hedefiDogrula(baskiHedefi(null, "a"), "abc", "b")).toThrow();
    expect(() => hedefiDogrula("job-v1:{}", "abc", "a")).toThrow();
    expect(() => hedefiDogrula(baskiHedefi("önceki", "a"), "yeni", "a", true)).toThrow("doğrulanamadı");
  });
});
