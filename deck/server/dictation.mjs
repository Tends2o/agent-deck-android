// Diktat-Dienst des Servers: nimmt Wünsche der Oberfläche an, wählt den Weg und liefert den Text.
// Die eigentliche Arbeit (Taste halten, Bildschirm lesen) macht dictation-core.mjs in einem eigenen Thread,
// oder auf Wunsch ein Modell auf dem Gerät (local/dictate.mjs). Beide melden dieselben Schritte.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { claudeLanguage, CLAUDE_DICTATION_LANGUAGES } from './dictation-core.mjs';

export { claudeLanguage, CLAUDE_DICTATION_LANGUAGES };

const RESULT_KEEP_MS = 5 * 60e3;
const FINAL = new Set(['done', 'error', 'cancelled']);
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

// Diese Variablen würden Claude Code vom Abo-Konto auf einen API-Schlüssel umstellen – dann gibt es kein Diktat.
const SCRIBE_DROP_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CONFIG_DIR_OVERRIDE',
  'TMUX',
  'TMUX_PANE',
  'DECK_TOKEN'
];

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/** Übersetzt eine Claude-Code-Tastenangabe („meta+k“) in die Schreibweise von tmux („M-k“). */
export function tmuxKeyFromBinding(binding) {
  const s = String(binding || '')
    .trim()
    .toLowerCase();
  if (!s || /\s/.test(s)) return null; // Tastenfolgen lassen sich nicht halten
  const parts = s
    .split('+')
    .map(p => p.trim())
    .filter(Boolean);
  let key = parts.pop();
  if (!key) return null;
  let mods = '';
  for (const m of parts) {
    if (m === 'ctrl' || m === 'control') mods += 'C-';
    else if (m === 'meta' || m === 'alt' || m === 'opt' || m === 'option') mods += 'M-';
    else if (m === 'shift') mods += 'S-';
    else return null;
  }
  const named = {
    space: 'Space',
    tab: 'Tab',
    enter: 'Enter',
    up: 'Up',
    down: 'Down',
    left: 'Left',
    right: 'Right',
    home: 'Home',
    end: 'End'
  };
  if (named[key]) key = named[key];
  else if (/^f([1-9]|1[0-2])$/.test(key)) key = key.toUpperCase();
  else if (!/^[a-z0-9]$/.test(key)) return null;
  if (key === 'Enter') return null; // würde abschicken
  return mods + key;
}

/** Eigene Belegung der Sprechtaste in ~/.claude/keybindings.json, sonst die Leertaste. */
export function pushToTalkKey(claudeDir) {
  const data = readJson(path.join(claudeDir, 'keybindings.json'));
  const groups = Array.isArray(data?.bindings) ? data.bindings : [];
  let found = null;
  for (const group of groups) {
    const map = group?.bindings && typeof group.bindings === 'object' ? group.bindings : {};
    for (const [binding, action] of Object.entries(map))
      if (action === 'voice:pushToTalk') found = tmuxKeyFromBinding(binding) || found;
  }
  return found || 'Space';
}

/**
 * Darf das Diktat direkt in die Eingabe dieser Claude-Sitzung? Nur wenn dort die gehaltene Taste
 * wirklich zuhört: `/voice` an, Modus „hold“ (im Modus „tap“ würde die zweite Wiederholung abschicken).
 */
export function directVoiceReady(claudeDir, cwd) {
  let voice = {};
  let enabled;
  const files = [path.join(claudeDir, 'settings.json')];
  if (cwd) files.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
  for (const file of files) {
    const data = readJson(file);
    if (!data) continue;
    if (typeof data.voiceEnabled === 'boolean') enabled = data.voiceEnabled;
    if (data.voice && typeof data.voice === 'object') voice = { ...voice, ...data.voice };
  }
  if (typeof voice.enabled === 'boolean') enabled = voice.enabled;
  return enabled === true && (voice.mode || 'hold') === 'hold' && voice.autoSubmit !== true;
}

export class DictationService {
  constructor(options) {
    this.o = options;
    this.worker = null;
    this.runs = new Map(); // id → { client, sessionId, target, last }
    this.active = null;
    this.results = new Map(); // id → { msg, at } für die Wiederaufnahme nach einem Verbindungsabbruch
    this.usedAt = 0;
    this.closing = false;
    this.scribeSocket = options.scribeSocket || `${options.tmuxSocket}-voice`;
  }

  /** Einen Helfer beenden, den ein früherer, hart beendeter Server hinterlassen hat. */
  cleanStale() {
    if (this.worker || this.closing) return;
    const child = spawn(this.o.tmuxBin, ['-L', this.scribeSocket, 'kill-server'], { stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  }

  config() {
    const { stateDir, tmuxBin, claudeBin, tmuxSocket, serverDir } = this.o;
    const env = typeof this.o.env === 'function' ? this.o.env() : this.o.env;
    const scribeEnv = { ...env };
    for (const name of SCRIBE_DROP_ENV) delete scribeEnv[name];
    Object.assign(scribeEnv, {
      AGDECK_NO_UPDATE: '1',
      CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: scribeEnv.LANG || 'en_US.UTF-8',
      IS_SANDBOX: '1'
    });
    return {
      tmuxBin,
      claudeBin,
      env,
      scribeEnv,
      deckSocketArgs: ['-L', tmuxSocket],
      scribeSocket: this.scribeSocket,
      scribeConf: path.join(serverDir, 'scribe.tmux.conf'),
      scribeDir: path.join(stateDir, 'scribe'),
      micSocket: this.o.micSocket || path.join(stateDir, 'run', 'mic.sock'),
      timing: this.o.timing || {}
    };
  }

  #ensureWorker() {
    if (this.worker) return this.worker;
    const url = this.o.workerUrl || fileURLToPath(new URL('./dictation-worker.mjs', import.meta.url));
    const worker = (
      this.o.createWorker ||
      (data => new Worker(url, { workerData: data, env: data.env, resourceLimits: { maxOldGenerationSizeMb: 48 } }))
    )(this.config());
    this.worker = worker;
    worker.on('message', msg => this.#fromWorker(msg));
    worker.on('error', err => this.o.log?.('dictation worker: ' + (err?.message || err)));
    worker.on('exit', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      // Ein abgestürzter Thread darf den bisherigen Text nicht mitnehmen.
      for (const [id, run] of [...this.runs]) {
        this.#deliver(id, { ...(run.last || {}), phase: 'error', code: 'internal', text: run.last?.text || '' });
      }
    });
    worker.unref?.();
    return worker;
  }

  #post(msg, via = this.runs.get(msg.id)?.via) {
    if (via !== 'phone') {
      this.#ensureWorker().postMessage(msg);
      return;
    }
    this.phone ||= this.o.phone.create(m => {
      if (m.ev === 'dict') this.#deliver(m.id, m);
    });
    this.phone.handle(msg);
  }
  #via() {
    return this.o.phone?.on() ? 'phone' : 'claude';
  }

  #fromWorker(msg) {
    if (msg.ev === 'dict') return this.#deliver(msg.id, msg);
    if (msg.ev === 'log') return this.o.log?.('dictation: ' + msg.message);
    if (msg.ev === 'idle' && !this.active) {
      // Nichts mehr zu tun: auch der Thread gibt seinen Speicher zurück.
      const worker = this.worker;
      this.worker = null;
      try {
        worker?.postMessage({ op: 'shutdown' });
      } catch {}
    }
    return undefined;
  }

  async #deliver(id, msg) {
    const run = this.runs.get(id);
    if (!run) return;
    run.last = msg;
    const out = {
      type: 'dict',
      id,
      sessionId: run.sessionId,
      target: run.target,
      mode: msg.mode || 'scribe',
      phase: msg.phase,
      text: msg.text || ''
    };
    for (const key of ['level', 'code', 'retry', 'degraded']) if (msg[key] !== undefined) out[key] = msg[key];
    if (!FINAL.has(msg.phase)) {
      this.#send(run.client, out);
      return;
    }

    this.runs.delete(id);
    if (this.active === id) this.active = null;
    if (msg.phase === 'done') this.usedAt = Date.now();
    if (msg.phase === 'done' && run.target === 'terminal' && out.mode === 'scribe' && out.text) {
      const placed = await this.o.insertText(run.sessionId, out.text).catch(err => ({ ok: false, code: err?.code || 'paste' }));
      if (placed?.ok) out.inserted = true;
      else out.code = placed?.code || 'paste'; // die Oberfläche behält den Text und bietet „Einfügen“ an
    }
    if (out.text || out.phase === 'error') {
      this.results.set(id, { msg: out, at: Date.now() });
      for (const [key, value] of this.results)
        if (Date.now() - value.at > RESULT_KEEP_MS || this.results.size > 8) this.results.delete(key);
    }
    this.#send(run.client, out);
  }

  #send(client, msg) {
    try {
      client?.send?.(JSON.stringify(msg));
    } catch {}
  }

  /** Nachrichten `dict:*` der Oberfläche. */
  handle(client, msg) {
    const id = String(msg.id || '');
    if (msg.type === 'dict:warm') {
      const via = this.#via();
      if (!this.closing && (via === 'phone' || fs.existsSync(this.o.claudeBin)))
        this.#post({ op: 'warm', language: this.#language(msg.lang) }, via);
      return;
    }
    if (!ID_RE.test(id)) return;
    if (msg.type === 'dict:start' || msg.type === 'dict:retry') return this.#start(client, id, msg);
    if (msg.type === 'dict:stop') {
      if (this.runs.has(id)) this.#post({ op: 'stop', id });
      return;
    }
    if (msg.type === 'dict:cancel') {
      if (this.runs.has(id)) this.#post({ op: 'cancel', id });
      return;
    }
    if (msg.type === 'dict:resume') {
      const run = this.runs.get(id);
      if (run) {
        run.client = client;
        if (run.last)
          this.#send(client, {
            type: 'dict',
            id,
            sessionId: run.sessionId,
            target: run.target,
            mode: run.last.mode || 'scribe',
            phase: run.last.phase,
            text: run.last.text || ''
          });
        return;
      }
      const kept = this.results.get(id);
      this.#send(client, kept ? kept.msg : { type: 'dict', id, phase: 'error', code: 'gone', text: '' });
    }
  }

  #language(requested) {
    return requested && requested !== 'auto' ? requested : this.o.language();
  }

  #start(client, id, msg) {
    const fail = code =>
      this.#send(client, {
        type: 'dict',
        id,
        sessionId: msg.sessionId || null,
        target: msg.target || 'composer',
        phase: 'error',
        code,
        text: ''
      });
    if (this.closing) return fail('closing');
    if (this.active && this.active !== id) {
      const old = this.runs.get(this.active);
      if (old?.client && old.client !== client) return fail('busy');
      this.#post({ op: 'cancel', id: this.active }); // dieselbe Oberfläche will neu anfangen
    }
    // „Nochmal umwandeln“ braucht die Aufnahme des ersten Versuchs, also auch denselben Weg.
    const via = this.#via();
    if (via === 'phone') {
      if (!this.o.phone.ready()) return fail('nomodel');
    } else if (!fs.existsSync(this.o.claudeBin)) return fail('missing');
    const target = msg.target === 'terminal' ? 'terminal' : 'composer';
    const session = msg.sessionId ? this.o.session(msg.sessionId) : null;
    if (target === 'terminal' && (!session || session.state !== 'running')) return fail('ended');
    const claudeDir = this.o.claudeDir;
    const key = pushToTalkKey(claudeDir);
    const direct =
      via !== 'phone' &&
      target === 'terminal' &&
      session.agent === 'claude' &&
      session.tmux &&
      session.target &&
      msg.direct !== false &&
      this.o.directEnabled() &&
      !session.dialog &&
      !session.apiKey &&
      directVoiceReady(claudeDir, session.cwd);
    this.active = id;
    this.runs.set(id, { client, sessionId: session?.id || null, target, last: null, via });
    this.#post({
      op: 'start',
      id,
      mode: direct ? 'direct' : 'scribe',
      session: direct ? session.tmux : null,
      target: direct ? session.target : null,
      key,
      language: this.#language(msg.lang),
      handsFree: !!msg.handsFree,
      retry: msg.type === 'dict:retry'
    });
  }

  /** Verbindung weg (App im Hintergrund, WLAN-Wechsel): sauber beenden, Text aufheben. */
  clientGone(client) {
    for (const [id, run] of this.runs) {
      if (run.client !== client) continue;
      run.client = null;
      this.#post({ op: 'stop', id });
    }
  }

  status() {
    const phone = this.#via() === 'phone';
    return {
      active: !!this.active,
      warm: phone || !!this.worker,
      available: phone ? !!this.o.phone.ready() : fs.existsSync(this.o.claudeBin)
    };
  }

  async shutdown() {
    this.closing = true;
    this.phone?.shutdown();
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 1500);
      worker.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        worker.postMessage({ op: 'shutdown' });
      } catch {
        resolve();
      }
    });
  }
}
