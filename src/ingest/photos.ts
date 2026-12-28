import { z } from "zod";
import { httpUrlSchema } from "../domain/admin";
import { MAX_IMAGE_BYTES, MIN_PHOTO_LONG_SIDE, readImageSize, sha256Hex, sniffImageType } from "../domain/image";
import { idSchema, mediaKinds } from "../domain/model";

/**
 * 写真の取り込み。スキルが候補（画像 URL・掲載ページ・種類・出典）を挙げ、
 * 固定コードが取得・形式確認して非公開 R2 に「採用待ち（pending）」で保存する。
 * 採用待ちの写真は家族の画面に出さず、親が承認待ちの画面で採用したものだけを表示する（採用しなかったものは消す）。
 * 家族内の私的な利用として保存し、出典（掲載ページ・画像 URL・クレジット）を必ず記録する。
 */

export const photoListSchema = z
  .object({
    schema_version: z.literal(1),
    batch_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    photos: z
      .array(
        z
          .object({
            /**
             * 対象の候補。取り込み済みの候補は出典キーで、管理画面で追加した候補など出典キーのないものは
             * enrich-export の item_id で指定する
             */
            item: z.union([
              z.object({ source_id: z.string().min(1), source_key: z.string().min(1) }).strict(),
              z.object({ item_id: idSchema }).strict(),
            ]),
            image_url: httpUrlSchema,
            page_url: httpUrlSchema,
            /** venue=施設の外観・設備 / past_event=過去の様子 / image=イメージ */
            kind: z.enum(mediaKinds),
            credit: z.string().trim().min(1).max(200),
            /** 何が写っているか（親の確認用） */
            caption: z.string().trim().max(200).nullable().default(null),
          })
          .strict(),
      )
      .min(1)
      .max(300),
  })
  .strict();

export type PhotoList = z.infer<typeof photoListSchema>;
export type PhotoCandidate = PhotoList["photos"][number];

export type ItemResolver = (ref: PhotoCandidate["item"]) => Promise<{ id: string; title: string } | null>;

/** 写真リストの候補の指定（出典キーか item_id）から候補を探す */
export function itemResolver(db: D1Database): ItemResolver {
  return async (ref) =>
    "item_id" in ref
      ? db.prepare(`SELECT id, title FROM items WHERE id = ?`).bind(ref.item_id).first<{ id: string; title: string }>()
      : db
          .prepare(
            `SELECT i.id, i.title FROM source_entries s JOIN items i ON i.id = s.item_id
              WHERE s.source_id = ? AND s.source_key = ?`,
          )
          .bind(ref.source_id, ref.source_key)
          .first<{ id: string; title: string }>();
}

/** 確認ページ・ログ用の候補の表示名（見つからないとき） */
export function itemRefLabel(ref: PhotoCandidate["item"]): string {
  return "item_id" in ref ? ref.item_id : ref.source_key;
}

/** 取得時に名乗る User-Agent（個人名・連絡先は入れない） */
export const PHOTO_USER_AGENT = "playland-photo-intake/1.0";

const MAX_RETRY_WAIT_MS = 60_000;
/** HTTP の日時形式（例: Thu, 01 Jan 2026 00:00:30 GMT） */
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** 混雑の応答（429・503）で、待って再試行してよい時間（ミリ秒）。Retry-After がない・読めない・60 秒を超えるなら null */
export function retryWaitMs(status: number, retryAfter: string | null, now: Date = new Date()): number | null {
  if (status !== 429 && status !== 503) return null;
  const value = retryAfter?.trim();
  if (!value) return null;
  // 整数の秒数か日時のどちらか（Date.parse は "1.5" なども日付と読むため、先に形式を確かめる）
  const isSeconds = /^\d+$/.test(value);
  if (!isSeconds && !HTTP_DATE.test(value)) return null;
  const ms = isSeconds ? Number(value) * 1000 : Math.max(0, Date.parse(value) - now.getTime());
  return ms <= MAX_RETRY_WAIT_MS ? ms : null;
}

/** 次の取得まで空ける時間（ミリ秒）。Wikimedia は取得の頻度を制限しているため長めに空ける */
export function photoIntervalMs(imageUrl: string): number {
  const { hostname } = new URL(imageUrl);
  return hostname === "wikimedia.org" || hostname.endsWith(".wikimedia.org") ? 5_000 : 500;
}

export interface PhotoStageOutcome {
  index: number;
  result: "staged" | "skipped_duplicate" | "error";
  media_id: string | null;
  reason: string | null;
}

export interface PhotoStageInput {
  index: number;
  candidate: PhotoCandidate;
  /** 取得した画像。取得に失敗したものは null と理由 */
  bytes: Uint8Array | null;
  error?: string | null;
}

/**
 * 取得した写真を採用待ちで保存する。
 * - 形式・サイズを確かめ直す。長い辺が短い画像・縦横を読み取れない画像は保存しない
 * - 同じ候補に同じ画像があれば保存しない（再実行で重複しない）
 * - R2 → D1 の順に書き、D1 が失敗したら R2 のファイルを消す
 */
export async function stagePhotos(
  db: D1Database,
  bucket: R2Bucket,
  inputs: readonly PhotoStageInput[],
  options: { resolveItem: ItemResolver; now?: () => Date; newId?: () => string },
): Promise<PhotoStageOutcome[]> {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const outcomes: PhotoStageOutcome[] = [];

  for (const { index, candidate: c, bytes, error } of inputs) {
    const base = { index, media_id: null };
    if (!bytes) {
      outcomes.push({ ...base, result: "error", reason: error ?? "取得できていない写真です" });
      continue;
    }
    const contentType = sniffImageType(bytes);
    if (!contentType || bytes.byteLength > MAX_IMAGE_BYTES) {
      outcomes.push({ ...base, result: "error", reason: "形式・サイズが対象外です" });
      continue;
    }
    const size = readImageSize(bytes);
    if (!size) {
      outcomes.push({ ...base, result: "error", reason: "画像の縦横を読み取れません" });
      continue;
    }
    if (Math.max(size.width, size.height) < MIN_PHOTO_LONG_SIDE) {
      const reason = `画像が小さすぎます（${size.width}×${size.height}px。長い辺が ${MIN_PHOTO_LONG_SIDE}px 以上必要）`;
      outcomes.push({ ...base, result: "error", reason });
      continue;
    }
    const item = await options.resolveItem(c.item);
    if (!item) {
      outcomes.push({ ...base, result: "error", reason: "対応する候補が登録されていません" });
      continue;
    }
    const sha256 = await sha256Hex(bytes);
    const dup = await db
      .prepare(`SELECT id FROM media WHERE item_id = ? AND sha256 = ?`)
      .bind(item.id, sha256)
      .first<{ id: string }>();
    if (dup) {
      // 保存済みの写真に説明がなければ補う（親が入れた説明は変えない）
      if (c.caption) {
        await db.prepare(`UPDATE media SET caption = ? WHERE id = ? AND caption IS NULL`).bind(c.caption, dup.id).run();
      }
      outcomes.push({ index, result: "skipped_duplicate", media_id: dup.id, reason: null });
      continue;
    }

    const id = newId();
    const key = `media/${id}`;
    const at = now().toISOString();
    await bucket.put(key, bytes, { httpMetadata: { contentType } });
    try {
      await db.batch([
        db
          .prepare(
            `INSERT INTO media (id, r2_key, item_id, kind, source_url, credit, caption, license_note,
                                content_type, byte_size, sha256, status, sort_order, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
                     (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM media WHERE item_id = ?), ?)`,
          )
          .bind(
            id,
            key,
            item.id,
            c.kind,
            c.page_url,
            c.credit,
            c.caption,
            `家族内の私的な利用として保存（親が確認して採用）。画像: ${c.image_url}`,
            contentType,
            bytes.byteLength,
            sha256,
            item.id,
            at,
          ),
        db
          .prepare(
            `INSERT INTO audit_log (target_type, target_id, action, actor, version_after, changed_fields, created_at)
             VALUES ('media', ?, 'create', 'ingest-photos', NULL, ?, ?)`,
          )
          .bind(id, JSON.stringify(["kind", "source_url", "credit", "license_note"]), at),
      ]);
      outcomes.push({ index, result: "staged", media_id: id, reason: null });
    } catch (err) {
      await bucket.delete(key).catch(() => undefined);
      outcomes.push({ ...base, result: "error", reason: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
  }
  return outcomes;
}
