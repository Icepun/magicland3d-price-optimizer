/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { listPackage, uncache } = require("@electron/asar");

// Hem arşivi hem de extraResources / asarUnpack çıktılarını kontrol et.
const database = /\.(?:db|sqlite3?)(?:-(?:wal|shm|journal))?$/i;

function checkResources(resources) {
  const archive = path.join(resources, "app.asar");
  // Aynı dizinde ikinci paketleme eski arşivin dosya listesini kullanmamalı.
  uncache(archive);
  const blocked = listPackage(archive).filter(name => database.test(name));
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (database.test(entry.name)) blocked.push(path.relative(resources, file));
    }
  }
  visit(resources);
  if (blocked.length) {
    throw new Error("Paket veritabanı içeriyor. Paketleme durduruldu. " + blocked.join(", "));
  }
}

module.exports = async function afterPack({ appOutDir, electronPlatformName, packager }) {
  const resources = electronPlatformName === "darwin" || electronPlatformName === "mas"
    ? path.join(appOutDir, packager.appInfo.productFilename + ".app", "Contents", "Resources")
    : path.join(appOutDir, "resources");
  checkResources(resources);
};
