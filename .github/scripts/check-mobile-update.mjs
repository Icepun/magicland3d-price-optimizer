import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Expo may assign a separate update group to each runtime. Verify what a
// device actually receives for each platform, without publishing again.
const { expo } = JSON.parse(readFileSync(new URL("../../mobile/app.json", import.meta.url), "utf8"));
const updates = JSON.parse(process.argv[2] ? readFileSync(process.argv[2], "utf8") : process.env.UPDATES);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

async function manifest(platform, runtimeVersion) {
  const response = await fetch(expo.updates.url, {
    headers: {
      accept: "multipart/mixed",
      "expo-platform": platform,
      "expo-runtime-version": runtimeVersion,
      "expo-channel-name": "production",
      "expo-protocol-version": "1",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 200) throw Error(`Expo HTTP ${response.status}`);
  // Expo sends form-data parts with a multipart/mixed envelope.
  const type = response.headers.get("content-type") ?? "";
  const form = await new Response(response.body, {
    headers: { "content-type": type.replace(/^multipart\/mixed/i, "multipart/form-data") },
  }).formData();
  return JSON.parse(form.get("manifest"));
}

for (const platform of ["ios", "android"]) {
  const matches = updates.filter(u => u.platform === platform);
  const { id, runtimeVersion } = matches[0] ?? {};
  if (matches.length !== 1 || !uuid.test(id) || !/^[a-f0-9]{40}$/i.test(runtimeVersion)) {
    throw Error(`Invalid ${platform} update record`);
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const live = await manifest(platform, runtimeVersion);
      if (live?.id !== id || live.runtimeVersion !== runtimeVersion || !live.launchAsset?.url) {
        throw Error(`Unexpected ${platform} production manifest`);
      }
      console.log(platform, id, "verified on production");
      break;
    } catch (error) {
      if (attempt >= 4) throw error;
      await delay(attempt * 5000);
    }
  }
}
