import { Map as MapLibreMap, NavigationControl, AttributionControl, type MapOptions } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { startOpenFreeMap } from "./background";
import { BLANK_STYLE, FALLBACK_VIEW, GSI_STYLE, JAPANESE_FONT_FAMILY, MAP_ZOOM, type BackgroundKind } from "./tiles";

/**
 * 背景つきの地図を作る（一覧の地図と管理画面のピン置きで共通）。
 * WebGL が使えないときなどは例外を投げる。呼び出し側で案内に切り替えること。
 */
export function createBaseMap(
  container: HTMLElement,
  background: BackgroundKind,
  view: Pick<MapOptions, "center" | "zoom" | "bounds" | "fitBoundsOptions">,
): { map: MapLibreMap; destroy: () => void } {
  const map = new MapLibreMap({
    container,
    // OpenFreeMap のスタイルを待つ間も、ピンの表示と操作ができるように無地で始める
    style: background === "gsi" ? GSI_STYLE : BLANK_STYLE,
    ...FALLBACK_VIEW,
    ...view,
    minZoom: MAP_ZOOM.min,
    maxZoom: MAP_ZOOM.max,
    // 回転と傾きは使わない
    maxPitch: 0,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: false,
    localIdeographFontFamily: JAPANESE_FONT_FAMILY,
    transformRequest: (url) => ({ url, referrerPolicy: "no-referrer" }),
    locale: {
      "Map.Title": "地図",
      "NavigationControl.ZoomIn": "拡大",
      "NavigationControl.ZoomOut": "縮小",
      "AttributionControl.ToggleAttribution": "出典の表示を切り替える",
    },
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  // 出典は、下端に重ねるカードに隠れない左上に置く
  map.addControl(new AttributionControl({ compact: true }), "top-left");
  map.addControl(new NavigationControl({ showCompass: false }), "top-right");
  // 受け取り手がないと MapLibre が console.error に出す。背景の失敗は地図の利用を止めない
  map.on("error", (e) => console.warn("map", e.error));

  const stop = background === "openfreemap" ? startOpenFreeMap(map, document) : () => {};
  return {
    map,
    destroy: () => {
      stop();
      map.remove();
    },
  };
}
