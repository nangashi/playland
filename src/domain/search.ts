import { z } from "zod";
import {
  transportModes,
  type BookmarkRecord,
  type HiddenRecord,
  type ItemRecord,
  type ItemTagRecord,
  type PlaceRecord,
  type TransportMode,
  type TransportPreferenceRecord,
  type TravelEstimateRecord,
} from "./model";
import { getCategory } from "./tags";
import { matchesAllTerms, searchTerms } from "./textMatch";
import { buildModeViews, matchingModes, type ModeView, type TransportSettings } from "./transport";
import { distanceFilters, matchesDistance } from "./trip";

/** ok=雨の日でも遊べるもの（一部だけ遊べるものを含む） */
export const rainFilters = ["any", "ok"] as const;
export type RainFilter = (typeof rainFilters)[number];

export const DEFAULT_PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;
/** 文字列検索の最大長 */
export const MAX_QUERY_LENGTH = 100;

const boolParam = z.enum(["true", "false"]).transform((v) => v === "true");
const modesParam = z
  .string()
  .transform((s) => [...new Set(s.split(",").filter((v) => v.length > 0))])
  .pipe(z.array(z.enum(transportModes)).min(1));

/** 一覧・地図で共有する検索条件 */
export const searchQuerySchema = z.object({
  /** カテゴリ（1 つ）。含まれるタグのどれかに当てはまれば一致 */
  category: z
    .string()
    .refine((id) => getCategory(id) !== undefined, { message: "未定義のカテゴリです" })
    .optional(),
  /** 家族で保存したものだけ */
  saved: boolParam.default(false),
  rain: z.enum(rainFilters).default("any"),
  modes: modesParam.optional(),
  max_minutes: z.coerce.number().int().min(1).max(600).optional(),
  /** 近さ（自宅からの直線距離） */
  distance: z.enum(distanceFilters).optional(),
  /** 家族で「興味なし」にしたものも表示する */
  include_hidden: boolParam.default(false),
  /**
   * 文字列検索。候補名・読み・場所名・場所の住所を対象に、空白で分けた語の AND 部分一致
   * （表記ゆれは textMatch で吸収。管理画面の候補一覧と同じ方式）
   */
  q: z.string().max(MAX_QUERY_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;
export type SearchQueryInput = z.input<typeof searchQuerySchema>;

const QUERY_KEYS = [
  "category",
  "saved",
  "rain",
  "modes",
  "max_minutes",
  "distance",
  "include_hidden",
  "q",
  "limit",
  "offset",
] as const;

export function parseSearchQuery(params: URLSearchParams) {
  const raw: Record<string, string> = {};
  for (const key of QUERY_KEYS) {
    const value = params.get(key);
    if (value !== null && value !== "") raw[key] = value;
  }
  return searchQuerySchema.safeParse(raw);
}

export interface SearchData {
  items: readonly ItemRecord[];
  itemTags: readonly ItemTagRecord[];
  bookmarks: readonly BookmarkRecord[];
  hidden: readonly HiddenRecord[];
  preferences: readonly TransportPreferenceRecord[];
  estimates: readonly TravelEstimateRecord[];
  settings: TransportSettings;
  /** 近さの判定（場所に保存した自宅からの距離）と、文字列検索（場所名・住所）に使う */
  places: readonly Pick<PlaceRecord, "id" | "name" | "address_text" | "home_distance_km">[];
}

export interface SearchEntry {
  item: ItemRecord;
  tag_ids: string[];
  saved: boolean;
  /** 家族で「興味なし」にした（include_hidden のときだけ true のものが含まれる） */
  hidden: boolean;
  /** 場所不明なら null */
  travel: ModeView[] | null;
  /** 移動条件で絞ったときに一致した手段 */
  matched_modes: TransportMode[] | null;
}

export interface SearchMatches {
  entries: SearchEntry[];
  /** 条件に合う「興味なし」の数（include_hidden でなく entries に含めないときも数える） */
  hidden_count: number;
}

export interface SearchResult extends SearchMatches {
  total: number;
}

/**
 * 公開中の常設スポットから条件に合うものを返す純粋関数。一覧と地図の両方がこれを使う。
 * - イベント（開催日のある候補）は次のフェーズまで対象外
 * - 値が決まっていないものは、その条件を選んだときは合わないとする
 * - 「興味なし」は include_hidden のときだけ、最後にまとめて含める
 * - 並び順は新着順・ID 順。雨の日を選んだときは「遊べる → 一部遊べる」の順にし、それぞれの中を新着順にする
 */
export function searchItems(data: SearchData, query: SearchQuery): SearchResult {
  const { entries, hidden_count } = searchAllEntries(data, query);
  return {
    entries: entries.slice(query.offset, query.offset + query.limit),
    total: entries.length,
    hidden_count,
  };
}

/** ページ分割せずに、条件に合うすべての候補を並び順どおりに返す（地図用） */
export function searchAllEntries(data: SearchData, query: SearchQuery): SearchMatches {
  const saved = new Set(data.bookmarks.map((b) => b.item_id));
  const hidden = new Set(data.hidden.map((h) => h.item_id));
  const tagsByItem = groupBy(data.itemTags, (t) => t.item_id);
  const places = new Map(data.places.map((p) => [p.id, p]));
  const category = query.category ? getCategory(query.category) : undefined;
  const travelModes =
    query.modes || query.max_minutes !== undefined ? new Set(query.modes ?? transportModes) : null;
  const terms = searchTerms(query.q ?? "");

  const entries: SearchEntry[] = [];
  let hiddenCount = 0;
  for (const item of data.items) {
    if (item.publish_status !== "published" || item.kind !== "spot") continue;
    const isSaved = saved.has(item.id);
    if (query.saved && !isSaved) continue;
    const place = item.place_id ? places.get(item.place_id) : undefined;
    if (!matchesAllTerms([item.title, item.title_reading, place?.name, place?.address_text], terms)) continue;

    const itemTagIds = (tagsByItem.get(item.id) ?? []).map((t) => t.tag_id);
    if (category && !itemTagIds.some((id) => category.tagIds.includes(id))) continue;
    if (query.rain === "ok" && item.rain_policy !== "ok" && item.rain_policy !== "conditional") continue;
    if (query.distance && !matchesDistance(place?.home_distance_km, query.distance)) continue;

    const travel = item.place_id
      ? buildModeViews(item.place_id, data.preferences, data.estimates, data.settings)
      : null;
    let matchedModes: TransportMode[] | null = null;
    if (travelModes) {
      matchedModes = matchingModes(travel, travelModes, query.max_minutes);
      if (matchedModes.length === 0) continue;
    }

    const isHidden = hidden.has(item.id);
    if (isHidden) hiddenCount++;
    if (isHidden && !query.include_hidden) continue;
    entries.push({
      item,
      tag_ids: itemTagIds.sort(),
      saved: isSaved,
      hidden: isHidden,
      travel,
      matched_modes: matchedModes,
    });
  }

  const rank = (e: SearchEntry) =>
    (e.hidden ? 2 : 0) + (query.rain === "ok" && e.item.rain_policy === "conditional" ? 1 : 0);
  entries.sort((a, b) => rank(a) - rank(b) || compareNewest(a, b));
  return { entries, hidden_count: hiddenCount };
}

function compareNewest(a: SearchEntry, b: SearchEntry): number {
  if (a.item.created_at !== b.item.created_at) return a.item.created_at < b.item.created_at ? 1 : -1;
  return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    let list = map.get(k);
    if (!list) map.set(k, (list = []));
    list.push(row);
  }
  return map;
}
