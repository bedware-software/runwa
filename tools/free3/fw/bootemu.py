"""Run the firmware's own power-on routine 0x1b3aa (Bluetooth start) for one set of click settings.
usage: bootemu.py <decrypted app.bin, see fwdecode.py> <settings.json: {"name": {"1": click message, "2": ..., "3": ...}}>
"starts" means the routine ran to its end; stock helpers (VM read, JSON parser, strcmp, log, free) are models."""
import sys, re, json
import emu
from emu import Emu, BASE, A1, A2, G, S, BUF, RET, M32, POISON
T = emu.T
class B(Emu):
    def __init__(s, img, recs, pos):
        super().__init__(img); s.recs = recs; s.pos = pos; s.wb(S + 3, pos); s.trace = []
        s.stubs = {0x2117F80: s.s_memset, 0x2117F84: s.s_strcmp, BASE+0x89E8: lambda: s.ret(0), BASE+0x8A64: lambda: s.ret(0),
                   BASE+0x106B4: lambda: s.ret(0), BASE+0x1909A: s.load, BASE+0x196AA: lambda: s.ret(0), BASE+0x19214: s.parse,
                   BASE+0x195C6: lambda: s.ret(255)}
    def load(s):
        k = s.r[0]; txt = s.recs.get(k)
        idx = s.rb(A1 + {1: 417, 2: 431, 3: 445}[k] + s.pos)
        s.w16(G + 948 + 2 * idx, len(txt) if txt else 0)
        for i, c in enumerate((txt or '').encode()): s.wb(BUF + i, c)
        s.trace.append(f'read click {k}: {len(txt or "")} bytes'); s.ret(0)
    def parse(s):
        d = json.loads(s.cstr(BUF).decode()); s.s_parse()
        for i, el in enumerate(d.get('v', []) if isinstance(d.get('v'), list) else []):   # 0x19498: [G+2940+16i] = item "k" or 0
            s.w32(G + 2940 + 16 * i, s.item(el['k']) if 'k' in el else 0)
    def run(s):
        while s.pc != RET:
            s.steps += 1
            if s.steps > 20000: raise RuntimeError('runaway')
            if s.pc in s.stubs: s.stubs[s.pc](); continue
            off = s.pc - BASE; i, raw, ln = T.decode(s.img, off); s.more(T.text(i, raw).rstrip(' #'), ln)
    def more(s, t, ln):
        g = s.get; nxt = s.pc + ln
        m = re.fullmatch(r'(r\d+) = \[(r\d+)\+(r\d+)<<2\]', t)
        if m: v = s.r32(g(m[2]) + (g(m[3]) << 2)); s.pc = nxt; return s.put(m[1], v)
        m = re.fullmatch(r'\[sp\] = (r\d+)', t) or re.fullmatch(r'\[sp\+0\] = (r\d+)', t)
        if m: s.w32(s.sp, g(m[1])); s.pc = nxt; return
        m = re.fullmatch(r'if \((r\d+) (==|!=) (\w+)\) \{', t)
        if m:                                         # "then 1, else 2" (only 0x1b450 on this path; both arms just log)
            cond = (g(m[1]) == s.val(m[3])) == (m[2] == '=='); a = nxt
            l1 = T.decode(s.img, a - BASE)[2]
            if cond: s.step(T.text(*T.decode(s.img, a - BASE)[:2]).rstrip(' #'), l1); s.pc = a + l1
            else: s.pc = a + l1
            return
        s.step(t, ln)
def go(name, recs, pos=4):
    e = B(img, recs, pos)
    try: r = e.call(0x1B3AA); print(f'{name}: starts, mode {r}')
    except RuntimeError as x: print(f'{name}: STOP - {x}')
    print('    ' + '; '.join(e.trace))
img = open(sys.argv[1], 'rb').read()
def msg(b, v): return json.dumps(dict(o='set', s='P', k=b, m='keyboard', e='click', v=v, r=1), separators=(',', ':'))
D = lambda c, k=None: dict(t='down', **({'k': k} if k else {}), c=c)
U = lambda c, k=None: dict(t='up', **({'k': k} if k else {}), c=c)
W = lambda ms: dict(t='wait', ms=ms)
old = {1: msg(1, [D(162,'ControlLeft'),D(68,'d'),W(30),U(68,'d'),U(162,'ControlLeft')]), 2: msg(2, [D(91,'MetaLeft'),D(68,'d'),W(30),U(68,'d'),U(91,'MetaLeft')]), 3: msg(3, [D(164,'AltLeft'),D(68,'d'),W(30),U(68,'d'),U(164,'AltLeft')])}
cmd = [D(91),W(10),D(68),W(30),U(68),W(10),U(91)]
new = {1: msg(1, cmd), 2: msg(2, [D(13),W(30),U(13)]), 3: msg(3, [D(27),W(30),U(27)])}
go('old format (control, must start)', old)
go('0.1.242 (control, must stop)', new)
for n, r in json.load(open(sys.argv[2])).items(): go(n, {int(k): v for k, v in r.items()})
