"""Build a full Free3 flash image from a stock dump and a patched (decrypted) app.bin. Offline, files only.

Bank 1 (header at 0x1000, app area at 0x1020) gets the new app.bin and every checksum that covers it:
  file entry "app.bin"   data CRC (decrypted file) + entry CRC
  "app_area_head"        data CRC (decrypted file list + files) + entry CRC
  bank header            CRC of the decrypted area, CRC of the raw area, header CRC
Bank 2 (0x3C000), the boot loader and the settings area are copied from the dump unchanged.

usage: mkimage.py <stock dump.bin> <patched app.bin> <out image.bin>
       mkimage.py <stock dump.bin> --selftest             rebuild with the stock app.bin: must equal the dump
       mkimage.py <stock dump.bin> --extract <app.bin>    write the decrypted stock app.bin of bank 1
"""
import sys, struct, hashlib
from fwdecode import crc16, enc, sfc, entry, chipkey

BANK = 0x1000          # bank 1 header
BASE = 0x1020          # bank 1 app area (SFC cipher, 32-byte blocks from here)


def a32(n):
    return (n + 31) // 32 * 32


def set_entry_crc(buf, off):
    buf[off:off + 2] = crc16(bytes(buf[off + 2:off + 32])).to_bytes(2, 'little')


def open_bank(stock, bank=BANK, base=BASE):
    """-> (decrypted header, decrypted image copy, L, area head entry, app.bin entry); checks every stock CRC."""
    ck = chipkey(stock)
    h = bytearray(stock[bank:bank + 32])
    enc(h, 0, 32)
    if int.from_bytes(h[:2], 'little') != crc16(bytes(h[2:])):
        raise SystemExit('bank header CRC mismatch in the stock dump')
    c_dec, c_raw, seq, L = struct.unpack_from('<HHHI', h, 2)
    dec = bytearray(stock)
    sfc(dec, base, a32(L), base, ck)
    if crc16(bytes(dec[base:base + L])) != c_dec or crc16(bytes(stock[base:base + L])) != c_raw:
        raise SystemExit('bank data CRC mismatch in the stock dump')
    ah = entry(dec, base)
    fe = entry(dec, base + 32)
    if not (ah['ok'] and ah['name'] == 'app_area_head' and fe['ok'] and fe['name'] == 'app.bin'):
        raise SystemExit('unexpected area layout')
    a, n = base + fe['offset'], fe['size']
    if crc16(bytes(dec[a:a + n])) != fe['data_crc']:
        raise SystemExit('app.bin CRC mismatch in the stock dump')
    if crc16(bytes(dec[base + 32:base + ah['size']])) != ah['data_crc']:
        raise SystemExit('area CRC mismatch in the stock dump')
    return h, dec, L, ah, fe


def stock_app(stock):
    h, dec, L, ah, fe = open_bank(stock)
    a = BASE + fe['offset']
    return bytes(dec[a:a + fe['size']])


def build(stock, app):
    ck = chipkey(stock)
    h, dec, L, ah, fe = open_bank(stock)
    a, n = BASE + fe['offset'], fe['size']
    if len(app) != n:
        raise SystemExit(f'app.bin must be {n} bytes, got {len(app)}')
    dec[a:a + n] = app
    struct.pack_into('<H', dec, BASE + 32 + 2, crc16(bytes(app)))
    set_entry_crc(dec, BASE + 32)
    struct.pack_into('<H', dec, BASE + 2, crc16(bytes(dec[BASE + 32:BASE + ah['size']])))
    set_entry_crc(dec, BASE)
    raw = bytearray(dec)
    sfc(raw, BASE, a32(L), BASE, ck)
    img = bytearray(stock)
    img[BASE:BASE + L] = raw[BASE:BASE + L]
    struct.pack_into('<HH', h, 2, crc16(bytes(dec[BASE:BASE + L])), crc16(bytes(img[BASE:BASE + L])))
    set_entry_crc(h, 0)
    enc(h, 0, 32)
    img[BANK:BANK + 32] = h
    return bytes(img)


if __name__ == '__main__':
    stock = open(sys.argv[1], 'rb').read()
    if len(stock) != 0x80000:
        raise SystemExit('the dump must be 512 KiB')
    if sys.argv[2] == '--selftest':
        same = build(stock, stock_app(stock)) == stock
        print('selftest: rebuilt image equals the dump:', same)
        sys.exit(0 if same else 1)
    if sys.argv[2] == '--extract':
        open(sys.argv[3], 'wb').write(stock_app(stock))
        sys.exit(0)
    app = open(sys.argv[2], 'rb').read()
    img = build(stock, app)
    open(sys.argv[3], 'wb').write(img)
    diff = [i for i in range(len(img)) if img[i] != stock[i]]
    sectors = sorted({i & ~0xFFF for i in diff})
    print(f'{len(diff)} bytes differ, first {diff[0]:#x}, last {diff[-1]:#x}')
    print('sectors:', ' '.join(f'{s:#x}' for s in sectors))
    print('code area sha256', hashlib.sha256(img[:0x77000]).hexdigest())
