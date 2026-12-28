import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ItemListResponse, MapItemsResponse } from "../src/domain/api";
import { addEdit, applyEdits, loadList, pagesWithoutHidden, type SearchCards } from "../src/web/searchList";
import { readSearchState } from "../src/web/searchState";
import { get, seed } from "./helpers";

/** 合う候補 visible 件と、興味なし hidden 件だけにする */
async function fill(visible: number, hidden: number) {
  const now = "2026-09-20T00:00:00.000Z";
  const insert = (id: string) =>
    env.DB.prepare(
      `INSERT INTO items (id, kind, place_id, title, publish_status, created_at, updated_at)
       VALUES (?, 'spot', 'pl-sample-park', ?, 'published', ?, ?)`,
    ).bind(id, id, now, now);
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}`);
  const hiddenIds = ids("h", hidden);
  await env.DB.batch([
    ...["item_tags", "bookmarks", "items"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    ...[...ids("v", visible), ...hiddenIds].map(insert),
    ...hiddenIds.map((id) => env.DB.prepare("INSERT INTO hidden_items (item_id, created_at) VALUES (?, ?)").bind(id, now)),
  ]);
}

const load = (query: string) =>
  loadList(readSearchState(new URLSearchParams(query)), async (params): Promise<ItemListResponse> => {
    const res = await get(`/api/items?${params}`);
    expect(res.status).toBe(200);
    return res.json();
  });

beforeEach(seed);

describe("一覧の読み込み（興味なしにした候補を最後に続ける）", () => {
  it("押す前は合う候補だけで、興味なしは件数だけ分かる", async () => {
    await fill(3, 2);
    const r = await load("");
    expect(r).toMatchObject({ total: 3, visibleTotal: 3, hiddenCount: 2, pages: 1 });
    expect(r.items.every((i) => !i.hidden)).toBe(true);
  });

  it.each([
    [0, 1, 1],
    [3, 2, 1],
    [29, 5, 1],
    [30, 5, 1],
    [31, 5, 2],
    [60, 40, 2],
    [0, 35, 1],
  ])("合う %i 件・興味なし %i 件を %i ページ読んだあとに押すと、合う候補の次に興味なしが続く", async (visible, hidden, pages) => {
    await fill(visible, hidden);
    const before = await load(`pages=${pages}`);
    expect(before.items).toHaveLength(visible);

    const after = await load(`pages=${pages}&hidden=1`);
    expect(after).toMatchObject({ total: visible + hidden, visibleTotal: visible, hiddenCount: hidden });
    // 読み込み済みの候補はそのまま
    expect(after.items.slice(0, visible).map((i) => i.id)).toEqual(before.items.map((i) => i.id));
    expect(after.items[visible]).toMatchObject({ hidden: true });
  });

  it("興味なしが 30 件を超えても、もっと見るで重複なく最後まで読める", async () => {
    await fill(30, 65);
    let r = await load("hidden=1");
    const lengths = [r.items.length];
    while (r.items.length < r.total) {
      r = await load(`hidden=1&pages=${r.pages + 1}`);
      expect(r.items.length).toBeGreaterThan(lengths.at(-1)!);
      lengths.push(r.items.length);
    }
    expect(lengths).toEqual([60, 90, 95]);
    expect(new Set(r.items.map((i) => i.id)).size).toBe(95);
  });

  it("合う候補を読み終えていなければ、先に合う候補を出す", async () => {
    await fill(45, 5);
    const r = await load("hidden=1");
    expect(r.items).toHaveLength(30);
    expect(r.items.every((i) => !i.hidden)).toBe(true);
    expect(r.pages).toBe(1);
  });

  it("隠したあとのページ数は、合う候補の分だけ", () => {
    expect([0, 1, 30, 31, 60].map(pagesWithoutHidden)).toEqual([1, 1, 1, 2, 2]);
  });
});

describe("その場の変更（保存・興味なし）を重ねる", () => {
  async function list(): Promise<SearchCards> {
    return { ...(await load("")), map: null };
  }
  async function map(query = ""): Promise<SearchCards> {
    const body: MapItemsResponse = await (await get(`/api/map-items${query}`)).json();
    return { items: [], map: body, hiddenCount: body.hidden_count };
  }
  const mapCard = (cards: SearchCards, id: string) => cards.map!.venues.flatMap((v) => v.items).find((i) => i.id === id);

  it("一覧でも地図でも、変更と件数を重ね、取り消すと元に戻る", async () => {
    for (const data of [await list(), await map()]) {
      const card = (c: SearchCards) => (c.map ? mapCard(c, "it-park-spot") : c.items.find((i) => i.id === "it-park-spot"));
      const saved = addEdit(null, data, "it-park-spot", { saved: false });
      const hidden = addEdit(saved, data, "it-park-spot", { hidden: true });
      expect(applyEdits(data, hidden).hiddenCount).toBe(1);
      expect(card(applyEdits(data, hidden))).toMatchObject({ saved: false, hidden: true });
      expect(applyEdits(data, addEdit(hidden, data, "it-park-spot", { hidden: false })).hiddenCount).toBe(0);
      // 読み込んだデータは書き換えない
      expect(card(data)).toMatchObject({ saved: true, hidden: false });
    }
  });

  it("一覧で興味なしにしてから地図へ切り替えても、件数を二重に数えない", async () => {
    const before = await list();
    const edits = addEdit(null, before, "it-park-spot", { hidden: true });
    expect(applyEdits(before, edits).hiddenCount).toBe(1);
    await env.DB.prepare("INSERT INTO hidden_items (item_id, created_at) VALUES ('it-park-spot', '2026-09-20')").run();
    const after = await map();
    expect(applyEdits(after, edits)).toMatchObject({ hiddenCount: 1 });
    // 新しいデータへの変更だけを、その件数に足す
    expect(applyEdits(after, addEdit(edits, after, "it-science-spot", { hidden: true })).hiddenCount).toBe(2);
  });

  it("新しい地図のデータが届いたら、最初から新しいピンを使う", async () => {
    await env.DB.prepare("INSERT INTO hidden_items (item_id, created_at) SELECT id, '2026-09-20' FROM items").run();
    const empty = await map();
    expect(empty.map!.venues).toEqual([]);
    const edits = addEdit(null, empty, "it-park-spot", { hidden: true });
    const shown = await map("?include_hidden=true");
    expect(applyEdits(shown, edits).map!.venues.length).toBeGreaterThan(0);
  });
});
