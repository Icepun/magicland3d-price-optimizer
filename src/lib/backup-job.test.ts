/**
 * Günlük yedek işi testleri: dosya adı/klasör seçimi, 30 dosya sınırı ve
 * geliştirme ortamında sessiz kapalı kalma.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ settings: new Map<string, string>(), read: vi.fn() }));

vi.mock("./prisma", () => ({
  prisma: {
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        const value = state.settings.get(where.key);
        return value === undefined ? null : { key: where.key, value };
      },
      upsert: async ({ where, update }: { where: { key: string }; update: { value: string } }) => {
        state.settings.set(where.key, update.value);
        return { key: where.key, value: update.value };
      },
    },
  },
}));

vi.mock("./backup-payload", () => ({
  buildFileBackupPayload: state.read,
}));

const envKeys = [
  "MLHUB_BACKUP_DIR",
  "MLHUB_ROUTE_CACHE_DIR",
  "MLHUB_ORDERS_CACHE_FILE",
  "MLHUB_BACKUP_MAX_BYTES",
] as const;
const originalEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

beforeEach(() => {
  for (const key of envKeys) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
  state.settings.clear();
  state.read.mockReset().mockResolvedValue({ version: 3, products: [{ id: "p1" }] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

function tempBackupDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-backup-"));
  tempDirs.push(dir);
  process.env.MLHUB_BACKUP_DIR = dir;
  return dir;
}

describe("günlük yedek", () => {
  it("yedeği tarih-saat adıyla yazar ve son yedek zamanını kaydeder", async () => {
    const dir = tempBackupDir();
    const { runBackupNow, getLastBackupAt } = await import("./backup-job");

    const file = await runBackupNow();

    expect(file.name).toMatch(/^yedek-\d{4}-\d{2}-\d{2}-\d{4}\.json$/);
    expect(file.size).toBeGreaterThan(0);
    const written = JSON.parse(fs.readFileSync(path.join(dir, file.name), "utf8"));
    expect(written.products).toEqual([{ id: "p1" }]);
    // Yarım kalmış geçici dosya bırakmaz.
    expect(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toHaveLength(0);
    expect(state.settings.get("lastBackupAt")).toBe(file.at);
    expect(await getLastBackupAt()).toBeTruthy();
  });

  it("iki paketten gelen üç istek tek dosya ve tek sorgu dizisi oluşturur", async () => {
    tempBackupDir();
    const ilk = await import("./backup-job");
    vi.resetModules();
    const tekrar = await import("./backup-job");
    const sonuc = await Promise.all([ilk.runBackupNow(true), tekrar.runBackupNow(), ilk.runBackupNow()]);
    expect(state.read).toHaveBeenCalledOnce();
    expect(new Set(sonuc.map(s => s.name)).size).toBe(1);
    expect(ilk.listBackups()).toHaveLength(1);
  });

  it("aynı dakikadaki iki tamamlanmış yedeği ve başka bir işin geçici dosyasını korur", async () => {
    const dir = tempBackupDir();
    vi.useFakeTimers({ toFake: ["Date"] });
    const { runBackupNow, listBackups, backupFileName } = await import("./backup-job");
    const temp = path.join(dir, "." + backupFileName(new Date()) + ".tmp");
    fs.writeFileSync(temp, "devam ediyor");
    const ilk = await runBackupNow();
    state.read.mockResolvedValueOnce({ products: [{ id: "yeni" }] });
    const son = await runBackupNow();
    expect(son.name).not.toBe(ilk.name);
    expect(listBackups().map(f => f.name)).toEqual([son.name, ilk.name]);
    expect(fs.readFileSync(temp, "utf8")).toBe("devam ediyor");
    expect(JSON.parse(fs.readFileSync(path.join(dir, ilk.name), "utf8")).products[0].id).toBe("p1");
    expect(JSON.parse(fs.readFileSync(path.join(dir, son.name), "utf8")).products[0].id).toBe("yeni");
  });

  it("buluttaki son yedek tarihi, boş dosya ve kullanıcının kendi JSON dosyası yerel yedek sayılmaz", async () => {
    const dir = tempBackupDir();
    state.settings.set("lastBackupAt", new Date().toISOString());
    fs.writeFileSync(path.join(dir, "yedek-2026-02-01-0300.json"), "");
    fs.writeFileSync(path.join(dir, "yedek-personal.json"), "özel");
    process.env.MLHUB_BACKUP_MAX_BYTES = "1";
    const { listBackups, runBackupNow, getLastBackupAt } = await import("./backup-job");
    expect(getLastBackupAt()).toBeNull();
    const file = await runBackupNow();
    expect(listBackups().map(f => f.name)).toEqual([file.name]);
    expect(fs.readFileSync(path.join(dir, "yedek-personal.json"), "utf8")).toBe("özel");
  });

  it.each(["uyku", "kaynak", "geri yükleme"])("%s sırasında eksik içerik yayımlanmaz ve önceki yedek budanmaz", async olay => {
    const dir = tempBackupDir();
    const { runBackupNow, listBackups } = await import("./backup-job");
    const { resetOrdersAfterRestore } = await import("./orders-cache");
    const ilk = await runBackupNow();
    const eski = fs.readFileSync(path.join(dir, ilk.name));
    process.env.MLHUB_BACKUP_MAX_BYTES = "1";
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.read.mockResolvedValueOnce({ products: (async function* () {
      yield [{ id: "a".repeat(140_000) }];
      if (olay === "uyku") vi.stubGlobal("__MLHUB_POWER_GEN__", 23);
      if (olay === "kaynak") vi.stubEnv("TURSO_DATABASE_URL", "libsql://deneme.invalid");
      if (olay === "geri yükleme") resetOrdersAfterRestore();
      yield [{ id: "b" }];
    })() });
    await expect(runBackupNow()).rejects.toThrow("oturum değişti");
    expect(listBackups().map(f => f.name)).toEqual([ilk.name]);
    expect(fs.readdirSync(dir)).toEqual([ilk.name]);
    expect(fs.readFileSync(path.join(dir, ilk.name))).toEqual(eski);
    expect(state.settings.get("lastBackupAt")).toBe(ilk.at);
  });

  it.each(["disk dolu", "kısa yazma", "ad değişimi"])("%s hatası son sağlam kopyayı korur ve sonraki işi engellemez", async hata => {
    const dir = tempBackupDir();
    const { runBackupNow } = await import("./backup-job");
    const ilk = await runBackupNow();
    const onceki = fs.readFileSync(path.join(dir, ilk.name));
    vi.spyOn(console, "error").mockImplementation(() => {});
    let duzelt: () => void;
    if (hata === "ad değişimi") {
      const rename = vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(Error("EACCES"));
      duzelt = () => rename.mockRestore();
    } else {
      const open = fs.promises.open;
      const broken = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
        const file = await open(...args);
        if (hata === "disk dolu") vi.spyOn(file, "sync").mockRejectedValueOnce(Error("ENOSPC"));
        else vi.spyOn(file, "writeFile").mockResolvedValueOnce(undefined);
        return file;
      });
      duzelt = () => broken.mockRestore();
    }
    await expect(runBackupNow()).rejects.toThrow("kaydedilemedi");
    expect(fs.readdirSync(dir)).toEqual([ilk.name]);
    expect(fs.readFileSync(path.join(dir, ilk.name))).toEqual(onceki);
    expect(state.settings.get("lastBackupAt")).toBe(ilk.at);
    duzelt();
    expect((await runBackupNow()).size).toBeGreaterThan(0);
  });

  it("liste, en son tarih ve boyut için aynı dizin okumasını kullanır", async () => {
    tempBackupDir();
    const { runBackupNow } = await import("./backup-job");
    const file = await runBackupNow();
    const { GET } = await import("../app/api/backups/route");
    const read = vi.spyOn(fs, "readdirSync");
    const data = await (await GET()).json();
    expect(read).toHaveBeenCalledOnce();
    expect(data.lastBackupAt).toBe(data.backups[0].at);
    expect(data.totalBytes).toBe(file.size);
    expect(data.maxBytes).toBe(500 * 1024 * 1024);
    expect(data.keep).toBe(30);
  });

  it("okunamayan klasörü boş liste diye sunmaz", async () => {
    const dir = tempBackupDir();
    const yol = path.join(dir, "gecersiz");
    fs.writeFileSync(yol, "dosya");
    process.env.MLHUB_BACKUP_DIR = yol;
    const { GET } = await import("../app/api/backups/route");
    expect((await GET()).status).toBe(500);
  });

  it("yalnız son 30 yedeği tutar", async () => {
    const dir = tempBackupDir();
    for (let i = 1; i <= 34; i++) {
      fs.writeFileSync(path.join(dir, `yedek-2026-01-${String(i).padStart(2, "0")}-0300.json`), "{}");
    }

    const { runBackupNow, listBackups } = await import("./backup-job");
    await runBackupNow();

    const files = listBackups();
    expect(files).toHaveLength(30);
    // En eskiler silinir, yeniler durur.
    expect(files.some((f) => f.name === "yedek-2026-01-01-0300.json")).toBe(false);
    expect(files.some((f) => f.name === "yedek-2026-01-05-0300.json")).toBe(false);
    expect(files.some((f) => f.name === "yedek-2026-01-34-0300.json")).toBe(true);
  });

  /**
   * Sayı sınırı tek başına yetmiyordu: veri büyüdükçe 30 tam kopya kullanıcı klasöründe
   * sessizce yüzlerce megabayta çıkabiliyordu.
   */
  it("toplam boyut tavanını aşan eski yedekleri düşer, en yenisini asla silmez", async () => {
    const dir = tempBackupDir();
    process.env.MLHUB_BACKUP_MAX_BYTES = "300";
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(dir, `yedek-2026-02-${String(i).padStart(2, "0")}-0300.json`),
        "x".repeat(200)
      );
    }

    const { runBackupNow, listBackups, backupsTotalBytes } = await import("./backup-job");
    await runBackupNow();

    const files = listBackups();
    // En yeni (bu turda yazılan) + tavanı doldurmadan sığan bir önceki kalır.
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(backupsTotalBytes()).toBeLessThanOrEqual(300 + files[0].size);
    expect(files.some((f) => f.name === "yedek-2026-02-01-0300.json")).toBe(false);
  });

  it("tek yedek tavandan büyük olsa bile kullanıcıyı yedeksiz bırakmaz", async () => {
    tempBackupDir();
    process.env.MLHUB_BACKUP_MAX_BYTES = "1";

    const { runBackupNow, listBackups } = await import("./backup-job");
    await runBackupNow();

    expect(listBackups()).toHaveLength(1);
  });

  it("kullanıcı verisi klasörünü ayar dosyası yollarından türetir", async () => {
    process.env.MLHUB_ROUTE_CACHE_DIR = path.join(os.tmpdir(), "mlhub-userdata", "route-cache");
    const { backupDir, isBackupEnabled } = await import("./backup-job");

    expect(backupDir()).toBe(path.join(os.tmpdir(), "mlhub-userdata", "backups"));
    expect(isBackupEnabled()).toBe(true);
  });

  it("klasör bilinmiyorsa sessizce kapalı kalır", async () => {
    const { isBackupEnabled, listBackups, startBackupJob, runBackupNow } = await import(
      "./backup-job"
    );

    expect(isBackupEnabled()).toBe(false);
    expect(listBackups()).toEqual([]);
    expect(() => startBackupJob()).not.toThrow();
    await expect(runBackupNow()).rejects.toThrow();
  });
});
