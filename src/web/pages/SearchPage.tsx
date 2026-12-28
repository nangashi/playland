import { Component, lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLoaderData, useNavigation, useSearchParams, type LoaderFunctionArgs } from "react-router";
import type { ItemCard as ItemCardData, MapItemsResponse } from "../../domain/api";
import { fetchItems, fetchMapItems, fetchSettings } from "../api";
import { AppTitle } from "../components/AppTitle";
import { FilterBar } from "../components/FilterBar";
import { HidePendingContext } from "../components/HideButton";
import { ItemCard } from "../components/ItemCard";
import { MainTabs } from "../components/MainTabs";
import { addEdit, applyEdits, loadList, pagesWithoutHidden, type CardChange, type CardEdits } from "../searchList";
import {
  activeConditions,
  CLEARED,
  MAX_PAGES,
  mapViewKey,
  readSearchState,
  targetSearchState,
  toMapApiParams,
  writeSearchState,
  type SearchState,
} from "../searchState";

// 地図のライブラリは地図を開いたときだけ読み込む
const MapView = lazy(() => import("../map/MapView").then((m) => ({ default: m.MapView })));

export async function searchLoader({ request }: LoaderFunctionArgs) {
  const state = readSearchState(new URL(request.url).searchParams);
  const settings = await fetchSettings(request.signal);
  if (state.view === "map") {
    const map = await fetchMapItems(toMapApiParams(state), request.signal);
    return {
      state,
      settings,
      items: [] as ItemCardData[],
      total: map.total,
      visibleTotal: state.includeHidden ? map.total - map.hidden_count : map.total,
      hiddenCount: map.hidden_count,
      pages: 1,
      map,
    };
  }
  const list = await loadList(state, (params) => fetchItems(params, request.signal));
  return { state, settings, ...list, map: null };
}

export function SearchPage() {
  const data = useLoaderData<typeof searchLoader>();
  const { state } = data;
  const [searchParams, setSearchParams] = useSearchParams();
  const navigation = useNavigation();
  const target = targetSearchState(navigation.location, searchParams);
  const [edits, setEdits] = useState<CardEdits | null>(null);
  const { items, map, hiddenCount } = useMemo(() => applyEdits(data, edits), [data, edits]);
  // 保存の失敗で元に戻すときなど、あとから呼ばれても今のデータに重ねる
  const latestData = useRef(data);
  useEffect(() => {
    latestData.current = data;
  }, [data]);
  const [pendingHides, setPendingHides] = useState(0);
  const [notifyPending] = useState(() => (delta: number) => setPendingHides((n) => n + delta));
  // 読み込み中と、興味なしの保存中は読み直さない（保存前の値で件数や並びが巻き戻らないように）
  const reloadDisabled = navigation.state !== "idle" || pendingHides > 0;

  function update(next: Partial<SearchState>, options: { keepPages?: boolean } = {}) {
    const merged = { ...target, ...next, pages: options.keepPages ? (next.pages ?? target.pages) : 1 };
    setSearchParams(writeSearchState(merged), { replace: options.keepPages, preventScrollReset: options.keepPages });
  }

  // 保存・興味なしを変えても、その場ではカードを消さない（押した場所から消えないように）
  function patchItem(itemId: string, change: CardChange) {
    setEdits((current) => addEdit(current, latestData.current, itemId, change));
  }
  const onSavedChange = (itemId: string, saved: boolean) => patchItem(itemId, { saved });
  const onHiddenChange = (itemId: string, hidden: boolean) => patchItem(itemId, { hidden });

  const conditions = activeConditions(state);
  const readAllVisible = items.length >= data.visibleTotal;
  const hasMore = items.length < data.total && data.pages < MAX_PAGES;

  // 読み込み済みの一覧・地図とスクロール位置を保ったまま、末尾（地図ではピン）に足す・外す
  const hiddenToggle = (state.includeHidden ? data.hiddenCount : hiddenCount) > 0 && (
    <button
      type="button"
      className="more-button hidden-toggle"
      disabled={reloadDisabled}
      aria-expanded={state.includeHidden}
      onClick={() =>
        update(
          state.includeHidden
            ? { includeHidden: false, pages: pagesWithoutHidden(data.visibleTotal) }
            : { includeHidden: true },
          { keepPages: true },
        )
      }
    >
      {state.includeHidden ? "興味なしにした候補を隠す" : `興味なしにした候補も見る（${hiddenCount}件）`}
    </button>
  );
  const renderCard = (item: ItemCardData) => (
    <div key={item.id} className="card-slot">
      <ItemCard item={item} onSavedChange={onSavedChange} onHiddenChange={onHiddenChange} />
    </div>
  );

  return (
    <HidePendingContext value={notifyPending}>
      <main className="page">
        <header className="topbar">
          <AppTitle />
          <MainTabs />
          <Link to="/admin" className="topbar-link">
            管理
          </Link>
        </header>

        <FilterBar state={target} settings={data.settings} onChange={update} />

        <div className="result-bar">
          <div className="result-count">
            <span aria-live="polite">
              <strong>{data.visibleTotal}</strong> 件
            </span>
            {(conditions.length > 0 || state.includeHidden) && (
              <button type="button" className="text-button" onClick={() => update(CLEARED)}>
                条件をクリア
              </button>
            )}
          </div>
          <div className="view-toggle" role="group" aria-label="表示形式">
            <button
              type="button"
              className={state.view === "list" ? "is-active" : ""}
              aria-pressed={state.view === "list"}
              onClick={() => update({ view: "list" })}
            >
              リスト
            </button>
            <button
              type="button"
              className={state.view === "map" ? "is-active" : ""}
              aria-pressed={state.view === "map"}
              onClick={() => update({ view: "map" })}
            >
              地図
            </button>
          </div>
        </div>

        {data.visibleTotal === 0 && <EmptyResult state={state} hasHidden={hiddenCount > 0} onChange={update} />}

        {state.view === "map" ? (
          <>
            {hiddenToggle}
            {map && data.total > 0 && (
              <>
                <MapNotes map={map} onShowList={() => update({ view: "list" })} />
                <MapBoundary onShowList={() => update({ view: "list" })}>
                  <Suspense fallback={<div className="map map-loading">地図を読み込んでいます…</div>}>
                    <MapView
                      venues={map.venues}
                      viewKey={mapViewKey(state)}
                      onSavedChange={onSavedChange}
                      onHiddenChange={onHiddenChange}
                    />
                  </Suspense>
                </MapBoundary>
              </>
            )}
          </>
        ) : (
          <>
            <div className="card-list">{items.slice(0, data.visibleTotal).map(renderCard)}</div>
            {readAllVisible && hiddenToggle}
            {items.length > data.visibleTotal && (
              <>
                <h2 className="group-heading">興味なしにした候補</h2>
                <div className="card-list">{items.slice(data.visibleTotal).map(renderCard)}</div>
              </>
            )}
            {hasMore && (
              <button
                type="button"
                className="more-button"
                disabled={reloadDisabled}
                onClick={() => update({ pages: data.pages + 1 }, { keepPages: true })}
              >
                もっと見る（残り {(readAllVisible ? data.total : data.visibleTotal) - items.length} 件）
              </button>
            )}
            {items.length < data.total && !hasMore && (
              <p className="result-note">{items.length} 件まで表示しています。条件を絞ってください。</p>
            )}
          </>
        )}
      </main>
    </HidePendingContext>
  );
}

/** 地図に出せない候補・出さなかった場所を必ず知らせる（地図のために候補を消さない） */
function MapNotes({ map, onShowList }: { map: MapItemsResponse; onShowList: () => void }) {
  if (map.unpositioned === 0 && map.omitted_venues === 0) return null;
  return (
    <div className="notice">
      {map.unpositioned > 0 && (
        <p>
          位置が未登録のため地図に表示できない候補が {map.unpositioned} 件あります。
          <button type="button" className="text-button" onClick={onShowList}>
            リストで見る
          </button>
        </p>
      )}
      {map.omitted_venues > 0 && (
        <p>
          地図には {map.max_markers} か所まで表示しています（残り {map.omitted_venues} か所）。条件を絞るか、リストで確認してください。
        </p>
      )}
    </div>
  );
}

/** 地図の読み込み・表示に失敗しても、一覧と保存は使えるようにする */
class MapBoundary extends Component<{ children: ReactNode; onShowList: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("map failed", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="empty">
        <p>地図を表示できませんでした。</p>
        <button type="button" className="secondary-button" onClick={this.props.onShowList}>
          リストで見る
        </button>
      </div>
    );
  }
}

/** 条件を勝手に外さず、どれを外すかを選べるようにする */
function EmptyResult({
  state,
  hasHidden,
  onChange,
}: {
  state: SearchState;
  hasHidden: boolean;
  onChange: (next: Partial<SearchState>) => void;
}) {
  const conditions = activeConditions(state);
  if (conditions.length === 0) {
    return (
      <p className="empty">{hasHidden ? "候補はすべて興味なしにしています。" : "まだ候補が登録されていません。"}</p>
    );
  }
  return (
    <div className="empty">
      <p>条件に合う候補がありません。外す条件を選んでください。</p>
      <div className="chip-wrap is-centered">
        {conditions.map((c) => (
          <button key={c.label} type="button" className="chip" onClick={() => onChange(c.reset)}>
            「{c.label}」を外す
          </button>
        ))}
      </div>
    </div>
  );
}
