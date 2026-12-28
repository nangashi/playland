import { Component, lazy, Suspense, type ComponentProps, type ReactNode } from "react";

// 地図のライブラリは地図を開いたときだけ読み込む
const LazyPinPicker = lazy(() => import("./PinPicker"));

/** 地図の読み込み・表示に失敗しても、編集画面のほかの項目は使えるようにする */
class PinPickerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("map failed", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <p className="notice">地図を表示できません。緯度・経度を数字で入力してください</p>;
  }
}

/** 管理画面で使う、位置を選ぶ地図（読み込み中と失敗時の表示つき） */
export function PinPicker(props: ComponentProps<typeof LazyPinPicker>) {
  return (
    <PinPickerBoundary>
      <Suspense fallback={<div className="map map-small map-loading">地図を読み込んでいます…</div>}>
        <LazyPinPicker {...props} />
      </Suspense>
    </PinPickerBoundary>
  );
}
