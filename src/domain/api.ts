import type {
  FamilySettingsRecord,
  ItemRecord,
  MediaKind,
  MediaRecord,
  PlaceRecord,
  PositionAccuracy,
  RainPolicy,
  TransportMode,
  TransportPreferenceRecord,
  TravelEstimateRecord,
} from "./model";
import type { MissingKind } from "./publish";
import type { ModeView } from "./transport";

/** 画面と API で共有するレスポンス型 */

export interface PlaceSummary {
  id: string;
  name: string;
}

export interface MediaRef {
  id: string;
  kind: MediaKind;
}

export interface ItemCard {
  id: string;
  title: string;
  /** 紹介文 */
  child_description: string | null;
  rain_policy: RainPolicy;
  place: PlaceSummary | null;
  tag_ids: string[];
  /** 家族で保存済み */
  saved: boolean;
  /** 家族で「興味なし」にした */
  hidden: boolean;
  /** 場所不明なら null */
  travel: ModeView[] | null;
  matched_modes: TransportMode[] | null;
  cover: MediaRef | null;
  /** カードに出す条件の要約 */
  reservation_requirement: ItemRecord["reservation_requirement"];
  price_status: ItemRecord["price_status"];
}

export interface ItemListResponse {
  items: ItemCard[];
  /** 条件に合う候補の数（include_hidden のときは「興味なし」を含む） */
  total: number;
  /** 条件に合う「興味なし」の数（include_hidden でなくても数える） */
  hidden_count: number;
  limit: number;
  offset: number;
}

/** 保存したものの家族ランキング（上位から） */
export interface RankingResponse {
  items: ItemCard[];
}

/** 地図の 1 つの場所。同じ場所の候補をまとめる */
export interface MapVenue {
  place: {
    id: string;
    name: string;
    latitude: number;
    longitude: number;
    position_accuracy: PositionAccuracy;
  };
  items: ItemCard[];
}

export interface MapItemsResponse {
  venues: MapVenue[];
  /** 条件に合う候補の総数（地図に出せないものを含む。include_hidden のときは「興味なし」を含む） */
  total: number;
  /** 条件に合う「興味なし」の数（include_hidden でなくても数える） */
  hidden_count: number;
  /** 場所不明・座標なしで地図に出せない候補の数 */
  unpositioned: number;
  /** 上限を超えて出さなかった場所の数 */
  omitted_venues: number;
  max_markers: number;
}

export interface PlaceDetail extends PlaceSummary {
  address_text: string | null;
  latitude: number | null;
  longitude: number | null;
  position_accuracy: PositionAccuracy;
  google_maps_url: string | null;
}

export interface MediaInfo extends MediaRef {
  credit: string | null;
  /** 写っているもの */
  caption: string | null;
  source_url: string | null;
}

export interface ItemDetailResponse extends Omit<ItemCard, "place"> {
  official_url: string | null;
  place: PlaceDetail | null;
  eligibility: Pick<ItemRecord, "guardian_rule" | "sibling_rule">;
  reservation_note: string | null;
  price_text: string | null;
  media: MediaInfo[];
  initialized_at: string | null;
  parent_reviewed_at: string | null;
}

/** 一般の画面向けの設定。自宅の座標は含めない */
export interface PublicSettingsResponse {
  origin_label: string;
  bicycle_max_minutes: number;
}

export interface ErrorResponse {
  error: string;
  /** 版の競合時の最新の版 */
  current_version?: number;
  /** 公開の条件を満たさず断ったとき（422）の、決まっていないもの */
  missing?: MissingKind[];
}

// ---- 管理（親）向け ----

export interface AdminSessionResponse {
  active: boolean;
  expires_at: string | null;
}

export interface AdminItemResponse {
  item: ItemRecord;
  tag_ids: string[];
  place: PlaceRecord | null;
  media: MediaRecord[];
}

export interface AdminPlaceResponse {
  place: PlaceRecord;
  /** ピン修正の初期表示用（親の画面だけ） */
  origin: { latitude: number; longitude: number } | null;
  origin_version: number;
  preferences: TransportPreferenceRecord[];
  /** 現在の出発地点の版での値（手動・経路サービスとも） */
  estimates: TravelEstimateRecord[];
}

export interface AdminItemSummary
  extends Pick<ItemRecord, "id" | "title" | "title_reading" | "publish_status" | "place_id" | "updated_at"> {
  place_name: string | null;
  /** 場所の住所（文字列検索の対象） */
  place_address: string | null;
  /** 公開の前に決めるもののうち、決まっていないもの */
  missing: MissingKind[];
  /** この候補の表示中の写真の枚数（確認待ち・非公開と、場所の写真は数えない） */
  active_photo_count: number;
}

export interface AdminItemListResponse {
  items: AdminItemSummary[];
}

export interface AdminPlaceListResponse {
  places: Pick<PlaceRecord, "id" | "name">[];
}

export type AdminSettingsResponse = FamilySettingsRecord;

/** 取り込みの出典（根拠・要確認・タグの提案）。承認待ちの画面で親が確認する */
export interface AdminSourceEntry {
  source_id: string;
  url: string;
  fetched_at: string;
  batch_id: string;
  evidence: { field: string; text: string; source_url: string }[];
  needs_review: string[];
  suggested_tags: string[];
}

export interface AdminInboxEntry {
  item: ItemRecord;
  tag_ids: string[];
  place: PlaceRecord | null;
  sources: AdminSourceEntry[];
  /** 候補の写真（採用待ちを含む） */
  media: MediaRecord[];
}

/** 下書きの候補と、採用待ちの写真がある候補 */
export interface AdminInboxResponse {
  entries: AdminInboxEntry[];
}
