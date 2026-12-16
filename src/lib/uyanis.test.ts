import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { uyanisiIzle } from "./uyanis";

afterEach(() => vi.useRealTimers());

function ortam() {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: {
    retry: false, staleTime: Infinity, networkMode: "always", refetchOnMount: false,
  } } });
  const ag = new EventTarget();
  let gizli = false;
  let uyandir!: (ok: boolean) => void, gorunurluk!: () => void;
  const dur = uyanisiIzle(client, {
    ag, gizli: () => gizli,
    gorunurluk: fn => { gorunurluk = fn; return vi.fn(); },
    onUyanis: fn => { uyandir = fn; return vi.fn(); },
  });
  function sorgu(ad: string) {
    const queryKey = [ad];
    const queryFn = vi.fn(async () => "yeni");
    client.setQueryData(queryKey, "eski");
    const observer = new QueryObserver(client, { queryKey, queryFn });
    observer.subscribe(() => {});
    return queryFn;
  }
  return {
    ag, client, dur, uyandir, sorgu, panel: sorgu("printers"), urun: sorgu("products"),
    gizle: (deger: boolean) => { gizli = deger; gorunurluk(); },
  };
}

it("uykudan sonra gizli pencerede bekler, görünür olunca her aktif okumayı bir defa tazeler", async () => {
  const h = ortam();
  h.uyandir(false);
  h.ag.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.panel).not.toHaveBeenCalled();
  h.gizle(true);
  h.uyandir(true);
  h.ag.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(6000);
  expect(h.panel).not.toHaveBeenCalled();
  expect(h.urun).not.toHaveBeenCalled();
  h.gizle(false);
  h.gizle(false);
  expect(h.panel).toHaveBeenCalledOnce();
  expect(h.urun).toHaveBeenCalledOnce();
  h.dur();
  h.client.clear();
});

it("Wi-Fi gidip gelirken yalnız hatalı okumaları ve paneli tazeler, komutu tekrar yürütmez", async () => {
  const h = ortam();
  const hata = h.sorgu("orders");
  hata.mockRejectedValueOnce(Error("offline"));
  await h.client.refetchQueries({ queryKey: ["orders"] });
  const komut = vi.fn(async () => { throw Error("offline"); });
  await h.client.getMutationCache().build(h.client, { mutationFn: komut }).execute(undefined).catch(() => {});
  for (let i = 0; i < 20; i++) {
    h.ag.dispatchEvent(new Event("offline"));
    h.ag.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(h.panel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(h.panel).toHaveBeenCalledOnce();
  expect(h.urun).not.toHaveBeenCalled();
  expect(hata).toHaveBeenCalledTimes(2);
  expect(komut).toHaveBeenCalledOnce();
  h.ag.dispatchEvent(new Event("online"));
  h.dur();
  h.ag.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.panel).toHaveBeenCalledOnce();
  h.client.clear();
});

it("uyku öncesinin geç sonucu yeni okumanın üzerine yazamaz, devam eden odak isteği paylaşılır", async () => {
  const h = ortam();
  let bitir!: (v: string) => void;
  h.panel.mockImplementationOnce(() => new Promise<string>(r => { bitir = r; }));
  const eski = h.client.refetchQueries({ queryKey: ["printers"] });
  h.uyandir(false);
  const odak = h.client.refetchQueries({ queryKey: ["printers"] });
  h.uyandir(true);
  bitir("geç");
  await Promise.all([eski, odak]);
  expect(h.client.getQueryData(["printers"])).toBe("yeni");
  expect(h.panel).toHaveBeenCalledTimes(2);
  h.dur();
  h.client.clear();
});
