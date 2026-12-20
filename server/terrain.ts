/** 地形 ID。src/terrain.h と gfx/gen_chr.ts の BG の並びと一致させる。 */
export const T_GRASS = 0, T_FOREST = 1, T_MOUNTAIN = 2, T_ROCK = 3, T_WATER = 4,
  T_BUILDING = 5,              // 市街地も同じ
  T_SAND = 6, T_WETLAND = 7,
  T_ROAD = 8,                  // 道路 (単一タイル)
  T_RAIL = 9,                  // 線路 (単一タイル。踏切も同じ)
  T_STATION = 10,              // 駅 (1 つの駅に 1 マスだけ)
  T_AIRPORT = 11,              // 空港 (ターミナルの分だけ複数マス)
  T_ASPHALT = 12,              // 空港の滑走路・誘導路・駐機場のアスファルト
  T_SHINKANSEN = 13,           // 新幹線の駅 (絵は駅と同じ、色だけ別パレット)
  T_PASA = 14,                 // 高速道路 PA / SA (共通アイコン)
  T_IC = 15;                   // 高速道路 IC

/** 地形の種類の数 (ID は 0 .. T_COUNT-1)。 */
export const T_COUNT = 16;
/**
 * 応答の 1 バイトの上位 2bit は、見た目に出ない道路・線路のフラグ。下位 6bit が地形 ID (ID は 13 種)。
 *   F_ROAD_TOO (0x80): 道路でもある (線路・踏切のマスに道路も重なる。道路が上の線の下を通って隠れているマスも)
 *   F_RAIL_TOO (0x40): 線路でもある (線路が上の線 (高架・新幹線) の下を通って、絵に出ないマス)
 * 絵は変わらないが、ゲームでは、道路・線路としても通れるマスとして使う (線路は、市街地などに隠れても途切れない)。
 */
export const F_ROAD_TOO = 0x80, F_RAIL_TOO = 0x40, T_ID_MASK = 0x3F;
