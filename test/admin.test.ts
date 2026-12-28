import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type {
  AdminInboxResponse,
  AdminItemListResponse,
  AdminItemResponse,
  AdminItemSummary,
  AdminPlaceResponse,
  AdminSettingsResponse,
  ItemDetailResponse,
  ItemListResponse,
} from "../src/domain/api";
import { countGaps, countStatuses, filterAdminItems, gapsOf, itemGaps, originInputError, type ItemGap } from "../src/domain/admin";
import type { PublishStatus } from "../src/domain/model";
import { missingForPublish } from "../src/domain/publish";
import { app } from "../src/server/app";
import { listAdminItems } from "../src/server/repo";
import { get, ORIGIN, parentLogin, seed, sendJson } from "./helpers";

beforeEach(seed);

async function adminItem(id: string, headers: Record<string, string>): Promise<AdminItemResponse> {
  const res = await get(`/api/admin/items/${id}`, { headers });
  expect(res.status).toBe(200);
  return res.json();
}

describe("親の権限（A18）", () => {
  it("親セッションなしでは管理 API を使えない", async () => {
    expect((await get("/api/admin/items")).status).toBe(401);
    expect((await get("/api/admin/items/it-gym-spot")).status).toBe(401);
    expect((await get("/api/admin/settings")).status).toBe(401);
    expect((await sendJson("PATCH", "/api/admin/items/it-gym-spot", { version: 1, rain_policy: "ok" })).status).toBe(401);
    expect((await sendJson("POST", "/api/admin/items", { title: "x", new_place_name: "y" })).status).toBe(401);
    const row = await env.DB.prepare("SELECT rain_policy FROM items WHERE id = 'it-gym-spot'").first();
    expect(row).toEqual({ rain_policy: "unknown" });
  });

  it("PIN が違えば拒否し、5 回失敗すると正しい PIN でも一時的に拒否", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await sendJson("POST", "/api/admin/session", { pin: "9999" })).status).toBe(401);
    }
    expect((await sendJson("POST", "/api/admin/session", { pin: "1234" })).status).toBe(429);
  });

  it("改ざんした Cookie は無効", async () => {
    const { Cookie } = await parentLogin();
    const tampered = Cookie!.replace(/.$/, (ch) => (ch === "A" ? "B" : "A"));
    expect((await get("/api/admin/settings", { headers: { Cookie: tampered } })).status).toBe(401);
  });

  it("ログアウト後は使えない（Cookie を消す）", async () => {
    const headers = await parentLogin();
    const res = await sendJson("DELETE", "/api/admin/session", undefined, headers);
    expect(res.status).toBe(204);
    expect(res.headers.get("Set-Cookie")).toMatch(/Max-Age=0/);
  });

  it("セッション Cookie は HttpOnly・Secure・SameSite=Strict", async () => {
    const res = await sendJson("POST", "/api/admin/session", { pin: "1234" });
    const cookie = res.headers.get("Set-Cookie") ?? "";
    expect(cookie).toMatch(/^__Host-pl_parent=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
  });

  it("PIN・署名鍵が未設定なら拒否（fail closed）", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/admin/session`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ pin: "1234" }),
      }),
      { ...env, PARENT_PIN: "" },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
  });

  it("別オリジンからの管理操作は拒否", async () => {
    const headers = await parentLogin();
    const res = await sendJson("PATCH", "/api/admin/items/it-gym-spot", { version: 1, rain_policy: "ok" }, {
      ...headers,
      Origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
  });
});

describe("候補の編集", () => {
  it("一覧は下書き・非表示も含めて返し、下書きを先頭にする", async () => {
    const headers = await parentLogin();
    const res = await get("/api/admin/items", { headers });
    expect(res.status).toBe(200);
    const { items }: AdminItemListResponse = await res.json();
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first<{ n: number }>();
    expect(items).toHaveLength(count!.n);
    expect(items[0]).toMatchObject({ id: "it-draft", publish_status: "draft", place_id: "pl-sample-park" });
    expect(items[0]!.place_name).toBeTruthy();
    expect(items.at(-1)).toMatchObject({ id: "it-hidden", publish_status: "hidden" });
  });

  it("一覧の文字列絞り込み: 名前・読み・場所名・住所から、下書き・非表示も含めて探せる", async () => {
    const headers = await parentLogin();
    await env.DB.prepare("UPDATE items SET title_reading = 'さんぷるわんすいぞくかん' WHERE id = 'it-aquarium-spot'").run();
    const { items }: AdminItemListResponse = await (await get("/api/admin/items", { headers })).json();
    expect(items.find((i) => i.id === "it-aquarium-spot")).toMatchObject({
      title_reading: "さんぷるわんすいぞくかん",
      place_address: "サンプル市みなと町5",
    });
    expect(items.find((i) => i.id === "it-gym-spot")).toMatchObject({ title_reading: null, place_address: null });

    const ids = (query: string, status: PublishStatus | null = null) =>
      filterAdminItems(items, { status, gap: null, query }).map((i) => i.id);
    // 読み（カタカナで打っても一致）
    expect(ids("スイゾクカン")).toEqual(["it-aquarium-spot"]);
    // 住所（全角数字・空白区切りの AND）
    expect(ids("みなと町 ５")).toEqual(["it-aquarium-spot"]);
    expect(ids("みなと町 もり町")).toEqual([]);
    // 場所名で、下書き・非表示の候補も出る
    expect(ids("森林公園")).toEqual(expect.arrayContaining(["it-draft", "it-hidden", "it-park-spot"]));
    expect(ids("森林公園", "hidden")).toEqual(["it-hidden"]);
    // 空の検索は状態の絞り込みだけ
    expect(ids("  ")).toHaveLength(items.length);
  });

  it("一覧の足りないものは編集画面の判定と一致し、写真は表示中だけを数える", async () => {
    const headers = await parentLogin();
    const media = (id: string, itemId: string | null, status: string, placeId: string | null = null) =>
      env.DB.prepare(
        `INSERT INTO media (id, r2_key, item_id, place_id, kind, content_type, byte_size, sha256, status, created_at)
         VALUES (?, ?, ?, ?, 'venue', 'image/png', 1, ?, ?, 'x')`,
      ).bind(id, `media/${id}`, itemId, placeId, id, status);
    const spot = (id: string, placeId: string | null, facility: string, experience: string) =>
      env.DB.prepare(
        `INSERT INTO items (id, kind, place_id, title, rain_policy, publish_status, facility_tags_status, experience_tags_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ok', 'hidden', ?, ?, 'x', 'x')`,
        // 常設スポットは DB が場所を必須にしているため、場所なしは event で確かめる
      ).bind(id, placeId ? "spot" : "event", placeId, id, facility, experience);
    const tag = (id: string, tagId: string) => env.DB.prepare("INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?)").bind(id, tagId);
    await env.DB.batch([
      media("m1", "it-science-spot", "active"),
      media("m2", "it-science-spot", "active"),
      media("m3", "it-science-spot", "pending"),
      media("m4", "it-science-spot", "hidden"),
      media("m5", "it-park-spot", "pending"),
      media("m6", "it-park-spot", "hidden"),
      media("m7", null, "active", "pl-sample-kids"),
      spot("t-no-place", null, "assessed", "assessed"),
      tag("t-no-place", "park"),
      spot("t-retired-tag", "pl-sample-park", "assessed", "assessed"),
      tag("t-retired-tag", "retired_tag"),
      spot("t-half-tags", "pl-sample-park", "unassessed", "assessed"),
      tag("t-half-tags", "park"),
      spot("t-ok", "pl-sample-park", "assessed", "assessed"),
      tag("t-ok", "park"),
      tag("t-ok", "retired_tag"),
    ]);

    const { items }: AdminItemListResponse = await (await get("/api/admin/items", { headers })).json();
    const of = (id: string) => items.find((i) => i.id === id)!;
    expect(of("it-science-spot")).toMatchObject({ missing: [], active_photo_count: 2 });
    expect(of("it-park-spot")).toMatchObject({ missing: [], active_photo_count: 0 });
    // 場所に付いた写真は、お出かけ先の写真に数えない
    expect(of("it-kids-spot").active_photo_count).toBe(0);
    expect(of("it-gym-spot").missing).toEqual(["rain", "position"]);
    expect(of("it-farm-spot").missing).toEqual(["position", "tags"]);
    expect(of("it-draft").missing).toEqual(["rain", "tags"]);
    expect(of("t-no-place")).toMatchObject({ missing: ["position"], place_name: null });
    expect(of("t-retired-tag").missing).toEqual(["tags"]);
    expect(of("t-half-tags").missing).toEqual(["tags"]);
    expect(of("t-ok").missing).toEqual([]);

    for (const item of items) {
      const one = await adminItem(item.id, headers);
      expect(item.missing, item.id).toEqual(missingForPublish(one));
      expect(item.active_photo_count, item.id).toBe(one.media.filter((m) => m.status === "active").length);
    }
    // 判定に使った列は返さない
    expect(Object.keys(of("t-ok")).sort()).toEqual(
      ["active_photo_count", "id", "missing", "place_address", "place_id", "place_name", "publish_status", "title", "title_reading", "updated_at"],
    );
    // 家族向けの API には出さない
    for (const path of ["/api/items", "/api/items/it-science-spot", "/api/map-items"]) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('"active_photo_count"');
      expect(text).not.toContain('"missing"');
    }
  });

  it("一覧の座標の片方だけがない場所も、位置なしとして扱う", () => {
    // DB は片方だけの座標を受け付けないため、判定の関数で確かめる
    const item = { rain_policy: "ok", facility_tags_status: "assessed", experience_tags_status: "assessed" } as const;
    expect(missingForPublish({ item, place: { latitude: 35, longitude: null }, tag_ids: ["park"] })).toEqual(["position"]);
  });

  it("一覧が発行する SQL の数は、件数によらない", async () => {
    const count = async () => {
      let n = 0;
      const DB = new Proxy(env.DB, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (key === "prepare") {
            return (sql: string) => {
              n++;
              return target.prepare(sql);
            };
          }
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await listAdminItems(DB);
      return n;
    };
    const before = await count();
    await env.DB.batch(
      Array.from({ length: 30 }, (_, i) =>
        env.DB.prepare("INSERT INTO items (id, kind, place_id, title, created_at, updated_at) VALUES (?, 'spot', 'pl-sample-park', 'x', 'x', 'x')").bind(`many-${i}`),
      ),
    );
    expect(await count()).toBe(before);
  });

  it("読みを保存でき、空にすると NULL。ひらがな以外は 400", async () => {
    const headers = await parentLogin();
    const patch = async (title_reading: unknown) => {
      const { item } = await adminItem("it-kids-spot", headers);
      return sendJson("PATCH", "/api/admin/items/it-kids-spot", { version: item.version, title_reading }, headers);
    };
    expect((await patch("さんぷるしみなみじどうかん")).status).toBe(200);
    expect((await adminItem("it-kids-spot", headers)).item.title_reading).toBe("さんぷるしみなみじどうかん");
    expect((await patch("サンプル")).status).toBe(400);
    expect((await patch("")).status).toBe(200);
    expect((await adminItem("it-kids-spot", headers)).item.title_reading).toBeNull();
  });

  it("指定した項目だけを変え、版を上げ、保存は変えない", async () => {
    const headers = await parentLogin();
    const before = await adminItem("it-woodshop-spot", headers);
    const res = await sendJson(
      "PATCH",
      "/api/admin/items/it-woodshop-spot",
      { version: before.item.version, rain_policy: "conditional", tag_ids: ["crafting"], experience_tags_status: "assessed" },
      headers,
    );
    expect(res.status).toBe(200);
    const after = await adminItem("it-woodshop-spot", headers);
    expect(after.item).toMatchObject({
      rain_policy: "conditional",
      version: before.item.version + 1,
      title: before.item.title,
      age_min: 6,
    });
    expect(after.item.parent_reviewed_at).not.toBeNull();
    expect(after.tag_ids).toEqual(["crafting"]);
    const { results } = await env.DB.prepare("SELECT item_id FROM bookmarks ORDER BY item_id").all();
    expect(results).toEqual([{ item_id: "it-park-spot" }, { item_id: "it-science-spot" }]);
  });

  it("古い版での編集は上書きせず 409。タグも変えない", async () => {
    const headers = await parentLogin();
    const before = await adminItem("it-science-spot", headers);
    await sendJson("PATCH", "/api/admin/items/it-science-spot", { version: before.item.version, title: "先の変更" }, headers);

    const res = await sendJson(
      "PATCH",
      "/api/admin/items/it-science-spot",
      { version: before.item.version, title: "後の変更", tag_ids: ["cooking"] },
      headers,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ current_version: before.item.version + 1 });
    const after = await adminItem("it-science-spot", headers);
    expect(after.item.title).toBe("先の変更");
    expect(after.tag_ids).toEqual(before.tag_ids);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE target_id = 'it-science-spot'").first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it("矛盾する入力は 400 で拒否し、何も変えない", async () => {
    const headers = await parentLogin();
    const { item } = await adminItem("it-woodshop-spot", headers);
    const bad = [
      { age_min_kind: "value", age_min: null },
      { age_min_kind: "value", age_min: 10, age_max_kind: "value", age_max: 5 },
      { tag_ids: ["not_a_tag"] },
      { publish_at: "now" },
      // 開催日は次のフェーズまで受け付けない
      { occurrences: [] },
      { official_url: "javascript:alert(1)" },
      { place_id: "pl-nowhere" },
    ];
    for (const patch of bad) {
      const res = await sendJson("PATCH", "/api/admin/items/it-woodshop-spot", { version: item.version, ...patch }, headers);
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
    expect((await adminItem("it-woodshop-spot", headers)).item.version).toBe(item.version);
  });

  it("URL・タイトル・場所だけで手動追加でき、公開するまで家族の画面に出ない（A11）", async () => {
    const headers = await parentLogin();
    const res = await sendJson(
      "POST",
      "/api/admin/items",
      { title: "親が見つけた工房", official_url: "https://example.com/ws", new_place_name: "親が見つけた工房" },
      headers,
    );
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect((await adminItem(id, headers)).item).toMatchObject({
      publish_status: "draft",
      parent_reviewed_at: null,
      rain_policy: "unknown",
      guardian_rule: "unknown",
      reservation_requirement: "unknown",
      price_status: "unknown",
    });
    expect((await get(`/api/items/${id}`)).status).toBe(404);
    const inbox: AdminInboxResponse = await (await get("/api/admin/inbox", { headers })).json();
    expect(inbox.entries.map((e) => e.item.id)).toContain(id);
  });

  it("場所なし・場所の二重指定の手動追加は拒否", async () => {
    const headers = await parentLogin();
    expect((await sendJson("POST", "/api/admin/items", { title: "x" }, headers)).status).toBe(400);
    expect(
      (await sendJson("POST", "/api/admin/items", { title: "x", place_id: "pl-sample-park", new_place_name: "y" }, headers)).status,
    ).toBe(400);
  });
});

describe("一覧の絞り込み", () => {
  const summary = (id: string, over: Partial<AdminItemSummary>): AdminItemSummary => ({
    id,
    title: id,
    title_reading: null,
    publish_status: "published",
    place_id: null,
    updated_at: "x",
    place_name: null,
    place_address: null,
    missing: [],
    active_photo_count: 1,
    ...over,
  });
  const items = [
    summary("もりの公園", { missing: ["rain", "tags"], active_photo_count: 0 }),
    summary("うみの公園", { missing: ["rain"] }),
    summary("もりの工房", { publish_status: "draft", missing: ["rain", "position"], active_photo_count: 0 }),
    summary("まちの工房", { publish_status: "hidden" }),
  ];

  it("状態・足りないもの・検索語のすべてに合うものだけを返す", () => {
    const ids = (status: PublishStatus | null, gap: ItemGap | null, query: string) =>
      filterAdminItems(items, { status, gap, query }).map((i) => i.id);
    expect(gapsOf(items[0]!)).toEqual(["rain", "tags", "photo"]);
    expect(ids(null, "rain", "")).toEqual(["もりの公園", "うみの公園", "もりの工房"]);
    expect(ids("published", "rain", "")).toEqual(["もりの公園", "うみの公園"]);
    expect(ids("published", "rain", "モリ")).toEqual(["もりの公園"]);
    expect(ids(null, "photo", "工房")).toEqual(["もりの工房"]);
    expect(ids("hidden", "photo", "")).toEqual([]);
  });

  it("状態の件数は足りないものと検索語で絞ったあとの数で、選んだ結果の数と一致する", () => {
    expect(countStatuses(items, { gap: null, query: "" })).toEqual({ all: 4, draft: 1, published: 2, hidden: 1 });
    expect(countStatuses(items, { gap: "photo", query: "もり" })).toEqual({ all: 2, draft: 1, published: 1, hidden: 0 });
    for (const gap of [null, ...itemGaps]) {
      for (const query of ["", "もり", "工房", "ない"]) {
        const counts = countStatuses(items, { gap, query });
        expect(counts.all).toBe(filterAdminItems(items, { status: null, gap, query }).length);
        for (const status of ["draft", "published", "hidden"] as const) {
          expect(counts[status]).toBe(filterAdminItems(items, { status, gap, query }).length);
        }
      }
    }
  });

  it("件数は状態と検索語で絞ったあとの数で、選んだ結果の数と一致する", () => {
    expect(countGaps(items, { status: null, query: "" })).toEqual({ rain: 3, position: 1, tags: 1, photo: 2 });
    expect(countGaps(items, { status: "published", query: "もり" })).toEqual({ rain: 1, position: 0, tags: 1, photo: 1 });
    for (const status of [null, "draft", "published", "hidden"] as const) {
      for (const query of ["", "もり", "工房", "ない"]) {
        const counts = countGaps(items, { status, query });
        for (const gap of itemGaps) expect(counts[gap]).toBe(filterAdminItems(items, { status, gap, query }).length);
      }
    }
  });
});

describe("出発地の入力の誤り", () => {
  it("数字でない・範囲の外・片方だけ・登録済みの位置の消去を、保存の前に見つける", () => {
    const field = (lat: string, lng: string, registered = true) => originInputError(lat, lng, registered)?.field ?? null;
    expect(field("35.1", "139.1")).toBeNull();
    expect(field("0", "0")).toBeNull();
    expect(field("", "", false)).toBeNull();
    expect(field("", "")).toBe("latitude");
    expect(field("あ", "139")).toBe("latitude");
    expect(field("91", "139")).toBe("latitude");
    expect(field("35", "")).toBe("longitude");
    expect(field("35", "181")).toBe("longitude");
    for (const sign of ["", "-"]) {
      expect(field(`${sign}90`, `${sign}180`)).toBeNull();
      expect(field(`${sign}90.000001`, "139")).toBe("latitude");
      expect(field("35", `${sign}180.000001`)).toBe("longitude");
      expect(field(`${sign}Infinity`, "139")).toBe("latitude");
      expect(field("35", `${sign}Infinity`)).toBe("longitude");
    }
    // 空白だけは空欄と同じ
    expect(field(" ", "　", false)).toBeNull();
    expect(field(" ", "　")).toBe("latitude");
    expect(field("", "139", false)).toBe("latitude");
    expect(field(" ", "139")).toBe("latitude");
    expect(field("35", " ", false)).toBe("longitude");
  });
});

describe("公開の条件（候補・場所・設定の編集）", () => {
  const patchItem = (id: string, body: Record<string, unknown>, headers: Record<string, string>) =>
    sendJson("PATCH", `/api/admin/items/${id}`, { version: 1, ...body }, headers);
  const audits = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>())!.n;

  it("決まっていないものを返す（検索カテゴリに入るかは問わない）", () => {
    const place = { latitude: 35, longitude: 139 };
    const item = { rain_policy: "ok", facility_tags_status: "assessed", experience_tags_status: "assessed" } as const;
    // park はどのカテゴリにも入らないが、種類としては決まっている
    expect(missingForPublish({ item, place, tag_ids: ["park"] })).toEqual([]);
    expect(missingForPublish({ item, place, tag_ids: ["vehicles"] })).toEqual(["tags"]);
    expect(missingForPublish({ item: { ...item, facility_tags_status: "unassessed" }, place, tag_ids: ["park"] })).toEqual(["tags"]);
    expect(missingForPublish({ item, place: { latitude: null, longitude: null }, tag_ids: ["park"] })).toEqual(["position"]);
    expect(missingForPublish({ item: { ...item, rain_policy: "unknown" }, place: null, tag_ids: [] })).toEqual(["rain", "position", "tags"]);
  });

  it("公開でない候補は、そろっていなければ公開にできない。同じ要求でそろえれば公開できる", async () => {
    const headers = await parentLogin();
    for (const id of ["it-draft", "it-hidden"]) {
      const before = await adminItem(id, headers);
      const n = await audits();
      const res = await patchItem(id, { publish_status: "published", title: "変えない" }, headers);
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ missing: ["rain", "tags"] });
      expect(await adminItem(id, headers)).toEqual(before);
      expect(await audits()).toBe(n);
      const complete = {
        publish_status: "published",
        rain_policy: "ok",
        tag_ids: ["park"],
        facility_tags_status: "assessed",
        experience_tags_status: "assessed",
      };
      expect((await patchItem(id, complete, headers)).status).toBe(200);
      expect((await adminItem(id, headers)).item.publish_status).toBe("published");
    }
  });

  it("もともと空の公開中の候補は、空が増えない変更ならできる", async () => {
    const headers = await parentLogin();
    // ジムは雨の日と位置、牧場は位置と種類が決まっていない
    expect((await patchItem("it-gym-spot", { title: "名前だけ直す" }, headers)).status).toBe(200);
    expect((await patchItem("it-farm-spot", { title: "名前だけ直す", rain_policy: "ok" }, headers)).status).toBe(200);
    const res = await patchItem("it-gym-spot", { version: 2, tag_ids: [] }, headers);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ missing: ["tags"] });
    expect((await patchItem("it-gym-spot", { version: 2, publish_status: "hidden", tag_ids: [] }, headers)).status).toBe(200);
  });

  it("種類の一部だけ欠けた公開中の候補から、残っている条件までは空にできない", async () => {
    const headers = await parentLogin();
    // 牧場は定義済みタグがあり facility だけ assessed（experience は unassessed）、位置もない
    const before = await adminItem("it-farm-spot", headers);
    expect(before.item).toMatchObject({ facility_tags_status: "assessed", experience_tags_status: "unassessed" });
    for (const patch of [
      { tag_ids: [] },
      { facility_tags_status: "unassessed" },
      { tag_ids: [], facility_tags_status: "assessed", experience_tags_status: "assessed" },
    ]) {
      const res = await patchItem("it-farm-spot", { title: "変えない", ...patch }, headers);
      expect(res.status, JSON.stringify(patch)).toBe(422);
      expect(await res.json()).toMatchObject({ missing: ["tags"] });
    }
    expect(await adminItem("it-farm-spot", headers)).toEqual(before);
    expect(await audits()).toBe(0);
    // 前からの空き（experience・位置）を残したまま、ほかの項目やタグの中身は直せる
    const patch = { title: "名前だけ直す", tag_ids: ["park"], experience_tags_status: "unassessed" };
    expect((await patchItem("it-farm-spot", patch, headers)).status).toBe(200);
    expect(await adminItem("it-farm-spot", headers)).toMatchObject({ item: { title: "名前だけ直す" }, tag_ids: ["park"] });
  });

  it("公開中の候補を新しく空にする変更は断り、何も書かない", async () => {
    const headers = await parentLogin();
    const before = await adminItem("it-science-spot", headers);
    const cases: [Record<string, unknown>, string][] = [
      [{ rain_policy: "unknown" }, "rain"],
      [{ tag_ids: [] }, "tags"],
      [{ experience_tags_status: "unassessed" }, "tags"],
      [{ place_id: "pl-sample-gym" }, "position"],
    ];
    for (const [patch, missing] of cases) {
      const res = await patchItem("it-science-spot", { title: "変えない", ...patch }, headers);
      expect(res.status, JSON.stringify(patch)).toBe(422);
      expect(await res.json()).toMatchObject({ missing: [missing] });
    }
    expect(await adminItem("it-science-spot", headers)).toEqual(before);
    expect(await audits()).toBe(0);
    expect((await patchItem("it-science-spot", { place_id: "pl-sample-park" }, headers)).status).toBe(200);
  });

  it("位置のない場所への付け替えは、元の場所に位置がなくても断る。確認待ちの候補ならできる", async () => {
    const headers = await parentLogin();
    expect((await patchItem("it-gym-spot", { place_id: "pl-sample-farm" }, headers)).status).toBe(422);
    expect((await patchItem("it-gym-spot", { place_id: "pl-sample-park" }, headers)).status).toBe(200);
    expect((await patchItem("it-draft", { place_id: "pl-sample-farm" }, headers)).status).toBe(200);
  });

  it("公開中の候補が 1 件でも使う場所の座標は消せない（動かすのはできる）", async () => {
    const headers = await parentLogin();
    // この場所は、公開中・確認待ち・非公開の候補が共有している
    const patchPlace = (body: Record<string, unknown>) => sendJson("PATCH", "/api/admin/places/pl-sample-park", body, headers);
    const place = () => env.DB.prepare("SELECT * FROM places WHERE id = 'pl-sample-park'").first();
    const before = await place();
    const res = await patchPlace({ version: 1, name: "変えない", latitude: null, longitude: null });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ missing: ["position"] });
    expect(await place()).toEqual(before);
    expect(await audits()).toBe(0);
    expect((await patchPlace({ version: 1, latitude: 35.71, longitude: 139.71 })).status).toBe(200);
  });

  it("登録済みの出発地の座標は消せない（未登録のまま・変更はできる）", async () => {
    const headers = await parentLogin();
    const patch = (body: Record<string, unknown>) => sendJson("PATCH", "/api/admin/settings", body, headers);
    const none = { origin_latitude: null, origin_longitude: null };
    expect((await patch({ version: 1, ...none })).status).toBe(200);
    expect((await patch({ version: 2, origin_latitude: 35.1, origin_longitude: 139.1 })).status).toBe(200);
    const row = () => env.DB.prepare("SELECT * FROM family_settings").first();
    const [before, n] = [await row(), await audits()];
    expect((await patch({ version: 3, origin_label: "変えない", ...none })).status).toBe(422);
    expect(await row()).toEqual(before);
    expect(await audits()).toBe(n);
    expect((await patch({ version: 3, origin_latitude: 35.2, origin_longitude: 139.2 })).status).toBe(200);
  });

  it("判定と書き込みの間に条件が破れたら、何も書かずに断る", async () => {
    const headers = await parentLogin();
    const race = async (path: string, body: unknown, interfere: string) => {
      const DB = new Proxy(env.DB, {
        get(target, key) {
          if (key === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              await target.prepare(interfere).run();
              return target.batch(stmts);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const ctx = createExecutionContext();
      const request = new Request(`${ORIGIN}${path}`, {
        method: "PATCH",
        headers: { Origin: ORIGIN, "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const res = await app.fetch(request, { ...env, DB }, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const clearKids = "UPDATE places SET latitude = NULL, longitude = NULL, position_accuracy = 'unknown' WHERE id = 'pl-sample-kids'";
    const moved = await race("/api/admin/items/it-science-spot", { version: 1, place_id: "pl-sample-kids", tag_ids: ["park"] }, clearKids);
    expect(moved.status).toBe(422);
    const science = await adminItem("it-science-spot", headers);
    expect(science.item).toMatchObject({ place_id: "pl-sample-science", version: 1 });
    expect(science.tag_ids).not.toEqual(["park"]);

    // 場所を変えずに公開にするだけでも、直前に座標が消えていたら公開しない
    await env.DB.prepare("UPDATE items SET publish_status = 'hidden' WHERE id = 'it-woodshop-spot'").run();
    const woodshop = await adminItem("it-woodshop-spot", headers);
    const published = await race(
      "/api/admin/items/it-woodshop-spot",
      { version: 1, publish_status: "published" },
      `UPDATE places SET latitude = NULL, longitude = NULL, position_accuracy = 'unknown' WHERE id = '${woodshop.item.place_id}'`,
    );
    expect(published.status).toBe(422);
    expect(await published.json()).toMatchObject({ missing: ["position"] });
    expect((await adminItem("it-woodshop-spot", headers)).item).toEqual(woodshop.item);

    await env.DB.prepare("UPDATE items SET publish_status = 'hidden' WHERE id = 'it-aquarium-spot'").run();
    const cleared = await race(
      "/api/admin/places/pl-sample-aquarium",
      { version: 1, latitude: null, longitude: null },
      "UPDATE items SET publish_status = 'published' WHERE id = 'it-aquarium-spot'",
    );
    expect(cleared.status).toBe(422);
    const row = await env.DB.prepare("SELECT latitude, version FROM places WHERE id = 'pl-sample-aquarium'").first();
    expect(row).toEqual({ latitude: 35.65, version: 1 });
    expect(await audits()).toBe(0);
  });
});

describe("場所と移動の編集", () => {
  it("座標のない場所も、公開中の候補が使っていてもほかの項目を直せる", async () => {
    const headers = await parentLogin();
    const patch = (body: Record<string, unknown>) => sendJson("PATCH", "/api/admin/places/pl-sample-gym", body, headers);
    expect((await patch({ version: 1, address_text: "架空県架空市1-2" })).status).toBe(200);
    // 空のままの座標を一緒に送っても、消したことにはならない
    expect((await patch({ version: 2, name: "架空ジム", latitude: null, longitude: null })).status).toBe(200);
    const row = await env.DB.prepare("SELECT name, address_text, latitude, version FROM places WHERE id = 'pl-sample-gym'").first();
    expect(row).toEqual({ name: "架空ジム", address_text: "架空県架空市1-2", latitude: null, version: 3 });
  });

  it("座標を消すと精度も不明に戻す。緯度だけの変更は拒否", async () => {
    const headers = await parentLogin();
    expect((await sendJson("PATCH", "/api/admin/places/pl-sample-park", { version: 1, latitude: 35 }, headers)).status).toBe(400);
    // 公開中の候補が使っていなければ消せる
    await env.DB.prepare("UPDATE items SET publish_status = 'hidden' WHERE place_id = 'pl-sample-park' AND publish_status = 'published'").run();
    const res = await sendJson("PATCH", "/api/admin/places/pl-sample-park", { version: 1, latitude: null, longitude: null }, headers);
    expect(res.status).toBe(200);
    const body: AdminPlaceResponse = await (await get("/api/admin/places/pl-sample-park", { headers })).json();
    expect(body.place).toMatchObject({ latitude: null, position_accuracy: "unknown", version: 2 });
    // 親が消した座標は、住所検索で埋め直さない
    expect(body.place.position_source).toBe("parent");
  });

  it("手段の表示と親の目安を変更でき、一覧に反映される（A08・A09）", async () => {
    const headers = await parentLogin();
    const res = await sendJson(
      "PATCH",
      "/api/admin/places/pl-sample-park/transport",
      {
        version: 1,
        preferences: [{ mode: "car", visibility: "hide", note: "駐車場なし" }],
        estimates: [
          { mode: "bicycle", route_status: "estimated", minutes: 21, basis: "door_to_door" },
          { mode: "transit", route_status: "no_route" },
        ],
      },
      headers,
    );
    expect(res.status).toBe(200);
    const detail: ItemDetailResponse = await (await get("/api/items/it-park-spot")).json();
    const views = Object.fromEntries(detail.travel!.map((v) => [v.mode, v]));
    expect(views.car?.visible).toBe(false);
    expect(views.bicycle).toMatchObject({ visible: false, estimate: { minutes: 21 } });
    expect(views.transit).toMatchObject({ visible: true, estimate: { route_status: "no_route", minutes: null } });
  });

  it("出発地点を変えると古い所要時間を現行の値として使わない", async () => {
    const headers = await parentLogin();
    const settings: AdminSettingsResponse = await (await get("/api/admin/settings", { headers })).json();
    const res = await sendJson(
      "PATCH",
      "/api/admin/settings",
      { version: settings.version, origin_latitude: 35.1, origin_longitude: 139.1 },
      headers,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as AdminSettingsResponse).origin_version).toBe(settings.origin_version + 1);

    const list: ItemListResponse = await (await get("/api/items?modes=bicycle&include_unknown=true")).json();
    expect(list.items.map((i) => i.id)).not.toContain("it-park-spot");
    const detail: ItemDetailResponse = await (await get("/api/items/it-park-spot")).json();
    expect(detail.travel?.find((v) => v.mode === "bicycle")).toMatchObject({ estimate: null, stale_only: true });
  });

  it("自宅を設定すると場所ごとの距離を保存し、日帰り・旅行で絞り込める。ピンを動かすと計算し直す", async () => {
    const headers = await parentLogin();
    const settings: AdminSettingsResponse = await (await get("/api/admin/settings", { headers })).json();
    await sendJson("PATCH", "/api/admin/settings", { version: settings.version, origin_latitude: 35.68, origin_longitude: 139.76 }, headers);
    const science: AdminPlaceResponse = await (await get("/api/admin/places/pl-sample-science", { headers })).json();
    expect(science.place).toMatchObject({ home_distance_km: 0, version: 1 });
    const gym: AdminPlaceResponse = await (await get("/api/admin/places/pl-sample-gym", { headers })).json();
    expect(gym.place.home_distance_km).toBeNull();

    const dayTrip: ItemListResponse = await (await get("/api/items?trip=day_trip")).json();
    expect(dayTrip.items.map((i) => i.id)).toContain("it-science-spot");
    expect(dayTrip.items.every((i) => i.trip === "day_trip")).toBe(true);

    // 北へ緯度 1 度（約 111km）動かすと旅行になる
    const res = await sendJson("PATCH", "/api/admin/places/pl-sample-science", { version: 1, latitude: 36.68, longitude: 139.76 }, headers);
    expect(res.status).toBe(200);
    const trip: ItemListResponse = await (await get("/api/items?trip=trip")).json();
    expect(trip.items.map((i) => i.id)).toEqual(["it-science-spot"]);
  });

  it("一般の設定 API と監査ログに自宅の座標を出さない（A21）", async () => {
    const headers = await parentLogin();
    await sendJson("PATCH", "/api/admin/settings", { version: 1, origin_latitude: 35.123, origin_longitude: 139.456 }, headers);
    const text = await (await get("/api/settings")).text();
    expect(text).not.toMatch(/35\.123|139\.456|latitude|longitude/);
    const { results } = await env.DB.prepare("SELECT * FROM audit_log WHERE target_type = 'settings'").all();
    expect(JSON.stringify(results)).not.toMatch(/35\.123|139\.456/);
  });
});
