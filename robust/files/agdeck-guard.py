#!/usr/bin/env python3
# agdeck-robust: agdeck-guard v1
"""agdeck-guard – schützt Agenten vor Selbst-Updates, die in Agent Deck nicht (richtig) laufen.

Die Starter (bin/agy, bin/grok) rufen das vor jedem Start auf. Im Normalfall ist es nach einem
Dateivergleich (Inode, Größe, Zeit) sofort fertig. Hat sich ein Programm verändert (Update):
  1. Termux-Pfade auf diese App umschreiben (libexec/agdeck/repatch.py), wo nötig
  2. agy: LD_PRELOAD nicht mehr löschen lassen (gleich lange Umbenennung), damit termux-exec
     in den Shells des Agenten ankommt
  3. Funktionstest (<programm> --version)
  4. Test ok   → diese Fassung als „zuletzt funktionierend“ sichern
     Test fehlt → letzte funktionierende Fassung zurückholen, wenn die den Test besteht
                  (besteht auch die ihn nicht, liegt es nicht am Update → nichts ändern)
Ein Fehler hier blockiert nie den Start – die Starter starten danach in jedem Fall.

    agdeck-guard.py antigravity|grok
"""
import fcntl
import json
import os
import shutil
import subprocess
import sys

PREFIX = os.environ.get('PREFIX') or '/data/data/app.agdeck/files/usr'
HOME = os.environ.get('HOME') or '/data/data/app.agdeck/files/home'
STATE = os.path.join(PREFIX, 'var', 'lib', 'agdeck', 'guard')
OLD_ID = 'com' + '.termux'      # zerteilt, damit das Umschreiben beim Bauen der App es nicht ersetzt
NEW_ID = os.path.basename(os.path.dirname(os.path.dirname(PREFIX)))    # app.agdeck
AGY_DIR = os.path.join(PREFIX, 'libexec', 'agdeck', 'agy')


def agents():
    grok = os.path.realpath(os.path.join(HOME, '.grok', 'bin', 'grok'))
    return {
        'antigravity': dict(files=[f'{AGY_DIR}/agy', f'{AGY_DIR}/agy.va39'], repatch=True,
                            keep_preload=[f'{AGY_DIR}/agy'], test=[f'{AGY_DIR}/agy', '--version']),
        'grok': dict(files=[grok], repatch=False, keep_preload=[], test=[grok, '--version']),
    }


def log(msg):
    print(f'agdeck-guard: {msg}', file=sys.stderr)


def ident(path):
    st = os.stat(path)
    return f'{st.st_ino}:{st.st_size}:{st.st_mtime_ns}'


def current(cfg):
    return {f: ident(f) for f in cfg['files'] if os.path.exists(f)}


def load(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save(path, data):
    tmp = f'{path}.{os.getpid()}'
    with open(tmp, 'w') as f:
        json.dump(data, f)
    os.replace(tmp, path)


def copy_atomic(src, dst):
    tmp = f'{dst}.agdeck-tmp.{os.getpid()}'
    shutil.copyfile(src, tmp)
    os.chmod(tmp, os.stat(src).st_mode & 0o7777)
    os.replace(tmp, dst)


def test_ok(cfg):
    env = {k: v for k, v in os.environ.items() if k != 'LD_PRELOAD'}
    env.setdefault('PREFIX', PREFIX)
    try:
        r = subprocess.run(cfg['test'], env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, timeout=60)
        return r.returncode == 0
    except Exception:
        return False


def adapt(cfg, files):
    """Pfade umschreiben und LD_PRELOAD-Löschen abstellen."""
    if cfg['repatch'] and files:
        subprocess.run([sys.executable, '-I', os.path.join(PREFIX, 'libexec', 'agdeck', 'repatch.py'),
                        '--old', OLD_ID, '--new', NEW_ID, '--files', *files],
                       stdin=subprocess.DEVNULL, capture_output=True, timeout=600)
    for f in cfg['keep_preload']:
        if not os.path.exists(f):
            continue
        data = open(f, 'rb').read()
        n = data.count(b'LD_PRELOAD\x00')
        if n == 1:
            tmp = f'{f}.agdeck-tmp.{os.getpid()}'
            with open(tmp, 'wb') as out:
                out.write(data.replace(b'LD_PRELOAD\x00', b'AGDECK_NOP\x00'))
            os.chmod(tmp, os.stat(f).st_mode & 0o7777)
            os.replace(tmp, f)
        elif n > 1:
            log(f'{os.path.basename(f)}: LD_PRELOAD kommt {n}× vor – nicht angepasst (läuft, aber ohne termux-exec)')


def guard(name):
    cfg = agents()[name]
    os.makedirs(STATE, exist_ok=True)
    state_path = os.path.join(STATE, f'{name}.json')
    if load(state_path).get('files') == current(cfg):
        return 0                                     # Normalfall: nichts geändert
    with open(os.path.join(STATE, f'{name}.lock'), 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = load(state_path)
        if state.get('files') == current(cfg):
            return 0                                 # ein paralleler Start hat es schon erledigt
        if not all(os.path.exists(f) for f in cfg['files']):
            return 0                                 # nicht (vollständig) installiert
        changed = [f for f in cfg['files'] if state.get('files', {}).get(f) != ident(f)]
        adapt(cfg, changed)
        good = os.path.join(STATE, name, 'last-good')
        if test_ok(cfg):
            os.makedirs(good, exist_ok=True)
            for f in cfg['files']:
                copy_atomic(f, os.path.join(good, os.path.basename(f)))
            if state:
                log(f'{name}: neue Fassung erkannt, angepasst und getestet – ok')
            save(state_path, {'files': current(cfg), 'status': 'ok'})
            return 0
        backups = [os.path.join(good, os.path.basename(f)) for f in cfg['files']]
        if all(os.path.exists(b) for b in backups):
            rejected = os.path.join(STATE, name, 'rejected')
            os.makedirs(rejected, exist_ok=True)
            for f in cfg['files']:
                copy_atomic(f, os.path.join(rejected, os.path.basename(f)))
            for f, b in zip(cfg['files'], backups):
                copy_atomic(b, f)
            if test_ok(cfg):
                log(f'{name}: das Update läuft hier nicht – letzte funktionierende Fassung wiederhergestellt '
                    f'(defekte Fassung: {rejected})')
                save(state_path, {'files': current(cfg), 'status': 'restored'})
                return 0
            for f in cfg['files']:                   # liegt nicht am Update → neue Fassung behalten
                copy_atomic(os.path.join(rejected, os.path.basename(f)), f)
            log(f'{name}: Funktionstest schlägt fehl – auch mit der alten Fassung, liegt also nicht am Update; '
                'unverändert gelassen')
        else:
            log(f'{name}: Funktionstest schlägt fehl, keine gesicherte Fassung vorhanden – unverändert gelassen')
        save(state_path, {'files': current(cfg), 'status': 'test-failed'})
        return 0


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in agents():
        print(__doc__.strip().split('\n\n')[-1], file=sys.stderr)
        return 2
    try:
        return guard(sys.argv[1])
    except Exception as e:
        log(f'Fehler: {e} – Start geht trotzdem weiter')
        return 1


if __name__ == '__main__':
    sys.exit(main())
