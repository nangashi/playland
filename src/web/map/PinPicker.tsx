import { Marker, type Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
import { createBaseMap } from "./baseMap";
import { createPin } from "./pin";
import type { BackgroundKind } from "./tiles";

interface Props {
  latitude: number | null;
  longitude: number | null;
  /** 背景の地図。自宅の位置を扱う画面では必ず gsi を使う */
  background: BackgroundKind;
  onChange: (latitude: number, longitude: number) => void;
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

/** 入力途中の範囲外の数字は、位置なしとして扱う（MapLibre は範囲外の緯度で例外を投げる） */
function toLngLat(latitude: number | null, longitude: number | null): [number, number] | null {
  if (latitude === null || longitude === null) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return [longitude, latitude];
}

/** 親が地図を押す・ピンを動かして位置を直す（推測値ではなく、親が確認した位置として保存する） */
export default function PinPicker({ latitude, longitude, background, onChange }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markerRef = useRef<Marker | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const [failure, setFailure] = useState<{ error: unknown } | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    const position = toLngLat(latitude, longitude);
    let base: ReturnType<typeof createBaseMap>;
    try {
      base = createBaseMap(containerRef.current, background, position ? { center: position, zoom: 15 } : {});
    } catch (error) {
      setFailure({ error });
      return;
    }
    const { map, destroy } = base;
    map.on("click", (e) => {
      // ピンを押しただけでは動かさない（ピンの上のクリックも地図に届く）
      if (markerRef.current?.getElement().contains(e.originalEvent.target as Node)) return;
      const p = e.lngLat.wrap();
      onChangeRef.current(round(p.lat), round(p.lng));
    });
    mapRef.current = map;
    return () => {
      markerRef.current?.remove();
      destroy();
      mapRef.current = null;
      markerRef.current = null;
    };
    // 生成時の初期値だけを使う
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const position = toLngLat(latitude, longitude);
    if (!position) {
      markerRef.current?.remove();
      markerRef.current = null;
      return;
    }
    if (!markerRef.current) {
      const element = document.createElement("div");
      element.className = "venue-marker is-selected";
      element.setAttribute("aria-label", "選んだ位置");
      element.append(createPin());
      const marker = new Marker({ element, anchor: "bottom", draggable: true }).setLngLat(position).addTo(map);
      marker.on("dragend", () => {
        const p = marker.getLngLat().wrap();
        onChangeRef.current(round(p.lat), round(p.lng));
      });
      markerRef.current = marker;
    } else {
      markerRef.current.setLngLat(position);
    }
  }, [latitude, longitude]);

  // WebGL が使えないなど。描画中に投げ直して PinPickerField の案内に渡す
  if (failure) throw failure.error;

  return (
    <div className="pin-picker">
      <div ref={containerRef} className="map map-small" role="application" aria-label="位置を選ぶ地図" />
      <p className="hint">地図を押すか、ピンを動かして位置を直せます。保存するまで反映されません。</p>
    </div>
  );
}
