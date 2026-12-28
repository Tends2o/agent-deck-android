// Diktat ohne Internet. Nimmt dieselben Aufträge an und meldet dieselben Schritte wie der Weg über Claude Code
// (dictation-core.mjs); für die Oberfläche ist es dasselbe Diktat.
import { Listener } from './listener.mjs';

const MAX = 10 * 60e3,
  QUIET = 75e3;
const CODES = new Set(['memory', 'killed', 'nomodel', 'noengine', 'permission', 'start', 'silence', 'recorder']);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class PhoneDictation {
  constructor({ micSocket, hear, warm = async () => {}, post, timing, createListener = o => new Listener(o) }) {
    Object.assign(this, { micSocket, hear, warm, post, timing, createListener });
    this.run = null;
    this.kept = null;
  }

  handle(msg) {
    if (msg.op === 'warm') {
      this.warm(msg.language).catch(() => {});
      return;
    }
    if (msg.op === 'start') {
      this.#start(msg);
      return;
    }
    if (msg.op === 'shutdown') {
      this.shutdown();
      return;
    }
    const run = [this.run, this.next].find(r => r?.id === msg.id);
    if (!run) return;
    if (msg.op === 'stop') run.wantStop ||= Date.now();
    if (msg.op === 'cancel') {
      run.wantCancel = true;
      run.abort?.abort();
    }
  }
  shutdown() {
    const r = this.run;
    if (r) {
      r.wantCancel = true;
      r.abort.abort();
      r.ear?.close();
    }
  }

  #start(msg) {
    const run = {
      id: msg.id,
      lang: msg.language,
      handsFree: !!msg.handsFree,
      retry: !!msg.retry,
      abort: new AbortController(),
      text: '',
      at: Date.now(),
      wordAt: Date.now()
    };
    if (this.run) {
      if (!this.run.wantCancel) {
        this.post({ ev: 'dict', id: msg.id, mode: 'scribe', phase: 'error', code: 'busy', text: '' });
        return;
      }
      this.next = run;
      return;
    }
    this.run = run;
    this.#go(run).catch(e => this.#end(run, 'error', { code: CODES.has(e.code) ? e.code : 'internal' }));
  }
  #emit(run, phase, extra = {}) {
    const m = { ev: 'dict', id: run.id, mode: 'scribe', phase, text: run.text, ...extra },
      sig = JSON.stringify(m);
    if (sig !== run.sig) {
      run.sig = sig;
      this.post(m);
    }
  }

  async #go(run) {
    this.#emit(run, 'boot');
    this.warm(run.lang).catch(() => {}); // lädt, während schon aufgenommen wird
    const micId = run.retry && this.kept ? this.kept : run.id;
    this.kept = null;
    let lost = '';
    const ear = (run.ear = this.createListener({
      micSocket: this.micSocket,
      timing: this.timing,
      hear: (pcm, rate) => this.hear(pcm, rate, { lang: run.lang, signal: run.abort.signal }),
      onLost: code => {
        lost = code;
      },
      onChange: text => {
        run.text = text;
        run.wordAt = Date.now();
        if (!run.wantStop) this.#emit(run, 'listening');
      }
    }));
    await ear.open(micId, { again: run.retry });
    this.#emit(run, 'listening', { level: 0 });
    while (!run.wantStop && !run.wantCancel && !lost) {
      await sleep(40);
      const now = Date.now();
      if (
        now - run.at > MAX ||
        (run.handsFree && now - Math.max(run.wordAt, run.at) > QUIET && ear.silentMs > 3000) ||
        (run.handsFree && !ear.spoke && now - run.at > QUIET)
      )
        break;
    }
    if (run.wantCancel) {
      ear.close();
      this.#end(run, 'cancelled');
      return;
    }
    this.#emit(run, 'finishing');
    try {
      run.text = await ear.finish({ tail: lost ? 0 : undefined });
      if (run.wantCancel) {
        ear.close();
        this.#end(run, 'cancelled');
        return;
      }
      ear.close();
      this.#end(run, run.text ? 'done' : 'error', run.text ? {} : { code: lost || 'silence' });
    } catch (e) {
      if (run.wantCancel) {
        ear.close();
        this.#end(run, 'cancelled');
        return;
      }
      // Der Ton ist noch da: „Nochmal umwandeln“ liest ihn ein zweites Mal.
      ear.close({ keep: true });
      this.kept = micId;
      this.#end(run, 'error', { code: CODES.has(e.code) ? e.code : 'internal', retry: true });
    }
  }
  #end(run, phase, extra = {}) {
    if (run.over) return;
    run.over = true;
    if (phase === 'cancelled') run.text = '';
    if (phase === 'error' && !extra.retry) run.ear?.close();
    this.#emit(run, phase, extra);
    if (this.run === run) this.run = null;
    if (this.next && !this.run) {
      const n = this.next;
      this.next = null;
      if (n.wantCancel) {
        this.#emit(n, 'cancelled');
        return;
      }
      this.run = n;
      this.#go(n).catch(e => this.#end(n, 'error', { code: CODES.has(e.code) ? e.code : 'internal' }));
    }
  }
}
