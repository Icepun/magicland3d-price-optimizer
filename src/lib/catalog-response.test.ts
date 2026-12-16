import { expect, it } from "vitest";
import { catalogResponse } from "./catalog-response";

const url = "http://localhost/api/models";
const data = { products: [{ id: "x", name: "Gövde", size: 50 }] };

it("liste JSON biçiminde gelir ve her okumada doğrulama ister", async () => {
  const first = catalogResponse(new Request(url), data);
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toBe("application/json");
  expect(first.headers.get("cache-control")).toMatch(/private, no-cache/);
  expect(await first.json()).toEqual(data);
  const tag = first.headers.get("etag")!;
  for (const value of [tag, '"other", ' + tag.slice(2), "*"]) {
    const req = new Request(url, { headers: { "If-None-Match": value } });
    const res = catalogResponse(req, structuredClone(data));
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
    expect(res.headers.get("etag")).toBe(tag);
  }
});

it("satır sayısı ve bayt uzunluğu aynı kalsa bile değişikliği gönderir", async () => {
  const list = structuredClone(data);
  const tag = catalogResponse(new Request(url), list).headers.get("etag")!;
  list.products[0].size++;
  const res = catalogResponse(new Request(url, { headers: { "If-None-Match": tag } }), list);
  expect(res.status).toBe(200);
  expect(res.headers.get("etag")).not.toBe(tag);
  expect(await res.json()).toEqual(list);
});
