"""Offline test of the write procedure in jl_flash_patch.py against a model of the NOR flash.

The model: erase sets a 4 KiB sector to FF, a write can only clear bits (AND with what is there), and any flash
operation can be made the last one (cable pulled, power lost), either before it takes effect or half way through.
For every possible stop point the test checks what the boot loader would start:
  bank 1 only when its header and area head pass AND the whole bank is the new image (or still untouched),
  else bank 2 (stock, intact).
Then the procedure is run again from that state and must finish, and the way back to stock must work too.

usage: flashsim.py <stock dump.bin> <patched image.bin> [<older patched image.bin>]
With an older patched image (the one in the remote now) the write from it to the new one is tested the same way.
"""
import sys
import jl_flash_patch as fp
from fwdecode import chipkey

stock = open(sys.argv[1], 'rb').read()
patched = open(sys.argv[2], 'rb').read()
older = open(sys.argv[3], 'rb').read() if len(sys.argv) > 3 else None
CK = chipkey(stock)
SEC = 0x1000


class Stop(Exception):
    pass


class Nor:
    def __init__(self, data, fail_at=None, torn=False):
        self.d = bytearray(data)
        self.ops = 0
        self.fail_at = fail_at
        self.torn = torn
        self.log = []

    def _tick(self):
        self.ops += 1
        return self.fail_at is not None and self.ops == self.fail_at

    def flash_read(self, addr, n):
        return bytes(self.d[addr:addr + n])

    def flash_erase_sector(self, addr):
        assert addr % SEC == 0 and 0x1000 <= addr < 0x3C000, f'erase outside bank 1: {addr:#x}'
        stop = self._tick()
        if stop and not self.torn:
            raise Stop()
        self.d[addr:addr + SEC] = b'\xff' * SEC
        self.log.append(('erase', addr))
        if stop:
            raise Stop()

    def flash_write(self, addr, data):
        assert 0x1000 <= addr and addr + len(data) <= 0x3C000, f'write outside bank 1: {addr:#x}'
        assert len(data) in (256, 512) and addr % 256 == 0, (hex(addr), len(data))
        stop = self._tick()
        n = len(data)
        if stop:
            if not self.torn:
                raise Stop()
            n = len(data) // 2 if len(data) > 256 else 0          # a page is programmed as a whole or not at all
        for i in range(n):
            self.d[addr + i] &= data[i]
        self.log.append(('write', addr, len(data)))
        if stop:
            raise Stop()


def boots(img, want, start):
    """what the loader starts and whether that code is whole."""
    if fp.loader_accepts(img, CK):
        whole = img[0x1000:0x3C000] in (want[0x1000:0x3C000], start[0x1000:0x3C000])   # new image, or still untouched
        return 'bank 1', whole
    assert fp.loader_accepts(img, CK, 0x3C000)
    return 'bank 2', img[0x3C000:0x77000] == stock[0x3C000:0x77000]


def quiet(*a):
    pass


total = bad = 0
runs = [('stock', stock, 'patched'), ('patched', patched, 'stock')]
if older:
    assert fp.check_images(stock, older) == fp.check_images(stock, patched), 'the older image changes other sectors'
    runs.append(('older patched', older[:0x77000] + stock[0x77000:], 'patched'))
for start_name, start, to in runs:
    want = patched if to == 'patched' else stock
    # fault-free run
    nor = Nor(start)
    ok = fp.apply(nor, stock, patched, to, True, log=quiet)
    n_ops = nor.ops
    assert ok and bytes(nor.d) == want[:0x77000] + start[0x77000:], 'fault-free run did not reach the wanted image'
    assert bytes(nor.d[:0x1000]) == stock[:0x1000] and bytes(nor.d[0x3C000:]) == start[0x3C000:]
    erased = [x[1] for x in nor.log if x[0] == 'erase']
    assert nor.log[0] == ('erase', 0x1000) and nor.log[-1] == ('write', 0x1000, 256), nor.log[:2] + nor.log[-2:]
    print(f'{start_name} -> {to}: {n_ops} flash operations, sectors erased: ' + ' '.join(f'{s:#x}' for s in erased))
    for torn in (False, True):
        for k in range(1, n_ops + 1):
            nor = Nor(start, fail_at=k, torn=torn)
            try:
                fp.apply(nor, stock, patched, to, True, log=quiet)
                raise AssertionError('the fault did not fire')
            except Stop:
                pass
            total += 1
            which, whole = boots(bytes(nor.d), want, start)
            if not whole:
                bad += 1
                print(f'  UNSAFE: stop at operation {k} (torn={torn}): loader starts {which} with broken code')
            # run again from this state: must finish
            nor2 = Nor(nor.d)
            ok = fp.apply(nor2, stock, patched, to, True, log=quiet)
            if not ok or bytes(nor2.d[:0x77000]) != want[:0x77000]:
                bad += 1
                print(f'  NOT RESUMABLE after a stop at operation {k} (torn={torn})')
            # and the way back to stock from this state must work as well
            nor3 = Nor(nor.d)
            ok = fp.apply(nor3, stock, patched, 'stock', True, log=quiet)
            if not ok or bytes(nor3.d[:0x77000]) != stock[:0x77000]:
                bad += 1
                print(f'  NO WAY BACK after a stop at operation {k} (torn={torn})')
# a dry run writes nothing; a flash that differs elsewhere is refused
nor = Nor(stock)
fp.apply(nor, stock, patched, 'patched', False, log=quiet)
assert nor.ops == 0 and bytes(nor.d) == stock
for where in (0x40000, 0x800, 0x20000):
    foreign = bytearray(stock); foreign[where] ^= 1
    nor = Nor(foreign)
    assert fp.apply(nor, stock, patched, 'patched', True, log=quiet) is False and nor.ops == 0, hex(where)
# the settings area may differ freely and is kept
other = bytearray(stock); other[0x77010] ^= 0x55
nor = Nor(other)
assert fp.apply(nor, stock, patched, 'patched', True, log=quiet) and bytes(nor.d[0x77000:]) == bytes(other[0x77000:])
print(f'{total} stop points tested, {bad} problems')
sys.exit(1 if bad else 0)
