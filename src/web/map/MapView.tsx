import { LngLatBounds, Marker, type Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ItemCard as ItemCardData, MapVenue } from "../../domain/api";
import {
  chooseVisibleLabels,
  clusterScreenPoints,
  worldPoint,
  worldPointToLngLat,
  type LabelCandidate,
  type ScreenRect,
} from "../../domain/map";
import { ItemCard } from "../components/ItemCard";
import { createBaseMap } from "./baseMap";
import { createClusterMarker, createVenueMarker, PIN_SIZE, SELECTED_PIN_SIZE, type VenueMarker } from "./pin";

interface Props {
  venues: MapVenue[];
  /** 表示位置を覚えておくためのキー（検索条件ごと） */
  viewKey: string;
  onSavedChange: (itemId: string, saved: boolean) => void;
  onHiddenChange: (itemId: string, hidden: boolean) => void;
}

/** 近すぎる別々の会場をまとめる半径（px） */
const CLUSTER_RADIUS = 36;

/** まとまりの丸の半径（px） */
const CLUSTER_MARKER_RADIUS = 22;

/** 保存キー。v2: ズームの基準が変わった（Leaflet より 1 小さい）ので、以前の値は読まない */
const storageKey = (key: string) => `playland.map.v2:${key}`;

interface SavedView {
  lat: number;
  lng: number;
  zoom: number;
  selected: string[];
}

function loadView(key: string): SavedView | null {
  try {
    const raw = sessionStorage.getItem(storageKey(key));
    return raw ? (JSON.parse(raw) as SavedView) : null;
  } catch {
    return null;
  }
}

function saveView(key: string, view: SavedView) {
  try {
    sessionStorage.setItem(storageKey(key), JSON.stringify(view));
  } catch {
    // 保存できなくても地図は使える
  }
}

/**
 * アプリが持つ候補を独自マーカーで表示する地図。
 * - 同じ場所の候補は 1 つのマーカー（数字つき）にまとめる
 * - 画面上で近すぎる別々の場所は、丸い「まとまり」マーカーにし、押すと拡大する
 * - ピンの下に場所の名前を出す（重なるときは隠す）
 * - 選んだマーカーの候補は、地図の下端に重ねたカードで見る
 */
export function MapView({ venues, viewKey, onSavedChange, onHiddenChange }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  /** 描画中のピン（会場 ID ごと。まとまりは含めない） */
  const pinsRef = useRef(new Map<string, VenueMarker>());
  /** 描画中のまとまりの中心 [経度, 緯度] */
  const clustersRef = useRef<[number, number][]>([]);
  const saved = useMemo(() => loadView(viewKey), [viewKey]);
  const [selected, setSelected] = useState<string[]>(saved?.selected ?? []);
  const [zoom, setZoom] = useState<number | null>(null);
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);

  const venueById = useMemo(() => new Map(venues.map((v) => [v.place.id, v])), [venues]);

  // 地図の生成（1 回だけ）
  useEffect(() => {
    if (!containerRef.current) return;
    let base: ReturnType<typeof createBaseMap>;
    try {
      base = createBaseMap(
        containerRef.current,
        "openfreemap",
        saved
          ? { center: [saved.lng, saved.lat], zoom: saved.zoom }
          : venues.length > 0
            ? { bounds: boundsOf(venues), fitBoundsOptions: { padding: 40, maxZoom: 13 } }
            : {},
      );
    } catch (error) {
      setFailure({ error });
      return;
    }
    const { map, destroy } = base;
    mapRef.current = map;
    setZoom(map.getZoom());
    map.on("zoomend", () => setZoom(map.getZoom()));
    return () => {
      destroy();
      mapRef.current = null;
    };
    // 生成時の初期値だけを使う
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 表示位置と選択を覚えて、詳細から戻ったときに同じ場所へ
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const store = () => {
      const c = map.getCenter();
      saveView(viewKey, { lat: c.lat, lng: c.lng, zoom: map.getZoom(), selected });
    };
    store();
    map.on("moveend", store);
    return () => {
      map.off("moveend", store);
    };
  }, [viewKey, selected]);

  // マーカーの描画（ズームが変わるたびに近接をまとめ直す）
  useEffect(() => {
    const map = mapRef.current;
    if (!map || zoom === null) return;
    const markers: Marker[] = [];
    const pins = pinsRef.current;
    const points = venues.map((v) => ({
      id: v.place.id,
      ...worldPoint(v.place.longitude, v.place.latitude, zoom),
    }));
    for (const cluster of clusterScreenPoints(points, CLUSTER_RADIUS)) {
      const members = cluster.ids.map((id) => venueById.get(id)!).filter(Boolean);
      if (members.length === 1) {
        const v = members[0]!;
        const pin = createVenueMarker(
          v.place.name,
          v.items.length,
          v.items.some((i) => i.saved),
        );
        pin.element.addEventListener("click", () => setSelected([v.place.id]));
        pins.set(v.place.id, pin);
        markers.push(new Marker({ element: pin.element, anchor: "bottom" }).setLngLat(lngLatOf(v)).addTo(map));
      } else {
        const center = worldPointToLngLat(cluster.x, cluster.y, zoom);
        const element = createClusterMarker(members.length);
        element.addEventListener("click", () => {
          if (map.getZoom() >= map.getMaxZoom()) {
            // これ以上拡大できない（ほぼ同じ位置の別の会場）：まとめて選ぶ
            setSelected(members.map((m) => m.place.id));
            return;
          }
          // カードが出ているときは、カードに隠れない範囲に収める
          const bottom = 60 + (sheetRef.current?.offsetHeight ?? 0);
          map.fitBounds(boundsOf(members), {
            padding: { top: 60, right: 60, bottom, left: 60 },
            maxZoom: map.getMaxZoom(),
          });
        });
        clustersRef.current.push(center);
        markers.push(new Marker({ element }).setLngLat(center).addTo(map));
      }
    }
    return () => {
      for (const marker of markers) marker.remove();
      pins.clear();
      clustersRef.current = [];
    };
  }, [venues, venueById, zoom]);

  // 選択中の見た目と、名前の出し分け（ピンを描いた後と、地図を動かした後）
  useEffect(() => {
    const map = mapRef.current;
    if (!map || zoom === null) return;
    for (const [id, { element }] of pinsRef.current) {
      const isSelected = selected.includes(id);
      element.classList.toggle("is-selected", isSelected);
      element.setAttribute("aria-pressed", String(isSelected));
    }
    const updateLabels = () => {
      const candidates: LabelCandidate[] = [];
      for (const [id, { label }] of pinsRef.current) {
        const venue = venueById.get(id);
        if (!venue) continue;
        const isSelected = selected.includes(id);
        const p = map.project(lngLatOf(venue));
        const size = isSelected ? SELECTED_PIN_SIZE : PIN_SIZE;
        const half = label.offsetWidth / 2;
        candidates.push({
          id,
          pin: { left: p.x - size.width / 2, right: p.x + size.width / 2, top: p.y - size.height, bottom: p.y },
          label: { left: p.x - half, right: p.x + half, top: p.y, bottom: p.y + label.offsetHeight },
          selected: isSelected,
        });
      }
      const clusters = clustersRef.current.map((center): ScreenRect => {
        const p = map.project(center);
        const r = CLUSTER_MARKER_RADIUS;
        return { left: p.x - r, right: p.x + r, top: p.y - r, bottom: p.y + r };
      });
      const visible = chooseVisibleLabels(candidates, clusters);
      for (const [id, { label }] of pinsRef.current) label.classList.toggle("is-hidden", !visible.has(id));
    };
    updateLabels();
    map.on("moveend", updateLabels);
    return () => {
      map.off("moveend", updateLabels);
    };
  }, [venues, venueById, zoom, selected]);

  // 選んだピンがカードに隠れるなら、名前まで見える位置に地図を動かす
  useEffect(() => {
    const map = mapRef.current;
    const sheet = sheetRef.current;
    const venue = selected.map((id) => venueById.get(id)).find((v) => v !== undefined);
    if (!map || !sheet || !venue) return;
    const { clientWidth, clientHeight } = map.getContainer();
    const p = map.project(lngLatOf(venue));
    // 画面の外にあるピン（選んだ後に別の場所へ動かしたとき）は追いかけない
    if (p.x < 0 || p.x > clientWidth || p.y < 0 || p.y - SELECTED_PIN_SIZE.height > clientHeight) return;
    const labelHeight = pinsRef.current.get(venue.place.id)?.label.offsetHeight ?? CLUSTER_MARKER_RADIUS;
    const limit = clientHeight - sheet.offsetHeight - 16 - labelHeight;
    if (p.y > limit) map.panBy([0, p.y - limit]);
    // 選び直したときだけ動かす（保存などで候補が更新されても動かさない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  // effect の中の例外は、描画中に投げ直して MapBoundary の案内（リストで見る）に渡す
  if (failure) throw failure.error;

  const selectedVenues = selected.map((id) => venueById.get(id)).filter((v): v is MapVenue => v !== undefined);

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" role="region" aria-label="地図" />
      {selectedVenues.length > 0 && (
        <section ref={sheetRef} className="map-sheet" aria-label="選んだ場所">
          <button type="button" className="map-sheet-close" onClick={() => setSelected([])} aria-label="閉じる">
            ×
          </button>
          <div key={selected.join(",")} className="map-sheet-body">
            {selectedVenues.map((v) => (
              <div key={v.place.id} className="map-sheet-venue">
                <h2 className="map-sheet-title">
                  {v.place.name}
                  {v.items.length > 1 && <span className="muted">（{v.items.length}件）</span>}
                </h2>
                {v.place.position_accuracy === "approximate" && (
                  <p className="muted">地図上の位置はおおよそです</p>
                )}
                <div className="map-sheet-cards">
                  {v.items.map((item: ItemCardData) => (
                    <ItemCard key={item.id} item={item} onSavedChange={onSavedChange} onHiddenChange={onHiddenChange} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function lngLatOf(v: MapVenue): [number, number] {
  return [v.place.longitude, v.place.latitude];
}

function boundsOf(venues: readonly MapVenue[]): LngLatBounds {
  const bounds = new LngLatBounds();
  for (const v of venues) bounds.extend(lngLatOf(v));
  return bounds;
}
