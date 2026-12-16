import { expect, it } from "vitest";
import { thumbUrl } from "./image";

it("küçük görsel genişliğini tekilleştirir, sürüm ve bağlantı parçasını korur", () => {
  const url = "https://cdn.shopify.com/a.jpg?v=12&width=900&width=500#resim";
  expect(thumbUrl(url, 80)).toBe("https://cdn.shopify.com/a.jpg?v=12&width=80#resim");
  expect(thumbUrl(thumbUrl(url))).toBe(thumbUrl(url));
  const other = "https://example.org/cdn.shopify.com/a.jpg";
  expect(thumbUrl(other)).toBe(other);
});
