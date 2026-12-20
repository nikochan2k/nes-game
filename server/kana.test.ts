import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { airportToHiragana, highwayPoiToHiragana, katakanaToHiragana, stationToHiragana, stripTrailingEki } from "./kana";
import { hiraganaToTiles } from "./fonttiles";
import { answer, decodeRequest } from "./mapserver";
import { OsmSource } from "./osmsource";
import { T_AIRPORT, T_GRASS, T_IC, T_PASA, T_SHINKANSEN, T_STATION } from "./terrain";
import { CELLS, classId, createDb, writeAirports, writeBlock, writeHighwayPois, writeStations } from "./worlddb";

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

test("OsmSource filters stations by route count and shinkansen per zoom", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-station-zoom-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    const grass = classId("natural", "grass");
    const stClass = classId("railway", "station");
    const apClass = classId("aeroway", "terminal");
    const cells = new Uint8Array(CELLS * 4);
    for (let i = 0; i < CELLS; i++) cells[i * 4] = grass;
    // block (0, 0) に 5 駅 + 空港 1 つを置く
    const setArea = (x: number, y: number, id: number) => {
      cells[(y * 256 + x) * 4] = id;
    };
    setArea(10, 10, stClass);  // routes=1
    setArea(20, 20, stClass);  // routes=5
    setArea(30, 30, stClass);  // routes=10
    setArea(40, 40, stClass);  // routes=15
    setArea(50, 50, stClass);  // routes=1, shinkansen=1
    setArea(60, 60, apClass);  // airport
    writeBlock(db, 0, 0, cells);
    writeStations(db, [
      { x: 10, y: 10, name: "ろーかる", routes: 1, shinkansen: 0 },
      { x: 20, y: 20, name: "ちゅうきぼ", routes: 5, shinkansen: 0 },
      { x: 30, y: 30, name: "のりかえ", routes: 10, shinkansen: 0 },
      { x: 40, y: 40, name: "たーみなる", routes: 15, shinkansen: 0 },
      { x: 50, y: 50, name: "しんかんせん", routes: 1, shinkansen: 1 },
    ]);
    db.close();

    const src = new OsmSource(dbPath);
    // z15 (s=8): 全駅表示
    expect(src.cell(15, 1, 1)).toBe(T_STATION); // (8..15) -> ろーかる
    expect(src.cell(15, 2, 2)).toBe(T_STATION); // (16..23) -> ちゅうきぼ
    // z14 (s=16): routes>=5 or shinkansen
    expect(src.cell(14, 0, 0)).toBe(T_GRASS);   // (0..15) -> ろーかる除外
    expect(src.cell(14, 1, 1)).toBe(T_STATION); // (16..31) -> ちゅうきぼ/のりかえ
    // z11 (s=128): shinkansen のみ (0..127 に全部入るので新幹線があるから駅)
    expect(src.cell(11, 0, 0)).toBe(T_AIRPORT); // 空港も入っているので空港優先
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OsmSource z11 shows only shinkansen station and hides non-shinkansen", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-station-z11-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    const grass = classId("natural", "grass");
    const stClass = classId("railway", "station");
    const cells = new Uint8Array(CELLS * 4);
    for (let i = 0; i < CELLS; i++) cells[i * 4] = grass;
    // 左上 (0..127, 0..127): 大ターミナル(routes=20)のみ
    cells[(10 * 256 + 10) * 4] = stClass;
    // 右上 (128..255, 0..127): 新幹線(routes=1, shinkansen=1)
    cells[(10 * 256 + 140) * 4] = stClass;
    writeBlock(db, 0, 0, cells);
    writeStations(db, [
      { x: 10, y: 10, name: "たーみなる", routes: 20, shinkansen: 0 },
      { x: 140, y: 10, name: "しんかんせん", routes: 1, shinkansen: 1 },
    ]);
    db.close();

    const src = new OsmSource(dbPath);
    // z12 (s=64): 左上(0,0)は routes=20>=15 で表示、右上(2,0)は新幹線で表示
    expect(src.cell(12, 0, 0)).toBe(T_STATION);
    expect(src.cell(12, 2, 0)).toBe(T_SHINKANSEN);
    // z11 (s=128): 左上(0,0)は非新幹線なので非表示、右上(1,0)は新幹線で表示
    expect(src.cell(11, 0, 0)).toBe(T_GRASS);
    expect(src.cell(11, 1, 0)).toBe(T_SHINKANSEN);
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OsmSource shows PA/SA at z12+ and IC at z14+ with PA/SA priority", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-hwy-poi-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    const grass = classId("natural", "grass");
    const cells = new Uint8Array(CELLS * 4);
    for (let i = 0; i < CELLS; i++) cells[i * 4] = grass;
    writeBlock(db, 0, 0, cells);
    writeHighwayPois(db, [
      { x: 10, y: 10, kind: 1, name: "テストPA" },
      { x: 14, y: 10, kind: 2, name: "テストIC" },
      { x: 140, y: 10, kind: 2, name: "単独IC" },
    ]);
    db.close();

    const src = new OsmSource(dbPath);
    // z18: PA/SA と IC それぞれ個別マス
    expect(src.cell(18, 10, 10)).toBe(T_PASA);
    expect(src.cell(18, 14, 10)).toBe(T_IC);
    expect(src.cell(18, 140, 10)).toBe(T_IC);
    // z14 (s=16): (0,0)は PA/SA と IC 同居 → PA/SA 優先、(8,0)は単独IC
    expect(src.cell(14, 0, 0)).toBe(T_PASA);
    expect(src.cell(14, 8, 0)).toBe(T_IC);
    // z13 (s=32): PA/SA のみ表示、単独IC は非表示
    expect(src.cell(13, 0, 0)).toBe(T_PASA);
    expect(src.cell(13, 4, 0)).toBe(T_GRASS);
    // z11 (s=128): 両方非表示
    expect(src.cell(11, 0, 0)).toBe(T_GRASS);
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("highwayPoiToHiragana converts PA/SA/IC names to place-name hiragana only", () => {
  expect(highwayPoiToHiragana("蓮田SA (下り)")).toBe("はすだ");
  expect(highwayPoiToHiragana("海ほたるPA")).toBe("うみほたる");
  expect(highwayPoiToHiragana("千葉北IC")).toBe("ちばきた");
  expect(highwayPoiToHiragana("三芳PA(下り),スマートIC")).toBe("みよし");
  expect(highwayPoiToHiragana("駒寄ＰＡ（上り）、スマートＩＣ")).toBe("こまやどりき");
  expect(highwayPoiToHiragana("駒寄ＰＡ（上り）", "こまよりぱーきんぐえりあ")).toBe("こまより");
  expect(highwayPoiToHiragana("蓮田SA", "はすださーびすえりあ (くだり)")).toBe("はすだ");
});

test("OsmSource stationName returns highway POI name on PA/SA and IC tiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-hwy-name-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    const grass = classId("natural", "grass");
    const cells = new Uint8Array(CELLS * 4);
    for (let i = 0; i < CELLS; i++) cells[i * 4] = grass;
    writeBlock(db, 0, 0, cells);
    writeStations(db, [{ x: 12, y: 10, name: "ちかくのえき", routes: 1, shinkansen: 0 }]);
    writeHighwayPois(db, [
      { x: 10, y: 10, kind: 1, name: "はすだ" },
      { x: 140, y: 10, kind: 2, name: "ちばきた" },
    ]);
    db.close();

    const src = new OsmSource(dbPath);
    expect(src.cell(18, 10, 10)).toBe(T_PASA);
    expect(src.stationName(18, 10, 10)).toBe("はすだ");
    expect(src.cell(14, 0, 0)).toBe(T_PASA);
    expect(src.stationName(14, 0, 0)).toBe("はすだ");
    expect(src.cell(14, 8, 0)).toBe(T_IC);
    expect(src.stationName(14, 8, 0)).toBe("ちばきた");
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("airportToHiragana prefers name:ja-Hira and handles semicolon", () => {
  expect(airportToHiragana("東京国際空港", "とうきょうこくさいくうこう")).toBe("とうきょうこくさいくうこう");
  expect(airportToHiragana("成田国際空港")).toBe("なりたこくさいくうこう");
  expect(airportToHiragana("陸上自衛隊北宇都宮駐屯地;陸上自衛隊宇都宮飛行場")).toBe("りくじょうじえいたいきたうつのみやちゅうとんち");
});

test("OsmSource stationName returns airport name on airport tiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "nes-airport-name-"));
  const dbPath = join(dir, "test.sqlite");
  try {
    const db = createDb(dbPath);
    const grass = classId("natural", "grass");
    const terminal = classId("aeroway", "terminal");
    const cells = new Uint8Array(CELLS * 4);
    for (let i = 0; i < CELLS; i++) cells[i * 4] = grass;
    cells[(10 * 256 + 10) * 4] = terminal;
    writeBlock(db, 0, 0, cells);
    writeStations(db, [{ x: 10, y: 10, name: "はねだくうこうえき", routes: 1, shinkansen: 0 }]);
    writeAirports(db, [{ x: 200, y: 200, name: "とうきょうこくさいくうこう" }]);
    db.close();

    const src = new OsmSource(dbPath);
    expect(src.cell(18, 10, 10)).toBe(T_AIRPORT);
    expect(src.stationName(18, 10, 10)).toBe("とうきょうこくさいくうこう");
    src.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
