"""Write the patched bank 1 of the Free3 firmware to the remote, or put the stock bank 1 back.

Only for HanLinYue Free3 with firmware V0.14 (JieLi AC636N, 512 KiB NOR). The boot loader (0..0x1000), bank 2
(0x3C000.., the stock copy the loader falls back to) and the settings / pairing area (0x77000..) are never written.

Order of the write (so that a stop at any point leaves a remote that starts; flashsim.py tests every stop point):
  1. erase the sector with the bank 1 header: the loader then starts the stock firmware from bank 2;
  2. rewrite the other changed sectors, each one read back and compared;
  3. the header sector: everything but its first page, read back; then the first page (bank header) in one write;
  4. read the whole code area back and compare; 5. restart into the firmware.

usage: jl_flash_patch.py <device, e.g. \\\\.\\D:> <stock dump.bin> <patched image.bin> <snapshot out.bin> --to patched|stock [--go]
Without --go nothing is written: the chip is checked, a snapshot of the flash is saved and the plan is printed.
The snapshot holds the Bluetooth pairing keys of the unit: keep it out of the repository.
Needs a clone of https://github.com/kagaimiq/jl-uboot-tool next to this script (or its path in JL_UBOOT_TOOL).
"""
import sys, os, time, hashlib
from fwdecode import crc16, enc, sfc, entry, chipkey

# sha256 of the code area (0..0x77000): stock V0.14 as dumped, and the images built by build.py from patch.py.
# A rebuilt patch has another hash: add the one build.py prints here, after its checks have passed. Any of them
# may be in the remote when another one (or stock) is written: they change the same ten sectors.
STOCK_CODE_SHA = '6f9fc8d84123ac96766d9c8292c7e747d827fe747b051e4a3d3bf0758f7eddb5'
PATCHED_CODE_SHAS = {
    'd94ae3936f0ea44c91647f2b983c9f3a82665d0bd3eff67836b7bef51b35afb6': 'v1 (long / double, F13-F24; written 2026-12-04)',
    '3657ec3c92f33e4db422c25505054c85a248ec142a3cfcc6a6a894feb0ce559e': 'v2 (v1 + get "k<button><kind>": the stored setting; written 2026-12-22)',
    'c65ea3d3e519184321472a4744191893abba05790ae59e6c5e4e4c10db916a7e': 'v3 (v2 + the get answers from USB power too; written 2026-12-22)',
    '6d33094d9940e5140d1f286dfc30a18944fc60aae294b1a76b24f079ae7c2178': 'v4 (v3 + get "k<button><kind><piece>": 128 bytes of the setting; written 2026-12-22)',
}
CODE_END = 0x77000                                        # settings start here; never compared, never written
BANK1 = (0x1000, 0x3C000)
HDR = 0x1000
SEC = 0x1000
CHIP_ID, FLASH_ID = 13463827, 0xcd71
FF = b'\xff'


def loader_accepts(img, ck, hdr=HDR):
    """the two checks the boot loader makes on a bank: header CRC and area head CRC."""
    h = bytearray(img[hdr:hdr + 32]); enc(h, 0, 32)
    if int.from_bytes(h[:2], 'little') != crc16(bytes(h[2:])):
        return False
    d = bytearray(img[hdr + 32:hdr + 64]); sfc(d, 0, 32, 0, ck)
    return entry(d, 0)['ok']


def check_images(stock, patched):
    assert len(stock) == len(patched) == 0x80000
    assert hashlib.sha256(stock[:CODE_END]).hexdigest() == STOCK_CODE_SHA, 'not a stock V0.14 dump'
    assert hashlib.sha256(patched[:CODE_END]).hexdigest() in PATCHED_CODE_SHAS, 'not a verified patched image'
    ck = chipkey(stock)
    allowed = sorted({i & ~(SEC - 1) for i in range(CODE_END) if stock[i] != patched[i]})
    assert allowed and all(BANK1[0] <= s < BANK1[1] for s in allowed) and HDR in allowed
    assert loader_accepts(stock, ck) and loader_accepts(patched, ck), 'an image would not be started by the boot loader'
    assert loader_accepts(stock, ck, 0x3C000) and stock[0x3C000:CODE_END] == patched[0x3C000:CODE_END]
    assert not loader_accepts(FF * 0x2000, ck), 'an erased header must not pass'
    return allowed


def apply(ldr, stock, patched, to, go, snap_path=None, log=print):
    """ldr: flash_read(addr, n), flash_erase_sector(addr), flash_write(addr, data). Returns True when the flash
    holds the wanted image (or, without go, could be brought to it)."""
    allowed = check_images(stock, patched)
    want = patched if to == 'patched' else stock
    log(f'wanted state: {to}; sectors that may be written: ' + ' '.join(f'{s:#x}' for s in allowed))

    def read(addr, n):
        out = bytearray()
        for a in range(addr, addr + n, SEC):
            out += ldr.flash_read(a, min(SEC, addr + n - a))
        return bytes(out)

    cur = read(0, 0x80000)
    if snap_path:
        open(snap_path, 'wb').write(cur)
        log(f'snapshot saved: {snap_path} sha256 {hashlib.sha256(cur).hexdigest()[:16]}')
    now = hashlib.sha256(cur[:CODE_END]).hexdigest()
    log('code in the remote now: ' + ('stock V0.14' if now == STOCK_CODE_SHA else PATCHED_CODE_SHAS.get(now, 'none of the known images (a stopped write?)')))
    foreign = [s for s in range(0, CODE_END, SEC) if s not in allowed and cur[s:s + SEC] != stock[s:s + SEC]]
    if foreign:
        log('STOP: the flash differs from the stock dump outside the patch sectors: ' + ' '.join(f'{s:#x}' for s in foreign))
        return False
    state = {s: ('stock' if cur[s:s + SEC] == stock[s:s + SEC] else 'patched' if cur[s:s + SEC] == patched[s:s + SEC]
                 else 'erased' if cur[s:s + SEC] == FF * SEC else 'other') for s in allowed}
    log('patch sectors now: ' + ' '.join(f'{s:#x}={v}' for s, v in state.items()))
    todo = [s for s in allowed if cur[s:s + SEC] != want[s:s + SEC]]
    if not todo:
        log('the flash already is in the wanted state; nothing to write')
        return True
    if not go:
        log(f'dry run: {len(todo)} sectors would be rewritten: ' + ' '.join(f'{s:#x}' for s in todo))
        return True

    def erase(s):
        ldr.flash_erase_sector(s)
        if read(s, SEC) != FF * SEC:
            raise RuntimeError(f'sector {s:#x} is not empty after the erase')

    def write(a, data):
        if data != FF * len(data):
            ldr.flash_write(a, data)

    log(f'erasing the header sector {HDR:#x} (bank 1 off: the loader would start bank 2)')
    erase(HDR)
    for s in todo:
        if s == HDR:
            continue
        for attempt in (1, 2, 3):
            erase(s)
            for off in range(0, SEC, 512):
                write(s + off, want[s + off:s + off + 512])
            if read(s, SEC) == want[s:s + SEC]:
                log(f'  sector {s:#x} written and read back')
                break
            log(f'  sector {s:#x}: read-back differs (attempt {attempt})')
        else:
            raise RuntimeError(f'sector {s:#x} could not be written; bank 1 is off, the remote starts from bank 2')
    # header sector: the tail first, the first page (with the bank header) as the very last write
    for off in range(512, SEC, 512):
        write(HDR + off, want[HDR + off:HDR + off + 512])
    write(HDR + 256, want[HDR + 256:HDR + 512])
    back = read(HDR, SEC)
    if back[256:] != want[HDR + 256:HDR + SEC] or back[:256] != FF * 256:
        raise RuntimeError('the header sector body did not read back; bank 1 is off, the remote starts from bank 2')
    write(HDR, want[HDR:HDR + 256])
    if read(HDR, SEC) != want[HDR:HDR + SEC]:
        ldr.flash_erase_sector(HDR)
        raise RuntimeError('the bank header did not read back; the header sector was erased again (bank 2 starts)')
    log(f'  header sector {HDR:#x} written and read back')
    final = read(0, CODE_END)
    bad = sum(1 for i in range(CODE_END) if final[i] != want[i])
    log('whole code area read back: ' + ('equals the wanted image' if bad == 0 else f'{bad} bytes differ'))
    return bad == 0


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    tool = os.environ.get('JL_UBOOT_TOOL') or os.path.join(here, 'jl-uboot-tool')
    sys.path.insert(0, tool)
    from scsiio import SCSIDev
    from scsiio.common import SCSIException
    from jltech.uboot import JL_LoaderV2, JL_UBOOT

    args = [a for a in sys.argv[1:] if not a.startswith('--') and a not in ('patched', 'stock')]
    if len(args) != 4 or '--to' not in sys.argv:
        raise SystemExit(__doc__)
    dev, stock_path, patched_path, snap_path = args
    go = '--go' in sys.argv
    to = sys.argv[sys.argv.index('--to') + 1]
    assert to in ('patched', 'stock')
    stock = open(stock_path, 'rb').read()
    patched = open(patched_path, 'rb').read()
    check_images(stock, patched)

    def product():
        with SCSIDev(dev) as d:
            inq = bytearray(36)
            d.execute(b'\x12\x00\x00\x00\x24\x00', None, inq)
            return str(inq[16:32], 'ascii', 'replace').strip()

    p = product()
    print('product', repr(p))
    if p == 'UDISK':
        # the running firmware answers any loader command by restarting the chip into its ROM loader
        try:
            with SCSIDev(dev) as d:
                JL_LoaderV2(d).online_device()
        except SCSIException:
            pass
        for _ in range(30):
            time.sleep(1)
            try:
                p = product()
                if p.startswith('UBOOT'):
                    break
            except Exception:
                pass
        print('product', repr(p))

    with SCSIDev(dev) as d:
        if p.startswith('UBOOT'):
            # the ROM loader takes JieLi's stock RAM loader for BR25 (shipped with jl-uboot-tool); flash is not touched
            rom = JL_UBOOT(d)
            blob = open(os.path.join(tool, 'data', 'loaderblobs', 'usb', 'br25loader.bin'), 'rb').read()
            for off in range(0, len(blob), 512):
                rom.mem_write(0x12000 + off, blob[off:off + 512])
            rom.mem_jump(0x12000, 0x0001)
            print('loader started (RAM only)')
        ldr = JL_LoaderV2(d)
        ondev = ldr.online_device()
        fid = ldr.read_id()
        print('chip', ondev, 'flash id', hex(fid))
        assert ondev['id'] == CHIP_ID and fid == FLASH_ID, 'unexpected chip / flash id'
        ok = False
        try:
            ok = apply(ldr, stock, patched, to, go, snap_path)
        except RuntimeError as e:
            print('STOP:', e)
        if '--stay' not in sys.argv:
            try:
                ldr.run_app(1)
            except SCSIException:
                pass
            print('restart into the firmware sent')
        sys.exit(0 if ok else 3)


if __name__ == '__main__':
    main()
