import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');

function makeClassList(el) {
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
  let mountedIds = [];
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
    triggerDictation: [],
    triggerLiveVoice: 0,
    toasts: []
  };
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
    triggerDictation: opts => calls.triggerDictation.push(opts),
    triggerLiveVoice: () => { calls.triggerLiveVoice += 1; },
    isLiveVoiceConnecting: () => liveConnecting,
    isLiveVoiceActive: () => liveActive
  };
  ctx.DeckChat = { isActiveForCurrent: () => true };
  vm.runInContext(composerSrc, ctx);

  return {
    composer: ctx.DeckChat.composer,
    elements,
    doc,
    calls,
    setSession: s => { curSession = s; ctx.DeckChat.composer.open(s); },
    setLiveFlags: ({ connecting = false, active = false } = {}) => {
      liveConnecting = connecting;
      liveActive = active;
      ctx.DeckChat.composer.syncState();
    }
  };
}

function setupAppVoiceHarness() {
  const appSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/app.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/i18n.js'), 'utf8');

  const lines = appSrc.split('\n');
  const startA = lines.findIndex(l => l.startsWith('// --- 1-Row Industrial Editorial Command Dock'));
  const endA = lines.findIndex(l => l.startsWith('function applyExtraKeys()'));
  const startB = lines.findIndex(l => l.startsWith('function triggerTermuxVoiceKey('));
  const endB = lines.findIndex(l => l.startsWith("$('#btn-attach').onpointerdown"));
  const startC = lines.findIndex(l => l.startsWith('window.deckVoice ='));
  const endC = lines.findIndex(l => l.startsWith('window.deckCapture ='));
  assert.ok(startA >= 0 && endA > startA && startB > endA && endB > startB && startC > endB && endC > startC);

  const voiceSlice = [
    ...lines.slice(startA, endA),
    ...lines.slice(startB, endB),
    ...lines.slice(startC, endC)
  ].join('\n');

  const els = new Map();
  const makeEl = id => {
    const el = createElement(id);
    if (id === 'rec-wave') el.querySelectorAll = () => [createElement(), createElement(), createElement(), createElement()];
    els.set(id, el);
    return el;
  };
  for (const id of [
    'action-bar', 'btn-live', 'dock-live-sep', 'chat-composer', 'dock-main',
    'dock-recording', 'rec-timer', 'rec-wave', 'rec-label', 'key-deck',
    'btn-more-keys', 'quick-input-bar', 'btn-esc', 'btn-ctrl-c', 'btn-dict',
    'btn-stop', 'btn-rec-esc', 'workspace'
  ]) {
    makeEl(id);
  }

  const log = {
    startMicBridge: [],
    stopMicBridge: 0,
    startRecording: [],
    stopRecording: 0,
    sendKey: [],
    pasteText: [],
    toasts: [],
    composerCalls: [],
    interactRenders: 0
  };

  let curSession = { id: 's-agy', agent: 'antigravity', liveState: 'idle' };
  let curView = 'chat';
  let chatV2 = true;
  let recordingInit = false;

  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Date, JSON, RegExp,
    setTimeout: (fn, ms) => { ctx._lastTimeout = { fn, ms }; return 1; },
    clearTimeout: () => {},
    setInterval: () => 2,
    clearInterval: () => {},
    requestAnimationFrame: fn => fn(),
    navigator: { language: 'de-DE' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { body: createElement('body', 'body') },
    $: sel => (sel.startsWith('#') ? els.get(sel.slice(1)) || null : null),
    $$: () => [],
    t: (k, v) => ctx.DeckI18n.t(k, v),
    toast: msg => log.toasts.push(msg),
    sendKey: k => log.sendKey.push(k),
    pasteText: txt => log.pasteText.push(txt),
    sessionLiveState: s => s?.liveState || 'idle',
    syncTerminal: () => {},
    uiPrefs: { chatV2: true, extraKeys: false },
    serverSettings: { stt: { provider: 'android-local', language: 'de', cloudReady: false } },
    config: { stt: 'android-local' },
    Android: {
      haptic: () => {},
      startMicBridge: k => log.startMicBridge.push(k),
      stopMicBridge: () => { log.stopMicBridge += 1; },
      startRecording: (m, l) => log.startRecording.push({ mode: m, lang: l }),
      stopRecording: () => { log.stopRecording += 1; }
    },
    DeckChat: {
      isActiveForCurrent: () => chatV2 && curSession?.agent !== 'shell' && curSession?.agent !== 'hermes',
      isUnsupportedForCurrent: () => false,
      composer: {
        syncState: () => log.composerCalls.push(['syncState']),
        insertDictation: (st, val) => log.composerCalls.push(['insertDictation', st, val]),
        setRecording: active => log.composerCalls.push(['setRecording', active]),
        cancelDictation: () => log.composerCalls.push(['cancelDictation'])
      },
      interact: { render: () => { log.interactRenders += 1; } }
    }
  };
  Object.defineProperty(ctx, 'current', { get: () => curSession, set: v => { curSession = v; } });
  Object.defineProperty(ctx, 'view', { get: () => curView, set: v => { curView = v; } });
  Object.defineProperty(ctx, 'recording', { get: () => recordingInit, set: v => { recordingInit = v; } });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(i18nSrc, ctx);
  ctx.DeckI18n.setLang('de');
  vm.runInContext(voiceSlice, ctx);

  return {
    ctx,
    els,
    log,
    setView: v => { curView = v; },
    setSession: s => { curSession = s; },
    setChatV2: v => { chatV2 = v; ctx.uiPrefs.chatV2 = v; },
    getRecording: () => recordingInit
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

  dictBtn.click();
  assert.equal(h.calls.triggerDictation.length, 1);
  assert.equal(h.calls.triggerDictation[0]?.target, 'composer');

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

  // Partial -> text replaces cleanly without duplication and preserves surrounding text
  h.setSession({ id: 's1', agent: 'antigravity', liveState: 'idle' });
  input.value = 'Prefix suffix';
  input.focus();
  input.setSelectionRange(7, 7);
  h.composer.insertDictation('recording', '');
  assert.equal(dictBtn.classList.contains('recording'), true);
  h.composer.insertDictation('partial', 'Hallo');
  assert.equal(input.value, 'Prefix Hallosuffix');
  h.composer.insertDictation('partial', 'Hallo Welt');
  assert.equal(input.value, 'Prefix Hallo Weltsuffix');
  h.composer.insertDictation('text', 'Hallo Welt.');
  assert.equal(input.value, 'Prefix Hallo Welt. suffix');
  assert.equal(dictBtn.classList.contains('recording'), false);

  // cancelDictation restores original selected slice
  input.value = 'foo alt bar';
  input.focus();
  input.setSelectionRange(4, 7);
  h.composer.insertDictation('recording', '');
  h.composer.insertDictation('partial', 'neu');
  assert.equal(input.value, 'foo neu bar');
  h.composer.cancelDictation();
  assert.equal(input.value, 'foo alt bar');
  assert.equal(input.selectionStart, 4);
  assert.equal(input.selectionEnd, 7);

  // setRecording(false) keeps anchors so delayed text still replaces partial cleanly
  input.value = '';
  input.focus();
  input.setSelectionRange(0, 0);
  h.composer.insertDictation('recording', '');
  h.composer.insertDictation('partial', 'Test');
  h.composer.setRecording(false);
  assert.equal(dictBtn.classList.contains('recording'), false);
  h.composer.insertDictation('text', 'Test final');
  assert.equal(input.value, 'Test final ');

  // Unfocused draft appends dictation at the end instead of index 0
  input.value = 'Entwurf';
  input.blur();
  input.setSelectionRange(0, 0);
  h.composer.insertDictation('partial', 'Zusatz');
  assert.equal(input.value, 'Entwurf Zusatz');
  h.composer.insertDictation('text', 'Zusatz.');
  assert.equal(input.value, 'Entwurf Zusatz. ');
});

test('app.js routes Antigravity Chat dictation to Android STT (never F5), keeps recording on partial, and isolates Stop/Esc/Live', () => {
  const h = setupAppVoiceHarness();

  // 1. Composer dictation in Antigravity Chat v2 uses Android.startRecording, never F5 / MicBridge
  h.setView('chat');
  h.setSession({ id: 's-agy', agent: 'antigravity', liveState: 'idle' });
  h.ctx.triggerDictation({ target: 'composer' });
  assert.equal(h.log.startRecording.length, 1);
  assert.equal(h.log.startMicBridge.length, 0);
  assert.equal(h.log.sendKey.length, 0);

  // 2. deckVoice('recording') shows dock-recording while keeping chat-composer visible
  h.ctx.window.deckVoice('recording', '');
  assert.equal(h.getRecording(), true);
  assert.equal(h.els.get('dock-recording').hidden, false);
  assert.equal(h.els.get('chat-composer').hidden, false);
  assert.equal(h.els.get('action-bar').classList.contains('has-composer-rec'), true);

  // 3. deckVoice('partial') MUST keep recording = true so toggle-to-stop works
  h.ctx.window.deckVoice('partial', 'Hallo');
  assert.equal(h.getRecording(), true);
  assert.ok(h.log.composerCalls.some(c => c[0] === 'insertDictation' && c[1] === 'partial' && c[2] === 'Hallo'));

  // Tapping mic again stops Android recording instead of starting a new one
  h.ctx.triggerDictation({ target: 'composer' });
  assert.equal(h.log.stopRecording, 1);
  assert.equal(h.log.startRecording.length, 1);

  // Final text commits to composer & hides dock-recording
  h.ctx.window.deckVoice('text', 'Hallo Welt');
  assert.equal(h.getRecording(), false);
  assert.equal(h.els.get('dock-recording').hidden, true);
  assert.equal(h.log.sendKey.length, 0);
  assert.equal(h.log.pasteText.length, 0);

  // 4. Esc during Android STT cancels without sending Escape/F7 to tmux
  h.ctx.triggerDictation({ target: 'composer' });
  h.ctx.window.deckVoice('recording', '');
  h.ctx.window.deckVoice('partial', 'Versehen');
  h.ctx.stopVoiceSession('escape');
  assert.equal(h.log.sendKey.length, 0);
  assert.equal(h.log.stopMicBridge, 0);
  assert.ok(h.log.composerCalls.some(c => c[0] === 'cancelDictation'));
  // Late async 'text' after Esc discard must NOT insert
  const beforeLate = h.log.composerCalls.length;
  h.ctx.window.deckVoice('text', 'Versehen');
  assert.ok(!h.log.composerCalls.slice(beforeLate).some(c => c[0] === 'insertDictation' && c[1] === 'text'));

  // 5. Terminal dictation in Antigravity (local STT) uses F5 MicBridge and stops with F5 (never F7)
  h.setView('terminal');
  h.els.get('btn-dict').click();
  assert.deepEqual(h.log.startMicBridge, ['f5']);
  h.ctx.window.deckVoiceBridgeReady('f5', true);
  assert.deepEqual(h.log.sendKey, ['f5']);
  h.ctx.window.deckMicActive(true);
  h.els.get('btn-stop').click();
  assert.deepEqual(h.log.sendKey, ['f5', 'f5']);

  // Stale in-flight chat:voice active frame right after Stop must NOT re-open dock
  h.ctx.onServerVoiceState('s-agy', { active: true, mode: 'dictating', phase: 'recording' });
  assert.equal(h.els.get('dock-recording').hidden, true);

  // 6. Live Voice in Chat v2 starts F6 MicBridge, hides composer on active, and hangs up cleanly with Escape
  h.setView('chat');
  h.ctx.triggerLiveVoice();
  assert.deepEqual(h.log.startMicBridge, ['f5', 'f6']);
  assert.equal(h.ctx.isLiveVoiceConnecting(), true);
  h.ctx.window.deckVoiceBridgeReady('f6', true);
  assert.deepEqual(h.log.sendKey, ['f5', 'f5', 'f6']);
  h.ctx.window.deckMicActive(true);
  assert.equal(h.ctx.isLiveVoiceActive(), true);
  assert.equal(h.els.get('chat-composer').hidden, true);
  assert.equal(h.els.get('dock-recording').hidden, false);
  assert.equal(h.els.get('dock-recording').classList.contains('is-live'), true);

  h.els.get('btn-stop').click();
  assert.deepEqual(h.log.sendKey, ['f5', 'f5', 'f6', 'escape']);
  assert.equal(h.els.get('chat-composer').hidden, false);
  assert.equal(h.els.get('dock-recording').hidden, true);

  // 7. When OpenRouter MAI-Transcribe 2.5 cloud STT is configured, Terminal dictation uses Cloud STT
  h.setView('terminal');
  h.ctx.serverSettings.stt = { provider: 'openrouter', language: 'ru', cloudReady: true };
  h.ctx.config.stt = 'openrouter';
  const beforeRec = h.log.startRecording.length;
  h.els.get('btn-dict').click();
  assert.equal(h.log.startRecording.length, beforeRec + 1);
  assert.equal(h.log.startRecording[beforeRec].mode, 'cloud');
  assert.equal(h.log.startRecording[beforeRec].lang, 'ru');
});

test('Continuous dictation fallback accumulates across pauses and native supportsContinuousVoice delegates to Android', () => {
  // 1. Older APK fallback (no supportsContinuousVoice): multi-segment accumulation across brief pauses
  const h = setupAppVoiceHarness();
  h.setView('chat');
  h.setSession({ id: 's-agy', agent: 'antigravity', liveState: 'idle' });

  h.ctx.triggerDictation({ target: 'composer' });
  assert.equal(h.log.startRecording.length, 1);
  h.ctx.window.deckVoice('recording', '');
  h.ctx.window.deckVoice('partial', 'Erster Satz');
  // Segment 1 ends on brief pause -> must NOT finalize or hide dock, must schedule restart
  h.ctx.window.deckVoice('text', 'Erster Satz');
  assert.equal(h.getRecording(), true);
  assert.equal(h.els.get('dock-recording').hidden, false);
  assert.ok(h.ctx._lastTimeout && h.ctx._lastTimeout.ms === 140);
  h.ctx._lastTimeout.fn();
  assert.equal(h.log.startRecording.length, 2);

  // Brief silence error during pause -> must restart instead of aborting
  h.ctx.window.deckVoice('error', 'Keine Sprache erkannt.');
  assert.equal(h.getRecording(), true);
  assert.ok(h.ctx._lastTimeout && h.ctx._lastTimeout.ms === 180);
  h.ctx._lastTimeout.fn();
  assert.equal(h.log.startRecording.length, 3);

  // Segment 2 arrives -> preview combines segment 1 + segment 2
  h.ctx.window.deckVoice('partial', 'zweiter Satz');
  assert.ok(h.log.composerCalls.some(c => c[0] === 'insertDictation' && c[1] === 'partial' && c[2] === 'Erster Satz zweiter Satz'));

  // User taps Stop -> calls Android.stopRecording and final 'text' commits combined string
  h.ctx.triggerDictation({ target: 'composer' });
  assert.equal(h.log.stopRecording, 1);
  h.ctx.window.deckVoice('text', 'zweiter Satz fertig');
  assert.equal(h.getRecording(), false);
  assert.equal(h.els.get('dock-recording').hidden, true);
  assert.ok(h.log.composerCalls.some(c => c[0] === 'insertDictation' && c[1] === 'text' && c[2] === 'Erster Satz zweiter Satz fertig'));

  // 2. Native continuous APK (supportsContinuousVoice() === true): skips JS restart loop
  const h2 = setupAppVoiceHarness();
  h2.ctx.Android.supportsContinuousVoice = () => true;
  h2.setView('chat');
  h2.setSession({ id: 's-agy', agent: 'antigravity', liveState: 'idle' });
  h2.ctx.triggerDictation({ target: 'composer' });
  h2.ctx.window.deckVoice('recording', '');
  h2.ctx.window.deckVoice('text', 'Nativer Gesamtsatz');
  assert.equal(h2.getRecording(), false);
  assert.equal(h2.log.startRecording.length, 1);
  assert.ok(h2.log.composerCalls.some(c => c[0] === 'insertDictation' && c[1] === 'text' && c[2] === 'Nativer Gesamtsatz'));
});

test('Live Voice in Chat activates without deckMicActive(true) (PulseAudio), survives idle deckMicActive(false), and syncs server phases', () => {
  const h = setupAppVoiceHarness();
  h.setView('chat');
  h.setSession({ id: 's-agy', agent: 'antigravity', liveState: 'idle' });

  // Tap Live in Chat -> immediately shows connecting dock and hides composer
  h.ctx.triggerLiveVoice();
  assert.equal(h.ctx.isLiveVoiceConnecting(), true);
  assert.equal(h.els.get('chat-composer').hidden, true);
  assert.equal(h.els.get('dock-recording').hidden, false);
  assert.equal(h.els.get('dock-recording').classList.contains('is-live'), true);

  // Bridge ready sends F6 and marks Live active immediately (PulseAudio never connects to TCP 4714)
  h.ctx.window.deckVoiceBridgeReady('f6', true);
  assert.deepEqual(h.log.sendKey, ['f6']);
  assert.equal(h.ctx.isLiveVoiceActive(), true);
  assert.equal(h.els.get('dock-recording').hidden, false);

  // Idle deckMicActive(false) MUST NOT tear down active Live Voice
  h.ctx.window.deckMicActive(false);
  assert.equal(h.ctx.isLiveVoiceActive(), true);
  assert.equal(h.els.get('dock-recording').hidden, false);

  // Server chat:voice phase updates label and clears cleanly when voice ends
  h.ctx.onServerVoiceState('s-agy', { active: true, mode: 'live', phase: 'speaking', startedAt: Date.now() });
  assert.match(h.els.get('rec-label').textContent, /spricht|speaking/i);

  h.ctx.onServerVoiceState('s-agy', null);
  assert.equal(h.ctx.isLiveVoiceActive(), false);
  assert.equal(h.els.get('dock-recording').hidden, true);
  assert.equal(h.els.get('chat-composer').hidden, false);

  // Server voice error clears state and notifies via toast
  h.ctx.triggerLiveVoice();
  h.ctx.window.deckVoiceBridgeReady('f6', true);
  h.ctx.onServerVoiceState('s-agy', null, 'playback failed: Host is down');
  assert.equal(h.ctx.isLiveVoiceActive(), false);
  assert.ok(h.log.toasts.some(m => /playback failed/i.test(m)));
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
  const drawerBtn = reg(createElement('chat-drawer-btn', 'button'));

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
