"""Zeigt für eine Methode in einer APK die Abfolge von Konstanten, Strings, Feld- und Methodenaufrufen.
Kein vollständiger Disassembler – genug, um zu sehen, was eine Methode tut.

    python3 dexcalls.py <apk> <Klassen-Deskriptor> <Methodenname>
    z. B.  ... 'Lde/privat/agentendeck/local/DeckWidgetService$Factory;' getViewAt
"""
import struct
import sys
import zipfile

# Länge jeder Dalvik-Anweisung in 16-Bit-Einheiten (nach Opcode)
L = [1] * 256
for op, n in {0x02: 2, 0x03: 3, 0x05: 2, 0x06: 3, 0x08: 2, 0x09: 3, 0x13: 2, 0x14: 3, 0x15: 2, 0x16: 2,
              0x17: 3, 0x18: 5, 0x19: 2, 0x1a: 2, 0x1b: 3, 0x1c: 2, 0x1f: 2, 0x20: 2, 0x22: 2, 0x23: 2,
              0x24: 3, 0x25: 3, 0x26: 3, 0x29: 2, 0x2a: 3, 0x2b: 3, 0x2c: 3, 0xfa: 4, 0xfb: 4, 0xfc: 3,
              0xfd: 3, 0xfe: 2, 0xff: 2}.items():
    L[op] = n
for r, n in (((0x2d, 0x38), 2), ((0x38, 0x3e), 2), ((0x44, 0x52), 2), ((0x52, 0x6e), 2), ((0x6e, 0x73), 3),
             ((0x74, 0x79), 3), ((0x90, 0xb0), 2), ((0xd0, 0xe3), 2)):
    for op in range(*r):
        L[op] = n


def uleb(b, p):
    r = s = 0
    while True:
        x = b[p]; p += 1; r |= (x & 0x7f) << s; s += 7
        if x < 0x80:
            return r, p


def analyse(d, cls_name, meth_name):
    h = lambda o: struct.unpack_from('<II', d, o)
    (sn, so), (tn, to), (pn, po), (fn, fo), (mn, mo), (cn, co) = (h(56), h(64), h(72), h(80), h(88), h(96))

    def s(i):
        p = struct.unpack_from('<I', d, so + 4 * i)[0]
        _, p = uleb(d, p)
        return d[p:d.index(b'\0', p)].decode('utf-8', 'replace')
    t = lambda i: s(struct.unpack_from('<I', d, to + 4 * i)[0])

    def field(i):
        c, _, n = struct.unpack_from('<HHI', d, fo + 8 * i)
        return f'{t(c)}->{s(n)}'

    def meth(i):
        c, _, n = struct.unpack_from('<HHI', d, mo + 8 * i)
        return f'{t(c).split("/")[-1]}.{s(n)}'

    for ci in range(cn):
        ctype, _, _, _, _, _, cdata, _ = struct.unpack_from('<8I', d, co + 32 * ci)
        if t(ctype) != cls_name or not cdata:
            continue
        p = cdata
        sf, p = uleb(d, p); inf, p = uleb(d, p); dm, p = uleb(d, p); vm, p = uleb(d, p)
        for _ in range(sf + inf):
            _, p = uleb(d, p); _, p = uleb(d, p)
        idx = 0
        for k in range(dm + vm):
            if k == dm:
                idx = 0
            diff, p = uleb(d, p); _, p = uleb(d, p); code, p = uleb(d, p)
            idx += diff
            if meth(idx).split('.')[-1] != meth_name or not code:
                continue
            n = struct.unpack_from('<I', d, code + 12)[0]
            ins = code + 16
            pc = 0
            while pc < n:
                u = struct.unpack_from('<H', d, ins + 2 * pc)[0]
                op = u & 0xff
                if u in (0x100, 0x200, 0x300):            # Daten-Blöcke (switch / array)
                    size = struct.unpack_from('<H', d, ins + 2 * pc + 2)[0]
                    if u == 0x100: pc += 4 + size * 2
                    elif u == 0x200: pc += 2 + size * 4
                    else:
                        w, cnt = struct.unpack_from('<HI', d, ins + 2 * pc + 2)
                        pc += 4 + (cnt * w + 1) // 2
                    continue
                a = struct.unpack_from('<H', d, ins + 2 * pc + 2)[0] if L[op] > 1 else 0
                if op == 0x1a:
                    print(f'  "{s(a)}"')
                elif op == 0x14:
                    v = struct.unpack_from('<i', d, ins + 2 * pc + 2)[0]
                    print(f'  const {v:#x}' if (v >> 24) & 0xff == 0x7f else f'  const {v}')
                elif op == 0x15:
                    print(f'  const {a << 16:#x}')
                elif 0x52 <= op <= 0x6d:
                    print(f'  field {field(a)}')
                elif 0x6e <= op <= 0x78:
                    print(f'  call  {meth(a)}')
                pc += L[op]
            return True
    return False


apk, cls_name, meth_name = sys.argv[1:4]
z = zipfile.ZipFile(apk)
for name in sorted(n for n in z.namelist() if n.endswith('.dex')):
    if analyse(z.read(name), cls_name, meth_name):
        break
else:
    print('nicht gefunden')
