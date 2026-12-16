// Yerel electron:publish ve iki CI işi aynı dosyaları yalnız taslağa yükler.
// Bir sürümü görünür kılma yetkisi release.yml içindeki son adımdadır.
import { appendFileSync, openAsBlob, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDraft, checkLocalFiles } from "./check-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version, build } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { owner, repo } = build.publish.find(p => p.provider === "github");
const repository = owner + "/" + repo;
const api = "https://api.github.com/repos/" + repository;
const tag = "v" + version;
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;

async function request(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/vnd.github+json",
      "User-Agent": "magicland3d-publish-helper",
      ...options.headers,
    },
  });
  if (!response.ok) throw Error("GitHub isteği başarısız. " + response.status + " " + url);
  return response.status === 204 ? null : response.json();
}

const ci = process.env.GITHUB_ACTIONS === "true";

async function findDraft(uploadPackage) {
  if (ci) {
    const id = process.env.DRAFT_ID;
    if (!/^\d+$/.test(id) || process.env.GITHUB_REPOSITORY !== repository || process.env.GITHUB_REF_NAME !== tag) {
      throw Error("Taslak numarası, depo veya sürüm etiketi uyuşmuyor.");
    }
    return request(api + "/releases/" + id);
  }
  // Yerel komut, mevcut taslağı sürdürür veya ilk platform için taslak açar.
  for (let page = 1; ; page++) {
    const releases = await request(api + "/releases?per_page=100&page=" + page);
    const draft = releases.find(release => release.tag_name === tag);
    if (draft) return draft;
    if (releases.length < 100) break;
  }
  if (!uploadPackage) throw Error("Güncellenecek taslak bulunamadı.");
  return request(api + "/releases", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tag_name: tag, name: tag, draft: true }),
  });
}

export async function uploadFiles(dir, files, release, draftId, send, uploadPackage) {
  checkDraft(release, version, draftId);
  for (const file of files) {
    const previous = release.assets.find(asset => asset.name === file.name);
    if (previous?.state === "uploaded" && previous.digest === file.digest && previous.size === file.size) continue;
    if (!uploadPackage && !file.name.endsWith(".yml")) {
      throw Error(file.name + " taslakla uyuşmuyor. Güncelleme dosyası gönderilmedi.");
    }
    const body = await openAsBlob(join(dir, file.name), { type: "application/octet-stream" });
    if (previous) await send(api + "/releases/assets/" + previous.id, { method: "DELETE" });
    const upload = "https://uploads.github.com/repos/" + repository + "/releases/" + release.id + "/assets";
    const asset = await send(upload + "?name=" + encodeURIComponent(file.name), { method: "POST", body });
    if (asset.name !== file.name || asset.state !== "uploaded" || asset.size !== file.size || asset.digest !== file.digest) {
      throw Error(file.name + " yüklemesi doğrulanamadı.");
    }
    console.log(file.name + " doğrulandı.");
  }
}

async function main() {
  if (!token) throw Error("GH_TOKEN veya GITHUB_TOKEN gerekli.");
  const dir = join(root, build.directories.output);
  const files = await checkLocalFiles(dir, process.platform, version);
  // Eski elle onarım komutu yalnız manifesti günceller.
  const uploadPackage = process.argv.includes("--package");
  const release = await findDraft(uploadPackage);
  await uploadFiles(dir, files, release, ci ? process.env.DRAFT_ID : release.id, request, uploadPackage);
  if (ci) appendFileSync(process.env.GITHUB_OUTPUT, "assets=" + JSON.stringify(files) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
