"use client";

import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatCurrency } from "@/lib/utils";
import { KATEGORI_RENKLERI } from "@/lib/expense-admin-shared";
import { uretilecekler } from "@/lib/recurring-expense";
import { KdvEtiketi, KdvSecici } from "./expense-ui";

/**
 * Gider Ödemeleri sayfasının yönetim ekranları: kategoriler ve tekrarlayan sabit giderler.
 * Saf sunum; veri türetmesi yok.
 */

const ALAN =
  "flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm outline-none " +
  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

const AY_ADLARI = [
  "Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran",
  "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık",
];

/** "2026-08" → "Ağustos 2026". */
function ayEtiketi(periodKey: string): string {
  const [yil, ay] = periodKey.split("-");
  return `${AY_ADLARI[Number(ay) - 1] ?? ay} ${yil}`;
}

/** Bulunulan ayın 1'i, `<input type="date">` biçiminde (Türkiye takvimi). */
function ayBasiInput(nowMs: number): string {
  const d = new Date(nowMs + 3 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

export interface KategoriKaydi {
  id: string;
  name: string;
  color: string | null;
  sortOrder: number;
}

/**
 * Kategorileri kullanıcı belirler; grafik rengi de burada seçilir.
 *
 * Kategori kaldırmak GEÇMİŞ HARCAMAYI SİLMEZ — gider kayıtlarındaki kategori metni yerinde
 * kalır. Aksi hâlde "geçen yıl reklama ne verdim" sorusu cevapsız kalırdı.
 */
export function KategoriYonetimi({
  kategoriler,
  pending,
  onEkle,
  onSil,
}: {
  kategoriler: KategoriKaydi[];
  pending: boolean;
  onEkle: (name: string, color: string) => Promise<unknown> | void;
  onSil: (id: string) => void;
}) {
  const [ad, setAd] = useState("");
  const [renk, setRenk] = useState(KATEGORI_RENKLERI[0]);
  const temiz = ad.trim();

  return (
    <div className="space-y-4">
      <div className="flex items-end gap-2">
        <div className="flex-1 min-w-0">
          <label className="text-[11px] text-muted-foreground">Kategori adı</label>
          <input
            value={ad}
            maxLength={60}
            placeholder="Örn. Kira"
            onChange={(e) => setAd(e.target.value)}
            className={ALAN}
          />
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {KATEGORI_RENKLERI.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRenk(r)}
              aria-label="Renk seç"
              className={cn(
                "h-7 w-7 rounded-full border-2 transition-transform active:scale-90",
                renk === r ? "border-foreground scale-110" : "border-transparent"
              )}
              style={{ background: r }}
            />
          ))}
        </div>
        <Button
          size="sm"
          className="h-9 shrink-0"
          disabled={!temiz || pending}
          onClick={() => {
            // Yalnız BAŞARIDA temizlenir: hata olursa yazılan kaybolmasın.
            void Promise.resolve(onEkle(temiz, renk)).then(() => setAd(""), () => {});
          }}
        >
          Ekle
        </Button>
      </div>

      {kategoriler.length === 0 ? (
        <p className="text-sm text-muted-foreground py-4 text-center">
          Henüz kategori yok. Ekledikçe grafik renklenir.
        </p>
      ) : (
        <div className="space-y-1.5 max-h-[320px] overflow-y-auto">
          {kategoriler.map((k) => (
            <div key={k.id} className="flex items-center gap-2 rounded-lg border p-2">
              <span
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ background: k.color ?? KATEGORI_RENKLERI[0] }}
                aria-hidden
              />
              <span className="text-sm flex-1 truncate">{k.name}</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-rose-300 hover:bg-rose-500/10 hover:text-rose-200"
                disabled={pending}
                onClick={() => {
                  if (window.confirm(`"${k.name}" kategorisi kaldırılsın mı?`)) onSil(k.id);
                }}
              >
                Kaldır
              </Button>
            </div>
          ))}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Kategoriyi kaldırmak geçmiş ödemeleri silmez.
      </p>
    </div>
  );
}

export interface TekrarKaydi {
  id: string;
  name: string;
  category: string | null;
  amount: number;
  dayOfMonth: number;
  isActive: boolean;
  /** Üretilen kayıtların KDV oranı (%) — boş = KDV indirilmez. */
  vatRate?: number | null;
}

/**
 * Her ay tekrarlayan sabit giderler.
 *
 * ⚠️ Buraya eklenen kayıt, ödeme günü gelince gider listesine KENDİLİĞİNDEN düşer ve o ayın
 * net kârından iner. Günü gelmemiş ay yazılmaz; aynı ay iki kez yazılmaz.
 */
export function SabitGiderYonetimi({
  kayitlar,
  kategoriler,
  varOlanDonemler,
  bugun,
  pending,
  onEkle,
  onSil,
}: {
  kayitlar: TekrarKaydi[];
  kategoriler: KategoriKaydi[];
  /** Girilmiş giderlerin "ad → dönemler" haritası — çakışma uyarısı buradan çıkar. */
  varOlanDonemler: Map<string, Set<string>>;
  /** "Bugün" dışarıdan gelir: render saf kalsın (React Compiler `Date.now()`e izin vermiyor). */
  bugun: number;
  pending: boolean;
  onEkle: (v: {
    requestId: string;
    name: string;
    category: string | null;
    amount: number;
    dayOfMonth: number;
    startsAt: string;
    vatRate: number | null;
  }) => Promise<unknown> | void;
  onSil: (id: string) => void;
}) {
  const [ad, setAd] = useState("");
  const [tutar, setTutar] = useState("");
  const [gun, setGun] = useState("1");
  const [kategori, setKategori] = useState("");
  const [baslangic, setBaslangic] = useState(() => ayBasiInput(bugun));
  const [kdv, setKdv] = useState<number | null>(null);
  const istek = useRef<string | null>(null);
  const tutarSayi = Number(tutar);
  const gecerli = ad.trim().length > 0 && Number.isFinite(tutarSayi) && tutarSayi >= 0.005
    && Number.isInteger(Number(gun)) && Number(gun) >= 1 && Number(gun) <= 31 && !!baslangic;

  /**
   * ÖNİZLEME — kaydetmeden önce "hangi aylar açılacak" sorusunun cevabı.
   *
   * Geçmiş bir başlangıç seçmek, o ayların net kârını geriye dönük değiştirir. Üstelik o
   * ayı ELLE girmiş olabilirsin: mükerrer koruması yalnız aynı kuralın aynı ayını engelliyor,
   * elle girilmiş kaydı tanımıyor. Bu yüzden çakışma ihtimali olan aylar ayrıca uyarılıyor.
   */
  const onizleme = useMemo(() => {
    const baslangicMs = Date.parse(`${baslangic}T00:00:00+03:00`);
    if (!gecerli || !Number.isFinite(baslangicMs)) return null;
    const donemler = uretilecekler(
      {
        id: "onizleme",
        name: ad.trim(),
        category: kategori || null,
        amountKurus: Math.round(tutarSayi * 100),
        dayOfMonth: Math.min(31, Math.max(1, Number(gun) || 1)),
        startsAtMs: baslangicMs,
        endsAtMs: null,
        isActive: true,
        note: null,
      },
      [],
      bugun
    );
    const eldekiler = varOlanDonemler.get(ad.trim().toLocaleLowerCase("tr-TR")) ?? new Set<string>();
    return {
      donemler,
      toplam: donemler.length * tutarSayi,
      cakisanlar: donemler.filter((d) => eldekiler.has(d.periodKey)).map((d) => d.periodKey),
    };
  }, [ad, tutarSayi, gun, kategori, baslangic, gecerli, bugun, varOlanDonemler]);

  return (
    <div className="space-y-4">
      <fieldset disabled={pending} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className="text-[11px] text-muted-foreground">Gider adı</label>
          <input
            value={ad}
            maxLength={120}
            placeholder="Örn. Muhasebe"
            onChange={(e) => setAd(e.target.value)}
            className={ALAN}
          />
        </div>
        <div>
          <label className="text-[11px] text-muted-foreground">Tutar (TL)</label>
          <input
            value={tutar}
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            placeholder="0,00"
            onChange={(e) => setTutar(e.target.value)}
            className={ALAN}
          />
        </div>
        <div>
          <label className="text-[11px] text-muted-foreground">Ayın kaçında</label>
          <input
            value={gun}
            type="number"
            min="1"
            max="31"
            onChange={(e) => setGun(e.target.value)}
            className={ALAN}
          />
        </div>
        <div>
          <label className="text-[11px] text-muted-foreground">Kategori</label>
          <select
            value={kategori}
            onChange={(e) => setKategori(e.target.value)}
            className={ALAN}
          >
            <option value="">Kategorisiz</option>
            {kategoriler.map((k) => (
              <option key={k.id} value={k.name}>
                {k.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="text-[11px] text-muted-foreground">Ne zamandan beri</label>
          <input
            value={baslangic}
            type="date"
            onChange={(e) => setBaslangic(e.target.value)}
            className={ALAN}
          />
        </div>
        <div className="sm:col-span-2">
          <label className="text-[11px] text-muted-foreground">KDV (tutara dahil)</label>
          <div className="mt-1">
            <KdvSecici value={kdv} onChange={setKdv} />
          </div>
        </div>
      </fieldset>

      {/* Kaydetmeden önce ne olacağını göster: geçmiş bir tarih seçmek o ayların
          net kârını geriye dönük değiştirir. */}
      {onizleme && (
        <div
          className={cn(
            "rounded-lg border p-2.5 text-xs space-y-1",
            onizleme.cakisanlar.length > 0
              ? "border-[#7A7EFF]/40 bg-[#7A7EFF]/[0.06]"
              : "border-border bg-muted/30"
          )}
        >
          {onizleme.donemler.length === 0 ? (
            <p className="text-muted-foreground">
              Şimdilik kayıt açılmayacak; ilk ödeme günü gelince eklenecek.
            </p>
          ) : (
            <p>
              <b className="tabular-nums">{onizleme.donemler.length}</b> ay için kayıt açılacak
              {" — toplam "}
              <b className="tabular-nums">{formatCurrency(onizleme.toplam)}</b>
              <span className="text-muted-foreground">
                {" ("}
                {onizleme.donemler.map((d) => ayEtiketi(d.periodKey)).join(", ")}
                {")"}
              </span>
            </p>
          )}
          {onizleme.cakisanlar.length > 0 && (
            <p className="text-[#C9D2F2]">
              {onizleme.cakisanlar.map(ayEtiketi).join(", ")} için aynı adla girilmiş ödeme
              zaten var — bu aylar iki kez sayılır.
            </p>
          )}
        </div>
      )}

      <Button
        size="sm"
        className="w-full"
        disabled={!gecerli || pending}
        onClick={() => {
          if (!gecerli || pending) return;
          istek.current ??= Array.from(crypto.getRandomValues(new Uint32Array(4)), n =>
            n.toString(16).padStart(8, "0")
          ).join("");
          void Promise.resolve(
            onEkle({
              requestId: istek.current,
              name: ad.trim(),
              category: kategori || null,
              amount: tutarSayi,
              dayOfMonth: Math.min(31, Math.max(1, Number(gun) || 1)),
              startsAt: `${baslangic}T00:00:00+03:00`,
              vatRate: kdv,
            })
          ).then(
            () => {
              istek.current = null;
              setAd("");
              setTutar("");
            },
            () => {}
          );
        }}
      >
        Sabit gider ekle
      </Button>

      {kayitlar.length === 0 ? (
        <p className="text-sm text-muted-foreground py-4 text-center">
          Henüz sabit gider yok. Eklediğinde her ay kendiliğinden listene düşer.
        </p>
      ) : (
        <div className="space-y-1.5 max-h-[280px] overflow-y-auto">
          {kayitlar.map((r) => (
            <div key={r.id} className="flex items-center gap-2 rounded-lg border p-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <p className="text-sm font-medium truncate">{r.name}</p>
                  <KdvEtiketi oran={r.vatRate} />
                </div>
                <p className="text-[11px] text-muted-foreground tabular-nums">
                  {`Her ayın ${r.dayOfMonth}. günü · ${formatCurrency(r.amount)}`}
                  {r.category ? ` · ${r.category}` : ""}
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-rose-300 hover:bg-rose-500/10 hover:text-rose-200 shrink-0"
                disabled={pending}
                onClick={() => {
                  if (window.confirm(`"${r.name}" sabit gideri kaldırılsın mı? Daha önce açılan kayıtlar listede kalır.`)) onSil(r.id);
                }}
              >
                Kaldır
              </Button>
            </div>
          ))}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Ödeme günü gelince listene otomatik eklenir. Kaldırmak geçmiş ödemeleri silmez.
      </p>
    </div>
  );
}
