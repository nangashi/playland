import type { Map as MapLibreMap, MapSourceDataEvent, StyleSpecification, VectorTileSource } from "maplibre-gl";
import { GSI_STYLE, isStyle, localizeStyle, OPENFREEMAP_STYLE_URL } from "./tiles";

/** スタイルの取得を待つ時間 */
export const STYLE_TIMEOUT_MS = 8000;
/** タイルが 1 枚も読めないときに、読み直すまでの間隔 */
export const TILE_RETRY_MS = 2000;
/** タイルが 1 枚も読めないまま、この回数続けて失敗したら切り替える */
export const MAX_TILE_FAILURES = 3;

/**
 * OpenFreeMap の背景を読み込み、使えなければ地理院の地図に切り替える。
 * - スタイルが取れない・時間がかかりすぎる・壊れている → すぐ切り替える
 * - ベクタータイルが 1 枚も読めない → 読み直し、失敗が続いたら切り替える（1 枚でも読めたら、以後は切り替えない）
 * 背景だけを差し替えるので、表示位置とピンはそのまま残る。一度切り替えたら戻さない。
 * 戻り値は後片付け（地図を消す前に呼ぶ）。
 */
export function startOpenFreeMap(map: MapLibreMap): () => void {
  const abort = new AbortController();
  let finished = false;
  let styleLoaded = false;
  let vectorSources = new Map<string, string | undefined>();
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const styleTimer = setTimeout(() => fallBack(new Error("style timeout")), STYLE_TIMEOUT_MS);

  /** 監視を終える（成功・切り替え・後片付けのどれでも） */
  function finish() {
    finished = true;
    abort.abort();
    clearTimeout(styleTimer);
    if (retryTimer !== null) clearTimeout(retryTimer);
    map.off("style.load", onStyleLoad);
    map.off("sourcedata", onSourceData);
    map.off("error", onError);
  }

  function fallBack(reason: unknown) {
    if (finished) return;
    finish();
    console.warn("OpenFreeMap を使えないため、地理院の地図に切り替えます", reason);
    map.setStyle(GSI_STYLE, { diff: false });
  }

  function onStyleLoad() {
    styleLoaded = true;
  }

  function onSourceData(e: MapSourceDataEvent) {
    // タイルが 1 枚でも読めれば使えると判断する
    if (e.tile && vectorSources.has(e.sourceId)) finish();
  }

  function onError(e: { error: unknown; sourceId?: string }) {
    // スタイルの内容が壊れていると、読み込みが終わらないままになる
    if (!styleLoaded) return fallBack(e.error);
    const sourceId = e.sourceId;
    if (sourceId === undefined || !vectorSources.has(sourceId)) return;
    // 読み直しを待つ間の失敗は、同じ回の失敗とみなす（一度に何枚失敗しても 1 回）
    if (retryTimer !== null) return;
    if (++failures >= MAX_TILE_FAILURES) return fallBack(e.error);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      const url = vectorSources.get(sourceId);
      // MapLibre は失敗したタイル（とタイル情報）を自分では読み直さない。URL を入れ直すと両方を読み直す
      if (url !== undefined) map.getSource<VectorTileSource>(sourceId)?.setUrl(url);
      else map.refreshTiles(sourceId);
    }, TILE_RETRY_MS);
  }

  async function load() {
    try {
      const res = await fetch(OPENFREEMAP_STYLE_URL, { signal: abort.signal });
      if (!res.ok) throw new Error(`style ${res.status}`);
      const json: unknown = await res.json();
      if (finished) return;
      if (!isStyle(json)) throw new Error("invalid style");
      const style: StyleSpecification = localizeStyle(json);
      clearTimeout(styleTimer);
      vectorSources = new Map(
        Object.entries(style.sources).flatMap(([id, s]) => (s.type === "vector" ? [[id, s.url] as const] : [])),
      );
      map.on("style.load", onStyleLoad);
      map.on("sourcedata", onSourceData);
      map.on("error", onError);
      map.setStyle(style, { diff: false });
    } catch (e) {
      fallBack(e);
    }
  }
  void load();

  return () => {
    if (!finished) finish();
  };
}
