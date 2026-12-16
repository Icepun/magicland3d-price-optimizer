import type { QueryClient } from "@tanstack/react-query";

type Sinyaller = {
  ag: EventTarget;
  gizli: () => boolean;
  gorunurluk: (fn: () => void) => () => void;
  onUyanis?: (fn: (hazir: boolean) => void) => () => void;
};

/** Ağ dönüşü ile pencere görünürlüğünü birleştirir. Yazma ve cihaz komutlarına dokunmaz. */
export function uyanisiIzle(client: QueryClient, { ag, gizli, gorunurluk, onUyanis }: Sinyaller) {
  let bekle = false;
  let bekleyen: "uyanis" | "ag" | undefined;
  let zamanlayici: ReturnType<typeof setTimeout> | undefined;
  const tazele = () => {
    if (!bekleyen || bekle || gizli()) return;
    const tam = bekleyen === "uyanis";
    bekleyen = undefined;
    // Odak değişimi aynı sorguyu başlattıysa onu iptal edip ikinci istek gönderme.
    void client.invalidateQueries(tam ? {} : {
      type: "active",
      predicate: q => q.state.status === "error" || q.queryKey[0] === "printers",
    }, { cancelRefetch: false });
  };
  const kesildi = () => {
    clearTimeout(zamanlayici);
    if (bekleyen === "ag") bekleyen = undefined;
  };
  const baglandi = () => {
    if (bekle || bekleyen === "uyanis") return;
    kesildi();
    zamanlayici = setTimeout(() => {
      bekleyen = "ag";
      tazele();
    }, 500);
  };
  const birak = onUyanis?.(hazir => {
    kesildi();
    if (!hazir) {
      if (!bekle) void client.cancelQueries({ fetchStatus: "fetching" });
      bekle = true;
      bekleyen = undefined;
      return;
    }
    bekle = false;
    bekleyen = "uyanis";
    tazele();
  });
  const gorunurluguBirak = gorunurluk(tazele);
  ag.addEventListener("online", baglandi);
  ag.addEventListener("offline", kesildi);
  return () => {
    kesildi();
    birak?.();
    gorunurluguBirak();
    ag.removeEventListener("online", baglandi);
    ag.removeEventListener("offline", kesildi);
  };
}
