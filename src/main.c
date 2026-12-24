/* 現代の街道を歩く、世界地図フィールド移動デモ。
 * 4 画面ミラーの VRAM (32x30 マスの輪) をカメラ位置に合わせて少しずつ描き足す。
 * 地形は link_fetch() で外部 (地図サーバー) から z/x/y 指定で受け取る。
 * Select+上でズームイン、Select+下でズームアウト。 */

#include "terrain.h"
#include "link.h"
#include "font_map.h"

#define PPU_CTRL   (*(volatile unsigned char *)0x2000)
#define PPU_MASK   (*(volatile unsigned char *)0x2001)
#define PPU_STATUS (*(volatile unsigned char *)0x2002)
#define PPU_SCROLL (*(volatile unsigned char *)0x2005)
#define PPU_ADDR   (*(volatile unsigned char *)0x2006)
#define PPU_DATA   (*(volatile unsigned char *)0x2007)
#define JOY1       (*(volatile unsigned char *)0x4016)
#define OAM        ((volatile unsigned char *)0x0200)

#define PAD_A      0x80
#define PAD_B      0x40
#define PAD_SELECT 0x20
#define PAD_UP     0x08
#define PAD_DOWN   0x04
#define PAD_LEFT   0x02
#define PAD_RIGHT  0x01

#define RING_W 32              /* VRAM の輪: 32x30 マス (1 マス = 16x16 px) */
#define RING_H 30
#define NT_H   15              /* ネームテーブル 1 枚 = 16x15 マス */
#define HALF_W 9               /* 常に読み込んでおく範囲: 中心から左右 9 / 上下 8 マス */
#define HALF_H 8
#define LINE_MAX 19
#define STEP_PX 2              /* 1 フレームの移動量 (16px / 2 = 8 フレーム/マス) */
#define CELLS_PER_FRAME 4      /* 1 フレームで vblank 用に積むマス数 */
#define FETCH_PER_FRAME 8      /* 1 フレームで取得するマス数 */
#define PLAYER_X 120           /* プレイヤーは常に画面中央 */
#define PLAYER_Y 111

enum { DIR_DOWN, DIR_UP, DIR_LEFT, DIR_RIGHT, DIR_NONE };
enum { PROBE_NONE, PROBE_REQ, PROBE_OK, PROBE_BLOCKED };
enum { MENU_NONE, MENU_CMD, MENU_WARP };

/* ドラクエ風メニューの配置 (画面上の 8x8 タイル座標) */
#define CMD_X  2
#define CMD_Y  2
#define CMD_W  7
#define CMD_H  3
#define WARP_X 2
#define WARP_Y 2
#define WARP_W 12
#define WARP_H 4
#define WARP_COUNT 2

/* 駅名ウィンドウの配置 (画面下部 8x8 タイル座標) */
#define ST_X     2
#define ST_Y     24
#define ST_H     3
#define ST_MAX   14
#define ST_W_MAX (ST_MAX + 2)

extern void wait_vblank(void);

/* BG パレット: 0=緑 (草/森/山) 1=黄/赤 (砂/建物) 2=黒/灰/白 (岩山/道路/線路/踏切/駅) 3=青/黄緑 (水/湿地)
 * (T_* の並び順) */
static const unsigned char tile_pal[] = {
    0, 0, 0,                    /* 草 森 山 */
    2, 3,                       /* 岩山 水 */
    1,                          /* 建物 (黄/赤) */
    1, 3,                       /* 砂 湿地 */
    2,                          /* 道路 */
    2,                          /* 線路 */
    2,                          /* 駅 */
    2,                          /* 空港 */
    2,                          /* アスファルト */
    3,                          /* 新幹線駅 (駅と同じ形状、青パレット) */
    2,                          /* PA / SA (緑地＋白枠 P) */
    2                           /* IC (緑地＋白枠 IC) */
};

static const unsigned char palette[32] = {
    0x1A, 0x0A, 0x2A, 0x17,
    0x1A, 0x28, 0x38, 0x16,   /* 砂・駅: 黄 淡い黄 赤 */
    0x1A, 0x0F, 0x00, 0x30,   /* 黒 灰 白 */
    0x1A, 0x11, 0x21, 0x29,   /* 青 水色 黄緑 */
    0x1A, 0x0F, 0x36, 0x16,   /* 上半身: 髪 肌 キャップ */
    0x1A, 0x30, 0x12, 0x36,   /* 下半身: シャツ ジーンズ 肌 */
    0x1A, 0x0F, 0x36, 0x16,
    0x1A, 0x0F, 0x36, 0x16
};

typedef unsigned long u32;

#define Z_MIN 1                /* 1 辺は 2^(z+4) マス。z=1 でも 32 マスあり、輪より狭くならない */
#define Z_MAX 18               /* OSM 由来のマスは z18 (約 8m) まで。座標は 24bit のまま */
#define FULL_MASK ((1UL << (Z_MAX + 4)) - 1)  /* Z_MAX での 1 辺 - 1 (22bit) */
#include "start.h"            /* START_Z / START_X / START_Y。build/start.h (gfx/gen_start.ts が data/start.json から生成) */

static u32 cx, cy;             /* 現在のマス (ズーム z での座標) */
static u32 fx, fy;             /* 現在の座標 (Z_MAX 基準。ズームで下位ビットを失わないため) */
static u32 world_mask;         /* (1 << (z + 4)) - 1 */
static unsigned char z;        /* ズームレベル */
static unsigned char sy_slot;  /* cy % RING_H。% は遅いので増減で追う */
static unsigned char prev_pad;
static unsigned char reload;   /* ズーム変更で VRAM を作り直す */
static signed char ox, oy;     /* 描画上の残り移動量 (px) */
static unsigned char dir;
static unsigned char toggle;   /* 歩くたびに反転 (足の左右) */
static int scr_x, scr_y;       /* スクロール位置 (輪の中の px: 0..511 / 0..479) */

/* 進行方向の先の地形を VRAM から読み戻して通行可否を決める */
static unsigned probe_addr;    /* 進行方向の先のマスの VRAM アドレス */
static unsigned char probe, probe_dir;

/* 1 本ぶん (行または列) の描き足しジョブ */
static unsigned char job_buf[LINE_MAX];
static u32 job_x, job_y;                /* 取得開始のワールド座標 */
static unsigned char job_n, job_fetched, job_done, job_vert, job_sx, job_sy;

static unsigned char attr_shadow[256];   /* 属性テーブルの控え (NT0..3 の 64 バイトずつ) */
static unsigned char menu_state;
static unsigned char cmd_cursor;
static unsigned char warp_cursor;
static unsigned char menu_saved[WARP_W * WARP_H]; /* CMD / WARP / 駅名で排他共用 */
static unsigned char st_buf[ST_MAX];
static unsigned char st_len;
static unsigned char st_shown_w;
static unsigned char st_check;       /* 0=済, 1=足元判定待ち(vblank), 2=名前取得待ち */
static unsigned char st_is_station;

/* コマンドメニュー項目: いどう */
static const unsigned char str_idou[] = { T_CH_I, T_CH_DO, T_CH_U, 0 };

/* 移動先の駅名 (ひらがな・濁点 1 文字 1 タイル) */
static const unsigned char str_tokyo[] = {
    T_CH_TO, T_CH_U, T_CH_KI, T_CH_LYO, T_CH_U, T_CH_E, T_CH_KI, 0
};
static const unsigned char str_kamihoshikawa[] = {
    T_CH_KA, T_CH_MI, T_CH_HO, T_CH_SHI, T_CH_KA, T_CH_WA, T_CH_E, T_CH_KI, 0
};

/* Z_MAX (z=18) 基準の駅座標 (gfx/gen_start.ts の startCell() で算出) */
static const u32 warp_fx[WARP_COUNT] = { 3725556UL, 3723376UL }; /* 東京駅 / 上星川駅 */
static const u32 warp_fy[WARP_COUNT] = { 1651625UL, 1654682UL };

/* 輪の各マス (32x30) の、見た目に出ないフラグ。1 マス 1bit、マス (sx, sy) はビット番号 sy * 32 + sx。
 * VRAM の絵からは分からないので、通行判定のために覚えておく。
 *   road_too: 道路でもある (線路・踏切のマスに道路も重なる、道路が上の線の下を通って隠れている)
 *   rail_too: 線路でもある (線路が上の線の下を通って絵に出ない。将来の電車が、途切れずに線路をたどるため) */
static unsigned char road_too[(RING_W * RING_H) / 8];
static unsigned char rail_too[(RING_W * RING_H) / 8];
static unsigned probe_cell;    /* 進行方向の先のマスのビット番号 */

static void set_flag(unsigned char *table, unsigned char sx, unsigned char sy, unsigned char on)
{
    unsigned i = (unsigned)sy * RING_W + sx;
    unsigned char m = 1 << (i & 7);
    if (on) {
        table[i >> 3] |= m;
    } else {
        table[i >> 3] &= (unsigned char)~m;
    }
}

#ifdef PROFILE
#define DBG(n) (*(volatile unsigned char *)(0x05F0 + (n)))
#endif

static unsigned char read_pad(void)
{
    unsigned char i, v = 0;
    JOY1 = 1;
    JOY1 = 0;
    for (i = 0; i < 8; ++i) {
        v = (v << 1) | (JOY1 & 1);
    }
    return v;
}

/* 輪の中のマス (sx, sy) -> そのマスの左上タイルの VRAM アドレス (上位 / 下位) */
static unsigned cell_addr(unsigned char sx, unsigned char sy)
{
    unsigned char nt = sx >> 4, ly = sy;
    if (sy >= NT_H) {
        nt |= 2;
        ly = sy - NT_H;
    }
    return 0x2000 + ((unsigned)nt << 10) + ((unsigned)ly << 6) + ((unsigned)(sx & 15) << 1);
}

/* vblank に書く内容を先に作っておくキュー (1 マス = 11 バイト)。
 * アドレス計算や属性の合成は重いので vblank の外で済ませる。 */
#define QCELLS 6
#define QREC   11
unsigned char queue[QCELLS * QREC];   /* ppu.s から参照 */
unsigned char queue_n;

/* マス (sx, sy) の描画内容 (タイル 2x2 + 属性) をキューに積む */
static void queue_cell(unsigned char sx, unsigned char sy, unsigned char t)
{
    unsigned char nt = sx >> 4, lx = sx & 15, ly = sy, ab, sh, v, p = tile_pal[t];
    unsigned char *q = queue + queue_n * QREC;
    unsigned char hi, lo;

    if (sy >= NT_H) {
        nt |= 2;
        ly = sy - NT_H;
    }
    if (t == T_SHINKANSEN) {
        t = T_STATION;
    }
    t <<= 2;
    hi = 0x20 + (nt << 2) + (ly >> 2);            /* ly * 64 + lx * 2 を 8bit で組む */
    lo = ((ly & 3) << 6) | (lx << 1);
    q[0] = hi;  q[1] = lo;       q[2] = t;      q[3] = t + 1;
    q[4] = hi;  q[5] = lo | 32;  q[6] = t + 2;  q[7] = t + 3;

    ab = (ly >> 1) * 8 + (lx >> 1);
    sh = ((ly & 1) << 2) | ((lx & 1) << 1);
    v = (attr_shadow[(nt << 6) + ab] & (unsigned char)~(3 << sh)) | (p << sh);
    attr_shadow[(nt << 6) + ab] = v;
    q[8] = 0x23 + (nt << 2);  q[9] = 0xC0 + ab;  q[10] = v;
    ++queue_n;
}

/* キューの内容を PPU へ書く (src/ppu.s)。vblank 内で呼ぶ。 */
extern void flush_cells(void);
extern void flush_menu_open(void);
extern void flush_menu_close(void);

/* (x, y) から n マスぶんを描き足すジョブを登録する (取得は job_fetch で少しずつ) */
static void job_start(u32 x, u32 y, unsigned char y_slot, unsigned char vert, unsigned char n)
{
    job_x = x;
    job_y = y;
    job_fetched = 0;
    job_sx = x & (RING_W - 1);
    job_sy = y_slot;
    job_vert = vert;
    job_n = n;
    job_done = 0;
}

/* ジョブの地形を最大 max マス取得する。1 フレームに収まるよう分割する。 */
static void job_fetch(unsigned char max)
{
    unsigned char k = job_n - job_fetched;
    if (k > max) {
        k = max;
    }
    if (k) {
        link_fetch(z,
                   job_vert ? job_x : job_x + job_fetched,
                   job_vert ? job_y + job_fetched : job_y,
                   job_vert, k, job_buf + job_fetched);
        job_fetched += k;
    }
}

/* 取得済みのマスを最大 max マスぶんキューに積む */
static void stream_cells(unsigned char max)
{
    while (max-- && job_done < job_fetched) {
        set_flag(road_too, job_sx, job_sy, job_buf[job_done] & F_ROAD_TOO);
        set_flag(rail_too, job_sx, job_sy, job_buf[job_done] & F_RAIL_TOO);
        queue_cell(job_sx, job_sy, job_buf[job_done] & T_ID_MASK);
        ++job_done;
        if (job_vert) {
            if (++job_sy == RING_H) {
                job_sy = 0;
            }
        } else {
            job_sx = (job_sx + 1) & (RING_W - 1);
        }
    }
}

/* 通行可否の判定要求と足元の駅判定を処理する。vblank 内で呼ぶ。 */
static void probe_run(void)
{
    unsigned char t;
    unsigned addr;

    if (probe == PROBE_REQ) {
        PPU_ADDR = probe_addr >> 8;
        PPU_ADDR = (unsigned char)probe_addr;
        t = PPU_DATA;                   /* 1 回目は読み捨て */
        t = PPU_DATA >> 2;
        /* とりあえず岩山・水 (海) 以外はすべて通行可 */
        probe = (t == T_ROCK || t == T_WATER) ? PROBE_BLOCKED : PROBE_OK;
    }
    if (st_check == 1) {
        addr = cell_addr(cx & (RING_W - 1), sy_slot);
        PPU_ADDR = addr >> 8;
        PPU_ADDR = (unsigned char)addr;
        t = PPU_DATA;                   /* 1 回目は読み捨て */
        t = PPU_DATA >> 2;
        st_is_station = (t == T_STATION || t == T_SHINKANSEN || t == T_AIRPORT || t == T_PASA || t == T_IC);
        st_check = 2;
    }
}

/* vblank 内で呼ぶ */
static void apply_scroll(void)
{
    unsigned char x = PPU_STATUS;
    unsigned char ctrl = 0x88 | (scr_x >> 8), sy = scr_y;
    if (scr_y >= 240) {
        ctrl |= 2;
        sy = scr_y - 240;
    }
    PPU_CTRL = ctrl;
    PPU_SCROLL = (unsigned char)scr_x;
    PPU_SCROLL = sy;
}

/* 画面上の 8x8 タイル座標 (col, row) → リング上のタイル座標と VRAM アドレス */
static unsigned screen_tile_addr(unsigned char col, unsigned char row, unsigned char *out_tx, unsigned char *out_ty)
{
    unsigned char tx = ((scr_x >> 3) + col) & 63;
    unsigned char ty = (scr_y >> 3) + row;
    unsigned char nt;

    if (ty >= 60) {
        ty -= 60;
    }
    if (out_tx) *out_tx = tx;
    if (out_ty) *out_ty = ty;
    nt = tx >> 5;
    if (ty >= 30) {
        nt |= 2;
        ty -= 30;
    }
    return 0x2000 + ((unsigned)nt << 10) + ((unsigned)ty << 5) + (tx & 31);
}

/* ウィンドウが覆う各タイルの文字・枠・カーソルを返す (引数最小・高速) */
static unsigned char menu_tile(unsigned char is_warp, unsigned char ry, unsigned char rx)
{
    unsigned char w_last = is_warp ? (WARP_W - 1) : (CMD_W - 1);
    unsigned char h_last = is_warp ? (WARP_H - 1) : (CMD_H - 1);
    unsigned char cur = is_warp ? warp_cursor : 0;
    unsigned char idx;

    if (ry == 0) {
        if (rx == 0)      return T_CH_BOX_TL;
        if (rx == w_last) return T_CH_BOX_TR;
        return T_CH_BOX_T;
    }
    if (ry == h_last) {
        if (rx == 0)      return T_CH_BOX_BL;
        if (rx == w_last) return T_CH_BOX_BR;
        return T_CH_BOX_B;
    }
    if (rx == 0)      return T_CH_BOX_L;
    if (rx == w_last) return T_CH_BOX_R;
    if (rx == 1)      return ((unsigned char)(ry - 1) == cur) ? T_CH_CURSOR : T_CH_SPACE;

    idx = rx - 2;
    if (!is_warp) {
        if (ry == 1 && idx < 3) return str_idou[idx];
    } else if (ry == 1) {
        if (idx < 7) return str_tokyo[idx];
    } else if (ry == 2) {
        if (idx < 8) return str_kamihoshikawa[idx];
    }
    return T_CH_SPACE;
}

/* queue[] を流用した事前計算バッチ (1 件 = 8B、最大 4 件 = 32B <= 66B。BSS 増加 0)
 * 実際の PPU 読み書きは src/ppu.s の flush_menu_open() / flush_menu_close() で高速に実行 */
#define MBATCH_MAX 4
#define MREC       8

static void menu_open_window(unsigned char is_warp)
{
    unsigned char x = is_warp ? WARP_X : CMD_X;
    unsigned char y = is_warp ? WARP_Y : CMD_Y;
    unsigned char w = is_warp ? WARP_W : CMD_W;
    unsigned char h = is_warp ? WARP_H : CMD_H;
    unsigned char *saved = menu_saved;
    unsigned char sidx[MBATCH_MAX];
    unsigned char ry, rx, tx, ty, nt, lx, ly, ab, sh;
    unsigned char n = 0, i;
    unsigned addr, aaddr;
    unsigned char *q;

    for (ry = 0; ry < h; ++ry) {
        for (rx = 0; rx < w; ++rx) {
            addr = screen_tile_addr(x + rx, y + ry, &tx, &ty);
            nt = tx >> 5;
            lx = tx & 31;
            ly = ty;
            if (ty >= 30) {
                nt |= 2;
                ly = ty - 30;
            }
            ab = ((ly >> 2) << 3) + (lx >> 2);
            sh = ((ly & 2) << 1) | (lx & 2);
            aaddr = 0x23C0 + ((unsigned)nt << 10) + ab;

            q = queue + n * MREC;
            q[0] = addr >> 8;
            q[1] = (unsigned char)addr;
            q[2] = menu_tile(is_warp, ry, rx);
            q[3] = aaddr >> 8;
            q[4] = (unsigned char)aaddr;
            q[5] = (unsigned char)~(3 << sh);
            q[6] = (unsigned char)(2 << sh);
            q[7] = 0;
            sidx[n] = ry * w + rx;
            ++n;

            if (n == MBATCH_MAX || (ry == (unsigned char)(h - 1) && rx == (unsigned char)(w - 1))) {
                queue_n = n;
                wait_vblank();
                flush_menu_open();
                apply_scroll();
                for (i = 0; i < n; ++i) {
                    saved[sidx[i]] = queue[i * MREC + 7];
                }
                n = 0;
            }
        }
    }
}

/* 退避したタイルと attr_shadow の属性を VRAM に書き戻す (vblank 外で事前計算) */
static void menu_close_window(unsigned char is_warp)
{
    unsigned char x = is_warp ? WARP_X : CMD_X;
    unsigned char y = is_warp ? WARP_Y : CMD_Y;
    unsigned char w = is_warp ? WARP_W : CMD_W;
    unsigned char h = is_warp ? WARP_H : CMD_H;
    const unsigned char *saved = menu_saved;
    unsigned char ry, rx, tx, ty, nt, lx, ly, ab;
    unsigned char n = 0;
    unsigned addr, aaddr;
    unsigned char *q;

    for (ry = 0; ry < h; ++ry) {
        for (rx = 0; rx < w; ++rx) {
            addr = screen_tile_addr(x + rx, y + ry, &tx, &ty);
            nt = tx >> 5;
            lx = tx & 31;
            ly = ty;
            if (ty >= 30) {
                nt |= 2;
                ly = ty - 30;
            }
            ab = ((ly >> 2) << 3) + (lx >> 2);
            aaddr = 0x23C0 + ((unsigned)nt << 10) + ab;

            q = queue + n * MREC;
            q[0] = addr >> 8;
            q[1] = (unsigned char)addr;
            q[2] = saved[ry * w + rx];
            q[3] = aaddr >> 8;
            q[4] = (unsigned char)aaddr;
            q[5] = attr_shadow[(nt << 6) + ab];
            ++n;

            if (n == MBATCH_MAX || (ry == (unsigned char)(h - 1) && rx == (unsigned char)(w - 1))) {
                queue_n = n;
                wait_vblank();
                flush_menu_close();
                apply_scroll();
                n = 0;
            }
        }
    }
}

static unsigned char station_tile(unsigned char ry, unsigned char rx, unsigned char w_last)
{
    unsigned char idx;
    if (ry == 0) {
        if (rx == 0)      return T_CH_BOX_TL;
        if (rx == w_last) return T_CH_BOX_TR;
        return T_CH_BOX_T;
    }
    if (ry == (ST_H - 1)) {
        if (rx == 0)      return T_CH_BOX_BL;
        if (rx == w_last) return T_CH_BOX_BR;
        return T_CH_BOX_B;
    }
    if (rx == 0)      return T_CH_BOX_L;
    if (rx == w_last) return T_CH_BOX_R;
    idx = rx - 1;
    return (idx < st_len) ? st_buf[idx] : T_CH_SPACE;
}

static void station_show(void)
{
    unsigned char w = st_len + 2;
    unsigned char w_last;
    unsigned char sidx[MBATCH_MAX];
    unsigned char ry, rx, tx, ty, nt, lx, ly, ab, sh;
    unsigned char n = 0, i;
    unsigned addr, aaddr;
    unsigned char *q;

    if (w & 1) {
        ++w;                        /* 属性ブロック (2x2) の境界に揃える */
    }
    w_last = w - 1;
    for (ry = 0; ry < ST_H; ++ry) {
        for (rx = 0; rx < w; ++rx) {
            addr = screen_tile_addr(ST_X + rx, ST_Y + ry, &tx, &ty);
            nt = tx >> 5;
            lx = tx & 31;
            ly = ty;
            if (ty >= 30) {
                nt |= 2;
                ly = ty - 30;
            }
            ab = ((ly >> 2) << 3) + (lx >> 2);
            sh = ((ly & 2) << 1) | (lx & 2);
            aaddr = 0x23C0 + ((unsigned)nt << 10) + ab;

            q = queue + n * MREC;
            q[0] = addr >> 8;
            q[1] = (unsigned char)addr;
            q[2] = station_tile(ry, rx, w_last);
            q[3] = aaddr >> 8;
            q[4] = (unsigned char)aaddr;
            q[5] = (unsigned char)~(3 << sh);
            q[6] = (unsigned char)(2 << sh);
            q[7] = 0;
            sidx[n] = ry * w + rx;
            ++n;

            if (n == MBATCH_MAX || (ry == (ST_H - 1) && rx == w_last)) {
                queue_n = n;
                wait_vblank();
                flush_menu_open();
                apply_scroll();
                for (i = 0; i < n; ++i) {
                    menu_saved[sidx[i]] = queue[i * MREC + 7];
                }
                n = 0;
            }
        }
    }
    st_shown_w = w;
}

static void station_hide(void)
{
    unsigned char w = st_shown_w;
    unsigned char w_last = w - 1;
    unsigned char ry, rx, tx, ty, nt, lx, ly, ab;
    unsigned char n = 0;
    unsigned addr, aaddr;
    unsigned char *q;

    if (!w) {
        return;
    }
    for (ry = 0; ry < ST_H; ++ry) {
        for (rx = 0; rx < w; ++rx) {
            addr = screen_tile_addr(ST_X + rx, ST_Y + ry, &tx, &ty);
            nt = tx >> 5;
            lx = tx & 31;
            ly = ty;
            if (ty >= 30) {
                nt |= 2;
                ly = ty - 30;
            }
            ab = ((ly >> 2) << 3) + (lx >> 2);
            aaddr = 0x23C0 + ((unsigned)nt << 10) + ab;

            q = queue + n * MREC;
            q[0] = addr >> 8;
            q[1] = (unsigned char)addr;
            q[2] = menu_saved[ry * w + rx];
            q[3] = aaddr >> 8;
            q[4] = (unsigned char)aaddr;
            q[5] = attr_shadow[(nt << 6) + ab];
            ++n;

            if (n == MBATCH_MAX || (ry == (ST_H - 1) && rx == w_last)) {
                queue_n = n;
                wait_vblank();
                flush_menu_close();
                apply_scroll();
                n = 0;
            }
        }
    }
    st_shown_w = 0;
}

static void menu_draw_cursor(unsigned char x, unsigned char y, unsigned char row, unsigned char on)
{
    unsigned addr = screen_tile_addr(x + 1, y + 1 + row, 0, 0);
    unsigned char dummy;
    wait_vblank();
    dummy = PPU_STATUS;
    (void)dummy;
    PPU_ADDR = addr >> 8;
    PPU_ADDR = (unsigned char)addr;
    PPU_DATA = on ? T_CH_CURSOR : T_CH_SPACE;
    apply_scroll();
}

static void update_menu(unsigned char pad)
{
    unsigned char pressed = pad & (unsigned char)~prev_pad;

    prev_pad = pad;
    if (menu_state == MENU_CMD) {
        if (pressed & PAD_A) {
            menu_close_window(0);
            warp_cursor = 0;
            menu_open_window(1);
            menu_state = MENU_WARP;
        } else if (pressed & PAD_B) {
            menu_close_window(0);
            menu_state = MENU_NONE;
            st_check = 1;           /* 駅上なら駅名を再表示 */
        }
    } else if (menu_state == MENU_WARP) {
        if (pressed & PAD_UP) {
            menu_draw_cursor(WARP_X, WARP_Y, warp_cursor, 0);
            warp_cursor = (warp_cursor == 0) ? (WARP_COUNT - 1) : (warp_cursor - 1);
            menu_draw_cursor(WARP_X, WARP_Y, warp_cursor, 1);
        } else if (pressed & PAD_DOWN) {
            menu_draw_cursor(WARP_X, WARP_Y, warp_cursor, 0);
            warp_cursor = (warp_cursor + 1 == WARP_COUNT) ? 0 : (warp_cursor + 1);
            menu_draw_cursor(WARP_X, WARP_Y, warp_cursor, 1);
        } else if (pressed & PAD_A) {
            fx = warp_fx[warp_cursor];
            fy = warp_fy[warp_cursor];
            menu_state = MENU_NONE;
            reload = 1;
        } else if (pressed & PAD_B) {
            menu_close_window(1);
            menu_open_window(0);
            menu_state = MENU_CMD;
        }
    }
}

/* ズームレベル別の乗り物パレット (index 1..14 = z17..z4〜1。色 1..3 を pal2 $3F19..$3F1B へ書く) */
static const unsigned char char_pal2[14][3] = {
    { 0x0F, 0x36, 0x21 }, /* z17 アスリート: 黒 肌 水色 */
    { 0x0F, 0x30, 0x16 }, /* z16 自転車: 黒 白 赤 */
    { 0x0F, 0x30, 0x28 }, /* z15 原動機付自転車: 黒 白 黄 */
    { 0x0F, 0x10, 0x16 }, /* z14 バイク: 黒 銀 赤 */
    { 0x0F, 0x10, 0x28 }, /* z13 黄色い重機: 黒 灰 黄 */
    { 0x0F, 0x30, 0x16 }, /* z12 車: 黒 白 赤 */
    { 0x0F, 0x30, 0x16 }, /* z11 パトカー: 黒 白 赤 */
    { 0x0F, 0x21, 0x24 }, /* z10 サイバーバイク: 黒 水色 ピンク */
    { 0x0F, 0x28, 0x16 }, /* z9  スーパーカー: 黒 黄 赤 */
    { 0x0F, 0x28, 0x30 }, /* z8  ヘリコプター: 黒 黄 白 */
    { 0x0F, 0x30, 0x21 }, /* z7  旅客機: 黒 白 水色 */
    { 0x0F, 0x10, 0x27 }, /* z6  戦闘機: 黒 灰 橙 */
    { 0x28, 0x30, 0x16 }, /* z5  ロケット: 黄 白 赤 */
    { 0x10, 0x21, 0x29 }, /* z4〜1 UFO: 銀 水色 黄緑 */
};

static unsigned char char_index(unsigned char zoom)
{
    if (zoom >= 18) return 0;
    if (zoom <= 4)  return 14;
    return (unsigned char)(18 - zoom);
}

/* 描画停止中 (PPU_MASK=0) に pal2 ($3F19..$3F1B) を現在のズームの乗り物色へ更新する */
static void update_char_palette(void)
{
    unsigned char idx = char_index(z);
    unsigned char tmp;
    if (idx == 0) {
        return;
    }
    --idx;
    tmp = PPU_STATUS;
    PPU_ADDR = 0x3F;
    PPU_ADDR = 0x19;
    PPU_DATA = char_pal2[idx][0];
    PPU_DATA = char_pal2[idx][1];
    PPU_DATA = char_pal2[idx][2];
}

static void draw_player(void)
{
    unsigned char moving = (ox | oy) != 0;
    signed char m = ox ? ox : oy;
    unsigned char idx = char_index(z);
    unsigned char frame, flip, tl, tr, bl, br, attr, py;

    if (idx == 0) {
        if (m < 0) {
            m = -m;
        }
        if (dir == DIR_DOWN || dir == DIR_UP) {
            frame = dir * 2 + moving;
            flip = moving && toggle;
        } else {
            frame = 4 + (moving && m > 8);
            flip = dir == DIR_LEFT;
        }
        tl = frame * 4;
        tr = tl + 1;
        bl = tl + 2;
        br = tl + 3;
        if (flip) {
            tl ^= 1; tr ^= 1; bl ^= 1; br ^= 1;
        }
        OAM[0] = PLAYER_Y;      OAM[1] = tl; OAM[2] = flip ? 0x40 : 0; OAM[3] = PLAYER_X;
        OAM[4] = PLAYER_Y;      OAM[5] = tr; OAM[6] = flip ? 0x40 : 0; OAM[7] = PLAYER_X + 8;
        OAM[8] = PLAYER_Y + 8;  OAM[9] = bl; OAM[10] = flip ? 0x41 : 1; OAM[11] = PLAYER_X;
        OAM[12] = PLAYER_Y + 8; OAM[13] = br; OAM[14] = flip ? 0x41 : 1; OAM[15] = PLAYER_X + 8;
        return;
    }

    frame = 6 + (idx - 1) * 3;
    if (dir == DIR_UP) {
        ++frame;
        flip = 0;
    } else if (dir == DIR_RIGHT) {
        frame += 2;
        flip = 0;
    } else if (dir == DIR_LEFT) {
        frame += 2;
        flip = 1;
    } else {
        flip = 0;
    }
    tl = frame * 4;
    tr = tl + 1;
    bl = tl + 2;
    br = tl + 3;
    if (flip) {
        tl ^= 1; tr ^= 1; bl ^= 1; br ^= 1;
    }
    attr = flip ? 0x42 : 0x02;      /* スプライト pal2 */
    py = (moving && toggle) ? (PLAYER_Y - 1) : PLAYER_Y;
    OAM[0] = py;      OAM[1] = tl; OAM[2] = attr; OAM[3] = PLAYER_X;
    OAM[4] = py;      OAM[5] = tr; OAM[6] = attr; OAM[7] = PLAYER_X + 8;
    OAM[8] = py + 8;  OAM[9] = bl; OAM[10] = attr; OAM[11] = PLAYER_X;
    OAM[12] = py + 8; OAM[13] = br; OAM[14] = attr; OAM[15] = PLAYER_X + 8;
}

/* 歩行を 1 フレーム進め、カメラ (スクロール) も同じだけ動かす */
static void advance(void)
{
    if (ox < 0)      { ox += STEP_PX; scr_x += STEP_PX; }
    else if (ox > 0) { ox -= STEP_PX; scr_x -= STEP_PX; }
    if (oy < 0)      { oy += STEP_PX; scr_y += STEP_PX; }
    else if (oy > 0) { oy -= STEP_PX; scr_y -= STEP_PX; }
    if (scr_x < 0) scr_x += RING_W * 16;
    if (scr_x >= RING_W * 16) scr_x -= RING_W * 16;
    if (scr_y < 0) scr_y += RING_H * 16;
    if (scr_y >= RING_H * 16) scr_y -= RING_H * 16;
}

/* sy_slot から d マス (-HALF_H..HALF_H) ずれた行の輪の位置 (0..RING_H-1) */
static unsigned char slot_off(signed char d)
{
    unsigned char t = sy_slot + RING_H + d;
    if (t >= 2 * RING_H) {
        return t - 2 * RING_H;
    }
    return t >= RING_H ? t - RING_H : t;
}

static void begin_step(unsigned char d)
{
    u32 step = 1UL << (Z_MAX - z);
    switch (d) {
    case DIR_UP:
        --cy; fy -= step; oy = 16;
        sy_slot = slot_off(-1);
        job_start(cx - HALF_W, cy - HALF_H, slot_off(-HALF_H), 0, 2 * HALF_W + 1);
        break;
    case DIR_DOWN:
        ++cy; fy += step; oy = -16;
        sy_slot = slot_off(1);
        job_start(cx - HALF_W, cy + HALF_H, slot_off(HALF_H), 0, 2 * HALF_W + 1);
        break;
    case DIR_LEFT:
        cx = (cx - 1) & world_mask; fx = (fx - step) & FULL_MASK; ox = 16;
        job_start(cx - HALF_W, cy - HALF_H, slot_off(-HALF_H), 1, 2 * HALF_H + 1);
        break;
    default:
        cx = (cx + 1) & world_mask; fx = (fx + step) & FULL_MASK; ox = -16;
        job_start(cx + HALF_W, cy - HALF_H, slot_off(-HALF_H), 1, 2 * HALF_H + 1);
        break;
    }
    toggle ^= 1;
}

static void update_player(unsigned char pad)
{
    unsigned char want = DIR_NONE, psx, psy;
    unsigned char pressed = pad & (unsigned char)~prev_pad;

    if (ox || oy) {
        advance();
        if (!(ox || oy)) {
            st_check = 1;           /* 1 マス歩き終わった */
        }
    }
    if (ox || oy) {
        return;                     /* 歩行中 */
    }

    if (pressed & PAD_A) {
        if (job_done >= job_n) {
            prev_pad = pad;
            probe = PROBE_NONE;
            if (st_shown_w) {
                station_hide();     /* menu_saved を共用するため先に消す */
            }
            cmd_cursor = 0;
            menu_open_window(0);
            menu_state = MENU_CMD;
            return;
        }
    }

    if (pad & PAD_SELECT) {
        if (!(prev_pad & PAD_UP) && (pad & PAD_UP) && z < Z_MAX) {
            ++z; reload = 1;
        } else if (!(prev_pad & PAD_DOWN) && (pad & PAD_DOWN) && z > Z_MIN) {
            --z; reload = 1;
        }
        prev_pad = pad;
        probe = PROBE_NONE;
        return;
    }

    if (pad & PAD_UP)         want = DIR_UP;
    else if (pad & PAD_DOWN)  want = DIR_DOWN;
    else if (pad & PAD_LEFT)  want = DIR_LEFT;
    else if (pad & PAD_RIGHT) want = DIR_RIGHT;

    prev_pad = pad;

    if (probe == PROBE_OK && want == probe_dir) {
        if (job_done < job_n) {
            return;                 /* 前のジョブが終わるまで待つ */
        }
        probe = PROBE_NONE;
        if (st_shown_w) {
            station_hide();
        }
        begin_step(want);
        advance();
        return;
    }
    probe = PROBE_NONE;
    if (want == DIR_NONE) {
        return;
    }
    dir = want;                     /* その場で向きだけ変える */
    probe_dir = want;
    if ((want == DIR_UP && cy == 0) || (want == DIR_DOWN && cy == world_mask)) {
        return;                     /* 極の先には進めない */
    }
    if (want == DIR_UP)         { psx = cx & (RING_W - 1);       psy = slot_off(-1); }
    else if (want == DIR_DOWN)  { psx = cx & (RING_W - 1);       psy = slot_off(1); }
    else if (want == DIR_LEFT)  { psx = (cx - 1) & (RING_W - 1); psy = sy_slot; }
    else                        { psx = (cx + 1) & (RING_W - 1); psy = sy_slot; }
    probe_addr = cell_addr(psx, psy);
    probe_cell = (unsigned)psy * RING_W + psx;
    probe = PROBE_REQ;
}

/* 中心の周り (19x17 マス) を描画停止中にまとめて描く */
static void init_world(void)
{
    signed char dy;
    unsigned char n;

    PPU_MASK = 0;
    for (dy = -HALF_H; dy <= HALF_H; ++dy) {
        job_start(cx - HALF_W, cy + dy, slot_off(dy), 0, 2 * HALF_W + 1);
        job_fetch(LINE_MAX);
        for (n = 0; n < 4; ++n) {
            stream_cells(QCELLS);
            flush_cells();
        }
    }
}

/* z, cx, cy から VRAM とスクロールを作り直して表示を始める */
static void reload_world(void)
{
    unsigned char i;

    PPU_MASK = 0;
    for (i = 0; i < sizeof road_too; ++i) {
        road_too[i] = 0;
        rail_too[i] = 0;
    }
    world_mask = (1UL << (z + 4)) - 1;
    cx = (fx >> (Z_MAX - z)) & world_mask;
    cy = (fy >> (Z_MAX - z)) & world_mask;
    sy_slot = cy % RING_H;
    ox = oy = 0;
    probe = PROBE_NONE;
    queue_n = 0;
    job_n = job_fetched = job_done = 0;
    scr_x = ((cx & (RING_W - 1)) * 16 + RING_W * 16 - PLAYER_X) & (RING_W * 16 - 1);
    scr_y = (sy_slot * 16 + RING_H * 16 - (PLAYER_Y + 1)) % (RING_H * 16);
    init_world();
    update_char_palette();
    draw_player();
    wait_vblank();
    apply_scroll();
    PPU_MASK = 0x1E;
    reload = 0;
    st_shown_w = 0;
    st_check = 1;
}

void main(void)
{
    unsigned char i;

    PPU_CTRL = 0;
    PPU_MASK = 0;
    i = PPU_STATUS;
    PPU_ADDR = 0x3F;
    PPU_ADDR = 0x00;
    for (i = 0; i < 32; ++i) {
        PPU_DATA = palette[i];
    }

    z = START_Z;
    fx = (u32)START_X << (Z_MAX - START_Z);
    fy = (u32)START_Y << (Z_MAX - START_Z);
    cx = START_X;
    cy = START_Y;
    dir = DIR_DOWN;
    PPU_CTRL = 0x88;                /* NMI 有効 / スプライトはパターンテーブル 1 */
    reload_world();

    for (;;) {
        wait_vblank();
        flush_cells();
        probe_run();
        apply_scroll();
        job_fetch(FETCH_PER_FRAME);
        stream_cells(CELLS_PER_FRAME);
        if (menu_state != MENU_NONE) {
            update_menu(read_pad());
        } else {
            if (st_check == 2) {
                st_check = 0;
                if (st_is_station) {
                    st_len = link_station(z, cx, cy, st_buf, ST_MAX);
                    if (st_len > 0) {
                        station_show();
                    }
                }
            }
            update_player(read_pad());
        }
        if (reload) {
            reload_world();
        }
        draw_player();
#ifdef PROFILE
        ++DBG(0);
        DBG(1) = cx; DBG(2) = cx >> 8; DBG(3) = cx >> 16; DBG(4) = cy; DBG(5) = cy >> 8; DBG(6) = cy >> 16; DBG(7) = z;
#endif
    }
}
