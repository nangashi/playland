import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { AdminInboxResponse, ItemDetailResponse } from "../src/domain/api";
import { coverToSend, keepCover } from "../src/domain/admin";
import { itemResolver, stagePhotos } from "../src/ingest/photos";
import { get, parentLogin, seed, sendJson, testPng } from "./helpers";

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

const decide = (id: string, body: unknown, headers: Record<string, string>) =>
  sendJson("POST", `/api/admin/inbox/${id}`, body, headers);

beforeEach(async () => {
  await seed();
  await env.DB.prepare(
    `INSERT INTO source_entries (id, item_id, source_id, source_key, url, fetched_at, evidence, needs_review, suggested_tags, batch_id, created_at)
     VALUES ('se-1', 'it-draft', 'official-site', 'draft', 'https://example.com/', 'x',
             '[{"field":"item.price","text":"大人500円","source_url":"https://example.com/"}]', '["休館日を確認"]', '["恐竜"]', 'b1', 'x')`,
  ).run();
});

describe("承認待ち", () => {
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
    const headers = await parentLogin();
    await decide("it-draft", { version: 1, decision: "publish", accept_media_ids: [other] }, headers);
    const row = await env.DB.prepare("SELECT status FROM media WHERE id = ?").bind(other).first();
    expect(row).toEqual({ status: "pending" });
  });
});

describe("承認待ちでの写真の入れ替え", () => {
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
