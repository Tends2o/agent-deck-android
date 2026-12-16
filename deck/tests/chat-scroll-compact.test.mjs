import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DECK_ROOT = path.resolve(HERE, '..');

function makeClassList(onChange) {
  const set = new Set();
  return {
    add: (...names) => {
      for (const n of names) {
        if (!n) continue;
        const had = set.has(n);
        set.add(n);
        if (!had) onChange?.(n, true);
      }
    },
    remove: (...names) => {
      for (const n of names) {
        if (!n) continue;
        const had = set.has(n);
        set.delete(n);
        if (had) onChange?.(n, false);
      }
    },
    contains: n => set.has(n),
    toggle: (n, force) => {
      const next = force === undefined ? !set.has(n) : !!force;
      const had = set.has(n);
      if (next) set.add(n);
      else set.delete(n);
      if (had !== next) onChange?.(n, next);
      return next;
    },
    toArray: () => [...set]
  };
}

function createEl(id = '', tag = 'div', onClassChange = null) {
  const listeners = new Map();
  const attrs = new Map();
  const props = new Map();
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: false,
    disabled: false,
    offsetHeight: 0,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    children: [],
    dataset: {},
    style: {
      setProperty: (k, v) => props.set(k, String(v)),
      getPropertyValue: k => props.get(k) || ''
    },
    _props: props,
    classList: makeClassList(onClassChange),
    _innerHTML: '',
    _textContent: '',
    set innerHTML(v) { el._innerHTML = String(v ?? ''); },
    get innerHTML() { return el._innerHTML; },
    set textContent(v) { el._textContent = String(v ?? ''); },
    get textContent() { return el._textContent; },
    get firstElementChild() { return el.children[0] || null; },
    get childElementCount() { return el.children.length; },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    insertAdjacentHTML: () => {},
    appendChild: c => { c.parentNode = el; el.children.push(c); return c; },
    append: (...nodes) => { for (const n of nodes) el.appendChild(n); },
    insertBefore: (n, ref) => {
      n.parentNode = el;
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) el.children.splice(idx, 0, n);
      else el.children.push(n);
      return n;
    },
    remove: () => {},
    replaceWith: () => {},
    contains: target => target === el || el.children.some(c => c.contains?.(target)),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch: (type, evt = {}) => {
      for (const fn of listeners.get(type) || []) fn(evt);
    },
    scrollTo: ({ top } = {}) => {
      if (typeof top === 'number') {
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.max(0, Math.min(max, top));
      }
    }
  };
  return el;
}

function setupRenderHarness({
  expandedClientHeight = 520,
  chromeDelta = 96,
  headerHeight = 50,
  stripHeight = 34,
  scrollHeight = 3000
} = {}) {
  const storeSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat-store.js'), 'utf8');
  const renderSrc = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat-render.js'), 'utf8');

  let nowMs = 10_000;
  let nextTimerId = 1;
  const timers = new Map();
  let rafQueue = [];
  const compactTransitions = [];

  const elements = new Map();
  const reg = el => { if (el.id) elements.set(el.id, el); return el; };

  let currentClientHeight = expandedClientHeight;
  let scrollElRef = null;

  const body = createEl('', 'body', (cls, on) => {
    if (cls === 'chat-compact') {
      compactTransitions.push({ at: nowMs, compact: on });
      currentClientHeight = on ? (expandedClientHeight + chromeDelta) : expandedClientHeight;
      if (scrollElRef) {
        const max = Math.max(0, scrollElRef.scrollHeight - currentClientHeight);
        if (scrollElRef.scrollTop > max) scrollElRef.scrollTop = max;
      }
    }
  });
  body.classList.add('chat-v2', 'view-chat');

  const docEl = createEl('', 'html');
  const headerEl = reg(createEl('header', 'header'));
  headerEl.offsetHeight = headerHeight;
  const stripEl = reg(createEl('session-strip', 'div'));
  stripEl.offsetHeight = stripHeight;

  const chatView = reg(createEl('chat-view', 'section'));
  const chatMessages = reg(createEl('chat-messages', 'div'));
  const chatNote = reg(createEl('chat-note', 'div'));
  const chat2 = reg(createEl('chat2', 'div'));
  const galBtn = reg(createEl('chat-gallery-btn', 'button'));

  const scrollEl = reg(createEl('c2-scroll', 'div'));
  scrollElRef = scrollEl;
  Object.defineProperty(scrollEl, 'clientHeight', {
    get: () => currentClientHeight,
    set: v => { currentClientHeight = v; }
  });
  scrollEl.scrollHeight = scrollHeight;

  const columnEl = reg(createEl('c2-column', 'div'));
  const sentinelEl = reg(createEl('c2-sentinel', 'div'));
  const loadOlderBtn = reg(createEl('c2-load-older-btn', 'button'));
  const feedEl = reg(createEl('c2-feed', 'div'));
  const outboxEl = reg(createEl('c2-outbox', 'div'));
  const workingEl = reg(createEl('c2-working', 'div'));
  const jumpNewBtn = reg(createEl('c2-jump-new', 'button'));
  const announcerEl = createEl('', 'div');

  // Wire innerHTML assignment on #chat2 so ensureHostDom finds our mock elements
  chat2.contains = target => target === feedEl || target === scrollEl || target === chat2;
  chat2.querySelector = sel => (sel === '.c2-live-announcer' ? announcerEl : null);
  Object.defineProperty(chat2, 'innerHTML', {
    set() {
      // keep registered mock nodes intact
    },
    get() { return ''; }
  });

  const document = {
    body,
    documentElement: docEl,
    activeElement: null,
    getElementById: id => elements.get(id) || null,
    createElement: tag => createEl('', tag),
    createDocumentFragment: () => createEl('', 'frag')
  };

  class FakeDate extends Date {
    static now() { return nowMs; }
  }

  const session = { id: 's1', agent: 'antigravity', title: 'Antigravity · home', liveState: 'idle' };

  const ctx = {
    Map, Set, Array, Object, Number, String, Boolean, Math, Infinity, Promise, Error, RegExp, JSON,
    Date: FakeDate,
    encodeURIComponent,
    document,
    CSS: { escape: s => String(s) },
    performance: { now: () => nowMs },
    requestAnimationFrame: fn => {
      const id = nextTimerId++;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame: id => {
      rafQueue = rafQueue.filter(r => r.id !== id);
    },
    setTimeout: (fn, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: nowMs + ms, fn });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    DeckApp: {
      t: k => k,
      esc: s => String(s ?? ''),
      markdown: s => `<p>${s}</p>`,
      getCurrent: () => session,
      getView: () => 'chat',
      getUiPrefs: () => ({ chatV2: true, chatSteps: false }),
      sessionLiveState: () => 'idle',
      sendWs: () => true,
      syncDock: () => {}
    },
    DeckChatTools: {
      makeMediaStrip: () => null
    }
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(storeSrc, ctx);
  vm.runInContext(renderSrc, ctx);

  // Seed one message so renderActive renders normally
  ctx.DeckChatStore.applyInit('s1', {
    supported: true,
    rev: 1,
    hasMore: false,
    items: [
      { id: 'u1', order: 1, rev: 1, kind: 'user', text: 'Hallo' },
      { id: 'a1', order: 2, rev: 2, kind: 'assistant', text: 'Antwort' }
    ]
  });
  ctx.DeckChat.open(session);
  ctx.DeckChat.setVisible(true);
  // Flush initialOpen rAF + advance past initial lock
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const r of batch) r.fn();
  };
  const advanceTime = ms => {
    nowMs += ms;
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= nowMs) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  flushRaf();
  advanceTime(500);
  compactTransitions.length = 0;

  // Ensure scrollTop starts cleanly at bottom
  scrollEl.scrollTop = scrollEl.scrollHeight - scrollEl.clientHeight;
  scrollEl.dispatch('scroll');
  flushRaf();
  compactTransitions.length = 0;

  function stepScroll(nextTop, dtMs = 16) {
    advanceTime(dtMs);
    const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    scrollEl.scrollTop = Math.max(0, Math.min(max, nextTop));
    scrollEl.dispatch('scroll');
    flushRaf();
  }

  return {
    ctx,
    body,
    docEl,
    scrollEl,
    compactTransitions,
    stepScroll,
    flushRaf,
    advanceTime,
    getNow: () => nowMs,
    setClientHeightDirect: h => { currentClientHeight = h; }
  };
}

test('scrolling down from compact to expanded never oscillates/vibrates across the former deadzone', () => {
  const h = setupRenderHarness({
    expandedClientHeight: 520,
    chromeDelta: 96,
    headerHeight: 50,
    stripHeight: 34,
    scrollHeight: 3000
  });

  // 1. Scroll UP from bottom (2480 -> 1900) in 12px steps
  for (let top = 2468; top >= 1900; top -= 12) {
    h.stepScroll(top, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), true, 'should enter compact when scrolled up into history');
  assert.equal(h.compactTransitions.length, 1, 'should transition to compact exactly ONCE with zero vibration');
  assert.equal(h.docEl.style.getPropertyValue('--c2-header-h'), '50px');
  assert.equal(h.docEl.style.getPropertyValue('--c2-strip-h'), '34px');

  // Let transition lock settle completely
  h.advanceTime(400);
  h.compactTransitions.length = 0;

  // 2. Scroll DOWN slowly back to bottom (1900 -> 2480) in 6px steps across the ENTIRE former 120..217px vibration deadzone
  for (let top = 1906; top <= 2480; top += 6) {
    h.stepScroll(top, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), false, 'should expand back to full header near bottom');
  assert.equal(
    h.compactTransitions.length,
    1,
    `expected exactly 1 compact->expanded transition, got ${JSON.stringify(h.compactTransitions)}`
  );
  assert.equal(h.compactTransitions[0].compact, false);
});

test('transition lock prevents mid-animation reversal during rapid thumb scrubbing', () => {
  const h = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 3000 });

  // Scroll UP enough to enter compact
  for (let top = 2470; top >= 2100; top -= 20) {
    h.stepScroll(top, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), true);
  assert.equal(h.compactTransitions.length, 1);

  // Immediately scrub rapidly down to near-bottom and back up WITHIN the 320ms transition lock
  h.stepScroll(2380, 16);
  h.stepScroll(2350, 16);
  h.stepScroll(2100, 16);
  h.stepScroll(2380, 16);
  assert.equal(h.compactTransitions.length, 1, 'must not flip mid-animation during lock window');
  assert.equal(h.body.classList.contains('chat-compact'), true);

  // Once lock expires and user scrolls down to bottom, it expands cleanly ONCE
  h.advanceTime(350);
  h.stepScroll(2384, 16);
  assert.equal(h.body.classList.contains('chat-compact'), false);
  assert.equal(h.compactTransitions.length, 2);
});

test('120Hz slow 2px/frame drags accumulate directional intent and ignore 2px micro-wobble', () => {
  const h = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 3000 });

  // Slow 2px/frame upward scroll at 120Hz (8ms per frame)
  for (let top = 2478; top >= 2180; top -= 2) {
    h.stepScroll(top, 8);
  }
  assert.equal(h.body.classList.contains('chat-compact'), true, 'slow 120Hz upward drag should still collapse smoothly');
  assert.equal(h.compactTransitions.length, 1);

  h.advanceTime(400);
  h.compactTransitions.length = 0;

  // Position at distFromBottom = 60px (within exit zone) in compact mode, then micro-wobble +2/-2/+2px -> must NOT toggle
  // In compact mode, clientHeight = 616, maxScroll = 2384, so top = 2324 -> distFromBottom = 60
  h.ctx.DeckChat.setCompact(false, { force: true, immediate: true });
  h.scrollEl.scrollTop = 2324;
  h.stepScroll(2324, 8);
  h.ctx.DeckChat.setCompact(true, { force: true, immediate: true });
  h.advanceTime(400);
  h.compactTransitions.length = 0;

  h.stepScroll(2326, 8); // +2px down (< 6px threshold)
  h.stepScroll(2324, 8); // -2px up
  h.stepScroll(2326, 8); // +2px down
  assert.equal(h.body.classList.contains('chat-compact'), true, 'tiny 2px micro-wobble should not toggle');

  // Deliberate slow 2px/frame downward drag (6px+ total) expands cleanly
  h.stepScroll(2328, 8);
  h.stepScroll(2330, 8);
  h.stepScroll(2332, 8);
  assert.equal(h.body.classList.contains('chat-compact'), false, 'deliberate slow downward drag should expand');
  assert.equal(h.compactTransitions.length, 1);
});

test('short chats with insufficient scrollable overflow never collapse', () => {
  // maxScroll = 760 - 520 = 240 (< minOverflow ~334)
  const h = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 760 });

  for (let top = 230; top >= 0; top -= 10) {
    h.stepScroll(top, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), false);
  assert.equal(h.compactTransitions.length, 0);
});

test('scrollToBottom expands smoothly and pins bottom after expand unless cancelled by touch', () => {
  const h = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 3000 });

  // Enter compact mode up in history
  h.ctx.DeckChat.setCompact(true, { force: true });
  h.scrollEl.scrollTop = 1000;
  h.advanceTime(400);

  // Smooth jump to bottom from compact mode
  let scrollToCalls = 0;
  h.scrollEl.scrollTo = ({ top }) => {
    scrollToCalls++;
    const max = Math.max(0, h.scrollEl.scrollHeight - h.scrollEl.clientHeight);
    h.scrollEl.scrollTop = Math.max(0, Math.min(max, top));
  };
  h.ctx.DeckChat.scrollToBottom(true);
  assert.equal(h.body.classList.contains('chat-compact'), false);
  assert.equal(scrollToCalls, 1);

  // Simulate post-expand timer firing -> pins cleanly to true expanded bottom
  h.advanceTime(260);
  assert.equal(scrollToCalls, 2);
  assert.equal(h.scrollEl.scrollTop, 3000 - 520);

  // Now verify user touch cancels the delayed pin
  h.ctx.DeckChat.setCompact(true, { force: true });
  h.scrollEl.scrollTop = 1000;
  h.advanceTime(400);
  scrollToCalls = 0;
  h.ctx.DeckChat.scrollToBottom(true);
  assert.equal(scrollToCalls, 1);
  h.scrollEl.dispatch('touchstart');
  h.advanceTime(260);
  assert.equal(scrollToCalls, 1, 'touchstart must cancel delayed bottom pin');
});

test('onComposerBlur restores expanded header at bottom and in short chats, but preserves compact in history', () => {
  // Short chat case
  const shortH = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 540 });
  shortH.ctx.DeckChat.setCompact(true, { force: true });
  assert.equal(shortH.body.classList.contains('chat-compact'), true);
  shortH.ctx.DeckChat.onComposerBlur();
  assert.equal(shortH.body.classList.contains('chat-compact'), false, 'short chat should restore header on blur');

  // Long chat scrolled up in history -> stays compact on blur
  const longH = setupRenderHarness({ expandedClientHeight: 520, chromeDelta: 96, scrollHeight: 3000 });
  longH.ctx.DeckChat.setCompact(true, { force: true });
  longH.scrollEl.scrollTop = 1000;
  longH.ctx.DeckChat.onComposerBlur();
  assert.equal(longH.body.classList.contains('chat-compact'), true, 'history position should remain compact on blur');

  // Long chat at bottom while keyboard-open -> stays untouched until keyboard closes
  longH.scrollEl.scrollTop = 3000 - 616;
  longH.body.classList.add('keyboard-open');
  longH.ctx.DeckChat.onComposerBlur();
  assert.equal(longH.body.classList.contains('chat-compact'), true);
  longH.body.classList.remove('keyboard-open');
  longH.ctx.DeckChat.onComposerBlur();
  assert.equal(longH.body.classList.contains('chat-compact'), false, 'at bottom after keyboard closes should restore header');
});

test('mid-animation gradual clientHeight changes during 220ms CSS transition never cause jitter or reversal', () => {
  const h = setupRenderHarness({
    expandedClientHeight: 520,
    chromeDelta: 96,
    headerHeight: 50,
    stripHeight: 34,
    scrollHeight: 3000
  });

  // Scroll UP to enter compact
  for (let top = 2470; top >= 2000; top -= 15) {
    h.stepScroll(top, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), true);
  h.advanceTime(400);
  h.compactTransitions.length = 0;

  // Scroll DOWN into exit zone (compact clientHeight = 616, maxScroll = 2384)
  // Trigger expand around top = 2320 (distFromBottom = 64 <= 72)
  h.stepScroll(2280, 16);
  h.stepScroll(2320, 16);
  assert.equal(h.body.classList.contains('chat-compact'), false, 'should start expanding');
  assert.equal(h.compactTransitions.length, 1);

  // Now simulate 14 animation frames (224ms) where clientHeight interpolates smoothly 616 -> 520
  // while user keeps scrolling down slowly (even with slight noise)
  for (let frame = 1; frame <= 14; frame++) {
    const progress = frame / 14;
    h.setClientHeightDirect(Math.round(616 - 96 * progress));
    h.stepScroll(2320 + frame * 6, 16);
  }
  // Continue scrolling for another 200ms after animation settles
  for (let frame = 1; frame <= 12; frame++) {
    h.stepScroll(2404 + frame * 6, 16);
  }
  assert.equal(h.body.classList.contains('chat-compact'), false);
  assert.equal(h.compactTransitions.length, 1, 'zero reversal during or after gradual 220ms transition');
});

test('chat.css smoothly transitions #header and #session-strip without display:none snap or tab font-size jump', () => {
  const css = fs.readFileSync(path.join(DECK_ROOT, 'app/src/main/assets/chat/chat.css'), 'utf8');
  const compactSection = css.slice(
    css.indexOf('/* Smooth compact header'),
    css.indexOf('.chat-search-nav')
  );
  assert.ok(compactSection.length > 200, 'compact header CSS block should exist');

  // Must NOT snap #header or #session-strip via display:none
  assert.doesNotMatch(compactSection, /chat-compact[^}]*#header[^}]*\{[^}]*display\s*:\s*none/s);
  assert.doesNotMatch(compactSection, /chat-compact[^}]*#session-strip[^}]*\{[^}]*display\s*:\s*none/s);

  // Must NOT change font-size on .view-tabs button in compact mode (causes horizontal tab jitter)
  const tabRule = compactSection.match(/\.view-tabs\s+button\s*\{[^}]*\}/g) || [];
  assert.ok(tabRule.length >= 2, 'expected transition and compact rules for .view-tabs button');
  for (const r of tabRule) {
    assert.doesNotMatch(r, /font-size\s*:/, 'view-tabs button should keep constant font-size across compact transitions');
  }

  // Must slide smoothly using margin-top and measured CSS variables
  assert.match(compactSection, /margin-top:\s*calc\(var\(--c2-header-h/);
  assert.match(compactSection, /margin-top:\s*calc\(var\(--c2-strip-h/);

  // Compact transition selectors must carry .chat-v2.view-chat.chat-compact so visibility delay wins over expanded transition
  assert.match(compactSection, /body\.chat-v2\.view-chat\.chat-compact:not\(\.keyboard-open\):not\(\.focus-mode\):not\(\.chat-compact-instant\)\s+#header/);
  assert.match(compactSection, /body\.chat-v2\.view-chat\.chat-compact:not\(\.keyboard-open\):not\(\.focus-mode\):not\(\.chat-compact-instant\)\s+#session-strip/);
});
