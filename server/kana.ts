/**
 * 駅名のひらがな化 (ビルダー専用)。
 * - name:ja-Hira があれば優先して使う
 * - なければ lindera-wasm-nodejs-ipadic に末尾「駅」を付けて渡し、読みを取得してカタカナ→ひらがな化
 * - 末尾の「えき」は落とし、gfx/font_jp.ts にない文字も落とす
 */
import { TokenizerBuilder } from "lindera-wasm-nodejs-ipadic";
import { filterFontChars } from "./fonttiles";

export { filterFontChars, FONT_TILE_MAP, hiraganaToTiles } from "./fonttiles";

let tokenizer: ReturnType<TokenizerBuilder["build"]> | null = null;

function getTokenizer() {
  if (!tokenizer) {
    const builder = new TokenizerBuilder();
    builder.setDictionary("embedded://ipadic");
    tokenizer = builder.build();
  }
  return tokenizer;
}

/** カタカナ (ァ..ヶ) をひらがなに変換する。長音「ー」やその他はそのまま。 */
export function katakanaToHiragana(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x30a1 && code <= 0x30f6) {
      out += String.fromCodePoint(code - 0x60);
    } else {
      out += ch;
    }
  }
  return out;
}

/** 末尾の「駅」「えき」を落とす (全体が「えき」だけになる場合は残す)。 */
export function stripTrailingEki(s: string): string {
  const trimmed = s.trim();
  if (trimmed.length > 1 && trimmed.endsWith("駅")) {
    return trimmed.slice(0, -1);
  }
  if (trimmed.length > 2 && trimmed.endsWith("えき")) {
    return trimmed.slice(0, -2);
  }
  return trimmed;
}

/** 駅名をひらがな (フォント収録文字のみ、末尾「えき」なし) に変換する。 */
export function stationToHiragana(name?: string, nameJaHira?: string): string {
  if (nameJaHira) {
    const hira = filterFontChars(stripTrailingEki(katakanaToHiragana(nameJaHira)));
    if (hira.length > 0) {
      return hira;
    }
  }
  if (!name) {
    return "";
  }
  const base = name.trim();
  if (!base) {
    return "";
  }
  const input = base.endsWith("駅") ? base : `${base}駅`;
  const tokens = getTokenizer().tokenize(input) as Array<{ surface: string; reading?: string }>;
  const reading = tokens.map((t) => (t.reading && t.reading !== "*" ? t.reading : t.surface)).join("");
  return filterFontChars(stripTrailingEki(katakanaToHiragana(reading)));
}
