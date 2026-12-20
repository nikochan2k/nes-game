import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { katakanaToHiragana, stationToHiragana, stripTrailingEki } from "./kana";
import { hiraganaToTiles } from "./fonttiles";
import { answer, decodeRequest } from "./mapserver";
import { OsmSource } from "./osmsource";
import { T_GRASS } from "./terrain";
import { createDb, writeStations } from "./worlddb";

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

test("OsmSource stationName returns nearest station within 64 cells", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-station-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    writeStations(db, [
      { x: 1000, y: 1000, name: "とうきょう" },
      { x: 1040, y: 1000, name: "しんじゅく" },
    ]);
    db.close();
    const src = new OsmSource(dbPath);
    expect(src.stationName(18, 1000, 1000)).toBe("とうきょう");
    expect(src.stationName(18, 1015, 1000)).toBe("とうきょう");
    expect(src.stationName(18, 1030, 1000)).toBe("しんじゅく");
    expect(src.stationName(18, 1070, 1000)).toBe("しんじゅく");
    expect(src.stationName(18, 1200, 1000)).toBeNull();
    // z=17 (scale=2) でも最低 ±64 マスを探索する
    expect(src.stationName(17, 500, 500)).toBe("とうきょう");
    expect(src.stationName(17, 535, 500)).toBe("しんじゅく");
    expect(src.stationName(17, 600, 500)).toBeNull();
    // z=11 (scale=128) 以下は 1 マス内だけ探索する
    expect(src.stationName(11, 7, 7)).toBe("とうきょう");
    expect(src.stationName(11, 8, 7)).toBe("しんじゅく");
    expect(src.stationName(11, 9, 7)).toBeNull();
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
