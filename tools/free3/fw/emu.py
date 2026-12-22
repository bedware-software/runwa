"""Runs the new code of the patched Free3 image in a small pi32v2 interpreter, with the stock firmware functions
replaced by models, and plays button timelines against it.
usage: emu.py <patched app.bin> <stock app.bin>
The interpreter executes the bytes of the image (decoded with pi.py), not the assembly source."""
import json
import re
import sys
import pi

T = pi.Table()
BASE = 0x1E00120
A1, A2, G, S = 0x1E22DF0, 0x1E26DE0, 0x12E10, 0x11980
BUF, STATE, PRESSED, COUNT = G + 4008, G + 966, G + 140, G + 144
RET = 0xDEAD0000
POISON = 0xBAD0BAD0
M32 = 0xFFFFFFFF
IDS = {('click', 1): (0x0C, 0x06, 0x10), ('click', 2): (0x0D, 0x07, 0x0A), ('click', 3): (0x0F, 0x08, 0x0B),
       ('double', 1): (0x17, 0x11, 0x14), ('double', 2): (0x18, 0x12, 0x15), ('double', 3): (0x19, 0x23, 0x16),
       ('long', 1): (0x20, 0x1A, 0x1D), ('long', 2): (0x21, 0x1B, 0x24), ('long', 3): (0x22, 0x1C, 0x25)}


def regs_of(text):
    out = []
    for part in text.split(','):
        part = part.strip()
        m = re.fullmatch(r'r(\d+)-r(\d+)', part)
        if m:
            hi, lo = int(m.group(1)), int(m.group(2))
            out += [f'r{k}' for k in range(hi, lo - 1, -1)]
        else:
            out.append(part)
    return out


class Emu:
    def __init__(self, img):
        self.img = img
        self.ram = bytearray(0x30000)
        self.rambase = 0x10000
        self.r = [0] * 16
        self.sp = 0x3F000
        self.rets = RET
        self.pc = RET
        self.log = []
        self.timers = []          # (due, seq, kind, a, b)
        self.seq = 0
        self.now = 0
        self.vm = {}
        self.heap = 0x30000
        self.macro_ms = 60
        self.macro_key = 0
        self.steps = 0
        self.stubs = {
            0x2117F80: self.s_memset, 0x2117F84: self.s_strcmp,
            BASE + 0x9532: self.s_vmread, BASE + 0x19214: self.s_parse, BASE + 0x19C4E: self.s_click,
            BASE + 0x19D6E: lambda: self.s_entry(1), BASE + 0x19E24: lambda: self.s_entry(2),
            BASE + 0x19EE2: lambda: self.s_entry(3),
            BASE + 0x1A7C6: lambda: self.s_epilogue('clean'), BASE + 0x1A802: lambda: self.s_epilogue(None),
            BASE + 0x1A9F8: self.s_stock_click_event, BASE + 0x1AA02: lambda: self.s_stock_event('stock_long'),
            BASE + 0x1AB9A: lambda: self.s_stock_event('stock_double'), BASE + 0x1B22E: lambda: self.s_epilogue(None),
            0x2117F8C: self.s_strlen, BASE + 0x11EDE: self.s_cdc_write, BASE + 0x11EA4: self.s_ble_send,
            BASE + 0x7758: self.s_timeout, BASE + 0xEC4A: self.s_press_cb, BASE + 0x10D14: self.s_handler,
        }

    # ---- memory
    def rb(self, a):
        a &= M32
        if self.rambase <= a < self.rambase + len(self.ram):
            return self.ram[a - self.rambase]
        if BASE <= a < BASE + len(self.img):
            return self.img[a - BASE]
        raise RuntimeError(f'read of unmapped address {a:#x} at pc {self.pc:#x}')

    def wb(self, a, v):
        a &= M32
        if not self.rambase <= a < self.rambase + len(self.ram):
            raise RuntimeError(f'write to {a:#x} at pc {self.pc:#x}')
        self.ram[a - self.rambase] = v & 0xFF

    def r16(self, a): return self.rb(a) | self.rb(a + 1) << 8
    def r32(self, a): return self.r16(a) | self.r16(a + 2) << 16
    def w16(self, a, v): self.wb(a, v); self.wb(a + 1, v >> 8)
    def w32(self, a, v): self.w16(a, v); self.w16(a + 2, v >> 16)

    def cstr(self, a):
        out = bytearray()
        while True:
            c = self.rb(a)
            if not c:
                return bytes(out)
            out.append(c); a += 1

    def alloc(self, n):
        a = self.heap
        self.heap += (n + 3) & ~3
        return a

    def get(self, name):
        if name == 'sp': return self.sp
        if name in ('rets', 'pc'): return self.rets
        return self.r[int(name[1:])]

    def put(self, name, v):
        v &= M32
        if name == 'sp': self.sp = v
        elif name == 'rets': self.rets = v
        elif name == 'pc': self.pc = v
        else: self.r[int(name[1:])] = v

    def note(self, *a):
        self.log.append((self.now,) + a)

    # ---- models of stock functions (each ends like a function return unless stated)
    def ret(self, r0=None):
        if r0 is not None:
            self.r[0] = r0 & M32
        self.r[1] = self.r[2] = self.r[3] = POISON
        self.pc = self.rets

    def s_memset(self):
        p, v, n = self.r[0], self.r[1], self.r[2]
        for k in range(n):
            self.wb(p + k, v)
        self.ret(p)

    def s_strcmp(self):
        a, b = self.cstr(self.r[0]), self.cstr(self.r[1])
        self.ret(0 if a == b else 1)

    def s_strlen(self):
        self.ret(len(self.cstr(self.r[0])))

    def s_cdc_write(self):
        self.note('usb', bytes(self.rb(self.r[0] + k) for k in range(self.r[1])))
        self.ret(0)

    def s_ble_send(self):
        self.note('ble', bytes(self.rb(self.r[0] + k) for k in range(self.r[1])), self.r[2])
        self.ret(0)

    def s_vmread(self):
        vid, p, n = self.r[0], self.r[1], self.r[2]
        self.note('vmread', vid, n)
        rec = self.vm.get(vid)
        if rec is None:
            return self.ret(-1)
        rec = rec[:n]
        for k, c in enumerate(rec):
            self.wb(p + k, c)
        self.ret(len(rec))

    def item(self, v):
        a = self.alloc(40)
        if isinstance(v, str):
            s = self.alloc(len(v) + 1)
            for k, c in enumerate(v.encode()):
                self.wb(s + k, c)
            self.w32(a + 16, s)
        elif isinstance(v, int):
            self.w32(a + 20, v)
        return a

    def s_parse(self):
        """the stock parser 0x19214: same fields, same early exits."""
        txt = self.cstr(BUF).decode('latin1')
        try:
            d = json.loads(txt)
            assert isinstance(d, dict)
        except Exception:
            self.w32(G + 300, 0)
            return self.ret(POISON)
        self.w32(G + 300, self.item(None))
        self.parsed = d

        def field(name, slot):
            a = self.item(d[name]) if name in d else 0
            if slot is not None:
                self.w32(G + slot, a)
            return a
        if not field('o', None):
            return self.ret(POISON)
        k = field('k', 312)
        if k and d['k'] == 101:
            field('v', 304)
            return self.ret(POISON)
        if not field('m', 296):
            return self.ret(POISON)
        field('v', 304)
        if not field('e', 308):
            return self.ret(POISON)
        if d['m'] == 'keyboard':
            if not field('r', 316):
                return self.ret(POISON)
            if field('v', 304):
                self.wb(G + 32, len(d['v']) if isinstance(d['v'], list) else 0)
        if d['m'] == 'mouse':
            field('v', 304)
            if not field('r', 316):
                return self.ret(POISON)
        if d['m'] == 'clip':
            field('v', 304)
        self.ret(POISON)

    def start_macro(self, key):
        self.w32(G + 320, 0x77)
        self.macro_key = key
        self.seq += 1
        self.timers.append((self.now + self.macro_ms, self.seq, 'macro_end', 0, 0))

    def s_click(self):
        key = self.r[0]
        self.note('click', key)
        self.start_macro(key)
        self.ret(POISON)

    def epilogue(self):
        self.sp += 4
        for name in reversed(regs_of('pc, r15-r4')):
            self.put(name, self.r32(self.sp)); self.sp += 4
        self.r[0] = self.r[1] = self.r[2] = self.r[3] = POISON

    def s_entry(self, key):
        """stock click code after the "e == click" test: needs the registers the stock prologue sets."""
        want = {4: BUF, 5: A2, 6: G, 7: A1, 9: S}
        for k, v in want.items():
            if self.r[k] != v:
                raise RuntimeError(f'stock entry of button {key}: r{k} = {self.r[k]:#x}, expected {v:#x}')
        d = self.parsed
        if d.get('k') != key:
            self.note('entry_k_mismatch', key)
        else:
            self.note('run', key, d.get('e'), d.get('m'))
            self.start_macro(key)
        self.epilogue()

    def s_epilogue(self, what):
        if what:
            self.note(what)
        self.epilogue()

    def s_stock_click_event(self):
        key = self.r[4]
        self.note('click', key)
        self.start_macro(key)
        self.epilogue()

    def s_stock_event(self, what):
        self.note(what, self.r[4])
        self.epilogue()

    def s_timeout(self):
        priv, func, ms = self.r[0], self.r[1], self.r[2]
        self.seq += 1
        self.timers.append((self.now + max(ms, 3), self.seq, 'cb', func, priv))
        self.ret(0x100 + self.seq)

    def s_press_cb(self):
        """0xec4a(key) in custom mode: calls the key-event handler with type 0 and returns to its own caller."""
        self.enter_event(0, self.r[0], self.rets)

    def s_handler(self):
        self.note('handler', self.r[0])
        self.ret(0)

    # ---- entering the image
    def enter_event(self, typ, key, rets):
        """prologue of the stock key-event handler 0x1a9a4, then its (patched) jump table."""
        self.rets = rets
        for name in regs_of('rets, r15-r4'):
            self.sp -= 4; self.w32(self.sp, self.get(name))
        self.sp -= 4
        self.r[4], self.r[5], self.r[6], self.r[7], self.r[8], self.r[9] = key, typ, A2, A1, G, S
        self.r[0], self.r[1], self.r[2], self.r[3] = typ << 1, POISON, POISON, POISON
        tb = 0x1A9E8
        e = self.img[tb + 2 * typ] | self.img[tb + 2 * typ + 1] << 8
        self.pc = BASE + tb + 2 * e

    def top(self, setup):
        """run one top-level entry and check that it returns with sp and r4..r15 intact."""
        saved = [0x51000000 + k for k in range(16)]
        self.r = list(saved)
        sp0 = self.sp
        self.rets = RET
        setup()
        self.run()
        if self.sp != sp0:
            raise RuntimeError(f'stack not balanced: {self.sp:#x} != {sp0:#x}')
        bad = [k for k in range(4, 16) if self.r[k] != saved[k]]
        if bad:
            raise RuntimeError(f'callee-saved registers changed: {bad}')

    def event(self, typ, key):
        self.top(lambda: self.enter_event(typ, key, RET))

    def callback(self, func, priv):
        def go():
            self.r[0], self.r[1], self.r[2], self.r[3] = priv, POISON, POISON, POISON
            self.pc = func
        self.top(go)

    def call(self, off, *args):
        def go():
            for k in range(4):
                self.r[k] = args[k] if k < len(args) else POISON
            self.pc = BASE + off
        self.top(go)
        return self.r[0]

    # ---- interpreter
    def run(self):
        while self.pc != RET:
            self.steps += 1
            if self.steps > 2_000_000:
                raise RuntimeError('runaway')
            stub = self.stubs.get(self.pc)
            if stub:
                stub()
                continue
            off = self.pc - BASE
            if not (0x299B2 <= off < 0x29D36):
                raise RuntimeError(f'execution left the patch: pc = file {off:#x}')
            d = T.decode(self.img, off)
            if d is None:
                raise RuntimeError(f'undecodable at {off:#x}')
            i, raw, ln = d
            self.step(T.text(i, raw), ln)

    def val(self, t):
        t = t.strip()
        if re.fullmatch(r'r\d+|sp', t):
            return self.get(t)
        return int(t, 0) & M32

    def step(self, text, ln):
        nxt = self.pc + ln
        g = self.get
        m = re.fullmatch(r'\[--sp\] = \{(.+)\}', text)
        if m:
            for name in regs_of(m.group(1)):
                self.sp -= 4; self.w32(self.sp, g(name))
            self.pc = nxt; return
        m = re.fullmatch(r'\{(.+)\} = \[sp\+\+\]', text)
        if m:
            names = regs_of(m.group(1))
            self.pc = nxt
            for name in reversed(names):
                self.put(name, self.r32(self.sp)); self.sp += 4
            return
        m = re.fullmatch(r'sp \+= (-?\d+)', text)
        if m:
            self.sp = (self.sp + int(m.group(1))) & M32; self.pc = nxt; return
        if text == 'nop':
            raise RuntimeError(f'nop executed at {self.pc - BASE:#x}')
        m = re.fullmatch(r'goto (-?\d+)', text)
        if m:
            self.pc = (nxt + int(m.group(1))) & M32; return
        m = re.fullmatch(r'call (-?\d+)', text)
        if m:
            self.rets = nxt; self.pc = (nxt + int(m.group(1))) & M32; return
        m = re.fullmatch(r'if \(\((r\d+) & (\w+)\) (==|!=) 0\) goto (-?\d+)', text)
        if m:
            v = g(m.group(1)) & int(m.group(2), 0)
            take = (v == 0) if m.group(3) == '==' else (v != 0)
            self.pc = (nxt + int(m.group(4))) & M32 if take else nxt; return
        m = re.fullmatch(r'if \((r\d+) (==|!=|>=|<=|>|<) (\w+)\) goto (-?\d+)', text)
        if m:
            a, b = g(m.group(1)), self.val(m.group(3))
            take = {'==': a == b, '!=': a != b, '>': a > b, '<': a < b, '>=': a >= b, '<=': a <= b}[m.group(2)]
            self.pc = (nxt + int(m.group(4))) & M32 if take else nxt; return
        self.pc = nxt
        m = re.fullmatch(r'(r\d+) = (r\d+)', text)
        if m: return self.put(m.group(1), g(m.group(2)))
        m = re.fullmatch(r'(r\d+) = (-?\d+)', text)
        if m: return self.put(m.group(1), int(m.group(2)))
        m = re.fullmatch(r'(r\d+) = (r\d+) \+ (-?\d+)', text)
        if m: return self.put(m.group(1), g(m.group(2)) + int(m.group(3)))
        m = re.fullmatch(r'(r\d+) = (r\d+) \+ (r\d+)', text)
        if m: return self.put(m.group(1), g(m.group(2)) + g(m.group(3)))
        m = re.fullmatch(r'(r\d+) = (r\d+) & (0x[0-9A-Fa-f]+|\d+)', text)
        if m: return self.put(m.group(1), g(m.group(2)) & int(m.group(3), 0))
        m = re.fullmatch(r'(r\d+) = (r\d+) << (\d+)', text)
        if m: return self.put(m.group(1), g(m.group(2)) << int(m.group(3)))
        m = re.fullmatch(r'(r\d+) \+= (r\d+)', text)
        if m: return self.put(m.group(1), g(m.group(1)) + g(m.group(2)))
        m = re.fullmatch(r'(r\d+) \+= (-?\d+)', text)
        if m: return self.put(m.group(1), g(m.group(1)) + int(m.group(2)))
        m = re.fullmatch(r'(r\d+) = h\[(r\d+)\+(r\d+)<<1\] \(u\)', text)
        if m: return self.put(m.group(1), self.r16(g(m.group(2)) + (g(m.group(3)) << 1)))
        m = re.fullmatch(r'(r\d+) = b\[(r\d+)\+(-?\d+)\] \(u\)', text)
        if m: return self.put(m.group(1), self.rb(g(m.group(2)) + int(m.group(3))))
        m = re.fullmatch(r'(r\d+) = b\[(r\d+)\+(r\d+)\] \(u\)', text)
        if m: return self.put(m.group(1), self.rb(g(m.group(2)) + g(m.group(3))))
        m = re.fullmatch(r'(r\d+) = \[(r\d+)\+(-?\d+)\]', text)
        if m: return self.put(m.group(1), self.r32(g(m.group(2)) + int(m.group(3))))
        m = re.fullmatch(r'b\[(r\d+)\+(-?\d+)\] = (r\d+)', text)
        if m: return self.wb(g(m.group(1)) + int(m.group(2)), g(m.group(3)))
        m = re.fullmatch(r'h\[(r\d+)\+(-?\d+)\] = (r\d+)', text)
        if m: return self.w16(g(m.group(1)) + int(m.group(2)), g(m.group(3)))
        raise RuntimeError(f'no model for "{text}" at {self.pc - ln - BASE:#x}')

    # ---- the remote: 5 ms key scan, timers, button timeline
    def play(self, actions, duration, fast3=True):
        """actions: [(ms, button, 1 down / 0 up)] -> log of what the firmware did."""
        self.wb(G + 148, 1 if fast3 else 0)
        phys = {1: 0, 2: 0, 3: 0}
        start = self.now
        todo = sorted(actions)
        self.log = []
        for t in range(start, start + duration):
            self.now = t
            while todo and start + todo[0][0] <= t:
                _, b, st = todo.pop(0)
                phys[b] = st
            if t % 5 == 0:
                for b, idx in ((1, 0), (2, 1), (3, 3)):
                    if phys[b]:
                        first = self.ram[PRESSED + idx - self.rambase] == 0
                        self.wb(PRESSED + idx, 1)
                        c = self.rb(COUNT + idx)
                        self.wb(COUNT + idx, c + 1 if c <= 100 else 2)
                        if self.rb(COUNT + idx) == 1 and first and (b != 3 or fast3):
                            delay = 10
                            if self.r32(G + 320):            # stock 0xe51e: a new press stops the running macro
                                self.w32(G + 320, 0)
                                self.note('macro_cut', self.macro_key)
                                delay = 30 if self.macro_key != b else 10
                            self.seq += 1
                            self.timers.append((t + delay, self.seq, 'press', b, 0))
                    else:
                        self.wb(PRESSED + idx, 0); self.wb(COUNT + idx, 0)
            while True:
                due = sorted(x for x in self.timers if x[0] <= t)
                if not due:
                    break
                x = due[0]
                self.timers.remove(x)
                _, _, kind, a, b = x
                if kind == 'press':
                    self.event(0, a)
                elif kind == 'cb':
                    self.callback(a, b)
                elif kind == 'macro_end':
                    self.w32(G + 320, 0)
        self.now = start + duration + 1000 - (start + duration) % 1000
        return [(x[0] - start,) + tuple(x[1:]) for x in self.log if x[1] != 'vmread']


def setting(event, key, mode='keyboard'):
    d = {'o': 'set', 'k': key, 'm': mode, 'e': event, 'r': 1}
    d['v'] = [{'t': 'down', 'c': 0x7C}, {'t': 'up', 'c': 0x7C}] if mode == 'keyboard' else 'slideup'
    return json.dumps(d, separators=(',', ':')).encode()


def fresh(img, slots, pos=5):
    e = Emu(img)
    e.wb(S + 3, pos)
    for (event, key) in slots:
        e.vm[IDS[(event, key)][pos - 4]] = setting(event, key)
    for k in range(1, 4):
        e.vm[IDS[('click', k)][pos - 4]] = setting('click', k)
    return e


def expect(name, got, want):
    """want: [(what..., earliest ms, latest ms)]"""
    ok = len(got) == len(want)
    if ok:
        for g, w in zip(got, want):
            *what, lo, hi = w
            if tuple(g[1:]) != tuple(what) or not lo <= g[0] <= hi:
                ok = False
    print(('ok   ' if ok else 'FAIL ') + name + ('' if ok else f'\n       got  {got}\n       want {want}'))
    return ok


def main():
    img = open(sys.argv[1], 'rb').read()
    res = []
    T_ = lambda *a: res.append(expect(*a))

    for b in (1, 2, 3):
        e = fresh(img, [])
        T_(f'button {b}, no long/double: click at once', e.play([(0, b, 1), (80, b, 0)], 800), [('click', b, 5, 20)])
        e = fresh(img, [('long', b)])
        T_(f'button {b}, long set: short tap -> click on release', e.play([(0, b, 1), (120, b, 0)], 900), [('click', b, 120, 140)])
        T_(f'button {b}, long set: hold -> long, nothing on release', e.play([(0, b, 1), (700, b, 0)], 1500), [('run', b, 'long', 'keyboard', 370, 395)])
        T_(f'button {b}, long set: hold 3 s -> one long', e.play([(0, b, 1), (3000, b, 0)], 4000), [('run', b, 'long', 'keyboard', 370, 395)])
        e = fresh(img, [('double', b)])
        T_(f'button {b}, double set: single tap -> click after the window', e.play([(0, b, 1), (80, b, 0)], 900), [('click', b, 380, 420)])
        T_(f'button {b}, double set: two taps -> double', e.play([(0, b, 1), (80, b, 0), (200, b, 1), (280, b, 0)], 1200), [('run', b, 'double', 'keyboard', 205, 225)])
        T_(f'button {b}, double set: long hold -> click on release', e.play([(0, b, 1), (900, b, 0)], 1800), [('click', b, 1190, 1230)])
        T_(f'button {b}, double set: three taps -> double, then click', e.play([(0, b, 1), (60, b, 0), (160, b, 1), (220, b, 0), (330, b, 1), (390, b, 0)], 1500),
           [('run', b, 'double', 'keyboard', 165, 185), ('click', b, 690, 730)])
        e = fresh(img, [('long', b), ('double', b)])
        T_(f'button {b}, both set: tap -> click', e.play([(0, b, 1), (80, b, 0)], 900), [('click', b, 380, 420)])
        T_(f'button {b}, both set: two taps -> double', e.play([(0, b, 1), (80, b, 0), (180, b, 1), (260, b, 0)], 1200), [('run', b, 'double', 'keyboard', 185, 205)])
        T_(f'button {b}, both set: hold -> long', e.play([(0, b, 1), (600, b, 0)], 1500), [('run', b, 'long', 'keyboard', 370, 395)])
        T_(f'button {b}, both set: tap then hold -> double at the second press', e.play([(0, b, 1), (80, b, 0), (200, b, 1), (900, b, 0)], 1800), [('run', b, 'double', 'keyboard', 205, 225)])
        T_(f'button {b}, both set: bounce at press, then hold -> long only',
           e.play([(0, b, 1), (11, b, 0), (16, b, 1), (700, b, 0)], 1500), [('run', b, 'long', 'keyboard', 380, 420)])
        T_(f'button {b}, both set: bounce at press, short tap -> one click',
           e.play([(0, b, 1), (11, b, 0), (16, b, 1), (100, b, 0)], 1200), [('click', b, 400, 440)])
        T_(f'button {b}, both set: bounce at release -> one click',
           e.play([(0, b, 1), (100, b, 0), (106, b, 1), (111, b, 0)], 1200), [('click', b, 400, 460)])

    # another button while one is tracked: the first click goes out, the second waits for its macro
    e = fresh(img, [('double', 1)])
    T_('1 has double; tap 1, then tap 2 150 ms later: click 1, then click 2 after the macro',
       e.play([(0, 1, 1), (60, 1, 0), (150, 2, 1), (210, 2, 0)], 1200), [('click', 1, 155, 175), ('click', 2, 215, 250)])
    e = fresh(img, [('double', 1), ('long', 2)])
    T_('1 has double, 2 has long; tap 1, hold 2: click 1, then long 2',
       e.play([(0, 1, 1), (60, 1, 0), (150, 2, 1), (900, 2, 0)], 1800), [('click', 1, 155, 175), ('run', 2, 'long', 'keyboard', 520, 545)])
    e = fresh(img, [('long', 1)])
    T_('1 has long; hold 1, press 2 at 200 ms: click 1 at once, then click 2',
       e.play([(0, 1, 1), (200, 2, 1), (260, 2, 0), (500, 1, 0)], 1500), [('click', 1, 205, 225), ('click', 2, 265, 300)])
    e = fresh(img, [('double', 1)])
    e.macro_ms = 5000
    T_('a macro that never ends does not block the next button for more than 1 s',
       e.play([(0, 1, 1), (60, 1, 0), (150, 2, 1), (210, 2, 0)], 2500), [('click', 1, 155, 175), ('click', 2, 1150, 1200)])

    # slider positions and VM ids
    for pos in (4, 5, 6):
        for b in (1, 2, 3):
            for kind, ev in ((0, 'double'), (1, 'long')):
                e = fresh(img, [(ev, b)], pos)
                e.log = []
                r = e.call(0x299B4, b, kind)
                ids = [x[2] for x in e.log if x[1] == 'vmread']
                res.append(expect(f'load_slot: position {pos}, button {b}, {ev}: VM id {IDS[(ev, b)][pos - 4]:#x}',
                                  [(0, r, ids[0])], [(1, IDS[(ev, b)][pos - 4], 0, 0)]))
    e = fresh(img, [])
    res.append(expect('load_slot: empty slot -> 0', [(0, e.call(0x299B4, 1, 0))], [(0, 0, 0)]))

    # button 3 through the standard key driver (its click is a preset or empty): real LONG / DOUBLE events
    e = fresh(img, [('long', 3), ('double', 3)]); e.log = []
    e.event(1, 3); e.event(4, 3); e.event(0, 3); e.wb(G + 148, 0); e.event(0, 3)
    got = [(0,) + x[1:] for x in e.log if x[1] != 'vmread']
    res.append(expect('button 3 events with settings: LONG -> long, DOUBLE -> double', got[:2],
                      [('run', 3, 'long', 'keyboard', 0, 0), ('run', 3, 'double', 'keyboard', 0, 0)]))
    res.append(expect('button 3 click event, standard driver -> stock click', got[-1:], [('click', 3, 0, 0)]))
    e = fresh(img, []); e.log = []
    e.event(1, 3); e.event(4, 3); e.event(1, 1); e.event(4, 2); e.event(0, 9)
    got = [(0,) + x[1:] for x in e.log if x[1] != 'vmread']
    res.append(expect('button 3 events without settings -> stock code; other buttons ignored', got,
                      [('stock_long', 3, 0, 0), ('stock_double', 3, 0, 0), ('click', 9, 0, 0)]))

    # malformed settings never reach the stock click code
    for name, rec in (('no k', b'{"o":"set","m":"keyboard","e":"long","r":1,"v":[{"t":"down","c":1}]}'),
                      ('other k', b'{"o":"set","k":2,"m":"keyboard","e":"long","r":1,"v":[{"t":"down","c":1}]}'),
                      ('led', b'{"o":"set","k":101,"v":true}'),
                      ('no m', b'{"o":"set","k":1,"e":"long","r":1,"v":[]}'),
                      ('no e', b'{"o":"set","k":1,"m":"keyboard","r":1,"v":[{"t":"down","c":1}]}'),
                      ('no r', b'{"o":"set","k":1,"m":"keyboard","e":"long","v":[{"t":"down","c":1}]}'),
                      ('no v', b'{"o":"set","k":1,"m":"keyboard","e":"long","r":1}'),
                      ('empty v', b'{"o":"set","k":1,"m":"keyboard","e":"long","r":1,"v":[]}'),
                      ('not json', b'{broken')):
        e = fresh(img, [])
        e.vm[IDS[('long', 1)][1]] = rec
        got = e.play([(0, 1, 1), (600, 1, 0)], 1200)
        res.append(expect(f'long slot "{name}": no stock entry', [g for g in got if g[1] == 'run'], []))
    e = fresh(img, [])
    e.vm[IDS[('long', 1)][1]] = setting('long', 1, 'mouse')
    T_('long slot with a mouse action runs', e.play([(0, 1, 1), (600, 1, 0)], 1200), [('run', 1, 'long', 'mouse', 370, 395)])

    # receive / command hooks
    e = fresh(img, [])
    e.vm[9] = bytes(range(1, 19))
    e.log = []
    def go():
        e.r[0] = 0x123; e.pc = BASE + patch_labels['pre_handler']
    e.top(go)
    tab = bytes(e.ram[G + 948 - e.rambase:G + 948 - e.rambase + 18])
    res.append(expect('pre_handler: table reloaded, handler gets the length',
                      [(0, tab == bytes(range(1, 19)), [x for x in e.log if x[1] == 'handler'][0][2])], [(True, 0x123, 0, 0)]))
    e = fresh(img, [])
    e.w16(G + 102, 777)
    for k in range(1024):
        e.wb(BUF + k, 0x55)
    def go2():
        e.r[0], e.r[1], e.r[2], e.r[10] = BUF, 0, 1024, G
        e.pc = BASE + patch_labels['rx_first']
    saved10 = None
    e.r = [0x51000000 + k for k in range(16)]
    e.rets = RET; go2(); e.run()
    res.append(expect('rx_first: offset 0, buffer cleared', [(0, e.r16(G + 102), sum(e.ram[BUF - e.rambase:BUF - e.rambase + 1024]))], [(0, 0, 0, 0)]))

    # get: t = "k<button><kind>" answers with the stored setting (the "model" answer's strcmp is replaced)
    model = A1 + 367

    def get(e, t, ble):
        assert e.cstr(model) == b'model'
        tp = e.alloc(len(t) + 1)
        for k, c in enumerate(t + b'\0'):
            e.wb(tp + k, c)
        e.log = []
        saved = [0x51000000 + k for k in range(16)]
        if ble:
            saved[8], saved[9] = 0x77, 1
        else:
            saved[9] = 0
        sp0 = e.sp
        e.r = list(saved)
        e.rets = RET
        e.r[0], e.r[1], e.r[2], e.r[3] = tp, model, POISON, POISON
        e.pc = BASE + patch_labels['get_slot']
        e.run()
        assert e.sp == sp0, 'stack'
        assert e.r[4:16] == saved[4:16], 'callee-saved registers'
        sent = [x[1:] for x in e.log if x[1] in ('usb', 'ble')]
        reads = [x[2] for x in e.log if x[1] == 'vmread']
        return e.r[0], sent, reads

    for pos in (4, 5, 6):
        for b in (1, 2, 3):
            for kind, ev in ((0, 'double'), (1, 'long'), (2, 'click')):
                for ble in (False, True):
                    e = fresh(img, [(ev, b)], pos)
                    rec = e.vm[IDS[(ev, b)][pos - 4]]
                    r, sent, reads = get(e, f'k{b}{kind}'.encode(), ble)
                    want = [('ble', rec, 0x77)] if ble else [('usb', rec)]
                    res.append(expect(f'get k{b}{kind}: position {pos}, {ev} {b} over {"Bluetooth" if ble else "USB"}',
                                      [(0, r != 0, reads, sent)], [(True, [IDS[(ev, b)][pos - 4]], want, 0, 0)]))
    for b in (1, 2, 3):                  # from USB power the position stays 255: the settings of P answer
        for kind, ev in ((0, 'double'), (1, 'long'), (2, 'click')):
            for unset in (255, 0, 3, 7):
                e = fresh(img, [(ev, b)], 4)
                e.vm[3], e.vm[0x72] = b'\x8f\x01\x02', b'secret'
                e.wb(S + 3, unset)
                rec = e.vm[IDS[(ev, b)][0]]
                r, sent, reads = get(e, f'k{b}{kind}'.encode(), False)
                res.append(expect(f'get k{b}{kind}: position not known ({unset}) -> the setting of P',
                                  [(0, r != 0, reads, sent, e.rb(S + 3))], [(True, [IDS[(ev, b)][0]], [('usb', rec)], unset, 0, 0)]))
    e = fresh(img, [])
    r, sent, _ = get(e, b'k10', False)
    res.append(expect('get of an empty slot -> {}', [(0, r != 0, sent)], [(True, [('usb', b'{}')], 0, 0)]))
    e = fresh(img, [])
    del e.vm[IDS[('click', 2)][1]]
    r, sent, _ = get(e, b'k22', True)
    res.append(expect('get of an empty click slot -> {}', [(0, r != 0, sent)], [(True, [('ble', b'{}', 0x77)], 0, 0)]))
    e = fresh(img, [])
    off = b' ' + setting('long', 2)
    e.vm[IDS[('long', 2)][1]] = off
    r, sent, _ = get(e, b'k21', True)
    res.append(expect('get of a switched-off gesture: the record with its leading space', [(0, sent)], [([('ble', off, 0x77)], 0, 0)]))
    e = fresh(img, [])
    big = (b'{"o":"set","s":"P","k":3,"m":"keyboard","e":"long","v":['
           + b','.join([b'{"t":"down","k":"F13","c":124}'] * 30) + b'],"r":1}')
    e.vm[IDS[('long', 3)][1]] = big
    r, sent, _ = get(e, b'k31', False)
    res.append(expect(f'get of a long setting ({len(big)} bytes) comes back whole', [(0, sent)], [([('usb', big)], 0, 0)]))
    # v4: the same record in pieces of 128 bytes, each fits a Bluetooth packet of a Mac (182 bytes)
    for text in (big, off, setting('click', 1), b'{' + b'x' * 126 + b'}', b'{' + b'x' * 127 + b'}', b'{' + b'x' * 1020 + b'}'):
        for ble in (False, True):
            got = []
            for piece in range(8):
                e = fresh(img, [])
                e.vm[IDS[('long', 3)][1]] = text
                r, sent, reads = get(e, b'k31%d' % piece, ble)
                want = text[piece * 128:piece * 128 + 128] or b'{}'
                got.append((r != 0, reads, sent) == (True, [IDS[('long', 3)][1]], [('ble', want, 0x77)] if ble else [('usb', want)]))
            res.append(expect(f'get in pieces: {len(text)} bytes over {"Bluetooth" if ble else "USB"}', [(0, got)], [([True] * 8, 0, 0)]))
    e = fresh(img, [])
    r, sent, _ = get(e, b'k100', True)
    res.append(expect('get of piece 0 of an empty slot -> {}', [(0, r != 0, sent)], [(True, [('ble', b'{}', 0x77)], 0, 0)]))
    e = fresh(img, [])
    e.wb(S + 3, 255)
    r, sent, reads = get(e, b'k120', False)
    res.append(expect('get of a piece: position not known -> P', [(0, r != 0, reads)], [(True, [IDS[('click', 1)][0]], 0, 0)]))
    e = fresh(img, [])
    r, sent, reads = get(e, b'model', False)
    res.append(expect('get model: strcmp result 0, the stock answer follows', [(0, r, sent, reads)], [(0, [], [], 0, 0)]))
    for t in (b'battery', b'firmware', b'k', b'k1', b'k13', b'k40', b'k01', b'k1/', b'k118', b'k11/', b'k11a', b'k1111', b'k410', b'k130', b'K11', b'x11', b''):
        e = fresh(img, [])
        r, sent, reads = get(e, t, True)
        res.append(expect(f'get {t.decode()!r}: no answer, no read, the stock answer skipped',
                          [(0, r != 0, sent, reads)], [(True, [], [], 0, 0)]))

    print(f'\n{sum(res)} of {len(res)} checks passed, {sum(1 for r in res if not r)} failed')
    return 0 if all(res) else 1


if __name__ == '__main__':
    import patch
    stock = open(sys.argv[2], 'rb').read()
    _, patch_labels, _, _, _ = patch.build(stock)
    sys.exit(main())


