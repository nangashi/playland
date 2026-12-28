import { useState, type FormEvent } from "react";
import { Link, useLoaderData, useNavigate, type LoaderFunctionArgs } from "react-router";
import { createItem, fetchAdminPlaces } from "../../api";
import { AdminFrame, inboxUrl, requireParentSession, SaveMessage, useSave, useUnsavedGuard } from "./common";

export async function adminNewItemLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  const { places } = await fetchAdminPlaces(args.request.signal);
  return { places };
}

export function AdminNewItemPage() {
  const { places } = useLoaderData<typeof adminNewItemLoader>();
  const navigate = useNavigate();
  const { status, busy, run } = useSave();
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const [placeMode, setPlaceMode] = useState<"existing" | "new">("new");
  const [placeId, setPlaceId] = useState(places[0]?.id ?? "");
  const [newPlaceName, setNewPlaceName] = useState("");

  const guard = useUnsavedGuard(
    title !== "" || url !== "" || newPlaceName !== "" || placeMode !== "new" || placeId !== (places[0]?.id ?? ""),
  );

  async function submit(e: FormEvent) {
    e.preventDefault();
    await run(async () => {
      const created = await createItem({
        title,
        official_url: url || null,
        ...(placeMode === "existing" ? { place_id: placeId } : {}),
        ...(placeMode === "new" ? { new_place_name: newPlaceName } : {}),
      });
      guard.release();
      await navigate(inboxUrl(created.id));
    });
  }

  return (
    <AdminFrame title="お出かけ先を追加" back>
      <section className="section">
        <h2 className="admin-subtitle">1 件ずつ追加する</h2>
        <p className="muted">
          追加すると確認画面に移ります。雨の日・地図の位置・種類を決めて「公開する」を押すまで、家族の画面には出ません。
        </p>
        <form className="form" onSubmit={submit}>
          <label>
            名前
            <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} />
          </label>
          <label>
            公式ページの URL
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
          </label>
          <fieldset>
            <legend>場所</legend>
            <label className="check">
              <input type="radio" checked={placeMode === "existing"} onChange={() => setPlaceMode("existing")} />
              登録済みの場所
            </label>
            {placeMode === "existing" && (
              <select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
                {places.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <label className="check">
              <input type="radio" checked={placeMode === "new"} onChange={() => setPlaceMode("new")} />
              新しい場所
            </label>
            {placeMode === "new" && (
              <input value={newPlaceName} onChange={(e) => setNewPlaceName(e.target.value)} placeholder="場所の名前" required />
            )}
          </fieldset>
          <button type="submit" className="link-button" disabled={busy || status.kind === "saved"}>
            追加して確認へ
          </button>
          <SaveMessage status={status} onReload={() => navigate(0)} />
        </form>
      </section>

      <section className="section admin-note">
        <h2 className="admin-subtitle">まとめて集めて追加する</h2>
        <ol>
          <li>Claude Code に「お出かけ先を集めて」「この URL を追加して」と頼む</li>
          <li>
            集めたお出かけ先と写真は<Link to="/admin/inbox">「確認する」タブ</Link>に入る
          </li>
          <li>内容と写真を確かめ、「公開する」か「見送る」を選ぶ（公開するまで家族の画面には出ません）</li>
        </ol>
      </section>
      {guard.dialog}
    </AdminFrame>
  );
}
