; vblank 内で呼ぶ高速な PPU 書き込み。

.export _flush_cells
.export _flush_menu_open
.export _flush_menu_close
.import _queue, _queue_n

; void flush_cells(void)
; queue[] の 11 バイトのレコードを queue_n 個ぶん PPU へ書き、queue_n を 0 にする。
;   +0,+1 アドレス, +2,+3 タイル / +4,+5 アドレス, +6,+7 タイル / +8,+9 アドレス, +10 属性
.segment "CODE"
_flush_cells:
    ldx _queue_n
    beq @done
    lda #0
    sta _queue_n
    tay
@loop:
    lda _queue+0,y
    sta $2006
    lda _queue+1,y
    sta $2006
    lda _queue+2,y
    sta $2007
    lda _queue+3,y
    sta $2007
    lda _queue+4,y
    sta $2006
    lda _queue+5,y
    sta $2006
    lda _queue+6,y
    sta $2007
    lda _queue+7,y
    sta $2007
    lda _queue+8,y
    sta $2006
    lda _queue+9,y
    sta $2006
    lda _queue+10,y
    sta $2007
    tya
    clc
    adc #11
    tay
    dex
    bne @loop
@done:
    rts

; void flush_menu_open(void)
; queue[] の 8 バイトのレコードを queue_n 個ぶん処理する (vblank 内で呼ぶ)。
;   +0,+1 タイル VRAM アドレス, +2 書き込むタイル,
;   +3,+4 属性 VRAM アドレス, +5 attr_mask, +6 attr_val,
;   +7 元タイル (読み戻し結果をここに格納)
_flush_menu_open:
    ldx _queue_n
    beq @done
    lda #0
    sta _queue_n
    bit $2002
    tay
@loop:
    lda _queue+0,y
    sta $2006
    lda _queue+1,y
    sta $2006
    lda $2007           ; 読み捨て
    lda $2007
    sta _queue+7,y

    lda _queue+0,y
    sta $2006
    lda _queue+1,y
    sta $2006
    lda _queue+2,y
    sta $2007

    lda _queue+3,y
    sta $2006
    lda _queue+4,y
    sta $2006
    lda $2007           ; 読み捨て
    lda $2007
    and _queue+5,y
    ora _queue+6,y
    pha
    lda _queue+3,y
    sta $2006
    lda _queue+4,y
    sta $2006
    pla
    sta $2007

    tya
    clc
    adc #8
    tay
    dex
    bne @loop
@done:
    rts

; void flush_menu_close(void)
; queue[] の 8 バイトのレコードを queue_n 個ぶん書き戻す (vblank 内で呼ぶ)。
;   +0,+1 タイル VRAM アドレス, +2 復元タイル,
;   +3,+4 属性 VRAM アドレス, +5 復元属性
_flush_menu_close:
    ldx _queue_n
    beq @done
    lda #0
    sta _queue_n
    bit $2002
    tay
@loop:
    lda _queue+0,y
    sta $2006
    lda _queue+1,y
    sta $2006
    lda _queue+2,y
    sta $2007

    lda _queue+3,y
    sta $2006
    lda _queue+4,y
    sta $2006
    lda _queue+5,y
    sta $2007

    tya
    clc
    adc #8
    tay
    dex
    bne @loop
@done:
    rts
