"""Build the patched Free3 V0.14 flash image from a stock dump and run every offline check. No device involved.

usage: build.py <stock dump.bin> <work dir> [<older patched image.bin, the one in the remote now>]
Writes into the work dir: app-stock.bin, app-patched.bin, patch.lst, free3-v014-patched-flash.bin.
The dump and everything built from it hold the Bluetooth pairing keys of the unit: keep the work dir out of git.
"""
import hashlib, os, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
dump, work = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
os.makedirs(work, exist_ok=True)
app_stock, app_new = os.path.join(work, 'app-stock.bin'), os.path.join(work, 'app-patched.bin')
image = os.path.join(work, 'free3-v014-patched-flash.bin')
steps = [
    ('instruction table self-test', ['pi.py', 'selftest']),
    ('stock image: every CRC, rebuild equals the dump', ['mkimage.py', dump, '--selftest']),
    ('take the stock app.bin out of bank 1', ['mkimage.py', dump, '--extract', app_stock]),
    ('assembler round trip over stock code', ['asmtest.py', app_stock]),
    ('assemble the patch', ['patch.py', app_stock, app_new, os.path.join(work, 'patch.lst')]),
    ('instruction forms of the patch occur in stock code', ['formcheck.py', app_stock, app_new]),
    ('run the patch in the interpreter: button timelines', ['emu.py', app_new, app_stock]),
    ('build the flash image', ['mkimage.py', dump, app_new, image]),
    ('check the image the way the boot loader reads it', ['verify.py', dump, image, app_stock, app_new]),
    ('write procedure with a stop at every flash operation', ['flashsim.py', dump, image] + [os.path.abspath(a) for a in sys.argv[3:4]]),
]
for n, (what, cmd) in enumerate(steps, 1):
    r = subprocess.run([sys.executable, os.path.join(here, cmd[0])] + cmd[1:], cwd=here, capture_output=True, text=True)
    tail = [line for line in (r.stdout + r.stderr).strip().splitlines() if line.strip()][-1:] or ['']
    print(f"{n:2}. {'ok  ' if r.returncode == 0 else 'FAIL'} {what}: {tail[0].strip()}")
    if r.returncode:
        print(r.stdout[-3000:], r.stderr[-3000:])
        sys.exit(1)
img = open(image, 'rb').read()
print('code area sha256 (add to PATCHED_CODE_SHAS in jl_flash_patch.py):', hashlib.sha256(img[:0x77000]).hexdigest())
