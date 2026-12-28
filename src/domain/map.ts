import type { PlaceRecord } from "./model";
import type { SearchEntry } from "./search";

/** 地図に一度に出すマーカー（会場）の上限。超えた場合はその旨を返す */
export const MAX_MAP_MARKERS = 500;

export interface VenueGroup<T> {
  place: Pick<PlaceRecord, "id" | "name" | "latitude" | "longitude" | "position_accuracy">;
  entries: T[];
}

export interface MarkerBuildResult<T> {
  venues: VenueGroup<T>[];
  /** 会場不明・座標なしで地図に出せない候補の数 */
  unpositioned: number;
  /** 上限を超えて地図に出さなかった会場の数 */
  omitted_venues: number;
}

/**
 * 検索結果を会場ごとのマーカーにまとめる。
 * - 同じ会場の常設スポット・イベントは 1 つのマーカーから選べるようにする
 * - 座標のない候補は除外せず、件数として返す（一覧への導線に使う）
 * - 並び順は検索結果の順を保つ（会場は、その会場で最初に現れた候補の順）
 */
export function buildVenueGroups<T extends Pick<SearchEntry, "item">>(
  entries: readonly T[],
  places: ReadonlyMap<string, VenueGroup<T>["place"]>,
  maxMarkers = MAX_MAP_MARKERS,
): MarkerBuildResult<T> {
  const groups = new Map<string, VenueGroup<T>>();
  let unpositioned = 0;
  for (const entry of entries) {
    const placeId = entry.item.place_id;
    const place = placeId ? places.get(placeId) : undefined;
    if (!place || place.latitude === null || place.longitude === null) {
      unpositioned++;
      continue;
    }
    let group = groups.get(place.id);
    if (!group) groups.set(place.id, (group = { place, entries: [] }));
    group.entries.push(entry);
  }
  const all = [...groups.values()];
  return {
    venues: all.slice(0, maxMarkers),
    unpositioned,
    omitted_venues: Math.max(0, all.length - maxMarkers),
  };
}

export interface ScreenPoint {
  id: string;
  x: number;
  y: number;
}

export interface PointCluster {
  ids: string[];
  x: number;
  y: number;
}

/**
 * 画面上で近すぎるマーカー（別々の会場）をまとめる。同じ会場の束ねとは別の処理。
 * 入力順に、既存のまとまりの中心から radius 以内なら加え、なければ新しいまとまりにする。
 */
export function clusterScreenPoints(points: readonly ScreenPoint[], radius: number): PointCluster[] {
  const clusters: (PointCluster & { sx: number; sy: number })[] = [];
  for (const p of points) {
    const hit = clusters.find((c) => Math.hypot(c.x - p.x, c.y - p.y) <= radius);
    if (hit) {
      hit.ids.push(p.id);
      hit.sx += p.x;
      hit.sy += p.y;
      hit.x = hit.sx / hit.ids.length;
      hit.y = hit.sy / hit.ids.length;
    } else {
      clusters.push({ ids: [p.id], x: p.x, y: p.y, sx: p.x, sy: p.y });
    }
  }
  return clusters.map(({ ids, x, y }) => ({ ids, x, y }));
}

/**
 * 経度・緯度を、地図全体の左上を原点にした px に直す（ウェブメルカトル、ズーム 0 で全体が 512px）。
 * 画面の位置と違い、地図を動かしても値が変わらないので、まとまりの分け方が移動で変わらない。
 */
export function worldPoint(longitude: number, latitude: number, zoom: number): { x: number; y: number } {
  const size = 512 * 2 ** zoom;
  const sin = Math.sin((latitude * Math.PI) / 180);
  return {
    x: ((longitude + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}

/** worldPoint の逆（[経度, 緯度]） */
export function worldPointToLngLat(x: number, y: number, zoom: number): [number, number] {
  const size = 512 * 2 ** zoom;
  return [(x / size) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / size))) * 180) / Math.PI];
}

/** 画面上の四角（px） */
export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LabelCandidate {
  id: string;
  /** ピンそのものの範囲 */
  pin: ScreenRect;
  /** 名前を出すときの範囲 */
  label: ScreenRect;
  selected: boolean;
}

function overlaps(a: ScreenRect, b: ScreenRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * ピンの下に名前を出す場所を選ぶ。名前どうし、名前とほかのピン（obstacles はまとまりなど）が重なるなら出さない。
 * 選択中の名前を先に決め、ほかのピンに重なっても出す（選んだ場所の名前が消えないように）。残りは入力順。
 */
export function chooseVisibleLabels(
  candidates: readonly LabelCandidate[],
  obstacles: readonly ScreenRect[] = [],
): Set<string> {
  const visible = new Set<string>();
  const placed: ScreenRect[] = [];
  const ordered = [...candidates.filter((c) => c.selected), ...candidates.filter((c) => !c.selected)];
  for (const c of ordered) {
    if (placed.some((r) => overlaps(r, c.label))) continue;
    if (!c.selected) {
      if (obstacles.some((r) => overlaps(r, c.label))) continue;
      if (candidates.some((other) => other.id !== c.id && overlaps(other.pin, c.label))) continue;
    }
    visible.add(c.id);
    placed.push(c.label);
  }
  return visible;
}
