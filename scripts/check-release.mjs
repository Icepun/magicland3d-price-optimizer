import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";

export function releaseFiles(platform, version) {
  if (platform === "win32") {
    return ["Magicland-3D-Hub-Setup-" + version + ".exe", "latest.yml"];
  }
  if (platform === "darwin") {
    return ["Magicland-3D-Hub-" + version + "-arm64.zip", "latest-mac.yml"];
  }
  throw Error("Desteklenmeyen yayın platformu " + platform);
}

// Kurucuyu belleğe almadan tek geçişte hem güncelleyici hem GitHub için ölç.
async function measure(dir, name) {
  const sha512 = createHash("sha512");
  const sha256 = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(join(dir, name))) {
    sha512.update(chunk);
    sha256.update(chunk);
    size += chunk.length;
  }
  if (!size) throw Error(name + " boş.");
  return { name, size, digest: "sha256:" + sha256.digest("hex"), sha512: sha512.digest("base64") };
}

export async function checkLocalFiles(dir, platform, version) {
  // Yayını sonlandıran iş yalnız Node kullanır. YAML yalnız paketleme işinde gerekir.
  const { load } = await import("js-yaml");
  const [installer, manifest] = releaseFiles(platform, version);
  const yaml = load(readFileSync(join(dir, manifest), "utf8"));
  const file = yaml?.files?.[0];
  if (yaml?.version !== version || !Array.isArray(yaml.files) || yaml.files.length !== 1 ||
      yaml.path !== installer || file?.url !== installer) {
    throw Error(manifest + " beklenen sürümü veya kurucuyu göstermiyor.");
  }
  const pkg = await measure(dir, installer);
  if (pkg.size !== file.size || pkg.sha512 !== file.sha512 || pkg.sha512 !== yaml.sha512) {
    throw Error(manifest + " boyutu veya SHA-512 değeri paketle uyuşmuyor.");
  }
  const files = [pkg, await measure(dir, installer + ".blockmap"), await measure(dir, manifest)];
  return files.map(({ name, size, digest }) => ({ name, size, digest }));
}

export function checkDraft(release, version, id) {
  if (release?.draft !== true || release.tag_name !== "v" + version ||
      !Number.isSafeInteger(release.id) || String(release.id) !== String(id)) {
    throw Error("Hedef sürüm beklenen taslak değil. Yayın durduruldu.");
  }
}

export function checkUploadedFiles(release, version, id, receipts) {
  checkDraft(release, version, id);
  for (const platform of ["win32", "darwin"]) {
    const [installer, manifest] = releaseFiles(platform, version);
    for (const name of [installer, installer + ".blockmap", manifest]) {
      const local = receipts[platform]?.find(file => file.name === name);
      const remote = release.assets.find(asset => asset.name === name);
      if (!local || !(local.size > 0) || !/^sha256:[a-f0-9]{64}$/.test(local.digest) ||
          remote?.state !== "uploaded" || remote.size !== local.size || remote.digest !== local.digest) {
        throw Error(name + " yüklemesi eksik veya doğrulanamadı.");
      }
    }
  }
}
