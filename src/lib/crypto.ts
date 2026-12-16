import crypto from "node:crypto";
import { encryptWithKey, decryptWithKey } from "../../electron/secret-cipher";
import fs from "node:fs";
import path from "node:path";

const KEY_FILE = ".trendyol-credentials.key";

function getKeyMaterial(): string {
  if (process.env.TRENDYOL_CREDENTIAL_KEY) {
    return process.env.TRENDYOL_CREDENTIAL_KEY;
  }

  const keyPath = path.join(process.cwd(), KEY_FILE);
  if (!fs.existsSync(keyPath)) {
    fs.writeFileSync(keyPath, crypto.randomBytes(32).toString("hex"), {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  return fs.readFileSync(keyPath, "utf8").trim();
}

function getKey(): Buffer {
  return crypto.createHash("sha256").update(getKeyMaterial()).digest();
}

export function encryptSecret(value: string): string {
  return encryptWithKey(value, getKey());
}

export function decryptSecret(value: string): string {
  return decryptWithKey(value, getKey());
}

export function tryDecryptSecret(value?: string | null): string | null {
  if (!value) return null;

  try {
    const decrypted = decryptSecret(value);
    return decrypted || null;
  } catch {
    return null;
  }
}

export function maskSecret(value?: string | null): string {
  if (!value) return "";
  if (value.length <= 4) return "****";
  return `${value.slice(0, 2)}${"*".repeat(Math.max(4, value.length - 4))}${value.slice(-2)}`;
}
