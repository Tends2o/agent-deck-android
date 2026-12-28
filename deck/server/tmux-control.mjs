// Dauerhafte tmux-Steuerverbindung (Control Mode).
//
// Jeder normale `tmux …`-Aufruf startet einen eigenen Prozess (auf dem Handy 20–40 ms und Akku).
// Diese Verbindung bleibt offen und nimmt beliebig viele Befehle an, ohne dass je ein Prozess
// entsteht. Antworten kommen als Block zwischen `%begin` und `%end`/`%error`; die Reihenfolge der
// Blöcke entspricht der Reihenfolge der Befehle.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_TIMEOUT = 3000;

/** Setzt ein Argument so in Anführungszeichen, dass der tmux-Parser es unverändert übernimmt. */
export function tmuxQuote(value) {
  const s = String(value ?? '');
  if (/^[A-Za-z0-9_@%:.,=+\/-]+$/.test(s) && !s.startsWith('-')) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

export class TmuxControl {
  constructor({
    bin,
    socketArgs = [],
    session,
    env = process.env,
    flags = 'ignore-size,no-output',
    timeoutMs = DEFAULT_TIMEOUT,
    onExit = null,
    onNotify = null,
    spawnFn = spawn
  } = {}) {
    this.bin = bin;
    this.socketArgs = socketArgs;
    this.session = session;
    this.env = env;
    this.flags = flags;
    this.timeoutMs = timeoutMs;
    this.onExit = onExit;
    this.onNotify = onNotify;
    this.spawnFn = spawnFn;
    this.child = null;
    this.waiters = [];
    this.block = null;
    this.ready = null;
    this.closed = false;
    this.lateReplies = 0;
  }

  get alive() {
    return !!this.child && !this.closed && this.child.exitCode === null && !this.child.stdin?.destroyed;
  }

  open() {
    if (this.ready) return this.ready;
    const args = [...this.socketArgs, '-C', 'attach-session'];
    if (this.flags) args.push('-f', this.flags);
    if (this.session) args.push('-t', this.session);
    const child = this.spawnFn(this.bin, args, { stdio: ['pipe', 'pipe', 'ignore'], env: this.env });
    this.child = child;
    const decoder = new StringDecoder('utf8');
    let tail = '';
    // Der erste Block gehört zum attach-session selbst.
    this.ready = this.#wait(this.timeoutMs).then(() => {});
    this.ready.catch(() => {});
    child.stdout.on('data', chunk => {
      const text = tail + decoder.write(chunk);
      const lines = text.split('\n');
      tail = lines.pop();
      for (const line of lines) this.#line(line.endsWith('\r') ? line.slice(0, -1) : line);
    });
    const end = reason => this.#ended(reason);
    child.on('error', err => end(err));
    // `close` kommt erst, wenn auch die letzten Antworten gelesen sind.
    child.on('close', () => end(new Error('tmux control connection ended')));
    child.on('exit', () => setTimeout(() => end(new Error('tmux control connection ended')), 250).unref?.());
    child.stdin.on('error', () => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }); // ohne Eingang ist sie nutzlos
    return this.ready;
  }

  #wait(timeoutMs) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, done: false, timer: null };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        // Der Platz in der Warteschlange bleibt, damit eine späte Antwort nicht dem nächsten Befehl zufällt.
        waiter.done = true;
        this.lateReplies += 1;
        reject(new Error('tmux control timeout'));
      }, timeoutMs);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  #line(line) {
    if (this.block) {
      if ((line.startsWith('%end ') || line.startsWith('%error ')) && line.split(' ')[2] === this.block.num) {
        const { lines, num } = this.block;
        const failed = line.startsWith('%error ');
        this.block = null;
        const waiter = this.waiters.shift();
        if (!waiter) return;
        clearTimeout(waiter.timer);
        if (waiter.done) return;
        waiter.done = true;
        if (failed) waiter.reject(Object.assign(new Error(lines.join('\n') || 'tmux error'), { tmux: true, num }));
        else waiter.resolve(lines);
        return;
      }
      this.block.lines.push(line);
      return;
    }
    if (line.startsWith('%begin ')) {
      this.block = { num: line.split(' ')[2], lines: [] };
      return;
    }
    if (line.startsWith('%')) this.onNotify?.(line);
  }

  #ended(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      if (!waiter.done) {
        waiter.done = true;
        waiter.reject(reason);
      }
    }
    this.onExit?.(reason);
  }

  /** Befehl ausführen und Antwortzeilen erhalten. */
  async run(command, timeoutMs = this.timeoutMs) {
    if (!this.alive) throw new Error('tmux control connection is closed');
    const reply = this.#wait(timeoutMs);
    this.child.stdin.write(command + '\n');
    return reply;
  }

  /** Befehl ohne Interesse an der Antwort. Fehler werden verschluckt. */
  send(command) {
    if (!this.alive) return false;
    this.#wait(this.timeoutMs).catch(() => {});
    this.child.stdin.write(command + '\n');
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const reason = new Error('tmux control connection closed');
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      if (!waiter.done) {
        waiter.done = true;
        waiter.reject(reason);
      }
    }
    try {
      this.child?.stdin.end();
    } catch {}
    const child = this.child;
    setTimeout(() => {
      try {
        if (child && child.exitCode === null) child.kill('SIGTERM');
      } catch {}
    }, 300).unref?.();
  }
}
