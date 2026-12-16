import { createPackage } from "@electron/asar";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ensureUserDatabase } from "../../electron/local-database";
import checkPackage from "../../scripts/check-package.cjs";
import pkg from "../../package.json";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-clean-profile-"));

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Masaüstü paketi ve yerel ilk kurulum", () => {
  it("kurulum girdilerinde geliştirme veritabanı bulunmaz ve paket denetimi açık kalır", () => {
    expect(JSON.stringify(pkg.build)).not.toContain("prisma/dev.db");
    expect(pkg.build.afterPack).toBe("scripts/check-package.cjs");
  });

  it("eski sürüm işaretçisi kalsa bile boş profili kurar ve ikinci açılışta veriyi korur", async () => {
    const profile = path.join(root, "yeni kullanıcı");
    const file = ensureUserDatabase(profile);
    expect(fs.statSync(file).size).toBe(0);
    const url = "file:" + file.replaceAll("\\", "/");
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("TURSO_DATABASE_URL", "");
    vi.stubEnv("TURSO_SETTINGS_FILE", path.join(profile, "turso-settings.json"));
    const schema = await import("./runtime-schema");
    const { prisma } = await import("./prisma");
    const src = fs.readFileSync(path.join(process.cwd(), "src/lib/runtime-schema.ts"), "utf8");
    const version = /const CURRENT_SCHEMA_VERSION = "(\d+)"/.exec(src)![1];
    let h = 0;
    for (let i = 0; i < url.length; i++) h = (Math.imul(h, 31) + url.charCodeAt(i)) | 0;
    fs.writeFileSync(path.join(profile, ".schema-version"), version + ":" + (h >>> 0).toString(36));
    try {
      await schema.ensureRuntimeSchema();
      expect((await prisma.appSetting.findUnique({ where: { key: "schemaVersion" } }))?.value).toBe(version);
      expect(await prisma.product.count()).toBe(0);
      expect(await prisma.orderFinanceSnapshot.count()).toBe(0);
      expect(await prisma.orderItemSnapshot.count()).toBe(0);
      expect(await prisma.printerConfig.count()).toBe(0);
      await prisma.appSetting.create({ data: { key: "user-test", value: "koru" } });
      await prisma.$disconnect();
      expect(ensureUserDatabase(profile)).toBe(file);
      expect((await prisma.appSetting.findUnique({ where: { key: "user-test" } }))?.value).toBe("koru");
    } finally {
      await prisma.$disconnect();
    }
  });

  it.each(["win32", "darwin"])("%s için arşiv ve ek kaynakları ayrı ayrı denetler", async platform => {
    const out = path.join(root, platform);
    const source = path.join(out, "source");
    const mac = platform === "darwin";
    const resources = mac ? path.join(out, "Hub.app", "Contents", "Resources") : path.join(out, "resources");
    const check = () => checkPackage({
      appOutDir: out, electronPlatformName: platform, packager: { appInfo: { productFilename: "Hub" } },
    });
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(source, "app.js"), "void 0;");
    const archive = path.join(resources, "app.asar");
    await createPackage(source, archive);
    await expect(check()).resolves.toBeUndefined();
    const outside = path.join(resources, "dev.db-wal");
    fs.writeFileSync(outside, "test");
    await expect(check()).rejects.toThrow("dev.db-wal");
    fs.unlinkSync(outside);
    fs.writeFileSync(path.join(source, "orders.sqlite"), "test");
    await createPackage(source, archive);
    await expect(check()).rejects.toThrow("orders.sqlite");
  });
});
