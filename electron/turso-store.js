/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Bağlantı testi ve kayıt aynı adresi kullanır. Kimlik bilgisi taşıyabilen
// kullanıcı adı, parola ve sorgu parametreleri ayar yanıtına da taşınmaz.
function tursoAddress(raw) {
  if (typeof raw !== "string") return "";
  const url = raw.trim();
  try {
    const p = new URL(url);
    if (!["libsql:", "https:", "wss:"].includes(p.protocol) || !p.hostname ||
        p.username || p.password || p.hash || (p.search && p.search !== "?tls=1") ||
        (p.pathname && p.pathname !== "/")) return "";
    return url;
  } catch {
    return "";
  }
}

function readFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const record = JSON.parse(text);
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Geçersiz kayıt");
  return record;
}

// Ayar dosyası küçük. Okuma, dönüştürme ve değiştirme arasına eski bir
// arka plan yazımı girmesin. Eski kaydı yalnız son adımda değiştir.
function replaceFile(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, ".turso-" + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* dosya taşındı veya oluşturulamadı */ }
  }
}

// İşletim sisteminin anahtar deposu beklenirken aynı dosyaya yeni kayıt
// veya kaldırma isteği gelebilir. Tam işlemleri çağrı sırasıyla bitir.
const pending = new Map();
/** @template T
 * @param {string} file
 * @param {() => T | Promise<T>} operation
 * @returns {Promise<T>}
 */
function serialize(file, operation) {
  const result = (pending.get(file) ?? Promise.resolve()).then(operation);
  const release = () => {
    if (pending.get(file) === tail) pending.delete(file);
  };
  const tail = result.then(release, release);
  pending.set(file, tail);
  return result;
}

/**
 * @typedef {{ token: string, shouldReEncrypt?: boolean }} OpenResult
 * @param {string} file
 * @param {{ seal: (url: string, token: string) => Record<string,string> | Promise<Record<string,string>>,
 *   open: (record: Record<string,string>) => OpenResult | Promise<OpenResult>,
 *   recover?: (record: Record<string,string>) => string | null, desktop: boolean }} protection
 * @param {(value: string) => string | null} legacyDecrypt
 */
function createTursoStore(file, protection, legacyDecrypt) {
  let sealedHere = "";
  async function persist(url, token) {
    const next = { url, ...await protection.seal(url, token) };
    if ((await protection.open(next)).token !== token) throw new Error("Kayıt doğrulanamadı.");
    replaceFile(file, next);
    sealedHere = next.authTokenSafe ?? "";
  }

  async function read() {
    let url = "";
    const locked = () => ({ url, authToken: "", locked: true, pending: false });
    try {
      const raw = readFile(file);
      if (raw === null || Object.keys(raw).length === 0) {
        // Dosya yoksa ortamdan yapılandırılmış bağlantıya dokunulmaz.
        // Boş nesne ise kullanıcı daha önce Kaldır komutunu vermiştir.
        return { url, authToken: "", locked: false, pending: false, cleared: raw !== null };
      }
      url = tursoAddress(raw.url);
      if (!url) return locked();

      let token;
      let upgrade = false;
      if ("authTokenSafe" in raw) {
        // Korumalı alan varsa düz metne veya eski anahtara geri dönme.
        if (!protection.desktop) return locked();
        try {
          const opened = await protection.open(raw);
          token = opened.token;
          upgrade = Boolean(opened.shouldReEncrypt);
        } catch {
          // Sadece aynı adres ve aynı korumalı kayıt için üretilen geçici kopya geçerli.
          token = protection.recover?.(raw);
          upgrade = true;
        }
        const confirmed = raw.authTokenSafe !== sealedHere && raw.authTokenRecovery;
        if (token && !upgrade && (confirmed || "authToken" in raw || "authTokenEnc" in raw)) {
          try {
            replaceFile(file, { url, authTokenSafe: raw.authTokenSafe });
          } catch {
            return { url, authToken: token, locked: false, pending: true };
          }
        }
      } else {
        const plain = typeof raw.authToken === "string" ? raw.authToken.trim() : "";
        const legacy = typeof raw.authTokenEnc === "string" ? legacyDecrypt(raw.authTokenEnc) : null;
        if (legacy && plain && legacy !== plain) return locked();
        token = legacy || plain;
        upgrade = protection.desktop || "authToken" in raw;
      }
      if (!token) return locked();
      if (upgrade) {
        try { await persist(url, token); } catch {
          // Geçiş başarısız olsa da önceki çalışan bağlantıyı kullan.
          return { url, authToken: token, locked: false, pending: true };
        }
      }
      return { url, authToken: token, locked: false, pending: false };
    } catch {
      // Disk, JSON veya şifreleme hatasında ham ileti anahtar içerebilir.
      return locked();
    }
  }

  /** @param {{url: string, authToken?: string}} input */
  async function save(input) {
    const url = tursoAddress(input.url);
    if (!url) throw new Error("Geçerli bir Turso adresi gir.");
    let token = input.authToken?.trim();
    if (!token) {
      const current = await read();
      if (current.url !== url || !current.authToken) throw new Error("Bu adres için erişim anahtarını gir.");
      token = current.authToken;
    }
    await persist(url, token);
  }

  return {
    read: () => serialize(file, read),
    /** @param {{url: string, authToken?: string}} input */
    save: input => serialize(file, () => save(input)),
    clear: () => serialize(file, () => replaceFile(file, {})),
  };
}

module.exports = { createTursoStore, tursoAddress };
