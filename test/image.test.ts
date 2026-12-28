import { describe, expect, it } from "vitest";
import { readImageSize } from "../src/domain/image";
import { testPng } from "./helpers";

const text = (s: string) => [...s].map((c) => c.charCodeAt(0));
/** WebP の入れ物。中身はチャンク名・長さ（使わない）・データ */
const webp = (chunk: string, data: number[]) =>
  Uint8Array.from([...text("RIFF"), 0, 0, 0, 0, ...text("WEBP"), ...text(chunk), 0, 0, 0, 0, ...data]);
const sof = (marker: number, width: number, height: number) => [
  0xff, marker, 0, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0,
];

describe("画像の縦横", () => {
  it("PNG", () => {
    expect(readImageSize(testPng(1280, 720))).toEqual({ width: 1280, height: 720 });
  });

  it("JPEG（ベースライン・プログレッシブ）。EXIF 内の縮小画像や DHT は読み飛ばす", () => {
    const thumbnail = [0xff, 0xd8, ...sof(0xc0, 160, 120)];
    const app1 = [0xff, 0xe1, 0, thumbnail.length + 2, ...thumbnail];
    const dht = [0xff, 0xc4, 0, 4, 0, 0];
    for (const marker of [0xc0, 0xc2]) {
      const jpeg = Uint8Array.from([0xff, 0xd8, ...app1, ...dht, 0xff, ...sof(marker, 1280, 853)]);
      expect(readImageSize(jpeg)).toEqual({ width: 1280, height: 853 });
    }
  });

  it("WebP（VP8・VP8L・VP8X）", () => {
    // 1280x853。VP8 の上位 2bit は拡大率なので縦横に含めない
    expect(readImageSize(webp("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 0x00, 0x45, 0x55, 0x03]))).toEqual({ width: 1280, height: 853 });
    const bits = 1279 | (852 << 14);
    expect(readImageSize(webp("VP8L", [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff]))).toEqual({
      width: 1280,
      height: 853,
    });
    // 24bit（70000x853）
    expect(readImageSize(webp("VP8X", [0, 0, 0, 0, 0x6f, 0x11, 0x01, 0x54, 0x03, 0x00]))).toEqual({ width: 70000, height: 853 });
  });

  it("切れている・壊れている・画像でないものは null", () => {
    for (const bytes of [
      testPng().slice(0, 20),
      testPng(0, 480),
      Uint8Array.from([0xff, 0xd8, 0xff]),
      Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2]),
      Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
      webp("VP8 ", [0, 0, 0, 0, 0, 0, 0, 5, 0, 5]),
      webp("VP8L", [0x2f]),
      webp("ALPH", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      new TextEncoder().encode("<svg/>"),
    ]) {
      expect(readImageSize(bytes)).toBeNull();
    }
  });
});
