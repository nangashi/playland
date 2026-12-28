import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import {
  ITEM_PATCH_COLUMNS,
  MAX_MEDIA_BYTES,
  PLACE_PATCH_COLUMNS,
  itemCreateSchema,
  inboxDecisionSchema,
  itemPatchSchema,
  mediaPatchSchema,
  mediaUploadFieldsSchema,
  pinSchema,
  placePatchSchema,
  settingsPatchSchema,
  transportPatchSchema,
} from "../domain/admin";
import type {
  AdminInboxResponse,
  AdminItemListResponse,
  AdminItemResponse,
  AdminPlaceListResponse,
  AdminPlaceResponse,
  AdminSessionResponse,
  AdminSettingsResponse,
} from "../domain/api";
import { sha256Hex, sniffImageType } from "../domain/image";
import { idSchema } from "../domain/model";
import { missingForPublish, missingText, newlyMissing, type MissingKind } from "../domain/publish";
import { homeDistanceKm } from "../domain/trip";
import { endSession, identityKey, readSession, requireParent, verifyPinAndStartSession } from "./parent";
import * as repo from "./repo";
import type { AppEnv } from "./types";

export const adminApi = new Hono<AppEnv>();

adminApi.use("*", bodyLimit({ maxSize: MAX_MEDIA_BYTES + 64 * 1024, onError: (c) => c.json({ error: "too large" }, 413) }));

// ---- 親セッション ----

adminApi.get("/session", async (c) => {
  const expires = await readSession(c);
  const body: AdminSessionResponse = { active: expires !== null, expires_at: expires?.toISOString() ?? null };
  return c.json(body);
});

adminApi.post("/session", async (c) => {
  const input = await parseJson(c, pinSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const result = await verifyPinAndStartSession(c, input.pin);
  if (result.ok) {
    const body: AdminSessionResponse = { active: true, expires_at: result.expiresAt.toISOString() };
    return c.json(body);
  }
  if (result.reason === "locked") return c.json({ error: "too many attempts" }, 429);
  if (result.reason === "unavailable") return c.json({ error: "unavailable" }, 503);
  return c.json({ error: "invalid pin" }, 401);
});

adminApi.delete("/session", (c) => {
  endSession(c);
  return c.body(null, 204);
});

// ここから先は親セッションが必要
adminApi.use("*", requireParent());

// ---- 候補 ----

adminApi.get("/items", async (c) => {
  const body: AdminItemListResponse = { items: await repo.listAdminItems(c.env.DB) };
  return c.json(body);
});

adminApi.get("/items/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const db = c.env.DB;
  const item = await repo.getItem(db, id.data);
  if (!item) return notFound(c);
  const [tags, place, media] = await Promise.all([
    repo.listItemTags(db, item.id),
    item.place_id ? repo.getPlace(db, item.place_id) : null,
    repo.listMediaFor(db, { itemId: item.id, placeId: null }, true),
  ]);
  const body: AdminItemResponse = {
    item,
    tag_ids: tags.map((t) => t.tag_id).sort(),
    place,
    media,
  };
  return c.json(body);
});

/** 手動追加（常設スポット）。URL とタイトルと場所だけで作れ、確認待ち（draft）で入る。公開は確認画面で決める */
adminApi.post("/items", async (c) => {
  const input = await parseJson(c, itemCreateSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const now = new Date().toISOString();
  const itemId = crypto.randomUUID();
  const stmts: D1PreparedStatement[] = [];
  let placeId = input.place_id ?? null;
  if (input.new_place_name) {
    placeId = crypto.randomUUID();
    stmts.push(
      db
        .prepare(
          `INSERT INTO places (id, name, position_accuracy, initialized_at, created_at, updated_at)
           VALUES (?, ?, 'unknown', ?, ?, ?)`,
        )
        .bind(placeId, input.new_place_name, now, now, now),
      audit(db, c, "place", placeId, "create", 1, ["name"], now),
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO items (id, kind, place_id, title, official_url, publish_status,
                            initialized_at, created_at, updated_at)
         VALUES (?, 'spot', ?, ?, ?, 'draft', ?, ?, ?)`,
      )
      .bind(itemId, placeId, input.title, input.official_url ?? null, now, now, now),
    audit(db, c, "item", itemId, "create", 1, ["title", "official_url", "place_id"], now),
  );
  const res = await runWrite(c, () => db.batch(stmts));
  if (res) return res;
  return c.json({ id: itemId, place_id: placeId }, 201);
});

adminApi.patch("/items/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const input = await parseJson(c, itemPatchSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const current = await repo.getItem(db, id.data);
  if (!current) return notFound(c);
  const { version } = input;
  if (current.version !== version) return conflict(c, current.version);

  // 公開中になる・公開中のままの変更は、公開の条件を確かめる（非公開にする変更はいつでもできる）
  const next = { ...current, ...definedOnly(input) };
  const placeChanged = next.place_id !== current.place_id;
  let positionPlaceId: string | null = null;
  if (next.publish_status === "published") {
    const [tags, place, nextPlace] = await Promise.all([
      repo.listItemTags(db, id.data),
      current.place_id ? repo.getPlace(db, current.place_id) : null,
      placeChanged && next.place_id ? repo.getPlace(db, next.place_id) : null,
    ]);
    if (placeChanged && next.place_id && !nextPlace) return invalidData(c);
    const tagIds = tags.map((t) => t.tag_id);
    const wasPublished = current.publish_status === "published";
    const before = { item: current, place, tag_ids: tagIds };
    const after = { item: next, place: placeChanged ? nextPlace : place, tag_ids: input.tag_ids ?? tagIds };
    // もともと空の公開中の候補は、空が増えない限り直せる。位置のない場所への付け替えは、元の場所に位置がなくても断る
    const lost = wasPublished ? newlyMissing(before, after) : [];
    const missing = missingForPublish(after).filter((m) => !wasPublished || lost.includes(m) || (m === "position" && placeChanged));
    if (missing.length > 0) return missingResponse(c, missing);
    // 場所の座標は候補の版では守れないので、書き込みの条件に入れる
    if ((!wasPublished || placeChanged) && next.place_id) positionPlaceId = next.place_id;
  }

  const now = new Date().toISOString();
  // 版が一致するときだけ子テーブルを書き換える。batch は 1 トランザクションで実行される
  const guard = `EXISTS (SELECT 1 FROM items WHERE id = ? AND version = ?)${positionPlaceId ? ` AND ${POSITIONED}` : ""}`;
  const g = [id.data, version, ...(positionPlaceId ? [positionPlaceId] : [])];
  const stmts: D1PreparedStatement[] = [];

  if (input.tag_ids) {
    stmts.push(db.prepare(`DELETE FROM item_tags WHERE item_id = ? AND ${guard}`).bind(id.data, ...g));
    for (const tagId of input.tag_ids) {
      stmts.push(
        db
          .prepare(`INSERT INTO item_tags (item_id, tag_id) SELECT ?, ? WHERE ${guard}`)
          .bind(id.data, tagId, ...g),
      );
    }
  }
  const changed = Object.keys(input).filter((k) => k !== "version");
  stmts.push(auditGuarded(db, c, "item", id.data, version, changed, now, guard, g));

  const sets: string[] = [];
  const values: unknown[] = [];
  for (const col of ITEM_PATCH_COLUMNS) {
    if (input[col] !== undefined) {
      sets.push(`${col} = ?`);
      values.push(input[col]);
    }
  }
  stmts.push(
    db
      .prepare(
        `UPDATE items SET ${[...sets, "parent_reviewed_at = ?", "updated_at = ?", "version = version + 1"].join(", ")}
          WHERE id = ? AND ${guard}`,
      )
      .bind(...values, now, now, id.data, ...g),
  );

  let results: D1Result[] = [];
  const res = await runWrite(c, async () => {
    results = await db.batch(stmts);
  });
  if (res) return res;
  if ((results.at(-1)?.meta.changes ?? 0) === 0) return itemNotWritten(c, id.data, version, positionPlaceId !== null);
  return c.json({ id: id.data, version: version + 1 });
});

// ---- 確認待ち（取り込みの下書きと採用待ちの写真） ----

adminApi.get("/inbox", async (c) => {
  const body: AdminInboxResponse = { entries: await repo.listInbox(c.env.DB) };
  return c.json(body);
});

/**
 * 親の判断を 1 トランザクションで反映する（候補の版が一致するときだけ）。
 * 採用した写真を表示にし、採用しなかった採用待ちの写真は消す（家族内の利用として親が認めたものだけを残す）。
 * 表示中の写真は非表示にでき、残る写真から一覧の 1 枚を選べる
 */
adminApi.post("/inbox/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const input = await parseJson(c, inboxDecisionSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const current = await repo.getItem(db, id.data);
  if (!current) return notFound(c);
  const { version } = input;
  if (current.version !== version) return conflict(c, current.version);
  if (input.decision !== "photos" && current.publish_status !== "draft") {
    return c.json({ error: "確認待ちではありません。読み込み直してください", current_version: current.version }, 409);
  }

  const now = new Date().toISOString();
  const actor = actorOf(c);
  const accept = input.decision === "reject" ? [] : input.accept_media_ids;
  const hide = input.decision === "reject" ? [] : input.hide_media_ids;
  const cover = input.decision === "reject" ? null : input.cover_media_id;
  const media = await repo.listMediaFor(db, { itemId: id.data, placeId: null }, true);
  const pending = media.filter((m) => m.status === "pending");
  const activeIds = new Set(media.filter((m) => m.status === "active").map((m) => m.id));
  const acceptSet = new Set(accept);
  const expectedPending = new Set(input.pending_media_ids);
  if (pending.length !== expectedPending.size || pending.some((m) => !expectedPending.has(m.id))) return photosChanged(c, version);
  // 写真の表示の切り替えでは候補の版が上がらない。別の画面で写真の状態が変わっていたら、読み込み直してもらう
  if (hide.some((m) => !activeIds.has(m))) return conflict(c, current.version);
  if (cover !== null) {
    const remains = activeIds.has(cover) ? !hide.includes(cover) : acceptSet.has(cover) && pending.some((m) => m.id === cover);
    if (!remains) return conflict(c, current.version);
  }
  const publishing = input.decision === "publish";
  if (publishing) {
    const [tags, place] = await Promise.all([
      repo.listItemTags(db, id.data),
      current.place_id ? repo.getPlace(db, current.place_id) : null,
    ]);
    const missing = missingForPublish({ item: current, place, tag_ids: tags.map((t) => t.tag_id) });
    if (missing.length > 0) return missingResponse(c, missing);
  }
  const discarded = pending.filter((m) => !acceptSet.has(m.id));

  // 判定した内容（版・採用待ちの顔ぶれ・指定された表示中の写真・場所の座標）が今も同じときだけ、最初に候補の監査ログを書く。
  // 採用待ちの写真は以降の文で変わるため、続く文は「版が同じで、その監査ログがある」ことを条件にする
  // （版が上がる前に次の版の監査ログがあるのは、この batch で書いたときだけ）
  const pendingIds = JSON.stringify([...expectedPending]);
  // 外す写真と、一覧に使ういまの写真。どれも表示中のままでなければ、指定が無視されたまま確定してしまう
  const usedActive = cover !== null && activeIds.has(cover) ? [...hide, cover] : hide;
  const gate = [
    `EXISTS (SELECT 1 FROM items WHERE id = ? AND version = ?)`,
    `(SELECT COUNT(*) FROM media WHERE item_id = ? AND status = 'pending') = ?`,
    `NOT EXISTS (SELECT 1 FROM media WHERE item_id = ? AND status = 'pending' AND id NOT IN (SELECT value FROM json_each(?)))`,
    `(SELECT COUNT(*) FROM media WHERE item_id = ? AND status = 'active' AND id IN (SELECT value FROM json_each(?))) = ?`,
    ...(publishing ? [POSITIONED] : []),
  ].join(" AND ");
  const gateParams = [
    ...[id.data, version],
    ...[id.data, expectedPending.size],
    ...[id.data, pendingIds],
    ...[id.data, JSON.stringify(usedActive), usedActive.length],
    ...(publishing ? [current.place_id] : []),
  ];
  const guard = `EXISTS (SELECT 1 FROM items WHERE id = ? AND version = ?)
    AND EXISTS (SELECT 1 FROM audit_log WHERE target_type = 'item' AND target_id = ? AND version_after = ?)`;
  const g = [id.data, version, id.data, version + 1];
  const changed = input.decision === "photos" ? ["media"] : ["publish_status"];
  const stmts: D1PreparedStatement[] = [auditGuarded(db, c, "item", id.data, version, changed, now, gate, gateParams)];
  for (const mediaId of accept) {
    stmts.push(
      db
        .prepare(
          `UPDATE media SET status = 'active', reviewed_by = ?, reviewed_at = ?
            WHERE id = ? AND item_id = ? AND status = 'pending' AND ${guard}`,
        )
        .bind(actor, now, mediaId, id.data, ...g),
    );
  }
  for (const m of discarded) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO audit_log (target_type, target_id, action, actor, version_after, changed_fields, created_at)
           SELECT 'media', ?, 'hide', ?, NULL, '["deleted"]', ? WHERE ${guard}`,
        )
        .bind(m.id, actor, now, ...g),
      db.prepare(`DELETE FROM media WHERE id = ? AND status = 'pending' AND ${guard}`).bind(m.id, ...g),
    );
  }
  for (const mediaId of hide) {
    stmts.push(
      ...mediaWithAudit(db, c, mediaId, "hide", "status", `status = 'hidden'`, now, `item_id = ? AND ${guard}`, [id.data, ...g]),
    );
  }
  // 採用の反映より後に置く（同じ要求で採用した写真も表示中になっている）
  if (cover !== null) stmts.push(...coverWithAudit(db, c, cover, now, `item_id = ? AND ${guard}`, [id.data, ...g]));
  const status = input.decision === "publish" ? "published" : input.decision === "reject" ? "hidden" : current.publish_status;
  stmts.push(
    db
      .prepare(
        `UPDATE items SET publish_status = ?, parent_reviewed_at = ?, updated_at = ?, version = version + 1
          WHERE id = ? AND ${guard}`,
      )
      .bind(status, now, now, id.data, ...g),
  );
  let results: D1Result[] = [];
  const res = await runWrite(c, async () => {
    results = await db.batch(stmts);
  });
  if (res) return res;
  if ((results.at(-1)?.meta.changes ?? 0) === 0) {
    const place = publishing && current.place_id ? await repo.getPlace(db, current.place_id) : null;
    const lostPosition = publishing && (!place || place.latitude === null);
    if (lostPosition) return itemNotWritten(c, id.data, version, true);
    const latest = await repo.getItem(db, id.data);
    return latest?.version === version ? photosChanged(c, version) : conflict(c, latest?.version);
  }
  // D1 から消した写真のファイルを消す（失敗しても参照は残らないので、表示には影響しない）
  await Promise.all(discarded.map((m) => c.env.MEDIA.delete(m.r2_key).catch((e) => console.error("media delete failed", m.id, e))));
  return c.json({ id: id.data, version: version + 1 });
});

// ---- 場所 ----

adminApi.get("/places", async (c) => {
  const places = await repo.listPlaces(c.env.DB);
  const body: AdminPlaceListResponse = { places: places.map(({ id, name }) => ({ id, name })) };
  return c.json(body);
});

adminApi.get("/places/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const db = c.env.DB;
  const [place, settings, preferences, estimates] = await Promise.all([
    repo.getPlace(db, id.data),
    repo.getSettings(db),
    repo.listTransportPreferences(db, id.data),
    repo.listTravelEstimates(db, id.data),
  ]);
  if (!place) return notFound(c);
  const body: AdminPlaceResponse = {
    place,
    origin:
      settings.origin_latitude !== null && settings.origin_longitude !== null
        ? { latitude: settings.origin_latitude, longitude: settings.origin_longitude }
        : null,
    origin_version: settings.origin_version,
    preferences,
    estimates: estimates.filter((e) => e.origin_version === settings.origin_version),
  };
  return c.json(body);
});

adminApi.patch("/places/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const input = await parseJson(c, placePatchSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const current = await repo.getPlace(db, id.data);
  if (!current) return notFound(c);
  if (current.version !== input.version) return conflict(c, current.version);
  // 公開中の候補が使う場所の位置は消せない（場所は複数の候補で共有する）
  const clearsPosition = input.latitude === null && current.latitude !== null;
  if (clearsPosition && (await repo.isPlacePublished(db, id.data))) return positionInUse(c);
  const now = new Date().toISOString();
  const patch = { ...input };
  // 座標を消したら精度も不明に戻す（座標なしで exact と表示しない）
  if (patch.latitude === null && patch.position_accuracy === undefined) patch.position_accuracy = "unknown";

  const sets: string[] = [];
  const values: unknown[] = [];
  for (const col of PLACE_PATCH_COLUMNS) {
    if (patch[col] !== undefined) {
      sets.push(`${col} = ?`);
      values.push(patch[col]);
    }
  }
  // 親が座標を指定・消去したら、以後の住所検索で上書きしない。自宅からの距離も計算し直す
  if (patch.latitude !== undefined) {
    sets.push("position_source = 'parent'", "position_note = NULL", "home_distance_km = ?");
    values.push(homeDistanceKm({ latitude: patch.latitude, longitude: patch.longitude ?? null }, await repo.getOrigin(db)));
  }
  const unused = `NOT EXISTS (SELECT 1 FROM items WHERE place_id = ? AND publish_status = 'published')`;
  const guard = `EXISTS (SELECT 1 FROM places WHERE id = ? AND version = ?)${clearsPosition ? ` AND ${unused}` : ""}`;
  const g = [id.data, input.version, ...(clearsPosition ? [id.data] : [])];
  const changed = Object.keys(input).filter((k) => k !== "version");
  const stmts = [
    auditGuarded(db, c, "place", id.data, input.version, changed, now, guard, g),
    db
      .prepare(
        `UPDATE places SET ${[...sets, "updated_at = ?", "version = version + 1"].join(", ")}
          WHERE id = ? AND ${guard}`,
      )
      .bind(...values, now, id.data, ...g),
  ];
  let results: D1Result[] = [];
  const res = await runWrite(c, async () => {
    results = await db.batch(stmts);
  });
  if (res) return res;
  if ((results.at(-1)?.meta.changes ?? 0) === 0) {
    const latest = await repo.getPlace(db, id.data);
    return clearsPosition && latest?.version === input.version ? positionInUse(c) : conflict(c, latest?.version);
  }
  return c.json({ id: id.data, version: input.version + 1 });
});

/** 移動手段の表示方針と、親が確認した所要時間（現在の出発地点の版に紐付ける） */
adminApi.patch("/places/:id/transport", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const input = await parseJson(c, transportPatchSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const now = new Date().toISOString();
  const { origin_version } = await repo.getSettings(db);
  const guard = `EXISTS (SELECT 1 FROM places WHERE id = ? AND version = ?)`;
  const g = [id.data, input.version];
  const stmts: D1PreparedStatement[] = [];

  for (const p of input.preferences ?? []) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO place_transport_preferences (place_id, mode, visibility, note, updated_at)
           SELECT ?, ?, ?, ?, ? WHERE ${guard}
           ON CONFLICT (place_id, mode) DO UPDATE SET
             visibility = excluded.visibility, note = excluded.note, updated_at = excluded.updated_at`,
        )
        .bind(id.data, p.mode, p.visibility, p.note ?? null, now, ...g),
    );
  }
  for (const e of input.estimates ?? []) {
    if (e.route_status === "clear") {
      stmts.push(
        db
          .prepare(
            `DELETE FROM travel_estimates
              WHERE place_id = ? AND origin_version = ? AND mode = ? AND source = 'manual' AND ${guard}`,
          )
          .bind(id.data, origin_version, e.mode, ...g),
      );
      continue;
    }
    const estimated = e.route_status === "estimated" ? e : null;
    // 経路サービスの値（source=api）は別行のまま残し、親の値だけを書き換える
    stmts.push(
      db
        .prepare(
          `INSERT INTO travel_estimates
             (id, place_id, origin_version, mode, source, route_status, minutes, basis,
              walk_minutes, transfers, note, observed_at)
           SELECT ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
           ON CONFLICT (place_id, origin_version, mode, source) DO UPDATE SET
             route_status = excluded.route_status, minutes = excluded.minutes, basis = excluded.basis,
             walk_minutes = excluded.walk_minutes, transfers = excluded.transfers,
             note = excluded.note, observed_at = excluded.observed_at`,
        )
        .bind(
          crypto.randomUUID(),
          id.data,
          origin_version,
          e.mode,
          e.route_status,
          estimated?.minutes ?? null,
          estimated?.basis ?? null,
          estimated?.walk_minutes ?? null,
          estimated?.transfers ?? null,
          e.note ?? null,
          now,
          ...g,
        ),
    );
  }
  const changed = [
    ...(input.preferences ?? []).map((p) => `transport.${p.mode}.visibility`),
    ...(input.estimates ?? []).map((e) => `transport.${e.mode}.estimate`),
  ];
  stmts.push(
    auditGuarded(db, c, "place", id.data, input.version, changed, now, guard, g),
    db
      .prepare(`UPDATE places SET updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`)
      .bind(now, ...g),
  );
  let results: D1Result[] = [];
  const res = await runWrite(c, async () => {
    results = await db.batch(stmts);
  });
  if (res) return res;
  if ((results.at(-1)?.meta.changes ?? 0) === 0) return placeConflict(c, db, id.data);
  return c.json({ id: id.data, version: input.version + 1 });
});

// ---- 家族設定 ----

adminApi.get("/settings", async (c) => {
  const body: AdminSettingsResponse = await repo.getSettings(c.env.DB);
  return c.json(body);
});

adminApi.patch("/settings", async (c) => {
  const input = await parseJson(c, settingsPatchSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const current = await repo.getSettings(db);
  if (current.version !== input.version) return conflict(c, current.version);
  if (input.origin_latitude === null && current.origin_latitude !== null) {
    return c.json({ error: "出発地の位置は消せません。変えるときは、新しい位置を選んでください" }, 422);
  }
  const now = new Date().toISOString();
  const originMoved =
    input.origin_latitude !== undefined &&
    (input.origin_latitude !== current.origin_latitude || input.origin_longitude !== current.origin_longitude);
  const bump = originMoved || input.bump_origin_version === true ? 1 : 0;

  const sets: string[] = [];
  const values: unknown[] = [];
  for (const col of ["origin_label", "origin_latitude", "origin_longitude", "bicycle_max_minutes"] as const) {
    if (input[col] !== undefined) {
      sets.push(`${col} = ?`);
      values.push(input[col]);
    }
  }
  const guard = `EXISTS (SELECT 1 FROM family_settings WHERE id = 1 AND version = ?)`;
  // 自宅の座標の値は監査ログに残さない（項目名だけ）
  const changed = Object.keys(input).filter((k) => k !== "version");
  const stmts = [
    auditGuarded(db, c, "settings", "family", input.version, changed, now, guard, [input.version]),
    db
      .prepare(
        `UPDATE family_settings
            SET ${[...sets, "origin_version = origin_version + ?", "updated_at = ?", "version = version + 1"].join(", ")}
          WHERE id = 1 AND version = ?`,
      )
      .bind(...values, bump, now, input.version),
  ];
  let results: D1Result[] = [];
  const res = await runWrite(c, async () => {
    results = await db.batch(stmts);
  });
  if (res) return res;
  if ((results.at(-1)?.meta.changes ?? 0) === 0) return conflict(c, (await repo.getSettings(db)).version);
  // 自宅が変わったら、日帰り・旅行の判定に使う場所ごとの距離を計算し直す
  if (input.origin_latitude !== undefined) await repo.refreshHomeDistances(db);
  const body: AdminSettingsResponse = await repo.getSettings(db);
  return c.json(body);
});

// ---- 写真 ----

adminApi.post("/media", async (c) => {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "invalid" }, 400);
  }
  const file = form.get("file");
  const fields = mediaUploadFieldsSchema.safeParse({
    item_id: form.get("item_id") || undefined,
    place_id: form.get("place_id") || undefined,
    kind: form.get("kind"),
    source_url: form.get("source_url") ?? undefined,
    credit: form.get("credit") ?? undefined,
    caption: form.get("caption") ?? undefined,
    license_note: form.get("license_note") ?? undefined,
  });
  if (!(file instanceof File) || !fields.success) return c.json({ error: "invalid" }, 400);
  if (file.size === 0 || file.size > MAX_MEDIA_BYTES) return c.json({ error: "too large" }, 413);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = sniffImageType(bytes);
  if (!contentType) return c.json({ error: "unsupported image" }, 415);

  const db = c.env.DB;
  const target = fields.data;
  const exists = target.item_id ? await repo.getItem(db, target.item_id) : await repo.getPlace(db, target.place_id!);
  if (!exists) return notFound(c);

  const id = crypto.randomUUID();
  const key = `media/${id}`;
  const sha256 = await sha256Hex(bytes);
  const now = new Date().toISOString();
  const actor = actorOf(c);

  // R2 と D1 は一体で原子的に成功しない。R2 → D1 の順に書き、D1 失敗時は R2 を消す
  await c.env.MEDIA.put(key, bytes, { httpMetadata: { contentType } });
  const res = await runWrite(
    c,
    () =>
      db.batch([
        db
          .prepare(
            `INSERT INTO media (id, r2_key, item_id, place_id, kind, source_url, credit, caption, license_note,
                                reviewed_by, reviewed_at, content_type, byte_size, sha256, sort_order, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                     (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM media WHERE item_id IS ? AND place_id IS ?), ?)`,
          )
          .bind(
            id,
            key,
            target.item_id ?? null,
            target.place_id ?? null,
            target.kind,
            target.source_url ?? null,
            target.credit ?? null,
            target.caption ?? null,
            target.license_note ?? null,
            actor,
            now,
            contentType,
            bytes.byteLength,
            sha256,
            target.item_id ?? null,
            target.place_id ?? null,
            now,
          ),
        audit(db, c, "media", id, "create", null, ["kind", "source_url", "credit", "license_note"], now),
      ]),
    async () => {
      await c.env.MEDIA.delete(key);
    },
  );
  if (res) return res;
  return c.json({ id, content_type: contentType }, 201);
});

/** 親の画面用の写真（非表示・採用待ちも返す）。公開用の /media/:id は表示中の写真だけ */
adminApi.get("/media/:id/file", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const media = await repo.getMedia(c.env.DB, id.data);
  const object = media ? await c.env.MEDIA.get(media.r2_key) : null;
  if (!media || !object) return notFound(c);
  return new Response(object.body, {
    headers: {
      "Content-Type": media.content_type,
      "Content-Length": String(object.size),
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

adminApi.patch("/media/:id", async (c) => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return notFound(c);
  const input = await parseJson(c, mediaPatchSchema);
  if (!input) return c.json({ error: "invalid" }, 400);
  const db = c.env.DB;
  const now = new Date().toISOString();
  if ("cover" in input) {
    // 場所の写真・非表示・採用待ちは一覧の 1 枚に指定できない
    const results = await db.batch(coverWithAudit(db, c, id.data, now, "item_id IS NOT NULL", []));
    if ((results.at(-1)?.meta.changes ?? 0) === 0) return notFound(c);
    return c.body(null, 204);
  }
  const { status } = input;
  const [, result] = await db.batch([
    audit(db, c, "media", id.data, status === "hidden" ? "hide" : "update", null, ["status"], now),
    // 採用待ちの写真は確認画面で扱う
    db.prepare(`UPDATE media SET status = ? WHERE id = ? AND status != 'pending'`).bind(status, id.data),
  ]);
  if ((result?.meta.changes ?? 0) === 0) return notFound(c);
  return c.body(null, 204);
});

// ---- 共通 ----

async function parseJson<T extends z.ZodType>(c: Context<AppEnv>, schema: T): Promise<z.infer<T> | null> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return null;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

function actorOf(c: Context<AppEnv>): string {
  return identityKey(c);
}

function audit(
  db: D1Database,
  c: Context<AppEnv>,
  targetType: "item" | "place" | "settings" | "media",
  targetId: string,
  action: "create" | "update" | "hide",
  versionAfter: number | null,
  changed: string[],
  now: string,
) {
  return db
    .prepare(
      `INSERT INTO audit_log (target_type, target_id, action, actor, version_after, changed_fields, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(targetType, targetId, action, actorOf(c), versionAfter, JSON.stringify(changed), now);
}

/** 版の一致を条件に監査ログを書く（競合時は何も書かない） */
function auditGuarded(
  db: D1Database,
  c: Context<AppEnv>,
  targetType: "item" | "place" | "settings",
  targetId: string,
  expectedVersion: number,
  changed: string[],
  now: string,
  guard: string,
  guardParams: unknown[],
) {
  return db
    .prepare(
      `INSERT INTO audit_log (target_type, target_id, action, actor, version_after, changed_fields, created_at)
       SELECT ?, ?, 'update', ?, ?, ?, ? WHERE ${guard}`,
    )
    .bind(targetType, targetId, actorOf(c), expectedVersion + 1, JSON.stringify(changed), now, ...guardParams);
}

/** 表示中の写真の変更と監査ログ。条件に合わなければどちらも書かない（ログは変更前の状態で判定するため先に置く） */
function mediaWithAudit(
  db: D1Database,
  c: Context<AppEnv>,
  mediaId: string,
  action: "update" | "hide",
  changed: "status" | "sort_order",
  set: string,
  now: string,
  condition: string,
  conditionParams: unknown[],
) {
  const where = `id = ? AND status = 'active' AND ${condition}`;
  return [
    db
      .prepare(
        `INSERT INTO audit_log (target_type, target_id, action, actor, version_after, changed_fields, created_at)
         SELECT 'media', id, ?, ?, NULL, ?, ? FROM media WHERE ${where}`,
      )
      .bind(action, actorOf(c), JSON.stringify([changed]), now, mediaId, ...conditionParams),
    db.prepare(`UPDATE media SET ${set} WHERE ${where}`).bind(mediaId, ...conditionParams),
  ];
}

/** 一覧の 1 枚は sort_order が最小の写真なので、その候補の最小値より前に置く（ほかの行は動かさない） */
function coverWithAudit(db: D1Database, c: Context<AppEnv>, mediaId: string, now: string, condition: string, params: unknown[]) {
  const set = `sort_order = (SELECT MIN(m.sort_order) FROM media m WHERE m.item_id = media.item_id) - 1`;
  return mediaWithAudit(db, c, mediaId, "update", "sort_order", set, now, condition, params);
}

/** DB の制約違反は 400 にする。それ以外は上位の 500 へ */
async function runWrite(c: Context<AppEnv>, write: () => Promise<unknown>, onError?: () => Promise<void>) {
  try {
    await write();
    return null;
  } catch (err) {
    if (onError) await onError().catch((e) => console.error("cleanup failed", e));
    const message = err instanceof Error ? err.message : String(err);
    if (/constraint|age bounds inconsistent/i.test(message)) {
      return invalidData(c);
    }
    throw err;
  }
}

/** 場所に座標があること（公開の書き込みと同じ batch の条件に入れる） */
const POSITIONED = `EXISTS (SELECT 1 FROM places WHERE id = ? AND latitude IS NOT NULL AND longitude IS NOT NULL)`;

function definedOnly<T extends object>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function invalidData(c: Context<AppEnv>) {
  return c.json({ error: "invalid", detail: "データの整合性の条件を満たしていません" }, 400);
}

function missingResponse(c: Context<AppEnv>, missing: MissingKind[]) {
  return c.json({ error: `「${missingText(missing)}」が決まっていないため、保存していません。先に決めてください`, missing }, 422);
}

function positionInUse(c: Context<AppEnv>) {
  const missing: MissingKind[] = ["position"];
  return c.json({ error: `公開中のお出かけ先が使っている場所なので、「${missingText(missing)}」は消せません`, missing }, 422);
}

function photosChanged(c: Context<AppEnv>, currentVersion: number) {
  return c.json({ error: "写真の顔ぶれが変わりました。読み込み直してから決めてください", current_version: currentVersion }, 409);
}

/** 書き込みの条件に合わず何も書かなかったとき。版が同じなら、判定のあとに場所の座標が消えている */
async function itemNotWritten(c: Context<AppEnv>, id: string, version: number, needsPosition: boolean) {
  const latest = await repo.getItem(c.env.DB, id);
  return needsPosition && latest?.version === version ? missingResponse(c, ["position"]) : conflict(c, latest?.version);
}

async function placeConflict(c: Context<AppEnv>, db: D1Database, id: string) {
  const place = await repo.getPlace(db, id);
  if (!place) return notFound(c);
  return conflict(c, place.version);
}

function conflict(c: Context<AppEnv>, currentVersion: number | undefined) {
  if (currentVersion === undefined) return notFound(c);
  return c.json(
    { error: "他の人が先に変更しました。読み込み直してから編集してください", current_version: currentVersion },
    409,
  );
}

function notFound(c: Context<AppEnv>) {
  return c.json({ error: "not found" }, 404);
}
