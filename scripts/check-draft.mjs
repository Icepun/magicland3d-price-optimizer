import { readFileSync } from "node:fs";
import { checkUploadedFiles } from "./check-release.mjs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const { DRAFT_ID, MAC_ASSETS, WIN_ASSETS } = process.env;
checkUploadedFiles(JSON.parse(readFileSync(0, "utf8")), version, DRAFT_ID, {
  darwin: JSON.parse(MAC_ASSETS),
  win32: JSON.parse(WIN_ASSETS),
});
console.log("İki platformun altı dosyası taslakta doğrulandı.");
