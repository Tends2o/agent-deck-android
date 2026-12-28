import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  parseClaudeFrame,
  parseTrustDialog,
  looksLikeLogin,
  insertedText,
  joinSegments,
  noticeCode
} from '../server/dictation-frame.mjs';
import { DictationCore, claudeLanguage } from '../server/dictation-core.mjs';
import { DictationService, tmuxKeyFromBinding, pushToTalkKey, directVoiceReady } from '../server/dictation.mjs';
import { TmuxControl, tmuxQuote } from '../server/tmux-control.mjs';

const frames = JSON.parse(fs.readFileSync(new URL('./fixtures/dictation/frames-2.1.358.json', import.meta.url), 'utf8'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('Bildschirm: echte Aufnahmen aus Claude Code 2.1.358', () => {
  const at = (name, width = 1200) => parseClaudeFrame(frames[name].split('\n'), { width });
  assert.deepEqual([at('scribe-idle').ok, at('scribe-idle').phase, at('scribe-idle').text], [true, 'idle', '']);
  assert.equal(at('scribe-warmup').phase, 'warmup');
  assert.deepEqual(
    [at('scribe-listening').phase, at('scribe-listening').text, at('scribe-listening').level],
    ['listening', '', 1]
  );
  const live = at('scribe-listening-text');
  assert.equal(live.phase, 'listening');
  assert.match(live.text, /^Stille über der Savanne\. Doch tief im hohen Gras hat die Löwin/);
  assert.doesNotMatch(live.text, /[▁-█]/, 'der Pegelbalken gehört nicht zum Text');
  assert.equal(at('scribe-transcribing-text').phase, 'transcribing');
  assert.equal(
    at('scribe-idle-text').text,
    'Stille über der Savanne. Doch tief im hohen Gras hat die Löwin ihre Beute längst entdeckt.'
  );
  const phone = at('session-52-listening', 52);
  assert.deepEqual([phone.phase, phone.text, phone.level], ['listening', 'Stille', 8]);
  assert.equal(at('session-52-permission', 52).ok, false, 'offene Frage ist keine Eingabe');
});

test('Bildschirm: Umbrüche, Platzhalter und halbe Bilder', () => {
  const rule = '─'.repeat(40);
  const footer = '  ⏵⏵ auto mode on (shift+tab to cycle)';
  const parse = (...box) => parseClaudeFrame([rule, ...box, rule, footer], { width: 40 });
  assert.equal(
    parse('❯ eins zwei drei vier fünf sechs sieben', '  acht neun zehn').text,
    'eins zwei drei vier fünf sechs sieben acht neun zehn'
  );
  assert.equal(parse('❯ kurz', '  neue Zeile').text, 'kurz\nneue Zeile');
  assert.deepEqual([parse('❯ Try "refactor <filepath>"').text, parse('❯ Try "refactor <filepath>"').placeholder], ['', true]);
  assert.equal(parseClaudeFrame([rule, '❯ halb', rule], {}).ok, false, 'ohne Fußzeile noch nicht fertig gezeichnet');
  assert.equal(parseClaudeFrame([rule, '❯ halb'], {}).ok, false);
});

test('Bildschirm: Hinweise werden zu festen Kennungen', () => {
  assert.equal(noticeCode('Voice input is failing repeatedly and has been paused'), 'paused');
  assert.equal(noticeCode('Voice mode needs SoX to record audio'), 'recorder');
  assert.equal(noticeCode('/voice needs a Claude subscription'), 'login');
  assert.equal(noticeCode('No speech detected'), 'silence');
  assert.equal(noticeCode('Voice connection failed. Check your network and try again.'), 'network');
  assert.equal(noticeCode('  ⏵⏵ auto mode on (shift+tab to cycle)'), null);
  assert.deepEqual(parseTrustDialog([' ❯ No, exit', '   Yes, I trust this folder']), { selected: false });
  assert.deepEqual(parseTrustDialog(['   No, exit', ' ❯ Yes, I trust this folder']), { selected: true });
  assert.equal(parseTrustDialog(['❯ 1. Yes', '  2. No']), null);
  assert.equal(looksLikeLogin(['Select login method:', '❯ 1. Claude account with subscription']), true);
});

test('Text: eingefügter Teil und Abschnitte', () => {
  assert.equal(insertedText('Fix this: ', 'Fix this: das Menü klemmt'), 'das Menü klemmt');
  assert.equal(insertedText('vorn hinten', 'vorn mitte hinten'), 'mitte');
  assert.equal(insertedText('', '  alles neu '), 'alles neu');
  assert.equal(joinSegments(['Guten', 'Tag', ', Welt', '', '.']), 'Guten Tag, Welt.');
});

// --- Nachgebautes Claude Code: reagiert auf gehaltene Leertaste wie das echte ------------------------------

const FAST = {
  space: 4,
  poll: 14,
  finishPoll: 8,
  warmup: 900,
  directProbe: 160,
  finish: 900,
  tail: 20,
  lost: 90,
  boot: 1500,
  idle: 60000,
  quiet: 60000,
  max: 60000
};

class FakeClaude {
  constructor({
    words = ['Guten', 'Tag', 'Welt'],
    voice = true,
    trust = false,
    login = false,
    loseAfter = 0,
    notice = '',
    text = ''
  } = {}) {
    Object.assign(this, {
      words,
      voice,
      trust,
      login,
      loseAfter,
      notice,
      text,
      base: '',
      phase: 'idle',
      keys: [],
      alive: true,
      trustOn: 'no',
      begun: 0,
      spaces: 0
    });
  }
  press(key) {
    this.keys.push(key);
    if (this.trust) {
      if (key === 'Down') this.trustOn = 'yes';
      if (key === 'Enter') this.trust = this.trustOn !== 'yes';
      return;
    }
    if (key === 'C-u') {
      if (this.phase === 'idle') this.text = '';
      return;
    }
    if (key === 'BSpace') {
      this.text = this.text.slice(0, -1);
      return;
    }
    if (key === 'Escape') {
      if (this.phase !== 'idle') {
        this.phase = 'idle';
        this.text = this.base;
      }
      return;
    }
    if (key === 'Enter') {
      this.submitted = true;
      return;
    }
    if (key !== 'Space') return;
    this.lastSpace = Date.now();
    if (!this.voice) {
      this.text += ' ';
      return;
    }
    if (this.phase === 'idle') {
      this.spaces += 1;
      if (this.spaces < 3) return;
      this.phase = 'warmup';
      this.base = this.text;
      this.begun = Date.now();
      this.recordings = (this.recordings || 0) + 1;
    }
  }
  tick() {
    const now = Date.now();
    const heard = Math.min(this.words.length, Math.floor((now - this.begun - 40) / 30));
    const say = n => (this.base ? this.base.replace(/\s*$/, ' ') : '') + this.words.slice(0, Math.max(0, n)).join(' ');
    if (this.phase === 'warmup' && now - this.begun > 40) this.phase = 'listening';
    if (this.phase === 'listening') {
      this.text = say(heard);
      if (this.loseAfter && now - this.begun > this.loseAfter) {
        this.loseAfter = 0;
        this.phase = 'idle';
        this.spaces = -1e9;
        setTimeout(() => {
          this.spaces = 0;
          this.text = '';
        }, 100);
        return;
      }
      if (now - this.lastSpace > 45) {
        this.phase = 'transcribing';
        this.begunEnd = now;
      }
    } else if (this.phase === 'transcribing' && now - this.begunEnd > 25) {
      this.text = say(this.words.length);
      this.phase = 'idle';
      this.spaces = 0;
    } else if (this.phase === 'warmup' && now - this.lastSpace > 45) {
      this.phase = 'idle';
      this.spaces = 0;
    }
  }
  screen() {
    this.tick();
    if (this.login) return ['Select login method:', ' ❯ 1. Claude account with subscription'];
    if (this.trust)
      return [
        'Trust this folder?',
        this.trustOn === 'yes' ? '   No, exit' : ' ❯ No, exit',
        (this.trustOn === 'yes' ? ' ❯ ' : '   ') + 'Yes, I trust this folder'
      ];
    const rule = '─'.repeat(60);
    if (this.dialog) return [rule, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ' esc to cancel'];
    const hint = { warmup: 'keep holding…', listening: 'listening…', transcribing: 'Transcribing…', idle: this.notice }[
      this.phase
    ];
    return [
      rule,
      '❯ ' + this.text + (this.phase === 'listening' ? '▄' : ''),
      rule,
      '  ⏵⏵ auto mode on (shift+tab to cycle)   ' + hint
    ];
  }
}

function fakeControl(claude) {
  return () => ({
    get alive() {
      return claude.alive;
    },
    open: async () => {},
    async run(cmd) {
      if (!claude.alive) throw new Error('closed');
      if (cmd.startsWith('display-message')) return ['60'];
      return claude.screen();
    },
    send(cmd) {
      const m = cmd.match(/^send-keys (?:-N (\d+) )?-t \S+ (\S+)$/);
      assert.ok(m, 'unerwarteter Befehl: ' + cmd);
      for (let i = 0; i < Number(m[1] || 1); i++) claude.press(m[2]);
      return true;
    },
    close() {}
  });
}

function setup(t, { scribe = {}, session = null, mic = null, timing = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-dict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claude = new FakeClaude(scribe);
  const events = [];
  const waiters = [];
  const core = new DictationCore(
    {
      tmuxBin: 'tmux',
      claudeBin: 'claude',
      scribeSocket: 'x',
      scribeConf: 'x',
      scribeDir: dir,
      scribeEnv: {},
      env: {},
      micSocket: mic ? 'mic' : '',
      timing: { ...FAST, ...timing }
    },
    ev => {
      events.push(ev);
      if (ev.ev === 'dict' && ['done', 'error', 'cancelled'].includes(ev.phase)) waiters.shift()?.(ev);
    },
    {
      execFile: (_bin, _args, _opts, cb) => cb(null, ''),
      createControl: opts => (opts.session === '=scribe' ? fakeControl(claude)() : fakeControl(session)()),
      createMic: () => mic
    }
  );
  t.after(() => core.shutdown());
  return { core, claude, events, final: () => new Promise(r => waiters.push(r)) };
}

class FakeHub extends EventEmitter {
  constructor(info = { permission: true }) {
    super();
    this.info = info;
    this.connected = true;
    this.streaming = false;
    this.calls = [];
  }
  async connect() {
    return true;
  }
  arm() {
    this.calls.push('arm');
  }
  disarm() {
    this.calls.push('disarm');
  }
  freeze() {
    this.calls.push('freeze');
  }
  rewind(_id, to = 'last') {
    this.calls.push('rewind:' + to);
  }
  async drained() {
    this.calls.push('drained');
    return true;
  }
  close() {}
}

test('Diktat: hört zu, liefert Zwischenstände und den ganzen Text, drückt nie Enter', async t => {
  const { core, claude, events, final } = setup(t);
  const end = final();
  core.handle({ op: 'start', id: 'a1', language: 'de' });
  await sleep(230);
  core.handle({ op: 'stop', id: 'a1' });
  const ev = await end;
  assert.equal(ev.phase, 'done');
  assert.equal(ev.text, 'Guten Tag Welt');
  const phases = events.filter(e => e.ev === 'dict').map(e => e.phase);
  assert.deepEqual(
    [...new Set(phases)].filter(p => p !== 'warmup'),
    ['boot', 'listening', 'finishing', 'done']
  );
  assert.ok(
    events.some(e => e.phase === 'listening' && e.text === 'Guten'),
    'Zwischenstand kommt live an'
  );
  assert.equal(claude.submitted, undefined);
  assert.equal(claude.keys.includes('Enter'), false);
  assert.equal(claude.text, '', 'Eingabe des Helfers ist danach leer');
});

test('Diktat: schon vor Beginn der Aufnahme losgelassen – kurzer Satz geht nicht verloren', async t => {
  const hub = new FakeHub();
  const { core, final } = setup(t, { mic: hub, scribe: { words: ['Ja'] } });
  const end = final();
  core.handle({ op: 'start', id: 'b1' });
  core.handle({ op: 'stop', id: 'b1' });
  const ev = await end;
  assert.deepEqual([ev.phase, ev.text], ['done', 'Ja']);
  assert.deepEqual(
    hub.calls.filter(c => c !== 'disarm'),
    ['arm', 'freeze', 'drained']
  );
});

test('Diktat: Abbruch verwirft alles', async t => {
  const { core, claude, final } = setup(t);
  const end = final();
  core.handle({ op: 'start', id: 'c1' });
  await sleep(160);
  core.handle({ op: 'cancel', id: 'c1' });
  const ev = await end;
  assert.deepEqual([ev.phase, ev.text], ['cancelled', '']);
  assert.equal(claude.text, '');
});

test('Diktat: Verbindungsabriss wird aus dem Puffer wiederholt, ohne Doppelungen', async t => {
  const hub = new FakeHub();
  const { core, final } = setup(t, { mic: hub, scribe: { loseAfter: 75 } });
  const end = final();
  core.handle({ op: 'start', id: 'd1' });
  await sleep(620);
  core.handle({ op: 'stop', id: 'd1' });
  const ev = await end;
  assert.deepEqual([ev.phase, ev.text], ['done', 'Guten Tag Welt']);
  assert.ok(hub.calls.includes('rewind:last'));
});

test('Diktat: ohne Puffer bleibt der bisherige Text trotz Abriss erhalten', async t => {
  const { core, final } = setup(t, { scribe: { loseAfter: 110 } });
  const end = final();
  core.handle({ op: 'start', id: 'e1' });
  await sleep(620);
  core.handle({ op: 'stop', id: 'e1' });
  const ev = await end;
  assert.equal(ev.phase, 'done');
  assert.match(ev.text, /^Guten Tag.* Guten Tag Welt$/);
});

test('Direkt: Text landet in der Eingabe der Sitzung, Vorhandenes bleibt', async t => {
  const session = new FakeClaude({ text: 'Fix this:' });
  const { core, claude, final } = setup(t, { session });
  const end = final();
  core.handle({ op: 'start', id: 'f1', mode: 'direct', session: '=deck-1', target: 'deck-1:0.0' });
  await sleep(230);
  core.handle({ op: 'stop', id: 'f1' });
  const ev = await end;
  assert.deepEqual([ev.phase, ev.mode, ev.text], ['done', 'direct', 'Guten Tag Welt']);
  assert.equal(session.text, 'Fix this: Guten Tag Welt');
  assert.equal(session.keys.includes('C-u'), false, 'Eingabe des Nutzers wird nie geleert');
  assert.equal(session.keys.includes('Enter'), false);
  assert.equal(claude.keys.length, 0, 'Helfer wird nicht gebraucht');
});

test('Direkt: früher Abbruch stellt die Eingabe genau wieder her', async t => {
  const session = new FakeClaude({ text: 'bleibt stehen' });
  const { core, final } = setup(t, { session });
  const end = final();
  core.handle({ op: 'start', id: 'g1', mode: 'direct', session: '=deck-1', target: 'deck-1:0.0' });
  core.handle({ op: 'cancel', id: 'g1' });
  assert.equal((await end).phase, 'cancelled');
  assert.equal(session.text, 'bleibt stehen');
});

test('Direkt: /voice ausgeschaltet – Leerzeichen werden entfernt, der Helfer übernimmt', async t => {
  const session = new FakeClaude({ text: 'vorher', voice: false });
  const { core, final } = setup(t, { session });
  const end = final();
  core.handle({ op: 'start', id: 'h1', mode: 'direct', session: '=deck-1', target: 'deck-1:0.0' });
  await sleep(620);
  core.handle({ op: 'stop', id: 'h1' });
  const ev = await end;
  assert.deepEqual([ev.phase, ev.mode, ev.text], ['done', 'scribe', 'Guten Tag Welt']);
  assert.equal(session.text, 'vorher');
});

test('Direkt: bei offener Frage wird keine Taste an die Sitzung geschickt', async t => {
  const session = new FakeClaude();
  session.dialog = true;
  const { core, final } = setup(t, { session });
  const end = final();
  core.handle({ op: 'start', id: 'i1', mode: 'direct', session: '=deck-1', target: 'deck-1:0.0' });
  await sleep(230);
  core.handle({ op: 'stop', id: 'i1' });
  assert.equal((await end).mode, 'scribe');
  assert.deepEqual(session.keys, []);
});

test('Helfer: Vertrauensfrage nur mit ausgewähltem Ja, Anmeldung fehlt → klare Kennung', async t => {
  const a = setup(t, { scribe: { trust: true } });
  let end = a.final();
  a.core.handle({ op: 'start', id: 'j1' });
  await sleep(700);
  a.core.handle({ op: 'stop', id: 'j1' });
  assert.equal((await end).text, 'Guten Tag Welt');
  assert.deepEqual(a.claude.keys.slice(0, 2), ['Down', 'Enter']);
  const b = setup(t, { scribe: { login: true } });
  end = b.final();
  b.core.handle({ op: 'start', id: 'k1' });
  assert.equal((await end).code, 'login');
});

test('Verworfen und sofort neu angetippt: das neue Diktat läuft, auch wenn es schon losgelassen ist', async t => {
  const { core, events, final } = setup(t);
  const first = final();
  core.handle({ op: 'start', id: 'n1' });
  await sleep(150);
  core.handle({ op: 'cancel', id: 'n1' });
  core.handle({ op: 'start', id: 'n2' });
  assert.equal((await first).phase, 'cancelled');
  const second = final();
  await sleep(200);
  core.handle({ op: 'stop', id: 'n2' });
  assert.deepEqual([(await second).id, events.at(-1).text], ['n2', 'Guten Tag Welt']);
  assert.equal(
    events.some(e => e.code === 'busy'),
    false
  );
});

test('Nur ein Diktat gleichzeitig; fehlende Berechtigung wird benannt', async t => {
  const { core, events, final } = setup(t);
  const end = final();
  core.handle({ op: 'start', id: 'l1' });
  core.handle({ op: 'start', id: 'l2' });
  assert.ok(events.some(e => e.id === 'l2' && e.code === 'busy'));
  await end;
  core.handle({ op: 'cancel', id: 'l1' });
  const denied = setup(t, { mic: new FakeHub({ permission: false }) });
  const end2 = denied.final();
  denied.core.handle({ op: 'start', id: 'm1' });
  assert.equal((await end2).code, 'permission');
});

// --- Dienst ---------------------------------------------------------------------------------------------------

class FakeWorker extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
  }
  postMessage(msg) {
    this.sent.push(msg);
    if (msg.op === 'shutdown') queueMicrotask(() => this.emit('exit'));
  }
}

function service(t, { session = {}, insert = async () => ({ ok: true }), voice = { enabled: true } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-dicts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ voice }));
  const worker = new FakeWorker();
  const svc = new DictationService({
    stateDir: dir,
    serverDir: dir,
    tmuxBin: 'tmux',
    tmuxSocket: 'deck',
    claudeBin: process.execPath,
    claudeDir: dir,
    env: {},
    language: () => 'de',
    directEnabled: () => true,
    insertText: insert,
    createWorker: () => worker,
    session: id =>
      id === 's1'
        ? { id, agent: 'claude', state: 'running', cwd: dir, tmux: '=deck-s1', target: 'deck-s1:0.0', dialog: false, ...session }
        : null
  });
  const client = {
    got: [],
    send(raw) {
      this.got.push(JSON.parse(raw));
    }
  };
  const say = msg => worker.emit('message', { ev: 'dict', ...msg });
  return { svc, worker, client, say };
}

test('Dienst: Terminal einer Claude-Sitzung direkt, sonst Helfer mit Einfügen', async t => {
  const a = service(t);
  a.svc.handle(a.client, { type: 'dict:start', id: 'run-1', sessionId: 's1', target: 'terminal' });
  assert.deepEqual([a.worker.sent[0].mode, a.worker.sent[0].target, a.worker.sent[0].language], ['direct', 'deck-s1:0.0', 'de']);
  const placed = [];
  const b = service(t, {
    session: { agent: 'codex' },
    insert: async (id, text) => {
      placed.push([id, text]);
      return { ok: true };
    }
  });
  b.svc.handle(b.client, { type: 'dict:start', id: 'run-2', sessionId: 's1', target: 'terminal' });
  assert.equal(b.worker.sent[0].mode, 'scribe');
  b.say({ id: 'run-2', phase: 'done', mode: 'scribe', text: 'Hallo' });
  await sleep(5);
  assert.deepEqual(placed, [['s1', 'Hallo']]);
  assert.equal(b.client.got.at(-1).inserted, true);
});

test('Dienst: bei offener Frage bleibt der Text in der Oberfläche', async t => {
  const { svc, client, say } = service(t, { session: { dialog: true }, insert: async () => ({ ok: false, code: 'dialog' }) });
  svc.handle(client, { type: 'dict:start', id: 'run-3', sessionId: 's1', target: 'terminal' });
  say({ id: 'run-3', phase: 'done', mode: 'scribe', text: 'Nimm die zweite' });
  await sleep(5);
  const last = client.got.at(-1);
  assert.deepEqual([last.phase, last.code, last.text, last.inserted], ['done', 'dialog', 'Nimm die zweite', undefined]);
});

test('Dienst: Verbindung weg → Text wird aufgehoben und nach dem Wiederverbinden geliefert', async t => {
  const { svc, worker, client, say } = service(t);
  svc.handle(client, { type: 'dict:start', id: 'run-4', target: 'composer', sessionId: 's1' });
  svc.clientGone(client);
  assert.deepEqual(worker.sent.at(-1), { op: 'stop', id: 'run-4' });
  say({ id: 'run-4', phase: 'done', text: 'gerettet' });
  await sleep(5);
  const again = {
    got: [],
    send(raw) {
      this.got.push(JSON.parse(raw));
    }
  };
  svc.handle(again, { type: 'dict:resume', id: 'run-4' });
  assert.equal(again.got[0].text, 'gerettet');
});

test('Dienst: Absturz des Threads liefert den bisherigen Text', async t => {
  const { svc, worker, client, say } = service(t);
  svc.handle(client, { type: 'dict:start', id: 'run-5', target: 'composer' });
  say({ id: 'run-5', phase: 'listening', text: 'halber Satz' });
  worker.emit('exit');
  await sleep(5);
  assert.deepEqual([client.got.at(-1).phase, client.got.at(-1).text], ['error', 'halber Satz']);
});

test('Sprechtaste und Sprechmodus aus den Einstellungen von Claude Code', t => {
  assert.equal(tmuxKeyFromBinding('space'), 'Space');
  assert.equal(tmuxKeyFromBinding('meta+k'), 'M-k');
  assert.equal(tmuxKeyFromBinding('ctrl+space'), 'C-Space');
  assert.equal(tmuxKeyFromBinding('f5'), 'F5');
  assert.equal(tmuxKeyFromBinding('ctrl+k v'), null, 'Tastenfolgen lassen sich nicht halten');
  assert.equal(tmuxKeyFromBinding('enter'), null, 'würde abschicken');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(pushToTalkKey(dir), 'Space');
  fs.writeFileSync(
    path.join(dir, 'keybindings.json'),
    JSON.stringify({ bindings: [{ context: 'Chat', bindings: { 'meta+k': 'voice:pushToTalk' } }] })
  );
  assert.equal(pushToTalkKey(dir), 'M-k');
  const ready = voice => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ voice }));
    return directVoiceReady(dir, null);
  };
  assert.equal(ready({ enabled: true, mode: 'hold' }), true);
  assert.equal(ready({ enabled: true, mode: 'tap' }), false, 'zweites Tippen würde abschicken');
  assert.equal(ready({ enabled: false }), false);
  assert.equal(ready({ enabled: true, autoSubmit: true }), false);
  assert.equal(claudeLanguage('de-DE'), 'german');
  assert.equal(claudeLanguage('zh'), 'english');
});

test('tmux-Steuerverbindung: Antworten gehören zum richtigen Befehl', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), exitCode: null });
  child.stdin = Object.assign(new EventEmitter(), {
    write: line => {
      child.lines.push(line.trim());
    },
    end() {},
    destroyed: false
  });
  child.lines = [];
  const ctl = new TmuxControl({ bin: 'tmux', session: 'a', spawnFn: () => child, timeoutMs: 60 });
  const opened = ctl.open();
  child.stdout.emit('data', Buffer.from('%begin 1 7 0\n%end 1 7 0\n%session-changed $0 a\n'));
  await opened;
  const first = ctl.run('capture-pane');
  const failed = ctl.run('kaputt');
  const umlaut = Buffer.from('%begin 2 8 1\n%end das ist Text\nLöwin\n%end 2 8 1\n%begin 2 9 1\nno such\n%error 2 9 1\n');
  const cut = umlaut.indexOf(0xc3) + 1;
  child.stdout.emit('data', umlaut.subarray(0, cut));
  child.stdout.emit('data', umlaut.subarray(cut));
  assert.deepEqual(await first, ['%end das ist Text', 'Löwin']);
  await assert.rejects(failed, /no such/);
  const late = ctl.run('langsam');
  await assert.rejects(late, /timeout/);
  const next = ctl.run('danach');
  child.stdout.emit('data', Buffer.from('%begin 3 10 1\nzu spät\n%end 3 10 1\n%begin 3 11 1\nrichtig\n%end 3 11 1\n'));
  assert.deepEqual(await next, ['richtig']);
  assert.equal(tmuxQuote("a'b c"), "'a'\\''b c'");
  assert.equal(tmuxQuote('=deck-1:0.0'), '=deck-1:0.0');
});
