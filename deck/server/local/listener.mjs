// Zuhören auf dem Gerät: holt den Ton vom Mikrofon-Dienst der App und lässt den laufenden Satz immer wieder neu
// erkennen. So steht der Text schon beim Sprechen da, mit demselben Modell, das auch den Schluss schreibt.
// In Sprechpausen wird ein Abschnitt festgeschrieben, damit die Arbeit auch bei langen Diktaten klein bleibt.
import net from 'node:net';
import { MicClient } from '../mic-client.mjs';

const RATE = 16000,
  FRAME = 320; // 20 ms
const LISTEN = Object.freeze({
  tick: 60,
  every: 800,
  least: 1100,
  pause: 550,
  minPart: 4,
  maxPart: 20,
  tail: 260,
  drain: 2500
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Trennt Sprache von Raumgeräusch. Der Grundpegel ist das Leiseste der letzten Sekunden. */
export class Voice {
  constructor() {
    this.low = [];
    this.bucket = Infinity;
    this.n = 0;
    this.smooth = 0;
    this.last = -1;
    this.first = -1;
    this.run = 0;
  }
  frame(pcm, from) {
    let e = 0;
    for (let i = from; i < from + FRAME; i++) e += pcm[i] * pcm[i];
    const rms = Math.sqrt(e / FRAME),
      end = from + FRAME;
    if (rms < 1) {
      this.run = 0;
      return;
    } // Vorlauf aus Nullen sagt nichts über den Raum
    this.smooth = this.smooth ? this.smooth * 0.6 + rms * 0.4 : rms;
    this.bucket = Math.min(this.bucket, this.smooth);
    if (++this.n % 25 === 0) {
      this.low.push(this.bucket);
      if (this.low.length > 6) this.low.shift();
      this.bucket = Infinity;
    }
    const floor = Math.max(12, Math.min(1500, ...this.low, this.bucket));
    if (rms > Math.max(floor * 3, floor + 70, 110)) {
      if (++this.run >= 3) {
        if (this.first < 0) this.first = end - this.run * FRAME;
        this.last = end;
      }
    } else this.run = 0;
  }
  next() {
    this.first = this.last = -1;
    this.run = 0;
  }
}

export class Listener {
  /** hear(Int16Array, rate) → Text. onChange(text) bei jedem neuen Wortlaut. */
  constructor({ micSocket, hear, onChange = () => {}, onLost = () => {}, timing = {}, createMic = p => new MicClient(p) }) {
    Object.assign(this, { micSocket, hear, onChange, onLost, createMic, t: { ...LISTEN, ...timing } });
    this.pcm = new Int16Array(RATE * 20);
    this.head = 0;
    this.done = 0;
    this.voice = new Voice();
    this.start = 0;
    this.parts = [];
    this.live = '';
    this.heard = 0;
    this.nextAt = 0;
    this.working = null;
    this.spoke = false;
    this.loud = -1;
    this.closed = false;
    this.error = null;
  }

  /** Wurde alles bis zum letzten Laut schon erkannt? */
  get settled() {
    return !this.working && this.spoke && (this.voice.last < 0 || this.heard >= this.voice.last + RATE * 0.12);
  }
  get level() {
    return Math.min(1, this.voice.smooth / 5200);
  }
  get text() {
    return [...this.parts, this.live].filter(Boolean).join(' ');
  }
  /** Sekundenbruchteile Stille seit dem letzten Laut; 0, solange noch nichts gesagt wurde. */
  get silentMs() {
    return this.loud < 0 ? 0 : ((this.head - this.loud) / RATE) * 1000;
  }

  async open(id, { again = false } = {}) {
    this.id = id;
    this.mic = this.createMic(this.micSocket);
    if (!(await this.mic.connect(600))) throw Object.assign(new Error('microphone service not reachable'), { code: 'start' });
    if (this.mic.info?.permission === false) throw Object.assign(new Error('no permission'), { code: 'permission' });
    this.mic.on('micError', code => {
      this.error = code;
    });
    if (again) this.mic.rewind(id, 'start');
    else this.mic.arm(id);
    await new Promise((ok, no) => {
      const s = (this.socket = net.createConnection(this.micSocket));
      let head = Buffer.alloc(0),
        started = false;
      const timer = setTimeout(() => {
        s.destroy();
        no(Object.assign(new Error('no answer'), { code: 'start' }));
      }, 4000);
      s.on('connect', () => s.write(`AGMIC1 ${RATE} 1 dictation stream\n`));
      s.on('data', d => {
        if (started) {
          this.push(d);
          return;
        }
        head = Buffer.concat([head, d]);
        const nl = head.indexOf(10);
        if (nl < 0) return;
        clearTimeout(timer);
        started = true;
        const line = head.subarray(0, nl).toString();
        if (!line.startsWith('OK')) {
          s.destroy();
          no(Object.assign(new Error(line), { code: /perm/i.test(line) ? 'permission' : 'start' }));
          return;
        }
        ok();
        if (head.length > nl + 1) this.push(head.subarray(nl + 1));
      });
      s.on('error', () => {});
      s.on('close', () => {
        clearTimeout(timer);
        if (!started) no(Object.assign(new Error('closed'), { code: this.error || 'start' }));
        else if (!this.closed && !this.ending) this.onLost(this.error || 'recorder');
      });
    });
    this.begin();
  }
  /** Ohne eigenes Mikrofon: Der Ton kommt über push(), z. B. aus einem laufenden Gespräch. */
  begin() {
    this.timer = setInterval(() => this.#tick(), this.t.tick);
  }

  push(buf) {
    if (this.odd) {
      buf = Buffer.concat([this.odd, buf]);
      this.odd = null;
    }
    if (buf.length % 2) {
      this.odd = Buffer.from(buf.subarray(-1));
      buf = buf.subarray(0, -1);
    }
    const n = buf.length / 2;
    if (this.head + n > this.pcm.length) {
      const b = new Int16Array(Math.max(this.pcm.length * 2, this.head + n));
      b.set(this.pcm.subarray(0, this.head));
      this.pcm = b;
    }
    for (let i = 0; i < n; i++) this.pcm[this.head + i] = buf.readInt16LE(i * 2);
    this.head += n;
    for (; this.done + FRAME <= this.head; this.done += FRAME) this.voice.frame(this.pcm, this.done);
    if (this.voice.last >= 0) {
      this.spoke = true;
      this.loud = this.voice.last;
    }
  }

  #tick() {
    if (this.closed || this.ending || this.working) return;
    const { voice: v } = this,
      now = Date.now(),
      long = (this.head - this.start) / RATE;
    if (v.last < 0) {
      if (long > 3) {
        this.start = this.head - RATE;
        this.heard = this.start;
      }
      return;
    } // Stille muss niemand erkennen
    if (long >= this.t.maxPart) {
      this.#hear(this.#quietest(), true);
      return;
    }
    const quiet = this.silentMs,
      covered = this.heard >= v.last + RATE * 0.12;
    if (covered && quiet > this.t.pause && long >= this.t.minPart) {
      this.#keep(this.heard);
      return;
    }
    if (covered || now < this.nextAt) return;
    // Aus einer einzelnen Silbe raten Modelle gern ein falsches Wort; erst zeigen, wenn genug zu hören war.
    if (quiet < 280 && ((this.head - v.first) / RATE) * 1000 < this.t.least) return;
    if (this.head - this.heard >= (RATE * this.t.every) / 1000 || quiet > 280) this.#hear(this.head, false);
  }

  /** Leiseste Stelle im hinteren Teil des Abschnitts, falls jemand ohne Punkt und Komma spricht. */
  #quietest() {
    const from = this.start + RATE * this.t.maxPart * 0.45,
      step = FRAME * 4;
    let best = this.head,
      low = Infinity;
    for (let i = Math.floor(from); i + step < this.head; i += FRAME) {
      let e = 0;
      for (let k = i; k < i + step; k++) e += this.pcm[k] * this.pcm[k];
      if (e < low) {
        low = e;
        best = i + step / 2;
      }
    }
    return best;
  }
  #keep(at) {
    if (this.live) this.parts.push(this.live);
    this.live = '';
    this.start = this.heard = at;
    if (this.voice.last <= at) this.voice.next();
    else this.voice.first = at;
  }

  #hear(to, keep) {
    const from = Math.max(this.start, (Math.min(this.voice.first < 0 ? this.start : this.voice.first, to) - RATE * 0.3) | 0),
      at = Date.now();
    this.working = (async () => {
      try {
        const text = await this.hear(this.pcm.slice(from, to), RATE);
        if (this.closed) return;
        this.live = text;
        this.heard = to;
        this.failed = null;
        if (keep) this.#keep(to);
        if (this.text !== this.told) {
          this.told = this.text;
          this.onChange(this.text);
        }
      } catch (e) {
        this.failed = e;
        this.heard = to;
      }
      this.nextAt = Date.now() + Math.max(250, (Date.now() - at) * 0.8); // Luft zum Abkühlen
    })().finally(() => {
      this.working = null;
    });
    return this.working;
  }

  /** Letzte Silbe abwarten, Rest erkennen, fertigen Text zurückgeben. Mikrofon ist danach aus. */
  async finish({ tail = this.t.tail } = {}) {
    if (tail > 0) await sleep(tail);
    this.mic?.freeze?.(this.id);
    await this.mic?.drained?.(this.t.drain);
    this.ending = true;
    clearInterval(this.timer);
    await this.working;
    const rest = this.voice.last >= 0 && this.heard < this.voice.last + RATE * 0.05;
    // Hat die Pegelmessung nichts bemerkt, hört das Modell trotzdem nach: Leises Sprechen darf nicht verloren gehen.
    const doubt = !this.spoke && this.head - this.start > RATE * 0.6;
    if ((rest || doubt || this.failed) && this.head > this.start && !this.closed) {
      if ((this.head - this.start) / RATE > this.t.maxPart) await this.#hear(this.#quietest(), true);
      await this.#hear(this.head, false);
      if (this.failed) throw this.failed;
    }
    return this.text;
  }
  /** keep: Aufnahme für einen zweiten Versuch behalten. */
  close({ keep = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    try {
      this.socket?.destroy();
    } catch {}
    if (!keep) this.mic?.disarm?.(this.id);
    const m = this.mic;
    setTimeout(() => m?.close?.(), 200).unref?.();
  }
}
