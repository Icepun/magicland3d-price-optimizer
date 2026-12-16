import path from "node:path";
import { encryptSecret, tryDecryptSecret } from "@/lib/crypto";
import { createTursoStore } from "../../electron/turso-store";

export interface TursoSettings {
  url: string;
  authToken: string;
}

function store() {
  const desktop = (globalThis as typeof globalThis & {
    __MLHUB_TURSO_STORE__?: ReturnType<typeof createTursoStore>;
  }).__MLHUB_TURSO_STORE__;
  if (desktop) return desktop;

  // Paketli uygulamada ana süreç başlamadan farklı bir biçimde kayıt oluşturma.
  if (process.versions.electron) throw new Error("Turso anahtar deposu henüz hazır değil.");

  // Bağımsız Next geliştirme sunucusunda Electron yok. Mevcut AES-GCM
  // anahtarı kullanılır. Düz metin köprüsü hiçbir ortamda yeniden yazılmaz.
  const file = process.env.TURSO_SETTINGS_FILE || path.join(process.cwd(), "data", "turso-settings.json");
  return createTursoStore(file, {
    desktop: false,
    seal: (_url, token) => ({ authTokenEnc: encryptSecret(token) }),
    open: record => ({ token: tryDecryptSecret(record.authTokenEnc) ?? "" }),
  }, tryDecryptSecret);
}

export async function getPublicTursoSettings() {
  const { url, authToken, locked, pending, cleared } = await store().read();
  const activeUrl = process.env.TURSO_DATABASE_URL?.trim();
  const restartRequired = !locked && (url
    ? url !== activeUrl || authToken !== process.env.TURSO_AUTH_TOKEN?.trim()
    : Boolean(cleared && activeUrl));
  return {
    url,
    hasAuthToken: Boolean(authToken),
    authTokenMasked: authToken ? "••••••••" : "",
    locked,
    pending,
    restartRequired,
    activeMode: activeUrl ? "turso" : "local",
  };
}

/** Yalnız sunucudaki libSQL istemcisi içindir. */
export async function getTursoConnection(): Promise<TursoSettings> {
  const { url, authToken, locked } = await store().read();
  if (locked) throw new Error("Turso erişim anahtarı açılamadı. Anahtarı yeniden kaydet.");
  return { url, authToken };
}

export async function saveTursoSettings(input: { url: string; authToken?: string }) {
  await store().save(input);
}

export async function clearTursoSettings() {
  await store().clear();
}
