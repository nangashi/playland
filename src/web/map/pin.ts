/** ピンの見た目の大きさ（px）。選択中は少し大きくする（styles.css の .venue-pin と合わせる） */
export const PIN_SIZE = { width: 30, height: 38 } as const;
export const SELECTED_PIN_SIZE = { width: 36, height: 46 } as const;
/** ピンの押せる範囲（px）。styles.css の .venue-marker と合わせる */
export const PIN_HIT_SIZE = { width: 40, height: 46 } as const;

const PIN_SVG = `<svg viewBox="0 0 30 38" aria-hidden="true" focusable="false">
<path d="M15 36.5C15 36.5 28 23.5 28 14.5A13 13 0 1 0 2 14.5C2 23.5 15 36.5 15 36.5Z" fill="currentColor" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
<circle cx="15" cy="14.5" r="5" fill="#fff"/>
</svg>`;

/** しずく形のピン。先端が要素の下端の中央に来る */
export function createPin(): HTMLSpanElement {
  const pin = document.createElement("span");
  pin.className = "venue-pin";
  // 固定の文字列だけを入れる（場所名などは必ず textContent で入れる）
  pin.innerHTML = PIN_SVG;
  return pin;
}

function textSpan(className: string, text: string): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = text;
  return span;
}

export interface VenueMarker {
  element: HTMLButtonElement;
  label: HTMLSpanElement;
}

/** 場所のピン（複数件の数字・保存の★・名前つき） */
export function createVenueMarker(name: string, count: number, saved: boolean): VenueMarker {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "venue-marker";
  element.title = name;
  element.setAttribute("aria-label", name);
  const label = textSpan("venue-label", name);
  element.append(createPin());
  if (count > 1) element.append(textSpan("venue-count", String(count)));
  if (saved) element.append(textSpan("venue-star", "★"));
  element.append(label);
  return { element, label };
}

/** 近い会場のまとまり */
export function createClusterMarker(count: number): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "cluster-marker";
  element.title = `${count} か所`;
  element.setAttribute("aria-label", `${count} か所`);
  element.textContent = String(count);
  return element;
}
