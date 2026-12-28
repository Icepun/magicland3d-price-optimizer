import type os from "node:os";
import { describe, expect, it } from "vitest";
import { vpnAcikMi } from "./vpn-durumu";

const ag = (address: string, netmask: string, ek: Partial<os.NetworkInterfaceInfo> = {}) =>
  ({ address, netmask, family: "IPv4", mac: "", internal: false, cidr: null, ...ek }) as os.NetworkInterfaceInfo;

describe("VPN algılama", () => {
  const ev = { "Wi-Fi": [ag("192.168.1.250", "255.255.255.0")], lo: [ag("127.0.0.1", "255.0.0.0", { internal: true })] };
  it("tam tünel VPN'i tanır; ev ağı ve Tailscale VPN sayılmaz", () => {
    expect(vpnAcikMi(ev)).toBe(false);
    expect(vpnAcikMi({ ...ev, Tailscale: [ag("100.93.12.4", "255.255.255.255")] })).toBe(false);
    expect(vpnAcikMi({ ...ev, "Kisisel-VPN": [ag("10.8.0.3", "255.255.255.255")] })).toBe(true);
  });
});
