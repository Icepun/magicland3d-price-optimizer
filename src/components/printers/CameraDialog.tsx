"use client";

import { useCallback, useEffect, useState } from "react";
import { usePageHidden } from "@/lib/client-state";
import { Camera, Loader2, Maximize2, Minimize2, RotateCw, WifiOff, X } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * CANLI KAMERA PENCERESİ.
 *
 * Görüntü MJPEG olarak geliyor ve doğrudan `<img>` içinde oynuyor — video kod çözücü, ek
 * kütüphane ya da yeniden bağlanma döngüsü yok. Pencere kapanınca `<img>` DOM'dan çıkıyor,
 * tarayıcı bağlantıyı düşürüyor ve sunucu da yazıcıyla olan bağlantıyı bırakıyor.
 *
 * ⚠️ `key` ile zorla yeniden kurulum: aynı adrese ikinci kez `src` vermek Chromium'da bazen
 * eski (donmuş) akışı geri getiriyor. Her açılışta taze bir istek gitmeli.
 */
type CameraProps = { printerId: string; printerName: string; onClose: () => void };

export function CameraDialog(props: CameraProps) {
  const gizli = usePageHidden();
  const [buyuk, setBuyuk] = useState(false);
  // Tepside, kilit ekranında ve başka sekmede masaüstü izleyicisini tamamen bırak.
  // Telefon izliyorsa ortak kaynak onun için çalışmaya devam eder.
  if (gizli) return null;
  return <KameraOturumu key={props.printerId} {...props} buyuk={buyuk} setBuyuk={setBuyuk} />;
}

function KameraOturumu({
  printerId, printerName, onClose, buyuk, setBuyuk,
}: CameraProps & { buyuk: boolean; setBuyuk: React.Dispatch<React.SetStateAction<boolean>> }) {
  const [durum, setDurum] = useState<"yukleniyor" | "canli" | "hata">("yukleniyor");
  // Her açılışta (ve her "Tekrar dene"de) benzersiz adres — tarayıcı donmuş akışı geri getirmesin.
  const [anahtar, setAnahtar] = useState(() => Date.now());
  const bagla = useCallback((img: HTMLImageElement | null) => {
    if (!img) return;
    img.src = `/api/printers/${printerId}/camera?t=${anahtar}`;
    // DOM'dan ayrılan görselin GC'yi beklerken akışı okumaya devam etmesini önle.
    return () => img.removeAttribute("src");
  }, [printerId, anahtar]);
  /** Açılış uzadı mı? (ipucu metni) */
  const [uzun, setUzun] = useState(false);

  /**
   * SÜRE SINIRI. Görüntü hiç gelmezse bekleme ekranı eskiden SONSUZA DEK dönüyordu
   * ("tıklayınca kamera açılmıyor, yükleniyor ekranında kalıyor"). Bambu ilk kareyi ~2,5 sn'de,
   * U1 uyandırmadan sonra ~2 sn'de veriyor; 20 sn hâlâ görüntü yoksa bir şey yolunda değil.
   */
  useEffect(() => {
    if (durum !== "yukleniyor") return;
    const ipucu = setTimeout(() => setUzun(true), 6_000);
    const sinir = setTimeout(() => setDurum("hata"), 20_000);
    return () => {
      clearTimeout(ipucu);
      clearTimeout(sinir);
    };
  }, [durum, anahtar]);

  const tekrarDene = () => {
    setUzun(false);
    setDurum("yukleniyor");
    setAnahtar(Date.now());
  };

  // ESC ile kapatma dışında, büyütmeyi de klavyeden yapabilelim.
  useEffect(() => {
    const tus = (e: KeyboardEvent) => {
      if (e.key === "f" || e.key === "F") setBuyuk((b) => !b);
    };
    window.addEventListener("keydown", tus);
    return () => window.removeEventListener("keydown", tus);
  }, [setBuyuk]);

  return (
    <Dialog open onOpenChange={(a) => { if (!a) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        className={cn(
          "gap-0 overflow-hidden border-0 bg-black p-0 transition-[max-width] duration-300",
          buyuk ? "max-w-[95vw]" : "max-w-2xl",
        )}
      >
        {/* Başlık şeridi görüntünün üstünde yüzüyor: kare mümkün olduğunca büyük kalsın. */}
        <div className="absolute inset-x-0 top-0 z-10 flex items-center gap-2 bg-gradient-to-b from-black/80 to-transparent px-4 py-3">
          <Camera className="h-4 w-4 text-white/80" />
          <span className="text-sm font-medium text-white">{printerName}</span>
          {durum === "canli" && (
            <span className="ml-1 flex items-center gap-1.5 rounded-full bg-red-500/20 px-2 py-0.5 text-[10px] font-semibold text-red-300">
              <span className="h-1.5 w-1.5 rounded-full bg-red-400 motion-safe:animate-pulse" />
              CANLI
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              onClick={() => setBuyuk((b) => !b)}
              className="h-8 w-8 text-white/80 hover:bg-white/10 hover:text-white"
              title={buyuk ? "Küçült (F)" : "Büyüt (F)"}
            >
              {buyuk ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </Button>
            <Button
              size="icon"
              variant="ghost"
              onClick={onClose}
              className="h-8 w-8 text-white/80 hover:bg-white/10 hover:text-white"
              title="Kapat (Esc)"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className={cn("relative w-full bg-black transition-[aspect-ratio] duration-300", buyuk ? "aspect-video" : "aspect-[4/3]")}>
          {/* Görüntü gelene kadar ölü ekran yok. */}
          {durum === "yukleniyor" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 animate-in fade-in duration-300">
              <Loader2 className="h-7 w-7 animate-spin text-white/60" />
              <p className="text-sm text-white/60 transition-opacity duration-300">
                {uzun ? "Görüntü bekleniyor…" : "Kamera açılıyor…"}
              </p>
            </div>
          )}

          {durum === "hata" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center animate-in fade-in zoom-in-95 duration-300">
              <WifiOff className="h-8 w-8 text-white/30" />
              <p className="text-sm font-medium text-white/80">Görüntü alınamadı</p>
              <p className="max-w-sm text-xs text-white/50">
                Kamera başka bir uygulamada açık olabilir.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={tekrarDene}
                className="mt-1 h-8 gap-1.5 border-white/20 bg-white/5 text-white/80 transition-transform hover:bg-white/10 hover:text-white active:scale-95"
              >
                <RotateCw className="h-3.5 w-3.5" />
                Tekrar dene
              </Button>
            </div>
          )}

          {durum !== "hata" && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={anahtar}
              ref={bagla}
              alt=""
              onLoad={() => setDurum("canli")}
              onError={() => setDurum("hata")}
              className={cn(
                "h-full w-full object-contain transition-opacity duration-500",
                durum === "canli" ? "opacity-100" : "opacity-0",
              )}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
