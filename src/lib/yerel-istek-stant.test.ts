import { describe, expect, it } from "vitest";
import { stantUzakIstegiMi, yerelIstekMi } from "./yerel-istek";

const HOST = "bilgisayar.tail0abc12.ts.net:10443";
const istek = (over: Partial<Parameters<typeof stantUzakIstegiMi>[0]> = {}) =>
  stantUzakIstegiMi({
    host: HOST, origin: `https://${HOST}`, secFetchSite: "same-origin", tailscaleKullanici: "kullanici",
    yontem: "GET", yol: "/api/planner/hazirlik/l1/satis", ...over,
  });

describe("stant ekranına telefondan erişim (Tailscale)", () => {
  it.each([
    ["GET", "/api/planner/hazirlik"], ["GET", "/api/planner/hazirlik/l1"], ["GET", "/api/planner/hazirlik/l1/satis"],
    ["POST", "/api/planner/hazirlik/l1/satis"], ["PATCH", "/api/planner/hazirlik/satis/s1"], ["DELETE", "/api/planner/hazirlik/satis/s1"],
    ["PATCH", "/api/planner/hazirlik/kalem/k1"], ["PUT", "/api/planner/hazirlik/kalem/k1/stok"], ["GET", "/api/images/a1b2.jpg"],
  ])("stantın kullandığı uç açık: %s %s", (yontem, yol) => expect(istek({ yontem, yol })).toBe(true));

  it.each([
    ["GET", "/api/settings"], ["GET", "/api/orders"], ["GET", "/api/data/export"], ["POST", "/api/data/import"], ["GET", "/api/printers"],
    ["DELETE", "/api/planner/hazirlik/l1"], ["PATCH", "/api/planner/hazirlik/l1"], ["POST", "/api/planner/hazirlik"],
    ["DELETE", "/api/planner/hazirlik/kalem/k1"], ["POST", "/api/planner/hazirlik/l1/kalemler"], ["GET", "/api/planner/queue"],
    ["GET", "/api/planner/hazirlik/../settings"], ["POST", "/api/images/a1b2.jpg"],
  ])("geri kalan her şey kapalı: %s %s", (yontem, yol) => expect(istek({ yontem, yol })).toBe(false));

  it("Tailscale kimliği yoksa (herkese açık yayın dahil), başka siteden ya da başka adresten kapalı", () => {
    expect(istek({ tailscaleKullanici: null })).toBe(false);
    expect(istek({ tailscaleKullanici: " " })).toBe(false);
    expect(istek({ secFetchSite: "cross-site" })).toBe(false);
    expect(istek({ origin: "https://kotu.example" })).toBe(false);
    expect(istek({ origin: "https://baska.tail0abc12.ts.net:10443" })).toBe(false);
    expect(istek({ origin: "null" })).toBe(false);
    for (const host of [null, "example.com", "ts.net", "kotu.example.ts.net.evil.com", "192.168.1.9:3000"]) expect(istek({ host, origin: null })).toBe(false);
    expect(istek({ origin: null, secFetchSite: "none" })).toBe(true);
  });

  it("yerel kural değişmedi: Tailscale adresi yerel sayılmaz", () => {
    expect(yerelIstekMi({ host: HOST, origin: null, secFetchSite: null })).toBe(false);
    expect(yerelIstekMi({ host: "127.0.0.1:3000", origin: null, secFetchSite: null })).toBe(true);
  });
});
