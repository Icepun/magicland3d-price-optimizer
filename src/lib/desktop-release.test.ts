import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkLocalFiles, checkUploadedFiles, releaseFiles } from "../../scripts/check-release.mjs";
import { uploadFiles } from "../../scripts/upload-latest-yml.mjs";
import pkg from "../../package.json";

const root = mkdtempSync(join(tmpdir(), "hub-release-"));
const { version } = pkg;
const { load } = createRequire(import.meta.url)("js-yaml");
const draft = { id: 98, draft: true, tag_name: "v" + version, assets: [] };
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(platform = "win32") {
  const dir = mkdtempSync(join(root, "dist-"));
  const [name, manifest] = releaseFiles(platform, version);
  const bytes = Buffer.from("test-package");
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const info = { version, path: name, sha512, files: [{ url: name, size: bytes.length, sha512 }] };
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, name + ".blockmap"), "blocks");
  writeFileSync(join(dir, manifest), JSON.stringify(info));
  return { dir, name, manifest, info, check: () => checkLocalFiles(dir, platform, version) };
}

describe("Masaüstü güncellemesi", () => {
  it.each(["win32", "darwin"])("%s paketini aynı boyutta değişse bile reddeder", async platform => {
    const { dir, name, check } = fixture(platform);
    writeFileSync(join(dir, name), "bad!-package");
    await expect(check()).rejects.toThrow("SHA-512");
  });

  it("yanlış sürüm, yönlendirilmiş dosya, boyut ve eski özetle durur", async () => {
    const { dir, manifest, info, check } = fixture();
    for (const patch of [
      { version: "0.0.0" }, { path: "../old.exe" }, { sha512: "eski" },
      { files: [{ ...info.files[0], url: "other.exe" }] },
      { files: [{ ...info.files[0], size: 123 }] },
      { files: [{ ...info.files[0], sha512: "yanlış" }] },
    ]) {
      writeFileSync(join(dir, manifest), JSON.stringify({ ...info, ...patch }));
      await expect(check()).rejects.toThrow(manifest);
    }
  });

  it("boş fark dosyası ve kayıp manifestle geçmez", async () => {
    const { dir, name, manifest, check } = fixture();
    writeFileSync(join(dir, name + ".blockmap"), "");
    await expect(check()).rejects.toThrow("blockmap");
    rmSync(join(dir, manifest));
    await expect(check()).rejects.toThrow("latest.yml");
  });

  it("yalnız eşleşen taslağa ve önce kurulumu yükler, tekrar yüklemez", async () => {
    const { dir, check } = fixture("darwin");
    const files = await check();
    const send = vi.fn(async (url: string, { body }: { body: Blob }) => ({
      name: new URL(url).searchParams.get("name"), state: "uploaded", size: body.size,
      digest: "sha256:" + createHash("sha256").update(Buffer.from(await body.arrayBuffer())).digest("hex"),
    }));
    for (const patch of [{ draft: false }, { tag_name: "v0.0.0" }, { id: 99 }]) {
      await expect(uploadFiles(dir, files, { ...draft, ...patch }, "98", send, true)).rejects.toThrow("taslak");
    }
    expect(send).not.toHaveBeenCalled();
    await uploadFiles(dir, files, draft, "98", send, true);
    const assets = await Promise.all(send.mock.results.map(result => result.value));
    expect(assets.map(asset => asset.name)).toEqual([
      "Magicland-3D-Hub-" + version + "-arm64.zip",
      "Magicland-3D-Hub-" + version + "-arm64.zip.blockmap",
      "latest-mac.yml",
    ]);
    await uploadFiles(dir, files, { ...draft, assets }, "98", send, true);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("elle onarımda kurucuya dokunmaz, eksik yüklemeyi başarı saymaz", async () => {
    const { dir, check } = fixture();
    const files = await check();
    const send = vi.fn().mockResolvedValue({ ...files[0], state: "starter" });
    await expect(uploadFiles(dir, files, draft, "98", send, false)).rejects.toThrow("uyuşmuyor");
    expect(send).not.toHaveBeenCalled();
    await expect(uploadFiles(dir, files, draft, "98", send, true)).rejects.toThrow("doğrulanamadı");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("yayın için iki işin altı dosyası aynı taslakta ve aynı içerikle bulunmalı", async () => {
    const receipts = { win32: await fixture().check(), darwin: await fixture("darwin").check() };
    const assets = [...receipts.win32, ...receipts.darwin].map(file => ({ ...file, state: "uploaded" }));
    const release = { ...draft, assets };
    const verify = () => checkUploadedFiles(release, version, "98", receipts);
    expect(verify).not.toThrow();
    for (const asset of assets) {
      release.assets = assets.filter(other => other !== asset);
      expect(verify).toThrow(asset.name);
      for (const patch of [{ size: 0 }, { digest: "sha256:" + "1".repeat(64) }, { state: "starter" }]) {
        release.assets = [...release.assets.filter(other => other.name !== asset.name), { ...asset, ...patch }];
        expect(verify).toThrow(asset.name);
      }
    }
    expect(() => checkUploadedFiles({ ...draft, assets }, version, "98", {})).toThrow("eksik");
  });

  it("test, paket ve son denetim geçmeden iş akışı yayın adımına ulaşmaz", () => {
    const flow = load(readFileSync(".github/workflows/release.yml", "utf8"));
    const jobs = flow.jobs;
    expect(jobs.quality.steps).toContainEqual(expect.objectContaining({ run: "npm run check:release" }));
    expect(jobs["create-release"].needs).toBe("quality");
    const platforms = ["build-mac", "build-windows"];
    for (const platform of platforms) {
      expect(jobs[platform].needs).toBe("create-release");
      const steps = jobs[platform].steps;
      expect(steps).toContainEqual(expect.objectContaining({ run: "npm run check:initial-js" }));
      expect(steps.find((step: { id?: string }) => step.id === "upload")["continue-on-error"]).toBeFalsy();
    }
    expect(jobs.publish.needs).toEqual(expect.arrayContaining(["create-release", ...platforms]));
    expect(jobs.publish.steps.at(-1).run).toMatch(/check-draft\.mjs[\s\S]+draft=false/);
  });
});
