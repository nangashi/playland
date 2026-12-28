import { describe, expect, it } from "vitest";
import {
  activeConditions,
  CLEARED,
  readSearchState,
  targetSearchState,
  toApiParams,
  toMapApiParams,
  writeSearchState,
} from "../src/web/searchState";

describe("画面の検索条件（文字列検索）", () => {
  it("URL の q に保持し、読み直すと同じ条件になる（ほかの条件と並ぶ）", () => {
    const state = readSearchState(new URLSearchParams("cat=animals&rain=1&q=すいぞく"));
    expect(state).toMatchObject({ category: "animals", rainOk: true, query: "すいぞく" });
    const written = writeSearchState(state);
    expect(written.get("q")).toBe("すいぞく");
    expect(readSearchState(written)).toEqual(state);
  });

  it("前後の空白は除き、空なら URL・API に載せない", () => {
    expect(readSearchState(new URLSearchParams("q=%20%E3%80%80")).query).toBe("");
    expect(readSearchState(new URLSearchParams("q=%20a%20b%20")).query).toBe("a b");
    const empty = readSearchState(new URLSearchParams(""));
    expect(writeSearchState(empty).has("q")).toBe(false);
    expect(toApiParams(empty, 0).has("q")).toBe(false);
  });

  it("一覧・地図の API にも同じ文字列を渡す", () => {
    const state = readSearchState(new URLSearchParams("q=さんぷる みなと&cat=animals"));
    expect(toApiParams(state, 1).get("q")).toBe("さんぷる みなと");
    expect(toApiParams(state, 1).get("category")).toBe("animals");
    expect(toMapApiParams(state).get("q")).toBe("さんぷる みなと");
  });

  it("結果ゼロのときに外せる条件に入り、条件のクリアで外れる", () => {
    const state = readSearchState(new URLSearchParams("q=すいぞく"));
    expect(activeConditions(state)).toEqual([{ label: "すいぞく", reset: { query: "" } }]);
    expect({ ...state, ...CLEARED }.query).toBe("");
  });
});

describe("画面の検索条件（近さ・以前の URL）", () => {
  const read = (q: string) => readSearchState(new URLSearchParams(q));

  it("近さは URL の near、API の distance に載せ、読み直すと同じ条件になる", () => {
    for (const near of ["10", "30", "100", "over100"] as const) {
      const state = read(`near=${near}`);
      expect(state.near).toBe(near);
      expect(readSearchState(writeSearchState(state))).toEqual(state);
      expect(toApiParams(state, 0).get("distance")).toBe(near);
      expect(toMapApiParams(state).get("distance")).toBe(near);
    }
    expect(read("near=50").near).toBeNull();
    expect(toApiParams(read(""), 0).has("distance")).toBe(false);
    expect(activeConditions(read("near=30"))).toEqual([{ label: "30km以内", reset: { near: null } }]);
  });

  it("以前の trip は near に読み替え、near があれば near を優先する", () => {
    expect(read("trip=day_trip").near).toBe("100");
    expect(read("trip=trip").near).toBe("over100");
    expect(read("trip=trip&near=10").near).toBe("10");
    for (const trip of ["other", "toString", "constructor", "__proto__"]) expect(read(`trip=${trip}`).near).toBeNull();
    expect(writeSearchState(read("trip=trip")).toString()).toBe("near=over100");
  });

  it("hidden は引き継ぎ、画面にない条件・なくしたカテゴリは裏で効かせない", () => {
    expect(read("hidden=1").includeHidden).toBe(true);
    for (const cat of ["attractions", "music-books", "shopping"]) {
      const state = read(`modes=car,transit&max=30&unknown=1&cat=${cat}`);
      expect(state).toEqual(read(""));
      expect(toApiParams(state, 0).toString()).toBe(toApiParams(read(""), 0).toString());
      expect(activeConditions(state)).toEqual([]);
    }
  });
});

describe("次の操作の土台", () => {
  const current = new URLSearchParams("cat=animals");

  it("検索画面へ読み込み中なら遷移先、そうでなければ今の URL を使う", () => {
    expect(targetSearchState(undefined, current)).toMatchObject({ category: "animals", rainOk: false });
    expect(targetSearchState({ pathname: "/search", search: "?cat=animals&rain=1" }, current)).toMatchObject({
      category: "animals",
      rainOk: true,
    });
    // 遷移先で条件が空なら、今の URL の条件に戻さない
    expect(targetSearchState({ pathname: "/search", search: "" }, current).category).toBeNull();
    expect(targetSearchState({ pathname: "/items/a", search: "" }, current).category).toBe("animals");
  });
});
