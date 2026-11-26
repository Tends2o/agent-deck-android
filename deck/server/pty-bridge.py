#!/usr/bin/env python3
"""Zero-compile Termux PTY bridge for attaching to tmux sessions with live resize.
Intercepts tmux client capability/color queries (OSC 10/11, DA1/DA2) so they are
answered cleanly to tmux itself and never forwarded into xterm.js or agent prompts.
"""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios

# Queries tmux sends to an attached terminal client on attach/refresh
OSC_QUERY_RE = re.compile(rb'\x1b\](1[012]);\?(?:\x07|\x1b\\)')
DA_QUERY_RE = re.compile(rb'\x1b\[(?:0?c|>0?c|>q)')
# Strip tmux's own client smcup/rmcup (alt-screen) so xterm.js keeps its normal scrollback buffer.
# Actual pane alt-screen mode (e.g. Claude Code, vim) is tracked authoritatively via tmux #{alternate_on}.
ALT_SCREEN_RE = re.compile(rb'\x1b\[\?(?:47|1047|1049)[hl]')


def set_winsize(fd, cols, rows):
    cols = max(20, min(300, int(cols)))
    rows = max(2, min(150, int(rows)))
    winsize = struct.pack('HHHH', rows, cols, 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def filter_and_answer_queries(master_fd, data):
    if b'\x1b' not in data:
        return data
    has_osc = b'\x1b]' in data and b';?' in data
    has_da = b'\x1b[' in data and (b'c' in data or b'>q' in data)
    has_alt = b'\x1b[?' in data and (b'47' in data or b'1049' in data)
    if not has_osc and not has_da and not has_alt:
        return data

    replies = []
    cleaned = data

    if has_alt:
        cleaned = ALT_SCREEN_RE.sub(b'', cleaned)

    if has_osc:
        def handle_osc(m):
            code = m.group(1)
            if code == b'10':
                replies.append(b'\x1b]10;rgb:f4f4/f3f3/eeee\x1b\\')
            elif code == b'11':
                replies.append(b'\x1b]11;rgb:0707/0707/0909\x1b\\')
            elif code == b'12':
                replies.append(b'\x1b]12;rgb:1414/b8b8/a6a6\x1b\\')
            return b''

        cleaned = OSC_QUERY_RE.sub(handle_osc, cleaned)

    if has_da:
        def handle_da(m):
            seq = m.group(0)
            if seq in (b'\x1b[c', b'\x1b[0c'):
                replies.append(b'\x1b[?62;22c')
            elif seq in (b'\x1b[>c', b'\x1b[>0c'):
                replies.append(b'\x1b[>0;276;0c')
            return b''

        cleaned = DA_QUERY_RE.sub(handle_da, cleaned)

    for rep in replies:
        try:
            os.write(master_fd, rep)
        except OSError:
            pass
    return cleaned


def main():
    if len(sys.argv) < 5:
        sys.stderr.write('usage: pty-bridge.py <cols> <rows> <cwd> <cmd> [args...]\n')
        sys.exit(2)
    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cwd = sys.argv[3]
    cmd = sys.argv[4:]

    master_fd, slave_fd = pty.openpty()
    set_winsize(master_fd, cols, rows)
    try:
        tty_name = os.ttyname(slave_fd)
    except OSError:
        tty_name = ''

    pid = os.fork()
    if pid == 0:
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if cwd and os.path.isdir(cwd):
                os.chdir(cwd)
            os.execvpe(cmd[0], cmd, os.environ)
        except BaseException:
            os._exit(127)

    os.close(slave_fd)
    sys.stderr.write(json.dumps({'tty': tty_name, 'pid': pid}) + '\n')
    sys.stderr.flush()

    stdout_fd = sys.stdout.fileno()
    stdin_fd = sys.stdin.fileno()
    os.set_blocking(master_fd, False)
    os.set_blocking(stdin_fd, False)

    # Event-driven SIGCHLD wakeup pipe: zero polling wakeups when idle, 0ms exit latency.
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    signal.signal(signal.SIGCHLD, lambda _s, _f: None)
    signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)

    def cleanup(_signum=None, _frame=None):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        for fd in (master_fd, wake_r, wake_w):
            try:
                os.close(fd)
            except OSError:
                pass
        sys.exit(0)

    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)

    ctl_buf = b''
    stdin_open = True

    while True:
        read_fds = [master_fd, wake_r]
        if stdin_open:
            read_fds.append(stdin_fd)
        try:
            ready, _, _ = select.select(read_fds, [], [], 30.0)
        except InterruptedError:
            ready = [wake_r]
        except OSError:
            break

        child_event = wake_r in ready
        if child_event:
            while True:
                try:
                    if not os.read(wake_r, 1024):
                        break
                except BlockingIOError:
                    break
                except OSError:
                    break

        if master_fd in ready:
            try:
                data = os.read(master_fd, 65536)
                if not data:
                    break
                data = filter_and_answer_queries(master_fd, data)
                if data:
                    view = memoryview(data)
                    written = 0
                    while written < len(data):
                        n = os.write(stdout_fd, view[written:])
                        written += n
            except BlockingIOError:
                pass
            except OSError:
                break

        if stdin_open and stdin_fd in ready:
            try:
                chunk = os.read(stdin_fd, 4096)
                if not chunk:
                    stdin_open = False
                else:
                    ctl_buf += chunk
                    while b'\n' in ctl_buf:
                        line, ctl_buf = ctl_buf.split(b'\n', 1)
                        try:
                            msg = json.loads(line.decode('utf-8'))
                            if 'resize' in msg and isinstance(msg['resize'], list) and len(msg['resize']) == 2:
                                set_winsize(master_fd, msg['resize'][0], msg['resize'][1])
                                try:
                                    os.kill(pid, signal.SIGWINCH)
                                except OSError:
                                    pass
                        except Exception:
                            pass
            except BlockingIOError:
                pass
            except OSError:
                stdin_open = False

        if child_event or not ready:
            try:
                wpid, _ = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    while True:
                        try:
                            data = os.read(master_fd, 65536)
                            if not data:
                                break
                            data = filter_and_answer_queries(master_fd, data)
                            if data:
                                os.write(stdout_fd, data)
                        except OSError:
                            break
                    break
            except ChildProcessError:
                break

    for fd in (master_fd, wake_r, wake_w):
        try:
            os.close(fd)
        except OSError:
            pass


if __name__ == '__main__':
    main()
