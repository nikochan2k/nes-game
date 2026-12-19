import { expect, test } from "bun:test";
import { katakanaToHiragana, stationToHiragana, stripTrailingEki } from "./kana";
import { hiraganaToTiles } from "./fonttiles";
import { answer, decodeRequest } from "./mapserver";
import { T_GRASS } from "./terrain";

test("katakanaToHiragana", () => {
  expect(katakanaToHiragana("トウキョウ")).toBe("とうきょう");
  expect(katakanaToHiragana("センター")).toBe("せんたー");
});

test("stripTrailingEki", () => {
  expect(stripTrailingEki("とうきょうえき")).toBe("とうきょう");
  expect(stripTrailingEki("とうきょう駅")).toBe("とうきょう");
  expect(stripTrailingEki("えき")).toBe("えき");
});

test("stationToHiragana prefers name:ja-Hira and drops missing chars", () => {
  expect(stationToHiragana("東京", "とうきょうえき")).toBe("とうきょう");
  expect(stationToHiragana("JR東京駅", "JRとうきょう")).toBe("とうきょう");
});

test("stationToHiragana uses lindera with trailing 駅", () => {
  expect(stationToHiragana("東京")).toBe("とうきょう");
  expect(stationToHiragana("上星川")).toBe("かみほしかわ");
  expect(stationToHiragana("渋谷駅")).toBe("しぶや");
});

test("mapserver station request returns font tile ids padded with 0", () => {
  const req = new Uint8Array([18 | 0x80, 0, 0, 1, 0, 0, 2, 0x34, 8]);
  const d = decodeRequest(req);
  expect(d.isStation).toBe(true);
  expect(d.z).toBe(18);
  expect(d.n).toBe(8);
  const src = {
    cell: () => T_GRASS,
    stationName: () => "えき",
  };
  const res = answer(src, req);
  expect(res.length).toBe(8);
  const expected = hiraganaToTiles("えき", 8);
  expect(Array.from(res.slice(0, expected.length))).toEqual(Array.from(expected));
  expect(Array.from(res.slice(expected.length))).toEqual([0, 0, 0, 0, 0, 0]);
});
