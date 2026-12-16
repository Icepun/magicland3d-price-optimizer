/* eslint-disable @typescript-eslint/no-require-imports */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("trendyolPriceOptimizer", {
  platform: process.platform,
  // Uyanış onayı yalnız sinyalin ulaştığını gösterir. Ağ hazır olana kadar tazeleme bekler.
  uygulama: {
    onUyanis: (callback) => {
      const listener = (_event, gen, hazir = true) => {
        callback(hazir);
        if (hazir) ipcRenderer.send("app:uyanis-tamam", gen);
      };
      ipcRenderer.on("app:uyanis", listener);
      return () => ipcRenderer.removeListener("app:uyanis", listener);
    },
  },
  pencere: {
    gorunurMu: () => ipcRenderer.invoke("window:is-visible"),
    onGorunur: (callback) => {
      const listener = (_event, gorunur) => callback(Boolean(gorunur));
      ipcRenderer.on("window:visible", listener);
      return () => ipcRenderer.removeListener("window:visible", listener);
    },
  },
  updater: {
    getStatus: () => ipcRenderer.invoke("updater:get-status"),
    getLogPath: () => ipcRenderer.invoke("updater:get-log-path"),
    checkForUpdates: () => ipcRenderer.invoke("updater:check"),
    downloadUpdate: () => ipcRenderer.invoke("updater:download"),
    quitAndInstall: () => ipcRenderer.invoke("updater:quit-and-install"),
    onStatus: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on("updater:status", listener);
      return () => ipcRenderer.removeListener("updater:status", listener);
    },
  },
});
