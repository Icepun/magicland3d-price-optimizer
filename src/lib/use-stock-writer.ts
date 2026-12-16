"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import { stokYazicisi } from "./stock-writer";

export function useStockWriter() {
  const qc = useQueryClient();
  const yazici = stokYazicisi(qc, mesaj => toast.error(mesaj));
  // Ekran kapanırken 450 ms'lik birikimi gönder. Devam eden yazım yeni ekranda da korunur.
  useEffect(() => yazici.bekleyenleriGonder, [yazici]);
  return yazici;
}
