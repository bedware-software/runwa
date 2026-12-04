"""Decode uboot.boot (second-stage loader) from a Free3 flash dump: BANKCB descramble + LZ4 with the mask ROM as dictionary.
Read-only analysis of a dump file. usage: ubootdec.py <dump.bin> <maskrom.bin> <outdir>"""
import sys, struct, os
from fwdecode import crc16, enc, entry

raw = open(sys.argv[1], 'rb').read()
rom = open(sys.argv[2], 'rb').read()
ROM_BASE = 0x110000
outdir = sys.argv[3]
os.makedirs(outdir, exist_ok=True)

fw = bytearray(raw)
off = 32
enc(fw, off, 32)
e = entry(fw, off)
assert e['name'] == 'uboot.boot', e
base = e['offset']; size = e['size']
print(f"uboot.boot off={base:#x} size={size:#x} flags={e['flags']:#x} dcrc={e['data_crc']:#06x}")

# BANKCB descramble
img = bytearray(raw[base:base + size])
bankcount = 1; idx = 0; banks = []
while idx < bankcount:
    ho = idx * 16
    enc(img, ho, 16)
    hdr = bytes(img[ho:ho + 14]); hcrc = int.from_bytes(img[ho + 14:ho + 16], 'little')
    ok = crc16(hdr) == hcrc
    bid, bsize, bload, boff, bcrc = struct.unpack('<HHIIH', hdr)
    print(f"bank hdr {idx}: id/count={bid} size={bsize:#x} load={bload:#x} off={boff:#x} dcrc={bcrc:#06x} hdr_ok={ok}")
    if not ok:
        raise SystemExit('bank header crc mismatch')
    if idx == 0:
        bankcount = bid
    enc(img, boff, bsize)
    data = bytes(img[boff:boff + bsize])
    print(f"   data crc16={crc16(data):#06x} match={crc16(data) == bcrc}")
    banks.append((bid, bsize, bload, boff, data))
    idx += 1
print('whole descrambled image crc16:', hex(crc16(bytes(img))), 'entry dcrc', hex(e['data_crc']))
open(os.path.join(outdir, 'uboot.descrambled.bin'), 'wb').write(img)

def lz4_block(src, dict_bytes, expect):
    out = bytearray(dict_bytes)
    dl = len(dict_bytes)
    i = 0
    n = len(src)
    while i < n:
        tok = src[i]; i += 1
        ll = tok >> 4
        if ll == 15:
            while True:
                b = src[i]; i += 1; ll += b
                if b != 255: break
        out += src[i:i + ll]; i += ll
        if len(out) - dl >= expect or i >= n:
            break
        o = src[i] | (src[i + 1] << 8); i += 2
        ml = tok & 15
        if ml == 15:
            while True:
                b = src[i]; i += 1; ml += b
                if b != 255: break
        ml += 4
        if o == 0 or o > len(out):
            raise ValueError(f'bad offset {o} at {i}, out {len(out) - dl}')
        s = len(out) - o
        for k in range(ml):
            out.append(out[s + k])
    return bytes(out[dl:]), i

for bid, bsize, bload, boff, data in banks:
    if e['flags'] & 0x40:
        dsize, dptr, tptr, decsize = struct.unpack_from('<IIII', data, 0)
        print(f"lz4 hdr: dict_size={dsize:#x} dict_ptr={dptr:#x} temp={tptr:#x} dec_size={decsize:#x}")
        d = rom[dptr - ROM_BASE: dptr - ROM_BASE + dsize]
        assert len(d) == dsize, (len(d), dsize)
        dec, used = lz4_block(data[16:], d, decsize)
        print(f"   decompressed {len(dec):#x} bytes, consumed {used:#x} of {len(data) - 16:#x}")
        open(os.path.join(outdir, f'uboot.bank{bid}.load_{bload:x}.bin'), 'wb').write(dec)
    else:
        open(os.path.join(outdir, f'uboot.bank{bid}.load_{bload:x}.bin'), 'wb').write(data)
