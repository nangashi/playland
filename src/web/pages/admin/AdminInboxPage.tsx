import { useState, type ReactNode } from "react";
import { Link, useLoaderData, useRevalidator, type LoaderFunctionArgs } from "react-router";
import { coverToSend, keepCover } from "../../../domain/admin";
import type { AdminInboxEntry } from "../../../domain/api";
import { mediaKindLabel, priceLabel, rainLabel, reservationLabel, tripLabel } from "../../../domain/labels";
import type { MediaRecord } from "../../../domain/model";
import { getTag } from "../../../domain/tags";
import { tripKindOf } from "../../../domain/trip";
import { adminMediaUrl, decideInbox, fetchAdminInbox } from "../../api";
import { AdminFrame, requireParentSession, SaveMessage, useSave } from "./common";

export async function adminInboxLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  return fetchAdminInbox(args.request.signal);
}

/** 取り込みの下書きと採用待ちの写真を確認し、公開・見送りを決める */
export function AdminInboxPage() {
  const { entries } = useLoaderData<typeof adminInboxLoader>();
  return (
    <AdminFrame title="承認待ち">
      <p className="muted">
        集めた候補は下書き、写真は採用待ちです。家族の画面には、ここで「公開する」まで出ません。
        新しい候補の写真は「採用」にチェックを付けたものだけを残し、付けなかったものは消します。
        いまの写真は「外す」を選ぶと非表示になります（候補の編集画面で戻せます）。「一覧に使う」で選んだ 1 枚が一覧に出ます。
      </p>
      {entries.length === 0 ? (
        <p className="inbox-empty">承認待ちはありません。</p>
      ) : (
        entries.map((e) => <InboxCard key={entryKey(e)} entry={e} />)
      )}
    </AdminFrame>
  );
}

/** 候補の版や写真が変わったら、カードの選択を最新の内容で作り直す */
function entryKey({ item, media }: AdminInboxEntry): string {
  return [item.id, item.version, ...media.map((m) => `${m.id}:${m.status}`)].join("/");
}

function toggled(prev: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(prev);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function InboxCard({ entry }: { entry: AdminInboxEntry }) {
  const { item, place, sources, media, tag_ids } = entry;
  const revalidator = useRevalidator();
  const { status, run } = useSave();
  const pending = media.filter((m) => m.status === "pending");
  // 並びは一覧と同じなので、先頭が今の一覧の 1 枚
  const active = media.filter((m) => m.status === "active");
  const [accepted, setAccepted] = useState(() => new Set(pending.map((m) => m.id)));
  const [removed, setRemoved] = useState(() => new Set<string>());
  const [cover, setCover] = useState(() => keepCover(null, [...active, ...pending].map((m) => m.id)));
  // 確定後に表示される枚数
  const shownCount = active.length - removed.size + accepted.size;
  const isDraft = item.publish_status === "draft";
  const trip = tripKindOf(place?.home_distance_km);
  const needsReview = sources.flatMap((s) => s.needs_review);
  const suggested = [...new Set(sources.flatMap((s) => s.suggested_tags))];
  const evidence = sources.flatMap((s) => s.evidence);

  /** 採用・外すを切り替える。外れた写真を一覧に使うつもりだったら、選び直した 1 枚に確定する */
  function change(nextAccepted: Set<string>, nextRemoved: Set<string>) {
    const next = [...active.filter((m) => !nextRemoved.has(m.id)), ...pending.filter((m) => nextAccepted.has(m.id))];
    setAccepted(nextAccepted);
    setRemoved(nextRemoved);
    setCover(keepCover(cover, next.map((m) => m.id)));
  }

  const coverProps = (id: string) => ({
    coverName: `cover-${item.id}`,
    isCover: cover === id,
    onCover: () => setCover(id),
  });

  async function decide(decision: "publish" | "reject" | "photos") {
    const ok = await run(() =>
      decideInbox(item.id, {
        version: item.version,
        decision,
        accept_media_ids: [...accepted],
        hide_media_ids: [...removed],
        cover_media_id: coverToSend(cover, media, accepted),
      }),
    );
    if (ok) revalidator.revalidate();
  }

  const saving = status.kind === "saving";
  return (
    <section className="section inbox-card">
      <div className="inbox-head">
        <h2 className="section-title">{item.title}</h2>
        <span className={isDraft ? "tag tag-warn" : "tag"}>{isDraft ? "下書き" : "公開中・写真だけ確認"}</span>
      </div>
      <p className="card-place">
        {place?.name ?? "場所なし"}
        {place?.address_text ? `（${place.address_text}）` : ""}
      </p>
      <div className="tag-line">
        {trip && (
          <span className="tag tag-ok">
            {tripLabel[trip]}・約{Math.round(place!.home_distance_km!)}km
          </span>
        )}
        {place && place.latitude === null && (
          <Link className="tag tag-warn" to={`/admin/places/${encodeURIComponent(place.id)}`}>
            位置が未設定（地図で指定）
          </Link>
        )}
        {tag_ids.map((t) => (
          <span key={t} className="tag">
            {getTag(t)?.label ?? t}
          </span>
        ))}
        {suggested.map((t) => (
          <span key={t} className="tag tag-muted">
            タグの提案：{t}
          </span>
        ))}
      </div>
      {item.child_description && <p>{item.child_description}</p>}
      <ul className="inbox-facts">
        <li>
          {priceLabel[item.price_status]}
          {item.price_text ? `：${item.price_text}` : ""}
        </li>
        <li>
          {reservationLabel[item.reservation_requirement]}
          {item.reservation_note ? `：${item.reservation_note}` : ""}
        </li>
        <li>{rainLabel[item.rain_policy]}</li>
        {item.official_url && (
          <li>
            <a href={item.official_url} target="_blank" rel="noopener noreferrer">
              公式ページ
            </a>
          </li>
        )}
      </ul>
      {needsReview.length > 0 && (
        <div className="inbox-review">
          <strong>確認してほしい点</strong>
          <ul>
            {needsReview.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      {evidence.length > 0 && (
        <details className="inbox-evidence">
          <summary>根拠（公式ページの引用 {evidence.length} 件）</summary>
          <ul>
            {evidence.map((ev, i) => (
              <li key={i}>
                <span className="muted">{ev.field}</span>「{ev.text}」{" "}
                <a href={ev.source_url} target="_blank" rel="noopener noreferrer">
                  出典
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}

      {active.length > 0 && (
        <>
          <h3 className="inbox-photos-title">いまの写真</h3>
          <div className="inbox-photos">
            {active.map((m) => (
              <InboxPhoto key={m.id} media={m} on={!removed.has(m.id)} {...coverProps(m.id)}>
                <label className="inbox-photo-choice">
                  <input
                    type="checkbox"
                    checked={removed.has(m.id)}
                    onChange={() => change(accepted, toggled(removed, m.id))}
                  />
                  外す
                </label>
              </InboxPhoto>
            ))}
          </div>
        </>
      )}
      {pending.length > 0 && (
        <>
          <h3 className="inbox-photos-title">新しい候補</h3>
          <div className="inbox-photos">
            {pending.map((m) => (
              <InboxPhoto key={m.id} media={m} on={accepted.has(m.id)} {...coverProps(m.id)}>
                <label className="inbox-photo-choice">
                  <input
                    type="checkbox"
                    checked={accepted.has(m.id)}
                    onChange={() => change(toggled(accepted, m.id), removed)}
                  />
                  採用
                </label>
              </InboxPhoto>
            ))}
          </div>
        </>
      )}

      <div className="form-actions inbox-actions">
        {isDraft ? (
          <>
            <button type="button" className="link-button" disabled={saving} onClick={() => decide("publish")}>
              公開する{active.length + pending.length > 0 ? `（写真 ${shownCount} 枚）` : ""}
            </button>
            <button type="button" className="secondary-button" disabled={saving} onClick={() => decide("reject")}>
              見送る
            </button>
          </>
        ) : (
          <button type="button" className="link-button" disabled={saving} onClick={() => decide("photos")}>
            写真を確定（{accepted.size} 枚を採用{removed.size > 0 ? `・${removed.size} 枚を外す` : ""}）
          </button>
        )}
        <Link className="text-button" to={`/admin/items/${encodeURIComponent(item.id)}`}>
          内容を直す
        </Link>
      </div>
      <SaveMessage status={status} onReload={() => revalidator.revalidate()} />
    </section>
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
        <span className="inbox-photo-credit">出典：{media.credit ?? "記載なし"}</span>
      </p>
      {children}
      <label className="inbox-photo-choice">
        <input type="radio" name={coverName} checked={isCover} disabled={!on} onChange={onCover} />
        一覧に使う
      </label>
    </div>
  );
}
