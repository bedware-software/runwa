import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jl-uboot-tool'))
from scsiio import SCSIDev
from jltech.uboot import JL_LoaderV2
with SCSIDev(sys.argv[1]) as d:
    inq = bytearray(36); d.execute(b'\x12\x00\x00\x00\x24\x00', None, inq)
    print('product', str(inq[16:32], 'ascii', 'replace').strip())
    try:
        JL_LoaderV2(d).run_app(1); print('run_app sent')
    except Exception as e:
        print('run_app:', type(e).__name__, e)
