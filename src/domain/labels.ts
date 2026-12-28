import type {
  GuardianRule,
  MediaKind,
  PriceStatus,
  RainPolicy,
  ReservationRequirement,
  SiblingRule,
  TransportMode,
} from "./model";
import type { DistanceFilter, TripKind } from "./trip";

/** 画面の表記。内部の値と画面の表現を分ける */

export const rainLabel: Record<RainPolicy, string> = {
  ok: "雨の日OK",
  conditional: "雨は条件付き",
  not_suitable: "雨の日は不向き",
  unknown: "雨天：不明",
};

/** 家族のカードに出す雨の印（向かない・未定は出さない） */
export const rainCardLabel: Partial<Record<RainPolicy, string>> = {
  ok: "雨でも遊べる",
  conditional: "雨でも一部遊べる",
};

/** 家族の詳細画面の「雨の日」（未定は行ごと出さない） */
export const rainDetailLabel: Partial<Record<RainPolicy, string>> = {
  ok: "遊べる",
  conditional: "一部遊べる",
  not_suitable: "向かない",
};

export const modeLabel: Record<TransportMode, string> = {
  transit: "電車・バス",
  car: "車",
  bicycle: "自転車",
};

export const modeShortLabel: Record<TransportMode, string> = {
  transit: "電車",
  car: "車",
  bicycle: "自転車",
};

export const distanceLabel: Record<DistanceFilter, string> = {
  "10": "10km以内",
  "30": "30km以内",
  "100": "100km以内",
  over100: "100kmより遠い",
};

export const tripLabel: Record<TripKind, string> = {
  day_trip: "日帰り",
  trip: "旅行",
};

/** 写真が施設そのものか、過去の様子か、イメージかを区別する */
export const mediaKindLabel: Record<MediaKind, string> = {
  venue: "施設の写真",
  past_event: "過去の様子",
  image: "イメージ",
};

export const guardianLabel: Record<GuardianRule, string> = {
  required: "保護者の同伴が必要",
  not_required: "保護者の同伴は不要",
  unknown: "保護者同伴：未確認",
};

export const siblingLabel: Record<SiblingRule, string> = {
  allowed: "未就学のきょうだいの同伴：可",
  not_allowed: "未就学のきょうだいの同伴：不可",
  unknown: "未就学のきょうだいの同伴：未確認",
};

export const reservationLabel: Record<ReservationRequirement, string> = {
  required: "要予約",
  not_required: "予約不要",
  unknown: "予約：未確認",
};

export const priceLabel: Record<PriceStatus, string> = {
  free: "無料",
  paid: "有料",
  unknown: "料金：未確認",
};
