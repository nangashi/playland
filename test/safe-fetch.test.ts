import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeFetchImage } from "../scripts/ingest/safe-fetch";
import { photoIntervalMs, retryWaitMs } from "../src/ingest/photos";

vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));

const URL_A = "https://upload.wikimedia.org/a.png";
const busy = (status: number, retryAfter?: string) =>
  new Response("busy", { status, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } });
// 形式の判定に使う PNG の先頭 8 バイトだけ
const image = () => new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

/** 順に応答を返す取得先。呼び出しを記録する */
function stubFetch(...responses: Response[]) {
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => responses.shift()!);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("写真の取得", () => {
  it("連絡先を含まない User-Agent を名乗る", async () => {
    const fetch = stubFetch(image());
    expect((await safeFetchImage(URL_A)).contentType).toBe("image/png");
    expect(new Headers(fetch.mock.calls[0]![1].headers).get("User-Agent")).toBe("playland-photo-intake/1.0");
  });

  it("429・503 は Retry-After の秒数だけ待って再試行する", async () => {
    for (const status of [429, 503]) {
      const fetch = stubFetch(busy(status, "60"), image());
      const result = safeFetchImage(URL_A);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).contentType).toBe("image/png");
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  });

  it("混雑が続いても 3 回までは、毎回待って再試行する", async () => {
    const fetch = stubFetch(busy(429, "1"), busy(429, "1"), busy(429, "1"), image());
    const result = safeFetchImage(URL_A);
    for (const calls of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(calls === 1 ? 999 : 1_000);
      expect(fetch).toHaveBeenCalledTimes(calls);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).contentType).toBe("image/png");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("4 回目の再試行はせずにあきらめる", async () => {
    const fetch = stubFetch(busy(429, "1"), busy(429, "1"), busy(429, "1"), busy(429, "1"), image());
    const failed = expect(safeFetchImage(URL_A)).rejects.toThrow("HTTP 429");
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("60 秒を超える・指定がない・ほかの失敗では再試行しない", async () => {
    for (const res of [busy(429, "61"), busy(503), busy(500, "1")]) {
      const fetch = stubFetch(res, image());
      await expect(safeFetchImage(URL_A)).rejects.toThrow(`HTTP ${res.status}`);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("Retry-After は日時でも読み、読めない値は使わない", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(retryWaitMs(429, "Thu, 01 Jan 2026 00:00:30 GMT", now)).toBe(30_000);
    expect(retryWaitMs(429, "Thu, 01 Jan 2026 00:02:00 GMT", now)).toBeNull();
    for (const value of ["soon", "1.5", "-5", "+5", "1e1", "2026-01-01", "2026-01-01T00:00:30Z", "Thu, 99 Jan 2026 00:00:30 GMT"]) {
      expect(retryWaitMs(429, value, now), value).toBeNull();
    }
  });

  it("wikimedia.org のホストだけ 5 秒空ける", () => {
    expect(photoIntervalMs(URL_A)).toBe(5_000);
    expect(photoIntervalMs("https://wikimedia.org/a.png")).toBe(5_000);
    expect(photoIntervalMs("https://notwikimedia.org/a.png")).toBe(500);
    expect(photoIntervalMs("https://example.com/upload.wikimedia.org/a.png")).toBe(500);
  });
});
