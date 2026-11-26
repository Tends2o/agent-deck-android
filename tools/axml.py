"""Minimaler Leser für Androids binäres XML (Layouts, Drawables) aus einer APK."""
import struct, sys, zipfile
def strings(buf, off):
    _, hsize, size, count, scount, flags, sstart, _ = struct.unpack_from('<HHIIIIII', buf, off)
    utf8 = flags & 0x100; out = []
    for i in range(count):
        p = off + sstart + struct.unpack_from('<I', buf, off + hsize + 4 * i)[0]
        if utf8:
            n = buf[p]; p += 2 if n & 0x80 else 1
            n = buf[p]; 
            if n & 0x80: n = ((n & 0x7f) << 8) | buf[p + 1]; p += 2
            else: p += 1
            out.append(buf[p:p + n].decode('utf-8', 'replace'))
        else:
            n = struct.unpack_from('<H', buf, p)[0]; out.append(buf[p + 2:p + 2 + 2 * n].decode('utf-16-le', 'replace'))
    return out
def dump(buf):
    pos, st, depth, res = 8, [], 0, []
    while pos < len(buf):
        typ, hsize, size = struct.unpack_from('<HHI', buf, pos)
        if typ == 0x0001: st = strings(buf, pos)
        elif typ == 0x0102:
            ns, name, aoff, asize, acount = struct.unpack_from("<IIHHH", buf, pos + 16)
            attrs = []
            for i in range(acount):
                a = pos + 16 + aoff + 20 * i
                ans, aname, araw, _, _, dtype, data = struct.unpack_from('<IIIHBBI', buf, a)
                v = st[araw] if araw != 0xffffffff else {0x01: f'@0x{data:08x}', 0x03: st[data] if data < len(st) else data, 0x10: data, 0x11: hex(data), 0x12: bool(data), 0x1c: f'#{data:08x}', 0x1d: f'#{data:08x}', 0x05: f'dim:{data:x}'}.get(dtype, f'{dtype:#x}:{data:#x}')
                attrs.append(f'{st[aname]}={v}')
            print('  ' * depth + f'<{st[name]} ' + ' '.join(attrs) + '>'); depth += 1
        elif typ == 0x0103: depth -= 1
        pos += size
z = zipfile.ZipFile(sys.argv[1])
for n in sys.argv[2:]:
    print(f'=== {n}'); dump(z.read(n))
