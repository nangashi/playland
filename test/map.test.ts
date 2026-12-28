import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ItemListResponse, MapItemsResponse } from "../src/domain/api";
import {
  buildVenueGroups,
  chooseVisibleLabels,
  clusterScreenPoints,
  worldPoint,
  worldPointToLngLat,
  type LabelCandidate,
} from "../src/domain/map";
import { makeItem } from "./factories";
import { get, parentLogin, seed, sendJson } from "./helpers";

const place = (id: string, lat: number | null, lng: number | null) => ({
  id,
  name: id,
  latitude: lat,
  longitude: lng,
  position_accuracy: lat === null ? ("unknown" as const) : ("exact" as const),
});

describe("buildVenueGroups", () => {
  const places = new Map([
    ["pa", place("pa", 35, 139)],
    ["pb", place("pb", 35.1, 139.1)],
    ["no-coords", place("no-coords", null, null)],
  ]);
  const entries = [
    { item: makeItem("b1", { place_id: "pb" }) },
    { item: makeItem("a1", { place_id: "pa" }) },
    { item: makeItem("a2", { place_id: "pa" }) },
    { item: makeItem("x", { place_id: "no-coords" }) },
    { item: makeItem("y", { place_id: null }) },
  ];

  it("同じ会場の候補を 1 つにまとめ、検索の並び順を保つ", () => {
    const r = buildVenueGroups(entries, places);
    expect(r.venues.map((v) => [v.place.id, v.entries.map((e) => e.item.id)])).toEqual([
      ["pb", ["b1"]],
      ["pa", ["a1", "a2"]],
    ]);
  });

  it("座標なし・会場不明は除外せず件数で返す（A11・A13）", () => {
    expect(buildVenueGroups(entries, places).unpositioned).toBe(2);
  });

  it("上限を超えた会場数を明示する", () => {
    const r = buildVenueGroups(entries, places, 1);
    expect(r.venues).toHaveLength(1);
    expect(r.omitted_venues).toBe(1);
  });
});

describe("clusterScreenPoints", () => {
  it("近い点だけをまとめる", () => {
    const r = clusterScreenPoints(
      [
        { id: "a", x: 0, y: 0 },
        { id: "b", x: 10, y: 10 },
        { id: "c", x: 200, y: 0 },
      ],
      40,
    );
    expect(r.map((c) => c.ids)).toEqual([["a", "b"], ["c"]]);
  });
});

describe("worldPoint", () => {
  it("ズーム 0 で全体が 512px になり、元の経度・緯度に戻せる", () => {
    const origin = worldPoint(0, 0, 0);
    expect(origin.x).toBeCloseTo(256);
    expect(origin.y).toBeCloseTo(256);
    const p = worldPoint(139.7, 35.6, 12.5);
    const [lng, lat] = worldPointToLngLat(p.x, p.y, 12.5);
    expect(lng).toBeCloseTo(139.7, 8);
    expect(lat).toBeCloseTo(35.6, 8);
  });
});

describe("chooseVisibleLabels", () => {
  /** 先端が (x, y) のピンと、その下の幅 100・高さ 16 の名前 */
  const at = (id: string, x: number, y: number, selected = false): LabelCandidate => ({
    id,
    pin: { left: x - 15, right: x + 15, top: y - 38, bottom: y },
    label: { left: x - 50, right: x + 50, top: y, bottom: y + 16 },
    selected,
  });
  const ids = (...args: Parameters<typeof chooseVisibleLabels>) => [...chooseVisibleLabels(...args)].sort();

  it("重ならない名前はすべて出す（端が接するだけなら重なりではない）", () => {
    expect(ids([at("a", 0, 0), at("b", 100, 0)])).toEqual(["a", "b"]);
  });

  it("名前どうしが重なるときは先のものだけ、選択中があればそちらを出す", () => {
    expect(ids([at("a", 0, 0), at("b", 80, 0)])).toEqual(["a"]);
    expect(ids([at("a", 0, 0), at("b", 80, 0, true)])).toEqual(["b"]);
  });

  it("ほかのピンやまとまりに重なる名前は隠すが、選択中の名前は出す", () => {
    // b のピンが a の名前に重なる
    expect(ids([at("a", 0, 0), at("b", 40, 45)])).toEqual(["b"]);
    expect(ids([at("a", 0, 0, true), at("b", 40, 45)])).toEqual(["a", "b"]);
    const cluster = { left: 20, right: 64, top: 0, bottom: 44 };
    expect(ids([at("a", 0, 0)], [cluster])).toEqual([]);
  });
});

describe("GET /api/map-items", () => {
  beforeEach(seed);

  async function map(query = ""): Promise<MapItemsResponse> {
    const res = await get(`/api/map-items${query}`);
    expect(res.status).toBe(200);
    return res.json();
  }

  async function listIds(query = ""): Promise<string[]> {
    const body: ItemListResponse = await (await get(`/api/items?limit=100${query ? `&${query.slice(1)}` : ""}`)).json();
    return body.items.map((i) => i.id).sort();
  }

  it("一覧と同じ条件・同じ候補集合を使う（A13）", async () => {
    for (const q of ["", "?rain=ok", "?saved=true", "?category=animals", "?category=make&include_unknown=true"]) {
      const body = await map(q);
      const ids = body.venues.flatMap((v) => v.items.map((i) => i.id));
      const list = await listIds(q);
      expect(body.total, q).toBe(list.length);
      expect(ids.length + body.unpositioned, q).toBe(list.length);
      expect(ids.every((id) => list.includes(id)), q).toBe(true);
    }
  });

  it("同じ場所の候補は 1 つのマーカーから選べる", async () => {
    const now = "2026-09-20T00:00:00.000Z";
    await env.DB.prepare(
      `INSERT INTO items (id, kind, place_id, title, publish_status, created_at, updated_at)
       VALUES ('it-science-annex', 'spot', 'pl-sample-science', '別館の工作室', 'published', ?, ?)`,
    )
      .bind(now, now)
      .run();
    const body = await map();
    const science = body.venues.find((v) => v.place.id === "pl-sample-science");
    expect(science?.items.map((i) => i.id).sort()).toEqual(["it-science-annex", "it-science-spot"]);
    expect(body.venues.find((v) => v.place.id === "pl-sample-park")?.place.position_accuracy).toBe("approximate");
  });

  it("位置不明の候補は件数で分かる", async () => {
    const body = await map();
    // it-gym-spot と it-farm-spot（場所の座標なし）
    expect(body.unpositioned).toBe(2);
  });

  it("一覧の 1 ページ目だけに限らない", async () => {
    const now = "2026-09-20T00:00:00.000Z";
    const stmts = Array.from({ length: 40 }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO items (id, kind, place_id, title, publish_status, created_at, updated_at)
         VALUES (?, 'spot', 'pl-sample-park', ?, 'published', ?, ?)`,
      ).bind(`it-bulk-${i}`, `まとめて ${i}`, now, now),
    );
    await env.DB.batch(stmts);
    const list: ItemListResponse = await (await get("/api/items")).json();
    expect(list.items.length).toBe(30);
    const body = await map();
    const park = body.venues.find((v) => v.place.id === "pl-sample-park");
    expect(park?.items.length).toBe(41);
  });

  it("不正な条件は 400", async () => {
    expect((await get("/api/map-items?category=nope")).status).toBe(400);
  });

  it("自宅の座標は地図 API に含めない（A21）", async () => {
    const headers = await parentLogin();
    await sendJson("PATCH", "/api/admin/settings", { version: 1, origin_latitude: 35.4321, origin_longitude: 139.8765 }, headers);
    const text = await (await get("/api/map-items")).text();
    expect(text).not.toMatch(/35\.4321|139\.8765/);
  });
});
