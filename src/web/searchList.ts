import type { ItemCard, ItemListResponse, MapItemsResponse } from "../domain/api";
import { DEFAULT_PAGE_SIZE } from "../domain/search";
import { toApiParams, type SearchState } from "./searchState";

/** 一覧に出す候補。前半が条件に合う候補、後半（visibleTotal 件目から）が「興味なしにした候補」 */
export interface LoadedList {
  items: ItemCard[];
  /** 後半を含めた全件数 */
  total: number;
  /** 条件に合う候補の数（興味なしを除く） */
  visibleTotal: number;
  /** 条件に合う「興味なし」の数（表示していなくても数える） */
  hiddenCount: number;
  /** 実際に読んだページ数 */
  pages: number;
}

/**
 * 「もっと見る」で読んだページも含めて取り直すことで、詳細から戻ったときに同じ一覧になる。
 * 合う候補がちょうどページの境目で終わるときは 1 ページ余分に読み、興味なしの候補が必ず見えるようにする。
 */
export async function loadList(
  state: SearchState,
  fetchPage: (params: URLSearchParams) => Promise<ItemListResponse>,
): Promise<LoadedList> {
  const results = await Promise.all(Array.from({ length: state.pages }, (_, i) => fetchPage(toApiParams(state, i))));
  const { total, hidden_count: hiddenCount } = results[0]!;
  const visibleTotal = state.includeHidden ? total - hiddenCount : total;
  if (state.includeHidden && hiddenCount > 0 && state.pages * DEFAULT_PAGE_SIZE === visibleTotal) {
    results.push(await fetchPage(toApiParams(state, state.pages)));
  }
  return { items: results.flatMap((r) => r.items), total, visibleTotal, hiddenCount, pages: results.length };
}

/** 画面が読み込んだもの。一覧なら items、地図なら map に候補が入る */
export interface SearchCards {
  items: ItemCard[];
  map: MapItemsResponse | null;
  hiddenCount: number;
}

export type CardChange = Partial<Pick<ItemCard, "saved" | "hidden">>;

/** この画面で押した保存・興味なし。押したときに見ていたデータ（base）にだけ重ねる */
export interface CardEdits {
  base: SearchCards;
  changes: ReadonlyMap<string, CardChange>;
}

export function addEdit(edits: CardEdits | null, base: SearchCards, itemId: string, change: CardChange): CardEdits {
  const changes = new Map(edits?.base === base ? edits.changes : []);
  changes.set(itemId, { ...changes.get(itemId), ...change });
  return { base, changes };
}

/** 読み込んだデータに、その場の変更を重ねる。別のデータへの変更は、読み直した値に含まれるので使わない */
export function applyEdits(data: SearchCards, edits: CardEdits | null): SearchCards {
  if (edits?.base !== data) return { items: data.items, map: data.map, hiddenCount: data.hiddenCount };
  let hiddenCount = data.hiddenCount;
  const patch = (item: ItemCard): ItemCard => {
    const next = { ...item, ...edits.changes.get(item.id) };
    hiddenCount += Number(next.hidden) - Number(item.hidden);
    return next;
  };
  const items = data.items.map(patch);
  const map = data.map && {
    ...data.map,
    venues: data.map.venues.map((v) => ({ ...v, items: v.items.map(patch) })),
  };
  return { items, map, hiddenCount };
}

/** 興味なしを隠したあとに必要なページ数（読み終えた、合う候補の分だけにする） */
export function pagesWithoutHidden(visibleTotal: number): number {
  return Math.max(1, Math.ceil(visibleTotal / DEFAULT_PAGE_SIZE));
}
