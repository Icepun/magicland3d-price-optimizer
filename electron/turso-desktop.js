/* eslint-disable @typescript-eslint/no-require-imports */
const { createHash } = require("node:crypto");
const { encryptWithKey, decryptWithKey } = require("./secret-cipher");
const { createTursoStore } = require("./turso-store");

// Yalnız ana süreçte, app.whenReady sonrasında kuruluyor. Next'in sunucu
// rotaları aynı depoyu kullanır. Renderer'a depoyu açan bir IPC yok.
function desktopTursoStore(file, safeStorage, keyMaterial, platform = process.platform) {
  async function requireStorage() {
    if (!(await safeStorage.isAsyncEncryptionAvailable()) ||
        (platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error("Sistem anahtar deposu kullanılamıyor.");
    }
  }
  const key = keyMaterial ? createHash("sha256").update(keyMaterial).digest() : null;
  return createTursoStore(file, {
    desktop: true,
    async seal(url, authToken) {
      await requireStorage();
      const bytes = await safeStorage.encryptStringAsync(JSON.stringify({ url, authToken }));
      const authTokenSafe = bytes.toString("base64");
      // Windows'ta ilk anahtar profil dosyasına gecikmeli yazılabiliyor. Anlık
      // kapanmada kurtarmak için yalnız sonraki doğrulanmış açılışa kadar sakla.
      if (platform === "win32" && key) {
        const recovery = JSON.stringify({ url, authToken, authTokenSafe });
        return { authTokenSafe, authTokenRecovery: encryptWithKey(recovery, key) };
      }
      return { authTokenSafe };
    },
    async open(record) {
      await requireStorage();
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(record.authTokenSafe, "base64")
      );
      const data = JSON.parse(result);
      if (data.url !== record.url || typeof data.authToken !== "string") {
        throw new Error("Turso kaydı adresle eşleşmiyor.");
      }
      return { token: data.authToken, shouldReEncrypt };
    },
    recover(record) {
      if (!key || !record.authTokenRecovery) return null;
      const data = JSON.parse(decryptWithKey(record.authTokenRecovery, key));
      if (data.url !== record.url || data.authTokenSafe !== record.authTokenSafe) return null;
      return typeof data.authToken === "string" ? data.authToken : null;
    },
  }, value => {
    if (!key) return null;
    try { return decryptWithKey(value, key); } catch { return null; }
  });
}

// Ayarlar sonraki açılışta etkinleşir. Okunamayan bir kayıt için eski
// ortam değişkenleriyle bağlantı deneme veya fark ettirmeden yerel moda geçme.
async function activateTurso(store, env) {
  const saved = await store.read();
  if (saved.locked) return "locked";
  if (!saved.url) {
    if (saved.cleared) {
      delete env.TURSO_DATABASE_URL;
      delete env.TURSO_AUTH_TOKEN;
      delete env.TURSO_REPLICA_PATH;
    }
    return env.TURSO_DATABASE_URL ? "cloud" : "local";
  }
  env.TURSO_DATABASE_URL = saved.url;
  env.TURSO_AUTH_TOKEN = saved.authToken;
  delete env.TURSO_REPLICA_PATH;
  env.TURSO_DISABLE_EMBEDDED_REPLICA = "1";
  return saved.pending ? "pending" : "cloud";
}

module.exports = { desktopTursoStore, activateTurso };
