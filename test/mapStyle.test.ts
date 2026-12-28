import type { Map as MapLibreMap, StyleSpecification } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TILE_FAILURES, startOpenFreeMap, STYLE_TIMEOUT_MS, TILE_RETRY_MS } from "../src/web/map/background";
import { GSI_STYLE, isStyle, localizeStyle } from "../src/web/map/tiles";

const STYLE: StyleSpecification = {
  version: 8,
  sources: { openmaptiles: { type: "vector", url: "https://tiles.example/planet" } },
  layers: [
    { id: "bg", type: "background" },
    {
      id: "town",
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "place",
      layout: {
        "text-field": ["concat", ["get", "name:latin"], "\n", ["get", "name:nonlatin"]],
        "text-font": ["Noto Sans Italic"],
        "text-size": 12,
      },
    },
    {
      id: "shield",
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "road",
      layout: { "text-field": ["to-string", ["get", "ref"]], "text-font": ["Noto Sans Bold"] },
    },
  ],
};

describe("localizeStyle", () => {
  it("地名を日本語だけにし、斜体をやめる。ほかの指定は変えない", () => {
    const before = structuredClone(STYLE);
    const r = localizeStyle(STYLE);
    expect(r.layers[1]).toMatchObject({
      layout: {
        "text-field": ["coalesce", ["get", "name:ja"], ["get", "name"]],
        "text-font": ["Noto Sans Regular"],
        "text-size": 12,
      },
    });
    expect(r.layers[0]).toEqual(STYLE.layers[0]);
    expect(r.layers[2]).toEqual(STYLE.layers[2]);
    expect(STYLE).toEqual(before);
  });

  it("スタイルでないものを見分ける", () => {
    expect(isStyle(STYLE)).toBe(true);
    for (const v of [null, "x", {}, { version: 8, layers: [] }]) expect(isStyle(v)).toBe(false);
  });
});

/** 背景の切り替えに使う部分だけの地図 */
class FakeMap {
  handlers = new Map<string, Set<(e: unknown) => void>>();
  styles: StyleSpecification[] = [];
  setUrl = vi.fn();
  on(type: string, fn: (e: unknown) => void) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
  }
  off(type: string, fn: (e: unknown) => void) {
    this.handlers.get(type)?.delete(fn);
  }
  fire(type: string, e: unknown = {}) {
    for (const fn of [...(this.handlers.get(type) ?? [])]) fn(e);
  }
  setStyle(style: StyleSpecification) {
    this.styles.push(style);
  }
  getSource() {
    return { setUrl: this.setUrl };
  }
}

describe("startOpenFreeMap", () => {
  const tileError = { error: new Error("tile"), sourceId: "openmaptiles", tile: {} };
  let map: FakeMap;
  const start = () => startOpenFreeMap(map as unknown as MapLibreMap);
  const flush = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    map = new FakeMap();
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(STYLE)));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("取得したスタイルを使い、タイルが読めたら以後の失敗では切り替えない", async () => {
    start();
    await flush();
    expect(map.styles).toEqual([localizeStyle(STYLE)]);
    map.fire("style.load");
    map.fire("sourcedata", { sourceId: "openmaptiles", tile: {} });
    for (let i = 0; i < 5; i++) {
      map.fire("error", tileError);
      await vi.advanceTimersByTimeAsync(TILE_RETRY_MS);
    }
    expect(map.styles).toHaveLength(1);
  });

  it("スタイルが取れなければ地理院に切り替える", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    start();
    await flush();
    expect(map.styles).toEqual([GSI_STYLE]);
  });

  it("スタイルが時間内に終わらなければ一度だけ切り替える", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
      ),
    );
    start();
    await vi.advanceTimersByTimeAsync(STYLE_TIMEOUT_MS - 1);
    expect(map.styles).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(map.styles).toEqual([GSI_STYLE]);
  });

  it("スタイルの内容が壊れていて読み込めなければ切り替える", async () => {
    start();
    await flush();
    map.fire("error", { error: new Error("layers[0]: invalid") });
    expect(map.styles.at(-1)).toBe(GSI_STYLE);
  });

  it("タイルが 1 枚も読めない失敗が続いたときだけ切り替える", async () => {
    start();
    await flush();
    map.fire("style.load");
    for (let i = 1; i < MAX_TILE_FAILURES; i++) {
      // 同時に何枚失敗しても 1 回と数える
      for (let n = 0; n < 4; n++) map.fire("error", tileError);
      await vi.advanceTimersByTimeAsync(TILE_RETRY_MS);
      expect(map.setUrl).toHaveBeenCalledTimes(i);
      expect(map.styles).toHaveLength(1);
    }
    map.fire("error", tileError);
    expect(map.styles.at(-1)).toBe(GSI_STYLE);
  });

  it("背景のタイル以外の失敗では切り替えない", async () => {
    start();
    await flush();
    map.fire("style.load");
    for (let i = 0; i < 5; i++) {
      map.fire("error", { error: new Error("sprite") });
      await vi.advanceTimersByTimeAsync(TILE_RETRY_MS);
    }
    expect(map.styles).toHaveLength(1);
  });

  it("後片付けの後は地図に触らない", async () => {
    start()();
    await vi.advanceTimersByTimeAsync(STYLE_TIMEOUT_MS * 2);
    expect(map.styles).toEqual([]);

    const stop = start();
    await flush();
    map.fire("style.load");
    map.fire("error", tileError);
    stop();
    await vi.advanceTimersByTimeAsync(TILE_RETRY_MS * 2);
    expect(map.setUrl).not.toHaveBeenCalled();
    expect(map.styles).toHaveLength(1);
  });
});
