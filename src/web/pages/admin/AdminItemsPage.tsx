import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useLoaderData, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { countGaps, countStatuses, filterAdminItems, gapsOf, itemGaps, type AdminItemFilter, type ItemGap } from "../../../domain/admin";
import type { AdminItemSummary } from "../../../domain/api";
import type { PublishStatus } from "../../../domain/model";
import { MAX_QUERY_LENGTH } from "../../../domain/search";
import { readAdminListState, withListReturn, writeAdminListState } from "../../adminListState";
import { fetchAdminItems } from "../../api";
import { normalizeQueryInput } from "../../searchState";
import { AdminFrame, inboxUrl, requireParentSession, STATUS_LABEL } from "./common";

export async function adminItemsLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  return fetchAdminItems(args.request.signal);
}

const STATUS_CHOICES = [null, "published", "draft", "hidden"] as const;
const STATUS_TAG: Record<PublishStatus, string> = { draft: "tag tag-warn", published: "tag tag-ok", hidden: "tag tag-muted" };
const GAP_LABEL: Record<ItemGap, string> = {
  rain: "雨の日が決まっていない",
  position: "地図の位置なし",
  tags: "種類が決まっていない",
  photo: "写真なし",
};

export function AdminItemsPage() {
  const { items } = useLoaderData<typeof adminItemsLoader>();
  const [params, setParams] = useSearchParams();
  const saved = readAdminListState(params);
  // 日本語の変換中でも入力が崩れないように、入力欄の値は URL と別に持つ
  const [query, setQuery] = useState(saved.query);
  // 自分が最後に URL に書いた検索語。URL がこれと違えば外からの変更（戻る・タブを押したとき）なので、入力欄を合わせる
  const written = useRef(saved.query);
  const timer = useRef<number | undefined>(undefined);
  const composing = useRef(false);
  const allRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (saved.query === written.current) return;
    clearTimeout(timer.current);
    written.current = saved.query;
    setQuery(saved.query);
  }, [saved.query]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const filter: AdminItemFilter = { ...saved, query };
  const shown = filterAdminItems(items, filter);
  const statusCounts = countStatuses(items, filter);
  const gapCounts = countGaps(items, filter);
  const gaps = itemGaps.filter((g) => gapCounts[g] > 0 || filter.gap === g);

  function select(next: Partial<AdminItemFilter>) {
    clearTimeout(timer.current);
    written.current = normalizeQueryInput(query);
    setParams(writeAdminListState({ ...filter, ...next }), { preventScrollReset: true });
  }

  function toggleGap(gap: ItemGap) {
    // 0 件のチップは外すと消えるので、フォーカスを残る場所へ移す
    if (filter.gap === gap && gapCounts[gap] === 0) allRef.current?.focus();
    select({ gap: filter.gap === gap ? null : gap });
  }

  /** 検索語を URL に書く。履歴は増やさない */
  function writeQuery(value: string) {
    clearTimeout(timer.current);
    const next = normalizeQueryInput(value);
    if (next === written.current) return;
    written.current = next;
    setParams((prev) => writeAdminListState({ ...readAdminListState(prev), query: next }), {
      replace: true,
      preventScrollReset: true,
    });
  }

  /** 続けて書き換えるとブラウザに断られることがあるため、入力が止まるまで待ってまとめる */
  function writeQueryLater(value: string) {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => writeQuery(value), 300);
  }
  // 待っている間に画面を移るときは、ブラウザの「戻る」でも検索語が残るように先に書く
  const flush = () => writeQuery(query);

  return (
    <AdminFrame
      title="お出かけ先"
      action={
        <Link to={withListReturn("/admin/new", filter)} className="secondary-button" onClick={flush}>
          ＋ お出かけ先を追加
        </Link>
      }
    >
      <div className="admin-list-tools">
        <div className="chip-wrap" role="group" aria-label="公開の状態">
          {STATUS_CHOICES.map((s) => (
            <button
              key={s ?? "all"}
              type="button"
              ref={s === null ? allRef : undefined}
              aria-pressed={filter.status === s}
              className={filter.status === s ? "chip is-active" : "chip"}
              onClick={() => filter.status !== s && select({ status: s })}
            >
              {s ? STATUS_LABEL[s] : "すべて"} {statusCounts[s ?? "all"]}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="admin-search"
          value={query}
          maxLength={MAX_QUERY_LENGTH}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!composing.current) writeQueryLater(e.target.value);
          }}
          onCompositionStart={() => {
            composing.current = true;
            clearTimeout(timer.current);
          }}
          onCompositionEnd={(e) => {
            composing.current = false;
            writeQueryLater(e.currentTarget.value);
          }}
          onBlur={flush}
          placeholder="名前・読み・場所・住所でさがす"
          aria-label="名前・読み・場所・住所でさがす"
        />
        {gaps.length > 0 && (
          <div className="chip-wrap" role="group" aria-label="足りないもの">
            {gaps.map((g) => (
              <button
                key={g}
                type="button"
                aria-pressed={filter.gap === g}
                className={filter.gap === g ? "chip is-active" : "chip"}
                onClick={() => toggleGap(g)}
              >
                {GAP_LABEL[g]} {gapCounts[g]}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 読み上げられるように、要素は常に置いて中身だけを替える */}
      <p className="result-note" aria-live="polite">
        {shown.length}件を表示
      </p>
      {items.length === 0 ? (
        <p className="muted">まだお出かけ先がありません。「＋ お出かけ先を追加」から追加できます。</p>
      ) : shown.length === 0 ? (
        <p className="muted">条件に合うお出かけ先がありません。</p>
      ) : (
        <ul className="admin-list">
          {shown.map((item) => (
            <li key={item.id}>
              <ItemRow item={item} filter={filter} onOpen={flush} />
            </li>
          ))}
        </ul>
      )}
    </AdminFrame>
  );
}

/** 1 件。行全体が 1 つのリンクなので、中にリンクやボタンを入れない。{" "} は、読み上げで文字がつながらないように置く */
function ItemRow({ item, filter, onOpen }: { item: AdminItemSummary; filter: AdminItemFilter; onOpen: () => void }) {
  const to =
    item.publish_status === "draft" ? inboxUrl(item.id) : withListReturn(`/admin/items/${encodeURIComponent(item.id)}`, filter);
  // 場所の名前がお出かけ先と同じなら、繰り返さずに住所を出す
  const place = item.place_name === item.title ? item.place_address : (item.place_name ?? item.place_address);
  const gaps = gapsOf(item);
  return (
    <Link to={to} className="admin-row" onClick={onOpen}>
      <span className="admin-row-title">{item.title}</span>{" "}
      <span className="admin-row-sub">
        <span className={STATUS_TAG[item.publish_status]}>{STATUS_LABEL[item.publish_status]}</span>{" "}
        {place && <span className="admin-row-place">{place}</span>}
      </span>{" "}
      {gaps.length > 0 && (
        <span className="admin-row-sub">
          {gaps.map((g) => (
            <Fragment key={g}>
              <span className="tag tag-warn">{GAP_LABEL[g]}</span>{" "}
            </Fragment>
          ))}
        </span>
      )}
    </Link>
  );
}
