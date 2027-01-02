"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Plus, Pencil, Trash2, Receipt } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useForm, Controller, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { giderFormu as Schema } from "@/lib/satis-gider-kurali";
import { giderKurallariTarihli, siradakiHizmetBedeli } from "@/core/hizmet-bedeli";
import { fetchJson } from "@/lib/fetch-json";
import { clearPricingQueryCache } from "@/lib/pricing-query-cache";

interface ExpenseRule {
  id: string;
  name: string;
  platform: string | null;
  type: string;
  value: number;
  categoryName: string | null;
  minPrice: number;
  maxPrice: number;
  priority: number;
  isActive: boolean;
}

type FormData = z.infer<typeof Schema>;

const TYPE_LABELS: Record<string, string> = {
  fixed: "Sipariş başına (TL)",
  percentage: "Yüzdesel (%)",
  per_order: "Sipariş başına (TL)",
};

const zamTarihi = new Intl.DateTimeFormat("tr-TR", { day: "numeric", month: "long", timeZone: "Europe/Istanbul" });
const zamTutari = new Intl.NumberFormat("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Trendyol'un duyurduğu hizmet bedeli değişikliği — kural elle değiştirilmesin diye gösterilir. */
function zamNotu(rule: ExpenseRule, simdi: Date): string | null {
  const sonraki = siradakiHizmetBedeli(rule, simdi);
  return sonraki
    ? `${zamTarihi.format(sonraki.baslangic)} itibarıyla ${zamTutari.format(sonraki.tutar)} TL olacak. Kendiliğinden geçer, değiştirme.`
    : null;
}

const PLATFORM_BADGE: Record<string, { label: string; cls: string }> = {
  trendyol: { label: "Trendyol", cls: "bg-orange-500/10 text-orange-500 border-orange-500/20" },
  shopify: { label: "Shopify", cls: "bg-emerald-500/10 text-emerald-500 border-emerald-500/20" },
  hepsiburada: { label: "Hepsiburada", cls: "bg-violet-500/10 text-violet-500 border-violet-500/20" },
  n11: { label: "n11", cls: "bg-fuchsia-500/10 text-fuchsia-400 border-fuchsia-500/20" },
};

function RuleForm({
  defaultValues,
  onSubmit,
  isPending,
}: {
  defaultValues?: Partial<FormData>;
  onSubmit: (d: FormData) => void;
  isPending: boolean;
}) {
  const form = useForm<FormData>({
    resolver: zodResolver(Schema),
    defaultValues: {
      platform: "all",
      type: "per_order",
      minPrice: 0,
      maxPrice: 999999,
      priority: 10,
      isActive: true,
      ...defaultValues,
    },
  });

  const expenseType = useWatch({ control: form.control, name: "type" });
  const isActive = useWatch({ control: form.control, name: "isActive" });
  const platform = useWatch({ control: form.control, name: "platform" });
  const hata = Object.values(form.formState.errors)[0]?.message;

  return (
    <form noValidate onSubmit={form.handleSubmit(onSubmit)} className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Gider Adı *</Label>
          <Input {...form.register("name")} placeholder="Platform Hizmet Bedeli" />
        </div>
        <div>
          <Label>Platform *</Label>
          <select
            value={platform}
            onChange={(e) => form.setValue("platform", e.target.value as "all" | "trendyol" | "shopify" | "hepsiburada" | "n11")}
            className="w-full h-9 rounded-md border bg-background px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="all">Tüm platformlar</option>
            <option value="trendyol">Sadece Trendyol</option>
            <option value="shopify">Sadece Shopify</option>
            <option value="hepsiburada">Sadece Hepsiburada</option>
            <option value="n11">Sadece n11</option>
          </select>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Tür *</Label>
          <Controller
            control={form.control}
            name="type"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger className="w-full">
                  <SelectValue>{TYPE_LABELS[expenseType]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="percentage">Yüzdesel (%)</SelectItem>
                  <SelectItem value="per_order">Sipariş başına (TL)</SelectItem>
                </SelectContent>
              </Select>
            )}
          />
        </div>
        <div>
          <Label>
            Değer ({expenseType === "percentage" ? "%" : "TL"}) *
          </Label>
          <Input type="number" step="0.01" {...form.register("value", { valueAsNumber: true })} />
        </div>
      </div>
      <div>
        <Label>Kategori (boş = tüm kategoriler)</Label>
        <Input {...form.register("categoryName")} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Min. Fiyat (TL)</Label>
          <Input type="number" step="0.01" {...form.register("minPrice", { valueAsNumber: true })} />
        </div>
        <div>
          <Label>Max. Fiyat (TL)</Label>
          <Input type="number" step="0.01" {...form.register("maxPrice", { valueAsNumber: true })} />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Öncelik</Label>
          <Input type="number" {...form.register("priority", { valueAsNumber: true })} />
        </div>
        <div className="flex items-center gap-2 pt-5">
          <Switch
            checked={isActive}
            onCheckedChange={(v) => form.setValue("isActive", v)}
          />
          <Label>Aktif</Label>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {expenseType === "percentage"
          ? "Fiyat aralığı ürünün birim satış fiyatına uygulanır."
          : "Fiyat aralığı sipariş toplamına uygulanır. Gider sipariş başına bir kez alınır."}
      </p>
      {hata && <p role="alert" className="text-sm text-destructive">{hata}</p>}
      <DialogFooter>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Kaydediliyor..." : "Kaydet"}
        </Button>
      </DialogFooter>
    </form>
  );
}

export default function ExpenseRulesPage() {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ExpenseRule | null>(null);
  const [deleting, setDeleting] = useState<ExpenseRule | null>(null);
  const queryClient = useQueryClient();
  const [simdi] = useState(() => new Date());

  const { data: rules = [], isLoading, isError, refetch } = useQuery<ExpenseRule[]>({
    queryKey: ["expense-rules"],
    queryFn: () => fetchJson("/api/expense-rules"),
  });

  const createMutation = useMutation({
    mutationFn: (data: FormData) =>
      fetchJson("/api/expense-rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          platform: data.platform === "all" ? null : data.platform,
          value: data.type === "percentage" ? data.value / 100 : data.value,
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["expense-rules"] });
      clearPricingQueryCache(queryClient, { ayarlarDokunma: true });
      toast.success("Kural eklendi");
      setOpen(false);
    },
    onError: (err) => toast.error(err.message),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: FormData }) =>
      fetchJson(`/api/expense-rules/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          platform: data.platform === "all" ? null : data.platform,
          value: data.type === "percentage" ? data.value / 100 : data.value,
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["expense-rules"] });
      clearPricingQueryCache(queryClient, { ayarlarDokunma: true });
      toast.success("Güncellendi");
      setEditing(null);
    },
    onError: (err) => toast.error(err.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      fetchJson(`/api/expense-rules/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["expense-rules"] });
      clearPricingQueryCache(queryClient, { ayarlarDokunma: true });
      setDeleting(null);
      toast.success("Silindi");
    },
    onError: (err) => toast.error(err.message),
  });

  return (
    <div className="p-6 space-y-4 mx-auto w-full max-w-6xl">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold">Satış Gider Kuralları</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Sipariş hesaplarında otomatik uygulanan platform ve kampanya giderleri.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/expenses" className={buttonVariants({ variant: "outline", size: "sm" })}>
            Gider Ödemeleri
          </Link>
          <Button onClick={() => setOpen(true)} size="sm">
            <Plus className="h-4 w-4 mr-2" /> Kural Ekle
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="grid gap-3">
          {[1, 2, 3].map((i) => (
            <Card key={i}>
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between">
                  <Skeleton className="h-4 w-48" />
                  <Skeleton className="h-6 w-20" />
                </div>
              </CardHeader>
              <CardContent>
                <Skeleton className="h-4 w-3/4" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : isError ? (
        <EmptyState
          icon={Receipt}
          title="Satış gider kuralları yüklenemedi"
          description="Bağlantıyı kontrol edip tekrar deneyin."
          action={<Button onClick={() => void refetch()} size="sm">Tekrar dene</Button>}
        />
      ) : rules.length === 0 ? (
        <EmptyState
          icon={Receipt}
          title="Henüz satış gider kuralı yok"
          description="Komisyon ve kargo dışındaki platform bedeli, kampanya maliyeti vb. giderleri sipariş başına veya yüzdesel olarak tanımlayın."
          action={
            <Button onClick={() => setOpen(true)} size="sm">
              <Plus className="h-4 w-4 mr-2" /> İlk Kuralı Ekle
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3">
          {rules.map((rule, index) => (
            <Card
              key={rule.id}
              className={cn(
                "animate-in fade-in slide-in-from-bottom-2 duration-500",
                !rule.isActive && "opacity-50"
              )}
              style={{ animationDelay: `${Math.min(index, 6) * 40}ms`, animationFillMode: "both" }}
            >
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between">
                  <CardTitle className="text-sm font-semibold flex items-center gap-2">
                    <Badge
                      variant="outline"
                      className={cn(
                        "text-[10px]",
                        rule.platform
                          ? PLATFORM_BADGE[rule.platform]?.cls
                          : "bg-muted text-muted-foreground"
                      )}
                    >
                      {rule.platform ? PLATFORM_BADGE[rule.platform]?.label : "Tümü"}
                    </Badge>
                    {rule.name}
                  </CardTitle>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {TYPE_LABELS[rule.type]}
                    </Badge>
                    {!rule.isActive && (
                      <Badge variant="secondary" className="text-xs">Pasif</Badge>
                    )}
                    <Button variant="ghost" size="icon" className="h-7 w-7" title="Düzenle" onClick={() => setEditing(rule)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" title="Sil" onClick={() => setDeleting(rule)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="flex flex-wrap gap-3 text-sm">
                  <span className="font-semibold text-primary">
                    {rule.type === "percentage"
                      ? `%${(rule.value * 100).toFixed(2)}`
                      : `${giderKurallariTarihli([rule], simdi)[0].value} TL`}
                  </span>
                  <span>
                    <span className="text-muted-foreground">{rule.type === "percentage" ? "Birim fiyat" : "Sipariş toplamı"}</span>{" "}
                    {rule.minPrice} — {rule.maxPrice === 999999 ? "∞" : rule.maxPrice} TL
                  </span>
                  {rule.categoryName && (
                    <span><span className="text-muted-foreground">Kategori:</span> {rule.categoryName}</span>
                  )}
                </div>
                {zamNotu(rule, simdi) && (
                  <p className="mt-2 text-xs text-muted-foreground">{zamNotu(rule, simdi)}</p>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={!!deleting} onOpenChange={(visible) => { if (!visible) setDeleting(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Gider kuralı silinsin mi?</DialogTitle>
            <DialogDescription>“{deleting?.name}” kuralı silinecek. Bu işlem geri alınamaz.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>Vazgeç</Button>
            <Button variant="destructive" disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}>Kuralı sil</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Satış Gider Kuralı Ekle</DialogTitle>
          </DialogHeader>
          <RuleForm
            onSubmit={(d) => createMutation.mutate(d)}
            isPending={createMutation.isPending}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={!!editing} onOpenChange={() => setEditing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Kuralı Düzenle</DialogTitle>
          </DialogHeader>
          {editing && (
            <RuleForm
              defaultValues={{
                ...editing,
                platform: (editing.platform as "trendyol" | "shopify" | "hepsiburada" | "n11") ?? "all",
                type: editing.type === "fixed" ? "per_order" : editing.type as "percentage" | "per_order",
                value: editing.type === "percentage" ? Number((editing.value * 100).toPrecision(15)) : editing.value,
                categoryName: editing.categoryName ?? undefined,
              }}
              onSubmit={(d) => updateMutation.mutate({ id: editing.id, data: d })}
              isPending={updateMutation.isPending}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
