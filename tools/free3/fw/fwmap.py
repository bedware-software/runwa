"""Map a Free3 flash dump: every header/file entry with raw fields, and which byte range each CRC covers.
Read-only analysis of a dump file. usage: fwmap.py <dump.bin>"""
import sys, struct
from fwdecode import crc16, enc, sfc, entry, chipkeybin_decode

raw = open(sys.argv[1], 'rb').read()
fw = bytearray(raw)

def show(tag, e):
    print(f"{tag:<16} hdr@{e['hdr_off']:#07x} ok={e['ok']} dcrc={e['data_crc']:#06x} off={e['offset']:#x} size={e['size']:#x} "
          f"flags={e['flags']:#04x} resvd={e['resvd']:#04x} index={e['index']:#x} name={e['name']}")

# flash header
h = bytearray(fw[0:32]); enc(h, 0, 32)
print('flash header (dec):', h.hex(), 'crc ok:', int.from_bytes(h[:2], 'little') == crc16(h[2:]))
tops = []
off = 32
while True:
    enc(fw, off, 32)
    e = entry(fw, off); tops.append(e); show('top', e)
    if not e['ok'] or e['index'] != 0: break
    off += 32

isd = [e for e in tops if e['name'] == 'isd_config.ini'][0]
d = bytes(fw[isd['offset']: isd['offset'] + isd['size']])
ck = chipkeybin_decode(d[:32])
print('chipkey', hex(ck))
print('isd_config data crc16:', hex(crc16(d)), 'want', hex(isd['data_crc']))
ub = [e for e in tops if e['name'] == 'uboot.boot'][0]
ud = bytes(raw[ub['offset']: ub['offset'] + ub['size']])
print('uboot.boot raw crc16:', hex(crc16(ud)), 'want', hex(ub['data_crc']))

def crc_candidates(name, want, cands):
    for label, data in cands:
        c = crc16(data)
        print(f'    {name}: crc16({label}, {len(data):#x} bytes) = {c:#06x} {"<== MATCH" if c == want else ""}')

for t in tops:
    if t['flags'] != 0x81: continue
    base = t['offset']
    print(f"--- {t['name']} base {base:#x}")
    # decrypt whole area lazily: first header
    area = bytearray(raw)
    def dec(a, n):
        sfc(area, a, n, base, ck)
    dec(base, 32)
    ah = entry(area, base); show(' area_head', ah)
    total = ah['size']
    dec(base + 32, ((total + 31) // 32) * 32 - 32)
    so = base + 32; subs = []
    while True:
        se = entry(area, so); show('   file', se); subs.append(se)
        if not se['ok'] or se['index'] != 0: break
        so += 32
    listend = so + 32
    crc_candidates('area_head', ah['data_crc'], [
        ('file list dec', bytes(area[base + 32:listend])),
        ('file list enc', bytes(raw[base + 32:listend])),
        ('whole data dec', bytes(area[base + 32:base + total])),
        ('whole data enc', bytes(raw[base + 32:base + total])),
    ])
    for se in subs:
        if se['flags'] != 0x82: continue
        a = base + se['offset']
        crc_candidates(se['name'], se['data_crc'], [
            ('dec', bytes(area[a:a + se['size']])),
            ('enc', bytes(raw[a:a + se['size']])),
        ])
    # next area entry (tone)
    nxt = base + total
    nxt_al = nxt
    dec_start = ((base + total + 31) // 32) * 32
    # the area was decrypted up to an aligned end; decrypt the following 0x60 bytes as the walker did
    sfc(area, dec_start, 0x80, base, ck)
    te = entry(area, nxt); show(' next area', te)
    print('  bytes after area end:', bytes(area[nxt:nxt + 0x50]).hex())
