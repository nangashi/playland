import { lazy, Suspense, useState, type ReactNode } from "react";
import { Link, replace, useLoaderData, useNavigate, useRevalidator, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { applyPhotoChoice, coverToSend, type PhotoChoice } from "../../../domain/admin";
import type { AdminInboxEntry } from "../../../domain/api";
import { mediaKindLabel, priceLabel, reservationLabel, tripLabel } from "../../../domain/labels";
import { safeExternalUrl } from "../../../domain/links";
import type { MediaRecord } from "../../../domain/model";
import { missingForPublish, missingText, type MissingKind } from "../../../domain/publish";
import { getTag, isKnownTagId } from "../../../domain/tags";
import { tripKindOf } from "../../../domain/trip";
import { adminMediaUrl, decideInbox, fetchAdminInbox, fetchAdminPlace, patchItem, patchPlace } from "../../api";
import {
  AdminDialog,
  inboxUrl,
  RAIN_CHOICES,
  RAIN_LABEL,
  requireParentSession,
  SaveMessage,
  STATUS_LABEL,
  UNDECIDED,
  useSave,
  useUnsavedGuard,
  withInboxReturn,
} from "./common";
import { sameTagIds, TagChips, toggleTagId } from "./TagChips";

const PinPicker = lazy(() => import("../../map/PinPicker"));

export async function adminInboxLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  const data = await fetchAdminInbox(args.request.signal);
  // 今の 1 件は URL の item で覚える。なければ（決め終わった候補も含む）残りの先頭にする
  const id = new URL(args.request.url).searchParams.get("item");
  const first = data.entries[0];
  if (first && !data.entries.some((e) => e.item.id === id)) throw replace(inboxUrl(first.item.id));
  return data;
}

/** 確認待ちの候補と新しく届いた写真を 1 件ずつ確かめ、公開・見送りを決める */
export function AdminInboxPage() {
  const { entries } = useLoaderData<typeof adminInboxLoader>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  // 決めた結果は、次の 1 件に移っても見えるようにここで持つ
  const [notice, setNotice] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const index = Math.max(0, entries.findIndex((e) => e.item.id === params.get("item")));
  const entry = entries[index];

  function open(id: string) {
    setNotice(null);
    setListOpen(false);
    navigate(inboxUrl(id));
  }

  function decided(message: string) {
    setNotice(message);
    setListOpen(false);
    const next = entries.length > 1 ? entries[(index + 1) % entries.length] : undefined;
    navigate(inboxUrl(next?.item.id), { replace: true });
  }

  return (
    <>
      <h1 className="visually-hidden">確認する</h1>
      {/* 読み上げられるように、要素は常に置いて中身だけを替える */}
      <div role="status">{notice && <p className="inbox-notice">{notice}</p>}</div>
      {!entry ? (
        <p className="inbox-empty">確認するものはありません</p>
      ) : (
        <>
          <nav className="inbox-nav" aria-label="確認するものの移動">
            <strong>
              {entries.length}件中 {index + 1}件目
            </strong>
            <button type="button" className="secondary-button" disabled={index === 0} onClick={() => open(entries[index - 1]!.item.id)}>
              前へ
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={entries.length === 1}
              onClick={() => open(entries[(index + 1) % entries.length]!.item.id)}
            >
              あとで
            </button>
            <button type="button" className="text-button" aria-expanded={listOpen} onClick={() => setListOpen(!listOpen)}>
              一覧から選ぶ
            </button>
          </nav>
          {listOpen && (
            <ul className="inbox-list">
              {entries.map((e, i) => (
                <li key={e.item.id}>
                  <button type="button" aria-current={i === index ? "true" : undefined} onClick={() => open(e.item.id)}>
                    {e.item.title}
                    {e.item.publish_status !== "draft" && <span className="muted">（写真だけ）</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <InboxItem key={entry.item.id} entry={entry} onDecided={decided} />
        </>
      )}
    </>
  );
}

// ---- 写真の選択の控え（編集画面との行き来・再読み込みで失わないように、この端末のタブにだけ残す） ----

const choiceKey = (itemId: string) => `playland:photo-choice:${itemId}`;

function loadChoice(itemId: string): PhotoChoice | null {
  try {
    const raw = sessionStorage.getItem(choiceKey(itemId));
    return raw ? (JSON.parse(raw) as PhotoChoice) : null;
  } catch {
    return null;
  }
}

function storeChoice(itemId: string, choice: PhotoChoice | null) {
  try {
    if (choice) sessionStorage.setItem(choiceKey(itemId), JSON.stringify(choice));
    else sessionStorage.removeItem(choiceKey(itemId));
  } catch {
    // 保存できない端末では、画面を開いている間だけ覚える
  }
}

function toggled(prev: ReadonlySet<string>, id: string): string[] {
  return prev.has(id) ? [...prev].filter((v) => v !== id) : [...prev, id];
}

type Decision = "publish" | "reject" | "photos";

function InboxItem({ entry, onDecided }: { entry: AdminInboxEntry; onDecided: (message: string) => void }) {
  const { item, place, sources, media, tag_ids } = entry;
  const revalidator = useRevalidator();
  const save = useSave();
  const [busy, setBusy] = useState(false);
  const [confirmReject, setConfirmReject] = useState(false);
  const [choice, setChoice] = useState(() => loadChoice(item.id));
  // 選び直している途中のもの。null は選び直していない
  const [tagDraft, setTagDraft] = useState<string[] | null>(null);
  const [pin, setPin] = useState<PinDraft | null>(null);

  const pending = media.filter((m) => m.status === "pending");
  // 並びは一覧と同じなので、先頭が今の一覧の 1 枚
  const active = media.filter((m) => m.status === "active");
  const { accepted, removed, cover } = applyPhotoChoice(choice, media);
  const kept = active.length - removed.size + accepted.size;
  const dropped = pending.length - accepted.size;

  const isDraft = item.publish_status === "draft";
  const tagIds = tag_ids.filter(isKnownTagId);
  const missing = missingForPublish({ item, place, tag_ids });
  const tagsChanged = tagDraft !== null && !sameTagIds(tagDraft, tagIds);
  // 選び直して保存していないものも、公開の前に決めてもらう
  const undecided: MissingKind[] = [
    ...missing,
    ...(pin?.moved && !missing.includes("position") ? (["position"] as const) : []),
    ...(tagsChanged && !missing.includes("tags") ? (["tags"] as const) : []),
  ];
  const guard = useUnsavedGuard(tagsChanged || pin?.moved === true);
  const disabled = busy || revalidator.state !== "idle";

  function change(next: Partial<Pick<PhotoChoice, "accepted" | "removed" | "cover">>) {
    const seen = pending.map((m) => m.id);
    const merged = { seen, accepted: [...accepted], removed: [...removed], cover, ...next };
    const applied = applyPhotoChoice(merged, media);
    // 先頭のままなら「選んでいない」とし、編集画面で一覧の 1 枚が変わったらそれに従う
    const first = [...active, ...pending][0]?.id;
    const saved: PhotoChoice = {
      seen,
      accepted: [...applied.accepted],
      removed: [...applied.removed],
      cover: applied.cover === first ? null : applied.cover,
    };
    storeChoice(item.id, saved);
    setChoice(saved);
  }

  const coverProps = (id: string) => ({
    coverName: `cover-${item.id}`,
    isCover: cover === id,
    onCover: () => change({ cover: id }),
  });

  /** その場の保存。版が上がるので、読み込み直してから次の操作を受け付ける */
  async function saveNow(action: () => Promise<unknown>, onSaved?: () => void) {
    setBusy(true);
    if (await save.run(action)) {
      await revalidator.revalidate();
      onSaved?.();
    }
    setBusy(false);
  }

  async function decide(decision: Decision) {
    setConfirmReject(false);
    setBusy(true);
    const ok = await save.run(() =>
      decideInbox(item.id, {
        version: item.version,
        decision,
        pending_media_ids: pending.map((m) => m.id),
        accept_media_ids: [...accepted],
        hide_media_ids: [...removed],
        cover_media_id: coverToSend(cover, media, accepted),
      }),
    );
    if (!ok) {
      setBusy(false);
      return;
    }
    // 次の 1 件に移るまで、ボタンは押せないままにする
    storeChoice(item.id, null);
    guard.release();
    onDecided(
      decision === "publish"
        ? `${item.title}を公開しました`
        : decision === "reject"
          ? `${item.title}を見送りました`
          : `${item.title}の写真を確定しました`,
    );
  }

  function reload() {
    save.reset();
    revalidator.revalidate();
  }

  return (
    <article className="inbox-item">
      <h2 className="inbox-title">
        {item.title} {!isDraft && <span className="tag">{STATUS_LABEL[item.publish_status]}・写真だけ</span>}
      </h2>
      <PlaceLine entry={entry} />

      <Photos title="いまの写真" show={active.length > 0}>
        {active.map((m) => (
          <InboxPhoto key={m.id} media={m} on={!removed.has(m.id)} {...coverProps(m.id)}>
            <label className="inbox-photo-choice">
              <input type="checkbox" checked={removed.has(m.id)} onChange={() => change({ removed: toggled(removed, m.id) })} />
              外す
            </label>
          </InboxPhoto>
        ))}
      </Photos>
      <Photos title={active.length > 0 ? "新しい写真（残す写真を選ぶ）" : "残す写真を選ぶ"} show={pending.length > 0}>
        {pending.map((m) => (
          <InboxPhoto key={m.id} media={m} on={accepted.has(m.id)} {...coverProps(m.id)}>
            <label className="inbox-photo-choice">
              <input type="checkbox" checked={accepted.has(m.id)} onChange={() => change({ accepted: toggled(accepted, m.id) })} />
              残す
            </label>
          </InboxPhoto>
        ))}
      </Photos>

      {item.child_description && <p className="inbox-description">{item.child_description}</p>}

      <NeedsReview notes={sources.flatMap((s) => s.needs_review)} />

      {isDraft && (
        <section className="inbox-decide" aria-label="公開する前に決めること">
          <h3>公開する前に決めること</h3>

          <DecideRow
            label="雨の日"
            done={!missing.includes("rain")}
            value={item.rain_policy === "unknown" ? UNDECIDED : RAIN_LABEL[item.rain_policy]}
          >
            <div className="rain-choices">
              {RAIN_CHOICES.map((v) => (
                <button
                  key={v}
                  type="button"
                  className={item.rain_policy === v ? "secondary-button is-chosen" : "secondary-button"}
                  aria-pressed={item.rain_policy === v}
                  disabled={disabled}
                  onClick={() => {
                    if (item.rain_policy !== v) saveNow(() => patchItem(item.id, { version: item.version, rain_policy: v }));
                  }}
                >
                  {RAIN_LABEL[v]}
                </button>
              ))}
            </div>
          </DecideRow>

          <DecideRow
            label="地図の位置"
            done={!missing.includes("position")}
            value={
              missing.includes("position") ? UNDECIDED : place?.position_accuracy === "approximate" ? "おおよその位置" : "決まっています"
            }
          >
            {!place ? (
              <p className="hint">「内容を直す」で場所を選んでください。</p>
            ) : (
              <PositionEditor
                place={place}
                draft={pin}
                onDraft={setPin}
                disabled={disabled}
                onSave={(latitude, longitude) =>
                  saveNow(
                    () => patchPlace(place.id, { version: place.version, latitude, longitude, position_accuracy: "exact" }),
                    () => setPin(null),
                  )
                }
              />
            )}
          </DecideRow>

          <DecideRow
            label="種類"
            done={!missing.includes("tags")}
            value={missing.includes("tags") ? UNDECIDED : tagIds.map((t) => getTag(t)!.label).join("・")}
          >
            {missing.includes("tags") || tagDraft !== null ? (
              <>
                <TagChips selected={tagDraft ?? tagIds} onToggle={(id) => setTagDraft(toggleTagId(tagDraft ?? tagIds, id))} />
                <div className="decide-actions">
                  <button
                    type="button"
                    className="link-button"
                    disabled={disabled || (tagDraft ?? tagIds).length === 0}
                    onClick={() =>
                      saveNow(
                        () =>
                          patchItem(item.id, {
                            version: item.version,
                            tag_ids: tagDraft ?? tagIds,
                            facility_tags_status: "assessed",
                            experience_tags_status: "assessed",
                          }),
                        () => setTagDraft(null),
                      )
                    }
                  >
                    この種類で決める
                  </button>
                  {tagDraft !== null && !missing.includes("tags") && (
                    <button type="button" className="text-button" onClick={() => setTagDraft(null)}>
                      やめる
                    </button>
                  )}
                </div>
              </>
            ) : (
              <button type="button" className="text-button" disabled={disabled} onClick={() => setTagDraft(tagIds)}>
                選び直す
              </button>
            )}
          </DecideRow>
        </section>
      )}

      <Facts entry={entry} showTags={!isDraft} />
      <Evidence entry={entry} />

      <p>
        <Link to={withInboxReturn(`/admin/items/${encodeURIComponent(item.id)}`, item.id)}>内容を直す</Link>
      </p>

      <div className="inbox-bar">
        <p className="inbox-bar-name">{item.title}</p>
        {isDraft ? (
          <>
            {undecided.length > 0 && (
              <p className="inbox-bar-note" id="publish-reason">
                {missingText(undecided)}を決めると押せます
              </p>
            )}
            <div className="inbox-bar-buttons">
              <button
                type="button"
                className="secondary-button"
                disabled={disabled}
                onClick={() => (pending.length > 0 ? setConfirmReject(true) : decide("reject"))}
              >
                見送る
                {pending.length > 0 && <small>写真{pending.length}枚は消える</small>}
              </button>
              <button
                type="button"
                className="link-button"
                disabled={disabled || undecided.length > 0}
                aria-describedby={undecided.length > 0 ? "publish-reason" : undefined}
                onClick={() => decide("publish")}
              >
                公開する
                {active.length + pending.length > 0 && <small>{photoSummary(kept, dropped, removed.size)}</small>}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="inbox-bar-note">{STATUS_LABEL[item.publish_status]}のまま変わりません</p>
            <div className="inbox-bar-buttons">
              <button type="button" className="link-button" disabled={disabled} onClick={() => decide("photos")}>
                写真を確定する
                {active.length + pending.length > 0 && <small>{photoSummary(kept, dropped, removed.size)}</small>}
              </button>
            </div>
          </>
        )}
        <SaveMessage
          status={save.status}
          onReload={reload}
          conflict={{
            text: "ほかで内容が変わったか、新しい写真が届いたため、保存していません。",
            button: "最新を読み込む（写真の選択は残る）",
          }}
        />
      </div>

      {confirmReject && (
        <AdminDialog title={`${item.title}を見送りますか？`} onCancel={() => setConfirmReject(false)}>
          <p>確認待ちの写真{pending.length}枚は消え、元に戻せません。お出かけ先の情報は「非公開」として残ります。</p>
          <div className="dialog-actions">
            <button type="button" className="secondary-button" onClick={() => setConfirmReject(false)}>
              やめる
            </button>
            <button type="button" className="link-button" onClick={() => decide("reject")}>
              見送る
            </button>
          </div>
        </AdminDialog>
      )}
      {guard.dialog}
    </article>
  );
}

/** 「写真2枚を残し1枚消す」。いまの写真を外すときは、その枚数も添える */
function photoSummary(kept: number, dropped: number, removed: number): string {
  const text = dropped > 0 ? `写真${kept}枚を残し${dropped}枚消す` : `写真${kept}枚を残す`;
  return removed > 0 ? `${text}（${removed}枚外す）` : text;
}

function PlaceLine({ entry: { place } }: { entry: AdminInboxEntry }) {
  const trip = tripKindOf(place?.home_distance_km);
  return (
    <p className="inbox-place">
      {place?.name ?? "場所なし"}
      {place?.address_text && <span className="muted"> {place.address_text}</span>}
      {trip && (
        <span className="tag tag-ok">
          {tripLabel[trip]}・約{Math.round(place!.home_distance_km!)}km
        </span>
      )}
    </p>
  );
}

function NeedsReview({ notes }: { notes: string[] }) {
  if (notes.length === 0) return null;
  return (
    <div className="inbox-review">
      <strong>確かめてほしいこと</strong>
      <ul>
        {notes.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>
    </div>
  );
}

function DecideRow({ label, done, value, children }: { label: string; done: boolean; value: string; children: ReactNode }) {
  return (
    <div className={done ? "decide-row is-done" : "decide-row"}>
      <p className="decide-head">
        <span className="decide-mark" aria-hidden>
          {done ? "✓" : "・"}
        </span>
        <strong>{label}</strong>
        <span className="decide-value">{value}</span>
      </p>
      {children}
    </div>
  );
}

interface PinDraft {
  latitude: number | null;
  longitude: number | null;
  /** 位置がまだないときの初期表示（自宅の付近） */
  origin: { latitude: number; longitude: number } | null;
  moved: boolean;
}

/** 地図は押したときだけ開く。置いた位置は親が確かめたもの（exact）として保存する */
function PositionEditor({
  place,
  draft,
  onDraft,
  disabled,
  onSave,
}: {
  place: NonNullable<AdminInboxEntry["place"]>;
  draft: PinDraft | null;
  onDraft: (draft: PinDraft | null) => void;
  disabled: boolean;
  onSave: (latitude: number, longitude: number) => void;
}) {
  const [opening, setOpening] = useState(false);

  async function open() {
    setOpening(true);
    // 初期表示のためだけなので、取れなくても地図は開く
    const origin = await fetchAdminPlace(place.id).then(
      (d) => d.origin,
      () => null,
    );
    setOpening(false);
    onDraft({ latitude: place.latitude, longitude: place.longitude, origin, moved: false });
  }

  if (!draft) {
    return (
      <button type="button" className="secondary-button" disabled={disabled || opening} onClick={open}>
        {place.latitude === null ? "地図で決める" : "地図で直す"}
      </button>
    );
  }
  const { latitude, longitude } = draft;
  const savable = latitude !== null && longitude !== null && (draft.moved || place.position_accuracy !== "exact");
  return (
    <>
      <Suspense fallback={<div className="map map-small map-loading">地図を読み込んでいます…</div>}>
        <PinPicker
          latitude={latitude}
          longitude={longitude}
          fallbackCenter={draft.origin}
          onChange={(la, lo) => onDraft({ ...draft, latitude: la, longitude: lo, moved: true })}
        />
      </Suspense>
      <div className="decide-actions">
        <button type="button" className="link-button" disabled={disabled || !savable} onClick={() => onSave(latitude!, longitude!)}>
          この位置で決める
        </button>
        <button type="button" className="text-button" onClick={() => onDraft(null)}>
          やめる
        </button>
      </div>
    </>
  );
}

/** 料金・予約・種類・公式ページ。値が決まっていないものは行ごと出さない */
function Facts({ entry: { item, tag_ids, sources }, showTags }: { entry: AdminInboxEntry; showTags: boolean }) {
  const join = (label: string | null, note: string | null) => [label, note].filter(Boolean).join("：");
  const tags = tag_ids.flatMap((t) => getTag(t)?.label ?? []).join("・");
  const officialUrl = safeExternalUrl(item.official_url);
  const rows: [string, ReactNode][] = [
    ["料金", join(item.price_status === "unknown" ? null : priceLabel[item.price_status], item.price_text)],
    [
      "予約",
      join(item.reservation_requirement === "unknown" ? null : reservationLabel[item.reservation_requirement], item.reservation_note),
    ],
    ["種類", showTags ? tags : ""],
    ["種類の提案", [...new Set(sources.flatMap((s) => s.suggested_tags))].join("・")],
    [
      "公式ページ",
      officialUrl && (
        <a href={officialUrl} target="_blank" rel="noopener noreferrer">
          開く
        </a>
      ),
    ],
  ];
  const shown = rows.filter(([, value]) => value);
  if (shown.length === 0) return null;
  return (
    <dl className="inbox-facts">
      {shown.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Evidence({ entry: { sources } }: { entry: AdminInboxEntry }) {
  const evidence = sources.flatMap((s) => s.evidence);
  if (evidence.length === 0) return null;
  return (
    <details className="inbox-evidence">
      <summary>根拠（公式ページの引用 {evidence.length} 件）</summary>
      <ul>
        {evidence.map((ev, i) => {
          const url = safeExternalUrl(ev.source_url);
          return (
            <li key={i}>
              <span className="muted">{ev.field}</span>「{ev.text}」{" "}
              {url && (
                <a href={url} target="_blank" rel="noopener noreferrer">
                  出典
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function Photos({ title, show, children }: { title: string; show: boolean; children: ReactNode }) {
  if (!show) return null;
  return (
    <>
      <h3 className="inbox-photos-title">{title}</h3>
      <div className="inbox-photos">{children}</div>
    </>
  );
}

/** 写真 1 枚と選択肢。on は確定後に表示されるもの（一覧に使えるのはその中の 1 枚だけ） */
function InboxPhoto({
  media,
  on,
  coverName,
  isCover,
  onCover,
  children,
}: {
  media: MediaRecord;
  on: boolean;
  coverName: string;
  isCover: boolean;
  onCover: () => void;
  children: ReactNode;
}) {
  return (
    <div className={on ? "inbox-photo is-on" : "inbox-photo"}>
      <img src={adminMediaUrl(media.id)} alt="" loading="lazy" />
      <p className="inbox-photo-caption">
        {media.caption ?? mediaKindLabel[media.kind]}
        {media.credit && <span className="inbox-photo-credit">出典：{media.credit}</span>}
      </p>
      {children}
      <label className="inbox-photo-choice">
        <input type="radio" name={coverName} checked={isCover} disabled={!on} onChange={onCover} />
        一覧に使う
      </label>
    </div>
  );
}
