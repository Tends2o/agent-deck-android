"""Entpackt ein Archiv in einen leeren Ordner. Pfade nach außen, Geräte und fremde Verweise weist tarfile selbst ab.

Aufruf: python3 -I unpack.py <archiv> <ziel> [regex …]   – mit Mustern werden nur passende Dateien geschrieben.
Ein einzelner gemeinsamer Oberordner fällt weg, damit die Muster für jede Fassung gleich bleiben.
"""
import io, os, re, shutil, stat, sys, tarfile, zipfile

LIMIT = 6 * 1024 ** 3


class Counted(io.RawIOBase):
    """Datei, die beim Lesen meldet, wie weit sie ist."""
    def __init__(self, path):
        self.f, self.size, self.n, self.told = open(path, 'rb'), max(1, os.path.getsize(path)), 0, 0

    def readable(self):
        return True

    def readinto(self, b):
        k = self.f.readinto(b)
        self.n += k
        if self.n - self.told > self.size / 50:
            self.told = self.n
            print('%', self.n, self.size, flush=True)
        return k


def in_one_go(archive, dest):
    """Ohne Muster genügt ein Durchgang: Bei großen bz2-Archiven halbiert das die Wartezeit."""
    total = count = 0
    with tarfile.open(fileobj=io.BufferedReader(Counted(archive), 1 << 20), mode='r|*') as t:
        for m in t:
            total += m.size
            if total > LIMIT:
                sys.exit('archive too large')
            if not (m.isdir() or m.isfile() or m.issym() or m.islnk()):
                continue
            t.extract(m, dest, filter='data')
            count += not m.isdir()
    if not count:
        sys.exit('nothing matched')
    top = os.listdir(dest)
    if len(top) == 1 and os.path.isdir(os.path.join(dest, top[0])) and not os.path.islink(os.path.join(dest, top[0])):
        hold = os.path.join(dest, '.top')
        os.rename(os.path.join(dest, top[0]), hold)
        for n in os.listdir(hold):
            os.rename(os.path.join(hold, n), os.path.join(dest, n))
        os.rmdir(hold)
    print(count)


def main(archive, dest, patterns):
    keep = [re.compile(p) for p in patterns]
    os.makedirs(dest, exist_ok=True)
    if os.listdir(dest):
        sys.exit('target not empty')
    is_zip = zipfile.is_zipfile(archive)
    if not is_zip and not keep:
        return in_one_go(archive, dest)
    names = []
    if is_zip:
        with zipfile.ZipFile(archive) as z:
            infos = [i for i in z.infolist()]
            names = [i.filename for i in infos]
            total = sum(i.file_size for i in infos)
    else:
        with tarfile.open(archive) as t:
            members = t.getmembers()
            names = [m.name for m in members]
            total = sum(m.size for m in members)
    if total > LIMIT:
        sys.exit('archive too large')
    parts = [n.removeprefix('./') for n in names]
    tops = {p.split('/', 1)[0] for p in parts if p and p != '.'}
    strip = len(tops) == 1 and any('/' in p for p in parts)

    def place(name):
        name = name.removeprefix('./').rstrip('/')
        if strip:
            name = name.split('/', 1)[1] if '/' in name else ''
        if not name or name.startswith('/') or '..' in name.split('/'):
            return None
        return name if not keep or any(k.search(name) for k in keep) else None

    count = 0
    if is_zip:
        with zipfile.ZipFile(archive) as z:
            for i in infos:
                to = place(i.filename)
                if not to or i.is_dir() or stat.S_ISLNK(i.external_attr >> 16):
                    continue
                full = os.path.join(dest, to)
                os.makedirs(os.path.dirname(full), exist_ok=True)
                with z.open(i) as src, open(full, 'wb') as out:
                    shutil.copyfileobj(src, out, 1 << 20)
                if (i.external_attr >> 16) & 0o111:
                    os.chmod(full, 0o755)
                count += 1
    else:
        with tarfile.open(archive) as t:
            for m in members:
                to = place(m.name)
                if not to or m.isdir():
                    continue
                if not (m.isfile() or m.issym() or m.islnk()):
                    continue
                if m.islnk():
                    link = place(m.linkname)
                    if not link:
                        continue
                    m = m.replace(name=to, linkname=link, deep=False)
                else:
                    m = m.replace(name=to, deep=False)
                t.extract(m, dest, filter='data')
                count += 1
    if not count:
        sys.exit('nothing matched')
    print(count)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], sys.argv[3:])
