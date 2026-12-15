#!/usr/bin/env python3
"""Collect remaining Weekly and 5h quota percentages for local CLIs:
antigravity (/usage), claude (/usage), codex (app-server RPC), grok (/usage).
Outputs a single JSON document to stdout.
"""
import concurrent.futures
import datetime
import json
import os
import pathlib
import re
import select
import signal
import subprocess
import sys
import time
try:
    from zoneinfo import ZoneInfo
except Exception:
    ZoneInfo = None

HOME = pathlib.Path.home()
PREFIX = os.environ.get('PREFIX', '/data/data/app.agdeck/files/usr')
ROOT = pathlib.Path(__file__).resolve().parent.parent
STATE = pathlib.Path(os.environ.get('DECK_STATE') or (ROOT / 'state'))
TMUX_BIN = os.path.join(PREFIX, 'bin', 'tmux') if os.path.exists(os.path.join(PREFIX, 'bin', 'tmux')) else '/usr/bin/tmux'


def find_bin(candidates):
    for c in candidates:
        if c and os.path.exists(c):
            return c
    return candidates[0]


AGY_BIN = find_bin([os.path.join(PREFIX, 'bin', 'agy'), str(HOME / '.local/bin/agy'), '/usr/local/bin/agy'])
CLAUDE_BIN = find_bin([os.path.join(PREFIX, 'bin', 'claude'), str(HOME / '.local/bin/claude'), '/usr/local/bin/claude'])
CODEX_BIN = find_bin([os.path.join(PREFIX, 'bin', 'codex'), str(HOME / '.local/bin/codex'), '/usr/local/bin/codex'])
GROK_BIN = find_bin([str(ROOT / 'server/grok-wrapper.sh'), str(HOME / '.grok/bin/grok'), os.path.join(PREFIX, 'bin', 'grok')])


def clamp_pct(v):
    if v is None:
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    if n != n:
        return None
    return max(0, min(100, int(round(n))))


_MONTHS = {
    'jan': 1, 'january': 1, 'feb': 2, 'february': 2, 'mar': 3, 'march': 3,
    'apr': 4, 'april': 4, 'may': 5, 'jun': 6, 'june': 6, 'jul': 7, 'july': 7,
    'aug': 8, 'august': 8, 'sep': 9, 'sept': 9, 'september': 9,
    'oct': 10, 'october': 10, 'nov': 11, 'november': 11, 'dec': 12, 'december': 12,
}


def _resolve_tz(name):
    local_tz = datetime.datetime.now().astimezone().tzinfo or datetime.timezone.utc
    if not name:
        return local_tz
    n = name.strip()
    up = n.upper()
    if up in ('UTC', 'GMT', 'Z'):
        return datetime.timezone.utc
    if ZoneInfo is not None:
        try:
            return ZoneInfo(n)
        except Exception:
            pass
    return local_tz


def parse_reset_timestamp(text, now_ts=None):
    """Parse a CLI reset string into Unix epoch milliseconds, or None."""
    s = str(text or '').strip()
    if not s:
        return None
    now = float(now_ts if now_ts is not None else time.time())

    # 1. Relative duration: "131h 4m", "54m", "2d 3h 15m", "in 4h 20m"
    rel_clean = re.sub(r'^in\s+', '', s, flags=re.I).strip()
    if re.fullmatch(r'(?:\d+\s*[wdhms]\s*)+', rel_clean, re.I):
        total = 0
        for num, unit in re.findall(r'(\d+)\s*([wdhms])', rel_clean, re.I):
            u = unit.lower()
            v = int(num)
            if u == 'w':
                total += v * 7 * 86400
            elif u == 'd':
                total += v * 86400
            elif u == 'h':
                total += v * 3600
            elif u == 'm':
                total += v * 60
            elif u == 's':
                total += v
        return int(round((now + total) * 1000))

    # 2. Extract optional "(UTC)" / "(Europe/Berlin)" timezone suffix
    tz_name = ''
    mtz = re.search(r'\(([^)]+)\)\s*$', s)
    if mtz:
        tz_name = mtz.group(1).strip()
        s = s[:mtz.start()].strip()
    tz = _resolve_tz(tz_name)
    now_dt = datetime.datetime.fromtimestamp(now, tz=tz)

    def parse_clock(h_str, m_str, ap_str):
        h = int(h_str)
        m = int(m_str or 0)
        if ap_str:
            ap = ap_str.lower()
            if ap == 'pm' and h < 12:
                h += 12
            elif ap == 'am' and h == 12:
                h = 0
        if 0 <= h <= 23 and 0 <= m <= 59:
            return h, m
        return None

    # 3. Date + time: "Nov 23, 9am", "Nov 23 at 9:30pm", "November 24, 06:36"
    m_dt = re.search(
        r'\b([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b',
        s, re.I
    )
    if m_dt and m_dt.group(1).lower() in _MONTHS:
        month = _MONTHS[m_dt.group(1).lower()]
        day = int(m_dt.group(2))
        hm = parse_clock(m_dt.group(3), m_dt.group(4), m_dt.group(5))
        if hm:
            year = now_dt.year
            for y in (year, year + 1):
                try:
                    cand = datetime.datetime(y, month, day, hm[0], hm[1], tzinfo=tz)
                except ValueError:
                    continue
                if cand.timestamp() >= now - 12 * 3600:
                    return int(round(cand.timestamp() * 1000))

    # 4. Time only: "11:20pm", "9am", "23:20"
    m_tm = re.search(r'\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|\b(\d{1,2}):(\d{2})\b', s, re.I)
    if m_tm:
        if m_tm.group(1) is not None:
            hm = parse_clock(m_tm.group(1), m_tm.group(2), m_tm.group(3))
        else:
            hm = parse_clock(m_tm.group(4), m_tm.group(5), None)
        if hm:
            cand = now_dt.replace(hour=hm[0], minute=hm[1], second=0, microsecond=0)
            if cand.timestamp() <= now - 60:
                cand += datetime.timedelta(days=1)
            return int(round(cand.timestamp() * 1000))

    return None


def clean_env(extra=None):
    parts = [str(HOME / '.grok/bin'), str(HOME / '.local/bin'), os.path.join(PREFIX, 'bin')]
    for p in os.environ.get('PATH', '').split(':'):
        if p and p not in parts:
            parts.append(p)
    env = dict(os.environ)
    env.update({
        'HOME': str(HOME),
        'PREFIX': PREFIX,
        'PATH': ':'.join(parts),
        'TERM': 'xterm-256color',
        'COLORTERM': 'truecolor',
        'LANG': 'en_US.UTF-8',
    })
    for k in ('TMUX', 'TMUX_PANE', 'CLAUDECODE', 'DECK_TOKEN', 'BRIDGE_TOKEN', 'OPENROUTER_API_KEY', 'STT_API_KEY'):
        env.pop(k, None)
    if extra:
        env.update(extra)
    return env


def collect_descendants(root_pid):
    try:
        out = subprocess.check_output(['ps', '-e', '-o', 'pid=,ppid='], text=True, timeout=3)
    except Exception:
        return [root_pid] if root_pid > 1 else []
    children = {}
    for line in out.splitlines():
        m = re.match(r'^\s*(\d+)\s+(\d+)\s*$', line)
        if not m:
            continue
        pid, ppid = int(m.group(1)), int(m.group(2))
        if pid > 1:
            children.setdefault(ppid, []).append(pid)
    order = []
    seen = {root_pid}

    def dfs(pid):
        for ch in children.get(pid, []):
            if ch not in seen:
                seen.add(ch)
                dfs(ch)
        order.append(pid)

    if root_pid > 1:
        dfs(root_pid)
    return order


def kill_pane_tree(sock, session, env):
    try:
        pid_str = subprocess.run(
            [TMUX_BIN, '-L', sock, 'display-message', '-p', '-t', session + ':0.0', '#{pane_pid}'],
            env=env, capture_output=True, text=True, timeout=2
        ).stdout.strip()
        pids = collect_descendants(int(pid_str)) if pid_str.isdigit() else []
    except Exception:
        pids = []
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    try:
        subprocess.run([TMUX_BIN, '-L', sock, 'kill-session', '-t', '=' + session], env=env, capture_output=True, timeout=2)
    except Exception:
        pass
    if pids:
        time.sleep(0.25)
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass


def parse_antigravity_usage(screen):
    text = str(screen or '')
    # Prefer GEMINI MODELS section (primary group) when multiple model groups are listed.
    # Anchor section headings to their own line so model names inside
    # "Models within this group: ..., Gemini 4 Argon, ..." do not truncate the section.
    sections = []
    m_gem = re.search(
        r'^[ \t]*GEMINI\s+MODELS[ \t\r]*\n(.*?)(?=^[ \t]*(?:CLAUDE\s+AND\s+GPT(?:\s+MODELS)?|GEMINI\s+\d+\s+ARGON(?:\s+MODELS)?)[ \t\r]*$|\Z)',
        text,
        re.I | re.M | re.S,
    )
    if m_gem:
        sections.append(m_gem.group(1))
    sections.append(text)

    weekly = None
    five_hour = None
    weekly_reset = ''
    five_reset = ''

    for section in sections:
        mw = re.search(r'Weekly\s+Limit\s+Remaining[^\n]*\n[^\n]*?(\d+(?:\.\d+)?)\s*%', section, re.I)
        if mw:
            weekly = clamp_pct(mw.group(1))
            mr = re.search(r'Refreshes\s+in\s+([^\n]+)', section[mw.end():mw.end() + 120], re.I)
            if mr:
                weekly_reset = mr.group(1).strip()

        m5 = re.search(r'(?:Five\s+Hour|5\s*-?\s*Hour|5h)\s+Limit\s+Remaining[^\n]*\n[^\n]*?(\d+(?:\.\d+)?)\s*%', section, re.I)
        if m5:
            five_hour = clamp_pct(m5.group(1))
            mr = re.search(r'Refreshes\s+in\s+([^\n]+)', section[m5.end():m5.end() + 120], re.I)
            if mr:
                five_reset = mr.group(1).strip()

        if weekly is not None or five_hour is not None:
            break

    return {
        'weekly': weekly,
        'fiveHour': five_hour,
        'weeklyReset': weekly_reset,
        'fiveHourReset': five_reset,
        'weeklyResetAt': parse_reset_timestamp(weekly_reset),
        'fiveHourResetAt': parse_reset_timestamp(five_reset),
        'ok': weekly is not None or five_hour is not None,
    }


def parse_claude_usage(screen):
    text = str(screen or '')
    weekly = None
    five_hour = None
    weekly_reset = ''
    five_reset = ''

    def extract_remaining(block):
        m = re.search(r'(\d+(?:\.\d+)?)\s*%\s*(used|left|remaining)', block, re.I)
        if not m:
            return None
        val = float(m.group(1))
        kind = m.group(2).lower()
        return clamp_pct(100.0 - val if kind == 'used' else val)

    ms = re.search(r'Current\s+session\b(.*?)(?:Current\s+week|Usage\s+credits|$)', text, re.I | re.S)
    if ms:
        five_hour = extract_remaining(ms.group(1))
        mr = re.search(r'Resets?\s+([^\n]+)', ms.group(1), re.I)
        if mr:
            five_reset = mr.group(1).strip()

    mw = re.search(r'Current\s+week\s*\(all\s+models\)(.*?)(?:Current\s+week|What\'s\s+contributing|Usage\s+credits|$)', text, re.I | re.S)
    if not mw:
        mw = re.search(r'Current\s+week\b(.*?)(?:What\'s\s+contributing|Usage\s+credits|$)', text, re.I | re.S)
    if mw:
        weekly = extract_remaining(mw.group(1))
        mr = re.search(r'Resets?\s+([^\n]+)', mw.group(1), re.I)
        if mr:
            weekly_reset = mr.group(1).strip()

    return {
        'weekly': weekly,
        'fiveHour': five_hour,
        'weeklyReset': weekly_reset,
        'fiveHourReset': five_reset,
        'weeklyResetAt': parse_reset_timestamp(weekly_reset),
        'fiveHourResetAt': parse_reset_timestamp(five_reset),
        'ok': weekly is not None or five_hour is not None,
    }


def _epoch_to_ms(v):
    if v is None:
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    if n <= 0 or n != n:
        return None
    return int(round(n if n > 1e12 else n * 1000.0))


def _fmt_epoch_ms(ms):
    if not ms:
        return ''
    try:
        return datetime.datetime.fromtimestamp(ms / 1000.0).astimezone().strftime('%b %d, %H:%M')
    except Exception:
        return ''


def parse_codex_rate_limits(rate_limits):
    weekly = None
    five_hour = None
    weekly_reset_at = None
    five_reset_at = None
    if isinstance(rate_limits, dict):
        for key in ('primary', 'secondary'):
            w = rate_limits.get(key)
            if not isinstance(w, dict) or w.get('usedPercent') is None:
                continue
            rem = clamp_pct(100.0 - float(w['usedPercent']))
            mins = w.get('windowDurationMins') or 0
            r_ms = _epoch_to_ms(w.get('resetsAt'))
            if mins >= 1440:
                weekly = rem
                weekly_reset_at = r_ms
            elif mins > 0:
                five_hour = rem
                five_reset_at = r_ms
            elif key == 'primary' and five_hour is None:
                five_hour = rem
                five_reset_at = r_ms
            elif key == 'secondary' and weekly is None:
                weekly = rem
                weekly_reset_at = r_ms
    return {
        'weekly': weekly,
        'fiveHour': five_hour,
        'weeklyReset': _fmt_epoch_ms(weekly_reset_at),
        'fiveHourReset': _fmt_epoch_ms(five_reset_at),
        'weeklyResetAt': weekly_reset_at,
        'fiveHourResetAt': five_reset_at,
        'ok': weekly is not None or five_hour is not None,
    }


def parse_grok_usage(screen):
    text = str(screen or '')
    weekly = None
    five_hour = None
    weekly_reset = ''
    five_reset = ''

    mw = re.search(r'Weekly\s+limit[^\n]*\n(.*?)(?:5\s*-?\s*hour|Five\s+hour|Session\s+usage|Loading\s+session|$)', text, re.I | re.S)
    if mw:
        blk = mw.group(1)
        mp = re.search(r'(\d+(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?', blk, re.I)
        if mp:
            val = float(mp.group(1))
            kind = (mp.group(2) or 'used').lower()
            weekly = clamp_pct(val if kind in ('left', 'remaining') else 100.0 - val)
        mr = re.search(r'Resets?:\s*([^\n│]+)', blk, re.I)
        if mr:
            weekly_reset = mr.group(1).strip()

    m5 = re.search(r'(?:5\s*-?\s*h(?:our)?|Five\s+hour)\s+limit[^\n]*\n(.*?)(?:Weekly\s+limit|Session\s+usage|$)', text, re.I | re.S)
    if m5:
        blk = m5.group(1)
        mp = re.search(r'(\d+(?:\.\d+)?)\s*%(?:\s*(left|remaining|used))?', blk, re.I)
        if mp:
            val = float(mp.group(1))
            kind = (mp.group(2) or 'used').lower()
            five_hour = clamp_pct(val if kind in ('left', 'remaining') else 100.0 - val)
        mr = re.search(r'Resets?:\s*([^\n│]+)', blk, re.I)
        if mr:
            five_reset = mr.group(1).strip()

    return {
        'weekly': weekly,
        'fiveHour': five_hour,
        'weeklyReset': weekly_reset,
        'fiveHourReset': five_reset,
        'weeklyResetAt': parse_reset_timestamp(weekly_reset),
        'fiveHourResetAt': parse_reset_timestamp(five_reset),
        'ok': weekly is not None or five_hour is not None,
    }


def _is_unauthenticated_screen(scr):
    lo = str(scr or '').lower()
    return any(tok in lo for tok in (
        'not logged in', 'please log in', 'sign in', 'login required',
        'unauthorized', 'invalid api key', 'authenticate', 'run /login',
        'select login method'
    ))


def probe_codex():
    if not CODEX_BIN or not os.path.exists(CODEX_BIN):
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'not_installed'}
    env = clean_env()
    p = None
    try:
        p = subprocess.Popen(
            [CODEX_BIN, 'app-server'],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            text=True,
        )
        for msg in (
            {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'clientInfo': {'name': 'agent-deck', 'version': '2.0'}}},
            {'jsonrpc': '2.0', 'method': 'initialized', 'params': {}},
            {'jsonrpc': '2.0', 'id': 2, 'method': 'account/rateLimits/read', 'params': {}},
        ):
            p.stdin.write(json.dumps(msg) + '\n')
        p.stdin.flush()

        end = time.time() + 8.0
        while time.time() < end:
            r, _, _ = select.select([p.stdout], [], [], 0.2)
            if not r:
                continue
            line = p.stdout.readline()
            if not line:
                break
            try:
                j = json.loads(line)
            except ValueError:
                continue
            if j.get('id') == 2:
                err_msg = str((j.get('error') or {}).get('message') or '')
                if err_msg and _is_unauthenticated_screen(err_msg):
                    return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'unauthenticated'}
                rl = (j.get('result') or {}).get('rateLimits')
                return parse_codex_rate_limits(rl)
    except Exception:
        pass
    finally:
        if p:
            try:
                p.terminate()
                p.wait(timeout=1.0)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
    return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False}


def tmux_cmd(sock, env, *args):
    return subprocess.run([TMUX_BIN, '-L', sock, *args], env=env, capture_output=True, text=True, timeout=4).stdout


def probe_antigravity(sock):
    if not AGY_BIN or not os.path.exists(AGY_BIN):
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'not_installed'}
    env = clean_env()
    sess = 'u-agy'
    try:
        tmux_cmd(sock, env, 'new-session', '-d', '-s', sess, '-c', str(HOME), '-x', '100', '-y', '42', AGY_BIN)
        for _ in range(32):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            if _is_unauthenticated_screen(scr):
                return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'unauthenticated'}
            if 'for shortcuts' in scr.lower() or '>' in scr:
                break
        time.sleep(0.3)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', '-l', '/usage')
        time.sleep(0.5)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        time.sleep(0.6)
        scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        if 'models & quota' not in scr.lower() and 'weekly limit' not in scr.lower():
            tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        for _ in range(28):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            res = parse_antigravity_usage(scr)
            if res['weekly'] is not None and res['fiveHour'] is not None:
                return res
        final_scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        res = parse_antigravity_usage(final_scr)
        if not res['ok'] and _is_unauthenticated_screen(final_scr):
            res['reason'] = 'unauthenticated'
        return res
    except Exception:
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False}
    finally:
        kill_pane_tree(sock, sess, env)


def probe_claude(sock):
    if not CLAUDE_BIN or not os.path.exists(CLAUDE_BIN):
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'not_installed'}
    probe_dir = STATE / 'usage-probe'
    probe_dir.mkdir(parents=True, exist_ok=True)
    env = clean_env({'IS_SANDBOX': '1'})
    sess = 'u-cc'
    try:
        tmux_cmd(sock, env, 'new-session', '-d', '-s', sess, '-c', str(probe_dir), '-x', '100', '-y', '44', CLAUDE_BIN)
        for _ in range(40):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            lo = scr.lower()
            if _is_unauthenticated_screen(scr):
                return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'unauthenticated'}
            if 'trust this folder' in lo:
                if re.search(r'❯\s*(?:1\.\s*)?no\b', lo):
                    tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Down')
                    time.sleep(0.15)
                tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
                continue
            if 'fullscreen renderer' in lo:
                tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Down')
                time.sleep(0.15)
                tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
                continue
            if 'for shortcuts' in lo or '❯' in scr:
                break
        time.sleep(0.35)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', '-l', '/usage')
        time.sleep(0.5)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        time.sleep(0.6)
        scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        if 'current session' not in scr.lower() and 'current week' not in scr.lower():
            tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        for _ in range(36):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            lo = scr.lower()
            res = parse_claude_usage(scr)
            if res['ok'] and 'refreshing usage' not in lo:
                return res
        final_scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        res = parse_claude_usage(final_scr)
        if not res['ok'] and _is_unauthenticated_screen(final_scr):
            res['reason'] = 'unauthenticated'
        return res
    except Exception:
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False}
    finally:
        kill_pane_tree(sock, sess, env)


def _grok_installed():
    return any(os.path.exists(p) for p in (
        os.path.join(PREFIX, 'bin', 'grok'),
        str(HOME / '.grok/bin/grok'),
        str(HOME / '.local/bin/grok'),
    ))


def probe_grok(sock):
    if not _grok_installed() or not GROK_BIN or not os.path.exists(GROK_BIN):
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'not_installed'}
    env = clean_env()
    sess = 'u-gk'
    try:
        tmux_cmd(sock, env, 'new-session', '-d', '-s', sess, '-c', str(HOME), '-x', '100', '-y', '42', GROK_BIN)
        for _ in range(40):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            if _is_unauthenticated_screen(scr):
                return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False, 'reason': 'unauthenticated'}
            if '❯' in scr or 'shortcuts' in scr.lower():
                break
        time.sleep(0.35)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', '-l', '/usage')
        time.sleep(0.5)
        tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        time.sleep(0.6)
        scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        if 'weekly limit' not in scr.lower() and 'usage limit' not in scr.lower():
            tmux_cmd(sock, env, 'send-keys', '-t', sess + ':0.0', 'Enter')
        for _ in range(32):
            time.sleep(0.25)
            scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
            res = parse_grok_usage(scr)
            if res['ok']:
                return res
        final_scr = tmux_cmd(sock, env, 'capture-pane', '-p', '-t', sess + ':0.0')
        res = parse_grok_usage(final_scr)
        if not res['ok'] and _is_unauthenticated_screen(final_scr):
            res['reason'] = 'unauthenticated'
        return res
    except Exception:
        return {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False}
    finally:
        kill_pane_tree(sock, sess, env)


def collect_all():
    sock = f'agentendeck-usage-{os.getpid()}'
    env = clean_env()
    skip = {x.strip() for x in os.environ.get('DECK_USAGE_SKIP', '').split(',') if x.strip()}
    pause_sec = float(os.environ.get('DECK_USAGE_PAUSE', '2'))
    probes = [
        ('antigravity', lambda: probe_antigravity(sock)),
        ('claude', lambda: probe_claude(sock)),
        ('codex', probe_codex),
        ('grok', lambda: probe_grok(sock)),
    ]
    todo = [(k, fn) for k, fn in probes if k not in skip]
    agents = {}
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex:
            for idx, (k, fn) in enumerate(todo):
                fut = ex.submit(fn)
                try:
                    agents[k] = fut.result(timeout=26)
                except Exception:
                    agents[k] = {'weekly': None, 'fiveHour': None, 'weeklyReset': '', 'fiveHourReset': '', 'ok': False}
                if idx < len(todo) - 1 and pause_sec > 0:
                    time.sleep(pause_sec)
        return {'updatedAt': int(time.time() * 1000), 'agents': agents}
    finally:
        try:
            subprocess.run([TMUX_BIN, '-L', sock, 'kill-server'], env=env, capture_output=True, timeout=2)
        except Exception:
            pass


if __name__ == '__main__':
    print(json.dumps(collect_all(), ensure_ascii=False))
