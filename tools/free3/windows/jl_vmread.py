"""Read only the VM sector (0x77000, 4 KiB) via UBOOT, save it into a 512 KiB image, then reset to the app.
usage: jl_vmread.py <\\\\.\\D:> <out.bin> [--no-reset]    Read-only on flash."""
import sys, os, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool'))
from scsiio import SCSIDev
from scsiio.common import SCSIException
from jltech.uboot import JL_LoaderV2, JL_UBOOT
dev, out = sys.argv[1], sys.argv[2]

def product():
    with SCSIDev(dev) as d:
        inq = bytearray(36); d.execute(b'\x12\x00\x00\x00\x24\x00', None, inq)
        return str(inq[16:32], 'ascii', 'replace').strip()

p = product(); print('product', p)
if p == 'UDISK':
    try:
        with SCSIDev(dev) as d: JL_LoaderV2(d).online_device()
    except SCSIException: pass
    for _ in range(30):
        time.sleep(1)
        try:
            p = product()
            if p.startswith('UBOOT'): break
        except Exception: pass
    print('product', p)
with SCSIDev(dev) as d:
    if p.startswith('UBOOT'):
        rom = JL_UBOOT(d)
        blob = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool', 'data', 'loaderblobs', 'usb', 'br25loader.bin'), 'rb').read()
        for off in range(0, len(blob), 512): rom.mem_write(0x12000 + off, blob[off:off + 512])
        rom.mem_jump(0x12000, 0x0001)
    ldr = JL_LoaderV2(d)
    ldr.online_device()
    data = ldr.flash_read(0x77000, 4096)
    img = bytearray(b'\xff' * 0x80000); img[0x77000:0x78000] = data
    open(out, 'wb').write(img); print('saved VM sector to', out)
    if '--no-reset' not in sys.argv:
        try: ldr.run_app(1)
        except SCSIException: pass
        print('reset sent')
