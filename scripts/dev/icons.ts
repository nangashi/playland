/**
 * PWA のアイコンを原画（SVG）から書き出し、マニフェストにも埋め込む。
 *
 *   pnpm icons
 *
 * 原画は icon.svg（顔あり）と icon-small.svg（ブラウザのタブ用、顔なし）。出力先は public/icons/v2。
 * - icon-*.png・favicon-48.png：角を丸める（角は透過）
 * - maskable-*.png：全面を塗る（Android が丸や角丸に切り抜く）
 * - apple-touch-icon.png：全面を塗る（iOS が角を丸める。透過は黒くなるため使わない）
 *
 * マニフェストの icons は data: URI にする。Android の Chrome はアイコンをログイン情報なしで取りに行くため、
 * Cloudflare Access の内側にある別ファイルは読めない恐れがある。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Resvg } from "@resvg/resvg-js";

const PUBLIC_DIR = join(import.meta.dirname, "../../public");
const OUT_DIR = join(PUBLIC_DIR, "icons/v2");
const MANIFEST = join(PUBLIC_DIR, "manifest.webmanifest");
/** 原画の一辺（viewBox） */
const VIEW_SIZE = 512;
/** 角の丸み（一辺に対する比） */
const CORNER_RADIUS = 0.22;

interface Variant {
  file: string;
  source: "icon.svg" | "icon-small.svg";
  size: number;
  rounded: boolean;
  /** マニフェストに載せるときの用途 */
  purpose?: "any" | "maskable";
}

const variants: Variant[] = [
  { file: "icon-192.png", source: "icon.svg", size: 192, rounded: true, purpose: "any" },
  { file: "icon-512.png", source: "icon.svg", size: 512, rounded: true, purpose: "any" },
  { file: "maskable-192.png", source: "icon.svg", size: 192, rounded: false, purpose: "maskable" },
  { file: "maskable-512.png", source: "icon.svg", size: 512, rounded: false, purpose: "maskable" },
  { file: "apple-touch-icon.png", source: "icon.svg", size: 180, rounded: false },
  { file: "favicon-48.png", source: "icon-small.svg", size: 48, rounded: true },
];

/** 原画の中身全体を、角丸の四角で切り抜く */
function roundCorners(svg: string): string {
  const clip = `<clipPath id="corners"><rect width="${VIEW_SIZE}" height="${VIEW_SIZE}" rx="${VIEW_SIZE * CORNER_RADIUS}"/></clipPath>`;
  return svg
    .replace(/<svg\b[^>]*>/, (open) => `${open}${clip}<g clip-path="url(#corners)">`)
    .replace("</svg>", "</g></svg>");
}

const manifestIcons = [];
await mkdir(OUT_DIR, { recursive: true });
for (const v of variants) {
  const svg = await readFile(join(import.meta.dirname, v.source), "utf8");
  const png = new Resvg(v.rounded ? roundCorners(svg) : svg, { fitTo: { mode: "width", value: v.size } }).render().asPng();
  await writeFile(join(OUT_DIR, v.file), png);
  console.log(`public/icons/v2/${v.file}`);
  if (v.purpose) {
    manifestIcons.push({
      src: `data:image/png;base64,${png.toString("base64")}`,
      sizes: `${v.size}x${v.size}`,
      type: "image/png",
      purpose: v.purpose,
    });
  }
}

const manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
await writeFile(MANIFEST, `${JSON.stringify({ ...manifest, icons: manifestIcons }, null, 2)}\n`);
console.log("public/manifest.webmanifest");
