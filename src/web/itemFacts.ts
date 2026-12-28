import type { ItemCard, ItemDetailResponse } from "../domain/api";
import {
  guardianLabel,
  priceLabel,
  rainCardLabel,
  rainDetailLabel,
  reservationLabel,
  siblingLabel,
} from "../domain/labels";

export interface CardFact {
  text: string;
  tone: "ok" | "warn" | "plain";
}

/** カードに出す印 */
export function cardFacts(item: Pick<ItemCard, "rain_policy" | "reservation_requirement" | "price_status">): CardFact[] {
  const facts: CardFact[] = [];
  const rain = rainCardLabel[item.rain_policy];
  if (rain) facts.push({ text: rain, tone: item.rain_policy === "ok" ? "ok" : "warn" });
  if (item.reservation_requirement === "required") facts.push({ text: "要予約", tone: "warn" });
  if (item.price_status === "free") facts.push({ text: "無料", tone: "plain" });
  return facts;
}

export interface DetailFact {
  label: string;
  /** 決まっている値。補足文だけのときは null */
  value: string | null;
  note: string | null;
}

/** 詳細画面の利用条件。値が決まっている項目だけを行にする（予約・料金は補足文だけでも出す） */
export function detailFacts(
  item: Pick<
    ItemDetailResponse,
    "rain_policy" | "eligibility" | "reservation_requirement" | "reservation_note" | "price_status" | "price_text"
  >,
): DetailFact[] {
  const { guardian_rule, sibling_rule } = item.eligibility;
  const companions = [
    guardian_rule !== "unknown" ? guardianLabel[guardian_rule] : null,
    sibling_rule !== "unknown" ? siblingLabel[sibling_rule] : null,
  ].filter((v) => v !== null);
  const rows: DetailFact[] = [
    { label: "雨の日", value: rainDetailLabel[item.rain_policy] ?? null, note: null },
    { label: "同伴", value: companions.join("／") || null, note: null },
    {
      label: "予約",
      value: item.reservation_requirement !== "unknown" ? reservationLabel[item.reservation_requirement] : null,
      note: item.reservation_note || null,
    },
    {
      label: "料金",
      value: item.price_status !== "unknown" ? priceLabel[item.price_status] : null,
      note: item.price_text || null,
    },
  ];
  return rows.filter((r) => r.value !== null || r.note !== null);
}
