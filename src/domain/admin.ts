import { z } from "zod";
import {
  ageBoundKinds,
  durationBases,
  guardianRules,
  idSchema,
  mediaKinds,
  modeVisibilities,
  positionAccuracies,
  priceStatuses,
  publishStatuses,
  rainPolicies,
  reservationRequirements,
  routeStatuses,
  siblingRules,
  tagAssessments,
  transportModes,
} from "./model";
import { missingKinds } from "./publish";
import { isKnownTagId } from "./tags";
import { isReading, matchesAllTerms, READING_ERROR, searchTerms } from "./textMatch";
import type { AdminItemSummary } from "./api";
import type { MediaStatus, PublishStatus } from "./model";

/** 親の編集入力。API と画面で共有し、サーバーでも必ず検証する */

export const httpUrlSchema = z
  .string()
  .max(2000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" || u.protocol === "http:";
    } catch {
      return false;
    }
  }, "http(s) の URL を入力してください");

const text = (max: number) => z.string().trim().max(max);
/** 空文字は「未入力＝null」として保存する（空文字と不明を混在させない） */
const optionalText = (max: number) =>
  z
    .union([text(max), z.null()])
    .transform((v) => (v === null || v === "" ? null : v))
    .optional();
const optionalUrl = z
  .union([httpUrlSchema, z.literal(""), z.null()])
  .transform((v) => (v === "" || v === null ? null : v))
  .optional();
const age = z.number().int().min(0).max(120);
/** 候補名の読み（ひらがな）。空文字は null */
const optionalReading = z
  .union([z.string().trim().max(200).refine((v) => v === "" || isReading(v), READING_ERROR), z.null()])
  .transform((v) => (v === null || v === "" ? null : v))
  .optional();

export const itemPatchSchema = z
  .object({
    version: z.number().int().min(1),
    title: text(200).min(1).optional(),
    title_reading: optionalReading,
    child_description: optionalText(300),
    rain_policy: z.enum(rainPolicies).optional(),
    publish_status: z.enum(publishStatuses).optional(),
    official_url: optionalUrl,
    place_id: idSchema.nullable().optional(),
    facility_tags_status: z.enum(tagAssessments).optional(),
    experience_tags_status: z.enum(tagAssessments).optional(),
    tag_ids: z
      .array(z.string().refine(isKnownTagId, "未定義のタグです"))
      .max(50)
      .transform((ids) => [...new Set(ids)])
      .optional(),
    age_min_kind: z.enum(ageBoundKinds).optional(),
    age_min: age.nullable().optional(),
    age_max_kind: z.enum(ageBoundKinds).optional(),
    age_max: age.nullable().optional(),
    eligibility_raw_text: optionalText(2000),
    guardian_rule: z.enum(guardianRules).optional(),
    sibling_rule: z.enum(siblingRules).optional(),
    recommended_age_min: age.nullable().optional(),
    recommended_age_max: age.nullable().optional(),
    reservation_requirement: z.enum(reservationRequirements).optional(),
    reservation_note: optionalText(2000),
    price_status: z.enum(priceStatuses).optional(),
    price_text: optionalText(500),
  })
  .strict();
export type ItemPatch = z.infer<typeof itemPatchSchema>;

/** items の列として直接更新できる項目（tag_ids / version は別処理） */
export const ITEM_PATCH_COLUMNS = [
  "title",
  "title_reading",
  "child_description",
  "rain_policy",
  "publish_status",
  "official_url",
  "place_id",
  "facility_tags_status",
  "experience_tags_status",
  "age_min_kind",
  "age_min",
  "age_max_kind",
  "age_max",
  "eligibility_raw_text",
  "guardian_rule",
  "sibling_rule",
  "recommended_age_min",
  "recommended_age_max",
  "reservation_requirement",
  "reservation_note",
  "price_status",
  "price_text",
] as const satisfies readonly (keyof ItemPatch)[];

/** 手動追加。常設スポットだけ（イベントは次のフェーズ）。場所は既存か新規のどちらか */
export const itemCreateSchema = z
  .object({
    title: text(200).min(1),
    official_url: optionalUrl,
    place_id: idSchema.optional(),
    new_place_name: text(200).min(1).optional(),
  })
  .strict()
  .refine((v) => (v.place_id === undefined) !== (v.new_place_name === undefined), "場所は既存か新規のどちらか一方を指定してください");
export type ItemCreate = z.infer<typeof itemCreateSchema>;

export const placePatchSchema = z
  .object({
    version: z.number().int().min(1),
    name: text(200).min(1).optional(),
    address_text: optionalText(300),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    position_accuracy: z.enum(positionAccuracies).optional(),
    google_place_id: optionalText(300),
    google_maps_url: optionalUrl,
  })
  .strict()
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), "緯度と経度は一緒に変更してください");
export type PlacePatch = z.infer<typeof placePatchSchema>;

export const PLACE_PATCH_COLUMNS = [
  "name",
  "address_text",
  "latitude",
  "longitude",
  "position_accuracy",
  "google_place_id",
  "google_maps_url",
] as const satisfies readonly (keyof PlacePatch)[];

const manualEstimateSchema = z.discriminatedUnion("route_status", [
  z
    .object({
      mode: z.enum(transportModes),
      route_status: z.literal("estimated"),
      minutes: z.number().int().min(1).max(1440),
      basis: z.enum(durationBases),
      walk_minutes: z.number().int().min(0).max(600).nullable().default(null),
      transfers: z.number().int().min(0).max(20).nullable().default(null),
      note: optionalText(500),
    })
    .strict(),
  z
    .object({
      mode: z.enum(transportModes),
      route_status: z.literal("no_route"),
      note: optionalText(500),
    })
    .strict(),
  // 親の値を消して未確認に戻す
  z.object({ mode: z.enum(transportModes), route_status: z.literal("clear") }).strict(),
]);
export type ManualEstimateInput = z.infer<typeof manualEstimateSchema>;

export const transportPatchSchema = z
  .object({
    version: z.number().int().min(1),
    preferences: z
      .array(
        z
          .object({
            mode: z.enum(transportModes),
            visibility: z.enum(modeVisibilities),
            note: optionalText(500),
          })
          .strict(),
      )
      .max(3)
      .optional(),
    estimates: z.array(manualEstimateSchema).max(3).optional(),
  })
  .strict();
export type TransportPatch = z.infer<typeof transportPatchSchema>;

export const settingsPatchSchema = z
  .object({
    version: z.number().int().min(1),
    origin_label: text(50).min(1).optional(),
    origin_latitude: z.number().min(-90).max(90).nullable().optional(),
    origin_longitude: z.number().min(-180).max(180).nullable().optional(),
    bicycle_max_minutes: z.number().int().min(1).max(180).optional(),
    /** 座標を変えずに出発地点の前提を変えたとき（古い所要時間を使わなくする） */
    bump_origin_version: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) => (v.origin_latitude === undefined) === (v.origin_longitude === undefined),
    "緯度と経度は一緒に変更してください",
  );
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

/** 出発地の緯度・経度の入力（文字のまま）の誤り。なければ null。registered は位置が登録済みか（登録済みの位置は消せない） */
export function originInputError(
  latitude: string,
  longitude: string,
  registered: boolean,
): { field: "latitude" | "longitude"; message: string } | null {
  const [lat, lng] = [latitude.trim(), longitude.trim()];
  if (lat === "" && lng === "") {
    return registered ? { field: "latitude", message: "出発地の位置は消せません。緯度と経度を入れてください" } : null;
  }
  // 空欄は Number では 0 になるため、先に分ける
  const valid = (v: string, max: number) => v !== "" && Math.abs(Number(v)) <= max;
  if (!valid(lat, 90)) return { field: "latitude", message: "緯度は -90 から 90 までの数字で入れてください" };
  if (!valid(lng, 180)) return { field: "longitude", message: "経度は -180 から 180 までの数字で入れてください" };
  return null;
}

export const mediaUploadFieldsSchema = z
  .object({
    item_id: idSchema.optional(),
    place_id: idSchema.optional(),
    kind: z.enum(mediaKinds),
    source_url: optionalUrl,
    credit: optionalText(200),
    caption: optionalText(200),
    license_note: optionalText(1000),
  })
  .refine((v) => (v.item_id === undefined) !== (v.place_id === undefined), "候補か場所のどちらか一方を指定してください");

export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

export const pinSchema = z.object({ pin: z.string().regex(/^\d{4,12}$/) }).strict();

/** 画面から送る形（変換前） */
export type ItemPatchInput = z.input<typeof itemPatchSchema>;
export type ItemCreateInput = z.input<typeof itemCreateSchema>;
export type PlacePatchInput = z.input<typeof placePatchSchema>;
export type TransportPatchInput = z.input<typeof transportPatchSchema>;
export type SettingsPatchInput = z.input<typeof settingsPatchSchema>;

/** 写真の変更。表示・非表示の切り替えか、一覧の 1 枚にする指定のどちらか一方 */
export const mediaPatchSchema = z.union([
  z.object({ status: z.enum(["active", "hidden"]) }).strict(),
  z.object({ cover: z.literal(true) }).strict(),
]);

/** 写真の ID の一覧。画面に出る写真はすべて選べるように、上限はどの一覧も同じにする */
const mediaIdList = z
  .array(idSchema)
  .max(500)
  .transform((ids) => [...new Set(ids)]);

/**
 * 確認待ちの候補への親の判断。publish=公開 / reject=見送り（非表示）/ photos=写真だけ確定（公開済みの候補）。
 * accept_media_ids に入れた採用待ちの写真を表示し、入れなかった採用待ちの写真は消す（見送りではすべて消す）。
 * hide_media_ids は表示中の写真のうち非表示にするもの、cover_media_id は一覧の 1 枚にする写真（見送りではどちらも無視する）。
 * pending_media_ids は画面に出ていた採用待ちの写真すべて。今の顔ぶれと違えば、見ていない写真を消さないように断る
 */
export const inboxDecisionSchema = z
  .object({
    version: z.number().int().min(1),
    decision: z.enum(["publish", "reject", "photos"]),
    pending_media_ids: mediaIdList,
    accept_media_ids: mediaIdList.default([]),
    hide_media_ids: mediaIdList.default([]),
    cover_media_id: idSchema.nullable().default(null),
  })
  .strict();
export type InboxDecisionInput = z.input<typeof inboxDecisionSchema>;

/** 一覧に使う写真の選び直し（画面側）。選んでいた写真が残らないときは、残る写真の先頭にする（なければ null） */
export function keepCover(cover: string | null, remainingIds: readonly string[]): string | null {
  return cover !== null && remainingIds.includes(cover) ? cover : (remainingIds[0] ?? null);
}

/**
 * 確定で送る cover_media_id（画面側）。今の一覧の 1 枚（表示中の先頭）のままなら null にして、並びを書き換えない。
 * ただし、今の 1 枚より前に並ぶ採用待ちの写真を採用すると一覧の 1 枚が入れ替わるため、そのときは送る。
 * media は一覧と同じ並び（sort_order 順）
 */
export function coverToSend(
  cover: string | null,
  media: readonly { id: string; status: MediaStatus }[],
  acceptedIds: ReadonlySet<string>,
): string | null {
  const first = media.find((m) => m.status === "active" || (m.status === "pending" && acceptedIds.has(m.id)));
  const current = media.find((m) => m.status === "active");
  return cover === current?.id && first === current ? null : cover;
}

/** 確認画面での写真の選択。選んだときに見えていた写真（seen）も残し、あとから届いた写真と区別する */
export interface PhotoChoice {
  /** 選んだときに出ていた採用待ちの写真 */
  seen: string[];
  accepted: string[];
  removed: string[];
  /** 一覧に使う 1 枚。null は選んでいない（残る写真の先頭） */
  cover: string | null;
}

/**
 * 残しておいた選択を、今の写真に合わせる（画面側）。初めて見る採用待ちの写真は「残す」を初期値にし、
 * もうない写真の選択は捨てる。media は一覧と同じ並び（sort_order 順）
 */
export function applyPhotoChoice(
  saved: PhotoChoice | null,
  media: readonly { id: string; status: MediaStatus }[],
): { accepted: Set<string>; removed: Set<string>; cover: string | null } {
  const pending = media.filter((m) => m.status === "pending").map((m) => m.id);
  const active = media.filter((m) => m.status === "active").map((m) => m.id);
  const accepted = pending.filter((id) => !saved?.seen.includes(id) || saved.accepted.includes(id));
  const removed = active.filter((id) => saved?.removed.includes(id));
  const remaining = [...active.filter((id) => !removed.includes(id)), ...accepted];
  return { accepted: new Set(accepted), removed: new Set(removed), cover: keepCover(saved?.cover ?? null, remaining) };
}

/** 一覧で絞り込める「足りないもの」。公開の前に決めるものに、写真を足したもの */
export const itemGaps = [...missingKinds, "photo"] as const;
export type ItemGap = (typeof itemGaps)[number];

export function gapsOf(item: Pick<AdminItemSummary, "missing" | "active_photo_count">): ItemGap[] {
  return itemGaps.filter((g) => (g === "photo" ? item.active_photo_count === 0 : item.missing.includes(g)));
}

export interface AdminItemFilter {
  /** null はすべて */
  status: PublishStatus | null;
  /** 足りないもの（1 つだけ）。null は指定なし */
  gap: ItemGap | null;
  query: string;
}

/**
 * 管理画面の候補一覧の絞り込み（画面側で実行）。公開状態・足りないもの・文字列検索のすべてに合うもの。
 * 文字列は候補名・読み・場所名・場所の住所を対象に、空白で分けた語の AND 部分一致（表記ゆれを吸収）
 */
export function filterAdminItems<T extends AdminItemSummary>(items: readonly T[], filter: AdminItemFilter): T[] {
  const terms = searchTerms(filter.query);
  return items.filter(
    (i) =>
      (filter.status === null || i.publish_status === filter.status) &&
      (filter.gap === null || gapsOf(i).includes(filter.gap)) &&
      matchesAllTerms([i.title, i.title_reading, i.place_name, i.place_address], terms),
  );
}

/** 状態ごとの件数（all はすべて）。足りないものと検索語で絞ったあとの数で、その状態を選んだ結果の数と同じになる */
export function countStatuses(
  items: readonly AdminItemSummary[],
  filter: Omit<AdminItemFilter, "status">,
): Record<PublishStatus | "all", number> {
  const matched = filterAdminItems(items, { ...filter, status: null });
  const counts = { all: matched.length, draft: 0, published: 0, hidden: 0 };
  for (const item of matched) counts[item.publish_status]++;
  return counts;
}

/** 足りないものごとの件数。状態と検索語で絞ったあとの数で、その「足りないもの」を選んだ結果の数と同じになる */
export function countGaps(items: readonly AdminItemSummary[], filter: Omit<AdminItemFilter, "gap">): Record<ItemGap, number> {
  const counts: Record<ItemGap, number> = { rain: 0, position: 0, tags: 0, photo: 0 };
  for (const item of filterAdminItems(items, { ...filter, gap: null })) {
    for (const gap of gapsOf(item)) counts[gap]++;
  }
  return counts;
}
