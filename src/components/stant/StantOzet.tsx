"use client";
/* eslint-disable @next/next/no-img-element */

import { useMemo, useState } from "react";
import { Eye, Package, Trash2 } from "lucide-react";
import { AnimatedNumber } from "@/components/ui/animated-number";
import { stantAdi, stantAdiParcala, stantGunu, stantOzeti, stantSatisKari, type StantIslemi, type StantSatisi } from "@/core/stant-satis";
import { formatNumber, formatPercent } from "@/lib/format";
import { thumbUrl } from "@/lib/image";
import { cn } from "@/lib/utils";
import { OdemeSecici } from "./OdemeSecici";
import { KART_ZEMIN, lira, type StantUrunu } from "./ortak";

const GUN = new Intl.DateTimeFormat("tr-TR", { timeZone: "UTC", weekday: "short", day: "numeric", month: "long" });
const SAAT = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", hour: "2-digit", minute: "2-digit" });
const gunAdi = (g: string) => GUN.format(new Date(`${g}T00:00:00Z`));
const ILK_SATIS = 15;

function Kutu({ baslik, children, alt }: { baslik: string; children: React.ReactNode; alt?: React.ReactNode }) {
  return (
    <div className={cn(KART_ZEMIN, "min-w-0 p-4 sm:p-5")}>
      <p className="text-xs font-medium text-muted-foreground sm:text-sm">{baslik}</p>
      <div className="mt-1.5 truncate text-2xl font-extrabold tracking-tight tabular-nums sm:text-4xl">{children}</div>
      {alt && <p className="mt-1 truncate text-xs text-muted-foreground">{alt}</p>}
    </div>
  );
}

/** Uzun ad kesilse de boy/renk seçeneği görünür kalır. */
function UrunAdi({ ham, className }: { ham: string; className?: string }) {
  const { ad, secenek } = stantAdiParcala(ham);
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5 text-sm", className)}>
      {secenek && <b className="shrink-0 rounded-md bg-white/90 px-1.5 text-xs leading-5 text-[#131720]">{secenek}</b>}
      <span className="truncate">{ad}</span>
    </span>
  );
}

/** Kâr rakamı: göz kapalıyken görünmez. */
function Gizli({ acik, onAc, children }: { acik: boolean; onAc: () => void; children: React.ReactNode }) {
  if (acik) return <span className="animate-in fade-in duration-300">{children}</span>;
  return (
    <button type="button" onClick={onAc} aria-label="Kârı göster" className="inline-flex items-center gap-2 text-muted-foreground transition hover:text-foreground">
      <span className="tracking-widest">•••</span>
      <Eye className="size-5" />
    </button>
  );
}

export function StantOzet({
  satislar,
  urunler,
  karAcik,
  onKarAc,
  isle,
}: {
  satislar: readonly StantSatisi[];
  urunler: ReadonlyMap<string, StantUrunu>;
  karAcik: boolean;
  onKarAc: () => void;
  isle: (...i: StantIslemi[]) => void;
}) {
  const [gun, setGun] = useState<string | null>(null);
  const [hepsi, setHepsi] = useState(false);
  const gunler = useMemo(() => [...new Set(satislar.map((s) => stantGunu(s.satisAniMs)))].sort().reverse(), [satislar]);
  const secili = gun && gunler.includes(gun) ? gun : null;
  const gorunen = useMemo(
    () => (secili ? satislar.filter((s) => stantGunu(s.satisAniMs) === secili) : satislar),
    [satislar, secili]
  );
  const ozet = useMemo(() => stantOzeti(gorunen), [gorunen]);
  const kalanAdet = useMemo(() => [...urunler.values()].reduce((t, u) => t + u.kalan, 0), [urunler]);
  const nakitOrani = ozet.ciro > 0 ? ozet.nakitCiro / ozet.ciro : 0;
  const enCok = ozet.urunler[0]?.adet ?? 1;

  return (
    <div className="grid grid-cols-1 gap-4 pb-10 sm:gap-5">
      {gunler.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-1" role="group" aria-label="Gün">
          {[null, ...gunler].map((g) => (
            <button
              key={g ?? "hepsi"}
              type="button"
              aria-pressed={secili === g}
              onClick={() => setGun(g)}
              className={cn(
                "h-10 shrink-0 touch-manipulation rounded-full px-4 text-sm font-semibold transition active:scale-95",
                secili === g ? "bg-[#7A7EFF] text-white" : "bg-white/[0.05] text-muted-foreground hover:text-foreground"
              )}
            >
              {g ? gunAdi(g) : "Tümü"}
            </button>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:gap-5">
        <Kutu baslik="Ciro" alt={`${formatNumber(ozet.adet)} ürün satıldı`}>
          <AnimatedNumber value={ozet.ciro} format={(n) => lira(Math.round(n))} />
        </Kutu>
        <Kutu
          baslik="Kâr"
          alt={karAcik && ozet.karOrani != null ? `Kâr oranı ${formatPercent(ozet.karOrani, 0)}` : "Ürün maliyeti düşülmüş"}
        >
          <Gizli acik={karAcik} onAc={onKarAc}>
            <span className={ozet.kar == null ? "text-muted-foreground" : ozet.kar >= 0 ? "text-emerald-400" : "text-rose-400"}>
              {ozet.kar == null ? "—" : <AnimatedNumber value={ozet.kar} format={(n) => lira(Math.round(n))} />}
            </span>
          </Gizli>
        </Kutu>
        <div className={cn(KART_ZEMIN, "col-span-2 grid grid-cols-1 gap-3 p-4 sm:p-5")}>
          <div className="flex items-end justify-between gap-3 text-sm">
            <span><span className="block text-xs text-muted-foreground">Nakit</span><b className="text-lg tabular-nums">{lira(ozet.nakitCiro)}</b></span>
            <span className="text-center"><span className="block text-xs text-muted-foreground">Stantta kalan</span><b className="text-lg tabular-nums">{formatNumber(kalanAdet)} adet</b></span>
            <span className="text-right"><span className="block text-xs text-muted-foreground">Kart</span><b className="text-lg tabular-nums">{lira(ozet.kartCiro)}</b></span>
          </div>
          <div className="h-2.5 overflow-hidden rounded-full bg-[#4F8CFF]/80" style={ozet.ciro ? undefined : { background: "rgba(255,255,255,.07)" }}>
            <div className="h-full rounded-full bg-emerald-400 transition-[width] duration-700 motion-reduce:transition-none" style={{ width: `${nakitOrani * 100}%` }} />
          </div>
        </div>
      </div>

      {karAcik && ozet.maliyetsizAdet > 0 && (
        <p className="animate-in px-1 text-xs text-muted-foreground fade-in">{ozet.maliyetsizAdet} satışın maliyeti girilmemiş, kâra katılmadı.</p>
      )}

      {ozet.adet === 0 ? (
        <div className={cn(KART_ZEMIN, "grid place-items-center gap-2 px-6 py-14 text-center")}>
          <Package className="size-10 text-muted-foreground/40" />
          <p className="font-semibold">Henüz satış yok</p>
          <p className="text-sm text-muted-foreground">Bir ürünü sattıkça burada birikecek.</p>
        </div>
      ) : (
        <>
          <section className={cn(KART_ZEMIN, "p-4 sm:p-5")}>
            <h2 className="mb-3 text-base font-bold">Hangi üründen ne kadar sattık</h2>
            <ul className="grid grid-cols-1 gap-4">
              {ozet.urunler.map((u, i) => {
                const urun = urunler.get(u.kalemId);
                const foto = thumbUrl(urun?.kalem.imageUrl, 128);
                return (
                  <li key={u.kalemId} className="flex animate-in items-center gap-3 fade-in slide-in-from-bottom-2 fill-mode-backwards duration-300 motion-reduce:animate-none" style={{ animationDelay: `${Math.min(i, 12) * 35}ms` }}>
                    {foto ? <img src={foto} alt="" loading="lazy" className="size-12 shrink-0 rounded-xl object-cover" /> : <span className="grid size-12 shrink-0 place-items-center rounded-xl bg-white/[0.05]"><Package className="size-5 text-muted-foreground/50" /></span>}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-3">
                        <UrunAdi ham={urun?.kalem.ad ?? u.ad} className="font-medium" />
                        <span className="shrink-0 text-sm font-bold tabular-nums">{lira(u.ciro)}</span>
                      </div>
                      <div className="my-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                        <div className="h-full rounded-full bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF] transition-[width] duration-700 motion-reduce:transition-none" style={{ width: `${(u.adet / enCok) * 100}%` }} />
                      </div>
                      <div className="flex justify-between gap-3 text-xs tabular-nums text-muted-foreground">
                        <span><b className="text-foreground">{formatNumber(u.adet)}</b> satıldı{urun && ` · ${urun.kalan ? `${formatNumber(urun.kalan)} kaldı` : "bitti"}`}</span>
                        {karAcik && <span className={cn("animate-in fade-in", u.kar == null ? "" : u.kar >= 0 ? "text-emerald-400" : "text-rose-400")}>{u.kar == null ? "maliyet yok" : `${lira(Math.round(u.kar))} kâr · ${formatPercent(u.ciro ? u.kar / u.ciro : 0, 0)}`}</span>}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className={cn(KART_ZEMIN, "p-4 sm:p-5")}>
            <h2 className="mb-1 text-base font-bold">Son satışlar</h2>
            <ul className="divide-y divide-white/[0.06]">
              {gorunen.slice(0, hepsi ? undefined : ILK_SATIS).map((s) => (
                <SatisSatiri key={s.id} satis={s} gunGoster={!secili && gunler.length > 1} karAcik={karAcik} isle={isle} />
              ))}
            </ul>
            {gorunen.length > ILK_SATIS && (
              <button type="button" onClick={() => setHepsi((v) => !v)} className="mt-3 h-11 w-full rounded-xl bg-white/[0.05] text-sm font-semibold text-muted-foreground transition hover:text-foreground active:scale-[0.99]">
                {hepsi ? "Daha az göster" : `Tümünü göster (${gorunen.length})`}
              </button>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function SatisSatiri({ satis: s, gunGoster, karAcik, isle }: { satis: StantSatisi; gunGoster: boolean; karAcik: boolean; isle: (...i: StantIslemi[]) => void }) {
  const [taslak, setTaslak] = useState<string | null>(null);
  const kar = stantSatisKari(s);
  const fiyatYaz = () => {
    const metin = taslak?.trim() ?? "";
    setTaslak(null);
    if (!/^\d+([.,]\d{1,2})?$/.test(metin)) return;
    const birimFiyat = Number(metin.replace(",", "."));
    if (birimFiyat !== s.birimFiyat) isle({ tur: "duzenle", id: s.id, birimFiyat });
  };
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
      <div className="min-w-0 flex-1 basis-40">
        <UrunAdi ham={s.ad} />
        <p className="text-xs tabular-nums text-muted-foreground">
          {gunGoster && `${gunAdi(stantGunu(s.satisAniMs))} · `}{SAAT.format(s.satisAniMs)}
          {karAcik && kar != null && <span className={kar >= 0 ? "text-emerald-400" : "text-rose-400"}> · {lira(Math.round(kar))} kâr</span>}
        </p>
      </div>
      <div className="flex w-full items-center justify-between gap-2 sm:w-auto">
        <OdemeSecici kucuk deger={s.odeme} onSec={(odeme) => isle({ tur: "duzenle", id: s.id, odeme })} />
        <span className="flex items-center gap-1">
          <input
            value={taslak ?? lira(s.birimFiyat)}
            onFocus={(e) => {
              setTaslak(String(s.birimFiyat).replace(".", ","));
              requestAnimationFrame(() => e.target.select());
            }}
            onChange={(e) => setTaslak(e.target.value)}
            onBlur={fiyatYaz}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setTaslak(null);
            }}
            inputMode="decimal"
            aria-label="Satış fiyatı"
            title="Fiyatı değiştir"
            className="h-9 w-24 rounded-lg border border-transparent bg-transparent text-right text-sm font-bold tabular-nums outline-none transition hover:border-white/10 focus:border-[#7A7EFF]/60 focus:bg-white/[0.04]"
          />
          <button
            type="button"
            onClick={() => window.confirm(`"${stantAdi(s.ad)}" satışı silinsin mi? Stok geri eklenir.`) && isle({ tur: "sil", id: s.id })}
            aria-label="Satışı sil"
            className="grid size-9 place-items-center rounded-lg text-muted-foreground transition hover:bg-rose-400/10 hover:text-rose-300 active:scale-90"
          >
            <Trash2 className="size-4" />
          </button>
        </span>
      </div>
    </li>
  );
}
