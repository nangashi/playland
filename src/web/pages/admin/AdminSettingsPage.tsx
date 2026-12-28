import { lazy, Suspense, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { useLoaderData, useRevalidator, type LoaderFunctionArgs } from "react-router";
import { originInputError, type SettingsPatchInput } from "../../../domain/admin";
import type { AdminSettingsResponse } from "../../../domain/api";
import { fetchAdminSettings, patchSettings } from "../../api";
import { AdminFrame, numberField, numberOrNull, requireParentSession, SaveMessage, useSave, useUnsavedGuard } from "./common";

const PinPicker = lazy(() => import("../../map/PinPicker"));

export async function adminSettingsLoader(args: LoaderFunctionArgs) {
  await requireParentSession(args);
  return fetchAdminSettings(args.request.signal);
}

export function AdminSettingsPage() {
  const data = useLoaderData<typeof adminSettingsLoader>();
  const revalidator = useRevalidator();
  const save = useSave();
  return (
    <AdminFrame title="設定">
      <SettingsForm key={data.version} data={data} save={save} reload={revalidator.revalidate} />
    </AdminFrame>
  );
}

function SettingsForm({
  data,
  save,
  reload,
}: {
  data: AdminSettingsResponse;
  save: ReturnType<typeof useSave>;
  reload: () => Promise<void>;
}) {
  const [label, setLabel] = useState(data.origin_label);
  const [lat, setLat] = useState(numberField(data.origin_latitude));
  const [lng, setLng] = useState(numberField(data.origin_longitude));
  const [bike, setBike] = useState(String(data.bicycle_max_minutes));
  const [bump, setBump] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // 保存しようとするまでは、入力の途中の誤りを出さない
  const [checked, setChecked] = useState(false);
  const latRef = useRef<HTMLInputElement>(null);
  const lngRef = useRef<HTMLInputElement>(null);
  // 直し始めたら、次に保存を押すまで誤りを出さない
  const edit = (set: (value: string) => void) => (e: ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setChecked(false);
  };
  const { status, busy, run } = save;

  function buildPatch(): SettingsPatchInput {
    const patch: SettingsPatchInput = { version: data.version };
    if (label !== data.origin_label) patch.origin_label = label;
    const latitude = numberOrNull(lat);
    const longitude = numberOrNull(lng);
    if (latitude !== data.origin_latitude || longitude !== data.origin_longitude) {
      patch.origin_latitude = latitude;
      patch.origin_longitude = longitude;
    }
    const minutes = numberOrNull(bike);
    if (minutes !== null && minutes !== data.bicycle_max_minutes) patch.bicycle_max_minutes = minutes;
    if (bump) patch.bump_origin_version = true;
    return patch;
  }
  const changed = Object.keys(buildPatch()).length > 1;
  const originError =
    lat === numberField(data.origin_latitude) && lng === numberField(data.origin_longitude)
      ? null
      : originInputError(lat, lng, data.origin_latitude !== null);
  const shownError = checked ? originError : null;
  const guard = useUnsavedGuard(changed || originError !== null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (originError) {
      // 畳んだままだと誤りに気づけないので、開いてから入力欄に移る
      save.reset();
      flushSync(() => {
        setChecked(true);
        setDetailsOpen(true);
      });
      (originError.field === "latitude" ? latRef : lngRef).current?.focus();
      return;
    }
    if (!changed) return save.unchanged();
    await run(async () => {
      await patchSettings(buildPatch());
      guard.release();
      await reload();
    });
  }

  return (
    <form className="form" onSubmit={submit}>
      <fieldset>
        <legend>出発地</legend>
        <label>
          呼び名
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={50} required />
        </label>
        <Suspense fallback={<div className="map map-small map-loading">地図を読み込んでいます…</div>}>
          <PinPicker
            latitude={numberOrNull(lat)}
            longitude={numberOrNull(lng)}
            fallbackCenter={null}
            onChange={(la, lo) => {
              setLat(String(la));
              setLng(String(lo));
            }}
          />
        </Suspense>
        <p className="hint">出発地を変えると、前の出発地で調べた所要時間は使われなくなります。</p>
        <details className="admin-details" open={detailsOpen} onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
          <summary>詳しい設定</summary>
          <div className="inline-fields">
            <label>
              緯度
              <input
                ref={latRef}
                inputMode="decimal"
                value={lat}
                onChange={edit(setLat)}
                aria-invalid={shownError?.field === "latitude"}
                aria-describedby={shownError?.field === "latitude" ? "origin-error" : undefined}
              />
            </label>
            <label>
              経度
              <input
                ref={lngRef}
                inputMode="decimal"
                value={lng}
                onChange={edit(setLng)}
                aria-invalid={shownError?.field === "longitude"}
                aria-describedby={shownError?.field === "longitude" ? "origin-error" : undefined}
              />
            </label>
          </div>
          {shownError && (
            <p id="origin-error" className="save-status is-error" role="alert">
              保存していません。{shownError.message}
            </p>
          )}
          <label className="check">
            <input type="checkbox" checked={bump} onChange={(e) => setBump(e.target.checked)} />
            位置は変えずに、出発地の前提を変える（今の所要時間を使わない）
          </label>
        </details>
      </fieldset>
      <fieldset>
        <legend>自転車</legend>
        <label>
          片道の上限（分）
          <input type="number" min={1} max={180} value={bike} onChange={(e) => setBike(e.target.value)} required />
        </label>
        <p className="hint">これより長くかかる場所では、ふつうは自転車を出しません。</p>
      </fieldset>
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
      {guard.dialog}
    </form>
  );
}
