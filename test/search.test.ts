import { homeDistanceKm } from "../src/domain/trip";
import { describe, expect, it } from "vitest";
import { parseSearchQuery, searchItems, type SearchResult } from "../src/domain/search";
import { CATEGORIES } from "../src/domain/tags";
import { data, estimate, makeItem, pref, query } from "./factories";

const ids = (r: SearchResult) => r.entries.map((e) => e.item.id);

describe("公開状態・保存・並び順", () => {
  const items = [
    makeItem("a", { created_at: "2026-09-01T00:00:00.000Z" }),
    makeItem("b", { created_at: "2026-09-03T00:00:00.000Z" }),
    makeItem("c", { created_at: "2026-09-02T00:00:00.000Z" }),
    makeItem("d", { created_at: "2026-09-02T00:00:00.000Z" }),
    makeItem("draft", { publish_status: "draft", created_at: "2026-09-09T00:00:00.000Z" }),
    makeItem("hidden", { publish_status: "hidden", created_at: "2026-09-09T00:00:00.000Z" }),
    // イベントは次のフェーズまで対象外
    makeItem("event", { kind: "event", created_at: "2026-09-09T00:00:00.000Z" }),
  ];
  const bookmarks = [
    { item_id: "a", created_at: "2026-09-10T00:00:00.000Z", rank: 1 },
    { item_id: "hidden", created_at: "2026-09-10T00:00:00.000Z", rank: 2 },
  ];
  const d = data({ items, bookmarks });

  it("公開中の常設スポットだけを新着順・同時刻は ID 順で返す", () => {
    expect(ids(searchItems(d, query()))).toEqual(["b", "c", "d", "a"]);
  });

  it("保存済みだけに絞れる（家族で共有・A03）", () => {
    const r = searchItems(d, query({ saved: "true" }));
    expect(ids(r)).toEqual(["a"]);
    expect(r.entries[0]?.saved).toBe(true);
  });

  it("ページ分割しても total は全件数", () => {
    const r = searchItems(d, query({ limit: 2, offset: 2 }));
    expect(ids(r)).toEqual(["d", "a"]);
    expect(r.total).toBe(4);
  });
});

describe("興味なし", () => {
  const d = data({
    items: [
      makeItem("a", { created_at: "2026-09-03T00:00:00.000Z" }),
      makeItem("b", { created_at: "2026-09-02T00:00:00.000Z" }),
      makeItem("c", { created_at: "2026-09-01T00:00:00.000Z" }),
    ],
    hidden: [{ item_id: "a", created_at: "2026-09-10T00:00:00.000Z" }],
    bookmarks: [{ item_id: "a", created_at: "2026-09-10T00:00:00.000Z", rank: 1 }],
  });

  it("既定では出さず、保存済みでも出さない", () => {
    expect(ids(searchItems(d, query()))).toEqual(["b", "c"]);
    expect(ids(searchItems(d, query({ saved: "true" })))).toEqual([]);
  });

  it("「興味なしも表示」のときだけ、印を付けて最後に出す", () => {
    const r = searchItems(d, query({ include_hidden: "true" }));
    expect(ids(r)).toEqual(["b", "c", "a"]);
    expect(r.entries.map((e) => e.hidden)).toEqual([false, false, true]);
  });

  it("含めないときも、条件に合う興味なしの数を返す（ページ分割の影響は受けない）", () => {
    expect(searchItems(d, query())).toMatchObject({ total: 2, hidden_count: 1 });
    expect(searchItems(d, query({ include_hidden: "true", limit: 1 }))).toMatchObject({ total: 3, hidden_count: 1 });
    expect(searchItems(d, query({ saved: "true" }))).toMatchObject({ total: 0, hidden_count: 1 });
    // 条件に合わない興味なしは数えない
    expect(searchItems(d, query({ rain: "ok" })).hidden_count).toBe(0);
    expect(searchItems(d, query({ q: "b" })).hidden_count).toBe(0);
  });
});

describe("雨の日でも遊べる（A04）", () => {
  const d = data({
    items: [
      makeItem("ok", { rain_policy: "ok" }),
      makeItem("cond", { rain_policy: "conditional" }),
      makeItem("ng", { rain_policy: "not_suitable" }),
      makeItem("unk", { rain_policy: "unknown" }),
    ],
  });

  it("遊べる・一部遊べるの両方に一致し、向かない・未定は出さない", () => {
    expect(ids(searchItems(d, query({ rain: "ok" })))).toEqual(["ok", "cond"]);
  });

  it("遊べる → 一部遊べるの順に並べ、それぞれの中は新着順。興味なしはその後ろ", () => {
    const at = (day: number) => `2026-09-0${day}T00:00:00.000Z`;
    const d2 = data({
      items: [
        makeItem("cond-new", { rain_policy: "conditional", created_at: at(9) }),
        makeItem("ok-old", { rain_policy: "ok", created_at: at(1) }),
        makeItem("cond-old", { rain_policy: "conditional", created_at: at(2) }),
        makeItem("ok-new", { rain_policy: "ok", created_at: at(3) }),
        makeItem("cond-hidden", { rain_policy: "conditional", created_at: at(9) }),
        makeItem("ok-hidden", { rain_policy: "ok", created_at: at(8) }),
        makeItem("unknown-hidden", { rain_policy: "unknown", created_at: at(9) }),
        makeItem("ng-hidden", { rain_policy: "not_suitable", created_at: at(9) }),
      ],
      hidden: ["cond-hidden", "ok-hidden", "unknown-hidden", "ng-hidden"].map((item_id) => ({ item_id, created_at: at(9) })),
    });
    expect(ids(searchItems(d2, query({ rain: "ok", include_hidden: "true" })))).toEqual([
      "ok-new",
      "ok-old",
      "cond-new",
      "cond-old",
      "ok-hidden",
      "cond-hidden",
    ]);
    // 数えるのは条件に合うもの（遊べる・一部遊べる）だけ
    expect(searchItems(d2, query({ rain: "ok" }))).toMatchObject({ total: 4, hidden_count: 2 });
    // 選んでいないときは新着順のまま
    expect(ids(searchItems(d2, query()))).toEqual(["cond-new", "ok-new", "cond-old", "ok-old"]);
  });
});

describe("カテゴリ（含まれるタグのどれかに当てはまれば一致）", () => {
  const assessed = { facility_tags_status: "assessed", experience_tags_status: "assessed" } as const;
  const d = data({
    items: [
      makeItem("zoo", assessed),
      makeItem("insects-park", assessed),
      makeItem("museum", assessed),
      makeItem("farm-unassessed-exp", { facility_tags_status: "assessed", experience_tags_status: "unassessed" }),
      makeItem("all-unassessed"),
    ],
    itemTags: [
      { item_id: "zoo", tag_id: "zoo" },
      { item_id: "insects-park", tag_id: "park" },
      { item_id: "insects-park", tag_id: "insects" },
      { item_id: "museum", tag_id: "museum" },
      { item_id: "farm-unassessed-exp", tag_id: "park" },
    ],
  });

  it("施設分類と体験をまたいで、どれかに当てはまれば一致", () => {
    expect(ids(searchItems(d, query({ category: "animals" }))).sort()).toEqual(["insects-park", "zoo"]);
  });

  it("タグが未判定のものは合わないとする", () => {
    const r = ids(searchItems(d, query({ category: "animals" })));
    expect(r).not.toContain("farm-unassessed-exp");
    expect(r).not.toContain("all-unassessed");
  });

  it("カテゴリは 5 つ", () => {
    expect(CATEGORIES.map((c) => c.label)).toEqual(["運動あそび", "自然遊び", "生き物", "展示見学", "体験ものづくり"]);
  });
});

describe("移動（A08・A09・A10）", () => {
  const settings = { origin_version: 2, bicycle_max_minutes: 20 };
  const place = (id: string) => `pl-${id}`;
  const d = data({
    settings,
    items: ["bike20", "bike21", "bike-unknown", "bike-stale", "car-driving", "car-door", "no-route", "hidden-transit", "no-place"].map(
      (id) => makeItem(id, id === "no-place" ? { place_id: null } : {}),
    ),
    estimates: [
      estimate(place("bike20"), "bicycle", { origin_version: 2, minutes: 20 }),
      estimate(place("bike21"), "bicycle", { origin_version: 2, minutes: 21 }),
      estimate(place("bike-stale"), "bicycle", { origin_version: 1, minutes: 10 }),
      estimate(place("car-driving"), "car", { origin_version: 2, minutes: 35, basis: "driving_only" }),
      estimate(place("car-door"), "car", { origin_version: 2, minutes: 50 }),
      estimate(place("car-door"), "transit", { origin_version: 2, minutes: 90 }),
      estimate(place("no-route"), "transit", { origin_version: 2, route_status: "no_route", minutes: null, basis: null }),
      estimate(place("no-route"), "car", { origin_version: 2, route_status: "no_route", minutes: null, basis: null }),
    ],
    preferences: [pref(place("hidden-transit"), "transit", "hide"), pref(place("hidden-transit"), "car", "hide")],
  });

  it("公共交通と車は既定で表示し、親が非表示にできる（A08）", () => {
    const r = searchItems(d, query());
    const views = r.entries.find((e) => e.item.id === "bike-unknown")?.travel;
    expect(views?.filter((v) => v.visible).map((v) => v.mode)).toEqual(["transit", "car"]);
    const hidden = r.entries.find((e) => e.item.id === "hidden-transit")?.travel;
    expect(hidden?.filter((v) => v.visible).map((v) => v.mode)).toEqual([]);
  });

  it("自転車は 20 分以内の有効な値があるときだけ。21 分・不明・古い出発地点は一致しない（A09）", () => {
    expect(ids(searchItems(d, query({ modes: "bicycle" })))).toEqual(["bike20"]);
    const stale = searchItems(d, query()).entries.find((e) => e.item.id === "bike-stale");
    expect(stale?.travel?.find((v) => v.mode === "bicycle")).toMatchObject({ visible: false, stale_only: true });
  });

  it("運転時間だけでは自宅からの時間の条件を通さない（A10）", () => {
    expect(ids(searchItems(d, query({ modes: "car", max_minutes: "60" })))).toEqual(["car-door"]);
  });

  it("時間が登録されていないもの・経路なしは、時間の条件に合わないとする（A10）", () => {
    const r = ids(searchItems(d, query({ modes: "transit,car", max_minutes: "60" })));
    expect(r).toEqual(["car-door"]);
    const all = searchItems(d, query({ max_minutes: "600" }));
    expect(ids(all).sort()).toEqual(["bike20", "car-door"]);
  });

  it("車でしか条件を満たさない場合は一致した手段で分かる", () => {
    const r = searchItems(d, query({ modes: "transit,car", max_minutes: "60" }));
    expect(r.entries.find((e) => e.item.id === "car-door")?.matched_modes).toEqual(["car"]);
  });

  it("場所のない候補は移動条件に合わない", () => {
    expect(ids(searchItems(d, query({ modes: "transit" })))).not.toContain("no-place");
  });

  it("親の値を経路サービスの値より優先する", () => {
    const d2 = data({
      settings,
      items: [makeItem("x")],
      estimates: [
        estimate("pl-x", "transit", { origin_version: 2, source: "api", minutes: 80 }),
        estimate("pl-x", "transit", { origin_version: 2, source: "manual", minutes: 45 }),
      ],
    });
    const views = searchItems(d2, query()).entries[0]?.travel;
    expect(views?.find((v) => v.mode === "transit")?.estimate).toMatchObject({ minutes: 45, source: "manual" });
  });
});

describe("文字列検索（名前・読み・場所・住所）", () => {
  const assessed = { facility_tags_status: "assessed", experience_tags_status: "assessed" } as const;
  const d = data({
    items: [
      makeItem("aquarium", { ...assessed, title: "サンプル湾水族館", title_reading: "さんぷるわんすいぞくかん", rain_policy: "ok" }),
      makeItem("zoo", { ...assessed, title: "サンプル動物園", title_reading: "さんぷるどうぶつえん", rain_policy: "not_suitable" }),
      makeItem("park", { ...assessed, title: "みなと公園", place_id: "pl-minato" }),
      makeItem("no-place", { ...assessed, title: "ＡＢＣ キッズ", place_id: null }),
      makeItem("draft", { title: "サンプル下書き水族館", title_reading: "さんぷるしたがきすいぞくかん", publish_status: "draft" }),
      makeItem("hidden", { title: "サンプル非表示水族館", publish_status: "hidden" }),
    ],
    itemTags: [
      { item_id: "aquarium", tag_id: "aquarium" },
      { item_id: "zoo", tag_id: "zoo" },
      { item_id: "park", tag_id: "park" },
    ],
    places: [
      { id: "pl-aquarium", name: "サンプル湾水族館", address_text: "サンプル市みなと町5", home_distance_km: 10 },
      { id: "pl-zoo", name: "サンプル動物園", address_text: "サンプル市やま町1", home_distance_km: 150 },
      { id: "pl-minato", name: "みなと公園 管理棟", address_text: null, home_distance_km: 5 },
    ],
  });
  const q = (text: string, extra: Parameters<typeof query>[0] = {}) => ids(searchItems(d, query({ q: text, ...extra }))).sort();

  it("漢字の名前を読み（ひらがな）で探せる", () => {
    expect(q("すいぞく")).toEqual(["aquarium"]);
  });

  it("カタカナ・ひらがな、全角・半角、大文字・小文字の違いを区別しない", () => {
    expect(q("スイゾク")).toEqual(["aquarium"]);
    expect(q("ドウブツ")).toEqual(["zoo"]);
    expect(q("abcきっず")).toEqual(["no-place"]);
  });

  it("場所名・住所でも一致する", () => {
    expect(q("管理棟")).toEqual(["park"]);
    expect(q("やま町")).toEqual(["zoo"]);
    expect(q("みなと")).toEqual(["aquarium", "park"]);
  });

  it("空白で分けた語はすべて含むものだけ（AND）。項目をまたいでもよい", () => {
    expect(q("さんぷる　みなと")).toEqual(["aquarium"]);
    expect(q("すいぞく どうぶつ")).toEqual([]);
  });

  it("空・空白だけなら絞らない", () => {
    expect(q("")).toEqual(["aquarium", "no-place", "park", "zoo"]);
    expect(q("  　")).toEqual(["aquarium", "no-place", "park", "zoo"]);
  });

  it("下書き・非表示は文字列が一致しても出さない", () => {
    expect(q("すいぞく", { include_hidden: "true" })).toEqual(["aquarium"]);
    expect(q("下書き")).toEqual([]);
    expect(q("非表示")).toEqual([]);
  });

  it("カテゴリ・雨の日・近さなどの条件と AND で重なる", () => {
    expect(q("さんぷる", { category: "animals" })).toEqual(["aquarium", "zoo"]);
    expect(q("さんぷる", { category: "animals", rain: "ok" })).toEqual(["aquarium"]);
    expect(q("さんぷる", { distance: "over100" })).toEqual(["zoo"]);
    expect(q("公園", { category: "animals" })).toEqual([]);
  });
});

describe("parseSearchQuery", () => {
  it("既定値を補う", () => {
    const r = parseSearchQuery(new URLSearchParams(""));
    expect(r.success && r.data).toEqual({
      saved: false,
      rain: "any",
      include_hidden: false,
      limit: 30,
      offset: 0,
    });
  });

  it("未定義の値は拒否し、黙って既定値に置き換えない", () => {
    for (const q of [
      "saved=yes",
      "limit=0",
      "limit=101",
      "category=not_a_category",
      "modes=plane",
      "category=attractions",
      "category=music-books",
      "category=shopping",
      "distance=50",
      "distance=over10",
      "include_hidden=1",
      "rain=ok_or_conditional",
      "max_minutes=0",
      `q=${"あ".repeat(101)}`,
    ]) {
      expect(parseSearchQuery(new URLSearchParams(q)).success, q).toBe(false);
    }
  });

  it("移動手段はカンマ区切りを重複なしで受け取る", () => {
    const r = parseSearchQuery(new URLSearchParams("modes=car,bicycle,car"));
    expect(r.success && r.data.modes).toEqual(["car", "bicycle"]);
  });
});

describe("近さ（場所に保存した自宅からの距離）", () => {
  const km = { "at-0": 0, "at-10": 10, "at-10.1": 10.1, "at-30": 30, "at-30.1": 30.1, "at-100": 100, "at-100.1": 100.1 };
  const d = data({
    items: [...Object.keys(km), "no-distance", "no-place"].map((id) =>
      makeItem(id, id === "no-place" ? { place_id: null } : {}),
    ),
    places: [
      ...Object.entries(km).map(([id, v]) => ({ id: `pl-${id}`, name: id, address_text: null, home_distance_km: v })),
      { id: "pl-no-distance", name: "距離なし", address_text: null, home_distance_km: null },
    ],
  });
  const at = (distance: "10" | "30" | "100" | "over100") => ids(searchItems(d, query({ distance }))).sort();

  it("ちょうどの距離は「以内」に含め、100km を超えたものだけが「より遠い」", () => {
    expect(at("10")).toEqual(["at-0", "at-10"]);
    expect(at("30")).toEqual(["at-0", "at-10", "at-10.1", "at-30"]);
    expect(at("100")).toEqual(["at-0", "at-10", "at-10.1", "at-100", "at-30", "at-30.1"]);
    expect(at("over100")).toEqual(["at-100.1"]);
  });

  it("距離がないものは、選んだときだけ外れる", () => {
    for (const distance of ["10", "30", "100", "over100"] as const) {
      expect(at(distance)).not.toContain("no-distance");
      expect(at(distance)).not.toContain("no-place");
    }
    expect(ids(searchItems(d, query()))).toHaveLength(9);
  });
});

describe("自宅からの距離", () => {
  const home = { latitude: 35.68, longitude: 139.76 };
  it("座標から小数 1 桁の km で求め、座標がなければ null", () => {
    // 北へ緯度 1 度 ≒ 111.2km
    expect(homeDistanceKm({ latitude: 36.68, longitude: 139.76 }, home)).toBe(111.2);
    expect(homeDistanceKm({ latitude: null, longitude: null }, home)).toBeNull();
    expect(homeDistanceKm({ latitude: 36.68, longitude: 139.76 }, null)).toBeNull();
  });
});
