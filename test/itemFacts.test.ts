import { describe, expect, it } from "vitest";
import { cardFacts, detailFacts } from "../src/web/itemFacts";

const undecided = {
  rain_policy: "unknown",
  eligibility: { guardian_rule: "unknown", sibling_rule: "unknown" },
  reservation_requirement: "unknown",
  reservation_note: null,
  price_status: "unknown",
  price_text: null,
} as const;

describe("カードの印", () => {
  const rain = (rain_policy: Parameters<typeof cardFacts>[0]["rain_policy"]) =>
    cardFacts({ rain_policy, reservation_requirement: "unknown", price_status: "unknown" });

  it("雨は遊べる・一部遊べるだけを出す", () => {
    expect(rain("ok")).toEqual([{ text: "雨でも遊べる", tone: "ok" }]);
    expect(rain("conditional")).toEqual([{ text: "雨でも一部遊べる", tone: "warn" }]);
    expect(rain("not_suitable")).toEqual([]);
    expect(rain("unknown")).toEqual([]);
  });
});

describe("詳細画面の利用条件", () => {
  it("何も決まっていなければ行を出さない", () => {
    expect(detailFacts(undecided)).toEqual([]);
  });

  it("決まっている項目だけを出し、同伴は保護者ときょうだいを個別に判断する", () => {
    expect(
      detailFacts({
        ...undecided,
        rain_policy: "not_suitable",
        eligibility: { guardian_rule: "required", sibling_rule: "unknown" },
        price_status: "free",
      }),
    ).toEqual([
      { label: "雨の日", value: "向かない", note: null },
      { label: "同伴", value: "保護者の同伴が必要", note: null },
      { label: "料金", value: "無料", note: null },
    ]);
    const sibling = detailFacts({ ...undecided, eligibility: { guardian_rule: "unknown", sibling_rule: "allowed" } });
    expect(sibling).toEqual([{ label: "同伴", value: "未就学のきょうだいの同伴：可", note: null }]);
  });

  it("予約・料金が決まっていなくても、補足文があれば補足文だけを出す", () => {
    expect(detailFacts({ ...undecided, reservation_note: "団体は要連絡", price_text: "材料費 500円" })).toEqual([
      { label: "予約", value: null, note: "団体は要連絡" },
      { label: "料金", value: null, note: "材料費 500円" },
    ]);
  });

  it("「不明」「未確認」の文言を出さない", () => {
    for (const rain_policy of ["ok", "conditional", "not_suitable", "unknown"] as const) {
      expect(JSON.stringify(detailFacts({ ...undecided, rain_policy }))).not.toMatch(/不明|未確認/);
    }
  });
});
