"""Restore ONE 4 KiB flash sector (the VM settings area at 0x77000) from the morning dump.

Only for the Free3 remote (JieLi AC636N, 512 KiB NOR). Code areas are never touched.
Steps: check the device is the same chip, check that the rest of the flash still matches
the morning dump, erase sector 0x77000, write the morning bytes, read back and compare.

usage: python jl_restore_vm.py <device e.g. \\\\.\\D:> <morning_dump.bin> [--go]
Without --go: checks only, nothing is written.
"""
import sys, os, hashlib
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool'))
from scsiio import SCSIDev
from jltech.uboot import JL_LoaderV2, JL_UBOOT

SECTOR = 0x77000
SIZE = 0x1000
MORNING_SHA = '43e74a24'

dev_path, dump_path = sys.argv[1], sys.argv[2]
go = '--go' in sys.argv
ref = open(dump_path, 'rb').read()
assert len(ref) == 0x80000, 'dump must be 512 KiB'
assert hashlib.sha256(ref).hexdigest().startswith(MORNING_SHA), 'not the morning dump'
want = ref[SECTOR:SECTOR + SIZE]
assert want[:4] == b'\x55\xaa\xaa\x55', 'reference sector has no VM header'

with SCSIDev(dev_path) as d:
    inq = bytearray(36)
    d.execute(b'\x12\x00\x00\x00\x24\x00', None, inq)
    product = str(inq[16:32], 'ascii', 'replace').strip()
    print('INQUIRY product', repr(product))
    if product.startswith('UBOOT'):
        rom = JL_UBOOT(d)
        blob = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool', 'data',
                                 'loaderblobs', 'usb', 'br25loader.bin'), 'rb').read()
        for off in range(0, len(blob), 512):
            rom.mem_write(0x12000 + off, blob[off:off + 512])
        rom.mem_jump(0x12000, 0x0001)
        print('loader started (RAM only)')
    ldr = JL_LoaderV2(d)
    ondev = ldr.online_device()
    fid = ldr.read_id()
    print('online', ondev, 'id', hex(fid))
    assert ondev['id'] == 13463827 and fid == 0xcd71, 'unexpected chip / flash id'

    # everything outside the VM sector must still equal the morning dump
    cur = bytearray()
    for a in range(0, 0x80000, 4096):
        cur += ldr.flash_read(a, 4096)
    outside_diff = sum(1 for i in range(0x80000) if not (SECTOR <= i < SECTOR + SIZE) and cur[i] != ref[i])
    in_diff = sum(1 for i in range(SIZE) if cur[SECTOR + i] != want[i])
    print(f'outside VM sector: {outside_diff} bytes differ; VM sector: {in_diff} bytes differ')
    assert outside_diff == 0, 'flash outside the VM sector changed - stop'
    if in_diff == 0:
        print('VM sector already equals the morning state'); sys.exit(0)
    if not go:
        print('dry run: nothing written'); sys.exit(0)

    print(f'erasing sector {SECTOR:#x}')
    ldr.flash_erase_sector(SECTOR)
    for off in range(0, SIZE, 512):
        chunk = want[off:off + 512]
        if chunk != b'\xff' * len(chunk):
            ldr.flash_write(SECTOR + off, chunk)
    back = ldr.flash_read(SECTOR, SIZE)
    bad = sum(1 for i in range(SIZE) if back[i] != want[i])
    print('read-back:', 'OK, equals the morning state' if bad == 0 else f'{bad} bytes differ')
    sys.exit(0 if bad == 0 else 3)
