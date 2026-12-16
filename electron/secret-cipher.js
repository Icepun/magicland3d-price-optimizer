/* eslint-disable @typescript-eslint/no-require-imports */
const crypto = require("node:crypto");

// Aynı AES-GCM biçimini hem Electron başlangıcı hem de sunucu okur.
// Anahtarın nereden geldiğine çağıran karar verir.
function encryptWithKey(value, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

function decryptWithKey(value, key) {
  const [iv, tag, ciphertext] = value.split(".");
  if (!iv || !tag || !ciphertext) return "";
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

module.exports = { encryptWithKey, decryptWithKey };
