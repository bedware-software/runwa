"""Check a built Free3 flash image without the device. Written apart from mkimage.py: it walks the image the way
the boot loader and the firmware do and compares the result with the inputs.

  1. boot loader view (uboot.boot, code at 0xc0e..0xcf0): flash header CRC, bank 1 header CRC, bank 2 header CRC,
     which bank is chosen (bank 2 only when its sequence number is higher), CRC of the chosen area head;
  2. every data CRC of both banks (file entries, area head, bank header: decrypted and raw);
  3. app.bin taken out of bank 1 equals the patched app.bin; bank 2 still holds the stock app.bin;
  4. nothing differs from the stock dump outside the listed bank 1 sectors (boot loader, bank 2, settings).

usage: verify.py <stock dump.bin> <image.bin> <stock app.bin> <patched app.bin>
"""
import sys, struct
from fwdecode import crc16, enc, sfc, entry, chipkey

stock = open(sys.argv[1], 'rb').read()
img = open(sys.argv[2], 'rb').read()
app_stock = open(sys.argv[3], 'rb').read()
app_new = open(sys.argv[4], 'rb').read()
fails = []


def check(what, ok, detail=''):
    print(f"  {'ok  ' if ok else 'FAIL'} {what}{(' - ' + detail) if detail else ''}")
    if not ok:
        fails.append(what)


def hdr_ffff(buf, off):
    h = bytearray(buf[off:off + 32])
    enc(h, 0, 32)
    return h, int.from_bytes(h[:2], 'little') == crc16(bytes(h[2:]))


print('1. boot loader view')
h0, ok0 = hdr_ffff(img, 0)
check('flash header CRC', ok0)
fw = bytearray(img)
tops = {}
off = 32
while True:
    enc(fw, off, 32)
    e = entry(fw, off)
    if not e['ok']:
        check(f'top entry at {off:#x}', False)
        break
    tops[e['name']] = e
    if e['index'] != 0:
        break
    off += 32
check('entries app_dir_head and app_dir_head2', 'app_dir_head' in tops and 'app_dir_head2' in tops)
ck = chipkey(img)
check('chip key record is the one of the stock dump', ck == chipkey(stock))
b1, b2 = tops['app_dir_head'], tops['app_dir_head2']
h1, ok1 = hdr_ffff(img, b1['size'])
h2, ok2 = hdr_ffff(img, b2['size'])
check('bank 1 header CRC', ok1)
check('bank 2 header CRC', ok2)
seq1, seq2 = int.from_bytes(h1[6:8], 'little'), int.from_bytes(h2[6:8], 'little')
if not ok1:
    chosen = 2
elif not ok2 or seq2 <= seq1:
    chosen = 1
else:
    chosen = 2
check('loader chooses bank 1', chosen == 1, f'sequence {seq1} / {seq2}')


def area(buf, base, L):
    d = bytearray(buf)
    sfc(d, base, (L + 31) // 32 * 32, base, ck)
    return d


res = {}
for tag, top, h in (('bank 1', b1, h1), ('bank 2', b2, h2)):
    base = top['offset']
    c_dec, c_raw, seq, L = struct.unpack_from('<HHHI', h, 2)
    d = area(img, base, L)
    ah = entry(d, base)
    print(f'2. {tag}: header at {top["size"]:#x}, area at {base:#x}, length {L:#x}')
    check('area head entry CRC (checked by the loader)', ah['ok'])
    check('area head run address', ah['offset'] == 0x1E00120, hex(ah['offset']))
    check('bank header: CRC of the decrypted area', crc16(bytes(d[base:base + L])) == c_dec, f'{c_dec:#06x}')
    check('bank header: CRC of the raw area', crc16(bytes(img[base:base + L])) == c_raw, f'{c_raw:#06x}')
    check('area head: data CRC', crc16(bytes(d[base + 32:base + ah['size']])) == ah['data_crc'], f"{ah['data_crc']:#06x}")
    so = base + 32
    files = {}
    while True:
        se = entry(d, so)
        check(f"file entry {se['name']!r} CRC", se['ok'])
        if not se['ok']:
            break
        files[se['name']] = se
        if se['flags'] == 0x82:
            a = base + se['offset']
            check(f"file {se['name']!r} data CRC", crc16(bytes(d[a:a + se['size']])) == se['data_crc'], f"{se['data_crc']:#06x}")
        if se['index'] != 0:
            break
        so += 32
    te = entry(d, base + ah['size'])
    check('next area ("tone") entry CRC', te['ok'] and te['name'] == 'tone')
    fe = files['app.bin']
    a = base + fe['offset']
    res[tag] = bytes(d[a:a + fe['size']])
    # the stock file list must be unchanged apart from the app.bin entry of bank 1
    sd = area(stock, base, L)
    check('other file entries unchanged', bytes(sd[base + 64:base + 32 * 6]) == bytes(d[base + 64:base + 32 * 6]))

print('3. contents')
check('bank 1 app.bin equals the patched app.bin', res['bank 1'] == app_new)
check('bank 2 app.bin equals the stock app.bin', res['bank 2'] == app_stock)
check('patched app.bin differs from stock', app_new != app_stock)

print('4. difference from the stock dump')
diff = [i for i in range(len(img)) if img[i] != stock[i]]
sectors = sorted({i & ~0xFFF for i in diff})
print('   bytes:', len(diff), ' sectors:', ' '.join(f'{s:#x}' for s in sectors))
check('all changes inside bank 1 (0x1000..0x3B024)', all(0x1000 <= i < 0x3B024 for i in diff))
check('boot loader area 0..0x1000 unchanged', img[:0x1000] == stock[:0x1000])
check('bank 2 (0x3C000..0x77000) unchanged', img[0x3C000:0x77000] == stock[0x3C000:0x77000])
check('settings and pairing area (0x77000..0x80000) unchanged', img[0x77000:] == stock[0x77000:])
# the cipher is a fixed XOR stream per position: raw changes must sit exactly where the plain text changed
h1s, _ = hdr_ffff(stock, 0x1000)
L = int.from_bytes(h1s[8:12], 'little')
ds, dn = area(stock, 0x1020, L), area(img, 0x1020, L)
plain = {i for i in range(0x1020, 0x1020 + L) if ds[i] != dn[i]}
rawd = {i for i in diff if i >= 0x1020}
check('raw changes are exactly the plain-text changes', plain == rawd, f'{len(plain)} / {len(rawd)}')
appd = {0x1140 + i for i in range(len(app_new)) if app_new[i] != app_stock[i]}
extra = sorted(plain - appd)
print('   plain-text changes outside app.bin:', ' '.join(f'{i:#x}' for i in extra))
check('outside app.bin only the two CRC fields + two entry CRCs change',
      set(extra) <= {0x1020, 0x1021, 0x1022, 0x1023, 0x1040, 0x1041, 0x1042, 0x1043})
print()
print('RESULT:', 'all checks passed' if not fails else f'{len(fails)} FAILED: {fails}')
sys.exit(1 if fails else 0)
