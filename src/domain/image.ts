/** 保存できる画像形式（media.content_type の制約と同じ） */
export const IMAGE_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageContentType = (typeof IMAGE_CONTENT_TYPES)[number];

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function ascii(b: Uint8Array, from: number, to: number) {
  return String.fromCharCode(...b.slice(from, to));
}

const SIGNATURES: { type: ImageContentType; test: (b: Uint8Array) => boolean }[] = [
  { type: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: "image/png", test: (b) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v) },
  { type: "image/webp", test: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" },
];

/** 実際のファイル内容から形式を判定する（申告された Content-Type は信用しない） */
export function sniffImageType(bytes: Uint8Array): ImageContentType | null {
  return SIGNATURES.find((s) => s.test(bytes))?.type ?? null;
}

/** 取り込む写真の長い辺の下限（px）。これより小さい画像は一覧で粗く見える */
export const MIN_PHOTO_LONG_SIDE = 640;

export interface ImageSize {
  width: number;
  height: number;
}

/** ヘッダーから画像の縦横を読む。途中で切れている・想定外の構造なら null */
export function readImageSize(bytes: Uint8Array): ImageSize | null {
  const type = sniffImageType(bytes);
  if (!type) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size: ImageSize | null;
  try {
    size = type === "image/jpeg" ? jpegSize(view) : type === "image/png" ? pngSize(bytes, view) : webpSize(bytes, view);
  } catch (err) {
    // 範囲外の読み取り（ファイルが途中で切れている）
    if (err instanceof RangeError) return null;
    throw err;
  }
  return size && size.width > 0 && size.height > 0 ? size : null;
}

function pngSize(b: Uint8Array, view: DataView): ImageSize | null {
  if (ascii(b, 12, 16) !== "IHDR") return null;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** SOF（フレームの開始）まで区切りをたどる。EXIF 内の縮小画像は区切りごと読み飛ばす */
function jpegSize(view: DataView): ImageSize | null {
  let pos = 2;
  for (;;) {
    if (view.getUint8(pos) !== 0xff) return null;
    // 区切りの前の 0xff は詰め物
    while (view.getUint8(pos) === 0xff) pos++;
    const marker = view.getUint8(pos++);
    // 長さを持たない区切り（TEM・RST）
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // SOF より先に画像データや終端に達した
    if (marker === 0xd9 || marker === 0xda) return null;
    // SOF0〜15。DHT（c4）・JPG（c8）・DAC（cc）は別の区切り
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: view.getUint16(pos + 3), width: view.getUint16(pos + 5) };
    }
    const length = view.getUint16(pos);
    if (length < 2) return null;
    pos += length;
  }
}

function webpSize(b: Uint8Array, view: DataView): ImageSize | null {
  switch (ascii(b, 12, 16)) {
    case "VP8 ":
      // キーフレームの開始コードの後に 14bit ずつ（上位 2bit は拡大率）
      if (view.getUint8(23) !== 0x9d || view.getUint8(24) !== 0x01 || view.getUint8(25) !== 0x2a) return null;
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    case "VP8L": {
      if (view.getUint8(20) !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case "VP8X": {
      const uint24 = (at: number) => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);
      return { width: uint24(24) + 1, height: uint24(27) + 1 };
    }
    default:
      return null;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // 型定義の差（DOM と Workers）を避けるため、ArrayBuffer を持つコピーを渡す
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
