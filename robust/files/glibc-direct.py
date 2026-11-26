#!/usr/bin/env python3
# agdeck-robust: glibc-direct v2
"""glibc-direct – macht ein glibc-Programm (z. B. Claude Code) unter Android direkt startbar.

Linux-Programme erwarten ihren Lader unter /lib/ld-linux-aarch64.so.1, den es auf Android
nicht gibt. Startet man sie stattdessen über den Lader ("ld.so programm"), hält sich das
Programm für den Lader (/proc/self/exe). Claude Code ruft sich aber für sein eingebautes
grep/find (ugrep/bfs) selbst wieder auf – und erwischt dann den Lader statt sich selbst.

Lösung: Der Lader-Pfad im Programm (ELF-Eintrag PT_INTERP, feste Länge) wird durch einen
kurzen Pfad im App-Ordner ersetzt, der als Symlink auf den glibc-Lader zeigt:
    /data/data/<app-id>/ld  ->  $PREFIX/glibc/lib/ld-linux-aarch64.so.1
Dateigröße und alle anderen Bytes bleiben gleich (auch die angehängten Daten von Bun-Programmen).
Umgestellt wird eine Kopie; nur wenn sie mit --version startet, ersetzt sie das Original.
Ändert sich später glibc, wird das umgestellte Programm erneut getestet.

    glibc-direct.py ensure <programm>
        Exit 0: Programm ist direkt startbar und getestet (ggf. gerade umgestellt)
        Exit 1: geht nicht – der Aufrufer startet über den Lader oder nimmt eine andere Version
    glibc-direct.py link
        legt nur den Symlink /data/data/<app-id>/ld an bzw. repariert ihn
"""
import fcntl
import hashlib
import os
import shutil
import struct
import subprocess
import sys

PREFIX = os.environ.get('PREFIX') or '/data/data/app.agdeck/files/usr'
APP_DIR = os.path.dirname(os.path.dirname(PREFIX))          # /data/data/app.agdeck
LINK = os.path.join(APP_DIR, 'ld')
LOADER = os.path.join(PREFIX, 'glibc', 'lib', 'ld-linux-aarch64.so.1')
LIBC = os.path.join(PREFIX, 'glibc', 'lib', 'libc.so.6')
STATE_DIR = os.path.join(PREFIX, 'var', 'lib', 'agdeck', 'glibc-direct')
GLIBC_INTERPS = (b'/lib/ld-linux-aarch64.so.1', b'/lib64/ld-linux-aarch64.so.1')


def log(msg):
    print(f'glibc-direct: {msg}', file=sys.stderr)


def ident(path):
    st = os.stat(path)
    return f'{st.st_ino}:{st.st_size}:{st.st_mtime_ns}'


def find_interp(path):
    """(offset, groesse, inhalt) des PT_INTERP-Eintrags, oder None."""
    with open(path, 'rb') as f:
        h = f.read(64)
        if h[:4] != b'\x7fELF' or h[4] != 2 or h[5] != 1:   # 64 Bit, little endian
            return None
        phoff = struct.unpack_from('<Q', h, 32)[0]
        phentsize, phnum = struct.unpack_from('<HH', h, 54)
        for i in range(phnum):
            f.seek(phoff + i * phentsize)
            ptype, _, off, _, _, filesz = struct.unpack('<IIQQQQ', f.read(40))
            if ptype == 3:
                f.seek(off)
                return off, filesz, f.read(filesz).rstrip(b'\x00')
    return None


def ensure_link():
    if os.path.islink(LINK):
        if os.readlink(LINK) == LOADER:
            return True
        log(f'{LINK} zeigt woandershin – wird korrigiert')
    elif os.path.lexists(LINK):
        log(f'{LINK} existiert und ist kein Symlink – nicht angefasst')
        return False
    tmp = f'{LINK}.tmp.{os.getpid()}'
    os.symlink(LOADER, tmp)
    os.replace(tmp, LINK)
    return True


def runs(path):
    env = {k: v for k, v in os.environ.items() if k != 'LD_PRELOAD'}
    try:
        r = subprocess.run([path, '--version'], env=env, capture_output=True, timeout=120)
    except Exception as e:
        log(f'Test von {os.path.basename(path)} fehlgeschlagen: {e}')
        return False
    if r.returncode != 0:
        log(f'Test von {os.path.basename(path)} fehlgeschlagen (Exit {r.returncode}): {r.stderr[:300]!r}')
    return r.returncode == 0


def state_file(target):
    return os.path.join(STATE_DIR, hashlib.sha1(os.path.realpath(target).encode()).hexdigest()[:16])


def verified(target):
    """Wurde genau diese Datei mit genau dieser glibc schon erfolgreich getestet?"""
    try:
        with open(state_file(target)) as f:
            return f.read().strip() == f'{ident(target)} {ident(LIBC)}'
    except OSError:
        return False


def remember(target):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = state_file(target) + f'.{os.getpid()}'
    with open(tmp, 'w') as f:
        f.write(f'{ident(target)} {ident(LIBC)}\n')
    os.replace(tmp, state_file(target))


def ensure(target):
    if not os.access(LOADER, os.X_OK):
        return 1
    info = find_interp(target)
    if not info:
        return 1
    off, size, interp = info
    new = LINK.encode()
    if interp == new:
        if not ensure_link():
            return 1
        if verified(target):
            return 0
        if runs(target):                      # z. B. nach einem glibc-Update erneut prüfen
            remember(target)
            return 0
        return 1
    if interp not in GLIBC_INTERPS or len(new) + 1 > size:
        return 1
    if not ensure_link():
        return 1

    os.makedirs(STATE_DIR, exist_ok=True)
    with open(os.path.join(STATE_DIR, 'lock'), 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        info = find_interp(target)                 # evtl. hat ein anderer Start schon umgestellt
        if info and info[2] == new:
            return 0 if (verified(target) or runs(target)) else 1
        d, name = os.path.split(target)
        tmp = os.path.join(d, f'.{name}.glibc-direct.{os.getpid()}')
        try:
            log(f'stelle {name} auf direkten Start um (einmalig pro Version) …')
            shutil.copyfile(target, tmp)
            with open(tmp, 'r+b') as f:
                f.seek(off)
                f.write(new.ljust(size, b'\x00'))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, os.stat(target).st_mode & 0o7777)
            if not runs(tmp):
                log('bleibe beim Start über den Lader')
                os.unlink(tmp)
                return 1
            os.replace(tmp, target)
            remember(target)
            log('fertig')
            return 0
        except Exception as e:
            log(f'Umstellung fehlgeschlagen: {e} – bleibe beim Lader')
            try:
                os.unlink(tmp)
            except FileNotFoundError:
                pass
            return 1


def main():
    try:
        if len(sys.argv) == 3 and sys.argv[1] == 'ensure':
            return ensure(sys.argv[2])
        if len(sys.argv) == 2 and sys.argv[1] == 'link':
            return 0 if (not os.access(LOADER, os.X_OK) or ensure_link()) else 1
    except Exception as e:
        log(f'Fehler: {e}')
        return 1
    print(__doc__.strip().split('\n\n')[-1], file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main())
