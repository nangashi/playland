import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Link,
  Outlet,
  redirect,
  useBlocker,
  useLoaderData,
  useLocation,
  useRevalidator,
  useSearchParams,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { PublishStatus, RainPolicy } from "../../../domain/model";
import { FROM_LIST, listReturnUrl } from "../../adminListState";
import { ApiError, endAdminSession, fetchAdminInbox, fetchAdminSession, startAdminSession } from "../../api";

/** 管理画面だけで使う言葉（家族の画面の表記は src/domain/labels.ts） */
export const STATUS_LABEL: Record<PublishStatus, string> = { draft: "確認待ち", published: "公開中", hidden: "非公開" };
export const RAIN_LABEL: Record<Exclude<RainPolicy, "unknown">, string> = {
  ok: "遊べる",
  conditional: "一部遊べる",
  not_suitable: "向かない",
};
export const RAIN_CHOICES = ["ok", "conditional", "not_suitable"] as const;
export const UNDECIDED = "まだ決めていない";
export const NOT_CHOSEN = "選ばない";

/** 親セッションがなければ PIN 入力へ。画面側の確認は案内のためで、権限はサーバーで検証する */
export async function requireParentSession({ request }: LoaderFunctionArgs) {
  const session = await fetchAdminSession(request.signal);
  if (!session.active) {
    const url = new URL(request.url);
    throw redirect(`/admin/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  }
}

/** タブに確認待ちの件数を出す。公開・見送りのあとは再読み込みで件数も更新される */
export async function adminLayoutLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  const inbox = await fetchAdminInbox(args.request.signal);
  return { inboxCount: inbox.entries.length };
}

/** 一覧の絞り込みは画面側で行うので、URL の検索条件が変わっただけなら読み込み直さない（文字入力のたびに通信しない） */
export function revalidateUnlessFiltering({ currentUrl, nextUrl, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  const filtering =
    currentUrl.pathname === "/admin/items" && nextUrl.pathname === "/admin/items" && currentUrl.search !== nextUrl.search;
  return filtering ? false : defaultShouldRevalidate;
}

/** 「管理を終える」。画面の移動として扱い、未保存の知らせで止まったときはセッションを終えない */
export async function adminLogoutLoader() {
  await endAdminSession().catch(() => undefined);
  return redirect("/search");
}

// ---- 確認画面との行き来 ----

export function inboxUrl(itemId?: string): string {
  return itemId ? `/admin/inbox?item=${encodeURIComponent(itemId)}` : "/admin/inbox";
}

const FROM_INBOX = "from_inbox";

/** 確認画面から開く編集画面の URL。戻り先の候補を URL に持ち、再読み込みや PIN の入れ直しでも失わない */
export function withInboxReturn(path: string, itemId: string | null): string {
  return itemId ? `${path}?${FROM_INBOX}=${encodeURIComponent(itemId)}` : path;
}

export function useInboxReturn(): string | null {
  return useSearchParams()[0].get(FROM_INBOX) || null;
}

/** 編集画面から別の編集画面へ移る URL。戻り先（確認画面の候補・一覧の絞り込み）だけを引き継ぐ */
export function useKeepReturn(): (path: string) => string {
  const [params] = useSearchParams();
  const kept = new URLSearchParams();
  for (const key of [FROM_INBOX, FROM_LIST]) {
    const value = params.get(key);
    if (value) kept.set(key, value);
  }
  const search = kept.toString();
  return (path) => (search ? `${path}?${search}` : path);
}

/** 管理画面の共通の枠：やれることごとのタブ。各タブの中身は Outlet に入る */
export function AdminLayout() {
  const { inboxCount } = useLoaderData<typeof adminLayoutLoader>();
  const { pathname } = useLocation();
  // 編集・追加の画面は一覧から開くので、一覧のタブを選択中として扱う（確認画面から来たときは「確認する」）
  const fromInbox = useInboxReturn() !== null;
  const editing = pathname.startsWith("/admin/items/") || pathname.startsWith("/admin/places/");
  const tabs = [
    { to: "/admin/inbox", label: "確認する", count: inboxCount, active: pathname === "/admin/inbox" || (editing && fromInbox) },
    { to: "/admin/items", label: "お出かけ先", active: pathname === "/admin/items" || pathname === "/admin/new" || (editing && !fromInbox) },
    { to: "/admin/settings", label: "設定", active: pathname === "/admin/settings" },
  ];

  return (
    <PinProvider>
      <main className="page admin">
        <header className="admin-header">
          <Link to="/search" className="topbar-link">
            ← 家族の画面
          </Link>
          <Link to="/admin/logout" className="topbar-link">
            管理を終える
          </Link>
        </header>
        <nav className="admin-tabs" aria-label="管理のメニュー">
          {tabs.map((t) => (
            <Link
              key={t.to}
              to={t.to}
              className={t.active ? "admin-tab is-active" : "admin-tab"}
              aria-current={t.active ? "page" : undefined}
            >
              {t.label}
              {t.count !== undefined && (
                <span className={t.count > 0 ? "admin-tab-count is-alert" : "admin-tab-count"}>{t.count}</span>
              )}
            </Link>
          ))}
        </nav>
        <Outlet />
      </main>
    </PinProvider>
  );
}

/** タブの中の 1 画面。見出しと、必要なら元の画面へ戻るリンク・見出しの横の操作 */
export function AdminFrame({
  title,
  back,
  action,
  children,
}: {
  title: string;
  back?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  const inboxItem = useInboxReturn();
  const [params] = useSearchParams();
  return (
    <>
      {back && (
        <p className="admin-back">
          {inboxItem ? <Link to={inboxUrl(inboxItem)}>← 確認に戻る</Link> : <Link to={listReturnUrl(params)}>← お出かけ先の一覧</Link>}
        </p>
      )}
      <div className="admin-title-row">
        <h1 className="section-title admin-section-title">{title}</h1>
        {action}
      </div>
      {children}
    </>
  );
}

/** 画面の上に重ねる確認。Esc は onCancel として扱う */
export function AdminDialog({ title, onCancel, children }: { title: string; onCancel: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="admin-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

// ---- PIN ----

/** PIN の入力欄。ログイン画面と、期限が切れたときの入れ直しで使う */
export function PinForm({ onDone, children }: { onDone: () => void; children?: ReactNode }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await startAdminSession(pin);
      onDone();
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(
        status === 401
          ? "PIN が違います"
          : status === 429
            ? "失敗が続いたため、しばらく待ってからやり直してください"
            : status === 503
              ? "PIN が設定されていません（サーバーの設定を確認してください）"
              : "確認できませんでした",
      );
      setPin("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="pin-form" onSubmit={submit}>
      <label>
        PIN
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          pattern="\d{4,12}"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          required
        />
      </label>
      <button type="submit" className="link-button" disabled={busy}>
        確認する
      </button>
      {children}
      {error && (
        <p className="save-status is-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** いまの画面（パスと検索条件） */
function useScreen(): string {
  const { pathname, search } = useLocation();
  return pathname + search;
}

/** PIN の入れ直しを頼む。入れ直せたら true、やめたら false */
const PinContext = createContext<() => Promise<boolean>>(() => Promise.resolve(false));

function PinProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const waiting = useRef<((ok: boolean) => void)[]>([]);
  const ask = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        waiting.current.push(resolve);
        setOpen(true);
      }),
    [],
  );
  const finish = useCallback((ok: boolean) => {
    setOpen(false);
    for (const resolve of waiting.current.splice(0)) resolve(ok);
  }, []);
  // 画面を移ったら、前の画面の保存は待たない（移動先で入れた PIN で、破棄した保存を実行しない）
  const screen = useScreen();
  useEffect(() => () => finish(false), [screen, finish]);
  return (
    <PinContext.Provider value={ask}>
      {children}
      {open && (
        <AdminDialog title="PIN をもう一度入れてください" onCancel={() => finish(false)}>
          <p>時間がたったため、保存の前に確認します。入力した内容は残っています。</p>
          <PinForm onDone={() => finish(true)}>
            <button type="button" className="secondary-button" onClick={() => finish(false)}>
              やめる
            </button>
          </PinForm>
        </AdminDialog>
      )}
    </PinContext.Provider>
  );
}

// ---- 未保存の知らせ ----

/**
 * 未保存の変更があるまま離れようとしたら知らせる。1 画面に 1 つだけ使う（useBlocker は同時に 1 つしか働かない）。
 * release は、保存した直後の移動の前に呼ぶ
 */
export function useUnsavedGuard(dirty: boolean): { dialog: ReactNode; release: () => void } {
  const released = useRef(false);
  const blocker = useBlocker(() => dirty && !released.current);
  useEffect(() => {
    if (!dirty) {
      released.current = false;
      return;
    }
    const onUnload = (e: BeforeUnloadEvent) => {
      if (!released.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);
  const dialog = blocker.state === "blocked" && (
    <AdminDialog title="変更を保存していません" onCancel={() => blocker.reset()}>
      <p>このまま移動すると、入力した内容は消えます。</p>
      <div className="dialog-actions">
        <button type="button" className="link-button" onClick={() => blocker.reset()}>
          入力に戻る
        </button>
        <button type="button" className="secondary-button" onClick={() => blocker.proceed()}>
          保存せずに移動
        </button>
      </div>
    </AdminDialog>
  );
  return {
    dialog,
    release: () => {
      released.current = true;
    },
  };
}

// ---- 保存 ----

export type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "unchanged" }
  | { kind: "conflict" }
  | { kind: "error"; message: string };

/**
 * 保存の成功・失敗・競合を必ず画面に出す。PIN の期限切れは入れ直してもらい、同じ操作を 1 回だけやり直す。
 * 保存のあとの移動・再読み込みも action に入れて待つ。busy の間は送信ボタンを押せないようにする
 * （二重の追加と、古い版のままの送信を防ぐ）
 */
export function useSave() {
  const [status, setStatus] = useState<SaveStatus>({ kind: "idle" });
  const askPin = useContext(PinContext);
  const revalidator = useRevalidator();
  const screen = useScreen();
  // 操作を始めた画面にまだいるかを、待ったあとで確かめるため。画面を離れたら null
  const current = useRef<string | null>(screen);
  useEffect(() => {
    current.current = screen;
    return () => {
      current.current = null;
    };
  }, [screen]);

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    const left = () => current.current !== screen;
    setStatus({ kind: "saving" });
    try {
      try {
        await action();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) throw err;
        const ok = !left() && (await askPin());
        if (left()) {
          setStatus({ kind: "idle" });
          return false;
        }
        if (!ok) {
          setStatus({ kind: "error", message: "保存していません" });
          return false;
        }
        await action();
      }
      setStatus({ kind: "saved" });
      return true;
    } catch (err) {
      setStatus(failure(err));
      return false;
    }
  }
  return {
    status,
    busy: status.kind === "saving" || revalidator.state !== "idle",
    run,
    unchanged: () => setStatus({ kind: "unchanged" }),
    reset: () => setStatus({ kind: "idle" }),
  };
}

function failure(err: unknown): SaveStatus {
  if (err instanceof ApiError) {
    if (err.isConflict) return { kind: "conflict" };
    // 足りないものの名前を入れた文は、サーバーが返す
    if (err.status === 422 && err.body) return { kind: "error", message: err.body.error };
    if (err.status === 401) return { kind: "error", message: "保存していません。PIN を入れ直してください" };
    if (err.status === 400) return { kind: "error", message: "入力内容を確認してください（矛盾する値や形式の誤りがあります）" };
  }
  return { kind: "error", message: "保存できませんでした。通信状態を確認してください" };
}

export function SaveMessage({
  status,
  onReload,
  conflict = {
    text: "他の端末で先に変更されたため、保存しませんでした。最新の内容を読み込んでから、もう一度編集してください。",
    button: "最新を読み込む（入力中の変更は破棄）",
  },
}: {
  status: SaveStatus;
  onReload: () => void;
  conflict?: { text: string; button: string };
}) {
  // 読み上げられるように、role="status" の要素は常に置いて中身だけを替える
  return (
    <>
      <div className="save-live" role="status">
        {status.kind === "saving" && <p className="save-status">保存しています…</p>}
        {status.kind === "saved" && <p className="save-status is-ok">保存しました</p>}
        {status.kind === "unchanged" && <p className="save-status">変更はありません</p>}
      </div>
      {status.kind === "conflict" && (
        <div className="save-status is-error" role="alert">
          <p>{conflict.text}</p>
          <button type="button" className="secondary-button" onClick={onReload}>
            {conflict.button}
          </button>
        </div>
      )}
      {status.kind === "error" && (
        <p className="save-status is-error" role="alert">
          {status.message}
        </p>
      )}
    </>
  );
}

/** 空欄は null（未入力）。0 と未入力を混同しない */
export function numberOrNull(v: string): number | null {
  if (v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function numberField(v: number | null | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}
