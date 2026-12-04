"""Text assembler for pi32v2 on top of pi.py's instruction table.

Source lines are written exactly as the disassembler prints them, so every line is verified by decoding
the produced bytes back and comparing the text. Extras:
  name:                 label
  goto @name / call @name / if (...) goto @name      branch to a label
  ... @0x19214          branch to a file offset of the image
  ... @A:0x2117f80      branch to an absolute CPU address (ROM)
  rN = &name            32-bit address of a label (CPU address), always the 6-byte form
  .half a, b, ...       16-bit little-endian data
Words listed in `reserved` must hold 0x0000: no instruction covers such a word, and the code jumps over it
(the word before it holds a short goto), so it is never executed.
"""
import re
import pi

BASE = 0x1E00120
T = pi.Table()
FORMS = [i for i in T.insns if not i.block and '?' not in i.syntax and '#' not in i.syntax]
NOP = b'\x00\x00'


def _rx(i):
    """regex for an instruction's printed text, with one group per field occurrence."""
    out, names = '', []
    pos = 0
    for m in pi.TOKEN.finditer(i.syntax):
        out += re.escape(i.syntax[pos:m.start()])
        if m.group(0) in ('{{', '}}'):
            out += re.escape(m.group(0)[0])
        else:
            plus, name = m.groups()
            names.append((name, bool(plus)))
            out += r'((?:\+-?\d+)?)' if plus else r'(.+?)'
        pos = m.end()
    out += re.escape(i.syntax[pos:])
    return re.compile('^' + out + '$'), names


RX = {i.id: _rx(i) for i in FORMS}
_bf = {}


def raw_of(f, text):
    """raw field value whose printed operand is `text`, or None."""
    k = f.kind
    try:
        if k in ('uimm', 'simm'):
            return pi.fraw(f, int(text, 0))
        if k == 'modimm':
            v = int(text, 0) & 0xFFFFFFFF
            r = pi.modimm_enc((v ^ 0xFFFFFFFF) if f.invert else v)
            return r
    except ValueError:
        return None
    if f.width > 16:
        return None
    key = (id(f), text)
    if key not in _bf:
        _bf[key] = next((r for r in range(1 << f.width) if pi.operand(f, r) == text), None)
    return _bf[key]


def encode_line(text, forms=None):
    """all (size, bytes, id) encodings whose decoded text equals `text`, shortest first."""
    res = []
    for i in forms or FORMS:
        rx, names = RX[i.id]
        m = rx.match(text)
        if not m:
            continue
        raw, ok = {}, True
        for (name, plus), g in zip(names, m.groups()):
            f = i.fields[name]
            if plus:
                g = g[1:] if g else '0'
            r = raw_of(f, g)
            if r is None or (name in raw and raw[name] != r):
                ok = False
                break
            raw[name] = r
        if not ok or set(raw) != set(i.fields):
            continue
        b = T.enc(i.id, **raw)
        d = T.decode(b, 0)
        if d is None or d[2] != len(b) or T.text(d[0], d[1]) != text:
            continue
        res.append((len(b), b, i.id))
    res.sort(key=lambda t: t[0])
    return res


TGT = re.compile(r'@(A:)?(0x[0-9a-fA-F]+|[A-Za-z_]\w*)')
ADR = re.compile(r'^(r\d+) = &(\w+)$')


class Asm:
    def __init__(self, origin, reserved=()):
        self.origin = origin
        self.reserved = set(reserved)
        self.items = []      # ('label', name) | ('insn', text) | ('data', bytes)

    def src(self, text):
        for line in text.split('\n'):
            line = line.split(';')[0].rstrip()
            s = line.strip()
            if not s:
                continue
            if s.endswith(':') and re.match(r'^\w+:$', s):
                self.items.append(('label', s[:-1]))
            elif s.startswith('.half'):
                vals = [int(x, 0) for x in s[5:].split(',')]
                self.items.append(('data', b''.join(v.to_bytes(2, 'little') for v in vals)))
            else:
                self.items.append(('insn', s))
        return self

    def _resolve(self, name, absolute, labels):
        if name.startswith('0x'):
            v = int(name, 16)
            return v - BASE if absolute else v
        return labels.get(name)

    def _enc(self, text, addr, labels, minsize):
        m = ADR.match(text)
        if m:
            t = labels.get(m.group(2))
            val = (BASE + (t if t is not None else self.origin)) & 0xFFFFFFFF
            c = [x for x in encode_line(f'{m.group(1)} = {val}') if x[0] == 6]
            if not c:
                raise ValueError(f'no 6-byte form for: {text}')
            return c[0]
        m = TGT.search(text)
        if not m:
            c = encode_line(text)
            if not c:
                raise ValueError(f'cannot encode: {text}')
            return c[0]
        tgt = self._resolve(m.group(2), bool(m.group(1)), labels)
        best = None
        for size in (2, 4, 6):
            if size < minsize:
                continue
            rel = (tgt if tgt is not None else addr) - (addr + size)
            t = text[:m.start()] + str(rel) + text[m.end():]
            c = [x for x in encode_line(t) if x[0] == size]
            if c:
                best = c[0]
                break
        if best is None:
            raise ValueError(f'cannot encode branch: {text} (target {tgt})')
        return best

    def _island(self, addr, size):
        """the reserved island [a, b) that an item of `size` bytes placed at addr would touch, or None.
        A reserved word w must stay 0x0000 and is never executed: the word before it holds a jump over it."""
        for w in sorted(self.reserved):
            a = w - 2 if w - 2 >= self.origin else w
            b = w + 2
            if addr < b and addr + size > a:
                return a, b, w
        return None

    def build(self):
        sizes = {}
        labels = {}
        for _ in range(60):
            addr = self.origin
            out = bytearray()
            listing = []
            new_labels = {}
            pending = []
            changed = False

            def skip(addr, size):
                """jump over reserved islands in the way of an item of `size` bytes; returns the new address."""
                while True:
                    isl = self._island(addr, size)
                    if isl is None:
                        return addr
                    a, b, w = isl
                    if addr < w:
                        c = [x for x in encode_line(f'goto {b - (addr + 2)}') if x[0] == 2]
                        if not c:
                            raise ValueError(f'no short goto from {addr:#x} to {b:#x}')
                        out.extend(c[0][1])
                        listing.append((addr, c[0][1], f'goto {b - (addr + 2)}   ; over the reserved word'))
                        addr += 2
                    elif addr > w:
                        raise ValueError(f'address {addr:#x} is inside a reserved word')
                    while addr < b:
                        out.extend(NOP)
                        listing.append((addr, NOP, '.zero' + ('   ; reserved (string start)' if addr == w else '')))
                        addr += 2

            def bind(addr):
                for name in pending:
                    new_labels[name] = addr
                    listing.append((addr, b'', name + ':'))
                pending.clear()

            for k, (kind, v) in enumerate(self.items):
                if kind == 'label':
                    pending.append(v)
                    continue
                if kind == 'data':
                    addr = skip(addr, len(v))
                    bind(addr)
                    out += v
                    listing.append((addr, v, '.data'))
                    addr += len(v)
                    continue
                size, b, fid = self._enc(v, addr, labels, sizes.get(k, 0))
                na = skip(addr, size)
                if na != addr:
                    addr = na
                    size, b, fid = self._enc(v, addr, labels, sizes.get(k, 0))
                    if self._island(addr, size):
                        raise ValueError(f'{v}: does not fit between reserved words at {addr:#x}')
                if size != sizes.get(k):
                    if size < sizes.get(k, 0):
                        size, b, fid = self._enc(v, addr, labels, sizes[k])
                    else:
                        sizes[k] = size
                        changed = True
                bind(addr)
                out += b
                listing.append((addr, b, v))
                addr += size
            bind(addr)
            if new_labels == labels and not changed:
                return bytes(out), labels, listing
            labels = new_labels
        raise ValueError('layout did not converge')


if __name__ == '__main__':
    import sys
    for t in sys.argv[1:]:
        print(t, '->', [(s, b.hex(), i) for s, b, i in encode_line(t)])
