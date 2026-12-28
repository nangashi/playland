import { useNavigate, useSearchParams } from "react-router";
import { PinForm } from "./common";

export function AdminLoginPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = params.get("next");
  // 同一サイト内のパスだけに戻す
  const target = next && next.startsWith("/admin") ? next : "/admin";

  return (
    <main className="page admin">
      <h1 className="page-title">管理画面</h1>
      <p className="hint">編集には PIN が必要です。</p>
      <PinForm onDone={() => navigate(target, { replace: true })} />
    </main>
  );
}
