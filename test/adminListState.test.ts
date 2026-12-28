import { describe, expect, it } from "vitest";
import { MAX_QUERY_LENGTH } from "../src/domain/search";
import { listReturnUrl, readAdminListState, withListReturn, writeAdminListState } from "../src/web/adminListState";

describe("管理画面の一覧の絞り込みの保持", () => {
  const state = { status: "published", gap: "photo", query: "もり & 公園" } as const;

  it("URL に書いて読み直すと同じ条件になる", () => {
    expect(readAdminListState(new URLSearchParams(writeAdminListState(state).toString()))).toEqual(state);
    expect(writeAdminListState({ status: null, gap: null, query: "　" }).toString()).toBe("");
  });

  it("記号を含む検索語も、戻り先の URL を通して同じになる", () => {
    for (const query of ["100% もり", "a+b", "q=1&status=hidden", "%2B%3D", "#?/"]) {
      const opened = new URL(withListReturn("/admin/items/a", { ...state, query }), "http://localhost");
      const back = new URL(listReturnUrl(opened.searchParams), "http://localhost");
      expect(readAdminListState(back.searchParams)).toEqual({ ...state, query });
    }
  });

  it("長すぎる検索語は上限で切り、読み直しても変わらない", () => {
    const written = writeAdminListState({ ...state, query: "あ".repeat(MAX_QUERY_LENGTH + 50) });
    expect(written.get("q")).toBe("あ".repeat(MAX_QUERY_LENGTH));
    expect(readAdminListState(new URLSearchParams(`q=${"あ".repeat(5000)}`)).query).toHaveLength(MAX_QUERY_LENGTH);
  });

  it("戻り先に外部の URL や余分な値が入っていても、一覧の中にだけ戻る", () => {
    const back = (from: string) => listReturnUrl(new URLSearchParams({ from_list: from }));
    for (const from of ["https://evil.example/", "//evil.example/?status=draft", "/../login", "javascript:alert(1)", "\\\\evil.example"]) {
      expect(back(from)).toBe("/admin/items");
    }
    expect(back("status=draft&next=https://evil.example/&missing=x")).toBe("/admin/items?status=draft");
  });

  it("知らない値は指定なしとして扱う", () => {
    expect(readAdminListState(new URLSearchParams("status=x&missing=y"))).toEqual({ status: null, gap: null, query: "" });
  });

  it("編集画面の URL に持たせた絞り込みで、一覧に戻れる", () => {
    const opened = new URL(withListReturn("/admin/items/a", state), "http://localhost");
    expect(opened.pathname).toBe("/admin/items/a");
    const back = new URL(listReturnUrl(opened.searchParams), "http://localhost");
    expect(back.pathname).toBe("/admin/items");
    expect(readAdminListState(back.searchParams)).toEqual(state);
    expect(withListReturn("/admin/items/a", { status: null, gap: null, query: "" })).toBe("/admin/items/a");
    expect(listReturnUrl(new URLSearchParams())).toBe("/admin/items");
  });
});
