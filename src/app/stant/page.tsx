import type { Metadata, Viewport } from "next";
import { StantSayfasi } from "@/components/stant/StantSayfasi";

export const metadata: Metadata = {
  title: "Stant · Magicland 3D Hub",
  // Telefonda "Ana Ekrana Ekle" → uygulama gibi tam ekran.
  appleWebApp: { capable: true, title: "Stant", statusBarStyle: "black-translucent" },
  icons: { apple: "/logo.png" },
};

export const viewport: Viewport = { colorScheme: "dark", themeColor: "#080C14", viewportFit: "cover" };

export default function StantPage() {
  return <StantSayfasi />;
}
