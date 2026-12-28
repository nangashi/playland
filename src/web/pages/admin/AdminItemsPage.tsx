import { useState } from "react";
import { Link, useLoaderData, type LoaderFunctionArgs } from "react-router";
import { filterAdminItems } from "../../../domain/admin";
import { publishStatuses, type PublishStatus } from "../../../domain/model";
import { fetchAdminItems } from "../../api";
import { AdminFrame, inboxUrl, requireParentSession, STATUS_LABEL } from "./common";

export async function adminItemsLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  return fetchAdminItems(args.request.signal);
}

const STATUS_TAG: Record<PublishStatus, string> = { draft: "tag tag-warn", published: "tag tag-ok", hidden: "tag tag-muted" };

export function AdminItemsPage() {
  const { items } = useLoaderData<typeof adminItemsLoader>();
  const [filter, setFilter] = useState<PublishStatus | null>(null);
  const [query, setQuery] = useState("");

  const counts = Object.fromEntries(publishStatuses.map((s) => [s, items.filter((i) => i.publish_status === s).length]));
  const shown = filterAdminItems(items, { status: filter, query });

  return (
    <AdminFrame title="お出かけ先">
      <div className="admin-list-tools">
        <div className="chip-wrap" role="radiogroup" aria-label="公開の状態">
          <button
            type="button"
            role="radio"
            aria-checked={filter === null}
            className={filter === null ? "chip is-active" : "chip"}
            onClick={() => setFilter(null)}
          >
            すべて {items.length}
          </button>
          {publishStatuses.map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={filter === s}
              className={filter === s ? "chip is-active" : "chip"}
              onClick={() => setFilter(filter === s ? null : s)}
            >
              {STATUS_LABEL[s]} {counts[s]}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="admin-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="名前・読み・場所・住所でさがす"
          aria-label="名前・読み・場所・住所でさがす"
        />
      </div>

      {items.length === 0 ? (
        <p className="muted">
          まだお出かけ先がありません。<Link to="/admin/new">「追加」タブ</Link>から追加できます。
        </p>
      ) : shown.length === 0 ? (
        <p className="muted">条件に合うお出かけ先がありません。</p>
      ) : (
        <ul className="admin-list">
          {shown.map((item) => (
            <li key={item.id} className="admin-row">
              <div className="admin-row-main">
                <span className={STATUS_TAG[item.publish_status]}>{STATUS_LABEL[item.publish_status]}</span>
                <Link to={`/admin/items/${encodeURIComponent(item.id)}`} className="admin-row-title">
                  {item.title}
                </Link>
              </div>
              <div className="admin-row-sub">
                {item.place_id ? (
                  <Link to={`/admin/places/${encodeURIComponent(item.place_id)}`}>{item.place_name ?? "場所"}</Link>
                ) : (
                  <span className="muted">場所なし</span>
                )}
                <span className="muted">更新 {new Date(item.updated_at).toLocaleDateString("ja-JP")}</span>
                {item.publish_status === "draft" && <Link to={inboxUrl(item.id)}>確認する</Link>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </AdminFrame>
  );
}
