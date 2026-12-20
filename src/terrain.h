#ifndef TERRAIN_H
#define TERRAIN_H

/* 地形 ID。gfx/gen_chr.ts の BG の並びと一致させる (タイル番号 = ID * 4)。server/terrain.ts とも一致させる。
 * 道路・線路はそれぞれ単一タイル。踏切はなく線路と同じ (道路が重なるマスは F_ROAD_TOO で通れる)。
 * 橋・高速道路・市街地・農地・雪はなく、それぞれ道路・道路・建物・草・岩山と同じ。 */
enum { T_GRASS, T_FOREST, T_MOUNTAIN, T_ROCK, T_WATER,
       T_BUILDING,
       T_SAND, T_WETLAND,
       T_ROAD,
       T_RAIL,
       T_STATION,
       T_AIRPORT,
       T_ASPHALT,
       T_SHINKANSEN,
       T_PASA,
       T_IC,
       T_COUNT };

/* サーバーの応答 1 バイト: 下位 6bit が地形 ID、上位 2bit が見た目に出ないフラグ。
 *   F_ROAD_TOO: 道路でもある (線路・踏切のマスに道路も重なる、道路が上の線の下を通って隠れている)
 *   F_RAIL_TOO: 線路でもある (線路が上の線 (高架・新幹線) の下を通って、絵に出ない) */
#define F_ROAD_TOO 0x80
#define F_RAIL_TOO 0x40
#define T_ID_MASK  0x3F

#endif
