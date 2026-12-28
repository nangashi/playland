import type { StyleSpecification } from "maplibre-gl";

/**
 * 背景地図の設定。地図表示・座標取得・施設情報・経路は別々の依存先として扱い、
 * 背景地図はここだけを差し替えれば変えられるようにする。
 *
 * 注意: MapLibre は 512px のタイルを基準にズームを数えるので、256px 基準（Leaflet・地理院タイル）より値が 1 小さい。
 */

/** openfreemap: OpenFreeMap（読めなければ地理院に切り替える） / gsi: 地理院タイルだけを使い、OpenFreeMap とは通信しない */
export type BackgroundKind = "openfreemap" | "gsi";

/** OpenFreeMap の liberty スタイル: https://openfreemap.org/ （出典はスタイルが参照するタイル情報に含まれる） */
export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** 地図の拡大範囲（地理院の標準地図のズーム 5〜18 に当たる） */
export const MAP_ZOOM = { min: 4, max: 17 } as const;

/** 候補がないときの初期表示（日本全体、[経度, 緯度]）。家族の自宅位置は子ども向けの画面に使わない */
export const FALLBACK_VIEW = { center: [138.0, 36.5] as [number, number], zoom: 4 };

/** 漢字・かなを端末の書体で描く（サーバーから大きな字形データを取らない） */
export const JAPANESE_FONT_FAMILY =
  "'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', 'Noto Sans CJK JP', 'Yu Gothic UI', 'Meiryo', sans-serif";

/** 背景が決まるまでの無地（ピンは背景を待たずに使える） */
export const BLANK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#f8f4f0" } }],
};

/**
 * 地理院タイル（標準地図）: https://maps.gsi.go.jp/development/ichiran.html
 * 出典の表示が利用条件。
 */
export const GSI_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    gsi: {
      type: "raster",
      tiles: ["https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png"],
      tileSize: 256,
      // タイル自体のズーム（地図のズームより 1 大きい）
      minzoom: 5,
      maxzoom: 18,
      attribution:
        '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener noreferrer">地理院タイル</a>',
    },
  },
  layers: [{ id: "gsi", type: "raster", source: "gsi" }],
};

/** 取得したものがスタイルとして使えそうか（細かな検証は MapLibre が行う） */
export function isStyle(value: unknown): value is StyleSpecification {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.version === 8 && Array.isArray(v.layers) && typeof v.sources === "object" && v.sources !== null;
}

/** 斜体の書体名を、同じ太さの標準の書体名に替える（太さの指定がなければ Regular） */
function uprightFont(name: string): string {
  if (!/\bItalic$/.test(name)) return name;
  const base = name.replace(/\s*Italic$/, "");
  return /\b(Thin|Light|Regular|Medium|SemiBold|Bold|ExtraBold|Black)$/.test(base) ? base : `${base} Regular`;
}

/**
 * 地名を日本語だけにする（元のスタイルはローマ字を併記する）。
 * 日本語に斜体はないので、斜体の指定も標準に替える。元のスタイルは変更しない。
 */
export function localizeStyle(style: StyleSpecification): StyleSpecification {
  return {
    ...style,
    layers: style.layers.map((layer) => {
      if (layer.type !== "symbol" || !layer.layout) return layer;
      const layout = { ...layer.layout };
      if (JSON.stringify(layout["text-field"] ?? null).includes("nonlatin")) {
        layout["text-field"] = ["coalesce", ["get", "name:ja"], ["get", "name"]];
      }
      const font: unknown = layout["text-font"];
      if (Array.isArray(font)) {
        layout["text-font"] = font.map((f: unknown) =>
          typeof f === "string" ? uprightFont(f) : f,
        ) as string[];
      }
      return { ...layer, layout };
    }),
  };
}
