// Eine offene Leitung zu tmux für alle Sitzungen.
//
// Früher startete jede Abfrage einen eigenen Prozess (rund 10 ms) und jede Sitzung hielt zusätzlich einen
// Steuerprozess offen. Android beendet Apps mit vielen Prozessen; hier genügt einer für alle.
// Tasten gehen über dieselbe Leitung, bleiben deshalb in der Reihenfolge, und kommen genau einmal an.
import { TmuxControl, tmuxQuote } from './tmux-control.mjs';

// Nur Befehle, die auf der Steuerleitung dasselbe tun wie als eigener Prozess. new-session (Umgebung) und
// kill-session (könnte die eigene Leitung kappen) laufen weiter als Prozess.
const LINKED = new Set([
  'display-message',
  'capture-pane',
  'list-panes',
  'has-session',
  'send-keys',
  'load-buffer',
  'paste-buffer',
  'refresh-client',
  'set-window-option',
  'kill-pane'
]);
const REPEATABLE = new Set([
  'display-message',
  'capture-pane',
  'list-panes',
  'has-session',
  'refresh-client',
  'set-window-option',
  'load-buffer'
]);
const GONE = /can't find (session|pane|window|client)|no server running|no sessions|session not found|error connecting to/i;

/** Hat tmux selbst gesagt, dass es das Ziel nicht (mehr) gibt? Alles andere ist nur eine Störung. */
export const isGone = err => GONE.test(String(err?.stderr || '') + ' ' + String(err?.message || err || ''));

export class TmuxLink {
  constructor({
    bin,
    socketArgs = [],
    env = () => process.env,
    fallback,
    createControl = o => new TmuxControl(o),
    onOpen = null,
    retryMs = 1000
  } = {}) {
    Object.assign(this, { bin, socketArgs, env, fallback, createControl, onOpen, retryMs });
    this.control = null;
    this.opening = null;
    this.failedAt = 0;
    this.queue = []; // Tasten, die noch keine Leitung haben
    this.flushing = false;
    this.closed = false;
  }

  get alive() {
    return !!this.control?.alive;
  }

  #open() {
    if (this.opening) return this.opening;
    if (this.alive) return Promise.resolve(this.control);
    if (this.closed || Date.now() - this.failedAt < this.retryMs) return Promise.reject(new Error('tmux link not available'));
    const dying = this.control;
    this.opening = (async () => {
      // Erst wissen, was die alte Leitung noch geschafft hat – sonst überholt Neues das Unbestätigte.
      if (dying) await dying.gone;
      const control = this.createControl({
        bin: this.bin,
        socketArgs: this.socketArgs,
        env: this.env(),
        onExit: () => this.#lost(control)
      });
      control.casts = [];
      control.gone = new Promise(resolve => {
        control.markGone = resolve;
      });
      this.control = control;
      try {
        await control.open();
      } catch (err) {
        this.failedAt = Date.now();
        if (this.control === control) this.control = null;
        control.close();
        throw err;
      }
      this.onOpen?.();
      return control;
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  #lost(control) {
    if (this.control === control) this.control = null;
    // Unbestätigte Tasten hat tmux nie gesehen: Sie kommen vor allem Neueren noch einmal dran.
    this.queue.unshift(...control.casts.splice(0));
    control.markGone();
    if (this.queue.length) setImmediate(() => this.#flush());
  }

  /** Befehl mit Antwort. Fehler von tmux (Ziel fehlt …) kommen unverändert zurück. */
  async exec(args, timeoutMs = 5000) {
    if (!LINKED.has(args[0]) || this.closed) return this.fallback(args);
    let control;
    try {
      control = await this.#open();
    } catch {
      return this.fallback(args);
    }
    try {
      const lines = await control.run(args.map(tmuxQuote).join(' '), timeoutMs);
      return lines.length ? lines.join('\n') + '\n' : '';
    } catch (err) {
      if (err?.tmux || !REPEATABLE.has(args[0])) throw err;
      return this.fallback(args);
    }
  }

  /** Taste oder Zeichen ohne Antwort, streng der Reihe nach. */
  cast(args) {
    this.queue.push(args);
    this.#flush();
  }

  #write(control) {
    while (this.queue.length && control.alive) {
      const args = this.queue.shift();
      control.casts.push(args);
      const done = () => {
        const i = control.casts.indexOf(args);
        if (i >= 0) control.casts.splice(i, 1);
      };
      // Antwort oder tmux-Fehler: erledigt. Bricht die Leitung ab, bleibt der Eintrag für #lost stehen.
      control.run(args.map(tmuxQuote).join(' '), 8000).then(done, err => {
        if (err?.tmux || /timeout/.test(err?.message || '')) done();
      });
    }
  }

  #flush() {
    if (!this.queue.length || this.flushing) return;
    if (this.alive && !this.opening) {
      this.#write(this.control);
      return;
    }
    this.flushing = true;
    this.#open().then(
      control => {
        this.flushing = false;
        this.#write(control);
      },
      async () => {
        // Keine Leitung zu bekommen: einzeln, aber weiterhin der Reihe nach.
        while (this.queue.length) {
          const args = this.queue.shift();
          try {
            await this.fallback(args);
          } catch {}
        }
        this.flushing = false;
      }
    );
  }

  close() {
    this.closed = true;
    this.control?.close();
    this.control = null;
  }
}
