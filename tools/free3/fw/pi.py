"""pi32v2 table-driven decoder / encoder (own implementation).
The instruction table is isa/pi32v2.toml from github.com/jvitkauskas/pi32v2-isa (CC0), format: its docs/TABLE-FORMAT.md.
Only the data file is used; this code is written from the format description.

  import pi; T = pi.Table()
  T.decode(data, off) -> (insn, raw_fields, length) | None
  T.text(insn, raw) -> assembly text as JieLi's objdump prints it
  T.enc('id', a=1, ...) -> bytes (raw field values);  T.encv('id', a=..) -> bytes from printed values
  python pi.py selftest      # every example in the table must decode to its own text
"""
import os, re, sys, tomllib

HERE = os.path.dirname(os.path.abspath(__file__))
SR = ["reti", "rete", "retx", "rets", "sr4", "psr", "cnum", "uspn", "sspn", "icfgn", "icfgs", "icfg", "usp", "ssp", "sp", "pc"]
TOKEN = re.compile(r"\{\{|\}\}|\{(\+?)([a-z])\}")


class Field:
    def __init__(self, name, spec, enc):
        if isinstance(spec, str):
            spec = {'kind': spec}
        self.name = name
        self.kind = spec['kind']
        self.letters = spec.get('letters', name)
        self.values = spec.get('values')
        self.invert = spec.get('invert', False)
        self.decimal = spec.get('decimal', False)
        self.lead = spec.get('lead')
        self.zero_as = spec.get('zero_as')
        self.scale = spec.get('scale', 1)
        self.add = spec.get('add', 0)
        self.bits = []          # positions from the MSB of the first word, most significant first
        for L in self.letters:
            ps = [i for i, c in enumerate(enc) if c == L]
            if not ps:
                raise ValueError(f'field {name}: letter {L} not in encoding')
            self.bits += ps
        self.width = len(self.bits)


class Insn:
    def __init__(self, d):
        self.id = d['id']
        self.syntax = d['syntax']
        self.words = d['encoding']
        self.nbits = 16 * len(self.words)
        self.size = 2 * len(self.words)
        enc = ''.join(self.words)
        self.enc = enc
        self.mask = int(''.join('1' if c in '01' else '0' for c in enc), 2)
        self.value = int(''.join(c if c in '01' else '0' for c in enc), 2)
        self.fields = {n: Field(n, s, enc) for n, s in d.get('fields', {}).items()}
        self.block = d.get('block')
        self.body = d.get('body')
        self.summary = d.get('summary', '')
        self.examples = d.get('example', [])
        self.group = d.get('group', '')
        self.status = d.get('status', '')
        self.hw = d.get('hw')
        # first-word mask/value for the index
        self.m1 = self.mask >> (self.nbits - 16)
        self.v1 = self.value >> (self.nbits - 16)


def modimm(raw):
    if raw >> 10 == 0:
        xy = raw & 0xFF
        return [xy, xy * 0x00010001, xy * 0x01000100, xy * 0x01010101][raw >> 8 & 3]
    rot, byte = raw >> 7, 0x80 | (raw & 0x7F)
    return ((byte >> rot) | (byte << (32 - rot))) & 0xFFFFFFFF


def modimm_enc(v):
    """raw 12-bit field for a 32-bit value, or None."""
    v &= 0xFFFFFFFF
    for raw in range(4096):
        if modimm(raw) == v:
            return raw
    return None


def runs(regs):
    out, k = [], 0
    while k < len(regs):
        j = k
        while j + 1 < len(regs) and regs[j + 1] == regs[j] - 1:
            j += 1
        if j - k >= 2:
            out.append(f"r{regs[k]}-r{regs[j]}")
        else:
            out += [f"r{r}" for r in regs[k:j + 1]]
        k = j + 1
    return ", ".join(out)


def fvalue(f, raw):
    """number a uimm/simm field stands for."""
    if f.kind == 'simm' and raw >= 1 << (f.width - 1):
        raw -= 1 << f.width
    if raw == 0 and f.zero_as is not None:
        return f.zero_as
    return raw * f.scale + f.add


def fraw(f, val):
    """raw field value for a printed number of a uimm/simm field (inverse of fvalue); raises if not encodable."""
    if f.zero_as is not None and val == f.zero_as:
        return 0
    q, r = divmod(val - f.add, f.scale)
    if r:
        raise ValueError(f'{f.name}: {val} not a multiple of {f.scale} (+{f.add})')
    if f.kind == 'simm':
        if not -(1 << (f.width - 1)) <= q < (1 << (f.width - 1)):
            raise ValueError(f'{f.name}: {val} out of range')
        q &= (1 << f.width) - 1
    elif not 0 <= q < (1 << f.width):
        raise ValueError(f'{f.name}: {val} out of range')
    return q


def operand(f, raw):
    k = f.kind
    if k in ('gpr', 'gpr_lo'):
        return f"r{raw}"
    if k == 'gpr_hi':
        return f"r{raw + 8}"
    if k == 'pair':
        return f"r{2 * raw + 1}_r{2 * raw}"
    if k == 'pair_regs':
        return f"r{2 * (raw >> 2) + (raw >> 1 & 1)},r{2 * (raw >> 2) + (raw & 1)}"
    if k == 'sr':
        return SR[raw]
    if k == 'bit':
        return str(1 << raw)
    if k == 'invbit':
        return str(0xFFFFFFFF ^ (1 << raw))
    if k == 'rlist4':
        hi, lo = (3, raw) if raw < 4 else (raw, 4)
        return runs(list(range(hi, lo - 1, -1)))
    if k == 'rmask':
        regs = runs([r for r in range(15, -1, -1) if raw >> r & 1])
        if f.lead:
            return f"{f.lead}, {regs}" if regs else f.lead
        return regs
    if k == 'modimm':
        v = modimm(raw)
        if f.invert:
            v ^= 0xFFFFFFFF
        return str(v) if f.decimal else f"0x{v:X}"
    if k == 'enum':
        return f.values[raw]
    if k == 'srmask':
        return ", ".join(SR[r] for r in range(f.width - 1, -1, -1) if raw >> r & 1)
    return str(fvalue(f, raw))


class Table:
    def __init__(self, path=None):
        path = path or os.path.join(HERE, 'isa', 'pi32v2.toml')
        with open(path, 'rb') as fh:
            doc = tomllib.load(fh)
        assert doc['format'] == 1
        self.insns = [Insn(d) for d in doc['insn']]
        self.by_id = {i.id: i for i in self.insns}
        self._idx = {}

    def cands(self, w1):
        c = self._idx.get(w1)
        if c is None:
            c = self._idx[w1] = [i for i in self.insns if w1 & i.m1 == i.v1]
        return c

    @staticmethod
    def _val(data, off, nwords):
        v = 0
        for k in range(nwords):
            v = (v << 16) | data[off + 2 * k] | (data[off + 2 * k + 1] << 8)
        return v

    def decode(self, data, off=0):
        if off + 2 > len(data):
            return None
        w1 = data[off] | data[off + 1] << 8
        for i in self.cands(w1):
            if off + i.size > len(data):
                continue
            v = self._val(data, off, len(i.words))
            if v & i.mask == i.value:
                raw = {}
                for n, f in i.fields.items():
                    x = 0
                    for p in f.bits:
                        x = (x << 1) | ((v >> (i.nbits - 1 - p)) & 1)
                    raw[n] = x
                return i, raw, i.size
        return None

    def text(self, insn, raw):
        def sub(m):
            if m.group(0) in ('{{', '}}'):
                return m.group(0)[0]
            plus, name = m.groups()
            t = operand(insn.fields[name], raw[name])
            if plus:
                return '' if t == '0' else '+' + t
            return t
        return TOKEN.sub(sub, insn.syntax)

    def enc(self, id_, **raw):
        i = self.by_id[id_]
        if set(raw) != set(i.fields):
            raise ValueError(f'{id_}: fields {sorted(i.fields)} wanted, got {sorted(raw)}')
        v = i.value
        for n, f in i.fields.items():
            x = raw[n]
            if not 0 <= x < (1 << f.width):
                raise ValueError(f'{id_}: field {n} value {x} does not fit {f.width} bits')
            for k, p in enumerate(f.bits):
                if (x >> (f.width - 1 - k)) & 1:
                    v |= 1 << (i.nbits - 1 - p)
        out = bytearray()
        for k in range(len(i.words)):
            w = (v >> (16 * (len(i.words) - 1 - k))) & 0xFFFF
            out += bytes((w & 0xFF, w >> 8))
        return bytes(out)

    def encv(self, id_, **vals):
        """encode from printed values: registers as ints (r5 -> 5, r13 for gpr_hi -> 13), numbers for uimm/simm,
        the 32-bit value for modimm, bit value for 'bit'. Other kinds: raw."""
        i = self.by_id[id_]
        raw = {}
        for n, f in i.fields.items():
            x = vals[n]
            if f.kind in ('uimm', 'simm'):
                x = fraw(f, x)
            elif f.kind == 'gpr_hi':
                x -= 8
            elif f.kind == 'modimm':
                want = (x ^ 0xFFFFFFFF) if f.invert else x
                x = modimm_enc(want)
                if x is None:
                    raise ValueError(f'{id_}: {vals[n]:#x} is not a modified immediate')
            elif f.kind == 'bit':
                x = x.bit_length() - 1
            raw[n] = x
        b = self.enc(id_, **raw)
        return b


def selftest():
    T = Table()
    bad = 0; n = 0
    for i in T.insns:
        for ex in i.examples:
            b = bytes.fromhex(ex['bytes'])
            n += 1
            r = T.decode(b, 0)
            if r is None:
                bad += 1; print('UNDECODED', i.id, ex['bytes'], ex['text']); continue
            j, raw, ln = r
            t = T.text(j, raw)
            if j.id != i.id or ln != len(b) or t != ex['text']:
                bad += 1
                if bad < 40:
                    print('MISMATCH', i.id, ex['bytes'], '| want:', ex['text'], '| got:', j.id, t)
            else:
                # the encoder must reproduce the bytes from the raw fields (ignored '-' bits are written as 0)
                e = T.enc(j.id, **raw)
                if e != b:
                    v1 = T._val(b, 0, len(b) // 2); v2 = T._val(e, 0, len(e) // 2)
                    if (v1 ^ v2) & j.mask or any((v1 ^ v2) >> (j.nbits - 1 - p) & 1 for f in j.fields.values() for p in f.bits):
                        bad += 1; print('ENC MISMATCH', i.id, ex['bytes'], e.hex())
    print(f'{len(T.insns)} forms, {n} examples, {bad} bad')
    return bad


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == 'selftest':
        sys.exit(1 if selftest() else 0)
