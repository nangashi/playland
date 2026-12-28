import type { ItemRecord, PlaceRecord } from "./model";
import { isKnownTagId } from "./tags";

/**
 * 公開する前に決めること。サーバー（公開の可否）と管理画面（足りないものの表示）で同じ関数を使う。
 * 検索カテゴリに入るかどうかは条件にしない。
 */

export const missingKinds = ["rain", "position", "tags"] as const;
export type MissingKind = (typeof missingKinds)[number];

export const missingLabel: Record<MissingKind, string> = {
  rain: "雨の日",
  position: "地図の位置",
  tags: "種類",
};

export interface PublishFacts {
  item: Pick<ItemRecord, "rain_policy" | "facility_tags_status" | "experience_tags_status">;
  /** 場所がなければ null */
  place: Pick<PlaceRecord, "latitude" | "longitude"> | null;
  tag_ids: readonly string[];
}

/** 公開の条件。「種類」は 3 つに分けて見る（一部だけ欠けた候補から、残りの条件まで失わせないため） */
const conditions: { kind: MissingKind; met: (facts: PublishFacts) => boolean }[] = [
  { kind: "rain", met: ({ item }) => item.rain_policy !== "unknown" },
  { kind: "position", met: ({ place }) => place !== null && place.latitude !== null && place.longitude !== null },
  { kind: "tags", met: ({ tag_ids }) => tag_ids.some(isKnownTagId) },
  { kind: "tags", met: ({ item }) => item.facility_tags_status === "assessed" },
  { kind: "tags", met: ({ item }) => item.experience_tags_status === "assessed" },
];

/** 決まっていないもの（missingKinds の順）。空なら公開できる */
export function missingForPublish(facts: PublishFacts): MissingKind[] {
  return [...new Set(conditions.filter((c) => !c.met(facts)).map((c) => c.kind))];
}

/** 公開中の候補の変更で、満たしていたのに満たさなくなるもの。前から満たしていない条件は数えない */
export function newlyMissing(before: PublishFacts, after: PublishFacts): MissingKind[] {
  return [...new Set(conditions.filter((c) => c.met(before) && !c.met(after)).map((c) => c.kind))];
}

/** 「雨の日・種類」 */
export function missingText(missing: readonly MissingKind[]): string {
  return missing.map((m) => missingLabel[m]).join("・");
}
