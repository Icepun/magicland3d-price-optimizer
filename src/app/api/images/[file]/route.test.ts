import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFile } from "node:fs/promises";
import { GET } from "./route";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
vi.mock("@/lib/storage", () => ({ getImagesDir: () => "images" }));

const load = (file: string) => GET(new NextRequest("http://localhost/api/images/x"), { params: Promise.resolve({ file }) });
beforeEach(() => { vi.resetAllMocks(); });

it("yalnızca görselin baytlarını gönderir ve uzun önbellek süresini korur", async () => {
  vi.mocked(readFile).mockResolvedValue(Buffer.from([7, 1, 2, 3, 7]).subarray(1, 4));
  const res = await load("x.JPG");
  expect(res.headers.get("content-type")).toBe("image/jpeg");
  expect(res.headers.get("cache-control")).toContain("immutable");
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
});

it("diğer cihazdaki görsel yerelde yoksa 404 döner", async () => {
  vi.mocked(readFile).mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
  expect((await load("missing.webp")).status).toBe(404);
});

it("klasör yollarını ve geçersiz uzantıları okumaz", async () => {
  for (const file of ["../a.png", "..\\a.png", "a.jpg:other.png", "a.pdf", "a.constructor"]) {
    expect((await load(file)).status).toBe(400);
  }
  expect(readFile).not.toHaveBeenCalled();
});
