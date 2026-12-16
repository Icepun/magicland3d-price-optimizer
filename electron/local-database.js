/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");

/** İlk kurulumda boş SQLite dosyası aç. Mevcut veritabanını asla kesme veya değiştirme.
 * Tabloları sunucu ensureRuntimeSchema() ile oluşturur. */
function ensureUserDatabase(userDataDir) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const file = path.join(userDataDir, "dev.db");
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch (error) {
    if (error.code !== "EEXIST" || !fs.statSync(file).isFile()) throw error;
  }
  return file;
}

module.exports = { ensureUserDatabase };
