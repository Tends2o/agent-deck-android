// Diktieren mit der eingebauten Spracherkennung von Claude Code.
//
// Claude Code hört zu, solange die Leertaste gedrückt bleibt; das Terminal meldet eine gehaltene Taste
// als schnelle Wiederholung. Genau das übernimmt dieses Modul: Es „hält" die Taste über eine offene
// tmux-Steuerverbindung, liest den erkannten Text vom Bildschirm und lässt am Ende los.
//
//   scribe  ein unsichtbarer, warmer Claude-Code-Helfer schreibt mit (Chat, andere Agenten, offene Dialoge).
//           Er bekommt nie eine Eingabetaste, hat keine Werkzeuge und schickt deshalb nie etwas ab.
//   direct  im Terminal einer Claude-Sitzung erscheint der Text sofort in deren eigener Eingabe.
//
// Läuft in einem eigenen Thread (dictation-worker.mjs): Eine Pause von mehr als rund 120 ms zwischen
// zwei Wiederholungen gilt für Claude Code als „losgelassen".
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { TmuxControl, tmuxQuote } from './tmux-control.mjs';
import { MicClient } from './mic-client.mjs';
import { parseClaudeFrame, parseTrustDialog, looksLikeLogin, insertedText, joinSegments } from './dictation-frame.mjs';

export const TIMING = Object.freeze({
  space: 45, // Tastenwiederholung
  poll: 85, // Bildschirm lesen beim Zuhören
  finishPoll: 55, // … und beim Abschluss
  warmup: 5000, // so lange darf der Start der Aufnahme dauern
  directProbe: 900, // keine Reaktion im Sitzungsfenster → Helfer übernimmt
  finish: 10000, // so lange darf der Abschluss dauern
  tail: 260, // letzte Silbe nach dem Loslassen
  lost: 700, // Aufnahme verschwunden, obwohl gehalten wird
  boot: 25000,
  idle: 5 * 60e3, // Helfer danach beenden (rund 100 MB frei)
  quiet: 75e3, // freihändig: ohne neue Worte beenden
  max: 10 * 60e3
});

const SCRIBE_SESSION = 'scribe';
const SCRIBE_COLS = 1200;
const SCRIBE_ROWS = 40;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Diktiersprachen von Claude Code: Kürzel → Name in den Einstellungen.
export const CLAUDE_DICTATION_LANGUAGES = Object.freeze({
  cs: 'czech',
  da: 'danish',
  nl: 'dutch',
  en: 'english',
  fr: 'french',
  de: 'german',
  el: 'greek',
  hi: 'hindi',
  id: 'indonesian',
  it: 'italian',
  ja: 'japanese',
  ko: 'korean',
  no: 'norwegian',
  pl: 'polish',
  pt: 'portuguese',
  ru: 'russian',
  es: 'spanish',
  sv: 'swedish',
  tr: 'turkish',
  uk: 'ukrainian'
});

export function claudeLanguage(code) {
  return (
    CLAUDE_DICTATION_LANGUAGES[
      String(code || '')
        .toLowerCase()
        .split(/[-_]/)[0]
    ] || 'english'
  );
}

export class DictationCore {
  constructor(config, post, deps = {}) {
    this.cfg = config;
    this.post = post;
    this.timing = { ...TIMING, ...(config.timing || {}) };
    this.deps = {
      createControl: opts => new TmuxControl(opts),
      createMic: socketPath => new MicClient(socketPath),
      execFile,
      ...deps
    };
    this.run = null;
    this.scribe = null; // { control, language, ready }
    this.scribeBooting = null;
    this.idleTimer = null;
    this.mic = null;
    this.frozen = null; // Aufnahme, die nach einem Fehler noch im Puffer liegt
    this.stopped = false;
  }

  handle(msg) {
    switch (msg?.op) {
      case 'start':
        return this.#start(msg);
      case 'stop':
        if (this.next?.id === msg.id) this.next.stopped = Date.now();
        else if (this.run && this.run.id === msg.id) this.run.wantStop = this.run.wantStop || Date.now();
        return undefined;
      case 'cancel':
        return this.#cancel(msg.id);
      case 'warm':
        return this.#warm(msg);
      case 'shutdown':
        return this.shutdown();
      default:
        return undefined;
    }
  }

  log(message) {
    this.post({ ev: 'log', message });
  }

  // --- Ablauf eines Diktats ------------------------------------------------------------------------

  #start(msg) {
    if (this.stopped) return;
    if (this.run) {
      // Gerade verworfen und sofort neu angetippt: der neue Wunsch startet, sobald der alte aufgeräumt ist.
      if (this.run.wantCancel && !this.next) {
        this.next = msg;
        return;
      }
      this.post({ ev: 'dict', id: msg.id, phase: 'error', code: 'busy', text: '' });
      return;
    }
    clearTimeout(this.idleTimer);
    const run = {
      id: msg.id,
      mode: msg.mode === 'direct' && msg.target ? 'direct' : 'scribe',
      requested: msg.mode === 'direct' ? 'direct' : 'scribe',
      language: claudeLanguage(msg.language),
      key: msg.key || this.cfg.key || 'Space',
      target: msg.target || null,
      session: msg.session || null,
      retry: !!msg.retry,
      micId: (msg.retry && this.frozen?.id) || msg.id, // „Nochmal“ liest die eingefrorene Aufnahme des ersten Laufs
      handsFree: !!msg.handsFree,
      phase: '',
      text: '',
      segments: [],
      wantStop: msg.stopped || 0,
      wantCancel: false,
      startedAt: Date.now(),
      lastWordAt: Date.now(),
      level: 0,
      released: false
    };
    this.run = run;
    this.#dictate(run).catch(err => {
      this.log(`dictation failed: ${err?.message || err}`);
      this.#finishRun(run, 'error', { code: 'internal' });
    });
  }

  #cancel(id) {
    if (this.next?.id === id) {
      this.next = null;
      this.post({ ev: 'dict', id, phase: 'cancelled', text: '' });
      return;
    }
    const run = this.run;
    if (!run || run.id !== id) return;
    run.wantCancel = true;
  }

  #emit(run, phase, extra = {}) {
    const text = extra.text ?? joinSegments([...run.segments, run.text]);
    const sig = `${phase}|${text}|${extra.code || ''}|${extra.level ?? ''}|${run.mode}`;
    if (sig === run.sig) return;
    run.sig = sig;
    run.phase = phase;
    this.post({ ev: 'dict', id: run.id, phase, mode: run.mode, ...extra, text });
  }

  async #dictate(run) {
    this.#emit(run, 'boot');
    await this.#openMic(run);
    if (run.micError) return this.#finishRun(run, 'error', { code: run.micError });

    if (run.mode === 'direct') {
      const direct = await this.#openDirect(run);
      if (direct) {
        const result = await this.#segment(run, direct);
        if (result.reason !== 'unsupported') {
          direct.control.close();
          return this.#concludeDirect(run, result);
        }
        direct.control.close();
      }
      if (run.wantCancel) return this.#finishRun(run, 'cancelled');
      run.mode = 'scribe';
      run.text = '';
      this.mic?.rewind(run.micId);
      this.#emit(run, 'boot');
    }

    let failures = 0;
    for (;;) {
      if (run.wantCancel) return this.#finishRun(run, 'cancelled');
      const scribe = await this.#ensureScribe(run.language, run);
      if (run.wantCancel) return this.#finishRun(run, 'cancelled');
      if (scribe.error) return this.#finishRun(run, 'error', { code: scribe.error });
      const result = await this.#segment(run, scribe);
      if (result.reason === 'cancelled') return this.#finishRun(run, 'cancelled');
      if (result.reason === 'final') {
        run.segments.push(result.text);
        run.text = '';
        const text = joinSegments(run.segments);
        if (!text && result.code) return this.#finishRun(run, 'error', { code: result.code });
        return this.#finishRun(run, 'done');
      }
      // Die Aufnahme ist mittendrin abgerissen. Mit Ringpuffer wird der letzte Abschnitt noch einmal
      // vorgespielt, ohne Puffer bleibt der bisher erkannte Text erhalten.
      failures += 1;
      const code = result.code || 'network';
      this.log(`segment ended early (${result.reason}, ${code}), attempt ${failures}`);
      const fatal = code === 'login' || code === 'permission' || code === 'silence';
      const canRewind = !!this.mic?.connected;
      if (!canRewind && result.text) run.segments.push(result.text);
      const kept = canRewind ? result.text : '';
      run.text = kept;
      if (fatal || failures >= 3) {
        if (kept) run.segments.push(kept);
        run.text = '';
        const text = joinSegments(run.segments);
        if (canRewind && !fatal) {
          this.mic.freeze?.(run.micId);
          return this.#finishRun(run, 'error', { code, retry: true, text });
        }
        return this.#finishRun(run, text ? 'done' : 'error', { code, ...(text ? { degraded: true } : {}) });
      }
      if (canRewind) this.mic.rewind(run.micId);
      if (code === 'paused') await sleep(2500);
      if (result.reason === 'dead' || code === 'paused' || code === 'recorder') await this.#killScribe();
      run.lastWordAt = Date.now();
    }
  }

  #concludeDirect(run, result) {
    if (result.reason === 'cancelled') return this.#finishRun(run, 'cancelled');
    run.segments = [];
    run.text = result.text || '';
    if (!run.text && result.code) return this.#finishRun(run, 'error', { code: result.code });
    return this.#finishRun(run, 'done', result.reason === 'final' ? {} : { degraded: true, code: result.code });
  }

  #finishRun(run, phase, extra = {}) {
    if (this.run !== run || run.finished) return;
    run.finished = true;
    if (phase === 'cancelled') {
      run.text = '';
      run.segments = [];
    }
    if (extra.retry) this.frozen = { id: run.micId, at: Date.now() };
    else {
      this.mic?.disarm(run.micId);
      this.frozen = null;
    }
    this.#emit(run, phase, extra);
    this.run = null;
    if (this.next) {
      const next = this.next;
      this.next = null;
      setImmediate(() => this.handle(next));
      return;
    }
    const mic = this.mic;
    if (!extra.retry) {
      this.mic = null;
      setTimeout(() => mic?.close(), 250).unref?.();
    }
    this.#scheduleIdle();
  }

  // --- Mikrofon ------------------------------------------------------------------------------------

  async #openMic(run) {
    if (this.mic && !this.mic.connected) this.mic = null;
    if (!this.mic && this.cfg.micSocket) {
      const mic = this.deps.createMic(this.cfg.micSocket);
      if (await mic.connect(this.cfg.micTimeout || 350)) this.mic = mic;
      else this.log('microphone service not reachable, using the recorder fallback');
    }
    if (!this.mic) return;
    if (this.mic.info?.permission === false) {
      run.micError = 'permission';
      return;
    }
    this.mic.removeAllListeners('micError');
    this.mic.on('micError', code => {
      run.micError = code;
    });
    if (run.retry) this.mic.rewind(run.micId, 'start');
    else this.mic.arm(run.micId);
  }

  // --- Ein Abschnitt: Taste halten, mitlesen, loslassen --------------------------------------------

  async #segment(run, pane) {
    const t = this.timing;
    const direct = run.mode === 'direct';
    let frame = await this.#read(pane);
    if (!direct) {
      if (!(await this.#clear(pane))) return { reason: 'dead' };
      frame = await this.#read(pane);
    }
    if (!frame) return { reason: 'dead' };
    const base = direct ? frame.text : '';
    let lastOk = Date.now();
    let spaces = 0;
    let sawVoice = false;
    let holding = true;
    const press = () => {
      if (!holding) return;
      // Im Sitzungsfenster nie blind tippen: ohne sichtbare Eingabe (Dialog, Menü) sofort aufhören.
      if (direct && Date.now() - lastOk > 260) return;
      spaces += 1;
      pane.control.send(`send-keys -t ${pane.target} ${run.key}`);
    };
    press();
    const hold = setInterval(press, t.space);
    const release = () => {
      holding = false;
      clearInterval(hold);
    };
    const micStream = () => !!this.mic?.connected && this.mic.streaming;

    try {
      // 1. Warten, bis die Aufnahme läuft.
      const began = Date.now();
      let listening = false;
      while (!listening) {
        await sleep(Math.max(8, t.poll - 25));
        // Abbruch: Der Helfer wird einfach geleert. In der Sitzung des Nutzers warten wir, bis die Aufnahme
        // steht, und brechen sie dann ab – Claude Code stellt die Eingabe dabei Zeichen für Zeichen wieder her.
        if (run.wantCancel && !direct) {
          release();
          pane.control.send(`send-keys -t ${pane.target} Escape`);
          await sleep(60);
          await this.#clear(pane);
          return { reason: 'cancelled' };
        }
        frame = await this.#read(pane);
        if (!frame) return { reason: 'dead' };
        if (frame.ok) {
          lastOk = Date.now();
          if (frame.phase !== 'idle') sawVoice = true;
          if (frame.phase === 'listening') {
            listening = true;
            break;
          }
        }
        if (micStream()) {
          sawVoice = true;
          if (Date.now() - began > 600) {
            listening = true;
            break;
          }
        }
        const waited = Date.now() - began;
        if (frame.notice && frame.notice !== 'silence' && waited > 250) {
          release();
          return { reason: direct ? 'unsupported' : 'failed', code: frame.notice };
        }
        if (direct && (!sawVoice || !frame.ok) && waited > t.directProbe) {
          release();
          if (!sawVoice) await this.#backspace(pane, spaces);
          return { reason: run.wantCancel ? 'cancelled' : 'unsupported' };
        }
        if (waited > 400) this.#emit(run, 'warmup');
        if (waited > t.warmup) {
          release();
          return { reason: direct ? 'unsupported' : 'failed', code: run.micError || 'start' };
        }
      }
      run.lastWordAt = Date.now();
      this.#emit(run, 'listening', { level: 0 });

      // 2. Zuhören.
      let missing = 0;
      let blind = 0;
      const listenStart = Date.now();
      for (;;) {
        await sleep(t.poll);
        if (run.wantCancel) {
          release();
          pane.control.send(`send-keys -t ${pane.target} Escape`);
          await sleep(140);
          if (!direct) await this.#clear(pane);
          return { reason: 'cancelled' };
        }
        const now = Date.now();
        const overdue = now - run.startedAt > t.max || (run.handsFree && now - run.lastWordAt > t.quiet);
        if (run.wantStop || overdue) break;
        frame = await this.#read(pane);
        if (!frame) return { reason: 'dead', text: run.text };
        if (!frame.ok) {
          if (direct) {
            blind = blind || now;
            if (now - blind > 1200) {
              release();
              return { reason: 'dialog', code: 'dialog', text: run.text };
            }
          }
          continue;
        }
        blind = 0;
        lastOk = now;
        const text = direct ? insertedText(base, frame.text) : frame.text;
        if (text && text !== run.text) {
          run.text = text;
          run.lastWordAt = now;
        }
        if (frame.phase === 'listening' || micStream()) {
          missing = 0;
          this.#emit(run, 'listening', this.mic?.connected ? {} : { level: frame.level });
        } else {
          missing = missing || now;
          if (now - missing > t.lost && now - listenStart > t.lost) {
            release();
            return { reason: 'lost', code: frame.notice || 'network', text: run.text };
          }
        }
      }

      // 3. Loslassen, sobald auch die letzte Silbe angekommen ist.
      this.#emit(run, 'finishing');
      if (this.mic?.connected) {
        const wait = t.tail - (Date.now() - (run.wantStop || Date.now()));
        if (wait > 0) await sleep(wait);
        this.mic.freeze?.(run.micId);
        await this.mic.drained(2500);
        await sleep(120);
        await this.#catchUp(run, pane, base);
      } else {
        await sleep(t.tail);
      }
      release();

      const releasedAt = Date.now();
      let previous = null;
      let sawWork = false;
      while (Date.now() - releasedAt < t.finish) {
        await sleep(t.finishPoll);
        if (run.wantCancel) {
          pane.control.send(`send-keys -t ${pane.target} Escape`);
          await sleep(140);
          if (!direct) await this.#clear(pane);
          return { reason: 'cancelled' };
        }
        frame = await this.#read(pane);
        if (!frame) return { reason: 'dead', text: run.text };
        if (!frame.ok) continue;
        if (frame.phase === 'transcribing') sawWork = true;
        const text = direct ? insertedText(base, frame.text) : frame.text;
        if (frame.phase !== 'idle') {
          if (text) {
            run.text = text;
            this.#emit(run, 'finishing');
          }
          previous = null;
          continue;
        }
        // Zwei gleiche Bilder nacheinander, damit kein halber Zwischenstand übernommen wird.
        const settled = sawWork || Date.now() - releasedAt > 700;
        if (settled && previous === text) {
          const code = text ? undefined : frame.notice || 'silence';
          run.text = '';
          if (!direct) await this.#clear(pane);
          return { reason: 'final', text, code };
        }
        previous = text;
      }
      return { reason: 'failed', code: 'timeout', text: run.text };
    } finally {
      release();
    }
  }

  /**
   * Kam der Ton als Schwall (Helfer startete noch, „Nochmal umwandeln“, ganz kurzer Satz), ist die Erkennung
   * beim Loslassen noch nicht hinterher. Dann bleibt die Taste gedrückt, bis der Text zur Ruhe kommt.
   */
  async #catchUp(run, pane, base) {
    const lag = this.mic.lagMs || 0;
    const need = Math.min(9000, 1100 + lag * 0.45);
    const age = () => Date.now() - (this.mic?.streamAt || 0);
    let last = '';
    let since = Date.now();
    while (age() < need && !run.wantCancel && this.mic?.streaming) {
      await sleep(this.timing.finishPoll);
      const frame = await this.#read(pane);
      if (!frame) return;
      if (!frame.ok) continue;
      const text = run.mode === 'direct' ? insertedText(base, frame.text) : frame.text;
      if (text !== last) {
        last = text;
        since = Date.now();
        run.text = text;
        this.#emit(run, 'finishing');
      } else if (text && age() > 700 + lag * 0.2 && Date.now() - since > 600) return;
    }
  }

  async #read(pane) {
    try {
      const lines = await pane.control.run(`capture-pane -p -t ${pane.target}`);
      return parseClaudeFrame(lines, { width: pane.width });
    } catch (err) {
      if (!pane.control.alive) return null;
      return { ok: false, phase: 'none', text: '', level: 0, notice: null };
    }
  }

  async #clear(pane) {
    for (let i = 0; i < 14; i++) {
      const frame = await this.#read(pane);
      if (!frame) return false;
      if (frame.ok && frame.phase === 'idle' && !frame.text) return true;
      if (frame.ok && frame.phase === 'idle') pane.control.send(`send-keys -t ${pane.target} C-u`);
      await sleep(i < 4 ? 50 : 140);
    }
    return false;
  }

  async #backspace(pane, count) {
    for (let left = Math.min(count, 200); left > 0; left -= 20) {
      pane.control.send(`send-keys -N ${Math.min(20, left)} -t ${pane.target} BSpace`);
    }
    await sleep(60);
  }

  // --- Eigene Eingabe der Sitzung --------------------------------------------------------------------

  async #openDirect(run) {
    const control = this.deps.createControl({
      bin: this.cfg.tmuxBin,
      socketArgs: this.cfg.deckSocketArgs,
      session: run.session || undefined,
      env: this.cfg.env
    });
    const pane = { control, target: tmuxQuote(run.target), width: 0 };
    try {
      await control.open();
      const [size] = await control.run(`display-message -p -t ${pane.target} "#{pane_width}"`);
      pane.width = Number(size) || 0;
      const frame = await this.#read(pane);
      if (frame?.ok && frame.phase === 'idle') return pane;
    } catch (err) {
      this.log(`direct mode unavailable: ${err?.message || err}`);
    }
    control.close();
    return null;
  }

  // --- Unsichtbarer Helfer -----------------------------------------------------------------------------

  async #warm(msg) {
    if (this.stopped || this.run) return;
    const language = claudeLanguage(msg.language);
    clearTimeout(this.idleTimer);
    const result = await this.#ensureScribe(language, null);
    this.post({ ev: 'warm', ok: !result.error, code: result.error || '' });
    if (!this.run) this.#scheduleIdle();
  }

  #scheduleIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.run) return;
      this.mic?.close();
      this.mic = null;
      this.frozen = null;
      this.#killScribe().then(() => this.post({ ev: 'idle' }));
    }, this.timing.idle);
    this.idleTimer.unref?.();
  }

  async #ensureScribe(language, run) {
    if (this.scribeBooting) await this.scribeBooting.catch(() => {});
    if (this.scribe?.control.alive && this.scribe.language === language) {
      const frame = await this.#read(this.scribe);
      if (frame?.ok) return this.scribe;
    }
    if (this.scribe) await this.#killScribe();
    this.scribeBooting = this.#bootScribe(language, run);
    try {
      return await this.scribeBooting;
    } finally {
      this.scribeBooting = null;
    }
  }

  #tmux(args) {
    return new Promise((resolve, reject) => {
      this.deps.execFile(
        this.cfg.tmuxBin,
        ['-L', this.cfg.scribeSocket, '-f', this.cfg.scribeConf, ...args],
        { env: this.cfg.scribeEnv, timeout: 8000 },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout)))
      );
    });
  }

  async #bootScribe(language, run) {
    const started = Date.now();
    const dir = this.cfg.scribeDir;
    const cwd = path.join(dir, 'cwd');
    try {
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const settingsFile = path.join(dir, `settings-${language}.json`);
      fs.writeFileSync(
        settingsFile,
        JSON.stringify({
          voice: { enabled: true, mode: 'hold', autoSubmit: false },
          voiceEnabled: true,
          language,
          theme: 'dark',
          spinnerTipsEnabled: false,
          promptSuggestionEnabled: false,
          prefersReducedMotion: false
        }),
        { mode: 0o600 }
      );
      await this.#tmux(['kill-server']).catch(() => {});
      const command = [
        this.cfg.claudeBin,
        '--restricted',
        '--strict-mcp-config',
        '--tools',
        '',
        '--model',
        'haiku',
        '--settings',
        settingsFile
      ]
        .map(part => "'" + String(part).replace(/'/g, "'\\''") + "'")
        .join(' ');
      await this.#tmux([
        'new-session',
        '-d',
        '-s',
        SCRIBE_SESSION,
        '-x',
        String(SCRIBE_COLS),
        '-y',
        String(SCRIBE_ROWS),
        '-c',
        cwd,
        'exec ' + command
      ]);
      const control = this.deps.createControl({
        bin: this.cfg.tmuxBin,
        socketArgs: ['-L', this.cfg.scribeSocket],
        session: '=' + SCRIBE_SESSION,
        env: this.cfg.scribeEnv
      });
      await control.open();
      const pane = { control, target: `=${SCRIBE_SESSION}:`, width: SCRIBE_COLS, language };
      let trustTries = 0;
      while (Date.now() - started < this.timing.boot) {
        if (run?.wantCancel) {
          control.close();
          await this.#tmux(['kill-server']).catch(() => {});
          return { error: 'cancelled' };
        }
        let lines;
        try {
          lines = await control.run(`capture-pane -p -t ${pane.target}`);
        } catch {
          if (!control.alive) return { error: 'boot' };
          continue;
        }
        const frame = parseClaudeFrame(lines, { width: SCRIBE_COLS });
        if (frame.ok) {
          this.scribe = pane;
          this.post({ ev: 'ready', ms: Date.now() - started });
          return pane;
        }
        const trust = parseTrustDialog(lines);
        if (trust && trustTries < 12) {
          // Nur für unseren eigenen, leeren Ordner – der Helfer hat keinerlei Werkzeuge.
          trustTries += 1;
          control.send(`send-keys -t ${pane.target} ${trust.selected ? 'Enter' : 'Down'}`);
          await sleep(160);
          continue;
        }
        if (looksLikeLogin(lines)) {
          control.close();
          await this.#tmux(['kill-server']).catch(() => {});
          return { error: 'login' };
        }
        await sleep(70);
      }
      this.lastBootScreen = await control.run(`capture-pane -p -t ${pane.target}`).catch(() => []);
      this.log(
        'helper did not become ready: ' + (this.lastBootScreen || []).filter(Boolean).slice(0, 6).join(' / ').slice(0, 400)
      );
      control.close();
      await this.#tmux(['kill-server']).catch(() => {});
      return { error: 'boot' };
    } catch (err) {
      this.log(`helper start failed: ${err?.message || err}`);
      return { error: err?.code === 'ENOENT' ? 'missing' : 'boot' };
    }
  }

  async #killScribe() {
    const scribe = this.scribe;
    this.scribe = null;
    scribe?.control.close();
    await this.#tmux(['kill-server']).catch(() => {});
  }

  async shutdown() {
    this.stopped = true;
    clearTimeout(this.idleTimer);
    if (this.run) this.run.wantCancel = true;
    this.mic?.close();
    await this.#killScribe();
    this.post({ ev: 'closed' });
  }
}
