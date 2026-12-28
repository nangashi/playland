import type { Map as MapLibreMap, MapSourceDataEvent, StyleSpecification, VectorTileSource } from "maplibre-gl";
import { GSI_STYLE, isStyle, localizeStyle, OPENFREEMAP_STYLE_URL } from "./tiles";

/** スタイルの取得と、その後の最初のタイルを、それぞれ待つ時間 */
export const LOAD_TIMEOUT_MS = 8000;
/** タイルが 1 枚も読めないときに、読み直すまでの間隔 */
export const TILE_RETRY_MS = 2000;
/** タイルが 1 枚も読めないまま、この回数続けて失敗したら切り替える */
export const MAX_TILE_FAILURES = 3;

/** 画面が裏に回っているかを知るための、document の一部 */
export interface PageVisibility {
  readonly hidden: boolean;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/**
 * OpenFreeMap の背景を読み込み、使えなければ地理院の地図に切り替える。
 * - スタイルが取れない・時間がかかりすぎる・壊れている・ベクタータイルを使っていない → すぐ切り替える
 * - ベクタータイルが 1 枚も読めない → 読み直し、失敗が続くか時間が過ぎたら切り替える（1 枚でも読めたら、以後は切り替えない）
 * 背景だけを差し替えるので、表示位置とピンはそのまま残る。一度切り替えたら戻さない。
 * 画面が裏に回っている間と、WebGL の描画環境が失われている間は、タイルを読まないので時間を数えない。
 * 戻り値は後片付け（地図を消す前に呼ぶ）。
 */
export function startOpenFreeMap(map: MapLibreMap, page: PageVisibility): () => void {
  const abort = new AbortController();
  let finished = false;
  let styleLoaded = false;
  let contextLost = false;
  /** 今使うべきスタイル（取得が終わるまでは null） */
  let current: StyleSpecification | null = null;
  let vectorSources = new Map<string, { url: string | undefined; layers: string[] }>();
  let failures = 0;
  /** 読み直しを待っているソース */
  let retrySource: string | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const paused = () => page.hidden || contextLost;

  function clearTimers() {
    if (deadline !== null) clearTimeout(deadline);
    if (retryTimer !== null) clearTimeout(retryTimer);
  }

  /** 時間を数え直す（始め・スタイルの適用後・表に戻ったとき） */
  function restartTimers() {
    clearTimers();
    if (finished || paused()) return;
    deadline = setTimeout(onDeadline, LOAD_TIMEOUT_MS);
    if (retrySource !== null) retryTimer = setTimeout(retry, TILE_RETRY_MS);
  }

  function apply(style: StyleSpecification) {
    current = style;
    styleLoaded = false;
    // 描画環境が失われている間に入れても、復帰時に前のスタイルで上書きされる。復帰してから入れる
    if (!contextLost) map.setStyle(style, { diff: false });
  }

  /** 監視を終える（成功・切り替え・後片付けのどれでも） */
  function finish() {
    finished = true;
    abort.abort();
    clearTimers();
    page.removeEventListener("visibilitychange", restartTimers);
    map.off("style.load", onStyleLoad);
    map.off("sourcedata", onSourceData);
    map.off("error", onError);
  }

  function fallBack(reason: unknown) {
    if (finished) return;
    finish();
    console.warn("OpenFreeMap を使えないため、地理院の地図に切り替えます", reason);
    apply(GSI_STYLE);
  }

  function onDeadline() {
    if (hasTile()) finish();
    else fallBack(new Error(current ? "tile timeout" : "style timeout"));
  }

  function onContextLost() {
    contextLost = true;
    clearTimers();
  }

  function onContextRestored() {
    contextLost = false;
    // 読み込みの途中で失われると MapLibre は元に戻せないので、入れ直す
    if (current) apply(current);
    restartTimers();
  }

  function onStyleLoad() {
    styleLoaded = true;
  }

  /**
   * 中身のあるベクタータイルが 1 枚でも読めたか。タイルがない（404）ときも読み込み済みの通知は来るので、
   * 通知ではなく、地物を取り出せるかで判断する（海だけの場所にも海の地物はある）。
   */
  function hasTile(): boolean {
    if (!map.getStyle()) return false;
    for (const [id, { layers }] of vectorSources) {
      if (layers.some((sourceLayer) => map.querySourceFeatures(id, { sourceLayer }).length > 0)) return true;
    }
    return false;
  }

  function onSourceData(e: MapSourceDataEvent) {
    if (e.tile && vectorSources.has(e.sourceId) && hasTile()) finish();
  }

  function onError(e: { error: unknown; sourceId?: string }) {
    // スタイルの内容が壊れていると、読み込みが終わらないままになる
    if (!styleLoaded) return fallBack(e.error);
    const sourceId = e.sourceId;
    if (sourceId === undefined || !vectorSources.has(sourceId)) return;
    // 読み直しを待つ間の失敗は、同じ回の失敗とみなす（一度に何枚失敗しても 1 回）
    if (retrySource !== null) return;
    // 裏に回っている間の失敗は数えず、表に戻ってから読み直す
    if (!paused() && ++failures >= MAX_TILE_FAILURES) return fallBack(e.error);
    retrySource = sourceId;
    if (!paused()) retryTimer = setTimeout(retry, TILE_RETRY_MS);
  }

  function retry() {
    const sourceId = retrySource;
    retrySource = null;
    // スタイルがない間（描画環境が失われたときなど）に getSource を呼ぶと例外になる
    if (sourceId === null || !map.getStyle()) return;
    const url = vectorSources.get(sourceId)?.url;
    // MapLibre は失敗したタイル（とタイル情報）を自分では読み直さない。URL を入れ直すと両方を読み直す
    if (url !== undefined) map.getSource<VectorTileSource>(sourceId)?.setUrl(url);
    else map.refreshTiles(sourceId);
  }

  async function load() {
    try {
      const res = await fetch(OPENFREEMAP_STYLE_URL, { signal: abort.signal });
      if (!res.ok) throw new Error(`style ${res.status}`);
      const json: unknown = await res.json();
      if (finished) return;
      if (!isStyle(json)) throw new Error("invalid style");
      const style = localizeStyle(json);
      vectorSources = vectorSourcesOf(style);
      if (vectorSources.size === 0) throw new Error("no vector source");
      map.on("style.load", onStyleLoad);
      map.on("sourcedata", onSourceData);
      map.on("error", onError);
      apply(style);
      restartTimers();
    } catch (e) {
      fallBack(e);
    }
  }

  page.addEventListener("visibilitychange", restartTimers);
  // 失われている間に切り替えが決まることもあるので、この 2 つは監視を終えても残す
  map.on("webglcontextlost", onContextLost);
  map.on("webglcontextrestored", onContextRestored);
  restartTimers();
  void load();

  return () => {
    if (!finished) finish();
    map.off("webglcontextlost", onContextLost);
    map.off("webglcontextrestored", onContextRestored);
  };
}

/** ベクタータイルのソースと、そこから描いているレイヤーの名前 */
function vectorSourcesOf(style: StyleSpecification): Map<string, { url: string | undefined; layers: string[] }> {
  const sources = new Map<string, { url: string | undefined; layers: string[] }>();
  for (const [id, source] of Object.entries(style.sources)) {
    if (source.type !== "vector") continue;
    const layers = new Set<string>();
    for (const layer of style.layers) {
      if ("source" in layer && layer.source === id && layer["source-layer"]) layers.add(layer["source-layer"]);
    }
    sources.set(id, { url: source.url, layers: [...layers] });
  }
  return sources;
}
