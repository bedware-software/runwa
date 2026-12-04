"""pi32v2 disassembler over pi.py's table.
usage: pidis.py <image.bin> <start> <end> [base=0x1E00120] [--plain]
Offsets printed are file offsets; branch targets are file offsets too. Addresses inside the image are
annotated with the string found there or '@offset'."""
import sys
import pi

import re
T = pi.Table()
BR = re.compile(r'(?:goto|call|gotoss) \{([a-z])\}')


def numeric(f, raw):
    if f.kind in ('uimm', 'simm'):
        return pi.fvalue(f, raw)
    if f.kind == 'modimm':
        v = pi.modimm(raw)
        return v ^ 0xFFFFFFFF if f.invert else v
    if f.kind == 'bit':
        return 1 << raw
    return None


def regno(f, raw):
    if f.kind in ('gpr', 'gpr_lo'):
        return raw
    if f.kind == 'gpr_hi':
        return raw + 8
    return None


class Dis:
    def __init__(self, data, base):
        self.b = data
        self.base = base
        self.n = len(data)
        self.regs = {}
        self.cmp = {}        # reg -> last unsigned bound seen in a compare-branch (for tbb/tbh table sizes)

    def s_at(self, addr):
        off = addr - self.base
        if not 0 <= off < self.n:
            return None
        e = self.b.find(b'\0', off, off + 80)
        t = self.b[off:e if e >= 0 else off + 60]
        if len(t) >= 2 and all(32 <= x < 127 or x in (9, 10, 13) for x in t):
            return t.decode().encode('unicode_escape').decode()[:70]
        return None

    def ann(self, v):
        if v is None:
            return ''
        v &= 0xFFFFFFFF
        s = self.s_at(v)
        if s is not None:
            return f' "{s}"'
        if self.base <= v < self.base + self.n:
            return f' @{v - self.base:06x}'
        return ''

    def one(self, o):
        """-> (length, text, notes)"""
        r = T.decode(self.b, o)
        if r is None:
            w = self.b[o] | self.b[o + 1] << 8
            self.regs.clear()
            return 2, f'.word {w:#06x}', ''
        i, raw, ln = r
        text = T.text(i, raw)
        notes = []
        syn = i.syntax
        F = i.fields
        # branch / call targets
        tgt = None
        bm = BR.search(syn)
        if bm and F[bm.group(1)].kind == 'simm':
            tgt = o + ln + pi.fvalue(F[bm.group(1)], raw[bm.group(1)])
            a = (self.base + tgt) & 0xFFFFFFFF
            if 0 <= tgt < self.n:
                notes.append(f'-> {tgt:06x}')
            else:
                notes.append(f'-> addr {a:#x}')
        if i.block:
            t = pi.fvalue(F[i.block['then']], raw[i.block['then']])
            e = pi.fvalue(F[i.block['else']], raw[i.block['else']])
            notes.append(f'then {t}' + (f', else {e}' if e else ''))
        # compare bounds for table branches
        if 'goto {n}' in syn and syn.startswith('if (') and 'r' in F and 'i' in F:
            rn = regno(F['r'], raw['r']); v = numeric(F['i'], raw['i'])
            if rn is not None and v is not None:
                self.cmp[rn] = (v, syn)
        # register constant tracking (linear, best effort)
        if syn.startswith('call') or 'callns' in syn:
            for k in range(4):
                self.regs.pop(k, None)
        elif syn.startswith('{{') or '= [sp++]' in syn:
            self.regs.clear()
        else:
            first = None
            m = pi.TOKEN.match(syn)
            if m and m.group(2):
                first = m.group(2)
            if first and first in F:
                f0 = F[first]
                d = regno(f0, raw[first])
                rest = syn[m.end():]
                if f0.kind == 'pair':
                    self.regs.pop(2 * raw[first], None); self.regs.pop(2 * raw[first] + 1, None)
                elif d is not None:
                    newv = None
                    toks = pi.TOKEN.findall(rest)
                    names = [t[1] for t in toks if t[1]]
                    core = rest.replace('  #', '')
                    if core.startswith(' = ') and len(names) == 1 and core == ' = {' + names[0] + '}':
                        f1 = F[names[0]]
                        nv = numeric(f1, raw[names[0]])
                        if nv is not None:
                            newv = nv
                        else:
                            s = regno(f1, raw[names[0]])
                            if s is not None:
                                newv = self.regs.get(s)
                    elif core.startswith(' = ') and len(names) == 2 and core == ' = {' + names[0] + '} + {' + names[1] + '}':
                        s = regno(F[names[0]], raw[names[0]]); nv = numeric(F[names[1]], raw[names[1]])
                        if s is not None and nv is not None and s in self.regs:
                            newv = self.regs[s] + nv
                    elif core.startswith(' += ') and len(names) == 1 and core == ' += {' + names[0] + '}':
                        nv = numeric(F[names[0]], raw[names[0]])
                        if nv is not None and d in self.regs:
                            newv = self.regs[d] + nv
                    if newv is None:
                        self.regs.pop(d, None)
                    else:
                        self.regs[d] = newv & 0xFFFFFFFF
                        if newv & 0xFFFFFFFF > 0xFFF:
                            notes.append(f'={newv & 0xFFFFFFFF:#x}' + self.ann(newv))
            # base registers changed by ++ addressing
            for name, f in F.items():
                rn = regno(f, raw[name])
                if rn is not None and ('[++{' + name in syn or '[{' + name + '}++' in syn):
                    self.regs.pop(rn, None)
        if i.hw:
            notes.append(f'hw:{i.hw}')
        return ln, text, '  ; ' + ' '.join(notes) if notes else ''

    def run(self, start, end, plain=False):
        o = start
        out = []
        while o < end:
            ln, text, notes = self.one(o)
            raw = self.b[o:o + ln]
            hx = ' '.join(f'{raw[k] | raw[k + 1] << 8:04x}' for k in range(0, ln, 2))
            out.append(f'{o:06x}: {hx:<14} {text}{notes}')
            o += ln
            # table branches: data follows
            if text.startswith('tbb [') or text.startswith('tbh ['):
                rn = int(text[text.index('[r') + 2:text.index(']')])
                wide = text.startswith('tbh')
                bound = self.cmp.get(rn)
                cnt = None
                if bound:
                    v, syn = bound
                    if '>' in syn and '>=' not in syn:      # if (r > v) goto default
                        cnt = v + 1
                    elif '>=' in syn:
                        cnt = v
                if cnt is None or cnt > 256:
                    out.append(f'        ; table size unknown')
                    continue
                tb = o
                tgts = []
                for k in range(cnt):
                    e = (self.b[tb + 2 * k] | self.b[tb + 2 * k + 1] << 8) if wide else self.b[tb + k]
                    tgts.append(tb + 2 * e)
                size = cnt * (2 if wide else 1)
                size += size & 1
                out.append(f'{tb:06x}: .table {cnt} x {"h" if wide else "b"}: ' + ' '.join(f'{k}->{t:06x}' for k, t in enumerate(tgts)))
                o = tb + size
                self.regs.clear()
        return out


if __name__ == '__main__':
    a = [x for x in sys.argv[1:] if not x.startswith('--')]
    data = open(a[0], 'rb').read()
    start, end = int(a[1], 0), int(a[2], 0)
    base = int(a[3], 0) if len(a) > 3 else 0x1E00120
    d = Dis(data, base)
    sys.stdout.reconfigure(encoding='utf-8')
    print('\n'.join(d.run(start, min(end, len(data) & ~1))))
