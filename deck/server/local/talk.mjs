// Gespräch in Echtzeit, ganz auf dem Gerät: zuhören → antworten → sprechen, jeweils mit dem gewählten Modell.
// Drei kleine Modelle nacheinander sind auf einem Handy schneller als ein einzelnes, das Sprache direkt erzeugt.
// Das Mikrofon läuft durch, zählt aber nur, solange das Gerät selbst nichts sagt; Antippen unterbricht.
import net from 'node:net';
import { Listener } from './listener.mjs';
import { ask } from './runner.mjs';
import { createPhrases, speakable } from './phrases.mjs';
import { readWav } from './audio.mjs';

const RATE = 16000;
const TALK = Object.freeze({ done: 620, open: 1250, idle: 4 * 60e3, history: 5000, maxTokens: 260, ahead: 3400, grace: 1500 });
const NAMES = {
  en: 'English',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  it: 'Italian',
  pt: 'Portuguese',
  tr: 'Turkish',
  ja: 'Japanese',
  zh: 'Chinese',
  ru: 'Russian',
  nl: 'Dutch',
  pl: 'Polish',
  ko: 'Korean',
  ar: 'Arabic',
  hi: 'Hindi',
  uk: 'Ukrainian',
  sv: 'Swedish',
  cs: 'Czech',
  da: 'Danish',
  el: 'Greek',
  id: 'Indonesian',
  no: 'Norwegian'
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const rules = lang =>
  `You are in a relaxed spoken conversation with one person. Your words are read aloud, so talk like a person: one to three short sentences, no lists, no headings, no symbols, no emoji. Begin with a short sentence. Speak ${NAMES[lang] || 'the language of the person'}${lang === 'en' ? '' : ', unless the person uses another language'}. If you did not understand something, ask briefly. If you do not know something, say so.`;

export function createTalk({ local, micSocket, send, log = () => {}, timing = {} }) {
  const T = { ...TALK, ...timing };
  let cur = null;

  function openMic(run) {
    return new Promise((ok, no) => {
      const s = (run.socket = net.createConnection(micSocket));
      let head = Buffer.alloc(0),
        started = false;
      const fail = code => no(Object.assign(new Error(code), { code })),
        timer = setTimeout(() => {
          s.destroy();
          fail('mic');
        }, 5000);
      s.on('connect', () => s.write(`AGMIC1 ${RATE} 1 live stream\n`));
      s.on('data', d => {
        if (started) {
          run.ear?.push(d);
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
          fail(/perm/i.test(line) ? 'permission' : 'mic');
          return;
        }
        ok();
      });
      s.on('error', () => {});
      s.on('close', () => {
        clearTimeout(timer);
        if (!started) fail('mic');
        else if (!run.over) end(run, 'error', 'mic');
      });
    });
  }

  const tell = (run, phase, extra = {}) => {
    run.phase = phase;
    send(run.client, { type: 'talk', id: run.id, phase, ...extra });
  };
  function end(run, phase = 'ended', code) {
    if (run.over) return;
    run.over = true;
    run.abort.abort();
    run.turn?.abort();
    local.runner.hold(false);
    run.ear?.close();
    run.socket?.destroy();
    clearInterval(run.meter);
    for (const l of run.leases) l.release();
    if (cur === run) cur = null;
    tell(run, phase, code ? { code, need: run.need } : {});
  }

  /** Eine Antwort: Text entsteht, Häppchen werden gesprochen und abgeschickt, während weiter geschrieben wird. */
  async function answer(run, said) {
    const turn = (run.turn = new AbortController()),
      { signal } = turn,
      spoken = [];
    let n = 0,
      whole = '',
      playEnd = 0,
      voice = Promise.resolve(),
      problem = null;
    run.history.push({ role: 'user', content: said });
    run.played = 0;
    const say = text => {
      const k = n++;
      voice = voice.then(async () => {
        if (signal.aborted || problem) return;
        const tight = playEnd - Date.now() < T.ahead;
        try {
          if (tight) local.runner.hold(true); // die erste Silbe hat Vorrang vor dem nächsten Wort
          const wav = await local.speak(text, { lang: run.lang, steps: k ? 5 : 3, signal });
          if (signal.aborted) return;
          const w = readWav(wav),
            ms = (w.pcm.length / w.rate) * 1000;
          playEnd = Math.max(playEnd, Date.now()) + ms;
          spoken.push(text);
          if (run.phase !== 'speaking') tell(run, 'speaking', { said });
          send(run.client, { type: 'talk:audio', id: run.id, n: k, text, ms: Math.round(ms), wav: wav.toString('base64') });
        } catch (e) {
          if (!signal.aborted) problem = e;
        } finally {
          if (tight) local.runner.hold(false);
        }
      });
    };
    const phrases = createPhrases({ onPhrase: say });
    try {
      await chat(run, signal, t => {
        whole += t;
        phrases.push(t);
      });
      phrases.end();
      await voice;
      if (problem) throw problem;
      // Weiter geht es, wenn die Oberfläche alles abgespielt hat (oder nach der berechneten Zeit).
      while (!signal.aborted && run.played < n && Date.now() < playEnd + T.grace) await sleep(40);
    } catch (e) {
      if (!signal.aborted) throw e;
    } finally {
      turn.abort();
      await voice;
      run.turn = null;
      const kept = run.cut ? spoken.slice(0, Math.max(1, run.played + 1)).join(' ') : speakable(whole);
      if (kept) run.history.push({ role: 'assistant', content: kept });
      else run.history.pop();
      run.cut = false;
    }
  }

  async function chat(run, signal, onText, extra = {}) {
    let size = 0;
    const recent = [];
    for (const m of [...run.history].reverse()) {
      size += m.content.length;
      if (size > T.history && recent.length) break;
      recent.unshift(m);
    }
    while (recent.length && recent[0].role !== 'user') recent.shift();
    const body = Buffer.from(
      JSON.stringify({
        messages: [{ role: 'system', content: rules(run.lang) }, ...recent],
        stream: true,
        max_tokens: T.maxTokens,
        temperature: 0.4,
        repeat_penalty: 1.05,
        cache_prompt: true,
        chat_template_kwargs: { enable_thinking: false },
        ...extra
      })
    );
    const s = await local.runner.acquire(run.chat, { signal });
    try {
      await new Promise((ok, no) => {
        const q = ask(
          s.where,
          {
            method: 'POST',
            path: '/v1/chat/completions',
            signal,
            headers: { 'Content-Type': 'application/json', 'Content-Length': body.length }
          },
          r => {
            let rest = '';
            r.setEncoding('utf8');
            r.on('data', d => {
              rest += d;
              const lines = rest.split('\n');
              rest = lines.pop();
              for (const l of lines)
                if (l.startsWith('data: {')) {
                  try {
                    const t = JSON.parse(l.slice(6)).choices?.[0]?.delta?.content;
                    if (t) onText(t);
                  } catch {}
                }
              if (r.statusCode !== 200) rest = (rest + lines.join('')).slice(0, 500);
            });
            r.on('error', no);
            r.on('end', () =>
              r.statusCode === 200 ? ok() : no(Object.assign(new Error(rest || `HTTP ${r.statusCode}`), { code: 'start' }))
            );
          }
        );
        q.on('error', e => no(Object.assign(e, { code: s.alive() ? 'start' : 'killed' })));
        q.end(body);
      });
    } finally {
      s.release();
    }
  }

  /** Wartet auf den nächsten Satz und merkt, wann er zu Ende ist: nach Punkt oder Fragezeichen früher als mitten im Satz. */
  async function heard(run) {
    const ear = (run.ear = new Listener({
      hear: (pcm, rate) => local.hearPiece(pcm, rate, { lang: run.lang, signal: run.abort.signal }),
      onChange: said => tell(run, 'listening', { said })
    }));
    ear.begin();
    const since = Date.now();
    try {
      while (!run.over) {
        await sleep(30);
        if (!ear.spoke) {
          if (Date.now() - since > T.idle) return null;
          continue;
        }
        const quiet = ear.silentMs;
        if (run.now || (ear.settled && quiet > (/[.!?。！？]$/.test(ear.text) ? T.done : T.open))) {
          run.now = false;
          return await ear.finish({ tail: 0 });
        }
      }
      return null;
    } finally {
      ear.close();
      run.ear = null;
    }
  }

  async function go(run) {
    tell(run, 'loading');
    run.need = ['listen', 'chat', 'speak'].filter(t => !local.has(t));
    if (run.need.length) return end(run, 'error', 'nomodel');
    run.chat = run.want ? local.choose(run.want, 'chat') : local.forTalk();
    const s = local.choose('', 'speak');
    // Erst wenn alles geladen ist, geht das Mikrofon an; sonst spräche man ins Leere.
    run.leases.push(await local.leaseEar(run.lang, run.abort.signal));
    if (run.over) return run.leases.pop().release();
    run.leases.push(await local.runner.acquire(run.chat, { signal: run.abort.signal }));
    if (run.over) return run.leases.pop().release();
    run.history = [{ role: 'user', content: 'Hi' }];
    await chat(run, run.abort.signal, () => {}, { max_tokens: 1 }); // Vorspann schon rechnen
    run.history = [];
    await openMic(run);
    run.meter = setInterval(() => {
      if (run.ear) send(run.client, { type: 'talk:level', id: run.id, level: Math.round(run.ear.level * 100) / 100 });
    }, 90);
    log(`talk: ${run.chat.id} + ${s.id}`);
    while (!run.over) {
      tell(run, 'listening', { said: '' });
      const said = await heard(run);
      if (run.over) return undefined;
      if (said === null) return end(run, 'ended', 'idle');
      if (!said) continue;
      tell(run, 'thinking', { said });
      await answer(run, said);
    }
    return undefined;
  }

  return {
    handle(client, msg) {
      if (msg.type === 'talk:start') {
        if (cur) end(cur);
        const lang = String(msg.lang && msg.lang !== 'auto' ? msg.lang : local.language())
          .slice(0, 2)
          .toLowerCase();
        const run = (cur = {
          id: String(msg.id || '').slice(0, 64),
          client,
          lang,
          want: msg.model || '',
          abort: new AbortController(),
          leases: [],
          history: [],
          played: 0
        });
        go(run).catch(e => {
          if (!run.over && e.code !== 'cancelled') log('talk: ' + (e.detail || e.message));
          end(run, 'error', ['memory', 'killed', 'nomodel', 'permission', 'mic', 'noengine'].includes(e.code) ? e.code : 'start');
        });
        return;
      }
      const run = cur;
      if (!run || run.client !== client || run.id !== msg.id) return;
      if (msg.type === 'talk:stop') end(run);
      if (msg.type === 'talk:played') run.played = Math.max(run.played, Number(msg.n) + 1 || 0);
      // Ein Tipp: beim Sprechen unterbrechen, beim Zuhören sofort antworten
      if (msg.type === 'talk:tap') {
        if (run.turn) {
          run.cut = true;
          local.runner.hold(false);
          run.turn.abort();
        } else if (run.ear?.spoke) run.now = true;
      }
    },
    gone(client) {
      if (cur?.client === client) end(cur);
    },
    active: () => !!cur,
    close() {
      if (cur) end(cur);
    }
  };
}
