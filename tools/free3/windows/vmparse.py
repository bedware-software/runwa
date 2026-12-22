"""Parse the JieLi VM sector (0x77000) of a flash dump: [crc8][id][u16 len<<4|flags][data].
usage: vmparse.py dump.bin [--from 0xOFF]   (pairing records, ids 0x1e, 0x6d and 0x70-0x7f, are shown as length only)"""
import sys
b = open(sys.argv[1], 'rb').read()
start = int(sys.argv[sys.argv.index('--from') + 1], 0) if '--from' in sys.argv else 0x77004
o = start; end = 0x78000
while o + 4 <= end:
    if b[o:o + 4] == b'\xff\xff\xff\xff': break
    crc, vid, lf = b[o], b[o + 1], int.from_bytes(b[o + 2:o + 4], 'little')
    ln = lf >> 4
    data = b[o + 4:o + 4 + ln]
    if vid in (0x1e, 0x6d) or 0x70 <= vid <= 0x7f: shown = f'<{ln} bytes, pairing data, not shown>'
    elif all(32 <= x < 127 for x in data) and ln > 8: shown = data.decode()
    else: shown = data.hex(' ')
    print(f'{o:05x} id={vid:#04x} len={ln:<4d} {shown}')
    o += 4 + ln

