import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { NextRequest } from "next/server";
import { encryptSecret } from "@/lib/crypto";
import { desktopTursoStore, activateTurso } from "../../../../electron/turso-desktop";
import { GET, POST, DELETE } from "./settings/route";
import { POST as probe } from "./test/route";

const client = vi.hoisted(() => ({ create: vi.fn(), execute: vi.fn(), close: vi.fn() }));
vi.mock("@libsql/client", () => ({ createClient: client.create }));

const url = "libsql://test.invalid";
const token = "TEST-NOT-A-REAL-CREDENTIAL";
const key = "fixture-key";
let file: string;
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (record: object) => fs.writeFileSync(file, JSON.stringify(record));
const save = (body: object) => POST(new NextRequest("http://localhost/api/turso/settings", {
  method: "POST", body: JSON.stringify(body),
}));

// Her sahte işletim sistemi anahtarı yalnız kendi yazdığı kayıtları açabilir.
function vault() {
  const records = new Map<string, string>();
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    async encryptStringAsync(text: string) {
      const id = crypto.randomUUID();
      records.set(id, text);
      return Buffer.from(id);
    },
    async decryptStringAsync(bytes: Buffer) {
      const value = records.get(bytes.toString());
      if (!value) throw new Error("Anahtar değişti");
      return { result: value, shouldReEncrypt: false };
    },
  };
}
const open = (osVault: ReturnType<typeof vault>) => desktopTursoStore(file, osVault, key, "win32");

beforeEach(() => {
  file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-turso-")), "turso-settings.json");
  vi.stubEnv("TURSO_SETTINGS_FILE", file);
  vi.stubEnv("TRENDYOL_CREDENTIAL_KEY", key);
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
  vi.stubGlobal("__MLHUB_TURSO_STORE__", open(vault()));
  client.create.mockReturnValue({ execute: client.execute, close: client.close });
  client.execute.mockResolvedValue({ rows: [{ ok: 1 }] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

describe("Turso masaüstü geçişi", async () => {
  it.each(["plain", "aes", "both"])("%s kaydını açılışta taşır ve yeni oturumda okur", async kind => {
    const osVault = vault();
    write({ url, ...(kind !== "aes" && { authToken: token }),
      ...(kind !== "plain" && { authTokenEnc: encryptSecret(token) }) });
    const env: Record<string, string> = {};
    const store = open(osVault);
    expect(await activateTurso(store, env)).toBe("cloud");
    expect(env.TURSO_AUTH_TOKEN).toBe(token);
    expect(env.TURSO_DATABASE_URL).toBe(url);
    expect(JSON.stringify(read())).not.toContain(token);
    expect(read()).not.toHaveProperty("authToken");
    expect(read()).not.toHaveProperty("authTokenEnc");
    expect(read().authTokenRecovery).toBeTruthy();
    vi.stubGlobal("__MLHUB_TURSO_STORE__", store);
    expect((await probe()).status).toBe(200);
    expect(client.create).toHaveBeenCalledWith({ url, authToken: token });
    expect(client.execute).toHaveBeenCalledWith("SELECT 1 AS ok");
    expect(client.close).toHaveBeenCalledOnce();
    expect(read().authTokenRecovery).toBeTruthy();
    const next = open(osVault);
    expect((await next.read()).authToken).toBe(token);
    expect(Object.keys(read()).sort()).toEqual(["authTokenSafe", "url"]);
    expect((await open(osVault).read()).authToken).toBe(token);
  });

  it("ilk kapanışta sistem anahtarı kaybolursa kurtarır ve sonraki açılışta tek kopyaya iner", async () => {
    await open(vault()).save({ url, authToken: token });
    const nextVault = vault();
    const second = open(nextVault);
    expect((await second.read()).authToken).toBe(token);
    expect((await second.read()).authToken).toBe(token);
    expect(read().authTokenRecovery).toBeTruthy();
    expect((await open(nextVault).read()).authToken).toBe(token);
    expect(read().authTokenRecovery).toBeUndefined();
  });

  it("kayıt adresi değiştirildiğinde korumalı ve kurtarma kopyalarını reddeder", async () => {
    expect((await save({ url, authToken: token })).status).toBe(200);
    write({ ...read(), url: "libsql://other.invalid", authToken: token });
    const env = {};
    expect(await activateTurso(open(vault()), env)).toBe("locked");
    expect(env).toEqual({});
    expect((await probe()).status).toBe(400);
    expect(client.create).not.toHaveBeenCalled();
  });

  it("ayar yoksa harici ortamı korur, açıkça kaldırıldıysa yeniden başlatmada eski ortamı temizler", async () => {
    const env = { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token };
    const store = open(vault());
    expect(await activateTurso(store, env)).toBe("cloud");
    expect(env.TURSO_AUTH_TOKEN).toBe(token);
    vi.stubEnv("TURSO_DATABASE_URL", url);
    vi.stubEnv("TURSO_AUTH_TOKEN", token);
    expect((await (await save({ url, authToken: token })).json()).restartRequired).toBe(false);
    expect((await (await save({ url, authToken: "updated" })).json()).restartRequired).toBe(true);
    expect((await (await DELETE()).json()).restartRequired).toBe(true);
    expect(await activateTurso(store, env)).toBe("local");
    expect(env).toEqual({});
  });

  it("sistem deposu kapalıyken eski kaydı korur, yeni anahtarı düz olarak yazmaz", async () => {
    const osVault = vault();
    osVault.isAsyncEncryptionAvailable = async () => false;
    write({ url, authToken: token });
    expect(await activateTurso(open(osVault), {})).toBe("pending");
    await expect(open(osVault).save({ url, authToken: "new-test-token" })).rejects.toThrow();
    expect(read()).toEqual({ url, authToken: token });
  });

  it("Linux basic_text kullanılıyorsa açık metne geri dönmez", async () => {
    const osVault = vault();
    osVault.getSelectedStorageBackend = () => "basic_text";
    await expect(desktopTursoStore(file, osVault, key, "linux").save({ url, authToken: token })).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("dosya değiştirilemezse veya şifre doğrulanamazsa mevcut kayıt kalır", async () => {
    const original = { url, authToken: token };
    write(original);
    const broken = vault();
    broken.decryptStringAsync = async () => ({ result: JSON.stringify({ url, authToken: "wrong" }), shouldReEncrypt: false });
    expect((await open(broken).read()).pending).toBe(true);
    expect(read()).toEqual(original);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("disk"); });
    expect((await open(vault()).read()).pending).toBe(true);
    expect(read()).toEqual(original);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["turso-settings.json"]);
  });

  it("sistem yeni anahtar istediğinde kaydı doğrulayıp yeniden şifreler", async () => {
    const osVault = vault();
    const store = open(osVault);
    await store.save({ url, authToken: token });
    const encrypted = read().authTokenSafe;
    const decrypt = osVault.decryptStringAsync;
    vi.spyOn(osVault, "decryptStringAsync").mockImplementationOnce(async bytes => ({
      ...await decrypt(bytes), shouldReEncrypt: true,
    }));
    expect((await store.read()).authToken).toBe(token);
    expect(read().authTokenSafe).not.toBe(encrypted);
    expect((await open(osVault).read()).authToken).toBe(token);
  });

  it("şifreleme beklerken gelen kaldırma ve yeni kayıt isteklerini sırayla uygular", async () => {
    const osVault = vault();
    const first = open(osVault);
    const second = open(osVault);
    await Promise.all([first.save({ url, authToken: token }), second.clear()]);
    expect(read()).toEqual({});
    const failed = first.save({ url });
    const saved = second.save({ url, authToken: "yeni" });
    await expect(failed).rejects.toThrow();
    await saved;
    expect((await first.read()).authToken).toBe("yeni");
  });
});

describe("Turso ayar ve bağlantı rotaları", () => {
  it("anahtarı yanıta eklemez, yalnız aynı adreste korur, kaldırma tüm kopyaları temizler", async () => {
    const response = await save({ url, authToken: token });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).not.toContain(token);
    expect((await save({ url })).status).toBe(200);
    expect((await save({ url: "libsql://other.invalid" })).status).toBe(400);
    await probe();
    expect(client.create).toHaveBeenCalledWith({ url, authToken: token });
    expect((await DELETE()).status).toBe(200);
    expect(read()).toEqual({});
    expect((await probe()).status).toBe(400);
  });

  it("okunamayan ayar dosyasını sessizce silmez, yeni anahtarla onarabilir", async () => {
    fs.writeFileSync(file, "{" + token);
    const response = await GET();
    const details = await response.json();
    expect(details.locked).toBe(true);
    expect(JSON.stringify(details)).not.toContain(token);
    expect((await save({ url })).status).toBe(400);
    expect(fs.readFileSync(file, "utf8")).toBe("{" + token);
    expect((await save({ url, authToken: token })).status).toBe(200);
    expect((await probe()).status).toBe(200);
  });

  it("sürücü hatasını gizler, hata durumunda da bağlantıyı kapatır", async () => {
    await save({ url, authToken: token });
    client.execute.mockRejectedValueOnce(new Error("deneme " + token));
    const response = await probe();
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(token);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("beklenmedik sorgu sonucunu başarılı saymaz", async () => {
    await save({ url, authToken: token });
    client.execute.mockResolvedValueOnce({ rows: [{ ok: 0 }] });
    expect((await probe()).status).toBe(502);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it.each(["file:dev.db", "https://user:secret@test.invalid", url + "?authToken=" + token])(
    "yerel dosyayı ve kimlik bilgisi taşıyan adresleri reddeder", async address => {
      const response = await save({ url: address, authToken: token });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(token);
      expect(fs.existsSync(file)).toBe(false);
    });
});
