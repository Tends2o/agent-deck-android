#!/usr/bin/env python3
"""repatch – schreibt Termux-.deb-Pakete auf eine andere App-ID gleicher Länge um.

Ersetzt jedes Pfad-Vorkommen "/<alt-id>" durch "/<neu-id>" in
  * Namen, Symlink- und Hardlink-Zielen im data.tar
  * Dateiinhalten (Bytes, UTF-8 und UTF-16LE) – rekursiv auch in
    gzip / xz / bzip2 / zstd / zip / tar (erkannt am Inhalt, nicht an der Endung)
  * Steuerdateien (postinst & Co., conffiles); md5sums wird neu berechnet

Modi:
  repatch.py --old com.termux --new app.agdeck --out DIR a.deb b.deb ...
  repatch.py --old com.termux --new app.agdeck --hook   (apt Pre-Install-Pkgs: .deb-Pfade auf stdin, Umschreiben an Ort und Stelle)
"""
import argparse
import bz2
import gzip
import hashlib
import io
import json
import lzma
import os
import re
import sys
import tarfile
import time
import zipfile

try:
    from compression import zstd  # Python >= 3.14
except ImportError:  # pragma: no cover
    zstd = None

MAX_DEPTH = 8
# "com.termux.<x>" bleibt unverändert, wenn <x> eine andere App oder eine Java-Klasse ist.
KEEP_SUFFIXES = [b'termuxam', b'api', b'x11', b'widget', b'boot', b'styling', b'tasker',
                 b'window', b'float', b'gui', b'nix', b'shared']


def fix_dex(data):
    import zlib
    data = bytearray(data)
    data[12:32] = hashlib.sha1(bytes(data[32:])).digest()
    data[8:12] = (zlib.adler32(bytes(data[12:])) & 0xffffffff).to_bytes(4, 'little')
    return bytes(data)


def sniff(data):
    if data[:2] == b'\x1f\x8b':
        return 'gz'
    if data[:6] == b'\xfd7zXZ\x00':
        return 'xz'
    if data[:3] == b'BZh' and data[4:10] == b'\x31\x41\x59\x26\x53\x59':
        return 'bz2'
    if data[:4] == b'\x28\xb5\x2f\xfd':
        return 'zst'
    if data[:4] in (b'PK\x03\x04', b'PK\x05\x06'):
        return 'zip'
    if len(data) >= 262 and data[257:262] == b'ustar':
        return 'tar'
    return None


def decompress(kind, data):
    if kind == 'gz':
        return gzip.decompress(data)
    if kind == 'xz':
        return lzma.decompress(data)
    if kind == 'bz2':
        return bz2.decompress(data)
    if kind == 'zst':
        if zstd is None:
            raise RuntimeError('zstd nicht verfügbar')
        return zstd.decompress(data)
    raise ValueError(kind)


def compress(kind, data):
    if kind == 'gz':
        return gzip.compress(data, compresslevel=9, mtime=0)
    if kind == 'xz':
        return lzma.compress(data, format=lzma.FORMAT_XZ, preset=6)
    if kind == 'bz2':
        return bz2.compress(data, 9)
    if kind == 'zst':
        return zstd.compress(data, level=19)
    raise ValueError(kind)


class Patcher:
    def __init__(self, old, new):
        if len(old) != len(new):
            raise SystemExit(f'App-IDs müssen gleich lang sein: {old!r} ({len(old)}) vs {new!r} ({len(new)})')
        self.old_id, self.new_id = old, new
        self.old_s, self.new_s = '/' + old, '/' + new
        self.pairs = [
            (self.old_s.encode(), self.new_s.encode()),
            (self.old_s.encode('utf-16-le'), self.new_s.encode('utf-16-le')),
        ]
        self.bare = old.encode()
        self.new_bare = new.encode()
        # Auch der reine App-Name wird ersetzt (z. B. "com.termux/com.termux.app.TermuxService",
        # Intent-Aktionen, User-Agent). Ausgenommen: Namen, die zu ANDEREN Apps oder zu
        # Java-Klassen in mitgelieferten .apk/.dex gehören (z. B. com.termux.termuxam.Am).
        self.bare_sub = re.compile(re.escape(self.bare) + rb'(?![.](?:' + rb'|'.join(KEEP_SUFFIXES) + rb')(?![A-Za-z0-9_]))')
        self.bare_re = re.compile(rb'[\x20-\x7e]{0,40}' + re.escape(self.bare) + rb'[\x20-\x7e]{0,40}')
        self.reset()

    def reset(self):
        self.stats = {
            'dateien_geaendert': 0,
            'ersetzungen': 0,
            'verschachtelt': {},
            'namen_geaendert': 0,
            'link_ziele_geaendert': 0,
            'nicht_entpackbar': [],
            'signiert_veraendert': [],
            'rest_vorkommen': [],
            'sonstige_erwaehnungen': set(),
        }

    # --- Bytes -------------------------------------------------------------
    def raw(self, data):
        n = 0
        for o, nw in self.pairs:
            c = data.count(o)
            if c:
                data = data.replace(o, nw)
                n += c
        if data[:4] == b'dex\n':
            # In .dex-Dateien ist die Stringtabelle sortiert – nur Pfade (gleiche Länge, gleicher
            # Präfix "/") anfassen und danach die Prüfsummen neu berechnen.
            if n:
                data = fix_dex(data)
                self.stats['dex_geaendert'] = self.stats.get('dex_geaendert', 0) + 1
            return data, n
        if self.bare in data:
            data, c = self.bare_sub.subn(self.new_bare, data)
            n += c
        return data, n

    def note_bare(self, data):
        if self.bare in data:
            for m in self.bare_re.finditer(data):
                if len(self.stats['sonstige_erwaehnungen']) < 400:
                    self.stats['sonstige_erwaehnungen'].add(m.group(0).decode('ascii', 'replace').strip())

    def blob(self, data, where, depth=0):
        """Gibt (neue_daten, anzahl_ersetzungen) zurück."""
        kind = sniff(data)
        if kind and depth < MAX_DEPTH:
            try:
                if kind == 'zip':
                    return self.zip_bytes(data, where, depth)
                if kind == 'tar':
                    out, n, _ = self.tar_bytes(data, where, depth)
                    return out, n
                inner = decompress(kind, data)
            except Exception as e:  # falscher Treffer oder kaputte Datei → als Bytes behandeln
                inner = None
                if self.old_s.encode() in data:
                    self.stats['nicht_entpackbar'].append(f'{where} ({kind}: {e})')
            if inner is not None:
                new_inner, n = self.blob(inner, where + f'[{kind}]', depth + 1)
                self.stats['verschachtelt'][kind] = self.stats['verschachtelt'].get(kind, 0) + 1
                if n:
                    return compress(kind, new_inner), n
                return data, 0
        new, n = self.raw(data)
        self.note_bare(new)
        if self.old_s.encode() in new or (new[:4] != b'dex\n' and self.bare_sub.search(new)):
            self.stats['rest_vorkommen'].append(where)
        return new, n

    # --- Archive -----------------------------------------------------------
    def zip_bytes(self, data, where, depth):
        src = zipfile.ZipFile(io.BytesIO(data))
        changed = 0
        entries = []
        signed = any(re.match(r'META-INF/.*\.(SF|RSA|DSA|EC)$', i.filename) for i in src.infolist())
        for info in src.infolist():
            content = src.read(info)
            new_name = info.filename.replace(self.old_s, self.new_s)
            new_content, n = self.blob(content, f'{where}!{info.filename}', depth + 1)
            changed += n + (new_name != info.filename)
            entries.append((info, new_name, new_content))
        self.stats['verschachtelt']['zip'] = self.stats['verschachtelt'].get('zip', 0) + 1
        if not changed:
            return data, 0
        if signed:
            self.stats['signiert_veraendert'].append(where)
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as dst:
            if src.comment:
                dst.comment = src.comment
            for info, new_name, content in entries:
                zi = zipfile.ZipInfo(new_name, date_time=info.date_time)
                zi.compress_type = info.compress_type
                zi.external_attr = info.external_attr
                zi.create_system = info.create_system
                zi.extra = info.extra
                zi.comment = info.comment
                dst.writestr(zi, content)
        return out.getvalue(), changed

    def tar_bytes(self, data, where, depth, want_md5=False):
        src = tarfile.open(fileobj=io.BytesIO(data), mode='r:')
        out = io.BytesIO()
        dst = tarfile.open(fileobj=out, mode='w:', format=tarfile.GNU_FORMAT)
        total = 0
        md5 = {}
        for m in src.getmembers():
            name = m.name.replace(self.old_s, self.new_s)
            if name != m.name:
                self.stats['namen_geaendert'] += 1
                total += 1
                m.name = name
            if m.linkname:
                ln = m.linkname.replace(self.old_s, self.new_s)
                if ln != m.linkname:
                    self.stats['link_ziele_geaendert'] += 1
                    total += 1
                    m.linkname = ln
            # Pfade in PAX-Kopfzeilen nicht doppelt schreiben lassen
            m.pax_headers = {k: v for k, v in m.pax_headers.items() if k not in ('path', 'linkpath')}
            if m.isreg():
                content = src.extractfile(m).read()
                new, n = self.blob(content, f'{where}:{name}', depth + 1)
                if n:
                    self.stats['dateien_geaendert'] += 1
                    total += n
                m.size = len(new)
                if want_md5:
                    md5[name[2:] if name.startswith('./') else name.lstrip('/')] = hashlib.md5(new).hexdigest()
                dst.addfile(m, io.BytesIO(new))
            else:
                dst.addfile(m)
        dst.close()
        return out.getvalue(), total, md5


def read_ar(raw):
    if raw[:8] != b'!<arch>\n':
        raise ValueError('keine .deb-Datei (ar-Kennung fehlt)')
    pos, members = 8, []
    while pos + 60 <= len(raw):
        hdr = raw[pos:pos + 60]
        name = hdr[:16].decode().strip().rstrip('/')
        size = int(hdr[48:58].decode().strip())
        pos += 60
        members.append((name, raw[pos:pos + size]))
        pos += size + (size & 1)
    return members


def write_ar(members):
    out = io.BytesIO()
    out.write(b'!<arch>\n')
    now = str(int(time.time())).encode()
    for name, data in members:
        hdr = (name.encode().ljust(16) + now.ljust(12) + b'0'.ljust(6) + b'0'.ljust(6)
               + b'100644'.ljust(8) + str(len(data)).encode().ljust(10) + b'`\n')
        assert len(hdr) == 60
        out.write(hdr)
        out.write(data)
        if len(data) & 1:
            out.write(b'\n')
    return out.getvalue()


def tar_member_data(name, blob):
    for ext, kind in (('.xz', 'xz'), ('.gz', 'gz'), ('.zst', 'zst'), ('.bz2', 'bz2')):
        if name.endswith(ext):
            return decompress(kind, blob)
    return blob


def patch_deb(p, raw, label):
    p.reset()
    members = read_ar(raw)
    out_members, total, md5 = [], 0, None
    names = [n for n, _ in members]
    # data.tar zuerst, damit md5sums danach neu geschrieben werden kann
    data_name = next(n for n in names if n.startswith('data.tar'))
    data_tar = tar_member_data(data_name, dict(members)[data_name])
    new_data, n, md5 = p.tar_bytes(data_tar, label, 0, want_md5=True)
    total += n
    for name, blob in members:
        if name == 'debian-binary':
            out_members.append((name, blob))
        elif name.startswith('control.tar'):
            ctl = tar_member_data(name, blob)
            new_ctl, n, _ = p.tar_bytes(ctl, label + ':control', 0)
            total += n
            new_ctl = rewrite_md5sums(new_ctl, md5)
            out_members.append(('control.tar.zst', zstd.compress(new_ctl, level=3) if zstd else new_ctl))
        elif name.startswith('data.tar'):
            out_members.append(('data.tar.zst', zstd.compress(new_data, level=3) if zstd else new_data))
        else:
            out_members.append((name, blob))
    if not zstd:
        out_members = [(n.replace('.tar.zst', '.tar'), b) for n, b in out_members]
    p.stats['ersetzungen'] = total
    return write_ar(out_members)


def rewrite_md5sums(ctl_tar, md5):
    src = tarfile.open(fileobj=io.BytesIO(ctl_tar), mode='r:')
    if not any(m.name.lstrip('./') == 'md5sums' for m in src.getmembers()):
        return ctl_tar
    out = io.BytesIO()
    dst = tarfile.open(fileobj=out, mode='w:', format=tarfile.GNU_FORMAT)
    for m in src.getmembers():
        if m.name.lstrip('./') == 'md5sums' and m.isreg():
            body = ''.join(f'{h}  {path}\n' for path, h in sorted(md5.items())).encode()
            m.size = len(body)
            dst.addfile(m, io.BytesIO(body))
        elif m.isreg():
            dst.addfile(m, src.extractfile(m))
        else:
            dst.addfile(m)
    dst.close()
    return out.getvalue()


def summary(p, label, secs):
    s = dict(p.stats)
    s['sonstige_erwaehnungen'] = sorted(s['sonstige_erwaehnungen'])[:40]
    return {'paket': label, 'sekunden': round(secs, 2), **s}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--old', required=True)
    ap.add_argument('--new', required=True)
    ap.add_argument('--out')
    ap.add_argument('--hook', action='store_true', help='apt Pre-Install-Pkgs: .deb-Pfade von stdin, in place')
    ap.add_argument('--report')
    ap.add_argument('--files', action='store_true', help='beliebige Dateien (z. B. heruntergeladene Programme) an Ort und Stelle umschreiben')
    ap.add_argument('debs', nargs='*')
    a = ap.parse_args()
    p = Patcher(a.old, a.new)
    if a.files:
        for f in a.debs:
            st = os.stat(f)
            data = open(f, 'rb').read()
            new, n = p.blob(data, os.path.basename(f))
            if n:
                tmp = f + '.repatch.tmp'
                with open(tmp, 'wb') as out:
                    out.write(new)
                os.chmod(tmp, st.st_mode & 0o7777)
                os.replace(tmp, f)
            print(f'repatch: {f}: {n} Ersetzungen', file=sys.stderr)
        return
    if a.hook:
        jobs = [(line.strip(), line.strip()) for line in sys.stdin if line.strip().endswith('.deb')]
    else:
        os.makedirs(a.out, exist_ok=True)
        jobs = [(d, os.path.join(a.out, os.path.basename(d))) for d in a.debs]
    reports = []
    for src, dst in jobs:
        t0 = time.time()
        raw = open(src, 'rb').read()
        label = os.path.basename(src)
        new = patch_deb(p, raw, label)
        tmp = dst + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(new)
        os.replace(tmp, dst)
        r = summary(p, label, time.time() - t0)
        reports.append(r)
        if a.hook:
            print(f'repatch: {label}: {r["ersetzungen"]} Ersetzungen', file=sys.stderr)
        else:
            print(json.dumps({k: r[k] for k in ('paket', 'sekunden', 'ersetzungen', 'dateien_geaendert', 'verschachtelt')}, ensure_ascii=False), flush=True)
    if a.report:
        with open(a.report, 'w') as f:
            json.dump(reports, f, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
