# nes-game

cc65 でビルドする NES (ファミコン) 用ゲームのプロジェクト。現状は、地図サーバーから z/x/y で地形を受け取って歩き回る世界地図デモ (サーバーがなくても ROM 内の生成で動く)。

## 必要なもの

- [cc65](https://cc65.github.io/) (`cl65` / `ca65` / `ld65`)
- GNU Make
- [Bun](https://bun.sh/) (地図サーバーと CHR 生成。`bun install` で型定義と TypeScript を入れる)
- エミュレータ: [Mesen](https://github.com/SourMesen/Mesen2/releases) (任意。未インストールならデフォルトのアプリで開く)
- サウンド作成: [FamiStudio](https://famistudio.org/) (任意)

cc65 のインストール (macOS):

```sh
brew install cc65
```

必要なツールが揃っているかは次のコマンドで確認できる。

```sh
make doctor
```

## ビルド

```sh
make
```

`build/` に次のファイルが生成される。

- `build/field.nes` : ROM
- `build/field.dbg` : Mesen 用デバッグシンボル

## 起動

```sh
make run
```

ROM をビルドしたうえで、Mesen があれば Mesen で、なければ `.nes` に関連付けられたデフォルトのアプリで開く。
Mesen は `/Applications` または `~/Applications` から探す。

手動で起動する場合は、エミュレータで `build/field.nes` を開く。

## 操作

### 本ゲームの操作方法

- **十字キー**: 東西南北に 1 マスずつ移動（向いている方向と違うキーを押すと、まずその場で向きを変えます）
- **Select + ↑**: ズームイン（`z` を +1、上限 `z=18`）
- **Select + ↓**: ズームアウト（`z` を -1、下限 `z=1`）
  - Select を押している間は移動・向き変更を行いません
- **通行可否**: 草原・森・山・砂・道路・駅・空港・アスファルトは通行可。岩山・水・建物・湿地、および z14 以上の線路（道路も重なるマス・踏切は通行可）は通行不可。極の先 (y の範囲外) には進めません
- 画面はプレイヤーを中心に滑らかにスクロールします

### Mesen のキーボード対応（既定）

| NES ボタン | キーボード | 備考 |
| --- | --- | --- |
| 十字キー (↑ / ↓ / ← / →) | 矢印キー (`↑` / `↓` / `←` / `→`) | 移動・ズーム操作 |
| Select | `Q` | ズーム操作時に押しながら `↑` / `↓` |
| Start | `W` | 未使用 |
| A | `S` | 未使用 |
| B | `A` | 未使用 |

※ 設定によって異なる場合があります。Mesen の **Settings → NES → Input**（Port 1 の **Setup**）から確認・変更できます。

## 座標と地図サーバー

- 世界の 1 辺は 2^(z+4) マス (1 タイル = 16x16 マス)。座標は 24bit (3 バイト) + z で持つ。x は経度方向に巻き戻る。
- NES は z、タイル x/y、タイル内のマス位置、方向と長さを送り、地形 ID の並びを受け取る (仕様は `server/mapserver.ts` の先頭)。
- 通信はコントローラポート 2 の同期式シリアル (`src/link.c`)。`$4017` の読み出しがクロックで、
  NES から相手へはラッチ線 (`$4016` bit0)、相手から NES へは D0 で送る。ボーレートの調整は要らない。
  実機では Raspberry Pi Pico がこの相手になる想定 (Pico と Pi は USB シリアル / TCP)。
- 応答がなければ ROM 内の手続き生成 (`src/worldgen.c`) に自動で切り替わる。

### エミュレータでサーバーにつなぐ

1. Mesen のスクリプトウィンドウの設定で "Allow network access" を有効にする (一度だけ)。
2. `make server` でサーバーを起動する。
3. 別ターミナルで `make bridge` を実行する。`mesen/bridge.lua` がシリアルを TCP に中継する。

### 起動位置を変える

ROM の起動位置は、`data/start.json` (`data/` は `.gitignore` なのでコミットされない) に緯度経度で書く。
`make` がこれから `build/start.h` を作って ROM に埋め込む。ファイルがなければ東京 (z=10)。

```json
{ "lat": 35.6812, "lon": 139.7671, "z": 14 }
```

`z` は省略できる (既定 10、1〜18)。書き換えたら `make` (または `make bridge`) で ROM が作り直される。
ひな形は `cfg/start.example.json`。

`make test` でサーバーのテストを実行する。`make preview` は、見栄えの確認ページ (航空写真と地図の並置、タイル一覧) を作ってブラウザで開く
(地図の見え方が変わる変更は、生成・反映の前に必ずこれで確認する。手順は `doc/process-visual-review.md`)。`data/world.sqlite` (形式は `server/worlddb.ts`、
`doc/map-spec.md` の 5 章) があれば実際の地図 (`server/osmsource.ts`)、なければ
`server/mapserver.ts` のノイズで作った仮の世界を返す。`--db` でファイルを指定できる。

`data/world.sqlite` は Bun だけで作れる (osmium / GDAL 不要)。入力は OSM の pbf (Geofabrik) と
国土地理院の標高タイル (`dem_png` z14) だけ。陸と海は pbf の海岸線 (`natural=coastline`) から作る。

```
bun server/build_world.ts check          # 入力が揃っているか
bun server/download.ts all kanto --bbox 139.6,35.6,139.9,35.8
bun server/build_world.ts build --bbox 139.6,35.6,139.9,35.8 --pbf data/osm/kanto-latest.osm.pbf
```

データの出典: © OpenStreetMap contributors (ODbL)、国土地理院。`world.sqlite` は OSM の派生データベースになるので、
配布するときは ODbL の条件に従う。

## 仕組み

- VRAM は垂直ミラー (2 画面横並び / 32x15 マスの輪)。歩くたびに進行方向の端の 1 行/列だけを描き足す。
  拡張 VRAM は不要なため、一般的な Mapper 0 (NROM-256) 対応のフラッシュカートリッジ・互換機で動作する。
- vblank の時間は短いので、描画内容は vblank の外でキュー (`queue`) に積み、vblank では `src/ppu.s` の `flush_cells` で一気に書く。
- タイル絵は `gfx/gen_chr.ts` で `gfx/tiles.chr` に生成する (`make` が自動で実行)。

## クリーン

```sh
make clean
```

## make ターゲット一覧

| ターゲット | 内容 |
| --- | --- |
| `make` / `make all` | ROM とデバッグシンボルをビルド |
| `make run` | ビルドしてエミュレータで起動 |
| `make clean` | `build/` と `src/*.o` を削除 |
| `make doctor` | 推奨ツールの導入状況を確認 |

使用するツールは変数で差し替えできる (例: `make CL65=/path/to/cl65`)。

## ディレクトリ構成

```
.
├── Makefile      ビルド定義
├── server/       地図サーバー (TypeScript + Bun、依存パッケージなし) とテスト
├── mesen/        Mesen 用ブリッジ (bridge.lua)
├── cfg/          リンカ設定 (field.cfg)
├── src/          crt0.s (起動) / main.c (ゲーム本体) / ppu.s (PPU 書き込み) / link.c (地図サーバーとの通信) / worldgen.c (地形生成) / chr.s (CHR 取り込み)
├── gfx/          gen_chr.ts と生成された tiles.chr
├── audio/        サウンド素材 (FamiStudio の出力など)
├── build/        ビルド成果物 (git 管理外)
└── .vscode/      エディタ設定 (VS Code / Cursor)
```

## エディタ

VS Code / Cursor を想定している。

- 推奨拡張: `tlgkccampbell.code-ca65` (ca65 アセンブラのシンタックスハイライト)
- ビルドタスク: `Cmd+Shift+B` で `make` を実行
