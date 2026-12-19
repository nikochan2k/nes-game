/**
 * ひらがな文字列と gfx/tiles.chr のフォントタイル ID 列の対応 (依存なし)。
 * 実行時サーバー (mapserver.ts) とビルダー (kana.ts) の両方から使える。
 */
import { FONT_BASE, FONT_TILES } from "../gfx/font_jp";

export const FONT_TILE_MAP = new Map<string, number>();
export const FONT_CHARS = new Set<string>();

FONT_TILES.forEach((t, i) => {
  if (t.ch !== null && t.ch !== " " && t.ch !== "▶") {
    FONT_CHARS.add(t.ch);
    FONT_TILE_MAP.set(t.ch, FONT_BASE + i);
  }
});

/** フォントに含まれる文字だけ残す。 */
export function filterFontChars(s: string): string {
  let out = "";
  for (const ch of s) {
    if (FONT_CHARS.has(ch)) {
      out += ch;
    }
  }
  return out;
}

/** ひらがな文字列をフォントタイル ID 列に変換する。 */
export function hiraganaToTiles(s: string, maxLen = 16): Uint8Array {
  const out: number[] = [];
  for (const ch of s) {
    const id = FONT_TILE_MAP.get(ch);
    if (id !== undefined) {
      out.push(id);
      if (out.length >= maxLen) {
        break;
      }
    }
  }
  return Uint8Array.from(out);
}
