import { distanceLabel } from "../domain/labels";
import { DEFAULT_PAGE_SIZE, MAX_QUERY_LENGTH } from "../domain/search";
import { distanceFilters, type DistanceFilter } from "../domain/trip";
import { CATEGORIES, getCategory } from "../domain/tags";

/**
 * 画面の検索条件。URL に保持して、詳細から戻っても同じ条件・同じ一覧に戻れるようにする。
 */
export interface SearchState {
  view: "list" | "map";
  /** カテゴリ（1 つだけ） */
  category: string | null;
  /** 家族で保存したものだけ */
  saved: boolean;
  /** 雨の日でも遊べる（一部だけ遊べるものを含む） */
  rainOk: boolean;
  /** 近さ（自宅からの直線距離） */
  near: DistanceFilter | null;
  /** 家族で「興味なし」にしたものも最後に表示する */
  includeHidden: boolean;
  /** 文字列検索（名前・読み・場所・住所）。空文字は指定なし */
  query: string;
  pages: number;
}

export const MAX_PAGES = 20;

/** 以前の URL の trip（日帰り・旅行）の読み替え。near があれば使わない */
const LEGACY_TRIP: ReadonlyMap<string, DistanceFilter> = new Map([
  ["day_trip", "100"],
  ["trip", "over100"],
]);

function readNear(params: URLSearchParams): DistanceFilter | null {
  const near = params.get("near");
  if (near === null) return LEGACY_TRIP.get(params.get("trip") ?? "") ?? null;
  return distanceFilters.find((d) => d === near) ?? null;
}

/** 画面の URL を読む。画面にない条件（以前の modes・max・unknown、なくしたカテゴリ）は無視する */
export function readSearchState(params: URLSearchParams): SearchState {
  const cat = params.get("cat");
  const pages = Number.parseInt(params.get("pages") ?? "", 10) || 1;
  return {
    view: params.get("view") === "map" ? "map" : "list",
    category: cat && getCategory(cat) ? cat : null,
    saved: params.get("saved") === "1",
    rainOk: params.get("rain") === "1",
    near: readNear(params),
    includeHidden: params.get("hidden") === "1",
    query: normalizeQueryInput(params.get("q") ?? ""),
    pages: Math.min(Math.max(pages, 1), MAX_PAGES),
  };
}

/**
 * 次の操作の土台にする条件。読み込み中なら遷移先、そうでなければ今の URL から読む
 * （読み込み中に続けて条件を押しても、先の操作が消えないように）。
 */
export function targetSearchState(
  navigating: { pathname: string; search: string } | undefined,
  current: URLSearchParams,
): SearchState {
  return readSearchState(navigating?.pathname === "/search" ? new URLSearchParams(navigating.search) : current);
}

export function writeSearchState(state: SearchState): URLSearchParams {
  const p = new URLSearchParams();
  if (state.view === "map") p.set("view", "map");
  if (state.category) p.set("cat", state.category);
  if (state.saved) p.set("saved", "1");
  if (state.rainOk) p.set("rain", "1");
  if (state.near) p.set("near", state.near);
  if (state.includeHidden) p.set("hidden", "1");
  if (state.query) p.set("q", state.query);
  if (state.view === "list" && state.pages > 1) p.set("pages", String(state.pages));
  return p;
}

/** API の検索条件に変換する（一覧と地図で同じ条件を使う） */
export function toApiParams(state: SearchState, page: number): URLSearchParams {
  const p = new URLSearchParams({
    saved: String(state.saved),
    rain: state.rainOk ? "ok" : "any",
    include_hidden: String(state.includeHidden),
    limit: String(DEFAULT_PAGE_SIZE),
    offset: String(page * DEFAULT_PAGE_SIZE),
  });
  if (state.category) p.set("category", state.category);
  if (state.near) p.set("distance", state.near);
  if (state.query) p.set("q", state.query);
  return p;
}

/** 入力された検索文字列を、URL・API に載せる形にする（前後の空白を除き、長さを API の上限に収める） */
export function normalizeQueryInput(raw: string): string {
  return raw.trim().slice(0, MAX_QUERY_LENGTH).trim();
}

export function toMapApiParams(state: SearchState): URLSearchParams {
  const p = toApiParams(state, 0);
  p.delete("limit");
  p.delete("offset");
  return p;
}

/** 地図の表示位置を覚えるキー（検索条件ごと。ページ数・表示形式は含めない） */
export function mapViewKey(state: SearchState): string {
  return writeSearchState({ ...state, view: "list", pages: 1 }).toString();
}

export interface ActiveCondition {
  label: string;
  reset: Partial<SearchState>;
}

/** 適用中の条件（結果ゼロのときに、どれを外すか選べるようにする） */
export function activeConditions(state: SearchState): ActiveCondition[] {
  const out: ActiveCondition[] = [];
  if (state.query) out.push({ label: state.query, reset: { query: "" } });
  if (state.category) {
    out.push({ label: CATEGORIES.find((c) => c.id === state.category)?.label ?? "カテゴリ", reset: { category: null } });
  }
  if (state.saved) out.push({ label: "保存済み", reset: { saved: false } });
  if (state.rainOk) out.push({ label: "雨の日", reset: { rainOk: false } });
  if (state.near) out.push({ label: distanceLabel[state.near], reset: { near: null } });
  return out;
}

export const CLEARED: Partial<SearchState> = {
  category: null,
  saved: false,
  rainOk: false,
  near: null,
  includeHidden: false,
  query: "",
};
