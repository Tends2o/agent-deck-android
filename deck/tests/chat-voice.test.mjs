import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');

function makeClassList() {
  const set = new Set();
  return {
    add: (...names) => { for (const n of names) if (n) set.add(n); },
    remove: (...names) => { for (const n of names) set.delete(n); },
    contains: n => set.has(n),
    toggle: (n, force) => {
      if (force === undefined) {
        if (set.has(n)) { set.delete(n); return false; }
        set.add(n); return true;
      }
      if (force) { set.add(n); return true; }
      set.delete(n); return false;
    },
    toArray: () => [...set]
  };
}

function createElement(id = '', tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    value: '',
    placeholder: '',
    selectionStart: 0,
    selectionEnd: 0,
    scrollHeight: 36,
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    classList: null,
    _innerHTML: '',
    set className(v) {
      el.classList = makeClassList(el);
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) el.classList.add(c);
    },
    get className() {
      return el.classList.toArray().join(' ');
    },
    set textContent(v) { el._textContent = String(v ?? ''); },
    get textContent() { return el._textContent || ''; },
    set innerHTML(v) { el._innerHTML = String(v ?? ''); },
    get innerHTML() { return el._innerHTML; },
    get childElementCount() { return el.children.length; },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: k => attrs.delete(k),
    hasAttribute: k => attrs.has(k),
    appendChild: child => { child.parentNode = el; el.children.push(child); return child; },
    append: (...nodes) => { for (const n of nodes) el.appendChild(n); },
    contains: target => target === el || el.children.some(c => c.contains?.(target)),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch: (type, evt = {}) => {
      for (const fn of listeners.get(type) || []) fn(evt);
    },
    querySelector: sel => {
      if (sel === '.c2-comp-live-lbl') return el._lblEl || null;
      return null;
    },
    querySelectorAll: () => [],
    setSelectionRange: (s, e) => { el.selectionStart = s; el.selectionEnd = e; },
    focus: () => { if (el._doc) el._doc.activeElement = el; },
    blur: () => { if (el._doc && el._doc.activeElement === el) el._doc.activeElement = null; },
    click: () => { el.onclick?.({ detail: 1 }); }
  };
  el.classList = makeClassList(el);
  return el;
}

function setupComposerHarness() {
  const composerSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat-composer.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');
  const mem = new Map();
  const elements = new Map();

  const reg = el => {
    el._doc = doc;
    if (el.id) elements.set(el.id, el);
    return el;
  };

  const doc = {
    activeElement: null,
    body: createElement('body', 'body'),
    getElementById: id => elements.get(id) || null,
    createElement: tag => reg(createElement('', tag)),
    querySelectorAll: () => []
  };

  const host = reg(createElement('chat-composer', 'div'));
  const mountedIds = [];
  Object.defineProperty(host, 'innerHTML', {
    get: () => host._innerHTML,
    set: html => {
      host._innerHTML = String(html || '');
      for (const id of ['c2-comp-pop', 'c2-annot-tray', 'c2-comp-chips', 'c2-comp-attach', 'c2-comp-input', 'c2-comp-dict', 'c2-comp-live', 'c2-comp-send']) {
        if (host._innerHTML.includes(`id="${id}"`)) {
          const el = reg(createElement(id, id === 'c2-comp-input' ? 'textarea' : 'div'));
          if (id === 'c2-comp-live') {
            el._lblEl = reg(createElement('', 'span'));
            el.hidden = /id="c2-comp-live"[^>]*\bhidden\b/.test(host._innerHTML);
          }
          host.appendChild(el);
          mountedIds.push(id);
        }
      }
    }
  });

  const calls = {
    bound: [],
    triggerLiveVoice: 0,
    toasts: []
  };
  const voice = { sid: null, phase: 'listening', sendAfter: false };
  let curSession = { id: 'sess-agy', agent: 'antigravity', liveState: 'idle' };
  let liveConnecting = false;
  let liveActive = false;

  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, RegExp, encodeURIComponent,
    setTimeout, clearTimeout,
    navigator: { language: 'de-DE' },
    document: doc,
    localStorage: {
      getItem: k => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: k => mem.delete(k)
    }
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  ctx.DeckI18n.setLang('de');

  ctx.DeckApp = {
    t: (k, vars) => ctx.DeckI18n.t(k, vars),
    esc: s => String(s ?? ''),
    toast: msg => calls.toasts.push(msg),
    getCurrent: () => curSession,
    getAgents: () => ({ antigravity: { name: 'Antigravity' }, claude: { name: 'Claude' } }),
    getConfig: () => ({ agents: {} }),
    getUiPrefs: () => ({ enterSend: 'hardware' }),
    sessionLiveState: s => s?.liveState || 'idle',
    syncDock: () => {},
    triggerLiveVoice: () => { calls.triggerLiveVoice += 1; },
    isLiveVoiceConnecting: () => liveConnecting,
    isLiveVoiceActive: () => liveActive
  };
  ctx.DeckChat = { isActiveForCurrent: () => true };
  ctx.DeckVoice = {
    bind: (btn, options) => calls.bound.push({ btn, options }),
    isFor: (target, sid) => target === 'composer' && !!voice.sid && voice.sid === sid,
    get active() { return !!voice.sid; },
    get run() { return voice.sid ? { target: 'composer', sessionId: voice.sid, phase: voice.phase, sendAfter: voice.sendAfter } : null; },
    cancel: () => { calls.cancelled = (calls.cancelled || 0) + 1; },
    finish: opts => { calls.finished = opts || {}; }
  };
  vm.runInContext(composerSrc, ctx);

  return {
    composer: ctx.DeckChat.composer,
    elements,
    doc,
    calls,
    voice,
    draft: sid => { for (const [k, v] of mem) if (k.includes(sid)) return JSON.parse(v).text; return ''; },
    setSession: s => { curSession = s; ctx.DeckChat.composer.open(s); },
    setLiveFlags: ({ connecting = false, active = false } = {}) => {
      liveConnecting = connecting;
      liveActive = active;
      ctx.DeckChat.composer.syncState();
    }
  };
}

function setupAppVoiceHarness({ voice = null } = {}) {
  const appSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/app.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');
  const lines = appSrc.split('\n');
  const from = lines.findIndex(l => l.startsWith('// --- Befehlsleiste, Tastenfeld, Sprechleiste'));
  const to = lines.findIndex(l => l.startsWith('function applyExtraKeys()'));
  assert.ok(from >= 0 && to > from);

  const els = new Map();
  for (const id of [
    'action-bar', 'btn-live', 'dock-live-sep', 'chat-composer', 'dock-main', 'voice-strip', 'voice-text', 'voice-words',
    'voice-done', 'voice-discard', 'key-deck', 'btn-more-keys', 'quick-input-bar', 'btn-dict', 'workspace'
  ]) els.set(id, createElement(id));
  const doneLabel = createElement('done-label', 'span');

  const log = { keys: [], toasts: [], posts: [], haptics: [], permission: 0, composer: 0, interact: 0 };
  let session = { id: 's-agy', agent: 'antigravity', liveState: 'idle' };
  let view = 'chat';
  let answer = async () => ({ ok: true });

  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, RegExp, Promise, encodeURIComponent,
    setTimeout: (fn, ms) => { ctx._lastTimeout = { fn, ms }; return 1; },
    clearTimeout: () => { ctx._lastTimeout = null; },
    setInterval: () => 2,
    clearInterval: () => {},
    navigator: { language: 'de-DE' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { body: createElement('body', 'body') },
    $: sel => (sel === '#voice-done span' ? doneLabel : els.get(sel.slice(1)) || null),
    t: (k, v) => ctx.DeckI18n.t(k, v),
    toast: msg => log.toasts.push(msg),
    error: err => log.toasts.push(String(err?.message || err)),
    post: (url, body) => { log.posts.push({ url, body }); return answer(url, body); },
    sendKey: k => log.keys.push(k),
    sessionLiveState: s => s?.liveState || 'idle',
    uiPrefs: { chatV2: true, extraKeys: false },
    serverSettings: { stt: { provider: 'claude-code', language: 'de', cloudReady: false } },
    config: {},
    NATIVE_STT: 'claude-code',
    DeckMotion: { haptic: kind => log.haptics.push(kind), spring: ({ onUpdate }) => ({ to: v => onUpdate(v) }) },
    DeckVoice: voice,
    Android: { micPermission: () => { log.permission += 1; }, startRecording: () => {} },
    DeckChat: {
      isActiveForCurrent: () => ctx.uiPrefs.chatV2 && session?.agent !== 'shell',
      isUnsupportedForCurrent: () => false,
      composer: { syncState: () => { log.composer += 1; } },
      interact: { render: () => { log.interact += 1; } }
    }
  };
  Object.defineProperty(ctx, 'current', { get: () => session });
  Object.defineProperty(ctx, 'view', { get: () => view });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  ctx.DeckI18n.setLang('de');
  vm.runInContext(lines.slice(from, to).join('\n'), ctx);
  return {
    ctx, els, log, doneLabel,
    hidden: id => els.get(id).hidden,
    setView: v => { view = v; },
    setSession: v => { session = v; },
    setAnswer: fn => { answer = fn; }
  };
}

/** voice.js allein, ohne Zeichenfläche: prüft Nachrichten, Zustände und was mit dem Text passiert. */
function setupVoice({ micArm = () => 'ok', connected = true, cloud = false } = {}) {
  const src = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/voice.js'), 'utf8');
  const log = { sent: [], composer: [], toasts: [], disarmed: [], submitted: [], native: [], inserted: [] };
  let clock = 1000, online = connected, insertOk = true;
  const timers = new Map();
  let seq = 0;
  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, Float32Array, Promise,
    performance: { now: () => clock },
    setTimeout: (fn, ms) => { timers.set(++seq, { fn, at: clock + ms }); return seq; },
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => { timers.set(++seq, { fn, at: clock + ms, every: ms }); return seq; },
    clearInterval: id => timers.delete(id),
    document: { body: createElement('body', 'body'), createElement: tag => createElement('', tag) },
    Android: {
      micArm, micDisarm: id => log.disarmed.push(id),
      startRecording: (...a) => log.native.push(['start', ...a]), stopRecording: () => log.native.push(['stop']), cancelRecording: () => log.native.push(['cancel'])
    },
    DeckApp: {
      t: k => k,
      toast: (text, opts) => log.toasts.push({ text, ...opts }),
      sendWs: msg => { if (!online) return false; log.sent.push(JSON.parse(JSON.stringify(msg))); return true; },
      cloudDictation: want => (want ? 'de' : cloud),
      composerDictation: (kind, sid, text) => log.composer.push([kind, sid, text].filter(v => v !== undefined)),
      composerSubmit: sid => log.submitted.push(sid),
      insertIntoSession: async (sid, text) => { log.inserted.push([sid, text]); return insertOk; },
      syncDock: () => {}, voicePlace: () => null, onDictation: () => {}
    }
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return {
    V: ctx.DeckVoice, ctx, log,
    last: type => log.sent.filter(m => m.type === type).at(-1),
    say: (phase, text = '', extra = {}) => ctx.DeckVoice.onMessage({ type: 'dict', id: ctx.DeckVoice.run?.id, phase, text, ...extra }),
    online: v => { online = v; if (v) ctx.DeckVoice.onSocketReady(); else ctx.DeckVoice.onSocketClosed(); },
    insertOk: v => { insertOk = v; },
    pass(ms) {
      const end = clock + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((x, y) => x[1].at - y[1].at)[0];
        if (!due) break;
        const [id, x] = due;
        clock = x.at;
        if (x.every) x.at += x.every; else timers.delete(id);
        x.fn();
      }
      clock = end;
    }
  };
}

test('ChatComposer Live button visibility, compact mode, dictation anchor/cancel, and handlers', () => {
  const h = setupComposerHarness();
  const input = h.elements.get('c2-comp-input');
  const dictBtn = h.elements.get('c2-comp-dict');
  const liveBtn = h.elements.get('c2-comp-live');

  // Antigravity: Live visible, dict passes target: 'composer', live blurs input & calls triggerLiveVoice
  h.setSession({ id: 's1', agent: 'antigravity', liveState: 'idle' });
  assert.equal(liveBtn.hidden, false);
  assert.equal(liveBtn._lblEl.textContent, 'Live');

  // Die Sprechtaste gehört voice.js und meint immer genau diesen Chat.
  assert.equal(h.calls.bound.length, 1);
  assert.equal(h.calls.bound[0].btn, dictBtn);
  assert.deepEqual([h.calls.bound[0].options().target, h.calls.bound[0].options().sessionId], ['composer', 's1']);

  input.focus();
  assert.equal(h.doc.activeElement, input);
  liveBtn.click();
  assert.equal(h.doc.activeElement, null);
  assert.equal(h.calls.triggerLiveVoice, 1);

  // Live busy state toggles .recording
  h.setLiveFlags({ connecting: true, active: false });
  assert.equal(liveBtn.classList.contains('recording'), true);
  h.setLiveFlags({ connecting: false, active: true });
  assert.equal(liveBtn.classList.contains('recording'), true);
  h.setLiveFlags({ connecting: false, active: false });
  assert.equal(liveBtn.classList.contains('recording'), false);

  // Typing text toggles .is-compact on Live button
  input.value = 'Hallo';
  input.dispatch('input');
  assert.equal(liveBtn.classList.contains('is-compact'), true);
  input.value = '';
  input.dispatch('input');
  assert.equal(liveBtn.classList.contains('is-compact'), false);

  // Claude hides Live button
  h.setSession({ id: 's2', agent: 'claude', liveState: 'idle' });
  assert.equal(liveBtn.hidden, true);

});

test('Diktat im Chat: Der Text wächst an der Schreibmarke und alles drumherum bleibt stehen', () => {
  const h = setupComposerHarness();
  const input = h.elements.get('c2-comp-input'), send = h.elements.get('c2-comp-send');
  const say = (kind, text) => h.composer.dictation(kind, 's1', text);
  h.setSession({ id: 's1', agent: 'claude', liveState: 'idle' });

  input.value = 'Prefix suffix';
  input.focus();
  input.setSelectionRange(7, 7);
  h.voice.sid = 's1';
  say('begin');
  assert.equal(h.elements.get('chat-composer').classList.contains('is-dictating'), true);
  assert.equal(send.disabled, false, 'Beim Sprechen darf sofort gesendet werden');
  say('partial', 'Hallo');
  assert.equal(input.value, 'Prefix Hallosuffix');
  say('partial', 'Hallo Welt');
  assert.equal(input.value, 'Prefix Hallo Weltsuffix');
  h.voice.sid = null;
  say('commit', 'Hallo Welt.');
  assert.equal(input.value, 'Prefix Hallo Welt. suffix');
  assert.equal(h.elements.get('chat-composer').classList.contains('is-dictating'), false);

  // Verwerfen stellt die markierte Stelle samt Markierung wieder her.
  input.value = 'foo alt bar';
  input.focus();
  input.setSelectionRange(4, 7);
  say('begin');
  say('partial', 'neu');
  assert.equal(input.value, 'foo neu bar');
  say('cancel');
  assert.deepEqual([input.value, input.selectionStart, input.selectionEnd], ['foo alt bar', 4, 7]);

  // Ohne Fokus gehört das Diktat ans Ende.
  input.value = 'Entwurf';
  input.blur();
  input.setSelectionRange(0, 0);
  say('begin');
  say('partial', 'Zusatz');
  assert.equal(input.value, 'Entwurf Zusatz');
  say('commit', 'Zusatz.');
  assert.equal(input.value, 'Entwurf Zusatz. ');
});

test('Diktat im Chat: Tippen während des Sprechens verliert nichts und wird nie überschrieben', () => {
  const h = setupComposerHarness();
  const input = h.elements.get('c2-comp-input');
  const type = (value, at) => { input.value = value; input.setSelectionRange(at, at); input.dispatch('input'); };
  h.setSession({ id: 's1', agent: 'claude', liveState: 'idle' });
  input.value = 'A B';
  input.focus();
  input.setSelectionRange(3, 3);
  h.voice.sid = 's1';
  h.composer.dictation('begin', 's1');
  h.composer.dictation('partial', 's1', 'eins zwei');
  assert.equal(input.value, 'A B eins zwei');
  type('Ax B eins zwei', 2);                                   // davor getippt: Bereich rutscht mit
  h.composer.dictation('partial', 's1', 'eins zwei drei');
  assert.equal(input.value, 'Ax B eins zwei drei');
  type('Ax B EINS zwei drei', 9);                              // im diktierten Text korrigiert
  h.composer.dictation('partial', 's1', 'eins zwei drei vier');
  assert.match(input.value, /EINS/);
  assert.match(input.value, /vier/);
  h.composer.dictation('commit', 's1', 'Eins zwei drei vier.');
  assert.match(input.value, /EINS/, 'Die Korrektur bleibt stehen');
  assert.match(input.value, /zwei drei/);
});

test('Diktat im Chat: Nach einem Chatwechsel landet der Text im richtigen Entwurf', () => {
  const h = setupComposerHarness();
  const input = h.elements.get('c2-comp-input');
  h.setSession({ id: 's1', agent: 'claude', liveState: 'idle' });
  input.value = '';
  h.composer.dictation('begin', 's1');
  h.composer.dictation('partial', 's1', 'für Chat eins');
  h.setSession({ id: 's2', agent: 'claude', liveState: 'idle' });
  assert.equal(input.value, '');
  h.composer.dictation('commit', 's1', 'Für Chat eins.');
  assert.equal(input.value, '', 'Der zweite Chat bleibt leer');
  assert.match(h.draft('s1'), /Für Chat eins\./);
  assert.equal(h.calls.toasts.length, 1);
});

test('voice.js: Tippen, Sprechen, Fertig – Text wächst live und wird nie von selbst gesendet', () => {
  const h = setupVoice();
  assert.equal(h.V.start({ target: 'composer', sessionId: 's1' }), true);
  const start = h.last('dict:start');
  assert.deepEqual([start.target, start.sessionId, start.handsFree], ['composer', 's1', true]);
  h.say('listening', '');
  h.say('listening', 'hallo');
  h.say('listening', 'hallo welt');
  h.V.finish();
  assert.equal(h.last('dict:stop').id, start.id);
  h.say('finishing', 'hallo welt');
  h.say('done', 'Hallo Welt.');
  assert.deepEqual(h.log.composer, [['begin', 's1'], ['partial', 's1', 'hallo'], ['partial', 's1', 'hallo welt'], ['partial', 's1', 'hallo welt'], ['commit', 's1', 'Hallo Welt.']]);
  assert.deepEqual(h.log.submitted, []);
  assert.equal(h.V.active, false);
  assert.deepEqual(h.log.disarmed, [start.id]);

  // Gesendet wird nur, wenn der Nutzer es ausdrücklich verlangt hat – und dann erst mit dem fertigen Text.
  h.V.start({ target: 'composer', sessionId: 's1' });
  h.V.finish({ sendAfter: true });
  assert.deepEqual(h.log.submitted, []);
  h.say('done', 'Bitte bauen.');
  assert.deepEqual(h.log.submitted, ['s1']);
});

test('voice.js: Verwerfen, Stille und verspätete Nachrichten', () => {
  const h = setupVoice();
  h.V.start({ target: 'composer', sessionId: 's1' });
  const id = h.V.run.id;
  h.say('listening', 'weg damit');
  h.V.cancel();
  assert.equal(h.last('dict:cancel').id, id);
  assert.deepEqual(h.log.composer.at(-1), ['cancel', 's1']);
  h.V.onMessage({ type: 'dict', id, phase: 'done', text: 'weg damit' });
  assert.deepEqual(h.log.composer.at(-1), ['cancel', 's1'], 'Verspäteter Text eines verworfenen Diktats zählt nicht');

  h.V.start({ target: 'composer', sessionId: 's1' });
  h.pass(2000);
  h.V.finish();
  h.say('done', '', { code: 'silence' });
  assert.equal(h.log.toasts.at(-1).text, 'dict_err_silence');

  // 90 Sekunden ohne neues Wort: von selbst fertig, nichts läuft ewig weiter.
  h.V.start({ target: 'composer', sessionId: 's1' });
  h.say('listening', 'noch da');
  h.pass(91000);
  assert.equal(h.V.run.phase, 'finishing');
});

test('voice.js: Abgerissene Erkennung – Text bleibt, „Nochmal umwandeln“ nimmt dieselbe Aufnahme', () => {
  const h = setupVoice();
  h.V.start({ target: 'composer', sessionId: 's1' });
  const id = h.V.run.id;
  h.say('listening', 'erster Teil');
  h.say('error', 'erster Teil', { code: 'network', retry: true });
  assert.equal(h.V.active, false);
  const toast = h.log.toasts.at(-1);
  assert.deepEqual([toast.text, toast.action, toast.sticky], ['dict_err_network', 'dict_retry', true]);
  assert.deepEqual(h.log.disarmed, [], 'Die Aufnahme darf noch nicht verworfen sein');
  toast.onAction();
  assert.equal(h.last('dict:retry').id, id);
  assert.equal(h.last('dict:stop').id, id);
  h.say('done', 'Erster Teil und zweiter Teil.');
  assert.deepEqual(h.log.composer.at(-1), ['commit', 's1', 'Erster Teil und zweiter Teil.']);
  assert.deepEqual(h.log.disarmed, [id]);
});

test('voice.js: Ohne Verbindung wartet der Start, danach kommt eine klare Meldung', () => {
  const h = setupVoice({ connected: false });
  h.V.start({ target: 'terminal', sessionId: 's1' });
  assert.equal(h.log.sent.length, 0);
  h.pass(3000);
  h.online(true);
  assert.equal(h.log.sent[0].type, 'dict:start');
  h.V.cancel();
  h.log.sent.length = 0;
  h.ctx.DeckVoice.onSocketClosed();
  const off = setupVoice({ connected: false });
  off.V.start({ target: 'composer', sessionId: 's1' });
  off.pass(9000);
  assert.equal(off.V.active, false);
  assert.equal(off.log.toasts.at(-1).text, 'dict_err_network');
});

test('voice.js: Berechtigung – erst fragen, dann von selbst loslegen; Ablehnung wird erklärt', () => {
  let state = 'ask';
  const h = setupVoice({ micArm: () => state });
  assert.equal(h.V.start({ target: 'composer', sessionId: 's1' }), false);
  assert.equal(h.log.sent.length, 0);
  state = 'ok';
  h.ctx.deckMicPermission(true);
  assert.equal(h.last('dict:start').sessionId, 's1');
  h.V.cancel();
  state = 'ask';
  h.V.start({ target: 'composer', sessionId: 's1' });
  h.ctx.deckMicPermission(false);
  assert.equal(h.log.toasts.at(-1).text, 'dict_err_permission');
  assert.equal(h.V.active, false);
});

test('voice.js: Text, der nicht ins Terminal durfte, wartet und geht nicht verloren', async () => {
  const h = setupVoice();
  h.V.start({ target: 'terminal', sessionId: 's1' });
  h.say('done', 'Ja, mach das.', { mode: 'scribe', inserted: false, code: 'dialog' });
  assert.equal(h.V.waitingFor('s1').text, 'Ja, mach das.');
  h.insertOk(false);
  await h.V.useWaiting('s1');
  assert.equal(h.V.waitingFor('s1').text, 'Ja, mach das.', 'Solange die Frage offen ist, bleibt der Text liegen');
  h.insertOk(true);
  await h.V.useWaiting('s1');
  assert.equal(h.V.waitingFor('s1'), null);
  // Direktmodus: Claude Code hat den Text selbst in seine Eingabe geschrieben.
  h.V.start({ target: 'terminal', sessionId: 's1' });
  h.say('done', 'steht schon da', { mode: 'direct' });
  assert.equal(h.V.waitingFor('s1'), null);
});

test('voice.js: Eigener Cloud-Anbieter läuft durch dieselbe Taste', () => {
  const h = setupVoice({ cloud: true });
  h.V.start({ target: 'composer', sessionId: 's1' });
  assert.deepEqual(h.log.native[0], ['start', 'cloud', 'de']);
  assert.equal(h.log.sent.length, 0, 'Claude Code bleibt dabei außen vor');
  h.ctx.deckVoice('recording', '');
  h.V.finish();
  assert.deepEqual(h.log.native[1], ['stop']);
  h.ctx.deckVoice('transcribing', '');
  h.ctx.deckVoice('text', 'Aus der Cloud.');
  assert.deepEqual(h.log.composer.at(-1), ['commit', 's1', 'Aus der Cloud.']);
  assert.equal(h.V.active, false);
});

test('Leiste: Diktat im Terminal ersetzt die Tasten, im Chat bleibt das Eingabefeld', () => {
  const voice = { run: null, holding: false, waitingFor: () => null, useWaiting: () => {} };
  const h = setupAppVoiceHarness({ voice });
  h.setSession({ id: 's1', agent: 'claude', liveState: 'idle' });
  h.ctx.syncDock();
  assert.deepEqual([h.hidden('chat-composer'), h.hidden('voice-strip')], [false, true]);
  voice.run = { target: 'composer', sessionId: 's1', phase: 'listening', text: 'hallo' };
  h.ctx.syncDock();
  assert.deepEqual([h.hidden('chat-composer'), h.hidden('voice-strip')], [false, true]);

  h.setView('terminal');
  voice.run = { target: 'terminal', sessionId: 's1', phase: 'listening', text: 'im Terminal' };
  voice.holding = true;
  h.ctx.syncDock();
  assert.deepEqual([h.hidden('dock-main'), h.hidden('voice-strip')], [false, true], 'Die gehaltene Taste darf nicht verschwinden');
  voice.holding = false;
  h.ctx.syncDock();
  assert.deepEqual([h.hidden('dock-main'), h.hidden('voice-strip'), h.els.get('voice-words').textContent, h.doneLabel.textContent], [true, false, 'im Terminal', 'Fertig']);
  voice.run.phase = 'finishing';
  h.ctx.syncDock();
  assert.equal(h.els.get('voice-done').disabled, true);

  // Wartender Text: Leiste bietet ihn an und reicht ihn nach, sobald die Frage beantwortet ist.
  const used = [];
  voice.run = null;
  const pending = { text: 'später einfügen', state: '' };
  voice.waitingFor = () => pending;
  voice.useWaiting = id => used.push(id);
  h.setSession({ id: 's1', agent: 'claude', liveState: 'input' });
  h.ctx.syncDock();
  assert.deepEqual([h.hidden('voice-strip'), h.doneLabel.textContent, used.length], [false, 'Einfügen', 0]);
  h.setSession({ id: 's1', agent: 'claude', liveState: 'idle' });
  h.ctx.syncDock();
  assert.deepEqual(used, ['s1']);
});

test('Einfügen ins Terminal: offene Frage ist kein Fehler, der Text bleibt beim Nutzer', async () => {
  const h = setupAppVoiceHarness({ voice: { run: null } });
  assert.equal(await h.ctx.insertIntoSession('s1', 'Text'), true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.log.posts[0])), { url: '/sessions/s1/paste', body: { text: 'Text', dictation: true } });
  h.setAnswer(async () => { throw Object.assign(new Error('Dialog offen'), { status: 409 }); });
  assert.equal(await h.ctx.insertIntoSession('s1', 'Text'), false);
  assert.equal(h.log.toasts.length, 0);
});

test('Live-Gespräch mit Antigravity: erst Berechtigung, dann F6, sauber beenden', () => {
  const voice = { run: null, finish: () => { voice.finished = true; } };
  const h = setupAppVoiceHarness({ voice });
  h.ctx.triggerLiveVoice();
  assert.equal(voice.finished, true, 'Ein laufendes Diktat wird vorher abgeschlossen');
  assert.equal(h.log.permission, 1);
  assert.deepEqual(h.log.keys, [], 'Vor der Berechtigung geht keine Taste raus');
  assert.equal(h.ctx.isLiveVoiceConnecting(), true);
  assert.deepEqual([h.hidden('chat-composer'), h.hidden('voice-strip'), h.els.get('voice-strip').classList.contains('is-live')], [true, false, true]);

  h.ctx.startLiveKey();
  assert.deepEqual(h.log.keys, ['f6']);
  h.ctx.onServerVoiceState('s-agy', { active: true, mode: 'live', phase: 'speaking', startedAt: Date.now() });
  assert.equal(h.ctx.isLiveVoiceActive(), true);
  assert.match(h.els.get('voice-words').textContent, /spricht/i);
  assert.equal(h.ctx._lastTimeout, null, 'Die Wartezeit ist abgeräumt');

  h.ctx.toggleLiveVoiceMute();
  h.ctx.stopVoiceSession();
  assert.deepEqual(h.log.keys, ['f6', 'f6', 'escape']);
  h.ctx.onServerVoiceState('s-agy', { active: true, mode: 'live', phase: 'listening' });
  assert.equal(h.ctx.isLiveVoiceActive(), false, 'Ein altes Bild nach dem Auflegen öffnet die Leiste nicht wieder');
  assert.deepEqual([h.hidden('voice-strip'), h.hidden('chat-composer')], [true, false]);

  // Kommt nie eine Bestätigung, endet das Warten von selbst.
  h.ctx.triggerLiveVoice();
  h.ctx._lastTimeout.fn();
  assert.equal(h.ctx.isLiveVoiceConnecting(), false);
  h.ctx.onServerVoiceState('s-agy', null, 'playback failed: Host is down');
  assert.match(h.log.toasts.at(-1), /playback failed/);
});

test('chat-interact renders interactive Live Voice card with controls, suppresses overlay, and keeps real approvals visible', () => {
  const interactSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat-interact.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');

  const elements = new Map();
  const reg = el => { if (el.id) elements.set(el.id, el); return el; };
  const host = reg(createElement('chat-interact', 'div'));
  host.innerHTML = '';
  Object.defineProperty(host, 'innerHTML', {
    get: () => host._innerHTML || '',
    set: v => { host._innerHTML = String(v || ''); if (!v) host.children = []; }
  });
  reg(createElement('chat-drawer-btn', 'button'));

  const state = {
    interaction: { sig: 'ov1', kind: 'overlay', title: 'Voice', options: [], lines: [] },
    voice: { active: true, mode: 'live', phase: 'listening', lines: ['Live voice · f7 to stop'] },
    items: new Map()
  };
  const calls = { sendKey: [], stopVoice: [], muteToggles: 0 };
  const doc = {
    body: createElement('body', 'body'),
    getElementById: id => elements.get(id) || null,
    createElement: tag => createElement('', tag),
    querySelectorAll: () => []
  };
  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, RegExp, encodeURIComponent,
    setTimeout, clearTimeout,
    navigator: { language: 'de-DE' },
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  ctx.DeckI18n.setLang('de');

  ctx.DeckChatStore = { get: () => state };
  ctx.DeckApp = {
    t: (k, v) => ctx.DeckI18n.t(k, v),
    esc: s => String(s ?? ''),
    getView: () => 'chat',
    getCurrent: () => ({ id: 's-agy', agent: 'antigravity' }),
    isLiveVoiceActive: () => !!state.voice?.active,
    isLiveVoiceConnecting: () => false,
    sendKey: k => calls.sendKey.push(k),
    toggleLiveVoiceMute: () => { calls.muteToggles += 1; },
    stopVoiceSession: k => calls.stopVoice.push(k)
  };
  ctx.DeckChat = { isActiveForCurrent: () => true };
  vm.runInContext(interactSrc, ctx);

  // Overlay suppressed, Live Voice card rendered
  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0].classList.contains('kind-voice'), true);

  // Click Mute (F6) and Stop (Escape) buttons on Live Voice card
  const findButtons = node => {
    const out = [];
    if (node.tagName === 'BUTTON') out.push(node);
    for (const c of node.children || []) out.push(...findButtons(c));
    return out;
  };
  const voiceBtns = findButtons(host.children[0]);
  const muteBtn = voiceBtns.find(b => /stumm|mute/i.test(b.textContent));
  const stopBtn = voiceBtns.find(b => /beenden|stop/i.test(b.textContent));
  assert.ok(muteBtn && stopBtn);
  muteBtn.click();
  stopBtn.click();
  assert.equal(calls.muteToggles, 1);
  assert.deepEqual(calls.stopVoice, ['escape']);

  // Real approval card renders alongside Live Voice card
  state.interaction = {
    sig: 'ap1',
    kind: 'approval',
    title: 'Allow Bash?',
    options: [{ key: '1', label: 'Yes', selected: true }],
    lines: []
  };
  ctx.DeckChat.interact.render();
  assert.equal(host.children.length, 2);
  assert.equal(host.children[0].classList.contains('kind-voice'), true);
  assert.equal(host.children[1].classList.contains('kind-approval'), true);

  // Ending voice + clearing approval hides host cleanly
  state.voice = null;
  state.interaction = null;
  ctx.DeckChat.interact.render();
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
});
