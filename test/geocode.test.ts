import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { addressForQuery, geocodePlaces, normalizeAddress, pickCandidate, type Geocoder } from "../src/ingest/geocode";
import { parentLogin, seed, sendJson } from "./helpers";

describe("住所の正規化と照合", () => {
  it("複数の住所・括弧・建物名・複数の丁目を検索用に整える", () => {
    expect(addressForQuery("小金井市桜町三丁目、関野町一・二丁目")).toBe("小金井市桜町三丁目");
    expect(addressForQuery("東京都立川市緑町3173（管理センター）")).toBe("東京都立川市緑町3173");
    expect(addressForQuery("東京都新宿区四谷4-20 四谷ひろば内")).toBe("東京都新宿区四谷4-20");
    expect(addressForQuery("練馬区光が丘二・四丁目、旭町二丁目")).toBe("練馬区光が丘二丁目");
  });

  it("漢数字の丁目・番地をそろえ、都道府県を除く", () => {
    expect(normalizeAddress("東京都西東京市芝久保町五丁目１０")).toBe("西東京市芝久保町5-10");
    expect(normalizeAddress("西東京市芝久保町5-10-64")).toBe("西東京市芝久保町5-10-64");
    expect(normalizeAddress("小金井市桜町三丁目")).toBe("小金井市桜町3");
  });

  it("問い合わせの先頭と一致する結果だけを採用する", () => {
    const c = (title: string) => ({ title, latitude: 35, longitude: 139 });
    expect(pickCandidate("西東京市芝久保町5-10-64", [c("東京都西東京市芝久保町五丁目１０")])?.title).toBe(
      "東京都西東京市芝久保町五丁目１０",
    );
    // 市区町村だけの一致・別の町・数字の途中で切れる一致は採用しない
    expect(pickCandidate("西東京市芝久保町5-10-64", [c("東京都西東京市")])).toBeNull();
    expect(pickCandidate("西東京市芝久保町5-10-64", [c("東京都西東京市緑町三丁目")])).toBeNull();
    expect(pickCandidate("西東京市芝久保町50-1", [c("東京都西東京市芝久保町五丁目")])).toBeNull();
  });
});

describe("「郡」を省いた検索結果との照合", () => {
  const c = (title: string) => ({ title, latitude: 36, longitude: 139 });

  it.each([
    ["埼玉県南埼玉郡宮代町須賀110", "埼玉県宮代町須賀１１０番地"],
    ["茨城県東茨城郡大洗町磯浜町8252-3", "茨城県大洗町磯浜町８２５２番地"],
    ["栃木県那須郡那須町大島1042-1", "栃木県那須町大島１０４２番地"],
    ["神奈川県足柄下郡箱根町二ノ平1297", "神奈川県箱根町二ノ平１２９７番地"],
    // 郡の名前・町の名前に市・町・村の字が入る
    ["奈良県高市郡明日香村岡1-2", "奈良県明日香村岡１番地"],
    ["山形県西村山郡河北町谷地1-2", "山形県河北町谷地１番地"],
    ["兵庫県神崎郡市川町西川辺1-2", "兵庫県市川町西川辺１番地"],
    ["富山県中新川郡上市町法音寺1", "富山県上市町法音寺１番地"],
    ["大分県玖珠郡九重町町田1-2", "大分県九重町町田１番地"],
  ])("%s", (query, title) => {
    expect(pickCandidate(query, [c(title)])?.title).toBe(title);
    // 検索結果に郡が付いていても、問い合わせに郡がなくても一致する
    expect(pickCandidate(query, [c(query)])?.title).toBe(query);
    expect(pickCandidate(query.replace(/(?<=県).+?郡/, ""), [c(title)])?.title).toBe(title);
  });

  it.each([
    ["福島県郡山市安積町1-2", "郡山市安積町1-2"],
    ["岐阜県郡上市八幡町島谷1", "郡上市八幡町島谷1"],
    ["愛知県蒲郡市竹島町1-2", "蒲郡市竹島町1-2"],
    ["福岡県小郡市大板井町1", "小郡市大板井町1"],
    ["奈良県大和郡山市北郡山町1-2", "大和郡山市北郡山町1-2"],
    // 市の中の字「郡」
    ["大阪府茨木市郡町1-2", "茨木市郡町1-2"],
  ])("市の名前・字の「郡」は除かない: %s", (address, normalized) => {
    expect(normalizeAddress(address)).toBe(normalized);
    expect(pickCandidate(address, [c(address)])).not.toBeNull();
  });

  it("別の町・町名だけの一致は採用しない", () => {
    expect(pickCandidate("栃木県那須郡那須町大島1042-1", [c("栃木県那須町")])).toBeNull();
    expect(pickCandidate("栃木県那須郡那須町大島1042-1", [c("栃木県那珂川町大島１０４２番地")])).toBeNull();
    expect(pickCandidate("大分県玖珠郡九重町町田1-2", [c("大分県九重町")])).toBeNull();
  });

  it.each([
    ["群馬県", "佐波郡", "玉村町", "下新田201"],
    ["富山県", "中新川郡", "上市町", "法音寺1"],
    ["北海道", "余市郡", "余市町", "朝日町1"],
    ["奈良県", "吉野郡", "下市町", "下市1"],
    ["佐賀県", "杵島郡", "大町町", "大町1"],
  ])("名前に市・町・村が入る町も、町名だけの一致は採用しない: %s%s%s", (pref, county, town, rest) => {
    for (const query of [`${pref}${county}${town}${rest}`, `${pref}${town}${rest}`]) {
      expect(pickCandidate(query, [c(`${pref}${town}`)]), query).toBeNull();
      expect(pickCandidate(query, [c(`${pref}${town}${rest}`)]), query).not.toBeNull();
    }
  });

  it("市の下の「町」で始まる町名を、市の名前に含めない", () => {
    expect(pickCandidate("群馬県沼田市町田町1-2", [c("群馬県沼田市町田町１番地")])).not.toBeNull();
    expect(pickCandidate("群馬県沼田市町田町1-2", [c("群馬県沼田市")])).toBeNull();
  });
});

describe("geocodePlaces", () => {
  beforeEach(async () => {
    await seed();
    const now = "2026-09-30T00:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO places (id, name, address_text, created_at, updated_at) VALUES ('pl-geo', '住所だけの場所', '西東京市芝久保町5-10-64', ?, ?)`,
      ).bind(now, now),
      env.DB.prepare(
        `INSERT INTO places (id, name, address_text, created_at, updated_at) VALUES ('pl-miss', '見つからない場所', '架空市どこか町1-1', ?, ?)`,
      ).bind(now, now),
    ]);
  });

  const fake: Geocoder = async (q) =>
    q.startsWith("西東京市芝久保町") ? [{ title: "東京都西東京市芝久保町五丁目１０", latitude: 35.72, longitude: 139.53 }] : [];

  it("確認だけなら書き込まない", async () => {
    const r = await geocodePlaces(env.DB, fake, { apply: false });
    expect(r.find((o) => o.place_id === "pl-geo")).toMatchObject({ status: "found", applied: false });
    const row = await env.DB.prepare("SELECT latitude FROM places WHERE id = 'pl-geo'").first();
    expect(row).toEqual({ latitude: null });
  });

  it("おおよその位置として出どころ付きで保存し、見つからないものは空のまま", async () => {
    const r = await geocodePlaces(env.DB, fake, { apply: true });
    expect(r.find((o) => o.place_id === "pl-miss")?.status).toBe("not_found");
    const row = await env.DB.prepare(
      "SELECT latitude, longitude, position_accuracy, position_source, position_note, version FROM places WHERE id = 'pl-geo'",
    ).first();
    expect(row).toMatchObject({
      latitude: 35.72,
      longitude: 139.53,
      position_accuracy: "approximate",
      position_source: "geocoder",
      version: 2,
    });
    expect((row as { position_note: string }).position_note).toMatch(/国土地理院/);
    const miss = await env.DB.prepare("SELECT latitude FROM places WHERE id = 'pl-miss'").first();
    expect(miss).toEqual({ latitude: null });
    // 再実行しても対象にならない
    expect((await geocodePlaces(env.DB, fake, { apply: true })).map((o) => o.place_id)).not.toContain("pl-geo");
  });

  it("座標がある場所・親が指定（消去）した場所は対象にしない", async () => {
    const headers = await parentLogin();
    const res = await sendJson("PATCH", "/api/admin/places/pl-geo", { version: 1, latitude: null, longitude: null }, headers);
    expect(res.status).toBe(200);
    const r = await geocodePlaces(env.DB, fake, { apply: true });
    expect(r.map((o) => o.place_id)).not.toContain("pl-geo");
    expect(r.map((o) => o.place_id)).not.toContain("pl-sample-science");
  });

  it("検索サービスの失敗は失敗として返し、ほかの場所は続ける", async () => {
    const flaky: Geocoder = async (q) => {
      if (q.startsWith("架空市")) throw new Error("timeout");
      return fake(q);
    };
    const r = await geocodePlaces(env.DB, flaky, { apply: true });
    expect(r.find((o) => o.place_id === "pl-miss")).toMatchObject({ status: "error", error: "timeout" });
    expect(r.find((o) => o.place_id === "pl-geo")?.applied).toBe(true);
  });
});
