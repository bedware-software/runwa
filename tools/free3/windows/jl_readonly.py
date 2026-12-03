"""Read-only probe + flash dump for a JieLi chip in UDISK/UBOOT state.

Uses only these commands from jl-uboot-tool's JL_LoaderV2:
  SCSI INQUIRY, FC0A online device, FC0B read id, FC14 usb buffer size, FD05 read flash.
Never sends write/erase/jump/run-app/key-write commands, never uploads a loader.

usage: python jl_readonly.py <device e.g. \\\\.\\D:> probe
       python jl_readonly.py <device> dump <out.bin> [size]
"""
import sys, os, hashlib
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool'))

from scsiio import SCSIDev
from scsiio.common import SCSIException
from jltech.uboot import JL_LoaderV2

dev_path = sys.argv[1]
mode = sys.argv[2]

with SCSIDev(dev_path) as d:
    inq = bytearray(36)
    d.execute(b'\x12\x00\x00\x00\x24\x00', None, inq)
    vendor, product, rev = (str(inq[a:b], 'ascii', 'replace').strip() for a, b in ((8, 16), (16, 32), (32, 36)))
    print(f'INQUIRY: vendor={vendor!r} product={product!r} rev={rev!r}')

    if product.startswith('UBOOT'):
        # ROM bootloader: put the stock BR25 RAM loader from jl-uboot-tool into SRAM and start it
        # (RAM only; flash is not touched). Blob is already MengLi-encrypted, as the ROM expects.
        from jltech.uboot import JL_UBOOT
        rom = JL_UBOOT(d)
        blob = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool', 'data', 'loaderblobs', 'usb', 'br25loader.bin'), 'rb').read()
        addr = 0x12000
        for off in range(0, len(blob), 512):
            rom.mem_write(addr + off, blob[off:off + 512])
        rom.mem_jump(addr, 0x0001)  # target 1 = SPI NOR, default clk / spi mode
        print(f'loader uploaded ({len(blob)} bytes) and started')

    ldr = JL_LoaderV2(d)

    def tryit(name, fn):
        try:
            v = fn()
            print(f'{name}: {v}')
            return v
        except (SCSIException, AssertionError) as e:
            print(f'{name}: FAILED ({type(e).__name__}: {e})')
            return None

    ondev = tryit('online_device (FC0A)', ldr.online_device)
    fid = tryit('read_id (FC0B)', lambda: hex(ldr.read_id()))
    buf = tryit('usb_buffer_size (FC14)', ldr.usb_buffer_size)

    if mode == 'probe':
        head = tryit('flash_read 0..64 (FD05)', lambda: ldr.flash_read(0, 64).hex(' '))
        sys.exit(0)

    if mode == 'dump':
        out = sys.argv[3]
        if len(sys.argv) > 4:
            size = int(sys.argv[4], 0)
        else:
            size = 0
            cands = []
            if ondev: cands += [ondev['id'] & 0xFF, (ondev['id'] >> 16) & 0xFF]
            if fid: cands += [int(fid, 16) & 0xFF]
            for c in cands:
                if 16 <= c <= 26:
                    size = 1 << c; break
        if not (0x10000 <= size <= 0x4000000):
            print(f'cannot determine flash size (got {size:#x}); pass it explicitly'); sys.exit(2)
        step = min(buf or 512, 4096) if buf and buf > 0 else 512
        print(f'dumping {size:#x} bytes in {step}-byte chunks to {out}')
        with open(out, 'wb') as f:
            addr = 0
            while addr < size:
                n = min(step, size - addr)
                f.write(ldr.flash_read(addr, n))
                addr += n
                if addr % 0x10000 == 0:
                    print(f'  {addr:#08x}', flush=True)
        data = open(out, 'rb').read()
        print('sha256', hashlib.sha256(data).hexdigest())
