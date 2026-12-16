// Uyku sırasında kısa uyanışlar da olabilir. Her geçiş önceki denemeyi ve IPC onayını düşürür.
function installPowerRecovery({
  powerMonitor, ipcMain, getWindow, trustedSender, isClosing, log, state,
  databaseUrl = () => process.env.TURSO_DATABASE_URL,
}) {
  if (state.__MLHUB_POWER_HOOKED__) return;
  state.__MLHUB_POWER_HOOKED__ = true;
  state.__MLHUB_DB_PAUSED__ = false;
  state.__MLHUB_POWER_GEN__ = 0;
  let retry, probe, stopAck;

  function notify(gen, ready) {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    const contents = win.webContents;
    if (ready) {
      const ack = (event, id) => {
        if (id === gen && event.sender === contents && trustedSender(event)) stopAck();
      };
      const timer = setTimeout(() => {
        stopAck();
        // Geç IPC onayı donma kanıtı değildir. Açık formu otomatik yüklemeyle kaybetme.
        log("[power] arayüzden uyanış onayı gelmedi");
      }, 5000);
      stopAck = () => {
        clearTimeout(timer);
        ipcMain.removeListener("app:uyanis-tamam", ack);
        stopAck = undefined;
      };
      ipcMain.on("app:uyanis-tamam", ack);
    }
    try { contents.send("app:uyanis", gen, ready); }
    catch { stopAck?.(); }
  }

  function pause() {
    const gen = ++state.__MLHUB_POWER_GEN__;
    state.__MLHUB_DB_PAUSED__ = true;
    clearTimeout(retry);
    probe?.abort();
    stopAck?.();
    if (!isClosing()) notify(gen, false);
    return gen;
  }

  async function reachable() {
    const url = databaseUrl();
    if (!url || /^file:/i.test(url)) return true;
    const ctrl = new AbortController();
    probe = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), 2500);
    try {
      // Kimlik bilgisi gönderilmez. 401 de sunucuya ulaşılabildiğini gösterir.
      const response = await fetch(url.replace(/^(libsql|wss?):\/\//i, "https://"), {
        signal: ctrl.signal, cache: "no-store",
      });
      await response.body?.cancel();
      return !ctrl.signal.aborted && response.status < 500 && response.status !== 429;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      if (probe === ctrl) probe = undefined;
    }
  }

  powerMonitor.on("suspend", pause);
  powerMonitor.on("resume", () => {
    const gen = pause();
    const current = () => gen === state.__MLHUB_POWER_GEN__ && !isClosing();
    const start = Date.now();
    let delay = 3000;
    const resume = async () => {
      if (!current()) return;
      const ok = await reachable();
      if (!current()) return;
      if (ok) {
        state.__MLHUB_DB_PAUSED__ = false;
        log("[power] bağlantı hazır, arka plan işleri devam ediyor");
        notify(gen, true);
        return;
      }
      if (Date.now() - start >= 45_000) {
        if (delay === 3000) log("[power] ağ bekleniyor, denemeler seyrekleştirildi");
        delay = Math.min(Math.max(delay, 5000) * 2, 30_000);
      }
      retry = setTimeout(resume, delay);
    };
    if (current()) retry = setTimeout(resume, delay);
  });
}

module.exports = { installPowerRecovery };
