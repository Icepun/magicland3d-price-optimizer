import os from "node:os";

/**
 * VPN açık mı? Tam tünel kuran VPN'ler (WireGuard türü) tek adreslik (/32) bir ağ arayüzü ekler ve ev
 * ağına giden trafiği de keser: bütün yazıcılar birden kaybolur (28 Ara 2026'da yaşandı). Tailscale
 * (100.64.0.0/10) hariç: o yalnız kendi adreslerini tünelden geçirir, yazıcılara dokunmaz.
 */
export function vpnAcikMi(arayuzler: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): boolean {
  return Object.values(arayuzler).some((liste) => (liste ?? []).some((a) => {
    if (a.internal || a.family !== "IPv4" || a.netmask !== "255.255.255.255") return false;
    const [b1, b2] = a.address.split(".").map(Number);
    return !(b1 === 100 && b2 >= 64 && b2 <= 127) && b1 !== 169;
  }));
}
