/**
 * OSM PBF から、ラスタライズする地物 (面と線) を取り出す。座標は z18 のマス座標 (小数) にして持つ。
 *
 * PBF を 3 回読む:
 *   1. リレーション (multipolygon) を集める
 *   2. ノード (範囲内か) とウェイ (必要なもの) を集める
 *   3. 必要なノードの座標を集める
 * 範囲 (bbox) の外に頂点しかなくて範囲を覆う大きな面は取りこぼす。margin で外側を広げて対処する。
 */
import { assembleChains } from "./coast";
import { scanPbf, type Member } from "./osmpbf";
import { CLASSES, KIND_AREA, KIND_RAIL, KIND_ROAD, classId } from "./worlddb";

export const WORLD_CELLS = 1 << 22;               // z18 の 1 辺のマス数

export function lonToX(lon: number): number {
  return ((lon + 180) / 360) * WORLD_CELLS;
}
export function xToLon(x: number): number {
  return (x / WORLD_CELLS) * 360 - 180;
}
export function yToLat(y: number): number {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / WORLD_CELLS))) * 180) / Math.PI;
}
export function latToY(lat: number): number {
  const s = Math.sin((lat * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * WORLD_CELLS;
}

// ---- 地物の置き場 ----
// 数百万個の地物を JS のオブジェクトで持つとメモリが膨らむので、列ごとの型付き配列に入れる。
// 座標は 1/64 マスの固定小数点 Int32 にして 1 本の配列 (アリーナ) に並べる。
type TypedCtor<T> = new (n: number) => T;

class Grow<T extends Float64Array | Int32Array | Uint32Array | Uint16Array | Uint8Array> {
  a: T;
  n = 0;
  constructor(private ctor: TypedCtor<T>, cap = 1024) { this.a = new ctor(cap); }
  push(v: number) {
    if (this.n === this.a.length) {
      const b = new this.ctor(this.a.length * 2);
      b.set(this.a as never);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
  view(): T { return this.a.subarray(0, this.n) as T; }
}

export const FIX = 64;                              // 座標の固定小数点 (1/64 マス。2^22 x 64 は Int32 に収まる)

export interface FeatureAttrs {
  rank: number; area?: number; road?: number; rail?: number;
  hwy?: boolean; river?: boolean; bridge?: boolean; cliff?: boolean;
  prio?: number;                 // 線の上下の優先度 (0..15)。交差する線のうち高い方が上を通り、低い方は交差の所で切れる
  wide?: number;                 // 幅 (m)。空港の滑走路・誘導路など、幅をつけてアスファルトで塗る線 (0 = 幅なし)
  grp?: number;                  // 路線の識別 (1..65535。0 = 名前なし)。同じ路線の並走だけ 1 本にまとめる
}
export const FL_HWY = 1, FL_RIVER = 2, FL_BRIDGE = 4, FL_CLIFF = 8, FL_PRIO_SHIFT = 4;

export class FeatureStore {
  rank = new Grow(Uint8Array); area = new Grow(Uint8Array); road = new Grow(Uint8Array);
  rail = new Grow(Uint8Array); flags = new Grow(Uint8Array); grp = new Grow(Uint16Array); wide = new Grow(Uint8Array);
  start = new Grow(Int32Array); rings = new Grow(Int32Array);
  minx = new Grow(Int32Array); miny = new Grow(Int32Array);
  maxx = new Grow(Int32Array); maxy = new Grow(Int32Array);
  private pts = new Grow(Int32Array, 1 << 16);      // 輪ごとに [点の数, x0, y0, x1, y1, ...]

  get count(): number { return this.rank.n; }

  /** rings は [x0, y0, x1, y1, ...] (マス座標) の配列。点が 2 つ未満の輪は捨てる。 */
  add(at: FeatureAttrs, rings: ArrayLike<number>[]): boolean {
    const startAt = this.pts.n;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity, n = 0;
    for (const r of rings) {
      const np = r.length >> 1;
      if (np < 2) continue;
      this.pts.push(np);
      for (let i = 0; i < r.length; i += 2) {
        const x = Math.round(r[i] * FIX), y = Math.round(r[i + 1] * FIX);
        this.pts.push(x); this.pts.push(y);
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
      n++;
    }
    if (n === 0) return false;
    this.rank.push(at.rank); this.area.push(at.area ?? 0); this.road.push(at.road ?? 0);
    this.rail.push(at.rail ?? 0); this.grp.push(at.grp ?? 0); this.wide.push(Math.min(255, at.wide ?? 0));
    this.flags.push((at.hwy ? FL_HWY : 0) | (at.river ? FL_RIVER : 0) | (at.bridge ? FL_BRIDGE : 0) | (at.cliff ? FL_CLIFF : 0)
      | (Math.min(15, at.prio ?? 0) << FL_PRIO_SHIFT));
    this.start.push(startAt); this.rings.push(n);
    this.minx.push(minx); this.miny.push(miny); this.maxx.push(maxx); this.maxy.push(maxy);
    return true;
  }

  /** 窓 (マス座標) に重なるか。 */
  overlaps(i: number, w: { x0: number; y0: number; x1: number; y1: number }): boolean {
    return this.maxx.a[i] >= w.x0 * FIX && this.minx.a[i] < w.x1 * FIX
      && this.maxy.a[i] >= w.y0 * FIX && this.miny.a[i] < w.y1 * FIX;
  }

  /** 地物 i の輪をマス座標に戻す。 */
  partsOf(i: number): Float64Array[] {
    const out: Float64Array[] = [], a = this.pts.a;
    let p = this.start.a[i];
    for (let r = 0; r < this.rings.a[i]; r++) {
      const np = a[p++], xy = new Float64Array(np * 2);
      for (let k = 0; k < np * 2; k++) xy[k] = a[p + k] / FIX;
      out.push(xy);
      p += np * 2;
    }
    return out;
  }

  /** 条件に合う地物の番号を rank の昇順 (同じ rank は追加順) に並べる。 */
  order(pick: (i: number) => boolean): Uint32Array {
    const buckets: number[][] = Array.from({ length: 256 }, () => []);
    for (let i = 0; i < this.count; i++) if (pick(i)) buckets[this.rank.a[i]].push(i);
    return Uint32Array.from(buckets.flat());
  }
  areas(): Uint32Array { return this.order((i) => this.area.a[i] !== 0); }
  lines(): Uint32Array { return this.order((i) => this.area.a[i] === 0); }
}

// ---- タグの読み取り ----
const AREA_DEFS = CLASSES.map((c, i) => ({ ...c, id: i + 1 }))
  .filter((c) => c.kind === KIND_AREA && c.key !== "sea")
  .sort((a, b) => b.rank - a.rank);                // 複数あれば rank の高い方
export function areaClassOf(tags: Record<string, string>): number {
  for (const c of AREA_DEFS) {
    // building=roof (ホーム・バス停の屋根) は建物にしない (地上の線路や道路を隠さない)。
    // building=yes は、train_station などの個別の値に当てはまらない建物すべて (rank が低いので最後に判定される)
    if (c.key === "building" && c.value === "yes" ? tags.building !== undefined && tags.building !== "no" && tags.building !== "roof" : tags[c.key] === c.value) {
      return c.id;
    }
  }
  return 0;
}

const ROAD_ALIAS: Record<string, string> = {
  trunk_link: "trunk", primary_link: "primary", secondary_link: "secondary", tertiary_link: "tertiary",
  cycleway: "path", bridleway: "path",
};
const RAIL_ALIAS: Record<string, string> = { monorail: "light_rail", narrow_gauge: "light_rail" };

const roadId = (v: string) => CLASSES.some((c) => c.kind === KIND_ROAD && c.value === v) ? classId("highway", v) : 0;
const railId = (v: string) => CLASSES.some((c) => c.kind === KIND_RAIL && c.value === v) ? classId("railway", v) : 0;

export interface LineAttrs { road: number; rail: number; hwy: boolean; river: boolean; bridge: boolean; cliff: boolean; prio: number; grp: number; wide: number }

/**
 * 線の上下の優先度 (0..15): 層 (layer タグ。なければ、橋なら 1、地上なら 0) × 2 + 高速鉄道 (highspeed=yes、新幹線) 1。
 * 交差する線のうち優先度の高い方が上を通る (陸橋・高架)。同じ層なら、新幹線が相鉄線のような在来線より上に出る。
 */
export function linePrio(tags: Record<string, string>, bridge: boolean): number {
  const layer = Number.parseInt(tags.layer ?? "", 10);
  const e = Number.isNaN(layer) ? (bridge ? 1 : 0) : Math.max(0, Math.min(7, layer));
  return e * 2 + (tags.highspeed === "yes" ? 1 : 0);
}

/** 路線の識別: 名前 (なければ路線番号、事業者) の文字列から 1..65535。名前がなければ 0。同じ路線の複線・並走線は同じ値になる。 */
export function routeGroup(tags: Record<string, string>): number {
  const k = tags.name ?? tags.ref ?? tags.operator;
  if (!k) return 0;
  let h = 2166136261;
  for (let i = 0; i < k.length; i++) h = Math.imul(h ^ k.charCodeAt(i), 16777619);
  return ((h >>> 0) % 65535) + 1;
}

/** 空港の滑走路・誘導路などの幅 (m)。幅のタグがなければ種類ごとの既定値。空港の線でなければ 0。 */
const AEROWAY_WIDTH: Record<string, number> = { runway: 45, taxiway: 23, stopway: 45, taxilane: 12, parking_position: 12 };
export function aerowayWidth(tags: Record<string, string>): number {
  const d = AEROWAY_WIDTH[tags.aeroway ?? ""];
  if (!d) return 0;
  const w = Number.parseFloat(tags.width ?? "");
  return Number.isFinite(w) && w > 0 ? Math.min(255, Math.round(w)) : d;
}

/** ウェイの線としての意味。tunnel=yes は地上に出ないので無視。何もなければ null。 */
export function lineAttrsOf(tags: Record<string, string>): LineAttrs | null {
  if (tags.tunnel === "yes") return null;
  const hv = tags.highway;
  const hwy = hv === "motorway" || hv === "motorway_link" || (hv !== undefined && tags.motorroad === "yes");
  // 歩道と横断歩道は車道と平行・直交して描かれていて、7.8m のマスでは車道の隣が全部交差点になるので使わない
  const sidewalk = tags.footway === "sidewalk" || tags.footway === "crossing" || tags.cycleway === "crossing";
  const road = hv && !hwy && !sidewalk ? roadId(ROAD_ALIAS[hv] ?? hv) : 0;
  const rv = tags.railway;
  // 操車場・側線・引き込み線・渡り線 (service=yard / siding / spur / crossover) は、並走する線が多く、1 本の線にならないので使わない
  const rail = rv && tags.service === undefined ? railId(RAIL_ALIAS[rv] ?? rv) : 0;
  const river = tags.waterway === "river" || tags.waterway === "canal";
  const cliff = tags.natural === "cliff";
  const wide = tags.aeroway ? aerowayWidth(tags) : 0;
  if (!hwy && !road && !rail && !river && !cliff && !wide) return null;
  const bridge = (hwy || road > 0 || rail > 0) && tags.bridge !== undefined && tags.bridge !== "no";
  return { road, rail, hwy, river, bridge, cliff, prio: linePrio(tags, bridge), grp: rail ? routeGroup(tags) : 0, wide };
}

const rankOf = (id: number) => CLASSES[id - 1]?.rank ?? 0;

// ---- ID → 座標の表 (typed array の開番地法。ノードは数千万個になるので Map は使わない) ----
export class IdMap {
  keys: Float64Array;
  lat: Int32Array;
  lon: Int32Array;
  size = 0;
  private mask: number;

  constructor(cap = 1 << 16, readonly withValues = true) {
    this.mask = cap - 1;
    this.keys = new Float64Array(cap);
    this.lat = new Int32Array(withValues ? cap : 0);
    this.lon = new Int32Array(withValues ? cap : 0);
  }

  private slot(id: number): number {
    let h = Math.imul((id >>> 0) ^ ((id / 4294967296) | 0), 0x9e3779b1) >>> 0;
    h &= this.mask;
    while (this.keys[h] !== 0 && this.keys[h] !== id) h = (h + 1) & this.mask;
    return h;
  }

  has(id: number): boolean {
    return this.keys[this.slot(id)] === id;
  }

  /** 度を 1e-7 度の整数にして入れる。 */
  set(id: number, lat = 0, lon = 0) {
    if ((this.size + 1) * 2 > this.mask + 1) this.grow();
    const s = this.slot(id);
    if (this.keys[s] === 0) { this.keys[s] = id; this.size++; }
    if (this.withValues) { this.lat[s] = Math.round(lat * 1e7); this.lon[s] = Math.round(lon * 1e7); }
  }

  /** 見つからなければ -1。 */
  find(id: number): number {
    const s = this.slot(id);
    return this.keys[s] === id ? s : -1;
  }

  private grow() {
    const old = { k: this.keys, la: this.lat, lo: this.lon };
    const cap = (this.mask + 1) * 2;
    this.mask = cap - 1;
    this.keys = new Float64Array(cap);
    this.lat = new Int32Array(this.withValues ? cap : 0);
    this.lon = new Int32Array(this.withValues ? cap : 0);
    for (let i = 0; i < old.k.length; i++) {
      if (old.k[i] !== 0) {
        const s = this.slot(old.k[i]);
        this.keys[s] = old.k[i];
        if (this.withValues) { this.lat[s] = old.la[i]; this.lon[s] = old.lo[i]; }
      }
    }
  }
}

// ---- multipolygon のリングを作る ----
/** メンバーのウェイ (ノード ID 列) を端点でつないで閉じたリングにする。閉じないものは捨てる。 */
export function assembleRings(ways: number[][]): number[][] {
  const pool = ways.filter((w) => w.length >= 2).map((w) => w.slice());
  const rings: number[][] = [];
  while (pool.length > 0) {
    let ring = pool.pop()!;
    let grown = true;
    while (grown && ring[0] !== ring[ring.length - 1]) {
      grown = false;
      const head = ring[0], tail = ring[ring.length - 1];
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i];
        if (w[0] === tail) ring = ring.concat(w.slice(1));
        else if (w[w.length - 1] === tail) ring = ring.concat(w.slice(0, -1).reverse());
        else if (w[w.length - 1] === head) ring = w.concat(ring.slice(1));
        else if (w[0] === head) ring = w.slice().reverse().concat(ring.slice(1));
        else continue;
        pool.splice(i, 1);
        grown = true;
        break;
      }
    }
    if (ring.length >= 4 && ring[0] === ring[ring.length - 1]) rings.push(ring);
  }
  return rings;
}

// ---- 読み込み ----
export interface LoadOptions {
  bbox: [number, number, number, number];     // w, s, e, n (度)
  bboxes?: [number, number, number, number][];   // 離れた複数の範囲を 1 回の読み込みで集める (見栄えの確認用)。あれば bbox の代わりに使う
  margin?: number;                            // 外側に広げる度数 (既定 0.05)
  log?: (msg: string) => void;                // 進行の表示
}

export interface StationNodeInfo {
  x: number;
  y: number;
  name?: string;
  nameJaHira?: string;
}

export interface Loaded {
  store: FeatureStore;
  stationNodes: [number, number][];           // 点だけで登録されている駅 (マス座標)。railway=station / halt
  stationNames: StationNodeInfo[];            // 駅ノードの座標と名前タグ
  coast: Float64Array[];                      // 海岸線の鎖 (陸が進行方向の左)。マス座標
}

// ウェイの情報 (4 バイトに詰める): area | road << 8 | rail << 16 | bits << 24
const W_HWY = 1, W_RIVER = 2, W_BRIDGE = 4, W_CLIFF = 8, W_LINE = 16, W_COAST = 32, W_TOUCH = 64, W_MEMBER = 128;

/** id → 整数の表 (キーだけの IdMap と別に、値が必要な所用)。 */
class IdIndex {
  private keys: Float64Array;
  private vals: Int32Array;
  private mask: number;
  constructor(cap: number) {
    cap = 1 << Math.max(4, Math.ceil(Math.log2(cap * 2 + 1)));
    this.mask = cap - 1;
    this.keys = new Float64Array(cap);
    this.vals = new Int32Array(cap);
  }
  private slot(id: number): number {
    let h = (Math.imul((id >>> 0) ^ ((id / 4294967296) | 0), 0x9e3779b1) >>> 0) & this.mask;
    while (this.keys[h] !== 0 && this.keys[h] !== id) h = (h + 1) & this.mask;
    return h;
  }
  set(id: number, v: number) { const s = this.slot(id); this.keys[s] = id; this.vals[s] = v; }
  get(id: number): number { const s = this.slot(id); return this.keys[s] === id ? this.vals[s] : -1; }
}

/**
 * PBF を 3 回読む。メモリを抑えるため、ウェイと参照は型付き配列に詰め、
 * ノード座標は「必要な ID を整列 → ID 順に並んだノードをマージ結合で読む」で表を持たずに集める。
 */
export async function loadFeatures(pbf: string, opt: LoadOptions): Promise<Loaded> {
  const m = opt.margin ?? 0.05;
  const boxes = (opt.bboxes ?? [opt.bbox]).map((b) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m]);
  const inRange = (lon: number, lat: number) => boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);
  const log = opt.log ?? (() => {});
  const mem = () => `rss ${(process.memoryUsage().rss / 1048576).toFixed(0)}MB`;
  const gc = () => (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);

  // 1. リレーション
  const STATION_AREA_IDS = new Set([
    classId("building", "train_station"),
    classId("public_transport", "station"),
    classId("railway", "station"),
  ]);
  const ringCenter = (xy: number[]): [number, number] | null => {
    const n = xy.length >> 1;
    if (n === 0) return null;
    let sx = 0, sy = 0;
    for (let i = 0; i < xy.length; i += 2) {
      sx += xy[i];
      sy += xy[i + 1];
    }
    return [sx / n, sy / n];
  };
  const rels: { area: number; ways: { id: number; inner: boolean }[]; name?: string; nameJaHira?: string }[] = [];
  const memberWays = new IdMap(1 << 12, false);
  await scanPbf(pbf, {
    relation(_id, tags, members: Member[]) {
      if (tags.type !== "multipolygon") return;
      const area = areaClassOf(tags);
      if (!area) return;
      const ways = members.filter((x) => x.type === 1 && (x.role === "outer" || x.role === "inner" || x.role === ""))
        .map((x) => ({ id: x.id, inner: x.role === "inner" }));
      for (const x of ways) memberWays.set(x.id);
      const isNamedStation = STATION_AREA_IDS.has(area) && Boolean(tags.name || tags["name:ja-Hira"]);
      rels.push(isNamedStation
        ? { area, ways, name: tags.name, nameJaHira: tags["name:ja-Hira"] }
        : { area, ways });
    },
  });
  log(`リレーション ${rels.length} 件 (${mem()})`);

  // 2. ノード (範囲内か) とウェイ
  let inBox: IdMap | null = new IdMap(1 << 16, false);
  const wId = new Grow(Float64Array), wStart = new Grow(Int32Array), wLen = new Grow(Int32Array);
  const wInfo = new Grow(Uint32Array), wPrio = new Grow(Uint8Array), wGrp = new Grow(Uint16Array), wWide = new Grow(Uint8Array), refs = new Grow(Float64Array, 1 << 16);
  const stationNodes: [number, number][] = [];
  const stationNames: StationNodeInfo[] = [];
  const stationAreaWays: { idx: number; name?: string; nameJaHira?: string }[] = [];
  await scanPbf(pbf, {
    node(id, lat, lon) {
      if (inRange(lon, lat)) inBox!.set(id);
    },
    taggedNode(_id, lat, lon, tags) {
      // 駅は面ではなく点だけで登録されていることが多い (railway=station / halt、public_transport=station の鉄道駅)
      const isStation = tags.railway === "station" || tags.railway === "halt"
        || (tags.public_transport === "station" && tags.train === "yes");
      if (isStation && inRange(lon, lat)) {
        const x = lonToX(lon), y = latToY(lat);
        stationNodes.push([x, y]);
        if (tags.name || tags["name:ja-Hira"]) {
          stationNames.push({ x, y, name: tags.name, nameJaHira: tags["name:ja-Hira"] });
        }
      }
    },
    way(id, tags, r) {
      const isMember = memberWays.has(id);
      const closed = r.length >= 4 && r[0] === r[r.length - 1];
      const area = closed ? areaClassOf(tags) : 0;
      const line = lineAttrsOf(tags);
      const coast = tags.natural === "coastline";
      if (!isMember && !area && !line && !coast) return;
      let touches = false;
      for (let i = 0; i < r.length && !touches; i++) touches = inBox!.has(r[i]);
      if (!isMember && !touches) return;
      const bits = (line?.hwy ? W_HWY : 0) | (line?.river ? W_RIVER : 0) | (line?.bridge ? W_BRIDGE : 0)
        | (line?.cliff ? W_CLIFF : 0) | (line ? W_LINE : 0) | (coast ? W_COAST : 0)
        | (touches ? W_TOUCH : 0) | (isMember ? W_MEMBER : 0);
      wId.push(id); wStart.push(refs.n); wLen.push(r.length);
      wInfo.push((area | ((line?.road ?? 0) << 8) | ((line?.rail ?? 0) << 16) | (bits << 24)) >>> 0);
      wPrio.push(line?.prio ?? 0); wGrp.push(line?.grp ?? 0); wWide.push(line?.wide ?? 0);
      for (const x of r) refs.push(x);
      if (touches && area && STATION_AREA_IDS.has(area) && (tags.name || tags["name:ja-Hira"])) {
        stationAreaWays.push({ idx: wId.n - 1, name: tags.name, nameJaHira: tags["name:ja-Hira"] });
      }
    },
  });
  inBox = null;
  const nWays = wId.n;
  log(`ウェイ ${nWays} 本、参照 ${refs.n} (${mem()})`);

  // 必要なノードの ID を整列して重複を除く
  const sorted = refs.view().slice().sort();
  let nIds = 0;
  for (let i = 0; i < sorted.length; i++) if (i === 0 || sorted[i] !== sorted[i - 1]) sorted[nIds++] = sorted[i];
  const ids = sorted.subarray(0, nIds);
  gc();
  log(`必要ノード ${nIds} (${mem()})`);

  // 3. 必要なノードの座標。PBF のノードは ID 順なので、整列した ID と同時に進める
  const NONE = 2147483647;
  const latI = new Int32Array(nIds).fill(NONE), lonI = new Int32Array(nIds);
  let p = 0, last = 0;
  await scanPbf(pbf, {
    node(id, lat, lon) {
      if (id < last) throw new Error("PBF のノードが ID 順に並んでいない (osmium sort が必要)");
      last = id;
      while (p < nIds && ids[p] < id) p++;
      if (p < nIds && ids[p] === id) { latI[p] = Math.round(lat * 1e7); lonI[p] = Math.round(lon * 1e7); }
    },
  });
  gc();
  log(`ノード座標 (${mem()})`);

  const find = (id: number): number => {
    let lo = 0, hi = nIds - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ids[mid] < id) lo = mid + 1; else if (ids[mid] > id) hi = mid - 1; else return mid;
    }
    return -1;
  };
  const toXY = (start: number, len: number): number[] => {
    const xy: number[] = [], a = refs.a;
    for (let k = start; k < start + len; k++) {
      const i = find(a[k]);
      if (i >= 0 && latI[i] !== NONE) xy.push(lonToX(lonI[i] / 1e7), latToY(latI[i] / 1e7));
    }
    return xy;
  };

  const store = new FeatureStore();
  const coastWays: number[][] = [];
  const memberIdx = new IdIndex(memberWays.size);
  for (let i = 0; i < nWays; i++) {
    const info = wInfo.a[i], bits = info >>> 24, area = info & 255, road = (info >> 8) & 255, rail = (info >> 16) & 255;
    if (bits & W_MEMBER) memberIdx.set(wId.a[i], i);
    if (!(bits & W_TOUCH)) continue;
    if (bits & W_COAST) coastWays.push(Array.from(refs.a.subarray(wStart.a[i], wStart.a[i] + wLen.a[i])));
    if (area) {
      const xy = toXY(wStart.a[i], wLen.a[i]);
      if (xy.length >= 8) store.add({ rank: rankOf(area), area }, [xy]);
    }
    if (bits & W_LINE) {
      const xy = toXY(wStart.a[i], wLen.a[i]);
      if (xy.length >= 4) {
        store.add({ rank: Math.max(rankOf(road), rankOf(rail)), road, rail, hwy: !!(bits & W_HWY),
          river: !!(bits & W_RIVER), bridge: !!(bits & W_BRIDGE), cliff: !!(bits & W_CLIFF), prio: wPrio.a[i], grp: wGrp.a[i], wide: wWide.a[i] }, [xy]);
      }
    }
  }
  for (const r of rels) {
    const idx = r.ways.map((x) => memberIdx.get(x.id)).filter((i) => i >= 0);
    if (!idx.some((i) => (wInfo.a[i] >>> 24) & W_TOUCH)) continue;
    const rings = assembleRings(idx.map((i) => Array.from(refs.a.subarray(wStart.a[i], wStart.a[i] + wLen.a[i]))));
    // 輪はノード ID 列。座標に直すには ID → 座標が要るので、一時的な ID 列を介さず直接引く
    const parts = rings.map((ring) => {
      const xy: number[] = [];
      for (const id of ring) {
        const k = find(id);
        if (k >= 0 && latI[k] !== NONE) xy.push(lonToX(lonI[k] / 1e7), latToY(latI[k] / 1e7));
      }
      return xy;
    }).filter((xy) => xy.length >= 8);
    if (parts.length > 0) {
      store.add({ rank: rankOf(r.area), area: r.area }, parts);
      if (r.name || r.nameJaHira) {
        const c = ringCenter(parts[0]);
        if (c) stationNames.push({ x: c[0], y: c[1], name: r.name, nameJaHira: r.nameJaHira });
      }
    }
  }
  for (const sw of stationAreaWays) {
    const xy = toXY(wStart.a[sw.idx], wLen.a[sw.idx]);
    const c = ringCenter(xy);
    if (c) stationNames.push({ x: c[0], y: c[1], name: sw.name, nameJaHira: sw.nameJaHira });
  }
  const coast = assembleChains(coastWays).map((c) => {
    const xy: number[] = [];
    for (const id of c) {
      const k = find(id);
      if (k >= 0 && latI[k] !== NONE) xy.push(lonToX(lonI[k] / 1e7), latToY(latI[k] / 1e7));
    }
    return Float64Array.from(xy);
  }).filter((c) => c.length >= 4);
  gc();
  log(`地物 ${store.count} (${mem()})`);
  log(`駅のノード ${stationNodes.length} 個 (名前あり ${stationNames.length} 個)`);
  return { store, coast, stationNodes, stationNames };
}

export interface StationStat {
  x: number;
  y: number;
  routes: number;
  shinkansen: boolean;
}

const RAIL_ROUTES = new Set(["train", "subway", "light_rail", "monorail"]);
const SHINKANSEN_ROUTE_RE = /新幹線|Shinkansen|のぞみ|ひかり|こだま|はやぶさ|はやて|こまち|つばさ|やまびこ|なすの|とき|たにがわ|かがやき|はくたか|あさま/i;

function normalizeRouteKey(id: number, rawName: string): string {
  if (!rawName) return `id:${id}`;
  const cleaned = rawName
    .replace(/\s*\(.*?\)\s*/g, "")
    .replace(/（.*?）/g, "")
    .replace(/[：:].*$/, "")
    .replace(/\s*(上り|下り|内回り|外回り|北行|南行|東行|西行|各駅停車|快速|特急|急行|通勤快速|準急|区間急行|普通|Inbound|Outbound).*$/i, "")
    .trim();
  return cleaned || `id:${id}`;
}

/**
 * PBF から各駅ノードの接続路線数 (routes) と新幹線駅フラグ (shinkansen) を集計する。
 * block の再生成は不要で、station テーブルの更新だけに使える。
 */
export async function loadStationStats(pbf: string, opt: { bbox?: [number, number, number, number]; bboxes?: [number, number, number, number][]; margin?: number; log?: (msg: string) => void } = {}): Promise<StationStat[]> {
  const m = opt.margin ?? 0.05;
  const boxes = (opt.bboxes ?? (opt.bbox ? [opt.bbox] : null))?.map((b) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m]) ?? null;
  const inRange = (lon: number, lat: number) => !boxes || boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);
  const log = opt.log ?? (() => {});

  const nodeToRoutes = new Map<number, Set<string>>();
  const hsStopNodes = new Set<number>();
  const neededStops = new Set<number>();
  let routeCount = 0;

  await scanPbf(pbf, {
    relation(id, tags, members: Member[]) {
      if (tags.type !== "route" || !RAIL_ROUTES.has(tags.route ?? "")) return;
      const nodeIds: number[] = [];
      for (const mem of members) {
        if (mem.type === 0) nodeIds.push(mem.id);
      }
      if (nodeIds.length === 0) return;
      routeCount++;
      const key = normalizeRouteKey(id, tags.name ?? "");
      const isHS = tags.route === "train" && (
        tags.highspeed === "yes"
        || tags.service === "high_speed"
        || SHINKANSEN_ROUTE_RE.test(tags.name ?? "")
      );
      for (const nid of nodeIds) {
        neededStops.add(nid);
        let s = nodeToRoutes.get(nid);
        if (!s) {
          s = new Set();
          nodeToRoutes.set(nid, s);
        }
        s.add(key);
        if (isHS) hsStopNodes.add(nid);
      }
    },
  });
  log(`路線リレーション ${routeCount} 本 (停車ノード ${neededStops.size} 個、新幹線停車ノード ${hsStopNodes.size} 個)`);

  interface RawSt { id: number; x: number; y: number; hsTag: boolean }
  const rawStations: RawSt[] = [];
  const stopCoords: { x: number; y: number; routes: Set<string>; isHS: boolean }[] = [];

  await scanPbf(pbf, {
    node(id, lat, lon) {
      if (!neededStops.has(id) || !inRange(lon, lat)) return;
      stopCoords.push({
        x: lonToX(lon),
        y: latToY(lat),
        routes: nodeToRoutes.get(id)!,
        isHS: hsStopNodes.has(id),
      });
    },
    taggedNode(id, lat, lon, tags) {
      const isStation = tags.railway === "station" || tags.railway === "halt"
        || (tags.public_transport === "station" && tags.train === "yes");
      if (!isStation || !inRange(lon, lat)) return;
      const hsTag = tags.highspeed === "yes"
        || tags.shinkansen === "yes"
        || /新幹線/.test(tags.network ?? "")
        || /新幹線/.test(tags.operator ?? "")
        || /新幹線/.test(tags.name ?? "");
      rawStations.push({ id, x: lonToX(lon), y: latToY(lat), hsTag });
    },
  });

  const GRID = 64;
  const grid = new Map<string, typeof stopCoords>();
  for (const sc of stopCoords) {
    const k = `${Math.floor(sc.x / GRID)},${Math.floor(sc.y / GRID)}`;
    let arr = grid.get(k);
    if (!arr) {
      arr = [];
      grid.set(k, arr);
    }
    arr.push(sc);
  }

  const ROUTE_R = 64, ROUTE_R2 = ROUTE_R * ROUTE_R;
  const HS_R = 48, HS_R2 = HS_R * HS_R;

  const isHS = rawStations.map((st) => st.hsTag || hsStopNodes.has(st.id));
  // 新幹線停車ノードごとに最も近い駅ノード 1 つだけに新幹線フラグを立て、隣駅への巻き込みを防ぐ
  for (const sc of stopCoords) {
    if (!sc.isHS) continue;
    let bestIdx = -1;
    let bestD2 = HS_R2;
    for (let i = 0; i < rawStations.length; i++) {
      const dx = rawStations[i].x - sc.x;
      const dy = rawStations[i].y - sc.y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) {
        bestD2 = d2;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) isHS[bestIdx] = true;
  }

  const stats: StationStat[] = rawStations.map((st, idx) => {
    const rset = new Set<string>(nodeToRoutes.get(st.id) ?? []);
    const gx0 = Math.floor((st.x - ROUTE_R) / GRID), gx1 = Math.floor((st.x + ROUTE_R) / GRID);
    const gy0 = Math.floor((st.y - ROUTE_R) / GRID), gy1 = Math.floor((st.y + ROUTE_R) / GRID);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const arr = grid.get(`${gx},${gy}`);
        if (!arr) continue;
        for (const sc of arr) {
          const dx = sc.x - st.x, dy = sc.y - st.y;
          if (dx * dx + dy * dy <= ROUTE_R2) {
            for (const rn of sc.routes) rset.add(rn);
          }
        }
      }
    }
    return { x: st.x, y: st.y, routes: rset.size, shinkansen: isHS[idx] };
  });

  log(`駅統計 ${stats.length} 個 (新幹線 ${stats.filter((s) => s.shinkansen).length} 個)`);
  return stats;
}

export const HWY_POI_PASA = 1;
export const HWY_POI_IC = 2;

export interface HighwayPoi {
  x: number;
  y: number;
  kind: 1 | 2;
  name: string;
  nameJaHira?: string;
}

const JCT_RE = /JCT|ジャンクション/;
const PASA_RE = /PA|ＰＡ|SA|ＳＡ|パーキング|サービスエリア|サービス/;
const IC_RE = /IC|ＩＣ|インター|スマート|SIC|ＳＩＣ/;
const MICHINOEKI_RE = /道の駅/;

/**
 * PBF から高速道路の PA/SA (kind=1) と IC (kind=2) の座標を抽出する。
 * - PA/SA: way の highway=services|rest_area (道の駅を除外) の重心、および該当名の motorway_junction
 * - IC: node の highway=motorway_junction のうち JCT/PA/SA を除き、名前に IC/インター/スマート を含むもの
 *   (首都高出入口などの名前なし・一般地名ノードは除外して都会での密集を防ぐ)
 */
export async function loadHighwayPois(
  pbf: string,
  opt: { bbox?: [number, number, number, number]; bboxes?: [number, number, number, number][]; margin?: number; log?: (msg: string) => void } = {},
): Promise<HighwayPoi[]> {
  const log = opt.log ?? (() => {});
  const margin = opt.margin ?? 0.05;
  const boxes = (opt.bboxes ?? (opt.bbox ? [opt.bbox] : [])).map(
    ([w, s, e, n]) => [w - margin, s - margin, e + margin, n + margin] as [number, number, number, number],
  );
  const inRange = (lon: number, lat: number) =>
    boxes.length === 0 || boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);

  const ways: { refs: number[]; name: string; nameJaHira?: string }[] = [];
  const needNodes = new Set<number>();
  await scanPbf(pbf, {
    way(_id, tags, refs) {
      if (tags.highway !== "services" && tags.highway !== "rest_area") return;
      const name = tags.name ?? "";
      if (MICHINOEKI_RE.test(name)) return;
      if (refs.length === 0) return;
      ways.push({ refs, name, nameJaHira: tags["name:ja-Hira"] });
      for (const nid of refs) needNodes.add(nid);
    },
  });

  const nodePos = new Map<number, [number, number]>();
  const nodePasa: HighwayPoi[] = [];
  const nodeIc: HighwayPoi[] = [];
  await scanPbf(pbf, {
    node(id, lat, lon) {
      if (needNodes.has(id)) nodePos.set(id, [lon, lat]);
    },
    taggedNode(_id, lat, lon, tags) {
      if (tags.highway !== "motorway_junction") return;
      if (!inRange(lon, lat)) return;
      const name = tags.name ?? "";
      if (!name || JCT_RE.test(name)) return;
      const x = Math.round(lonToX(lon));
      const y = Math.round(latToY(lat));
      const nameJaHira = tags["name:ja-Hira"];
      if (PASA_RE.test(name) && !IC_RE.test(name)) {
        nodePasa.push({ x, y, kind: HWY_POI_PASA, name, nameJaHira });
      } else if (IC_RE.test(name)) {
        nodeIc.push({ x, y, kind: HWY_POI_IC, name, nameJaHira });
      }
    },
  });

  const out: HighwayPoi[] = [];
  const hasNear = (arr: HighwayPoi[], x: number, y: number, r: number) => {
    const r2 = r * r;
    for (const p of arr) {
      const dx = p.x - x, dy = p.y - y;
      if (dx * dx + dy * dy <= r2) return true;
    }
    return false;
  };

  for (const w of ways) {
    let sx = 0, sy = 0, n = 0;
    for (const nid of w.refs) {
      const pos = nodePos.get(nid);
      if (!pos) continue;
      sx += pos[0]; sy += pos[1]; n++;
    }
    if (n === 0) continue;
    const lon = sx / n, lat = sy / n;
    if (!inRange(lon, lat)) continue;
    const x = Math.round(lonToX(lon));
    const y = Math.round(latToY(lat));
    if (hasNear(out, x, y, 4)) continue;
    out.push({ x, y, kind: HWY_POI_PASA, name: w.name, nameJaHira: w.nameJaHira });
  }
  for (const p of nodePasa) {
    if (hasNear(out, p.x, p.y, 48)) continue;
    out.push(p);
  }
  const pasaCount = out.length;
  for (const p of nodeIc) {
    if (hasNear(out, p.x, p.y, 6)) continue;
    out.push(p);
  }
  log(`高速道路 POI ${out.length} 個 (PA/SA ${pasaCount}、IC ${out.length - pasaCount})`);
  return out;
}

export interface AirportPoi {
  x: number;
  y: number;
  name: string;
  nameJaHira?: string;
}

/**
 * PBF から aeroway=aerodrome (node / way / relation) の座標・名称を抽出する。
 * way / relation は構成ノードの重心座標を使う。
 */
export async function loadAirports(
  pbf: string,
  opt: { bbox?: [number, number, number, number]; bboxes?: [number, number, number, number][]; margin?: number; log?: (msg: string) => void } = {},
): Promise<AirportPoi[]> {
  const log = opt.log ?? (() => {});
  const margin = opt.margin ?? 0.05;
  const boxes = (opt.bboxes ?? (opt.bbox ? [opt.bbox] : [])).map(
    ([w, s, e, n]) => [w - margin, s - margin, e + margin, n + margin] as [number, number, number, number],
  );
  const inRange = (lon: number, lat: number) =>
    boxes.length === 0 || boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);

  const nodeAirports: AirportPoi[] = [];
  const relEntries: { wayIds: number[]; name: string; nameJaHira?: string }[] = [];
  const relWayIds = new Set<number>();
  const wayEntries: { refs: number[]; name: string; nameJaHira?: string }[] = [];
  const relWayRefs = new Map<number, number[]>();
  const needNodes = new Set<number>();

  await scanPbf(pbf, {
    taggedNode(_id, lat, lon, tags) {
      if (tags.aeroway !== "aerodrome") return;
      if (!tags.name) return;
      if (!inRange(lon, lat)) return;
      nodeAirports.push({
        x: Math.round(lonToX(lon)),
        y: Math.round(latToY(lat)),
        name: tags.name,
        nameJaHira: tags["name:ja-Hira"],
      });
    },
    relation(_id, tags, members) {
      if (tags.aeroway !== "aerodrome") return;
      if (!tags.name) return;
      const wayIds = members.filter((m) => m.type === 1).map((m) => m.id);
      if (wayIds.length === 0) return;
      relEntries.push({ wayIds, name: tags.name, nameJaHira: tags["name:ja-Hira"] });
      for (const wid of wayIds) relWayIds.add(wid);
    },
  });

  await scanPbf(pbf, {
    way(id, tags, refs) {
      if (relWayIds.has(id) && refs.length > 0) {
        relWayRefs.set(id, refs);
        for (const nid of refs) needNodes.add(nid);
      }
      if (tags.aeroway === "aerodrome" && tags.name && refs.length > 0) {
        wayEntries.push({ refs, name: tags.name, nameJaHira: tags["name:ja-Hira"] });
        for (const nid of refs) needNodes.add(nid);
      }
    },
  });

  const nodePos = new Map<number, [number, number]>();
  await scanPbf(pbf, {
    node(id, lat, lon) {
      if (needNodes.has(id)) nodePos.set(id, [lon, lat]);
    },
  });

  const centroid = (nodeIds: number[]): [number, number] | null => {
    let sx = 0, sy = 0, n = 0;
    for (const nid of nodeIds) {
      const pos = nodePos.get(nid);
      if (!pos) continue;
      sx += pos[0]; sy += pos[1]; n++;
    }
    return n > 0 ? [sx / n, sy / n] : null;
  };

  const out: AirportPoi[] = [];
  const hasNear = (x: number, y: number, r: number) => {
    const r2 = r * r;
    for (const p of out) {
      const dx = p.x - x, dy = p.y - y;
      if (dx * dx + dy * dy <= r2) return true;
    }
    return false;
  };

  for (const r of relEntries) {
    const nids: number[] = [];
    for (const wid of r.wayIds) {
      const refs = relWayRefs.get(wid);
      if (refs) nids.push(...refs);
    }
    const c = centroid(nids);
    if (!c || !inRange(c[0], c[1])) continue;
    const x = Math.round(lonToX(c[0])), y = Math.round(latToY(c[1]));
    if (!hasNear(x, y, 8)) out.push({ x, y, name: r.name, nameJaHira: r.nameJaHira });
  }
  for (const w of wayEntries) {
    const c = centroid(w.refs);
    if (!c || !inRange(c[0], c[1])) continue;
    const x = Math.round(lonToX(c[0])), y = Math.round(latToY(c[1]));
    if (!hasNear(x, y, 8)) out.push({ x, y, name: w.name, nameJaHira: w.nameJaHira });
  }
  for (const p of nodeAirports) {
    if (!hasNear(p.x, p.y, 16)) out.push(p);
  }
  log(`空港 ${out.length} 個`);
  return out;
}
