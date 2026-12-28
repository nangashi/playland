import { itemGaps, type AdminItemFilter } from "../domain/admin";
import { publishStatuses } from "../domain/model";
import { normalizeQueryInput } from "./searchState";

/** 管理画面の一覧の絞り込み。URL に保持して、編集画面から戻ったときや再読み込みでも同じ一覧にする */
export function readAdminListState(params: URLSearchParams): AdminItemFilter {
  return {
    status: publishStatuses.find((s) => s === params.get("status")) ?? null,
    gap: itemGaps.find((g) => g === params.get("missing")) ?? null,
    query: normalizeQueryInput(params.get("q") ?? ""),
  };
}

export function writeAdminListState(state: AdminItemFilter): URLSearchParams {
  const p = new URLSearchParams();
  if (state.status) p.set("status", state.status);
  if (state.gap) p.set("missing", state.gap);
  const query = normalizeQueryInput(state.query);
  if (query) p.set("q", query);
  return p;
}

export const FROM_LIST = "from_list";

/** 一覧から開く画面の URL。直前の絞り込みを URL に持ち、再読み込みや PIN の入れ直しでも失わない */
export function withListReturn(path: string, state: AdminItemFilter): string {
  const search = writeAdminListState(state).toString();
  return search ? `${path}?${new URLSearchParams({ [FROM_LIST]: search })}` : path;
}

/** 開いた画面から戻る一覧の URL */
export function listReturnUrl(params: URLSearchParams): string {
  const search = writeAdminListState(readAdminListState(new URLSearchParams(params.get(FROM_LIST) ?? ""))).toString();
  return search ? `/admin/items?${search}` : "/admin/items";
}
