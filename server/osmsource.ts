/**
 * world.sqlite (worlddb.ts) から地形を動的に作る Source。
 * 判定規則は doc/map-spec.md の 7〜8 章。
 *
 *   z11〜18 : ブロックの data (z18 のマス) を集約
 *   z6〜10  : ブロックの代表値を集約 (z1〜5 は間引き)
 */
import { Database } from "bun:sqlite";
import { inflateSync } from "node:zlib";
import type { Source } from "./mapserver";
import * as T from "./terrain";
import {
  B3_CLIFF, B3_HWY, B3_RAIL_UNDER, RAIL_CLASS_MASK, RAIL_NO_E, RAIL_NO_S, B3_ROAD_UNDER, B3_SLOPE_SHIFT, CLASSES, SLOPE_MOUNTAIN, SLOPE_ROCK,
} from "./worlddb";

// ---- 種別の意味 ----
const K_OTHER = 0, K_BUILDING = 1, K_WATER = 2, K_WETLAND = 3, K_ROCK = 4, K_SCREE = 5, K_NATURAL = 6, K_STATION = 7, K_AIRPORT = 8, K_ASPHALT = 9;

const CAT_KIND: Record<string, number> = {
  building: K_BUILDING, water: K_WATER, wetland: K_WETLAND, rock: K_ROCK, scree: K_SCREE, station: K_STATION, airport: K_AIRPORT, asphalt: K_ASPHALT,
  grass: K_NATURAL, forest: K_NATURAL,
};
// 市街地は建物、農地は草と同じ地形にする (絵を増やさない)。雪 (glacier) は日本にほぼないので岩山にする
const CAT_TERRAIN: Record<string, number> = {
  grass: T.T_GRASS, forest: T.T_FOREST, urban: T.T_BUILDING, building: T.T_BUILDING, sand: T.T_SAND,
  snow: T.T_ROCK, farm: T.T_GRASS, water: T.T_WATER, wetland: T.T_WETLAND, rock: T.T_ROCK,
  scree: T.T_MOUNTAIN, station: T.T_STATION, airport: T.T_AIRPORT, asphalt: T.T_ASPHALT,
};


// ---- ズームごとのしきい値 (8.3 の表。rank は worlddb.ts の CLASSES) ----
const NONE = 1000;
/** [z の下限, 出す一般道路の rank の下限]。上から順に見て最初に当てはまるもの。 */
// 都心 (東京駅・渋谷・豊洲) で道路マスが画面の 20〜50% に収まるように、プラン 8.3 の初期値から 3 段上げた。
// z10 以下は一般道路を出さない (関東では trunk 以上が陸のブロックの約 6 割にあり、何を基準にしても全面が道路になる)
export const ROAD_MIN: [number, number][] = [[18, 1], [17, 60], [16, 60], [15, 70], [13, 80], [11, 90]];
/** 線路。 */
export const RAIL_MIN: [number, number][] = [[15, 1], [12, 70], [6, 90]];
/** ズームごとの駅表示しきい値。routes >= 下限、または shinkansen === 1 なら表示。 */
export const STATION_MIN: [number, { routes: number; shinkansen: boolean }][] = [
  [15, { routes: 0, shinkansen: true }],    // z15〜18: 全駅
  [14, { routes: 5, shinkansen: true }],    // z14: 主要駅 + 新幹線
  [13, { routes: 10, shinkansen: true }],   // z13: 大規模乗換駅 + 新幹線
  [12, { routes: 15, shinkansen: true }],   // z12: 大ターミナル + 新幹線
  [11, { routes: NONE, shinkansen: true }], // z11: 新幹線駅のみ
];

const pick = (t: [number, number][], z: number) => t.find(([zmin]) => z >= zmin)?.[1] ?? NONE;
/** この rank 以上の一般道路を出す。 */
export const roadMin = (z: number) => pick(ROAD_MIN, z);
/** この rank 以上の線路を出す。 */
export const railMin = (z: number) => pick(RAIL_MIN, z);
/** このズームで駅を出す条件。 */
export const stationMin = (z: number) => STATION_MIN.find(([zmin]) => z >= zmin)?.[1] ?? { routes: NONE, shinkansen: false };
const hwyShown = (_z: number) => true;      // 高速道路は全ズームで出す

const ROCK_PCT = 30, MOUNT_PCT = 40;   // 集約時の割合のしきい値 (案)。8.2

// ---- 1 マスの特徴 (ビットにして Map に入れる) ----
const F_ROAD = 1, F_HWY = 2, F_RAIL = 4, F_ROAD_UNDER = 8, F_RAIL_UNDER = 16, F_NO_E = 32, F_NO_S = 64, F_PREFER_ROAD = 128;     // 下 2 つ: 上の線に隠れて絵に出ない道路・線路が通るマス
const F_BASE_SHIFT = 8;

interface Block {
  cells: Uint8Array | null;   // 256*256*4。null なら全マス (area, 0, 0, 0)
  area: number;
}

interface Rep {
  area: number; areaPct: number; road: number; rail: number; motorway: number;
  mountPct: number; rockPct: number;
}

const PRELOAD_MAX = 2_000_000;

const repOf = (row: any): Rep => ({
  area: row.area, areaPct: row.area_pct, road: row.road, rail: row.rail, motorway: row.motorway,
  mountPct: row.mount_pct, rockPct: row.rock_pct,
});

export class OsmSource implements Source {
  private db: Database;
  private blockQ;
  private line17Q: ReturnType<Database["query"]> | null = null;   // z17 の線の層がある DB のみ
  private stationQ: ReturnType<Database["query"]> | null = null;  // station テーブルがある DB のみ
  private stationRangeQ: ReturnType<Database["query"]> | null = null;
  private stationShinkansenHitQ: ReturnType<Database["query"]> | null = null;
  private stationFilterQ: ReturnType<Database["query"]> | null = null; // routes / shinkansen 列がある DB のみ
  private highwayPoiQ: ReturnType<Database["query"]> | null = null;    // highway_poi テーブルがある DB のみ
  private highwayPoiNameQ: ReturnType<Database["query"]> | null = null;
  private airportNameQ: ReturnType<Database["query"]> | null = null;     // airport テーブルがある DB のみ
  private lines17 = new Map<number, Uint8Array | null>();
  private repQ;
  private rank = new Uint8Array(256);       // osm_class.id → rank
  private kind = new Uint8Array(256);       // 面の id → K_*
  private terr = new Uint8Array(256);       // 面の id → 地形
  private preloaded = false;
  private missing: Rep;                    // 範囲外 (行がない場所) = 海
  private blocks = new Map<number, Block | null>();
  private reps = new Map<number, Rep>();
  private feats = new Map<number, number>();
  private counts = new Uint16Array(256);
  private weights = new Float64Array(256);

  constructor(path: string, readonly blockCache = 48) {
    this.db = new Database(path, { readonly: true });
    this.blockQ = this.db.query("SELECT data, area FROM block WHERE bx = ? AND by = ?");
    this.repQ = this.db.query(
      "SELECT area, area_pct, road, rail, motorway, mount_pct, rock_pct FROM block WHERE bx = ? AND by = ?");
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'line17'").get() && this.db.query("SELECT 1 FROM line17 LIMIT 1").get()) {
      this.line17Q = this.db.query("SELECT data FROM line17 WHERE bx = ? AND by = ?");
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'station'").get()) {
      this.stationQ = this.db.query("SELECT name FROM station WHERE x = ? AND y = ?");
      this.stationRangeQ = this.db.query(
        "SELECT name FROM station WHERE x >= ? AND x <= ? AND y >= ? AND y <= ?"
        + " ORDER BY (x - ?) * (x - ?) + (y - ?) * (y - ?) LIMIT 1",
      );
      const cols = new Set(
        (this.db.query("PRAGMA table_info(station)").all() as { name: string }[]).map((c) => c.name),
      );
      if (cols.has("routes") && cols.has("shinkansen")) {
        this.stationFilterQ = this.db.query(
          "SELECT shinkansen FROM station WHERE x >= ? AND x <= ? AND y >= ? AND y <= ?"
          + " AND (routes >= ? OR (? = 1 AND shinkansen = 1)) ORDER BY shinkansen DESC LIMIT 1",
        );
        this.stationShinkansenHitQ = this.db.query(
          "SELECT 1 FROM station WHERE x >= ? AND x <= ? AND y >= ? AND y <= ? AND shinkansen = 1 LIMIT 1",
        );
      }
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'highway_poi'").get()) {
      this.highwayPoiQ = this.db.query(
        "SELECT kind FROM highway_poi WHERE x >= ? AND x <= ? AND y >= ? AND y <= ? AND kind <= ? ORDER BY kind ASC LIMIT 1",
      );
      this.highwayPoiNameQ = this.db.query(
        "SELECT name FROM highway_poi WHERE x >= ? AND x <= ? AND y >= ? AND y <= ? AND kind <= ? AND name != ''"
        + " ORDER BY kind ASC, (x - ?) * (x - ?) + (y - ?) * (y - ?) LIMIT 1",
      );
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'airport'").get()) {
      this.airportNameQ = this.db.query(
        "SELECT name FROM airport WHERE x >= ? AND x <= ? AND y >= ? AND y <= ? AND name != ''"
        + " ORDER BY (x - ?) * (x - ?) + (y - ?) * (y - ?) LIMIT 1",
      );
    }
    let water = 0;
    for (const row of this.db.query("SELECT id, kind, key, value, rank FROM osm_class").all() as any[]) {
      this.rank[row.id] = row.rank;
      const def = CLASSES.find((c) => c.key === row.key && c.value === row.value);
      if (def?.cat) {
        this.kind[row.id] = CAT_KIND[def.cat] ?? K_OTHER;
        this.terr[row.id] = CAT_TERRAIN[def.cat];
        if (row.key === "sea") {
          water = row.id;
        }
      }
    }
    if (!water) {
      throw new Error("osm_class に海 (sea=sea) がない");
    }
    this.missing = { area: water, areaPct: 100, road: 0, rail: 0, motorway: 0, mountPct: 0, rockPct: 0 };
    this.preloadReps();
  }

  /**
   * 代表値 (data を除く小さい列) は日本全体でも約 10 万行・数 MB なので、起動時に全部メモリへ載せる。
   * z6 以下は 1 マスにつき最大 256 行を読むので、毎回 SQLite に問い合わせると 0.35 秒に迫るため。
   */
  private preloadReps() {
    const n = (this.db.query("SELECT count(*) AS n FROM block").get() as { n: number }).n;
    if (n > PRELOAD_MAX) {
      return;
    }
    for (const row of this.db.query(
      "SELECT bx, by, area, area_pct, road, rail, motorway, mount_pct, rock_pct FROM block").iterate() as Iterable<any>) {
      this.reps.set(row.bx * 16384 + row.by, repOf(row));
    }
    this.preloaded = true;
  }

  close() {
    this.db.close();
  }

  // ---- ブロックの読み込み ----
  private block(bx: number, by: number): Block | null {
    const key = bx * 16384 + by;
    let b = this.blocks.get(key);
    if (b !== undefined) {
      this.blocks.delete(key);          // LRU: 末尾に入れ直す
      this.blocks.set(key, b);
      return b;
    }
    const row = this.blockQ.get(bx, by) as { data: Uint8Array | null; area: number } | null;
    b = row ? { cells: row.data ? inflateSync(row.data) : null, area: row.area } : null;
    this.blocks.set(key, b);
    if (this.blocks.size > this.blockCache) {
      this.blocks.delete(this.blocks.keys().next().value!);
    }
    return b;
  }

  /** z17 の線のブロック (256*256*3 バイト。なければ null)。 */
  private line17(bx: number, by: number): Uint8Array | null {
    const key = bx * 16384 + by;
    let d = this.lines17.get(key);
    if (d === undefined) {
      const row = this.line17Q!.get(bx, by) as { data: Uint8Array } | null;
      d = row ? inflateSync(row.data) : null;
      if (this.lines17.size >= this.blockCache) this.lines17.delete(this.lines17.keys().next().value!);
      this.lines17.set(key, d);
    }
    return d;
  }

  private rep(bx: number, by: number): Rep {
    if (bx < 0 || by < 0 || bx >= 16384 || by >= 16384) {
      return this.missing;
    }
    const key = bx * 16384 + by;
    let r = this.reps.get(key);
    if (r === undefined && this.preloaded) {
      return this.missing;
    }
    if (r === undefined) {
      const row = this.repQ.get(bx, by) as any;
      r = row ? repOf(row) : this.missing;
      if (this.reps.size > 200000) {
        this.reps.clear();
      }
      this.reps.set(key, r);
    }
    return r;
  }

  // ---- 地形の決め方 (7 章 6〜11) ----
  private base(area: number, rock: boolean, mount: boolean): number {
    const k = this.kind[area];
    if (k === K_BUILDING || k === K_WATER || k === K_WETLAND || k === K_STATION || k === K_AIRPORT || k === K_ASPHALT) {
      return this.terr[area];
    }
    if (rock) return T.T_ROCK;
    if (mount) return T.T_MOUNTAIN;
    return this.terr[area];
  }

  /** 多数決の面。同数なら rank が高い方。counts に集計済みであること。 */
  private majority(src: ArrayLike<number>): number {
    let best = 0, bestN = 0;
    for (let id = 0; id < 256; id++) {
      const n = src[id];
      if (n > bestN || (n === bestN && n > 0 && this.rank[id] > this.rank[best])) {
        best = id; bestN = n;
      }
    }
    return best;
  }

  // ---- 特徴 ----
  private feat(z: number, x: number, y: number): number {
    const key = (z * 4194304 + x) * 4194304 + y;
    let f = this.feats.get(key);
    if (f === undefined) {
      f = z >= 11 ? this.featCells(z, x, y) : this.featReps(z, x, y);
      if (this.feats.size > 300000) {
        this.feats.clear();
      }
      this.feats.set(key, f);
    }
    return f;
  }

  /** z11〜18。1 マス = z18 の s*s マス (必ず 1 ブロックに収まる)。8.1 */
  private featCells(z: number, x: number, y: number): number {
    const s = 1 << (18 - z);
    const x0 = x * s, y0 = y * s;
    const blk = this.block(x0 >> 8, y0 >> 8);
    if (!blk) {
      return T.T_WATER << F_BASE_SHIFT;
    }
    const cells = blk.cells;
    if (!cells) {
      let base = this.base(blk.area, false, false);
      if (this.highwayPoiQ && z >= 12) {
        const maxKind = z >= 14 ? 2 : 1;
        const hwyRow = this.highwayPoiQ.get(x0, x0 + s - 1, y0, y0 + s - 1, maxKind) as { kind: number } | null;
        if (hwyRow) base = hwyRow.kind === 1 ? T.T_PASA : T.T_IC;
      }
      return base << F_BASE_SHIFT;
    }
    const rmin = roadMin(z), tmin = railMin(z), hwy = hwyShown(z);
    const { rank, kind, counts } = this;
    counts.fill(0);
    let road = false, rail = false, hw = false, waterN = 0, roadUnder = false, railUnder = false;
    let roadN = 0, railN = 0;
    let rockN = 0, mountN = 0, stationN = 0, stationId = 0, airportN = 0, airportId = 0, noE = false, noS = false;
    for (let yy = y0; yy < y0 + s; yy++) {
      for (let xx = x0; xx < x0 + s; xx++) {
        const o = (((yy & 255) << 8) | (xx & 255)) * 4;
        const a = cells[o], b3 = cells[o + 3];
        counts[a]++;
        const k = kind[a];
        const r = cells[o + 1] !== 0 && rank[cells[o + 1]] >= rmin;
        const rc = cells[o + 2] & RAIL_CLASS_MASK, t = rc !== 0 && rank[rc] >= tmin;
        if (s === 1) { if (cells[o + 2] & RAIL_NO_E) noE = true; if (cells[o + 2] & RAIL_NO_S) noS = true; }
        if (r) road = true;
        if (t) { rail = true; railN++; }
        if (b3 & B3_ROAD_UNDER) roadUnder = true;
        if (b3 & B3_RAIL_UNDER) railUnder = true;
        if (hwy && (b3 & B3_HWY)) hw = true;
        if (r || (hwy && (b3 & B3_HWY))) roadN++;
        if (k === K_WATER) waterN++;
        if (k === K_STATION) { stationN++; stationId = a; }
        if (k === K_AIRPORT) { airportN++; airportId = a; }
        if (k !== K_BUILDING && k !== K_WATER && k !== K_WETLAND && k !== K_STATION && k !== K_AIRPORT && k !== K_ASPHALT) {
          const slope = (b3 >> B3_SLOPE_SHIFT) & 7;
          if (k === K_ROCK || (b3 & B3_CLIFF) || slope >= SLOPE_ROCK) {
            rockN++;
          } else if (k === K_SCREE || (k === K_NATURAL && slope >= SLOPE_MOUNTAIN)) {
            mountN++;
          }
        }
      }
    }
    if (z === 17 && this.line17Q) {
      // z17 の道路・線路は、z18 のマスを集めずに、地図データから z17 の格子で作ったもの (6.3)
      const d = this.line17(x >> 8, y >> 8);
      road = rail = hw = roadUnder = railUnder = noE = noS = false;
      if (d) {
        const o = (((y & 255) << 8) | (x & 255)) * 3, f3 = d[o + 2];
        road = d[o] !== 0; rail = (d[o + 1] & RAIL_CLASS_MASK) !== 0; noE = (d[o + 1] & RAIL_NO_E) !== 0; noS = (d[o + 1] & RAIL_NO_S) !== 0; hw = (f3 & B3_HWY) !== 0;
        roadUnder = (f3 & B3_ROAD_UNDER) !== 0; railUnder = (f3 & B3_RAIL_UNDER) !== 0;
      }
    }
    const total = s * s;
    // 空港は従来通り優先表示。駅は z15 以上は全駅、z11〜14 は路線数 / 新幹線フラグで絞り込む (旧 DB は全駅)
    let showStation = false;
    let isShinkansen = false;
    if (stationN > 0) {
      if (!this.stationFilterQ) {
        showStation = true;
      } else {
        const sm = stationMin(z);
        const row = this.stationFilterQ.get(
          x0, x0 + s - 1, y0, y0 + s - 1, sm.routes, sm.shinkansen ? 1 : 0,
        ) as { shinkansen: number } | null;
        if (z >= 15) {
          showStation = true;
          isShinkansen = row?.shinkansen === 1;
        } else {
          showStation = row !== null;
          isShinkansen = row?.shinkansen === 1;
        }
        // 新幹線駅マーカーの座標と実際の駅マスが 1 マスずれる場合があるため、現在マス ±1 z18 マスだけ青にする
        if (showStation && !isShinkansen && this.stationShinkansenHitQ) {
          isShinkansen = this.stationShinkansenHitQ.get(x0 - 1, x0 + s, y0 - 1, y0 + s) !== null;
        }
      }
    }
    const area = airportN > 0 ? airportId : showStation ? stationId : this.majority(counts);
    const rock = s <= 2 ? rockN > 0 : rockN * 100 >= ROCK_PCT * total;
    const mount = mountN * 100 >= MOUNT_PCT * total;
    void waterN;
    let base = airportN === 0 && showStation && isShinkansen ? T.T_SHINKANSEN : this.base(area, rock, mount);
    if (airportN === 0 && !showStation && this.highwayPoiQ && z >= 12) {
      const maxKind = z >= 14 ? 2 : 1; // z14〜: PA/SA+IC、z12〜13: PA/SA のみ
      const hwyRow = this.highwayPoiQ.get(x0, x0 + s - 1, y0, y0 + s - 1, maxKind) as { kind: number } | null;
      if (hwyRow) {
        base = hwyRow.kind === 1 ? T.T_PASA : T.T_IC;
      }
    }
    if (base === T.T_ASPHALT) road = false;         // 空港のアスファルトの上の道路は描かない (z18 は塗るときに除く。z17 以下はここで除く)
    const preferRoad = z >= 11 && z <= 13 && (road || hw) && rail && roadN >= railN;
    return (base << F_BASE_SHIFT)
      | (road ? F_ROAD : 0) | (hw ? F_HWY : 0) | (rail ? F_RAIL : 0)
      | (roadUnder ? F_ROAD_UNDER : 0) | (railUnder ? F_RAIL_UNDER : 0) | (noE ? F_NO_E : 0) | (noS ? F_NO_S : 0)
      | (preferRoad ? F_PREFER_ROAD : 0);
  }

  /**
   * z1〜10。1 マス = 2^(10-z) ブロック四方。代表値から作る (橋と踏切は出さない)。8.2
   * 道路・線路・高速道路は、1 つでもあれば出すと z8 以下で全面が道路になる (関東で実測) ので、
   * 該当するブロックが一辺の半分以上 (道路がマスを半分ほど横切る) あるときだけ出す。
   */
  private featReps(z: number, x: number, y: number): number {
    const nb = 1 << (10 - z), bx0 = x * nb, by0 = y * nb;
    const count = Math.min(nb, 16), step = nb / count;   // z5 以下は 16x16 だけ読む
    const need = Math.max(1, count >> 1);
    const rmin = roadMin(z), tmin = railMin(z), hwy = hwyShown(z);
    const { rank, weights } = this;
    weights.fill(0);
    let road = 0, rail = 0, hw = 0, rockSum = 0, mountSum = 0;
    for (let j = 0; j < count; j++) {
      for (let i = 0; i < count; i++) {
        const r = this.rep(bx0 + i * step, by0 + j * step);
        weights[r.area] += r.areaPct;
        if (r.road !== 0 && rank[r.road] >= rmin) road++;
        if (r.rail !== 0 && rank[r.rail] >= tmin) rail++;
        if (hwy && r.motorway) hw++;
        rockSum += r.rockPct;
        mountSum += r.mountPct;
      }
    }
    const n = count * count, area = this.majority(weights);
    const rock = rockSum >= ROCK_PCT * n, mount = mountSum >= MOUNT_PCT * n;
    const preferRoad = hw >= need && rail >= need;
    return (this.base(area, rock, mount) << F_BASE_SHIFT)
      | (road >= need ? F_ROAD : 0) | (hw >= need ? F_HWY : 0) | (rail >= need ? F_RAIL : 0)
      | (preferRoad ? F_PREFER_ROAD : 0);
  }

  cell(z: number, x: number, y: number): number {
    const w = 1 << (z + 4);
    if (y < 0 || y >= w) {
      return T.T_ROCK;
    }
    x = ((x % w) + w) % w;
    const f = this.feat(z, x, y);
    const base = f >> F_BASE_SHIFT;
    if (base === T.T_STATION || base === T.T_SHINKANSEN || base === T.T_AIRPORT || base === T.T_PASA || base === T.T_IC) {
      return base;                 // 駅・空港・PA/SA・IC は道路や線路より優先
    }
    if ((f & F_PREFER_ROAD) !== 0) {
      return T.T_ROAD;             // 低ズーム (z10〜13) の多数決・高速優先で道路を表示
    }
    if ((f & F_RAIL) !== 0) {
      return T.T_RAIL;             // 道路も重なるマスは F_ROAD_TOO で通れる (flags())
    }
    if ((f & (F_ROAD | F_HWY)) !== 0) {
      return T.T_ROAD;
    }
    return base;
  }

  /**
   * 応答の上位 2bit (見た目に出ないフラグ。terrain.ts の F_ROAD_TOO / F_RAIL_TOO)。
   * 道路でもある: 線路・踏切のマスに道路も重なる、または道路が上の線の下を通って隠れている。
   * 線路でもある: 線路が上の線 (高架・新幹線) の下を通って隠れている (絵には出ないが、途切れず通れる)。
   */
  flags(z: number, x: number, y: number): number {
    const w = 1 << (z + 4);
    if (y < 0 || y >= w) return 0;
    const f = this.feat(z, ((x % w) + w) % w, y);
    const base = f >> F_BASE_SHIFT;
    if (base === T.T_STATION || base === T.T_SHINKANSEN || base === T.T_AIRPORT || base === T.T_PASA || base === T.T_IC) return 0;
    const road = (f & (F_ROAD | F_HWY)) !== 0, rail = (f & F_RAIL) !== 0;
    const preferRoad = (f & F_PREFER_ROAD) !== 0;
    return ((!preferRoad && rail && road) || (f & F_ROAD_UNDER) ? T.F_ROAD_TOO : 0)
      | ((preferRoad && rail) || (f & F_RAIL_UNDER) ? T.F_RAIL_TOO : 0);
  }

  /** 座標 (z, x, y) にある駅名・空港名・PA/SA/IC名 (ひらがな) を返す。なければ null。 */
  stationName(z: number, x: number, y: number): string | null {
    const w = 1 << (z + 4);
    if (y < 0 || y >= w) return null;
    x = ((x % w) + w) % w;
    if (this.airportNameQ) {
      const t = this.cell(z, x, y);
      if (t === T.T_AIRPORT) {
        const s = z <= 18 ? 1 << (18 - z) : 1;
        const x0 = x * s, y0 = y * s;
        const cx = x0 + (s >> 1), cy = y0 + (s >> 1);
        const r = 4096;
        const xMin = Math.min(x0, cx - r), xMax = Math.max(x0 + s - 1, cx + r);
        const yMin = Math.min(y0, cy - r), yMax = Math.max(y0 + s - 1, cy + r);
        const row = this.airportNameQ.get(xMin, xMax, yMin, yMax, cx, cx, cy, cy) as { name: string } | null;
        if (row?.name) return row.name;
      }
    }
    if (this.highwayPoiNameQ && z >= 12) {
      const t = this.cell(z, x, y);
      if (t === T.T_PASA || t === T.T_IC) {
        const s = 1 << (18 - z);
        const x0 = x * s, y0 = y * s;
        const cx = x0 + (s >> 1), cy = y0 + (s >> 1);
        const maxKind = z >= 14 ? 2 : 1;
        const row = this.highwayPoiNameQ.get(
          x0, x0 + s - 1, y0, y0 + s - 1, maxKind, cx, cx, cy, cy,
        ) as { name: string } | null;
        if (row?.name) return row.name;
      }
    }
    if (!this.stationQ || !this.stationRangeQ) return null;
    if (z === 18) {
      const row = this.stationQ.get(x, y) as { name: string } | null;
      if (row) return row.name;
      // 駅のマスは駅舎面の膨張や線路寄せで基準点から離れるため、広めに最近傍を探す
      const r = 64;
      const near = this.stationRangeQ.get(x - r, x + r, y - r, y + r, x, x, y, y) as { name: string } | null;
      return near?.name ?? null;
    }
    const scale = 1 << (18 - z);
    const x0 = x * scale, y0 = y * scale;
    const cx = x0 + (scale >> 1), cy = y0 + (scale >> 1);
    const xMin = Math.min(x0, cx - 64), xMax = Math.max(x0 + scale - 1, cx + 64);
    const yMin = Math.min(y0, cy - 64), yMax = Math.max(y0 + scale - 1, cy + 64);
    const row = this.stationRangeQ.get(xMin, xMax, yMin, yMax, cx, cx, cy, cy) as { name: string } | null;
    return row?.name ?? null;
  }
}
