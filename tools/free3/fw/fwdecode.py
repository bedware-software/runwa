"""Own decoder for JieLi "new firmware" (BR23/BR25) flash images, written from the
public format notes (kagaimiq/jielie datafmt/jlfs.md, newfw.md, misc/cipher.md).
Reads a dump, writes a decrypted copy + file list. Never touches the device.

usage: python fwdecode.py <dump.bin> <outdir>
"""
import sys, struct, os

def crc16(data, crc=0):
    # CRC16-CCITT (poly 0x1021, init given, not reflected) as used by JieLi
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc

def enc(buf, off, size, key=0xFFFF):
    for i in range(size):
        buf[off + i] ^= key & 0xFF
        key = ((key << 1) ^ (0x1021 if key & 0x8000 else 0)) & 0xFFFF

def sfc(buf, off, size, base, key, block=32):
    for i in range(0, size, block):
        enc(buf, off + i, min(size - i, block), key ^ ((off + i - base) >> 2))

def chipkeybin_decode(d):
    s = sum(d[:16]) & 0xFF
    s = 0xAA if s >= 0xE0 else (0x55 if s <= 0x10 else s)
    key = 0
    for i in range(16):
        if (d[16 + i] ^ d[15 - i]) < s:
            key |= 1 << i
    return key

def chipkey(dump):
    """chip key of a unit, read from the isd_config.ini record of its own flash dump."""
    fw = bytearray(dump[:0x1000])
    off = 32
    while True:
        enc(fw, off, 32)
        e = entry(fw, off)
        if not e['ok']:
            raise ValueError('flash header: bad entry')
        if e['name'] == 'isd_config.ini':
            d = bytes(fw[e['offset']:e['offset'] + 34])
            if crc16(d[:32]) != int.from_bytes(d[32:34], 'little'):
                raise ValueError('chip key record: CRC mismatch')
            return chipkeybin_decode(d[:32])
        if e['index'] != 0:
            raise ValueError('no isd_config.ini in the flash header')
        off += 32


def align(v, a):
    return (v + a - 1) // a * a

def walk_sfc(fw, base, key, outdir, tag):
    """Walk an SFC-mapped app area: interleaved entry headers + data, SFC-ciphered."""
    dec = base; off = 0; files = []
    def decrypt_to(n):
        nonlocal dec
        if dec < n:
            sfc(fw, dec, n - dec, base, key); dec = n
    first = True
    while True:
        eo = base + off
        decrypt_to(align(eo + 32, 32))
        e = entry(fw, eo)
        if not e['ok']:
            print(tag, 'bad entry CRC at', hex(eo)); break
        e['data_offset'] = eo + 32; e['data_size'] = e['size'] - 32
        last = e['index'] != 0
        off += e['size']
        decrypt_to(base + off if last else align(base + off + 32, 32))
        print(tag, 'area', {k: (hex(v) if isinstance(v, int) else v) for k, v in e.items()})
        if first:
            first = False
            # app_area_head: plain file list inside (already decrypted), data relative to its header
            so = e['data_offset']
            while True:
                se = entry(fw, so)
                if not se['ok']: print(tag, '  sub bad CRC', hex(so)); break
                se['data_offset'] = se['offset'] + eo
                print(tag, '  file', se['name'], 'off', hex(se['data_offset']), 'size', hex(se['size']), 'flags', hex(se['flags']))
                if se['flags'] == 0x82:
                    open(os.path.join(outdir, f'{tag}-{se["name"]}'), 'wb').write(fw[se['data_offset']:se['data_offset'] + se['size']])
                    files.append((se['name'], se['data_offset'], se['size']))
                if se['index'] != 0: break
                so += 32
        else:
            if e['flags'] == 0x82:
                open(os.path.join(outdir, f'{tag}-{e["name"]}'), 'wb').write(fw[e['data_offset']:e['data_offset'] + e['data_size']])
                files.append((e['name'], e['data_offset'], e['data_size']))
        if last: break
    return files

def entry(buf, off):
    hcrc, hdr = struct.unpack_from('<H30s', buf, off)
    ok = crc16(hdr) == hcrc
    dcrc, eoff, size, flags, resvd, index, name = struct.unpack('<HIIBBH16s', hdr)
    return dict(ok=ok, hdr_off=off, data_crc=dcrc, offset=eoff, size=size, flags=flags, resvd=resvd,
                index=index, name=name.split(b'\0')[0].decode('ascii', 'replace'))

def main():
    src, outdir = sys.argv[1], sys.argv[2]
    fw = bytearray(open(src, 'rb').read())
    os.makedirs(outdir, exist_ok=True)
    base = None
    for off in (0, 0x1000, 0x10000):
        h = bytearray(fw[off:off + 32]); enc(h, 0, 32)
        if int.from_bytes(h[:2], 'little') == crc16(h[2:]) and h[:2] != b'\0\0':
            base = off; hdr = h[:4] + fw[off + 4:off + 8] + h[8:16] + fw[off + 16:off + 32]; break
    if base is None:
        print('flash header not found'); return
    _, burner, vid, fsize, fsver, balign, _, spec, pid = struct.unpack('<HH4sIBBBB16s', hdr)
    print(f'header @{base:#x} burner={burner} vid={vid} flash={fsize:#x} fsver={fsver} align={balign} spec={spec:#x} pid={pid}')
    # top-level entries (each 32-byte entry ENC'ed with key 0xFFFF)
    off = base + 32; tops = []
    while True:
        enc(fw, off, 32)
        e = entry(fw, off); tops.append(e)
        print('top', e)
        if not e['ok'] or e['index'] != 0: break
        off += 32
    isd = [e for e in tops if e['name'] == 'isd_config.ini'][0]
    d = fw[base + isd['offset']: base + isd['offset'] + 34]
    ck = chipkeybin_decode(d[:32]) if crc16(d[:32]) == int.from_bytes(d[32:34], 'little') else None
    print('chipkey from isd_config:', hex(ck) if ck is not None else 'CRC mismatch')
    if ck is None: return
    for e in tops:
        if e['flags'] == 0x81:
            walk_sfc(fw, base + e['offset'], ck, outdir, e['name'])
    open(os.path.join(outdir, 'decrypted.bin'), 'wb').write(fw)

if __name__ == '__main__':
    main()
