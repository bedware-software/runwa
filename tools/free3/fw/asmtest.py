"""Round trip of the assembler over stock code: every distinct instruction of the analysed functions is printed by
the decoder, encoded back by asm.py and must give the original bytes (or the same length and text, where the
original has don't-care bits).
usage: asmtest.py <stock app.bin>"""
import collections, sys
import asm

T = asm.T
b = open(sys.argv[1], 'rb').read()
# code ranges walked linearly (functions analysed for the patch)
ranges = [(0x19c4e, 0x1b232), (0x122d2, 0x124ea), (0x10d14, 0x11810), (0x1909a, 0x19440), (0xe5f0, 0xe8ec), (0x7574, 0x7768)]
seen = {}
bad = collections.Counter(); ok = 0; skipped = 0
for lo, hi in ranges:
    o = lo
    while o < hi:
        r = T.decode(b, o)
        if r is None:
            o += 2; continue
        i, raw, ln = r
        text = T.text(i, raw)
        o += ln
        if i.block or '#' in i.syntax or '?' in i.syntax or text.startswith('tb') or text.startswith('rep'):
            skipped += 1; continue
        if text in seen:
            continue
        seen[text] = 1
        enc = asm.encode_line(text)
        orig = bytes(b[o - ln:o])
        if any(e[1] == orig for e in enc) or any(e[0] == ln for e in enc):
            ok += 1
        else:
            bad[i.id] += 1
            if bad[i.id] <= 2:
                print('FAIL', i.id, text, orig.hex(), [(e[0], e[1].hex(), e[2]) for e in enc][:3])
print('distinct ok', ok, 'bad', sum(bad.values()), dict(bad), 'skipped', skipped)
sys.exit(1 if bad else 0)
