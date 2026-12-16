import { afterEach, expect, it, vi } from "vitest";
import { moonrakerExcludeObjects } from "./moonraker";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("E30 listesi beklerken uykuya girerse komut göndermez, yeni seçimde iki farı tek istekle gönderir", async () => {
  vi.useFakeTimers();
  const filename = "E30-Parcalar.gcode";
  const farlar = ["Far_Sol", "Far_Sag"];
  const objects = [...farlar, "Govde"].map(name => ({ name }));
  const scriptler: string[] = [];
  let uyku = true;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      scriptler.push(JSON.parse(String(init.body)).script);
      return Response.json({ result: "ok" });
    }
    if (String(url).includes("objects/query")) {
      if (uyku) {
        vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
        uyku = false;
      }
      return Response.json({ result: { eventtime: 200, status: {
        print_stats: { state: "printing", filename, total_duration: 80 },
        exclude_object: { objects, excluded_objects: farlar.filter(f => scriptler.some(s => s.includes(f))) },
      } } });
    }
    return Response.json({ result: { state: "ready" } });
  }));
  const iptal = () => moonrakerExcludeObjects("farlar.invalid", 7125, [...farlar, farlar[0]], JSON.stringify([filename, 120000]));
  const once = expect(iptal()).rejects.toThrow(/uyku/);
  await vi.advanceTimersByTimeAsync(6000);
  await once;
  expect(scriptler).toHaveLength(0);
  const tekrar = iptal();
  await vi.advanceTimersByTimeAsync(6000);
  expect((await tekrar).map(t => t.durum)).toEqual(["atlandi", "atlandi"]);
  expect(scriptler).toEqual(["EXCLUDE_OBJECT NAME=Far_Sol\nEXCLUDE_OBJECT NAME=Far_Sag"]);
});
