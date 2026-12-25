import { cn } from "@/lib/utils";

/** Pazaryeri listesi yenilenirken arama satırının altında akan ince çizgi (yer her zaman ayrılı). */
export function HavuzTazelemeCubugu({ acik }: { acik: boolean }) {
  return (
    <div
      role="status"
      aria-label={acik ? "Liste yenileniyor" : undefined}
      className={cn(
        "-my-2 h-0.5 shrink-0 overflow-hidden rounded-full bg-white/[0.06] transition-opacity duration-300",
        acik ? "opacity-100" : "opacity-0"
      )}
    >
      {acik && (
        <div
          className="h-full w-1/3 rounded-full bg-primary motion-reduce:w-full motion-reduce:!animate-none"
          style={{ animation: "indeterminate-bar 1.4s ease-in-out infinite" }}
        />
      )}
    </div>
  );
}
