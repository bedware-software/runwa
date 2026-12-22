"""Free3 V0.14 patch builder: stock app.bin (decrypted) -> patched app.bin + listing.

What the patch does (all code lives where five source-path strings used to be; those strings are only printed in
boot log lines and now read as empty):
  1. long press and double click run their own stored settings (stock stores them and never reads them);
  2. the factory hold action of button 3 (Win+L / Home) is not sent any more;
  3. USB/BLE config: a new multi-packet message always starts at offset 0; the stored click-length table is reloaded
     before a command is handled; lengths of double / long settings go to one spare table entry instead of
     overwriting the file-system state that follows the table (stock bug);
  4. F13..F24 can be sent (key table + keyboard usage limit of the first report map);
  5. (v2) {"o":"get","t":"k<button 1..3><0 double / 1 long / 2 click>"} answers with that stored setting as it is,
     or "{}" when the slot is empty, over USB or Bluetooth, the way the stock get answers go.
usage: patch.py <stock app.bin> <out app.bin> [listing.txt]
"""
import sys
import asm

BASE = asm.BASE
A1, A2, G, S = 0x1E22DF0, 0x1E26DE0, 0x12E10, 0x11980
A1F = A1 - BASE           # file offset of A1
BUF = G + 4008            # 0x13db8, the 1024-byte JSON buffer
TABLE = G + 948           # 0x131c4, RAM table of setting lengths; entries 0..8 are the clicks (VM id 9, 18 bytes)
STATE = G + 966           # 0x131d6 = table entries 9..11, free once the double / long lengths use entry 13
SCRATCH = 13              # table entry (0x131de) that takes the length of every double / long setting
PRESSED = G + 140         # per-IO-key "is down" flag (index 0, 1, 3 = buttons 1, 2, 3)
COUNT = G + 144           # per-IO-key scan counter while down: 1, 2, .. 101, 2, .. (one scan = 5 ms)
REGION = (0x299B2, 0x29D36)                       # five __FILE__ strings, 0x29d36 = last terminator (kept)
STRING_STARTS = (0x299B2, 0x29A5C, 0x29B0C, 0x29BBD, 0x29C73)
RESERVED = [s & ~1 for s in STRING_STARTS]        # these words must be 0x0000 (nop) so every string reads as ""
MAGIC = 90
TICK_MS = 10
LONG_SCANS = 75           # 375 ms, the same as the stock long press of the standard key driver
DOUBLE_TICKS = 30         # 300 ms to press again
BOUNCE_TICKS = 2          # a press sooner than this after the release is contact bounce
WAIT_TICKS = 100          # at most 1 s for the previous button's macro to finish

# state bytes: +0 phase (0 idle, 1 held, 2 released / waiting for the second press, 3 another button waits for
# the macro), +1 magic, +2 button, +3 generation, +4 ticks, +5 flags (bit 0 long setting, bit 1 double setting)
SRC = f"""
; ===== load_slot(r0 = button 1..3, r1 = 0 double / 1 long) -> r0 = 1 when the slot holds a JSON setting
load_slot:
    r2 = {S}
    r2 = b[r2+3] (u)                  ; slider position: 4 = P, 5 = M, 6 = R
load_at:                              ; the same for the position in r2
    [--sp] = {{rets, r7-r4}}
    r7 = r2
    r4 = r0
    r5 = r1
    r6 = {BUF}
    r0 = r6
    r1 = 0
    r2 = 1024
    call @A:0x2117f80                 ; memset(buffer, 0, 1024)
    r0 = r5 + r5
    r0 += r5
    r0 += r4
    r0 += -1                          ; kind * 3 + button - 1
    r1 = &idtab
    r0 = h[r1+r0<<1] (u)              ; offset of the stock VM-id table for this slot
    r0 += r7
    r1 = {A1}
    r0 = b[r0+r1] (u)                 ; VM id, the same table the stock writer uses
    if (r0 == 0) goto @ls_no
    r1 = r6
    r2 = 1023
    call @0x9532                      ; read the record (returns at most the stored length)
    r0 = b[r6+0] (u)
    if (r0 == 123) goto @ls_yes
ls_no:
    r0 = 0
    {{pc, r7-r4}} = [sp++]
ls_yes:
    r0 = 1
    {{pc, r7-r4}} = [sp++]
idtab:
    .half 452, 494, 473, 487, 501, 515    ; double 1, 2, 3; long 1, 2, 3
    .half 410, 424, 438                   ; click 1, 2, 3 (only get_slot asks for them)

; ===== run_loaded(r0 = button): the buffer holds a setting; run it through the stock click code.
; Same frame and registers as the stock click handler 0x19c4e, entered after its "e == click" test.
run_loaded:
    [--sp] = {{rets, r15-r4}}
    sp += -4
    r8 = r0
    r5 = {A2}
    r6 = {G}
    r9 = {S}
    r7 = {A1}
    r4 = r6 + 4008
    call @0x19214                     ; parse the JSON
    r0 = [r6+300]
    if (r0 == 0) goto @rl_exit        ; not JSON: nothing was allocated
    r0 = [r6+312]
    if (r0 == 0) goto @rl_clean       ; no "k"
    r0 = [r0+20]
    if (r0 != r8) goto @rl_clean      ; "k" is not this button (also the LED setting, k = 101)
    r0 = [r6+296]
    if (r0 == 0) goto @rl_clean       ; no "m"
    r0 = [r6+308]
    if (r0 == 0) goto @rl_clean       ; no "e"
    r0 = [r6+304]
    if (r0 == 0) goto @rl_clean       ; no "v"
    r0 = [r6+316]
    if (r0 == 0) goto @rl_clean       ; no "r" (keyboard and mouse need it, other modes do nothing)
    r0 = [r6+296]
    r0 = [r0+16]
    r1 = {A1 + 1061}
    call @A:0x2117f84                 ; m == "keyboard"?
    if (r0 != 0) goto @rl_go
    r0 = b[r6+32] (u)
    if (r0 == 0) goto @rl_clean       ; keyboard without steps
rl_go:
    if (r8 == 3) goto @rl_k3
    if (r8 == 2) goto @rl_k2
    goto @0x19d6e                     ; button 1: k check, keyboard / mouse / clip, cleanup, return
rl_k2:
    goto @0x19e24
rl_k3:
    goto @0x19ee2
rl_clean:
    goto @0x1a7c6                     ; stock cleanup: free the tree, reload the LED setting, return
rl_exit:
    goto @0x1a802                     ; stock epilogue

; ===== key_type 1 (LONG) and 4 (DOUBLE) of the key-event handler 0x1a9a4, entered through its jump table.
; r4 = button, r6 = A2, r7 = A1, r8 = G, r9 = S, frame of 0x1a9a4.
l_long:
    if (r4 != 3) goto @ev_exit
    r0 = 3
    r1 = 1
    call @load_slot
    if (r0 != 0) goto @ev_run3
    goto @0x1aa02                     ; no long setting: stock code
l_double:
    if (r4 != 3) goto @ev_exit
    r0 = 3
    r1 = 0
    call @load_slot
    if (r0 != 0) goto @ev_run3
    goto @0x1ab9a                     ; no double setting: stock code
ev_run3:
    r0 = 3
    call @run_loaded
ev_exit:
    goto @0x1b22e                     ; stock epilogue of 0x1a9a4

; ===== key_type 0 (CLICK). Buttons 1 and 2 (and 3 with a custom click) fire the click at press time and
; never produce LONG / DOUBLE, so a button that has such a setting is tracked here with a timer.
l_click:
    if (r4 == 0) goto @ev_orig        ; key value 0 is not a button
    r0 = r4 + -1
    if (r0 > 2) goto @ev_orig         ; not buttons 1..3
    r10 = {STATE}
    r0 = b[r10+1] (u)
    if (r0 != {MAGIC}) goto @ck_idle
    r11 = b[r10+0] (u)
    if (r11 == 0) goto @ck_idle
    if (r11 > 3) goto @ck_idle
    if (r11 == 3) goto @ev_exit       ; another press is already waiting for a macro: drop this one
    r0 = b[r10+2] (u)
    if (r0 != r4) goto @ck_other
    if (r11 == 1) goto @ck_idle       ; the tracked button again while held (bounce): track it afresh
    r0 = b[r10+4] (u)
    if (r0 >= {BOUNCE_TICKS}) goto @ck_double
    r0 = 1
    b[r10+0] = r0                     ; bounce right after the release: it is still held
    goto @ev_exit
ck_double:
    r0 = 0
    b[r10+0] = r0
    r0 = r4
    r1 = 0
    call @load_slot
    if (r0 == 0) goto @ev_orig
    r0 = r4
    call @run_loaded                  ; double click
    goto @ev_exit
ck_other:
    r12 = r0                          ; another button was being tracked: its click goes out now,
    r0 = 3
    b[r10+0] = r0                     ; and this press is replayed by the timer when that macro is over
    b[r10+2] = r4
    r0 = 0
    b[r10+4] = r0
    r0 = r12
    call @0x19c4e
    goto @ev_exit
ck_idle:
    r0 = 0
    b[r10+0] = r0
    if (r4 != 3) goto @ck_fast
    r0 = b[r8+148] (u)
    if ((r0 & 1) == 0) goto @ev_orig  ; button 3 through the standard scanner: LONG / DOUBLE come as events
ck_fast:
    r0 = r4
    r1 = 1
    call @load_slot
    r11 = r0                          ; bit 0: long setting
    r0 = r4
    r1 = 0
    call @load_slot
    r0 = r0 + r0
    r11 = r11 + r0                    ; bit 1: double setting
    if (r11 == 0) goto @ev_orig       ; neither: stock click, unchanged
    r0 = 1
    b[r10+0] = r0                     ; phase: held
    r0 = {MAGIC}
    b[r10+1] = r0
    b[r10+2] = r4
    r0 = b[r10+3] (u)
    r0 += 1
    b[r10+3] = r0                     ; new generation: an older timer chain stops by itself
    r0 = 0
    b[r10+4] = r0
    b[r10+5] = r11
    r0 = b[r10+3] (u)
    r1 = &poll
    r2 = {TICK_MS}
    call @0x7758
    goto @ev_exit
ev_orig:
    goto @0x1a9f8                     ; stock click

; ===== poll(r0 = generation): one-shot timer callback, re-armed while a button is tracked
poll:
    [--sp] = {{rets, r6-r4}}
    r4 = {STATE}
    r1 = b[r4+1] (u)
    if (r1 != {MAGIC}) goto @p_ret
    r1 = b[r4+3] (u)
    if (r1 != r0) goto @p_ret         ; superseded
    r5 = b[r4+2] (u)                  ; button
    r6 = b[r4+0] (u)                  ; phase
    if (r6 == 1) goto @p_held
    if (r6 == 2) goto @p_wait
    if (r6 == 3) goto @p_replay
    goto @p_ret
p_held:
    r0 = r5 + -1                      ; IO-key index: buttons 1, 2, 3 -> 0, 1, 3
    if (r5 != 3) goto @p_idx
    r0 = 3
p_idx:
    r6 = r0
    r1 = {PRESSED}
    r0 = b[r6+r1] (u)
    if (r0 == 0) goto @p_released
    r1 = b[r4+5] (u)
    if ((r1 & 1) == 0) goto @p_rearm  ; no long setting: just wait for the release
    r1 = {COUNT}
    r0 = b[r6+r1] (u)
    if (r0 < {LONG_SCANS}) goto @p_rearm
    r0 = 0
    b[r4+0] = r0
    r0 = r5
    r1 = 1
    call @load_slot
    if (r0 == 0) goto @p_ret
    r0 = r5
    call @run_loaded                  ; long press
    goto @p_ret
p_released:
    r1 = b[r4+5] (u)
    if ((r1 & 2) == 0) goto @p_click  ; no double setting: click on release
    r0 = 2
    b[r4+0] = r0
    r0 = 0
    b[r4+4] = r0
    goto @p_rearm
p_wait:
    r0 = b[r4+4] (u)
    r0 += 1
    b[r4+4] = r0
    if (r0 < {DOUBLE_TICKS}) goto @p_rearm
p_click:
    r0 = 0
    b[r4+0] = r0
    r0 = r5
    call @0x19c4e                     ; stock click of this button
    goto @p_ret
p_replay:
    r0 = b[r4+4] (u)
    r0 += 1
    b[r4+4] = r0
    if (r0 >= {WAIT_TICKS}) goto @p_go
    r1 = {G}
    r0 = [r1+320]
    if (r0 != 0) goto @p_rearm        ; a keyboard macro is still playing
    r0 = [r1+336]
    if (r0 != 0) goto @p_rearm        ; a mouse action is still playing
p_go:
    r0 = 0
    b[r4+0] = r0
    r0 = r5
    call @0xec4a                      ; the press that waited, through the stock press callback
    goto @p_ret
p_rearm:
    r0 = b[r4+3] (u)
    r1 = &poll
    r2 = {TICK_MS}
    call @0x7758
p_ret:
    {{pc, r6-r4}} = [sp++]

; ===== replaces "call memset" in the CDC receive routine when packet 1 of a message arrives (r1 = 0, r10 = G)
rx_first:
    h[r10+102] = r1                   ; assemble from offset 0 again
    goto @A:0x2117f80                 ; memset, returns to the receive routine

; ===== replaces "call 0x10d14" (JSON command handler) at its four call sites, r0 = message length
pre_handler:
    [--sp] = {{rets, r4}}
    r4 = r0
    r0 = 9
    r1 = {TABLE}
    r2 = 18
    call @0x9532                      ; reload the stored click lengths; untouched when there is no record
    r0 = r4
    {{rets, r4}} = [sp++]
    goto @0x10d14

; ===== replaces "call strcmp" in the "model" answer of get (0x12224), r0 = text of "t", r1 = "model";
; r9 = 0 USB / 1 Bluetooth, r8 = the Bluetooth connection. t = "k<button 1..3><0 double / 1 long / 2 click>":
; the stored setting of that slot (slider position as now) goes back as it is, "{{}}" when there is none.
; Returns 0 for "model" (stock answer follows), anything else skips it.
; (v4) A digit 0..7 after the kind asks for one piece of the record, bytes 128 * digit onwards, 128 at most: a
; Bluetooth answer longer than one packet is dropped by stock code (182 bytes on a Mac). Past the end: "{{}}".
get_slot:
    [--sp] = {{rets, r6-r4}}
    r4 = r0
    call @A:0x2117f84                 ; t == "model"?
    if (r0 == 0) goto @gs_ret
    r0 = b[r4+0] (u)
    if (r0 != 107) goto @gs_no        ; not "k..." (r0 may be 0 here: t = "")
    r5 = b[r4+3] (u)                  ; 0: the whole record; "0".."7": a piece
    if (r5 == 0) goto @gs_kind
    r0 = b[r4+4] (u)
    if (r0 != 0) goto @gs_no          ; longer than four characters
    r1 = r5 + -48
    if (r1 > 7) goto @gs_no
gs_kind:
    r1 = b[r4+2] (u)
    r1 += -48
    if (r1 > 2) goto @gs_no
    r0 = b[r4+1] (u)
    r0 += -49
    if (r0 > 2) goto @gs_no
    r0 += 1
    r2 = {S}
    r2 = b[r2+3] (u)
    r2 += -4
    if (r2 <= 2) goto @gs_pos
    r2 = 0                            ; (v3) no position yet (255: running from USB power): P, the one Runwa writes
gs_pos:
    r2 += 4
    call @load_at                     ; the buffer: the record, or zeros
    r4 = {BUF}
    r0 = r5 & 0xF                     ; 0 for the whole record
    r0 = r0 << 7
    r4 += r0
    r0 = r4
    call @A:0x2117f8c                 ; strlen
    r1 = r0
    if (r0 != 0) goto @gs_send
    r0 = 32123
    h[r4+0] = r0                      ; "{{}}"
    r1 = 2
gs_send:
    if (r5 == 0) goto @gs_out
    if (r1 <= 128) goto @gs_out
    r1 = 128
gs_out:
    r0 = r4
    if (r9 != 0) goto @gs_ble
    call @0x11ede                     ; USB: cdc write (data, length)
    goto @gs_no
gs_ble:
    r2 = r8
    call @0x11ea4                     ; Bluetooth: notify (data, length, connection)
gs_no:
    r0 = 1
gs_ret:
    {{pc, r6-r4}} = [sp++]
"""


def one(text, addr, labels):
    """encode a single instruction placed at file offset addr (for call-site patches)."""
    a = asm.Asm(addr)
    size, b, fid = a._enc(text, addr, dict(labels), 0)
    return b


def build(stock):
    img = bytearray(stock)
    notes = []

    def put(off, new, old, what):
        cur = bytes(img[off:off + len(new)])
        if cur != old:
            raise SystemExit(f'{what}: expected {old.hex()} at {off:#x}, found {cur.hex()}')
        img[off:off + len(new)] = new
        notes.append((off, old, bytes(new), what))

    # the region must still hold the five path strings
    for s in STRING_STARTS:
        if stock[s:s + 3] != b'D:\\':
            raise SystemExit(f'string start {s:#x}: unexpected content {stock[s:s+8]!r}')
    if stock[REGION[1]] != 0 or stock[REGION[0] - 1] != 0:
        raise SystemExit('region bounds are not string terminators')

    a = asm.Asm(REGION[0], RESERVED).src(SRC)
    code, labels, listing = a.build()
    end = REGION[0] + len(code)
    if end > REGION[1]:
        raise SystemExit(f'code too long: ends at {end:#x}, limit {REGION[1]:#x}')
    for w in RESERVED:
        if w < end and code[w - REGION[0]:w - REGION[0] + 2] != b'\0\0':
            raise SystemExit(f'reserved word {w:#x} is not a nop')
    # a reserved word is never executed: the code jumps over it, or it is the first word of the region
    flow = [(a, b, t) for a, b, t in listing if b]
    for w in RESERVED:
        k = next(i for i, (a, b, t) in enumerate(flow) if a == w)
        assert flow[k][2].startswith('.zero'), flow[k]
        j = k - 1
        while j >= 0 and flow[j][2].startswith('.zero'):
            j -= 1
        if j >= 0 and not flow[j][2].startswith('goto '):
            raise SystemExit(f'reserved word {w:#x} can be reached from {flow[j]}')
    put(REGION[0], code, bytes(stock[REGION[0]:end]), 'patch code (over source-path strings)')
    # string starts beyond the code keep their text: make them empty as well
    for s in STRING_STARTS:
        if s >= end:
            put(s, b'\0', bytes(stock[s:s + 1]), 'empty source-path string')

    # 1. jump table of the key-event handler 0x1a9a4 (halfword entries, target = table + 2 * entry)
    tb = 0x1A9E8
    for typ, lab, old in ((0, 'l_click', 0x0008), (1, 'l_long', 0x000D), (4, 'l_double', 0x00D9)):
        d = labels[lab] - tb
        assert d > 0 and d % 2 == 0 and d // 2 < 0x8000
        put(tb + 2 * typ, (d // 2).to_bytes(2, 'little'), old.to_bytes(2, 'little'), f'jump table: key_type {typ} -> {lab}')
    # 2. no factory hold action for button 3 (call 0x198e8 -> two nops)
    skip = one('goto 2', 0x1AC12, {})
    assert len(skip) == 2
    put(0x1AC12, skip + b'\0\0', bytes.fromhex('bfea69f6'), 'button 3 hold: factory action call skipped')
    # 3. CDC receive: first packet of a message
    put(0x123A8, one('call @rx_first', 0x123A8, labels), bytes.fromhex('98ea5a2d'), 'CDC receive: reset offset on packet 1')
    # 4. command handler call sites
    for site, old in ((0x12406, 'bfea85f4'), (0x12470, 'bfea50f4'), (0x1CC88, 'bfea44a0'), (0x1CE30, 'bfea709f')):
        put(site, one('call @pre_handler', site, labels), bytes.fromhex(old), 'command handler: reload click-length table first')
    # 4b. get: t = "k<button><kind>" answers with a stored setting (call strcmp in the "model" answer)
    put(0x12242, one('call @get_slot', 0x12242, labels), bytes.fromhex('98ea0f2e'), 'get: answer "k<button><kind>" with the stored setting')
    # 5. lengths of double / long settings: table entry 13 instead of entries 9..26 (14..26 lie outside the table)
    sc = bytes([SCRATCH]) * 3
    for off, old, what in ((459, '0f090c', 'double 1'), (466, '100a0d', 'double 2'), (480, '110b0e', 'double 3'),
                           (508, '191316', 'long 2'), (522, '1a1417', 'long 3')):
        put(A1F + off + 4, sc, bytes.fromhex(old), f'length-table entry of {what}: {SCRATCH}')
    # long 1 shares its entry list with the VM ids of double 2 (bytes 18 12 15), so its code takes the list of long 2
    for site, reg in ((0x1086A, 'r11'), (0x1121E, 'r12')):
        put(site, one(f'r6 = {reg} + 508', site, {}), one(f'r6 = {reg} + 494', site, {}), 'long 1: length-table entry list of long 2')
    for site in (0x108CA, 0x11276):
        put(site, one('r1 = 508', site, {}), one('r1 = 494', site, {}), 'long 1: the same list in its log line')
    # 6. F13..F24: Windows VK 0x7C..0x87 -> HID usage 0x68..0x73
    put(0x29FD4 + 0x7C, bytes(range(0x68, 0x74)), bytes(12), 'key table: F13..F24')
    # 7. keyboard report of the first report map: logical / usage maximum 0x65 -> 0x73
    put(0x29D6D, bytes.fromhex('2573'), bytes.fromhex('2565'), 'report map: Logical Maximum 0x73')
    put(0x29D73, bytes.fromhex('2973'), bytes.fromhex('2965'), 'report map: Usage Maximum 0x73')
    return bytes(img), labels, listing, notes, end


if __name__ == '__main__':
    stock = open(sys.argv[1], 'rb').read()
    img, labels, listing, notes, end = build(stock)
    open(sys.argv[2], 'wb').write(img)
    lines = []
    for addr, b, text in listing:
        hx = ' '.join(f'{b[k] | b[k + 1] << 8:04x}' for k in range(0, len(b) - 1, 2)) if text != '.data' else b.hex()
        lines.append(f'{addr:06x}: {hx:<16} {text}')
    if len(sys.argv) > 3:
        open(sys.argv[3], 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
    print(f'code {REGION[0]:#x}..{end:#x} ({end - REGION[0]} bytes, {REGION[1] - end} free)')
    for name in ('load_slot', 'run_loaded', 'l_long', 'l_double', 'l_click', 'poll', 'rx_first', 'pre_handler', 'get_slot'):
        print(f'  {name:12} {labels[name]:#x}')
    changed = sum(1 for x, y in zip(stock, img) if x != y)
    print(f'{len(notes)} patches, {changed} bytes differ')
    for off, old, new, what in notes:
        if len(new) <= 16:
            print(f'  {off:#07x} {old.hex()} -> {new.hex()}  {what}')
        else:
            print(f'  {off:#07x} {len(new)} bytes  {what}')


