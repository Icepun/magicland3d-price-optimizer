import type { QueryFunctionContext } from "@tanstack/react-query";
import { fetchJson } from "./fetch-json";

/** Panel ve Raporlar aynı sorguyu paylaşır. Kullanıcı yenilediğinde veya bir
 * değişiklik sorguyu geçersiz kıldığında sunucudaki kaydı da tazele. */
export function financeQueryFn<T>(url: string) {
  return ({ client, queryKey, signal }: QueryFunctionContext) => {
    const fresh = client.getQueryState(queryKey)?.isInvalidated;
    const suffix = url.includes("?") ? "&fresh=1" : "?fresh=1";
    return fetchJson<T>(fresh ? url + suffix : url, { cache: "no-store", signal });
  };
}
