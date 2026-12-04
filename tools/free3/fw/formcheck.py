"""Every instruction form the patch uses must also occur in the stock application code: the instruction table is
third-party, so the patch relies only on encodings the vendor's own compiler produced for this very chip.
usage: formcheck.py <stock app.bin> <patched app.bin>"""
import collections, sys
import pi
import patch

T = pi.Table()
stock = open(sys.argv[1], 'rb').read()
img = open(sys.argv[2], 'rb').read()
_, labels, listing, _, end = patch.build(stock)


def forms(data, lo, hi, skip=()):
    c = collections.Counter(); ex = {}
    o = lo
    while o < hi:
        if any(a <= o < b for a, b in skip):
            o += 2; continue
        d = T.decode(data, o)
        if d is None:
            o += 2; continue
        i, raw, ln = d
        c[i.id] += 1
        ex.setdefault(i.id, (o, T.text(i, raw)))
        o += ln
    return c, ex


# data words inside the new code: the id table of load_slot and the reserved (never executed) zero words
data = [(a, a + len(b)) for a, b, t in listing if b and (t == '.data' or t.startswith('.zero'))]
sc, sex = forms(stock, 0x7000, 0x22000)          # stock application code
pc, pex = forms(img, patch.REGION[0], end, skip=data)
print(f'{"form":22} {"patch":>5} {"stock":>6}  patch example / stock example')
missing = 0
for fid, n in sorted(pc.items(), key=lambda x: sc.get(x[0], 0)):
    print(f'{fid:22} {n:5} {sc.get(fid, 0):6}  {pex[fid][1]:34} | {sex.get(fid, (0, "-"))[1]}')
    missing += sc.get(fid, 0) == 0
print(f'{len(pc)} forms used by the patch, {missing} of them never seen in stock code')
sys.exit(1 if missing else 0)
