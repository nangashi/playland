import { useEffect, useState, type FormEvent } from "react";
import { Link, useLoaderData, useRevalidator, type LoaderFunctionArgs } from "react-router";
import type { ItemPatchInput } from "../../../domain/admin";
import type { AdminItemResponse } from "../../../domain/api";
import { mediaKindLabel } from "../../../domain/labels";
import {
  ageBoundKinds,
  guardianRules,
  mediaKinds,
  priceStatuses,
  reservationRequirements,
  siblingRules,
  type ItemRecord,
  type MediaKind,
} from "../../../domain/model";
import { isKnownTagId } from "../../../domain/tags";
import { adminMediaUrl, fetchAdminItem, fetchAdminPlaces, patchItem, setMediaCover, setMediaStatus, uploadMedia } from "../../api";
import {
  AdminFrame,
  inboxUrl,
  NOT_CHOSEN,
  numberField,
  numberOrNull,
  RAIN_CHOICES,
  RAIN_LABEL,
  requireParentSession,
  SaveMessage,
  STATUS_LABEL,
  UNDECIDED,
  useInboxReturn,
  useSave,
  useUnsavedGuard,
  withInboxReturn,
} from "./common";
import { sameTagIds, TagChips, toggleTagId } from "./TagChips";

export async function adminItemLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  const [data, { places }] = await Promise.all([
    fetchAdminItem(args.params.id ?? "", args.request.signal),
    fetchAdminPlaces(args.request.signal),
  ]);
  return { data, places };
}

const LABELS = {
  age_kind: { value: "年齢を入れる", none: "制限なし", unknown: NOT_CHOSEN },
  guardian_rule: { required: "同伴が必要", not_required: "同伴不要", unknown: NOT_CHOSEN },
  sibling_rule: { allowed: "同伴できる", not_allowed: "同伴できない", unknown: NOT_CHOSEN },
  reservation: { required: "必要", not_required: "不要", unknown: NOT_CHOSEN },
  price: { free: "無料", paid: "有料", unknown: NOT_CHOSEN },
} as const;

const NOT_CHOSEN_HINT = `「${NOT_CHOSEN}」のままなら、家族の画面には出ません。`;

interface FormState {
  item: ItemRecord;
  tagIds: string[];
  /** タグを変えずに「この種類で決める」 */
  decideTags: boolean;
}

const ITEM_FIELDS = [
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
] as const;

export function AdminItemPage() {
  const { data, places } = useLoaderData<typeof adminItemLoader>();
  const revalidator = useRevalidator();
  // 保存結果の表示は、作り直されるフォームの外で保持する
  const save = useSave();
  const [formDirty, setFormDirty] = useState(false);
  const [mediaDirty, setMediaDirty] = useState(false);
  const guard = useUnsavedGuard(formDirty || mediaDirty);
  const inboxItem = useInboxReturn();
  const { item } = data;
  return (
    <AdminFrame title="お出かけ先の編集" back>
      <p>
        {item.publish_status === "published" && (
          <>
            <Link to={`/items/${encodeURIComponent(item.id)}`}>家族の画面で見る</Link>
            {item.place_id && " ・ "}
          </>
        )}
        {item.place_id && (
          <Link to={withInboxReturn(`/admin/places/${encodeURIComponent(item.place_id)}`, inboxItem)}>場所・移動を編集</Link>
        )}
      </p>
      {/* 読み込み直したら、フォームを最新の値で作り直す */}
      <ItemForm
        key={`${item.id}:${item.version}`}
        data={data}
        places={places}
        save={save}
        reload={revalidator.revalidate}
        onDirty={setFormDirty}
      />
      <MediaSection key={item.id} data={data} reload={revalidator.revalidate} onDirty={setMediaDirty} />
      {guard.dialog}
    </AdminFrame>
  );
}

function ItemForm({
  data,
  places,
  save,
  reload,
  onDirty,
}: {
  data: AdminItemResponse;
  places: { id: string; name: string }[];
  save: ReturnType<typeof useSave>;
  reload: () => Promise<void>;
  onDirty: (dirty: boolean) => void;
}) {
  const knownTagIds = data.tag_ids.filter(isKnownTagId);
  const [form, setForm] = useState<FormState>({ item: data.item, tagIds: knownTagIds, decideTags: false });
  const { status, busy, run } = save;
  const item = form.item;
  const tagsChanged = !sameTagIds(form.tagIds, knownTagIds);
  const tagsDecided = data.item.facility_tags_status === "assessed" && data.item.experience_tags_status === "assessed";
  // DB に残る未定義のタグ（タグ再編で消えたもの）はサーバーが受け付けないため、保存時に外す
  const unknownTagIds = data.tag_ids.filter((id) => !isKnownTagId(id));
  const set = <K extends keyof ItemRecord>(key: K, value: ItemRecord[K]) =>
    setForm((f) => ({ ...f, item: { ...f.item, [key]: value } }));

  function buildPatch(): ItemPatchInput {
    const patch: Record<string, unknown> = { version: data.item.version };
    for (const key of ITEM_FIELDS) {
      // 空欄にした項目は null。もともと空なら変更にしない
      const value = form.item[key] === "" ? null : form.item[key];
      if (value !== data.item[key]) patch[key] = key === "title" ? form.item.title : value;
    }
    // 年齢の種別が「年齢を入れる」以外なら値は消す
    if (patch.age_min_kind !== undefined && form.item.age_min_kind !== "value") patch.age_min = null;
    if (patch.age_max_kind !== undefined && form.item.age_max_kind !== "value") patch.age_max = null;
    if (tagsChanged || form.decideTags) {
      patch.tag_ids = form.tagIds;
      patch.facility_tags_status = "assessed";
      patch.experience_tags_status = "assessed";
    } else if (Object.keys(patch).length > 1 && unknownTagIds.length > 0) {
      patch.tag_ids = form.tagIds;
    }
    return patch as ItemPatchInput;
  }
  const changed = Object.keys(buildPatch()).length > 1;
  useEffect(() => onDirty(changed), [changed, onDirty]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!changed) return save.unchanged();
    await run(async () => {
      await patchItem(data.item.id, buildPatch());
      onDirty(false);
      await reload();
    });
  }

  return (
    <form className="form" onSubmit={submit}>
      <fieldset>
        <legend>基本</legend>
        <label>
          名前
          <input value={item.title} onChange={(e) => set("title", e.target.value)} required maxLength={200} />
        </label>
        <label>
          読み（ひらがな。さがすときに使う・空でも可）
          <input
            value={item.title_reading ?? ""}
            onChange={(e) => set("title_reading", e.target.value)}
            maxLength={200}
            pattern="[ぁ-ゖゝゞー\s]*"
            title="ひらがなで入力してください"
          />
        </label>
        <label>
          紹介文（一覧に出る短い説明）
          <textarea
            value={item.child_description ?? ""}
            onChange={(e) => set("child_description", e.target.value)}
            maxLength={300}
          />
        </label>
        <label>
          公式ページの URL
          <input type="url" value={item.official_url ?? ""} onChange={(e) => set("official_url", e.target.value)} />
        </label>
        {data.item.publish_status === "draft" ? (
          <p className="hint">
            確認待ちです。公開するか見送るかは<Link to={inboxUrl(data.item.id)}>確認画面</Link>で決めます。
          </p>
        ) : (
          <label>
            公開状態
            <select value={item.publish_status} onChange={(e) => set("publish_status", e.target.value as ItemRecord["publish_status"])}>
              {(["published", "hidden"] as const).map((v) => (
                <option key={v} value={v}>
                  {STATUS_LABEL[v]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          場所
          <select
            value={item.place_id ?? ""}
            onChange={(e) => set("place_id", e.target.value || null)}
          >
            {places.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </fieldset>

      <fieldset>
        <legend>雨の日</legend>
        <p className="hint">施設に屋内があるかではなく、この体験を雨でもできるかで選びます。道中の濡れやすさは含めません。</p>
        <select aria-label="雨の日" value={item.rain_policy} onChange={(e) => set("rain_policy", e.target.value as ItemRecord["rain_policy"])}>
          {data.item.rain_policy === "unknown" && <option value="unknown">{UNDECIDED}</option>}
          {RAIN_CHOICES.map((v) => (
            <option key={v} value={v}>
              {RAIN_LABEL[v]}
            </option>
          ))}
        </select>
      </fieldset>

      <fieldset>
        <legend>種類</legend>
        {unknownTagIds.length > 0 && <p className="hint">今は使っていない種類があります（保存時に外れます）: {unknownTagIds.join("、")}</p>}
        <TagChips selected={form.tagIds} onToggle={(id) => setForm((f) => ({ ...f, tagIds: toggleTagId(f.tagIds, id) }))} />
        {!tagsDecided && !tagsChanged && form.tagIds.length > 0 && (
          <label className="check">
            <input
              type="checkbox"
              checked={form.decideTags}
              onChange={(e) => setForm((f) => ({ ...f, decideTags: e.target.checked }))}
            />
            この種類で決める
          </label>
        )}
      </fieldset>

      <fieldset>
        <legend>参加条件（主催者の記載）</legend>
        <p className="hint">{NOT_CHOSEN_HINT}</p>
        <div className="inline-fields">
          <label>
            下限
            <select value={item.age_min_kind} onChange={(e) => set("age_min_kind", e.target.value as ItemRecord["age_min_kind"])}>
              {ageBoundKinds.map((v) => (
                <option key={v} value={v}>
                  {LABELS.age_kind[v]}
                </option>
              ))}
            </select>
          </label>
          {item.age_min_kind === "value" && (
            <label>
              歳から
              <input type="number" min={0} max={120} value={numberField(item.age_min)} onChange={(e) => set("age_min", numberOrNull(e.target.value))} />
            </label>
          )}
          <label>
            上限
            <select value={item.age_max_kind} onChange={(e) => set("age_max_kind", e.target.value as ItemRecord["age_max_kind"])}>
              {ageBoundKinds.map((v) => (
                <option key={v} value={v}>
                  {LABELS.age_kind[v]}
                </option>
              ))}
            </select>
          </label>
          {item.age_max_kind === "value" && (
            <label>
              歳まで
              <input type="number" min={0} max={120} value={numberField(item.age_max)} onChange={(e) => set("age_max", numberOrNull(e.target.value))} />
            </label>
          )}
        </div>
        <label>
          保護者の同伴
          <select value={item.guardian_rule} onChange={(e) => set("guardian_rule", e.target.value as ItemRecord["guardian_rule"])}>
            {guardianRules.map((v) => (
              <option key={v} value={v}>
                {LABELS.guardian_rule[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          未就学のきょうだいの同伴
          <select value={item.sibling_rule} onChange={(e) => set("sibling_rule", e.target.value as ItemRecord["sibling_rule"])}>
            {siblingRules.map((v) => (
              <option key={v} value={v}>
                {LABELS.sibling_rule[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          条件の原文（学年・身長・居住地など、解釈できないものも残す）
          <textarea value={item.eligibility_raw_text ?? ""} onChange={(e) => set("eligibility_raw_text", e.target.value)} />
        </label>
        <div className="inline-fields">
          <label>
            おすすめ年齢（目安）
            <input
              type="number"
              min={0}
              max={120}
              value={numberField(item.recommended_age_min)}
              onChange={(e) => set("recommended_age_min", numberOrNull(e.target.value))}
            />
          </label>
          <label>
            〜
            <input
              type="number"
              min={0}
              max={120}
              value={numberField(item.recommended_age_max)}
              onChange={(e) => set("recommended_age_max", numberOrNull(e.target.value))}
            />
          </label>
        </div>
      </fieldset>

      <fieldset>
        <legend>予約・料金</legend>
        <p className="hint">{NOT_CHOSEN_HINT}</p>
        <label>
          予約
          <select
            value={item.reservation_requirement}
            onChange={(e) => set("reservation_requirement", e.target.value as ItemRecord["reservation_requirement"])}
          >
            {reservationRequirements.map((v) => (
              <option key={v} value={v}>
                {LABELS.reservation[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          申込方法・期間（抽選／先着など）
          <textarea value={item.reservation_note ?? ""} onChange={(e) => set("reservation_note", e.target.value)} />
        </label>
        <label>
          料金
          <select value={item.price_status} onChange={(e) => set("price_status", e.target.value as ItemRecord["price_status"])}>
            {priceStatuses.map((v) => (
              <option key={v} value={v}>
                {LABELS.price[v]}
              </option>
            ))}
          </select>
        </label>
        <label>
          料金の詳細
          <input value={item.price_text ?? ""} onChange={(e) => set("price_text", e.target.value)} />
        </label>
      </fieldset>

      <div className="form-actions">
        <button type="submit" className="link-button" disabled={busy}>
          保存する
        </button>
        <SaveMessage
          status={status}
          onReload={() => {
            save.reset();
            reload();
          }}
        />
      </div>
    </form>
  );
}

const DEFAULT_KIND: MediaKind = "venue";

/** 写真の追加フォームに、まだ送っていない入力があるか */
function hasPhotoInput(form: HTMLFormElement): boolean {
  return [...new FormData(form)].some(([name, value]) =>
    typeof value === "string" ? value !== (name === "kind" ? DEFAULT_KIND : "") : value.name !== "",
  );
}

function MediaSection({
  data,
  reload,
  onDirty,
}: {
  data: AdminItemResponse;
  reload: () => Promise<void>;
  onDirty: (dirty: boolean) => void;
}) {
  const { status, busy, run } = useSave();
  useEffect(() => () => onDirty(false), [onDirty]);
  // 並びは一覧と同じなので、表示中の先頭が一覧の 1 枚
  const coverId = data.media.find((m) => m.status === "active")?.id;

  const saveNow = (action: () => Promise<unknown>) =>
    run(async () => {
      await action();
      await reload();
    });

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const element = e.currentTarget;
    const form = new FormData(element);
    form.set("item_id", data.item.id);
    await run(async () => {
      await uploadMedia(form);
      element.reset();
      onDirty(false);
      await reload();
    });
  }

  return (
    <section className="section">
      <h2 className="section-title">写真</h2>
      <p className="hint">
        家族内だけで表示します。利用条件を確認できた写真だけを登録し、出典・撮影者を残してください。
        「施設の写真」「過去の様子」「イメージ」を選び、実際の様子と区別します。
      </p>
      <div className="gallery">
        {data.media.map((m) => (
          <figure key={m.id} className={m.status === "active" ? "photo" : "photo is-hidden"}>
            <img src={adminMediaUrl(m.id)} alt="" loading="lazy" />
            <figcaption className="photo-kind">
              {m.caption ?? mediaKindLabel[m.kind]}
              {m.status === "hidden" && "（非公開）"}
              {m.status === "pending" && "（確認待ち）"}
            </figcaption>
            {m.status === "pending" ? (
              <Link className="text-button" to={inboxUrl(data.item.id)}>
                残す写真を選ぶ
              </Link>
            ) : (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => saveNow(() => setMediaStatus(m.id, m.status === "hidden" ? "active" : "hidden"))}
              >
                {m.status === "hidden" ? "公開に戻す" : "非公開にする"}
              </button>
            )}
            {m.status === "active" &&
              (m.id === coverId ? (
                <span className="tag photo-cover">一覧に使用中</span>
              ) : (
                <button
                  type="button"
                  className="text-button photo-cover"
                  disabled={busy}
                  onClick={() => saveNow(() => setMediaCover(m.id))}
                >
                  一覧に使う
                </button>
              ))}
          </figure>
        ))}
      </div>
      <form className="form" onSubmit={submit} onChange={(e) => onDirty(hasPhotoInput(e.currentTarget))}>
        <label>
          画像ファイル（JPEG・PNG・WebP、5MB まで）
          <input type="file" name="file" accept="image/jpeg,image/png,image/webp" required />
        </label>
        <label>
          写真の種類
          <select name="kind" defaultValue={DEFAULT_KIND}>
            {mediaKinds.map((k) => (
              <option key={k} value={k}>
                {mediaKindLabel[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          写っているもの（拡大表示で出る説明）
          <input name="caption" maxLength={200} />
        </label>
        <label>
          撮影者・出典の表示
          <input name="credit" maxLength={200} />
        </label>
        <label>
          元の URL
          <input name="source_url" type="url" />
        </label>
        <label>
          利用条件のメモ
          <textarea name="license_note" />
        </label>
        <button type="submit" className="secondary-button" disabled={busy}>
          写真を追加
        </button>
        <SaveMessage status={status} onReload={reload} />
      </form>
    </section>
  );
}
