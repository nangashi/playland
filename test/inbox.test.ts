import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AdminInboxResponse, ItemDetailResponse } from "../src/domain/api";
import { applyPhotoChoice, coverToSend, keepCover } from "../src/domain/admin";
import { itemResolver, stagePhotos } from "../src/ingest/photos";
import { app } from "../src/server/app";
import { get, ORIGIN, parentLogin, seed, sendJson, testPng } from "./helpers";

// 取り込める大きさの PNG と、中身の違う 2 枚目
const PNG = testPng();
const PNG2 = Uint8Array.from([...PNG, 0]);

/** it-draft（下書き）と it-park-spot（公開中）に採用待ちの写真を 2 枚ずつ置く */
async function stage(itemId: string): Promise<string[]> {
  const candidate = {
    item: { item_id: itemId },
    image_url: "https://example.com/a.png",
    page_url: "https://example.com/",
    kind: "venue" as const,
    credit: "公式サイト",
    caption: null,
  };
  const outcomes = await stagePhotos(
    env.DB,
    env.MEDIA,
    [PNG, PNG2].map((bytes, index) => ({ index, candidate, bytes })),
    { resolveItem: itemResolver(env.DB) },
  );
  return outcomes.map((o) => o.media_id!);
}

async function inbox(headers: Record<string, string>): Promise<AdminInboxResponse> {
  const res = await get("/api/admin/inbox", { headers });
  expect(res.status).toBe(200);
  return res.json();
}

const pendingIds = async (id: string) =>
  (await env.DB.prepare("SELECT id FROM media WHERE item_id = ? AND status = 'pending'").bind(id).all<{ id: string }>()).results.map((r) => r.id);

/** 画面に出ていた採用待ちの写真は、指定しなければ今の顔ぶれを送る */
const decide = async (id: string, body: Record<string, unknown>, headers: Record<string, string>) =>
  sendJson("POST", `/api/admin/inbox/${id}`, { pending_media_ids: await pendingIds(id), ...body }, headers);

/** 公開の条件（雨の日・種類。位置は場所にある）をそろえる */
const completeDraft = () =>
  env.DB.batch([
    env.DB.prepare(
      "UPDATE items SET rain_policy = 'ok', facility_tags_status = 'assessed', experience_tags_status = 'assessed' WHERE id = 'it-draft'",
    ),
    env.DB.prepare("INSERT INTO item_tags (item_id, tag_id) VALUES ('it-draft', 'park')"),
  ]);

/** 断ったときに変わってはいけないもの */
const snapshot = async () => {
  const all = async (sql: string) => (await env.DB.prepare(sql).all()).results;
  return {
    items: await all("SELECT * FROM items ORDER BY id"),
    tags: await all("SELECT * FROM item_tags ORDER BY item_id, tag_id"),
    places: await all("SELECT * FROM places ORDER BY id"),
    media: await all("SELECT * FROM media ORDER BY id"),
    audit: await all("SELECT * FROM audit_log ORDER BY id"),
    files: (await env.MEDIA.list()).objects.map((o) => o.key),
  };
};

beforeEach(async () => {
  await seed();
  await env.DB.prepare(
    `INSERT INTO source_entries (id, item_id, source_id, source_key, url, fetched_at, evidence, needs_review, suggested_tags, batch_id, created_at)
     VALUES ('se-1', 'it-draft', 'official-site', 'draft', 'https://example.com/', 'x',
             '[{"field":"item.price","text":"大人500円","source_url":"https://example.com/"}]', '["休館日を確認"]', '["恐竜"]', 'b1', 'x')`,
  ).run();
});

describe("確認待ち", () => {
  it("親セッションなしでは見られない・判断できない", async () => {
    expect((await get("/api/admin/inbox")).status).toBe(401);
    expect((await decide("it-draft", { version: 1, decision: "publish" }, {})).status).toBe(401);
    const [mediaId] = await stage("it-draft");
    expect((await get(`/api/admin/media/${mediaId}/file`)).status).toBe(401);
  });

  it("下書きと、採用待ちの写真がある候補を、根拠・要確認と一緒に返す", async () => {
    await stage("it-park-spot");
    const headers = await parentLogin();
    const { entries } = await inbox(headers);
    expect(entries.map((e) => e.item.id).sort()).toEqual(["it-draft", "it-park-spot"]);
    const draft = entries.find((e) => e.item.id === "it-draft")!;
    expect(draft.sources[0]).toMatchObject({
      evidence: [{ field: "item.price", text: "大人500円" }],
      needs_review: ["休館日を確認"],
      suggested_tags: ["恐竜"],
    });
    const park = entries.find((e) => e.item.id === "it-park-spot")!;
    expect(park.media.map((m) => m.status)).toEqual(["pending", "pending"]);
  });

  it("採用待ちの写真は親の画面でだけ見られる", async () => {
    const [mediaId] = await stage("it-park-spot");
    const headers = await parentLogin();
    expect((await get(`/media/${mediaId}`)).status).toBe(404);
    const res = await get(`/api/admin/media/${mediaId}/file`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    // 通常の表示切り替えでは採用待ちを表示にできない
    await sendJson("PATCH", `/api/admin/media/${mediaId}`, { status: "active" }, headers);
    const row = await env.DB.prepare("SELECT status FROM media WHERE id = ?").bind(mediaId).first();
    expect(row).toEqual({ status: "pending" });
  });

  it("公開すると一覧に出て、選んだ写真だけを表示し、選ばなかった写真は消す", async () => {
    const [keep, drop] = await stage("it-draft");
    await completeDraft();
    const headers = await parentLogin();
    const res = await decide("it-draft", { version: 1, decision: "publish", accept_media_ids: [keep] }, headers);
    expect(res.status).toBe(200);

    const detail: ItemDetailResponse = await (await get("/api/items/it-draft")).json();
    expect(detail.cover).toEqual({ id: keep, kind: "venue" });
    expect(detail.media.map((m) => m.id)).toEqual([keep]);
    const row = await env.DB.prepare("SELECT status, reviewed_by, reviewed_at FROM media WHERE id = ?").bind(keep).first();
    expect(row).toMatchObject({ status: "active" });
    expect(row?.reviewed_at).not.toBeNull();
    expect(await env.DB.prepare("SELECT id FROM media WHERE id = ?").bind(drop).first()).toBeNull();
    expect(await env.MEDIA.get(`media/${drop}`)).toBeNull();
    expect((await inbox(headers)).entries).toEqual([]);
  });

  it("見送ると非表示になり、採用待ちの写真はすべて消す", async () => {
    const ids = await stage("it-draft");
    const headers = await parentLogin();
    const res = await decide("it-draft", { version: 1, decision: "reject", accept_media_ids: ids }, headers);
    expect(res.status).toBe(200);
    const item = await env.DB.prepare("SELECT publish_status FROM items WHERE id = 'it-draft'").first();
    expect(item).toEqual({ publish_status: "hidden" });
    expect((await get("/api/items/it-draft")).status).toBe(404);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE item_id = 'it-draft'").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("公開中の候補は写真だけを確定できる（公開状態は変えない）", async () => {
    const [keep] = await stage("it-park-spot");
    const headers = await parentLogin();
    expect((await decide("it-park-spot", { version: 1, decision: "publish" }, headers)).status).toBe(409);
    const res = await decide("it-park-spot", { version: 1, decision: "photos", accept_media_ids: [keep] }, headers);
    expect(res.status).toBe(200);
    const detail: ItemDetailResponse = await (await get("/api/items/it-park-spot")).json();
    expect(detail.media.map((m) => m.id)).toEqual([keep]);
  });

  it("他の端末で先に変わっていたら、何も変えずに 409", async () => {
    const [keep] = await stage("it-draft");
    const headers = await parentLogin();
    const res = await decide("it-draft", { version: 99, decision: "publish", accept_media_ids: [keep] }, headers);
    expect(res.status).toBe(409);
    const item = await env.DB.prepare("SELECT publish_status FROM items WHERE id = 'it-draft'").first();
    expect(item).toEqual({ publish_status: "draft" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM media WHERE item_id = 'it-draft' AND status = 'pending'").first<{ n: number }>();
    expect(n?.n).toBe(2);
  });

  it("他の候補の写真を採用できない", async () => {
    const [other] = await stage("it-park-spot");
    await completeDraft();
    const headers = await parentLogin();
    const res = await decide("it-draft", { version: 1, decision: "publish", accept_media_ids: [other] }, headers);
    expect(res.status).toBe(200);
    const row = await env.DB.prepare("SELECT status FROM media WHERE id = ?").bind(other).first();
    expect(row).toEqual({ status: "pending" });
  });
});

describe("公開の条件（確認画面）", () => {
  const publish = { version: 1, decision: "publish" };

  it("足りないものがあれば 422 で名前を返し、写真も監査ログも変えない", async () => {
    await stage("it-draft");
    const headers = await parentLogin();
    const before = await snapshot();
    const res = await decide("it-draft", publish, headers);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ missing: ["rain", "tags"], error: expect.stringContaining("雨の日・種類") });
    expect(await snapshot()).toEqual(before);
  });

  it("1 つずつ欠けていても断り、そろえば公開できる", async () => {
    await completeDraft();
    const headers = await parentLogin();
    const cases: [string, string, string][] = [
      ["UPDATE items SET rain_policy = 'unknown' WHERE id = 'it-draft'", "UPDATE items SET rain_policy = 'ok' WHERE id = 'it-draft'", "rain"],
      ["UPDATE items SET place_id = 'pl-sample-gym' WHERE id = 'it-draft'", "UPDATE items SET place_id = 'pl-sample-park' WHERE id = 'it-draft'", "position"],
      ["UPDATE items SET experience_tags_status = 'unassessed' WHERE id = 'it-draft'", "UPDATE items SET experience_tags_status = 'assessed' WHERE id = 'it-draft'", "tags"],
      // 廃止したタグだけでは決まったことにしない
      ["UPDATE item_tags SET tag_id = 'vehicles' WHERE item_id = 'it-draft'", "UPDATE item_tags SET tag_id = 'park' WHERE item_id = 'it-draft'", "tags"],
    ];
    for (const [breakIt, fix, missing] of cases) {
      await env.DB.prepare(breakIt).run();
      const res = await decide("it-draft", publish, headers);
      expect(res.status, breakIt).toBe(422);
      expect(await res.json()).toMatchObject({ missing: [missing] });
      await env.DB.prepare(fix).run();
    }
    expect((await decide("it-draft", publish, headers)).status).toBe(200);
    expect((await get("/api/items/it-draft")).status).toBe(200);
  });

  it("足りないものがあっても見送れる", async () => {
    const headers = await parentLogin();
    expect((await decide("it-draft", { version: 1, decision: "reject" }, headers)).status).toBe(200);
  });

  it("もともと空の公開中の候補も、写真だけ確定できる", async () => {
    const [keep] = await stage("it-gym-spot");
    const headers = await parentLogin();
    const res = await decide("it-gym-spot", { version: 1, decision: "photos", accept_media_ids: [keep] }, headers);
    expect(res.status).toBe(200);
  });
});

describe("見ていない写真を消さない", () => {
  it("採用待ちの一覧は必須", async () => {
    const headers = await parentLogin();
    const res = await sendJson("POST", "/api/admin/inbox/it-draft", { version: 1, decision: "reject" }, headers);
    expect(res.status).toBe(400);
  });

  it("顔ぶれが違えば、公開・見送り・写真だけのどれも 409 で、何も書かず何も消さない", async () => {
    const [a, b] = (await stage("it-draft")) as [string, string];
    const [c, d] = (await stage("it-park-spot")) as [string, string];
    await completeDraft();
    const headers = await parentLogin();
    const before = await snapshot();
    for (const pending_media_ids of [[], [a], [a, "already-gone"], [a, b, "already-gone"]]) {
      for (const decision of ["publish", "reject"]) {
        const res = await decide("it-draft", { version: 1, decision, pending_media_ids }, headers);
        expect(res.status, `${decision} ${pending_media_ids}`).toBe(409);
        expect(await res.json()).toMatchObject({ current_version: 1 });
      }
    }
    expect((await decide("it-park-spot", { version: 1, decision: "photos", accept_media_ids: [c], pending_media_ids: [c] }, headers)).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    // 順番と重複は問わない
    expect((await decide("it-park-spot", { version: 1, decision: "photos", pending_media_ids: [d, c, d] }, headers)).status).toBe(200);
  });
});

describe("判定と書き込みの間の変更", () => {
  /** 書き込み（batch）の直前に別の変更を割り込ませて、確認の判断を送る */
  async function decideWithRace(body: Record<string, unknown>, interfere: () => Promise<unknown>) {
    const headers = await parentLogin();
    const pending_media_ids = await pendingIds("it-draft");
    let before: Awaited<ReturnType<typeof snapshot>> | undefined;
    const DB = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            await interfere();
            before = await snapshot();
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/admin/inbox/it-draft`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ version: 1, pending_media_ids, ...body }),
      }),
      { ...env, DB },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(before).toBeDefined();
    expect(await snapshot()).toEqual(before);
    return res;
  }

  it("場所の座標が消えていたら公開しない", async () => {
    await stage("it-draft");
    await completeDraft();
    const res = await decideWithRace({ decision: "publish" }, () =>
      env.DB.prepare("UPDATE places SET latitude = NULL, longitude = NULL, position_accuracy = 'unknown' WHERE id = 'pl-sample-park'").run(),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ missing: ["position"] });
  });

  it("新しい写真が届いていたら、公開も見送りもしない", async () => {
    await completeDraft();
    for (const decision of ["publish", "reject"]) {
      await env.DB.prepare("DELETE FROM media").run();
      const [first] = (await stage("it-draft")) as [string, string];
      await env.DB.prepare("UPDATE media SET item_id = 'it-gym-spot' WHERE id = ?").bind(first).run();
      const res = await decideWithRace({ decision }, () =>
        env.DB.prepare("UPDATE media SET item_id = 'it-draft' WHERE id = ?").bind(first).run(),
      );
      expect(res.status, decision).toBe(409);
    }
  });

  it("外す写真・一覧に使ういまの写真が表示中でなくなっていたら、確定しない", async () => {
    await completeDraft();
    const [a, b, c] = ["cur-a", "cur-b", "cur-c"];
    const reset = () =>
      env.DB.batch([
        env.DB.prepare("DELETE FROM media"),
        ...[a, b, c].map((id, i) =>
          env.DB
            .prepare(
              `INSERT INTO media (id, r2_key, item_id, kind, content_type, byte_size, sha256, sort_order, created_at)
               VALUES (?, ?, 'it-draft', 'venue', 'image/png', 1, ?, ?, 'x')`,
            )
            .bind(id, `media/${id}`, id, i),
        ),
      ]);
    for (const body of [{ cover_media_id: b }, { hide_media_ids: [a, b] }, { hide_media_ids: [a], cover_media_id: b }]) {
      for (const sql of ["UPDATE media SET status = 'hidden' WHERE id = ?", "DELETE FROM media WHERE id = ?"]) {
        for (const decision of ["publish", "photos"]) {
          await reset();
          const res = await decideWithRace({ decision, ...body }, () => env.DB.prepare(sql).bind(b).run());
          expect(res.status, JSON.stringify([decision, body, sql])).toBe(409);
          expect(await res.json()).toMatchObject({ current_version: 1 });
        }
      }
    }
    // 指定していない写真が変わっただけなら確定できる
    await reset();
    await env.DB.prepare("UPDATE media SET status = 'hidden' WHERE id = ?").bind(c).run();
    const res = await decide("it-draft", { version: 1, decision: "publish", hide_media_ids: [a], cover_media_id: b }, await parentLogin());
    expect(res.status).toBe(200);
  });

  it("候補が変更されていたら公開しない", async () => {
    await completeDraft();
    const res = await decideWithRace({ decision: "publish" }, () =>
      env.DB.prepare("UPDATE items SET rain_policy = 'unknown', version = 2 WHERE id = 'it-draft'").run(),
    );
    expect(res.status).toBe(409);
  });
});

describe("確認画面での写真の入れ替え", () => {
  const PARK = "it-park-spot";

  /** 表示中の 2 枚（old1 が一覧の 1 枚）と採用待ちの 2 枚がある公開中の候補 */
  async function setup() {
    await env.DB.batch(
      ["old1", "old2"].map((id, i) =>
        env.DB
          .prepare(
            `INSERT INTO media (id, r2_key, item_id, kind, content_type, byte_size, sha256, sort_order, created_at)
             VALUES (?, ?, ?, 'venue', 'image/png', 1, ?, ?, 'x')`,
          )
          .bind(id, `media/${id}`, PARK, id, i),
      ),
    );
    const [new1, new2] = (await stage(PARK)) as [string, string];
    return { new1, new2, headers: await parentLogin() };
  }

  const rows = async () =>
    (
      await env.DB.prepare("SELECT id, status, sort_order FROM media WHERE item_id = ? ORDER BY sort_order")
        .bind(PARK)
        .all<{ id: string; status: string; sort_order: number }>()
    ).results;
  const photoLogs = async () =>
    (
      await env.DB.prepare(
        "SELECT target_id, action, changed_fields FROM audit_log WHERE target_type = 'media' AND actor != 'ingest-photos' ORDER BY id",
      ).all()
    ).results;

  it("いまの写真を外し、採用した写真を一覧の 1 枚にする（ほかの並びは変えない）", async () => {
    const { new1, new2, headers } = await setup();
    const body = { version: 1, decision: "photos", accept_media_ids: [new1, new2], hide_media_ids: ["old1"], cover_media_id: new2 };
    expect((await decide(PARK, body, headers)).status).toBe(200);
    expect(await rows()).toEqual([
      { id: new2, status: "active", sort_order: -1 },
      { id: "old1", status: "hidden", sort_order: 0 },
      { id: "old2", status: "active", sort_order: 1 },
      { id: new1, status: "active", sort_order: 2 },
    ]);
    const detail: ItemDetailResponse = await (await get(`/api/items/${PARK}`)).json();
    expect(detail.cover?.id).toBe(new2);
    expect(await photoLogs()).toEqual([
      { target_id: "old1", action: "hide", changed_fields: '["status"]' },
      { target_id: new2, action: "update", changed_fields: '["sort_order"]' },
    ]);
  });

  it("いまの写真も一覧の 1 枚にでき、指定しなければ並びは変わらない", async () => {
    const { new1, headers } = await setup();
    expect((await decide(PARK, { version: 1, decision: "photos", accept_media_ids: [new1] }, headers)).status).toBe(200);
    expect((await rows()).map((r) => r.id)).toEqual(["old1", "old2", new1]);
    expect((await decide(PARK, { version: 2, decision: "photos", cover_media_id: "old2" }, headers)).status).toBe(200);
    expect((await rows()).map((r) => r.id)).toEqual(["old2", "old1", new1]);
  });

  it("該当しない写真の指定は 409（形式の誤りは 400）で、何も変えない", async () => {
    const { new1, new2, headers } = await setup();
    const [other] = await stage("it-draft");
    await env.DB.prepare("UPDATE media SET status = 'active' WHERE id = ?").bind(other).run();
    const before = await rows();
    for (const bad of [
      { hide_media_ids: [other] },
      { hide_media_ids: [new1] },
      { hide_media_ids: ["old1", "no-such-media"] },
      { cover_media_id: other },
      { cover_media_id: "no-such-media" },
      // 採用しない写真・外す写真
      { cover_media_id: new2 },
      { cover_media_id: "old1", hide_media_ids: ["old1"] },
    ]) {
      const res = await decide(PARK, { version: 1, decision: "photos", accept_media_ids: [new1], ...bad }, headers);
      expect(res.status, JSON.stringify(bad)).toBe(409);
      expect(await res.json()).toMatchObject({ current_version: 1 });
    }
    for (const bad of [{ hide_media_ids: "old1" }, { cover_media_id: 1 }]) {
      expect((await decide(PARK, { version: 1, decision: "photos", ...bad }, headers)).status).toBe(400);
    }
    expect(await rows()).toEqual(before);
    expect(await photoLogs()).toEqual([]);
    expect(await env.DB.prepare("SELECT version FROM items WHERE id = ?").bind(PARK).first()).toEqual({ version: 1 });
  });

  it("写真が 100 枚を超えていても、まとめて残す・外すができる", async () => {
    const { headers } = await setup();
    const add = (prefix: string, status: string) =>
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
         INSERT INTO media (id, r2_key, item_id, kind, content_type, byte_size, sha256, sort_order, status, created_at)
         SELECT ?1 || i, 'media/' || ?1 || i, ?2, 'venue', 'image/png', 1, ?1 || i, 100 + i, ?3, 'x' FROM n`,
      ).bind(prefix, PARK, status);
    await env.DB.batch([add("many-a", "active"), add("many-p", "pending")]);
    const ids = (await rows()).filter((r) => r.id.startsWith("many-a")).map((r) => r.id);
    const accept = await pendingIds(PARK);
    const res = await decide(PARK, { version: 1, decision: "photos", accept_media_ids: accept, hide_media_ids: ids }, headers);
    expect(res.status).toBe(200);
    const after = await rows();
    expect(after.filter((r) => r.status === "hidden")).toHaveLength(120);
    expect(after.filter((r) => r.status === "active")).toHaveLength(2 + accept.length);
  });

  it("版がずれていたら、写真の指定が古くても 409 で何も変えない", async () => {
    const { new1, headers } = await setup();
    const before = await rows();
    for (const cover_media_id of [new1, "no-such-media"]) {
      const body = { version: 99, decision: "photos", accept_media_ids: [new1], hide_media_ids: ["old1"], cover_media_id };
      expect((await decide(PARK, body, headers)).status).toBe(409);
    }
    expect(await rows()).toEqual(before);
    expect(await photoLogs()).toEqual([]);
  });

  it("見送りでは、外す・一覧に使うの指定を無視する", async () => {
    await setup();
    await env.DB.prepare("UPDATE items SET publish_status = 'draft' WHERE id = ?").bind(PARK).run();
    const headers = await parentLogin();
    const body = { version: 1, decision: "reject", hide_media_ids: ["old1"], cover_media_id: "no-such-media" };
    expect((await decide(PARK, body, headers)).status).toBe(200);
    expect(await rows()).toEqual([
      { id: "old1", status: "active", sort_order: 0 },
      { id: "old2", status: "active", sort_order: 1 },
    ]);
  });

  it("画面の選び直し：残っていればそのまま、残らなければ先頭、なければ null", () => {
    expect(keepCover("b", ["a", "b"])).toBe("b");
    expect(keepCover("c", ["a", "b"])).toBe("a");
    expect(keepCover(null, ["a"])).toBe("a");
    expect(keepCover("a", [])).toBeNull();
  });

  it("残しておいた写真の選択を今の写真に合わせる：新しい写真だけ初期値（残す）にする", () => {
    const m = (id: string, status: "active" | "pending" | "hidden") => ({ id, status });
    const media = [m("old1", "active"), m("old2", "active"), m("new1", "pending"), m("new2", "pending")];
    expect(applyPhotoChoice(null, media)).toEqual({ accepted: new Set(["new1", "new2"]), removed: new Set(), cover: "old1" });
    const saved = { seen: ["new1", "new2"], accepted: ["new2"], removed: ["old1"], cover: "new2" };
    expect(applyPhotoChoice(saved, media)).toEqual({ accepted: new Set(["new2"]), removed: new Set(["old1"]), cover: "new2" });
    expect(applyPhotoChoice(saved, [...media, m("new3", "pending")]).accepted).toEqual(new Set(["new2", "new3"]));
    // 一覧に使うつもりの写真がなくなったら、残る写真の先頭
    expect(applyPhotoChoice(saved, [m("old1", "hidden"), m("old2", "active"), m("new1", "pending")])).toEqual({
      accepted: new Set(),
      removed: new Set(),
      cover: "old2",
    });
  });

  it("画面から送る一覧の 1 枚：今のままなら null、変わるときだけ送る", () => {
    const media = [
      { id: "hidden", status: "hidden" as const },
      { id: "old1", status: "active" as const },
      { id: "old2", status: "active" as const },
      { id: "new1", status: "pending" as const },
    ];
    const accepted = new Set(["new1"]);
    expect(coverToSend("old1", media, accepted)).toBeNull();
    expect(coverToSend("old2", media, accepted)).toBe("old2");
    expect(coverToSend("new1", media, accepted)).toBe("new1");
    expect(coverToSend(null, media, new Set())).toBeNull();
    // いまの写真がなければ、選んだ候補を送る
    expect(coverToSend("new1", [media[3]!], accepted)).toBe("new1");
    // 採用待ちが今の 1 枚より前に並ぶ（採用待ちの後に手動で追加した写真が一覧の 1 枚）
    const pendingFirst = [media[3]!, media[1]!];
    expect(coverToSend("old1", pendingFirst, accepted)).toBe("old1");
    expect(coverToSend("old1", pendingFirst, new Set())).toBeNull();
  });
});
