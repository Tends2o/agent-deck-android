#!/usr/bin/env python3
"""retarget – schreibt ein tar-Archiv (Linux-Umgebung, Sicherung …) auf eine andere App-ID um.

Arbeitet Eintrag für Eintrag im Datenstrom und nutzt dafür den Patcher aus repatch.py: Pfade,
Symlink-Ziele und Dateiinhalte, auch in verschachtelten Archiven. Die IDs müssen gleich lang sein
(Binärdateien werden byteweise umgeschrieben).

    python3 retarget.py --old app.agdeck --new app.agdtst ein.tar.gz aus.tar.gz
    tar -cf - … | python3 retarget.py --old … --new … - aus.tar      (von stdin; .tar = unkomprimiert)
"""
import argparse
import importlib.util
import io
import os
import sys
import tarfile
import time

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('repatch', os.path.join(here, 'repatch.py'))
repatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repatch)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--old', required=True)
    ap.add_argument('--new', required=True)
    ap.add_argument('src', help='Archiv oder - für stdin')
    ap.add_argument('dst', help='Ziel; Endung .tar.gz = komprimiert, .tar = unkomprimiert')
    a = ap.parse_args()
    p = repatch.Patcher(a.old, a.new)
    tmp = a.dst + '.tmp'
    src = tarfile.open(fileobj=sys.stdin.buffer, mode='r|*') if a.src == '-' else tarfile.open(a.src, 'r|*')
    dst = tarfile.open(tmp, 'w|gz' if a.dst.endswith('.gz') else 'w|', format=tarfile.GNU_FORMAT)
    total = changed = size = 0
    t0 = last = time.time()
    with src, dst:
        for m in src:
            m.name = m.name.replace(p.old_s, p.new_s)
            if m.linkname:
                m.linkname = m.linkname.replace(p.old_s, p.new_s)
            m.pax_headers = {}
            if m.isreg():
                data = src.extractfile(m).read()
                new, n = p.blob(data, m.name)
                changed += bool(n)
                size += len(new)
                m.size = len(new)
                dst.addfile(m, io.BytesIO(new))
            else:
                dst.addfile(m)
            total += 1
            if time.time() - last > 15:
                last = time.time()
                print(f'retarget: {total} Einträge, {size / 1e9:.2f} GB …', file=sys.stderr, flush=True)
    os.replace(tmp, a.dst)
    print(f'retarget: {total} Einträge, {changed} Dateien umgeschrieben ({a.old} → {a.new}), '
          f'{size / 1e9:.2f} GB in {time.time() - t0:.0f} s', file=sys.stderr)


if __name__ == '__main__':
    main()
