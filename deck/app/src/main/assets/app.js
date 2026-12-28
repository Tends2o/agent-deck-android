'use strict';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const t = (key, vars) => (window.DeckI18n ? DeckI18n.t(key, vars) : key);
const currentLocale = () => (window.DeckI18n ? DeckI18n.getLocale() : 'en-US');

const A = {
  antigravity: { name: 'Antigravity', short: 'AG', alias: 'ag', index: '01', vendor: 'Google',        tagline: 'Google Antigravity CLI',     color: '#3B82F6' },
  claude:      { name: 'Claude Code', short: 'CC', alias: 'cc', index: '02', vendor: 'Anthropic',     tagline: 'Anthropic Claude Code',      color: '#FB923C' },
  codex:       { name: 'Codex',       short: 'CX', alias: 'cx', index: '03', vendor: 'OpenAI',        tagline: 'OpenAI Codex CLI',           color: '#14B8A6' },
  grok:        { name: 'Grok',        short: 'GK', alias: 'gk', index: '04', vendor: 'xAI',           tagline: 'xAI Grok Build TUI',         color: '#F43F5E' },
  opencode:    { name: 'OpenCode',    short: 'OC', alias: 'oc', index: '05', vendor: 'OpenCode',      tagline: 'OpenCode Coding Harness',    color: '#A78BFA', usage: false },
  hermes:      { name: 'Hermes',      short: 'HM', alias: 'hm', index: '06', vendor: 'Nous Research', tagline: 'Nous Research Hermes Agent', color: '#F59E0B', usage: false },
  local:       { name: 'Local',       short: 'LO', alias: 'lo', index: '08', vendor: 'On this phone', tagline: 'Models on this phone',       color: '#38BDF8', usage: false },
  shell:       { name: 'Terminal',    short: 'SH', alias: 'sh', index: '07', vendor: 'Linux',         tagline: 'Linux Terminal (bash)',      color: '#A3E635', usage: false }
};

const DEFAULT_HOME = '/data/data/' + (window.DECK_APP_ID || 'app.agdeck') + '/files/home';
let homeDir = DEFAULT_HOME;
let serverSettings = null;

let cfg = {
  url: location.hostname === '127.0.0.1' || location.hostname === 'localhost'
    ? location.origin
    : (window.DECK_DEFAULT_URL || 'http://127.0.0.1:8805'),
  token: ''
};
try {
  cfg = {
    ...cfg,
    ...JSON.parse(localStorage.getItem('deck-config') || '{}'),
    ...(window.Android ? JSON.parse(Android.config()) : {})
  };
} catch {}
if (location.hash.startsWith('#token=')) {
  cfg.token = decodeURIComponent(location.hash.slice(7));
  history.replaceState(null, '', location.pathname + location.search);
  localStorage.setItem('deck-config', JSON.stringify(cfg));
}
cfg.url = cfg.url.replace(/\/$/, '');

const perfHud = (function initPerfHud() {
  let enabled = false;
  try {
    enabled = new URLSearchParams(location.search).get('perf') === '1' || localStorage.getItem('deck-perf') === '1';
  } catch {}
  if (!enabled) {
    return { enabled: false, countWsIn() {}, recordRender() {}, observe() {}, resetMutations() {}, snapshot() { return null; } };
  }
  const el = document.createElement('div');
  el.id = 'deck-perf-overlay';
  el.setAttribute('aria-hidden', 'true');
  document.body.appendChild(el);

  let fps = 0, frames = 0, fpsWindowStart = performance.now();
  let wsCount = 0, wsPerSec = 0, wsWindowStart = performance.now();
  let lastRenderMs = 0, totalMutations = 0, lastRenderMutations = 0;
  let lastSentAt = 0, lastDrawAt = 0;
  let observedEl = null;
  const mutObs = typeof MutationObserver === 'function'
    ? new MutationObserver(list => {
        totalMutations += list.length;
        lastRenderMutations += list.length;
      })
    : null;

  function activeChatHost() {
    const c2 = document.getElementById('chat2');
    if (c2 && !c2.hidden) return c2;
    return document.getElementById('chat-messages');
  }

  function observe(target) {
    const host = target || activeChatHost();
    if (!mutObs || !host || host === observedEl) return;
    mutObs.disconnect();
    observedEl = host;
    mutObs.observe(host, { childList: true, subtree: true, characterData: true });
  }

  function getDomNodes() {
    const host = activeChatHost();
    return host ? host.querySelectorAll('*').length : 0;
  }

  function paint(now) {
    if (!observedEl || !observedEl.isConnected) observe();
    const domNodes = getDomNodes();
    el.textContent = `FPS ${fps} · DOM ${domNodes} · ${lastRenderMs.toFixed(1)}ms · WS ${wsPerSec}/s · Mut ${lastRenderMutations}`;
    if (now - lastSentAt >= 2000 && typeof wsReady !== 'undefined' && wsReady && ws?.readyState === 1) {
      lastSentAt = now;
      try {
        ws.send(JSON.stringify({ type: 'perf', fps, domNodes, renderMs: lastRenderMs, wsPerSec, mutations: lastRenderMutations }));
      } catch {}
    }
  }

  function tick(now) {
    frames += 1;
    if (now - fpsWindowStart >= 1000) {
      fps = Math.round((frames * 1000) / (now - fpsWindowStart));
      frames = 0;
      fpsWindowStart = now;
    }
    if (now - wsWindowStart >= 1000) {
      wsPerSec = Math.round((wsCount * 1000) / (now - wsWindowStart));
      wsCount = 0;
      wsWindowStart = now;
    }
    if (now - lastDrawAt >= 500) {
      lastDrawAt = now;
      paint(now);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  return {
    enabled: true,
    countWsIn() { wsCount += 1; },
    recordRender(ms) {
      lastRenderMs = Number(ms) || 0;
      queueMicrotask(() => {
        paint(performance.now());
        lastRenderMutations = 0;
      });
    },
    observe,
    resetMutations() {
      totalMutations = 0;
      lastRenderMutations = 0;
      paint(performance.now());
    },
    snapshot() {
      return { fps, domNodes: getDomNodes(), renderMs: lastRenderMs, wsPerSec, totalMutations, lastRenderMutations };
    }
  };
})();
window.__deckPerf = perfHud;

let sessions = [], config = null, current = null, view = 'terminal', filter = 'all', list = 'active';
let online = false, ws = null, wsReady = false, retryTimer = null, browsePath = null;
let chatData = null, chatOlder = [], chatBefore = null, chatSignature = '';
let projects = [], fontSize = Number(localStorage.getItem('deck-font') || (innerWidth < 700 ? 11.5 : 13));
let blobURLs = new Map(), chatBlobURLs = new Map(), transientBlobURLs = [], polling = false, filesBusy = false;
const CLIENT_ASSET_VERSION = document.querySelector('meta[name="deck-asset"]')?.content || '';
const NATIVE_STT = 'claude-code', PHONE_STT = 'phone';
let reloadScheduled = false;
let lastSessionsRefreshAt = 0;

function loadViewBySession() {
  try {
    const raw = JSON.parse(localStorage.getItem('deck-view-by-session') || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

const VALID_CHAT_FONT_SIZES = [14, 15, 16, 17];
const VALID_ENTER_SEND = new Set(['off', 'hardware', 'always']);
const rawEnterSend = localStorage.getItem('deck-enter-send') || 'hardware';
const uiPrefs = {
  theme: localStorage.getItem('deck-theme') || 'dark',
  quickStart: localStorage.getItem('deck-quickstart') !== '0',
  gestures: localStorage.getItem('deck-gestures') !== '0',
  popups: localStorage.getItem('deck-popups') !== '0',
  extraKeys: localStorage.getItem('deck-extra-keys') === '1',
  chatSteps: localStorage.getItem('deck-chat-steps') === '1',
  chatV2: localStorage.getItem('deck-chat-v2') !== '0',
  chatFontSize: VALID_CHAT_FONT_SIZES.includes(Number(localStorage.getItem('deck-chat-font-size'))) ? Number(localStorage.getItem('deck-chat-font-size')) : 15,
  enterSend: VALID_ENTER_SEND.has(rawEnterSend) ? rawEnterSend : 'hardware',
  viewBySession: loadViewBySession()
};
function setMotion(next) {
  DeckMotion.configure(next);
  localStorage.setItem('deck-motion', JSON.stringify(DeckMotion.prefs));
}
try { DeckMotion.configure(JSON.parse(localStorage.getItem('deck-motion') || '{}') || {}); } catch {}

const storedPrefs = new Map();
function store(key, value) {
  if (storedPrefs.get(key) === value) return;
  storedPrefs.set(key, value);
  localStorage.setItem(key, value);
}
function saveUiPrefs() {
  const flag = v => (v ? '1' : '0');
  store('deck-theme', uiPrefs.theme);
  store('deck-quickstart', flag(uiPrefs.quickStart));
  store('deck-gestures', flag(uiPrefs.gestures));
  store('deck-popups', flag(uiPrefs.popups));
  store('deck-extra-keys', flag(uiPrefs.extraKeys));
  store('deck-chat-steps', flag(uiPrefs.chatSteps));
  store('deck-chat-v2', flag(uiPrefs.chatV2));
  store('deck-chat-font-size', String(uiPrefs.chatFontSize || 15));
  store('deck-enter-send', uiPrefs.enterSend || 'hardware');
  uiPrefs.viewBySession = Object.fromEntries(Object.entries(uiPrefs.viewBySession || {}).slice(-60));
  store('deck-view-by-session', JSON.stringify(uiPrefs.viewBySession));
}
function syncChatV2Mode() {
  document.body.classList.toggle('chat-v2', !!uiPrefs.chatV2);
  const c2 = $('#chat2');
  if (c2) c2.style.setProperty('--c-size', (uiPrefs.chatFontSize || 15) + 'px');
  if (!uiPrefs.chatV2) document.body.classList.remove('chat-compact');
  window.DeckChat?.onPrefsChanged?.();
  perfHud.observe();
}

const TERM_THEMES = {
  dark: {
    background: '#070709', foreground: '#F4F3EE', cursor: '#14B8A6', selectionBackground: '#3B82F644',
    black: '#09090B', red: '#F43F5E', green: '#14B8A6', yellow: '#F59E0B', blue: '#3B82F6', magenta: '#A78BFA', cyan: '#22D3EE', white: '#F4F3EE',
    brightBlack: '#6B6B78', brightRed: '#FB7185', brightGreen: '#2DD4BF', brightYellow: '#FBBF24', brightBlue: '#60A5FA', brightMagenta: '#C4B5FD', brightCyan: '#67E8F9', brightWhite: '#FFFFFF'
  },
  amoled: {
    background: '#000000', foreground: '#F6F6F4', cursor: '#14B8A6', selectionBackground: '#3B82F655',
    black: '#000000', red: '#F43F5E', green: '#14B8A6', yellow: '#F59E0B', blue: '#3B82F6', magenta: '#A78BFA', cyan: '#22D3EE', white: '#F6F6F4',
    brightBlack: '#71717A', brightRed: '#FB7185', brightGreen: '#2DD4BF', brightYellow: '#FBBF24', brightBlue: '#60A5FA', brightMagenta: '#C4B5FD', brightCyan: '#67E8F9', brightWhite: '#FFFFFF'
  },
  light: {
    background: '#FAF9F6', foreground: '#141418', cursor: '#0D9488', selectionBackground: '#2563EB33',
    black: '#18181B', red: '#DC2626', green: '#0F766E', yellow: '#B45309', blue: '#1D4ED8', magenta: '#7C3AED', cyan: '#0E7490', white: '#3F3F46',
    brightBlack: '#52525B', brightRed: '#E11D48', brightGreen: '#0D9488', brightYellow: '#D97706', brightBlue: '#2563EB', brightMagenta: '#6D28D9', brightCyan: '#0891B2', brightWhite: '#09090B'
  }
};

const term = new Terminal({
  fontFamily: '"JetBrains Mono", "Roboto Mono", "DejaVu Sans Mono", ui-monospace, monospace',
  fontSize,
  scrollback: 50000,
  convertEol: false,
  cursorBlink: true,
  allowProposedApi: false,
  theme: TERM_THEMES[uiPrefs.theme] || TERM_THEMES.dark,
  overviewRulerWidth: 0
});

const fit = new FitAddon.FitAddon();
const search = new SearchAddon.SearchAddon();
term.loadAddon(fit);
term.loadAddon(search);
term.loadAddon(new WebLinksAddon.WebLinksAddon((e, url) => { e.preventDefault(); openURL(url); }));
term.open($('#terminal'));

const TERM_REPLY_RE = /\x1b\]1[012];[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[?>=][\d;]*c|\x1bP>\|[^\x1b]*\x1b\\|\x1b\[\?\d+;\d+\$y|\x1b\[\d+;\d+R|\x1b\[[IO]/g;
term.onData(data => {
  const clean = data.replace(TERM_REPLY_RE, '');
  if (clean && current && ws?.readyState === 1) {
    if (termStyle === 'smart' && !dt.alt && !dt.follow) dt.jumpLive();
    ws.send(JSON.stringify({ type: 'input', data: clean }));
  }
});

let termStyle = localStorage.getItem('deck-term-mode') || 'smart', jumpState = '', pendingSoftSnapshot = null;
function applySoftSnapshot(snapData) {
  if (typeof snapData !== 'string') return;
  if (termStyle === 'smart') {
    if (dt.paused || dt.touching) {
      pendingSoftSnapshot = snapData;
      return;
    }
    pendingSoftSnapshot = null;
    const saved = dt.beginAtomic();
    term.reset();
    term.write(snapData, () => dt.endAtomic(saved));
    return;
  }
  pendingSoftSnapshot = null;
  const buf = term.buffer.active;
  const atBottom = buf.viewportY >= buf.baseY - 1;
  const prevY = buf.viewportY;
  term.reset();
  term.write(snapData, () => {
    if (atBottom) term.scrollToBottom();
    else term.scrollToLine(Math.min(prevY, term.buffer.active.baseY));
  });
}
function flushSoftSnapshot() {
  if (pendingSoftSnapshot !== null && !dt.paused && !dt.touching) {
    const data = pendingSoftSnapshot;
    pendingSoftSnapshot = null;
    applySoftSnapshot(data);
  }
}

const dt = new DeckTerm(term, $('#dterm'), {
  send: data => { if (current && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'input', data })); },
  openURL: url => openURL(url),
  onTap: () => { term.focus(); },
  onIdleReady: () => flushSoftSnapshot(),
  agent: () => current?.agent,
  onLayout: () => requestAnimationFrame(syncTerminal),
  onState: st => {
    const show = st.alt ? st.mouse && st.wheelUp > 0 : !st.follow;
    const label = !st.alt && st.behind > 0 ? t('jump_live_behind', { count: st.behind }) : t('jump_live');
    const key = show + label;
    if (key === jumpState) return;
    jumpState = key;
    $('#terminal-view').classList.toggle('following', !show);
    $('#terminal-bottom').textContent = label;
  }
});

/** Im eigenen Terminal liegt xterm unsichtbar darunter und liest nur mit – zeichnen muss es dann nicht. */
function pauseClassic(on) {
  const rs = term._core?._renderService;
  if (typeof rs?._handleIntersectionChange !== 'function') return;
  if (on) { rs._observerDisposable?.dispose?.(); rs._handleIntersectionChange({ isIntersecting: false, intersectionRatio: 0 }); }
  else { rs._handleIntersectionChange({ isIntersecting: true, intersectionRatio: 1 }); term.refresh(0, term.rows - 1); }
}

function applyTermStyle() {
  const smart = termStyle === 'smart';
  pauseClassic(smart);
  $('#dterm').hidden = !smart;
  $('#terminal').classList.toggle('engine', smart);
  $('#terminal-view').classList.toggle('smart', smart);
  $('#terminal-view').classList.remove('following');
  jumpState = '';
  if ($('#term-type')) $('#term-type').hidden = !smart;
  if ($('#term-style')) {
    $('#term-style').textContent = smart ? '◧' : '▦';
    $('#term-style').classList.toggle('on', smart);
  }
  term.options.cursorBlink = !smart;
  if (!smart) dt.setComposition('');
  dt.setActive(smart && view === 'terminal');
}

let lastSentSize = '', remoteResizeTimer = 0;
function sendResize(cols, rows, immediate = false) {
  if (!current || ws?.readyState !== 1 || view !== 'terminal') return;
  const key = cols + 'x' + rows;
  if (key === lastSentSize) return;
  clearTimeout(remoteResizeTimer);
  const fire = () => {
    remoteResizeTimer = 0;
    if (!current || ws?.readyState !== 1 || view !== 'terminal') return;
    const sizeKey = term.cols + 'x' + term.rows;
    if (sizeKey === lastSentSize) return;
    lastSentSize = sizeKey;
    ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  };
  if (immediate) fire();
  else remoteResizeTimer = setTimeout(fire, 80);
}

function terminalSize() {
  try {
    if (!$('#workspace').hidden && view === 'terminal') {
      if (termStyle === 'smart') {
        const size = dt.layout();
        if (size && (size.cols !== term.cols || size.rows !== term.rows)) term.resize(size.cols, size.rows);
        dt.refresh();
      } else {
        const buf = term.buffer.active;
        const atBottom = buf.viewportY >= buf.baseY - 1;
        fit.fit();
        if (atBottom) term.scrollToBottom();
      }
    }
  } catch {}
  return { cols: term.cols, rows: term.rows };
}

function syncTerminal(immediate = true) {
  const size = terminalSize();
  sendResize(size.cols, size.rows, immediate);
}
term.onResize(size => sendResize(size.cols, size.rows, false));

let viewportFullHeight = 0, lastViewportWidth = 0, lastAppHeight = 0, lastKeyboardOpen = null, layoutFrame = 0;
function resizeViewport() {
  const width = Math.round(window.visualViewport?.width || window.innerWidth);
  const height = Math.round(window.visualViewport?.height || window.innerHeight);
  if (Math.abs(width - lastViewportWidth) > 40) {
    lastViewportWidth = width;
    viewportFullHeight = height;
    if (wsReady) syncPresence();
  } else {
    viewportFullHeight = Math.max(viewportFullHeight, height);
  }
  const heightChanged = height !== lastAppHeight;
  if (heightChanged) {
    lastAppHeight = height;
    document.documentElement.style.setProperty('--app-height', height + 'px');
  }
  const kbOpen = height < viewportFullHeight - 120;
  const kbChanged = kbOpen !== lastKeyboardOpen;
  if (kbChanged) {
    lastKeyboardOpen = kbOpen;
    document.body.classList.toggle('keyboard-open', kbOpen);
  }
  if ((heightChanged || kbChanged) && !$('#workspace').hidden && view === 'terminal') {
    if (termStyle === 'smart') dt.onViewportResize();
    if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; terminalSize(); });
  }
}
window.visualViewport?.addEventListener('resize', resizeViewport);
window.addEventListener('resize', resizeViewport);
document.addEventListener('focusin', resizeViewport);
document.addEventListener('focusout', () => requestAnimationFrame(resizeViewport));
resizeViewport();

const termObserver = new ResizeObserver(() => {
  if ($('#workspace').hidden || view !== 'terminal') return;
  if (termStyle === 'smart') dt.onViewportResize();
  if (layoutFrame) return;
  layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; terminalSize(); });
});
termObserver.observe($('#terminal'));
termObserver.observe($('#dterm'));

function shortPath(p) {
  const s = String(p || '');
  if (s.startsWith(homeDir + '/projects/')) return s.slice(homeDir.length + 10);
  if (s === homeDir) return '~';
  if (s.startsWith(homeDir + '/')) return '~/' + s.slice(homeDir.length + 1);
  return s;
}

/** opts: Funktion (Antippen) oder { action, onAction, detail, sticky }. */
function toast(msg, opts = null) {
  const el = $('#toast'), o = typeof opts === 'function' ? { onTap: opts } : (opts || {});
  const hide = () => { clearTimeout(toast.timer); el.classList.remove('visible', 'is-live'); el.onclick = null; };
  const part = (tag, cls, text, onclick) => {
    const n = document.createElement(tag);
    n.className = cls;
    n.textContent = text;
    if (onclick) { n.type = 'button'; n.onclick = ev => { ev.stopPropagation(); hide(); onclick(); }; }
    return n;
  };
  el.replaceChildren(part('span', 'toast-msg', String(msg ?? '')));
  if (o.detail) el.append(part('span', 'toast-detail', o.detail));
  if (o.action) el.append(part('button', 'toast-btn', o.action, () => o.onAction?.()));
  if (o.sticky) { const x = part('button', 'toast-x', '×', () => o.onDismiss?.()); x.setAttribute('aria-label', t('popup_close')); el.append(x); }
  el.onclick = o.onTap ? () => { hide(); o.onTap(); } : null;
  el.classList.toggle('is-live', !!(o.onTap || o.action || o.sticky));
  el.classList.add('visible');
  clearTimeout(toast.timer);
  if (!o.sticky) toast.timer = setTimeout(hide, o.onTap || o.action ? 8000 : 3600);
}
DeckNav.toast($('#toast'), () => { clearTimeout(toast.timer); $('#toast').classList.remove('visible', 'is-live'); });
function error(e) { toast(e.message || String(e)); }

async function api(p, options = {}) {
  if (!cfg.token) throw new Error(t('toast_token_missing'));
  const r = await fetch(cfg.url + '/api' + p, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + cfg.token,
      ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    },
    signal: options.signal || AbortSignal.timeout(20000)
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    let payload = null;
    try { payload = await r.json(); msg = payload.error || msg; } catch {}
    const err = new Error(msg);
    err.status = r.status;
    err.data = payload;
    throw err;
  }
  return r;
}
async function data(p, options) { return (await api(p, options)).json(); }
const post = (p, b = {}) => data(p, { method: 'POST', body: JSON.stringify(b) });
const sid = () => '/sessions/' + current.id;

function connection(ok, label) {
  online = ok;
  $('#connection').className = 'connection ' + (ok ? 'online' : 'offline');
  $('#connection span').textContent = label || (ok ? t('local_active') : t('offline'));
  document.body.classList.toggle('offline', !ok);
  $('#offline-notice').hidden = ok;
}

function agentIcon(agent, cls = '') {
  const a = A[agent];
  if (!a) return '<span>?</span>';
  const iconId = a.iconAgent || agent;
  return `<img class="agent-icon${cls ? ' ' + cls : ''}" src="icons/${iconId}.svg" alt="${esc(a.name)}" draggable="false">`;
}

function avatar(agent, extra = '') {
  const a = A[agent] || { short: '?', color: '#14B8A6' };
  return `<span class="avatar ${extra}" style="--a:${a.color}">${agentIcon(agent)}</span>`;
}

// --- Blatt ---------------------------------------------------------------------------------------------
// Auf dem Telefon kommt jedes Fenster von unten, folgt dem Finger und lässt sich jederzeit wegwischen oder
// wieder einfangen. Auf breiten Schirmen bleibt es ein Fenster in der Mitte.
const sheet = (() => {
  const M = window.DeckMotion;
  const dlg = $('#modal'), body = $('#modal-body'), head = dlg.querySelector('.modal-head');
  const narrow = () => window.innerWidth <= 700;
  let height = 0, start = 0, closing = false;
  const y = M.spring({ preset: 'settle', onUpdate: v => {
    dlg.style.transform = v > 0.3 ? `translate3d(0, ${v.toFixed(1)}px, 0)` : v < -0.3 ? `translate3d(0, ${v.toFixed(1)}px, 0)` : '';
    dlg.style.setProperty('--sheet', M.clamp(1 - v / (height || 1), 0, 1).toFixed(3));
  } });
  const leave = () => { dlg.removeAttribute('open'); dlg.classList.remove('leaving'); dlg.style.transform = ''; closing = false; };
  function open() {
    if (dlg.open && !closing) return;
    const from = closing ? y.x : null;                 // mitten im Gehen wieder gebraucht: dort weitermachen
    if (closing) { y.stop(); leave(); }
    dlg.showModal();
    body.scrollTop = 0;
    if (!narrow()) { y.set(0); return; }
    height = dlg.offsetHeight || 400;
    y.set(from ?? height);
    y.to(0, { onRest: null });
  }
  function close(velocity) {
    if (!dlg.open || closing) return;
    if (!narrow()) { dlg.close(); return; }
    height = dlg.offsetHeight || height;
    const kind = dlg.className, at = y.x;
    dlg.close();
    // Ab hier ist die App wieder bedienbar (Fokus, Tippen); das Blatt gleitet nur noch hinaus.
    closing = true;
    dlg.className = kind;
    dlg.classList.add('leaving');
    dlg.setAttribute('open', '');
    y.set(at);
    y.to(height + 12, { velocity, onRest: () => { leave(); dlg.className = ''; } });
  }
  const drag = {
    axis: 'y', slop: 8, ratio: 1.2, isMoving: () => y.moving,
    canStart: e => narrow() && !closing && !e.target.closest('input,textarea,select,[data-no-drag]'),
    onStart: () => { height = dlg.offsetHeight; start = y.grab(); },
    onMove: ({ dy }) => { const at = start + dy; y.set(at < 0 ? -M.rubber(-at, 60) : at); },
    onEnd: ({ vy, cancelled }) => {
      if (!cancelled && (M.project(y.x, vy) > height * 0.4 || vy > 900)) { M.haptic('click'); close(vy); }
      else y.to(0, { velocity: vy, onRest: null });
    }
  };
  M.pan(head, drag);
  M.pan(body, { ...drag, shouldWin: ({ dy, target }) => {
    if (dy <= 0) return false;                                   // nach oben wird gescrollt
    for (let el = target; el && el !== dlg; el = el.parentElement) if (el.scrollTop > 0) return false;
    return !window.getSelection?.()?.toString();
  } });
  dlg.addEventListener('cancel', e => { if (narrow()) { e.preventDefault(); close(); } });
  dlg.addEventListener('close', () => {
    if (closing) return;                                 // das Ereignis kommt verspätet, das Blatt gleitet schon
    dlg.style.transform = '';
    dlg.className = '';
    syncNativeBrowserLayout();
  });
  return { open, close, get isOpen() { return dlg.open && !closing; } };
})();

function modal(title, html, { kind = '' } = {}) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  sheet.open();
  $('#modal').className = kind;
  syncNativeBrowserLayout();
}
function closeModal() {
  sheet.close();
  syncNativeBrowserLayout();
}
$('#modal-close').onclick = closeModal;
$('#modal').addEventListener('click', e => {
  if (e.target === $('#modal')) {
    const b = e.target.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) closeModal();
  }
});

async function pasteText(text, enter = false) {
  if (!current || !text) return;
  try {
    await post(sid() + '/paste', { text, enter });
    DeckMotion.haptic('click');
  } catch (e) { error(e); }
}

async function sendKey(k) {
  if (!current) return;
  if (ws?.readyState === 1) {
    ws.send(JSON.stringify({ type: 'key', key: k }));
    return;
  }
  try { await post(sid() + '/key', { key: k }); } catch (e) { error(e); }
}

function applyTheme(mode = uiPrefs.theme) {
  if (!['dark', 'amoled', 'light'].includes(mode)) mode = 'dark';
  uiPrefs.theme = mode;
  saveUiPrefs();
  if (mode === 'dark') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = mode === 'light' ? '#F6F6F3' : mode === 'amoled' ? '#000000' : '#08080A';
  term.options.theme = TERM_THEMES[mode] || TERM_THEMES.dark;
  dt.setTheme(mode);
  if (window.Android && Android.setTheme) {
    try { Android.setTheme(mode); } catch {}
  }
}

let focusMode = false;
function updateFocusPill() {
  const pill = $('#focus-exit');
  if (!pill) return;
  pill.hidden = !focusMode;
  if (current) {
    const st = sessionLiveState(current);
    const dot = pill.querySelector('.focus-dot');
    if (dot) dot.className = 'focus-dot ' + st;
    const lbl = $('#focus-label');
    if (lbl) lbl.textContent = (A[current.agent]?.short || 'DECK') + ' · ' + statusLabel(st);
  }
}
function setFocusMode(on) {
  focusMode = !!on && !!current;
  document.body.classList.toggle('focus-mode', focusMode);
  $('#term-focus')?.classList.toggle('on', focusMode);
  updateFocusPill();
  if (focusMode && view !== 'terminal') setView('terminal');
  syncNativeBrowserLayout();
  requestAnimationFrame(() => syncTerminal(true));
}
$('#term-focus').onclick = () => {
  DeckMotion.haptic('click');
  setFocusMode(!focusMode);
};
$('#focus-exit').onclick = () => {
  DeckMotion.haptic('click');
  setFocusMode(false);
};

// --- Befehlsleiste, Tastenfeld, Sprechleiste -------------------------------------------------------
// Diktieren: voice.js. Hier bleibt nur das Live-Gespräch mit Antigravity (Taste F6 im Programm selbst).
const VOICE_LIVE_WAIT_MS = 10000;
let serverVoiceState = null;     // { active, mode:'live'|'dictating', phase, startedAt, lines } aus der Sitzung
let liveAsked = 0;               // Zeitpunkt des Tippens, bis die Sitzung das Gespräch bestätigt
let liveGranted = false;         // wartet nur noch auf die Mikrofon-Berechtigung
let liveStopUntil = 0;
let liveTimer = 0;
let voiceClock = 0;

const monoNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
function isServerLiveVoice() { return !!(serverVoiceState?.active && serverVoiceState.mode === 'live'); }
function isLiveVoiceActive() { return isServerLiveVoice() && serverVoiceState.phase !== 'connecting'; }
function isLiveVoiceConnecting() { return !!liveAsked || (isServerLiveVoice() && serverVoiceState.phase === 'connecting'); }

function liveVoicePhaseLabel() {
  if (isLiveVoiceConnecting()) return t('live_voice_connecting');
  const key = { listening: 'live_voice_listening', speaking: 'live_voice_speaking', muted: 'live_voice_muted' }[serverVoiceState?.phase];
  return t(key || 'dock_rec_live');
}

function refreshLiveVoice() {
  syncDock();
  window.DeckChat?.interact?.render?.();
}

function endLiveWait() {
  clearTimeout(liveTimer);
  liveTimer = 0;
  liveAsked = 0;
  liveGranted = false;
}

function onServerVoiceState(sessionId, voice, voiceError = '') {
  if (!current || sessionId !== current.id) return;
  if (voiceError) {
    endLiveWait();
    serverVoiceState = null;
    toast(String(voiceError));
    refreshLiveVoice();
    return;
  }
  if (voice?.active && monoNow() < liveStopUntil) return;        // letztes Bild vor dem Beenden
  serverVoiceState = voice && voice.active ? voice : null;
  if (serverVoiceState?.mode === 'live') endLiveWait();
  refreshLiveVoice();
}

function startLiveKey() {
  liveGranted = true;
  sendKey('f6');
  refreshLiveVoice();
}

function triggerLiveVoice() {
  if (current?.agent === 'local') { openTalk(); return; }
  if (!current || current.agent !== 'antigravity') return;
  if (isLiveVoiceActive() || isLiveVoiceConnecting()) { stopVoiceSession(); return; }
  window.DeckVoice?.finish?.();
  DeckMotion.haptic('click');
  liveStopUntil = 0;
  liveAsked = Date.now();
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => { endLiveWait(); refreshLiveVoice(); }, VOICE_LIVE_WAIT_MS);
  // Erst die Berechtigung, dann die Taste: Antigravity öffnet das Mikrofon danach selbst.
  if (window.Android && typeof Android.micPermission === 'function') Android.micPermission();
  else startLiveKey();
  refreshLiveVoice();
}

function toggleLiveVoiceMute() {
  if (!current || current.agent !== 'antigravity' || !isLiveVoiceActive()) return;
  DeckMotion.haptic('click');
  sendKey('f6');
}

function stopVoiceSession() {
  if (!current) return;
  DeckMotion.haptic('click');
  const wasActive = isServerLiveVoice() || liveGranted;
  endLiveWait();
  liveStopUntil = monoNow() + 1800;
  serverVoiceState = null;
  window.DeckChatStore?.applyVoice?.(current.id, null);
  if (wasActive) sendKey('escape');
  refreshLiveVoice();
}

// --- Diktat: Ziele, die voice.js bedient ---
/** Ohne Argument: Ist ein eigener Cloud-Anbieter eingerichtet? Mit true: dessen Sprachkennung. */
function cloudDictation(wantLang = false) {
  const stt = serverSettings?.stt || config?.sttConfig;
  const cloud = !!(stt?.provider && stt.provider !== NATIVE_STT && stt.cloudReady) && typeof window.Android?.startRecording === 'function';
  if (!wantLang) return cloud;
  return stt?.language && stt.language !== 'auto' ? stt.language : '';
}

function voicePlace(run) {
  const composer = window.DeckChat?.composer;
  if (run.target === 'composer' && !$('#chat-composer').hidden && composer?.voicePlace && run.sessionId === current?.id) return composer.voicePlace();
  const bar = $('#action-bar');
  return bar && !bar.hidden ? { host: bar, source: $('#voice-done')?.offsetWidth ? $('#voice-done') : $('#btn-dict'), inset: 0 } : null;
}

let wordsScroll = null;
function showVoiceWords(text) {
  const box = $('#voice-words');
  if (!box || box.textContent === text) return;
  box.textContent = text;
  wordsScroll ||= DeckMotion.spring({ preset: 'soft', onUpdate: v => { $('#voice-text').scrollLeft = v; } });
  wordsScroll.to(Math.max(0, $('#voice-text').scrollWidth - $('#voice-text').clientWidth));
}

function onDictation(run) {
  if (!$('#voice-strip').hidden && !isLiveVoiceActive()) showVoiceWords(run.text || (run.phase === 'finishing' ? '' : t('dict_speak')));
  window.DeckChat?.composer?.syncState?.();
}

async function insertIntoSession(id, text) {
  if (!id || !text) return false;
  try { await post('/sessions/' + encodeURIComponent(id) + '/paste', { text, dictation: true }); DeckMotion.haptic('confirm'); return true; }
  catch (err) { if (err?.status !== 409) error(err); return false; }
}

function syncDock() {
  const bar = $('#action-bar');
  if (!bar) return;
  const unsupportedChat = !!(view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isUnsupportedForCurrent?.());
  const showDock = !!current && (view === 'terminal' || view === 'chat') && !unsupportedChat;
  bar.hidden = !showDock;
  const useComposer = !!(view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.());
  bar.classList.toggle('mode-chat', view === 'chat' && !useComposer);
  bar.classList.toggle('mode-chat2', useComposer);
  if (!showDock) return;

  const st = sessionLiveState(current);
  const live = isLiveVoiceActive() || isLiveVoiceConnecting();
  const run = window.DeckVoice?.run;
  // Freihändig ersetzt die Leiste die Tasten; beim Halten bleibt die Taste unter dem Finger liegen.
  const dictHere = !!run && run.sessionId === current.id && !(run.target === 'composer' && useComposer);
  const pending = !run && !useComposer ? window.DeckVoice?.waitingFor?.(current.id) : null;
  const strip = live || (dictHere && !DeckVoice.holding) || !!pending;
  // Frage beantwortet: Der wartende Text darf jetzt von selbst in die Eingabe (abgeschickt wird er nie).
  if (pending && pending.state !== st) { pending.state = st; if (st !== 'input') DeckVoice.useWaiting(current.id); }

  bar.classList.toggle('is-working', st === 'working');
  bar.classList.toggle('is-input', st === 'input');
  const supportsLive = current.agent === 'antigravity' || current.agent === 'local';
  $('#btn-live').hidden = !supportsLive;
  $('#dock-live-sep').hidden = !supportsLive;

  $('#chat-composer').hidden = !useComposer || live;
  $('#dock-main').hidden = strip || useComposer;
  $('#dock-main').classList.toggle('is-holding', dictHere && !strip);
  $('#voice-strip').hidden = !strip;
  $('#voice-strip').classList.toggle('is-live', live);
  if (strip) {
    if (live) {
      const since = serverVoiceState?.startedAt || liveAsked || Date.now();
      const sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
      showVoiceWords(`${liveVoicePhaseLabel()}  ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
      if (!voiceClock) voiceClock = setInterval(syncDock, 1000);
    } else if (run) onDictation(run);
    else showVoiceWords(pending.text);
    $('#voice-done span').textContent = t(live ? 'dock_stop' : pending ? 'dict_insert' : 'dict_done');
    $('#voice-done').disabled = run?.phase === 'finishing' && !live;
    $('#voice-discard').hidden = live;
  }
  if (!live && voiceClock) { clearInterval(voiceClock); voiceClock = 0; }

  const open = !!uiPrefs.extraKeys && view === 'terminal' && !strip;
  $('#key-deck').hidden = !open;
  const navBtn = $('#btn-more-keys');
  navBtn.classList.toggle('open', open);
  navBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  $('#quick-input-bar').hidden = !(view === 'terminal' && st === 'input' && !open && !strip);
  window.DeckChat?.composer?.syncState?.();
}

function applyExtraKeys() {
  syncDock();
  if (!$('#workspace').hidden && view === 'terminal') requestAnimationFrame(() => syncTerminal(true));
}

// Nav-Button (✛): Antippen klappt Key-Deck auf/zu · Wischen sendet direkt Pfeiltasten
if ($('#btn-more-keys')) {
  const navBtn = $('#btn-more-keys');
  const hintEl = $('#nav-swipe-hint');
  let swipe = null, hintTimer = 0;
  const flashHint = sym => {
    if (!hintEl) return;
    hintEl.textContent = sym;
    hintEl.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hintEl.classList.remove('show'), 520);
  };
  navBtn.addEventListener('pointerdown', e => {
    e.preventDefault();
    swipe = { id: e.pointerId, x: e.clientX, y: e.clientY, fired: false, last: 0 };
    try { navBtn.setPointerCapture(e.pointerId); } catch {}
  });
  navBtn.addEventListener('pointermove', e => {
    if (!swipe || swipe.id !== e.pointerId || !current) return;
    // Erste Taste nach 18 px, dann alle 26 px eine weitere: Ziehen läuft durch Listen, ohne neu anzusetzen.
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y, now = performance.now();
    if (Math.max(Math.abs(dx), Math.abs(dy)) < (swipe.fired ? 26 : 18) || now - swipe.last < 45) return;
    const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
    DeckMotion.haptic(swipe.fired ? 'tick' : 'click');
    Object.assign(swipe, { fired: true, last: now, x: e.clientX, y: e.clientY });
    sendKey(dir);
    flashHint({ up: '↑', down: '↓', left: '←', right: '→' }[dir]);
  });
  const endSwipe = e => {
    if (!swipe || (e && swipe.id !== e.pointerId)) return;
    const wasFired = swipe.fired;
    swipe = null;
    if (!wasFired && e && e.type === 'pointerup') {
      DeckMotion.haptic('click');
      uiPrefs.extraKeys = !uiPrefs.extraKeys;
      saveUiPrefs();
      applyExtraKeys();
    }
  };
  navBtn.addEventListener('pointerup', endSwipe);
  navBtn.addEventListener('pointercancel', endSwipe);
  navBtn.addEventListener('click', e => {
    if (e.detail === 0) {
      uiPrefs.extraKeys = !uiPrefs.extraKeys;
      saveUiPrefs();
      applyExtraKeys();
    }
  });
}

if ($('#btn-deck-kbd')) {
  $('#btn-deck-kbd').onpointerdown = e => e.preventDefault();
  $('#btn-deck-kbd').onclick = () => {
    DeckMotion.haptic('click');
    term.focus();
  };
}

$$('[data-extra-key]').forEach(btn => {
  btn.onpointerdown = e => e.preventDefault();
  btn.onclick = () => {
    if (!current) return;
    DeckMotion.haptic('click');
    sendKey(btn.dataset.extraKey);
  };
});
$$('[data-extra-text]').forEach(btn => {
  btn.onpointerdown = e => e.preventDefault();
  btn.onclick = () => {
    if (!current) return;
    DeckMotion.haptic('click');
    const txt = btn.dataset.extraText;
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'input', data: txt }));
    else pasteText(txt, false);
  };
});

// Arrow keys (D-Pad + Quick-Input): instant response, focus preservation & press-and-hold repeat
$$('[data-arrow]').forEach(btn => {
  const dir = btn.dataset.arrow;
  let holdDelay = 0, holdRepeat = 0;
  const stopHold = () => {
    clearTimeout(holdDelay);
    clearInterval(holdRepeat);
    holdDelay = 0;
    holdRepeat = 0;
  };
  btn.addEventListener('pointerdown', e => {
    e.preventDefault();
    if (!current) return;
    stopHold();
    DeckMotion.haptic('click');
    sendKey(dir);
    holdDelay = setTimeout(() => {
      holdRepeat = setInterval(() => sendKey(dir), 75);
    }, 340);
  });
  btn.addEventListener('pointerup', stopHold);
  btn.addEventListener('pointercancel', stopHold);
  btn.addEventListener('pointerleave', stopHold);
  window.addEventListener('blur', stopHold);
  btn.addEventListener('click', e => {
    if (e.detail === 0 && current) sendKey(dir);
  });
});

$('#btn-esc').onpointerdown = e => e.preventDefault();
$('#btn-esc').onclick = () => {
  DeckMotion.haptic('click');
  sendKey('escape');
};

$('#btn-ctrl-c').onpointerdown = e => e.preventDefault();
$('#btn-ctrl-c').onclick = () => {
  DeckMotion.haptic('click');
  sendKey('ctrl-c');
};

window.DeckVoice?.bind?.($('#btn-dict'), () => (current ? { target: 'terminal', sessionId: current.id } : null));

$('#btn-live').onpointerdown = e => e.preventDefault();
$('#btn-live').onclick = triggerLiveVoice;
$('#voice-done').onpointerdown = e => e.preventDefault();
$('#voice-done').onclick = () => {
  if (isLiveVoiceActive() || isLiveVoiceConnecting()) stopVoiceSession();
  else if (DeckVoice.active) { DeckMotion.haptic('click'); DeckVoice.finish(); }
  else if (current) DeckVoice.useWaiting(current.id);
};
$('#voice-discard').onpointerdown = e => e.preventDefault();
$('#voice-discard').onclick = () => {
  DeckMotion.haptic('reject');
  if (!DeckVoice.cancel() && current) DeckVoice.dropWaiting(current.id);
};

$('#btn-attach').onpointerdown = e => e.preventDefault();
$('#btn-attach').onclick = () => {
  if (!current) return;
  const cmds = config?.agents?.[current.agent]?.commands || [];
  modal(t('attach_title'), `
    <div class="menu-list">
      <button id="pick-files">${esc(t('attach_files'))}</button>
      <button id="take-photo">${esc(t('attach_photo'))}</button>
      <button id="server-file">${esc(t('attach_project_file'))}</button>
      <button id="paste-clip">${esc(t('attach_clipboard'))}</button>
      ${cmds.length ? `<button id="pick-cmd">${esc(t('attach_commands'))}</button>` : ''}
    </div>`);
  $('#pick-files').onclick = () => { closeModal(); $('#file-input').removeAttribute('accept'); $('#file-input').removeAttribute('capture'); $('#file-input').click(); };
  $('#take-photo').onclick = () => {
    closeModal();
    if (window.Android) Android.capture();
    else { $('#file-input').accept = 'image/*,video/*'; $('#file-input').setAttribute('capture', 'environment'); $('#file-input').click(); }
  };
  $('#server-file').onclick = () => { closeModal(); setView('files'); };
  $('#paste-clip').onclick = async () => {
    closeModal();
    try {
      const text = window.Android ? Android.clipboard() : await navigator.clipboard.readText();
      if (text) {
        if (view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
          window.DeckChat.composer.insertText(text);
        } else {
          await pasteText(text);
          setView('terminal');
        }
        toast(t('toast_pasted'));
      }
      else toast(t('toast_clip_empty'));
    } catch { toast(t('toast_clip_error')); }
  };
  if ($('#pick-cmd')) {
    $('#pick-cmd').onclick = () => {
      modal(t('commands_title'), `
        <p class="form-help">${esc(t('commands_help', { name: A[current.agent]?.name || current.agent }))}</p>
        <div class="menu-list">${cmds.map(c => `<button data-command="${esc(c)}">${esc(c)}</button>`).join('')}</div>`);
      $$('[data-command]').forEach(b => b.onclick = async () => {
        closeModal();
        if (view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
          window.DeckChat.composer.insertText(b.dataset.command + ' ');
        } else {
          await pasteText(b.dataset.command, true);
          setView('terminal');
        }
      });
    };
  }
};

window.deckCapture = async encoded => {
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  upload([new File([bytes], 'camera-' + Date.now() + '.jpg', { type: 'image/jpeg' })]);
};

async function openSession(id, opts = {}) {
  let s = sessions.find(x => x.id === id);
  if (!s) { await refresh(); s = sessions.find(x => x.id === id); }
  if (!s) { toast(t('toast_session_missing')); return; }
  if ($('#modal').open) closeModal();
  selectSession(s, opts);
}
window.deckOpenSession = id => { openSession(id, { preferChat: true }); };

// Zweites Gehirn: wird erst beim ersten Öffnen geladen.
let brainLoading = null;
function openBrain(node = '') {
  DeckMotion.haptic('click');
  const load = (tag, props) => new Promise((ok, no) => { const e = Object.assign(document.createElement(tag), props); e.onload = ok; e.onerror = () => no(new Error(t('offline'))); document.head.append(e); });
  const v = document.querySelector('script[src*="app.js"]')?.src.split('?')[1] || '';
  brainLoading ||= load('link', { rel: 'stylesheet', href: 'brain/brain.css?' + v })
    .then(() => load('script', { src: 'brain/brain-gl.js?' + v }))
    .then(() => load('script', { src: 'brain/brain.js?' + v }));
  return brainLoading.then(() => DeckBrain.open({ node })).catch(e => { brainLoading = null; error(e); });
}
$('#open-brain').onclick = () => openBrain();

// Lokale Modelle und Gespräch: ebenfalls erst beim ersten Öffnen.
let localLoading = null;
function loadLocal() {
  const load = (tag, props) => new Promise((ok, no) => { const e = Object.assign(document.createElement(tag), props); e.onload = ok; e.onerror = () => no(new Error(t('offline'))); document.head.append(e); });
  const v = document.querySelector('script[src*="app.js"]')?.src.split('?')[1] || '';
  localLoading ||= load('link', { rel: 'stylesheet', href: 'local/local.css?' + v })
    .then(() => Promise.all([load('script', { src: 'local/local.js?' + v }), load('script', { src: 'local/talk.js?' + v })]));
  return localLoading.catch(e => { localLoading = null; throw e; });
}
const openLocal = (opts = {}) => { DeckMotion.haptic('click'); return loadLocal().then(() => DeckLocal.open(opts)).catch(error); };
const openTalk = () => { DeckMotion.haptic('click'); window.DeckVoice?.finish?.(); return loadLocal().then(() => DeckTalk.open()).catch(error); };
async function startLocal(model = '') {
  try {
    const s = await post('/sessions', { agent: 'local', cwd: localStorage.getItem('deck-last-cwd-local') || current?.cwd || homeDir, mode: 'manual', ...(model ? { model } : {}) });
    await refresh();
    selectSession(s, { preferChat: true });
  } catch (err) { error(err); }
}
$('#open-local').onclick = () => openLocal();

function home() {
  if (window.DeckVoice?.run?.sessionId) DeckVoice.finish();
  window.DeckChat?.interact?.closeDrawer?.();
  term.blur();
  if (focusMode) setFocusMode(false);
  document.body.classList.remove('has-session', 'deck-list', 'chat-compact');
  $('#workspace').hidden = true;
  $('#welcome').hidden = false;
  syncNativeBrowserLayout();
  welcomeBg.sync();
  syncPresence();
  renderSessions();
  if (online) loadUsage(false);
}
$('#home').onclick = home;
$('#back-deck').onclick = () => { DeckMotion.haptic('click'); DeckNav.showList(); };
$('#running-count').onclick = () => {
  DeckMotion.haptic('click');
  list = 'active';
  filter = 'all';
  $$('.side-tabs button').forEach(x => x.classList.toggle('active', x.dataset.list === 'active'));
  renderFilters();
  renderSessions();
  document.body.classList.add('deck-list');
  welcomeBg.sync();
  syncPresence();
  if (window.innerWidth > 700) $('#session-list .session-card')?.focus();
};

function renderFilters() {
  $('#filters').innerHTML =
    '<button data-agent="all" class="' + (filter === 'all' ? 'active' : '') + '">' + esc(t('filter_all')) + '</button>' +
    Object.entries(A).map(([k, a]) =>
      `<button data-agent="${k}" class="filter-icon ${filter === k ? 'active' : ''}" style="${filter === k ? 'border-color:' + a.color : ''}" aria-label="${esc(a.name)}" title="${esc(a.name)}">${agentIcon(k, 'mini')}</button>`
    ).join('');
  $$('#filters button').forEach(b => b.onclick = () => {
    filter = b.dataset.agent;
    renderFilters();
    renderSessions();
    if (list === 'history') loadHistory();
  });
}

function sessionLiveState(s) {
  if (!s || s.state === 'ended') return 'ended';
  if (s.liveState && ['working', 'input', 'idle', 'ended'].includes(s.liveState)) return s.liveState;
  return 'idle';
}
function statusLabel(st) {
  return st === 'working' ? t('status_working') : st === 'input' ? t('status_input') : st === 'idle' ? t('status_idle') : t('status_ended');
}

const CLIENT_ID = (typeof crypto !== 'undefined' && crypto.randomUUID)
  ? crypto.randomUUID()
  : ('c-' + Date.now() + '-' + Math.random().toString(36).slice(2));
let lastPresenceSig = '';

function activeViewedSessionId() {
  if (document.hidden) return null;
  if (!current?.id) return null;
  const wsEl = $('#workspace');
  if (!wsEl || wsEl.hidden) return null;
  if (window.innerWidth <= 700 && document.body.classList.contains('deck-list')) return null;
  return current.id;
}

function syncPresence({ forceHidden = false, heartbeat = false, keepalive = false } = {}) {
  const visible = forceHidden ? false : !document.hidden;
  const sessionId = visible ? activeViewedSessionId() : null;
  const sig = `${visible ? 1 : 0}:${sessionId || ''}`;
  if (!heartbeat && !keepalive && sig === lastPresenceSig && wsReady && ws?.readyState === 1) return;
  lastPresenceSig = sig;
  if (wsReady && ws?.readyState === 1) {
    try { ws.send(JSON.stringify({ type: 'presence', clientId: CLIENT_ID, visible, sessionId })); } catch {}
  }
  if ((keepalive || !wsReady || ws?.readyState !== 1) && cfg.token) {
    try {
      fetch(cfg.url + '/api/presence', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: CLIENT_ID, visible, sessionId }),
        keepalive: true
      }).catch(() => {});
    } catch {}
  }
}

function dismissPopupsForSession(sessionId) {
  if (!sessionId) return;
  $$('#popup-stack .popup-card').forEach(card => {
    if (card.dataset.sessionId === sessionId) {
      if (typeof card._dismiss === 'function') card._dismiss();
      else card.remove();
    }
  });
}

const seenPopupEvents = new Set();
function showPopup(evt) {
  if (!evt || (!uiPrefs.popups && !evt.test)) return;
  if (!evt.test && !evt.onOpen) {
    if (document.hidden) return;
    const viewed = activeViewedSessionId();
    if (viewed && evt.sessionId && viewed === evt.sessionId) return;
  }
  const key = evt.id || `${evt.sessionId}:${evt.kind}:${evt.seq || evt.time}`;
  if (seenPopupEvents.has(key)) return;
  seenPopupEvents.add(key);
  if (seenPopupEvents.size > 60) seenPopupEvents.delete(seenPopupEvents.values().next().value);
  const stack = $('#popup-stack');
  if (!stack) return;
  DeckMotion.haptic('click');
  const kind = evt.kind || 'done';
  const agent = A[evt.agent] ? evt.agent : 'antigravity';
  const card = document.createElement('div');
  card.className = `popup-card kind-${esc(kind)}`;
  if (evt.sessionId) card.dataset.sessionId = evt.sessionId;
  card.innerHTML = `
    ${avatar(agent, kind === 'input' ? 'input' : kind === 'ended' ? 'ended' : 'idle')}
    <div class="popup-body">
      <div class="popup-title">${esc(evt.headline || t('popup_default_done', { name: A[agent].name }))}</div>
      <div class="popup-detail">${esc(evt.title ? (evt.detail ? evt.title + ' · ' + evt.detail : evt.title) : (evt.detail || ''))}</div>
    </div>
    <div class="popup-actions">
      ${(evt.sessionId || evt.onOpen) ? `<button type="button" class="popup-open">${esc(evt.openLabel || t('popup_open'))}</button>` : ''}
      <button type="button" class="popup-close" aria-label="${esc(t('popup_close'))}">×</button>
    </div>`;
  const dismiss = () => {
    clearTimeout(timer);
    card.remove();
  };
  card._dismiss = dismiss;
  const timer = setTimeout(dismiss, kind === 'input' ? 12000 : 8000);
  card.querySelector('.popup-close').onclick = dismiss;
  const openBtn = card.querySelector('.popup-open');
  if (openBtn) {
    openBtn.onclick = () => {
      dismiss();
      if (evt.onOpen) evt.onOpen();
      else openSession(evt.sessionId, { preferChat: kind === 'input' || !!uiPrefs.chatV2 });
    };
  }
  while (stack.children.length >= 3) stack.firstElementChild.remove();
  stack.append(card);
}

let lastListSig = '', lastStripSig = '', lastResumeSig = '';
let activeSwipeId = null, deferredSessionRender = false;

function attachSessionCardSwipe(row, card, id) {
  const act = fn => () => { const target = sessions.find(x => x.id === id); if (target) fn(target); };
  DeckNav.card(row, card, {
    onStart: () => { activeSwipeId = id; },
    onDone: () => {
      if (activeSwipeId === id) activeSwipeId = null;
      if (deferredSessionRender && !activeSwipeId) { deferredSessionRender = false; renderSessions(); }
    },
    right: act(deleteSession),
    left: act(openSessionManage)
  });
}

const liveLine = (s, st) => (st === 'ended' ? '' : s.liveStatus || s.liveDetail || (st === 'input' ? t('waiting_approval') : ''));
const resumeLine = (s, st) => s.liveStatus || s.liveDetail || (st === 'input' ? t('waiting_input_short') : shortPath(s.cwd));
/** Nur der laufende Text hat sich geändert: dort eintragen, statt die Liste neu zu bauen. */
function patchLive(rows, items, line, target) {
  const byId = new Map(items.map(s => [s.id, s]));
  for (const row of $$(rows)) {
    const s = byId.get(row.dataset.id || row.dataset.resume), el = row.querySelector(target);
    if (!s || !el) continue;
    const text = line(s, sessionLiveState(s));
    if (el.textContent !== text) el.textContent = text;
  }
}

function renderSessions() {
  const q = $('#session-search').value.toLowerCase();
  const items = sessions
    .filter(s => A[s.agent] && (filter === 'all' || s.agent === filter) && (list === 'archive' ? s.archived : !s.archived) && (!q || (s.title + ' ' + s.cwd).toLowerCase().includes(q)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.updated || b.created) - (a.updated || a.created));
  if (list !== 'history') {
    if (activeSwipeId) {
      deferredSessionRender = true;
    } else {
      const listSig = list + '|' + filter + '|' + q + '|' + (current?.id || '') + '|' +
        items.map(s => `${s.id}:${s.agent}:${s.state}:${sessionLiveState(s)}:${s.pinned}:${s.title}:${s.cwd}`).join('\n');
      if (listSig !== lastListSig) {
        lastListSig = listSig;
        $('#session-list').innerHTML = items.length
          ? items.map(s => {
              const st = sessionLiveState(s);
              return `
            <div class="swipe-row" data-swipe-id="${s.id}">
              <div class="swipe-bg swipe-bg-left" aria-hidden="true">
                <span class="swipe-chip">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
                  <span class="swipe-lbl">${esc(t('swipe_delete'))}</span>
                </span>
              </div>
              <div class="swipe-bg swipe-bg-right" aria-hidden="true">
                <span class="swipe-chip">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
                  <span class="swipe-lbl">${esc(t('swipe_settings'))}</span>
                </span>
              </div>
              <button class="session-card state-${st} ${current?.id === s.id ? 'selected' : ''}" data-id="${s.id}" style="--accent:${A[s.agent].color}">
                ${avatar(s.agent, st)}
                <span class="grow">
                  <span class="title">${s.pinned ? '◆ ' : ''}${esc(s.title)}</span>
                  <span class="sub">${esc(shortPath(s.cwd))}</span>
                  <span class="live-line">${esc(liveLine(s, st))}</span>
                </span>
                <span class="badge ${st}"><i class="s-dot ${st}" aria-hidden="true"></i>${statusLabel(st)}</span>
              </button>
            </div>`;
            }).join('')
          : '<div class="empty-list">' + (q ? esc(t('empty_no_match')) : list === 'archive' ? esc(t('empty_archive')) : t('empty_sessions')) + '</div>';
        $$('#session-list .swipe-row').forEach(row => {
          const card = row.querySelector('.session-card');
          const id = card?.dataset.id;
          if (!card || !id) return;
          card.onclick = () => {
            selectSession(sessions.find(s => s.id === id));
          };
          attachSessionCardSwipe(row, card, id);
        });
      } else patchLive('#session-list .session-card', items, liveLine, '.live-line');
    }
  } else {
    lastListSig = '';
  }
  const activeRunning = sessions.filter(s => s.state === 'running');
  const rc = $('#running-count');
  if (rc) {
    const lbl = rc.querySelector('.active-label');
    const activeTxt = t('active_count', { count: activeRunning.length });
    if (lbl) lbl.textContent = activeTxt;
    else rc.textContent = activeTxt;
    rc.classList.toggle('has-active', activeRunning.length > 0);
  }
  const runningByAgent = {};
  for (const s of activeRunning) {
    if (!s.archived) runningByAgent[s.agent] = (runningByAgent[s.agent] || 0) + 1;
  }
  $$('.agent-tile[data-new]').forEach(tile => {
    const n = runningByAgent[tile.dataset.new] || 0;
    const badge = tile.querySelector('.tile-live');
    tile.classList.toggle('is-running', n > 0);
    if (badge) {
      badge.hidden = n === 0;
      const cnt = badge.querySelector('span');
      if (cnt) cnt.textContent = String(n);
    }
  });
  const stripItems = activeRunning.filter(s => A[s.agent] && !s.archived);
  const stripSig = (current?.id || '') + '|' + stripItems.map(s => `${s.id}:${s.agent}:${s.title}:${sessionLiveState(s)}`).join('\n');
  if (stripSig !== lastStripSig) {
    lastStripSig = stripSig;
    $('#session-strip').innerHTML = stripItems
      .map(s => {
        const st = sessionLiveState(s);
        const indicator = st === 'idle'
          ? '<span class="strip-check" aria-hidden="true">✓</span>'
          : `<i class="s-dot ${st}" aria-hidden="true"></i>`;
        return `<button data-id="${s.id}" class="state-${st} ${s.id === current?.id ? 'selected' : ''}" style="--a:${A[s.agent].color}">${indicator}${agentIcon(s.agent, 'mini')}<span>${esc(s.title.split(' · ').slice(1).join(' · ') || s.title)}</span></button>`;
      })
      .join('') + '<button id="strip-new">+</button>';
    $$('#session-strip button[data-id]').forEach(b => b.onclick = () => selectSession(sessions.find(s => s.id === b.dataset.id)));
    $('#strip-new').onclick = () => newSession();
  }

  // Startscreen „Weiterarbeiten“-Leiste
  const resumeHost = $('#resume-strip');
  if (resumeHost) {
    const rank = { input: 0, working: 1, idle: 2, ended: 3 };
    const topResume = [...stripItems]
      .sort((a, b) => rank[sessionLiveState(a)] - rank[sessionLiveState(b)] || (b.updated || b.created) - (a.updated || a.created))
      .slice(0, 4);
    const rSig = topResume.map(s => `${s.id}:${s.agent}:${s.title}:${sessionLiveState(s)}`).join('\n');
    if (rSig !== lastResumeSig) {
      lastResumeSig = rSig;
      resumeHost.hidden = !topResume.length;
      if (topResume.length) {
        resumeHost.innerHTML = `
          <div class="resume-head">
            <span class="eyebrow">${esc(t('resume_heading'))}</span>
            <span class="eyebrow">${esc(t('active_count', { count: topResume.length }))}</span>
          </div>
          <div class="resume-cards">
            ${topResume.map(s => {
              const st = sessionLiveState(s);
              return `
                <button type="button" class="resume-card state-${st}" data-resume="${s.id}" style="--a:${A[s.agent].color}">
                  ${avatar(s.agent, st)}
                  <span class="resume-card-meta">
                    <span class="resume-card-title"><i class="s-dot ${st}" aria-hidden="true"></i>${esc(s.title)}</span>
                    <span class="resume-card-sub">${esc(resumeLine(s, st))}</span>
                  </span>
                </button>`;
            }).join('')}
          </div>`;
        $$('[data-resume]').forEach(b => b.onclick = () => {
          DeckMotion.haptic('click');
          selectSession(sessions.find(s => s.id === b.dataset.resume));
        });
      }
    } else patchLive('#resume-strip .resume-card', topResume, resumeLine, '.resume-card-sub');
  }
  updateFocusPill();
  syncDock();
  updateChatLive();
}

$('#session-search').oninput = () => list === 'history' ? loadHistory() : renderSessions();
$$('.side-tabs button').forEach(b => b.onclick = () => {
  list = b.dataset.list;
  $$('.side-tabs button').forEach(x => x.classList.toggle('active', x === b));
  if (list === 'history') loadHistory(); else renderSessions();
});

async function loadHistory() {
  try {
    $('#session-list').innerHTML = `<p class="empty-list">${esc(t('loading_history'))}</p>`;
    const agents = filter === 'all' ? Object.keys(A) : [filter];
    const results = (await Promise.all(agents.map(a => data('/history?agent=' + a)))).flat();
    const q = $('#session-search').value.toLowerCase();
    const items = results
      .filter(s => A[s.agent] && (s.title + ' ' + s.cwd).toLowerCase().includes(q))
      .sort((a, b) => b.updated - a.updated);
    $('#session-list').innerHTML = items.slice(0, 200).map((s, i) => `
      <button class="session-card" data-history="${i}">
        ${avatar(s.agent, 'ended')}
        <span class="grow">
          <span class="title">${esc(s.title)}</span>
          <span class="sub">${esc(A[s.agent].name)} · ${s.updated ? new Date(s.updated).toLocaleDateString(currentLocale()) : ''}</span>
        </span>
        <span class="badge">↗</span>
      </button>`).join('') || `<p class="empty-list">${esc(t('empty_history'))}</p>`;
    $$('[data-history]').forEach(b => b.onclick = () => {
      const s = items[Number(b.dataset.history)];
      newSession(s.agent, s);
    });
  } catch (e) {
    $('#session-list').textContent = e.message;
  }
}

let refreshFails = 0;
async function refresh() {
  let items;
  try {
    items = await data('/sessions');
  } catch {
    refreshFails++;
    if (!wsReady || ws?.readyState !== 1 || refreshFails >= 2) {
      connection(false);
      if (!wsReady || ws?.readyState !== 1) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, 3500);
      }
    }
    return false;
  }
  refreshFails = 0;
  lastSessionsRefreshAt = Date.now();
  if (!online) connection(true);
  takeSessions(items);
  return true;
}
function takeSessions(items) {
  sessions = items.filter(s => A[s.agent]);
  if (current) {
    const found = sessions.find(s => s.id === current.id);
    if (found) current = found; else clearSession(current.id);
  }
  renderSessions();
}

/** Der erste Bildschirm aus einer Antwort. Der frühe Abruf aus dem Kopf der Seite gilt nur einmal. */
async function loadBoot() {
  const early = window.deckBoot;
  window.deckBoot = null;
  if (early) try { return await early; } catch {}
  return data('/boot');
}
const bootDone = () => document.documentElement.classList.remove('boot-session');

async function connect() {
  clearTimeout(retryTimer);
  try {
    const boot = await loadBoot();
    config = boot.config;
    serverSettings = boot.settings;
    projects = boot.projects;
    if (config.home) homeDir = config.home;
    let addedAgent = false;
    for (const [k, v] of Object.entries(config.agents || {})) {
      if (A[k] || !v) continue;
      A[k] = {
        name: v.name || k,
        short: v.short || k.slice(0, 2).toUpperCase(),
        alias: v.alias || k.slice(0, 2),
        index: v.index || '99',
        vendor: v.vendor || 'Test',
        tagline: v.tagline || '',
        color: v.color || '#22D3EE',
        usage: false,
        iconAgent: k === 'fake' ? 'claude' : undefined
      };
      addedAgent = true;
    }
    if (addedAgent) { renderAgentGrid(); renderFilters(); }
    if (window.DeckI18n) {
      const own = DeckI18n.getLang(), theirs = serverSettings?.language;
      if (theirs && theirs !== 'auto' && !localStorage.getItem('deck-lang')) applyLanguage(theirs, { syncServer: false });
      else if (own !== 'auto' && theirs !== own) data('/settings', { method: 'PATCH', body: JSON.stringify({ language: own }) }).then(s => { serverSettings = s; }).catch(() => {});
    }
    connection(true);
    takeSessions(boot.sessions);
    openSocket();
    const wanted = window.Android && Android.pendingSession ? Android.pendingSession() : '';
    if (wanted) await openSession(wanted);
    const last = !current && sessions.find(s => s.id === localStorage.getItem('deck-last') && !s.archived);
    if (last) selectSession(last);
    bootDone();
    performance.mark?.('deck-usable');
    loadUsage(false);
    refresh();
  } catch {
    bootDone();
    connection(false);
    retryTimer = setTimeout(connect, 3500);
  }
}

function sendViewState(opts = {}) {
  if (!wsReady || ws?.readyState !== 1) return;
  try {
    const payload = {
      type: 'view',
      view,
      drawer: !!window.DeckChat?.isDrawerOpen?.()
    };
    if ((view === 'terminal' || payload.drawer) && opts.cols && opts.rows) {
      payload.cols = opts.cols;
      payload.rows = opts.rows;
    }
    ws.send(JSON.stringify(payload));
  } catch {}
}

function openSocket() {
  wsReady = false;
  if (ws) { ws.onclose = null; ws.close(); }
  const endpoint = cfg.url.replace(/^http/, 'ws') + '/ws';
  ws = new WebSocket(endpoint);
  ws.onopen = () => ws.send(JSON.stringify({
    type: 'auth',
    token: cfg.token,
    clientId: CLIENT_ID,
    visible: !document.hidden,
    sessionId: activeViewedSessionId(),
    view,
    drawer: !!window.DeckChat?.isDrawerOpen?.()
  }));
  ws.onmessage = e => {
    perfHud.countWsIn();
    const m = JSON.parse(e.data);
    if (m.type === 'status' && Array.isArray(m.sessions)) {
      let changed = false;
      for (const patch of m.sessions) {
        const s = sessions.find(x => x.id === patch.id);
        if (!s) continue;
        s.state = patch.state || s.state;
        s.liveState = patch.liveState;
        s.liveStatus = patch.liveStatus;
        s.liveDetail = patch.liveDetail;
        s.liveSince = patch.liveSince;
        changed = true;
      }
      if (changed) renderSessions();
      window.DeckChat?.onStatus?.(current);
      return;
    }
    if (m.type === 'dict') { window.DeckVoice?.onMessage?.(m); return; }
    if (typeof m.type === 'string' && m.type.startsWith('local:')) { window.DeckLocal?.onMessage(m); return; }
    if (typeof m.type === 'string' && m.type.startsWith('talk')) { window.DeckTalk?.onMessage(m); return; }
    if (m.type === 'brain:rev' || m.type === 'brain:live') { window.DeckBrain?.onMessage(m); return; }
    if (m.type === 'sessions:changed') {
      refresh();
      return;
    }
    if (m.type === 'artifacts:changed') {
      if (current && m.id === current.id) refreshArtifacts();
      return;
    }
    if (m.type === 'event' && m.event) {
      showPopup(m.event);
      return;
    }
    if (m.type === 'browser:status' && m.status) {
      updateBrowserStatus(m.status);
      return;
    }
    if (typeof m.type === 'string' && m.type.startsWith('chat:')) {
      if (m.type === 'chat:voice') onServerVoiceState(m.id, m.voice || null, m.error || '');
      else if (m.type === 'chat:init' && 'voice' in m) onServerVoiceState(m.id, m.voice || null);
      window.DeckChat?.onMessage?.(m);
      return;
    }
    if (m.sessionId && m.sessionId !== current?.id) return;
    if (m.type === 'ready') {
      wsReady = true;
      connection(true);
      if (CLIENT_ASSET_VERSION && m.assetVersion && m.assetVersion !== CLIENT_ASSET_VERSION && !reloadScheduled) {
        const hasDraft = !!window.DeckChat?.composer?.hasText?.() || !!window.DeckVoice?.active;
        if (!hasDraft) {
          reloadScheduled = true;
          setTimeout(() => location.reload(), 1000);
          return;
        }
        toast(t('update_ready_reload'), () => location.reload());
      }
      lastPresenceSig = '';
      syncPresence();
      window.DeckVoice?.onSocketReady?.();
      window.DeckChat?.onSocketReady?.();
      if (Date.now() - lastSessionsRefreshAt > 30000) refresh();
      if (current) {
        const subMsg = {
          type: 'subscribe',
          id: current.id,
          view,
          drawer: !!window.DeckChat?.isDrawerOpen?.()
        };
        if (view === 'terminal') {
          const size = terminalSize();
          lastSentSize = size.cols + 'x' + size.rows;
          subMsg.cols = size.cols;
          subMsg.rows = size.rows;
        } else {
          lastSentSize = '';
        }
        ws.send(JSON.stringify(subMsg));
      } else {
        sendViewState();
      }
    } else if (m.type === 'snapshot') {
      if (m.soft) {
        applySoftSnapshot(m.data);
      } else {
        pendingSoftSnapshot = null;
        term.reset();
        dt.reset(true);
        term.write(m.data, () => {
          dt.refresh(true);
          if (window.DeckChat?.isDrawerOpen?.()) positionDrawerTermScroll();
        });
        if (view === 'terminal') requestAnimationFrame(() => syncTerminal(true));
      }
    } else if (m.type === 'mode') {
      const was = dt.pane;
      dt.setPaneMode(m.mode);
      if (was?.alt && !m.mode.alt && current && wsReady && ws?.readyState === 1) {
        const subMsg = {
          type: 'subscribe',
          id: current.id,
          view,
          drawer: !!window.DeckChat?.isDrawerOpen?.()
        };
        if (view === 'terminal') {
          const size = terminalSize();
          lastSentSize = size.cols + 'x' + size.rows;
          subMsg.cols = size.cols;
          subMsg.rows = size.rows;
        }
        ws.send(JSON.stringify(subMsg));
      }
    } else if (m.type === 'deleted') {
      clearSession(m.sessionId);
      refresh();
    } else if (m.type === 'output') {
      term.write(m.data);
    } else if (m.type === 'session') {
      if (current?.id === m.session.id) {
        current = m.session;
        $('#session-title').textContent = current.title;
        $('#terminal-state').textContent = current.state === 'ended'
          ? t('term_ended_state')
          : current.imported ? t('term_imported_state') : t('term_local_state');
      }
    } else if (m.type === 'error') {
      toast(m.error);
    }
  };
  ws.onclose = () => {
    wsReady = false;
    window.DeckVoice?.onSocketClosed?.();
    window.DeckTalk?.onSocketClosed?.();
    connection(false, t('reconnecting'));
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 2500);
  };
  ws.onerror = () => {};
}

const VALID_VIEWS = new Set(['chat', 'terminal', 'files', 'changes', 'preview', 'browser']);
async function selectSession(s, opts = {}) {
  if (!s || !A[s.agent]) return;
  DeckNav.finish();
  const on = c => document.body.classList.contains(c);
  const from = on('deck-list') ? 'list' : on('has-session') || document.documentElement.classList.contains('boot-session') ? '' : 'home';
  detachTermFromDrawer();
  if (window.DeckVoice?.active && DeckVoice.run.sessionId !== s.id) DeckVoice.finish();
  current = s;
  browsePath = s.cwd;
  chatSignature = '';
  chatData = null;
  chatOlder = [];
  chatBefore = null;
  lastChatLiveState = '';
  if ($('#chat-live-bar')) { $('#chat-live-bar').hidden = true; $('#chat-live-bar').innerHTML = ''; }
  if ($('#tab-chat')) $('#tab-chat').hidden = (s.agent === 'shell');
  const savedView = uiPrefs.viewBySession?.[s.id];
  const initialView = s.agent === 'shell'
    ? 'terminal'
    : (opts?.preferChat && uiPrefs.chatV2)
      ? 'chat'
      : (savedView && VALID_VIEWS.has(savedView)
        ? savedView
        : (s.agent === 'hermes' ? 'terminal' : (uiPrefs.chatV2 ? 'chat' : 'terminal')));
  view = initialView;
  localStorage.setItem('deck-last', s.id);
  if (s.cwd) {
    localStorage.setItem('deck-last-cwd', s.cwd);
    localStorage.setItem('deck-last-cwd-' + s.agent, s.cwd);
  }
  document.body.classList.add('has-session');
  document.body.classList.remove('deck-list', 'chat-compact');
  $('#workspace').hidden = false;
  $('#welcome').hidden = true;
  welcomeBg.sync();
  dismissPopupsForSession(s.id);
  syncPresence();
  $('#session-title').textContent = s.title;
  $('#session-folder').textContent = shortPath(s.cwd);
  $('#session-avatar').innerHTML = agentIcon(s.agent);
  $('#session-avatar').style.color = A[s.agent].color;
  window.DeckClaude?.onSession?.();
  document.documentElement.style.setProperty('--accent', A[s.agent].color);
  renderSessions();
  pendingSoftSnapshot = null;
  serverVoiceState = null;
  endLiveWait();
  term.reset();
  dt.reset();
  lastSentSize = '';
  for (const name of ['terminal', 'chat', 'files', 'changes', 'preview', 'browser']) $('#' + name + '-view').hidden = name !== initialView;
  if (wsReady && ws?.readyState === 1) {
    const subMsg = {
      type: 'subscribe',
      id: s.id,
      view: initialView,
      drawer: !!window.DeckChat?.isDrawerOpen?.()
    };
    if (initialView === 'terminal') {
      const size = terminalSize();
      lastSentSize = size.cols + 'x' + size.rows;
      subMsg.cols = size.cols;
      subMsg.rows = size.rows;
    }
    ws.send(JSON.stringify(subMsg));
  }
  window.DeckChat?.open?.(s);
  setView(initialView, { skipViewWs: true });
  if (from === 'list') DeckNav.enter();
  else if (from === 'home' && !DeckMotion.calm()) $('#workspace').animate?.([{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }], { duration: 190, easing: 'cubic-bezier(0.22,1,0.36,1)' });
  await refreshArtifacts();
}

function setView(v, opts = {}) {
  if (DeckNav.busy) DeckNav.finish();
  if (current?.agent === 'shell' && v === 'chat') v = 'terminal';
  view = v;
  if (current?.id) {
    uiPrefs.viewBySession ||= {};
    uiPrefs.viewBySession[current.id] = v;
    saveUiPrefs();
  }
  document.body.classList.toggle('view-chat', v === 'chat');
  if (v !== 'chat') document.body.classList.remove('chat-compact');
  $$('#view-tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  for (const name of ['terminal', 'chat', 'files', 'changes', 'preview', 'browser']) $('#' + name + '-view').hidden = name !== v;
  syncDock();
  dt.setActive(termStyle === 'smart' && v === 'terminal');
  let measuredSize = null;
  if (v === 'terminal') {
    measuredSize = terminalSize();
    lastSentSize = measuredSize.cols + 'x' + measuredSize.rows;
  }
  if (!opts.skipViewWs) {
    sendViewState(measuredSize || {});
  }
  syncNativeBrowserLayout();
  requestAnimationFrame(syncNativeBrowserLayout);
  window.DeckChat?.setVisible?.(v === 'chat');
  if (v === 'terminal') requestAnimationFrame(() => syncTerminal(true));
  if (v === 'chat') {
    if (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.()) {
      if ($('#chat-live-bar')) $('#chat-live-bar').hidden = true;
    } else {
      updateChatLive();
      refreshChat();
    }
  }
  if (v === 'files') refreshFiles();
  if (v === 'changes') refreshGit();
  if (v === 'preview') refreshArtifacts();
}

let lastHandoffNotifyAt = 0;
let lastBrowserVisible = false;
let lastBrowserBoundsSig = '';
function syncNativeBrowserLayout() {
  const hasNative = !!(window.Android && typeof Android.browserSetBounds === 'function');
  const fallback = $('#browser-fallback');
  if (!hasNative) {
    if (fallback) fallback.hidden = (view !== 'browser');
    return;
  }
  if (fallback) fallback.hidden = true;
  const shouldShow = !!(current && view === 'browser'
    && document.body.classList.contains('has-session')
    && !document.body.classList.contains('deck-list')
    && !focusMode
    && !sheet.isOpen
    && !['brain-open', 'local-open', 'talk-open'].some(c => document.body.classList.contains(c))
    && !DeckNav.busy);
  if (!shouldShow) {
    if (lastBrowserVisible) {
      lastBrowserVisible = false;
      lastBrowserBoundsSig = '';
      try { Android.browserSetBounds(false, 0, 0, 0, 0, window.innerWidth, window.innerHeight); } catch {}
    }
    return;
  }
  const stage = $('#browser-stage');
  const rect = stage ? stage.getBoundingClientRect() : null;
  if (!rect || rect.width < 10 || rect.height < 10) {
    if (lastBrowserVisible) {
      lastBrowserVisible = false;
      lastBrowserBoundsSig = '';
      try { Android.browserSetBounds(false, 0, 0, 0, 0, window.innerWidth, window.innerHeight); } catch {}
    }
    return;
  }
  const sig = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)},${window.innerWidth},${window.innerHeight}`;
  if (lastBrowserVisible && sig === lastBrowserBoundsSig) return;
  lastBrowserVisible = true;
  lastBrowserBoundsSig = sig;
  try {
    Android.browserSetBounds(true, rect.left, rect.top, rect.width, rect.height, window.innerWidth, window.innerHeight);
  } catch {}
}

function updateBrowserStatus(st) {
  if (!st || typeof st !== 'object') return;
  const dot = $('#browser-dot');
  if (dot) {
    dot.className = 'browser-dot';
    if (st.blocked) {
      dot.classList.add('blocked');
      dot.hidden = false;
    } else if (st.handoffActive) {
      dot.classList.add('handoff');
      dot.hidden = false;
    } else if (st.agentBusy) {
      dot.classList.add('working');
      dot.hidden = false;
    } else {
      dot.hidden = true;
    }
  }
  const handoffAt = Number(st.handoffAt || 0);
  if (st.handoffActive && handoffAt && handoffAt !== lastHandoffNotifyAt) {
    lastHandoffNotifyAt = handoffAt;
    if (view !== 'browser' && current) {
      showPopup({
        id: 'br-handoff-' + handoffAt,
        kind: 'input',
        agent: current.agent || 'antigravity',
        headline: t('browser_handoff_title'),
        detail: st.handoffReason || '',
        openLabel: t('browser_open_btn'),
        onOpen: () => setView('browser')
      });
    }
  } else if (!st.handoffActive) {
    lastHandoffNotifyAt = 0;
  }
}

window.deckNativeBrowserEvent = st => updateBrowserStatus(st);
if (typeof MutationObserver === 'function') {
  new MutationObserver(() => syncNativeBrowserLayout()).observe(document.body, { attributes: true, attributeFilter: ['class'] });
}
if (typeof ResizeObserver === 'function' && $('#browser-stage')) {
  new ResizeObserver(() => syncNativeBrowserLayout()).observe($('#browser-stage'));
}
window.addEventListener('resize', syncNativeBrowserLayout);
$$('#view-tabs button').forEach(b => b.onclick = () => DeckNav.toView(b.dataset.view));

const CLAUDE_MODES = [
  { id: 'guarded', title: 'cm_mode_guarded', sub: 'cm_mode_guarded_sub', tag: 'cm_recommended' },
  { id: 'plan', title: 'cm_planfirst', sub: 'cm_planfirst_sub' },
  { id: 'edit', title: 'cm_mode_edit', sub: 'cm_mode_edit_sub' },
  { id: 'manual', title: 'cm_mode_manual', sub: 'cm_mode_manual_sub' },
  { id: 'local', title: 'cm_mode_none', sub: 'cm_mode_none_sub' }
];
function claudeModeCards(value) {
  return `<div class="cl-modes" role="radiogroup" aria-label="${esc(t('field_permissions'))}">${CLAUDE_MODES.map(m => `
    <button type="button" class="cl-mode${m.id === value ? ' is-on' : ''}" role="radio" aria-checked="${m.id === value}" data-cmode="${m.id}">
      <i></i><span>${esc(t(m.title))}${m.tag ? ` <em>${esc(t(m.tag))}</em>` : ''}<small>${esc(t(m.sub))}</small></span>
    </button>`).join('')}</div>`;
}

async function newSession(agent = 'antigravity', resume = null, prefill = null) {
  if (typeof agent !== 'string' || !A[agent]) agent = 'antigravity';
  let selected = agent;
  modal(resume ? t('resume_session_title') : t('new_session_title'), `
    <div class="agent-picker">
      ${Object.entries(A).map(([k, a]) => `
        <button type="button" data-pick="${k}" style="--a:${a.color}" class="${selected === k ? 'selected' : ''}" ${resume ? 'disabled' : ''}>
          ${avatar(k)}<span>${esc(a.name)}</span>
        </button>`).join('')}
    </div>
    <form id="new-form">
      <label class="form-field">${esc(t('field_session_name'))}
        <input id="new-title" placeholder="${esc(t('field_session_placeholder'))}" value="${esc(resume?.title || '')}">
      </label>
      <label class="form-field">${esc(t('field_project_dir'))}
        <input id="new-cwd" list="project-options" value="${esc(resume?.cwd || prefill?.cwd || current?.cwd || homeDir)}" required>
        <datalist id="project-options">${projects.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
      </label>
      <div class="form-row">
        <label class="form-field" id="mode-field">${esc(t('field_permissions'))}
          <select id="new-mode">
            <option value="local">${esc(t('mode_local'))}</option>
            <option value="manual">${esc(t('mode_manual'))}</option>
            <option value="auto">${esc(t('mode_auto'))}</option>
            <option value="plan">${esc(t('mode_plan'))}</option>
            <option value="edit">${esc(t('mode_edit'))}</option>
          </select>
        </label>
        <label class="form-field">${esc(t('field_effort'))}
          <select id="new-effort">
            <option value="">${esc(t('effort_default'))}</option>
            <option>low</option>
            <option>medium</option>
            <option>high</option>
            <option>xhigh</option>
            <option>max</option>
          </select>
        </label>
      </div>
      <div id="claude-modes" hidden></div>
      <label class="form-field" id="model-field">${esc(t('field_model'))}
        <input id="new-model" placeholder="${esc(t('model_placeholder'))}">
      </label>
      <label class="check-field">
        <input id="new-worktree" type="checkbox" ${resume ? 'disabled' : ''}>
        ${esc(t('field_worktree'))}
      </label>
      <p class="form-help" id="agent-hint"></p>
      <div class="form-actions">
        <button class="btn accent" id="create-button" type="submit">${esc(resume ? t('btn_resume_session') : t('btn_start_session'))} →</button>
      </div>
    </form>`);

  const hints = {
    antigravity: t('hint_antigravity'),
    claude: t('hint_claude'),
    codex: t('hint_codex'),
    grok: t('hint_grok'),
    opencode: t('hint_opencode'),
    hermes: t('hint_hermes'),
    local: t('hint_local'),
    shell: t('hint_shell')
  };
  // Claude kennt einen geprüften Automatikmodus; darum stehen die Möglichkeiten hier mit einem Satz Erklärung.
  let claudeMode = resume?.mode && CLAUDE_MODES.some(m => m.id === resume.mode) ? resume.mode : (config?.claude?.mode || 'local');
  $('#claude-modes').innerHTML = claudeModeCards(claudeMode);
  $$('[data-cmode]').forEach(b => b.onclick = () => {
    claudeMode = b.dataset.cmode;
    window.DeckMotion?.haptic('tick');
    $$('[data-cmode]').forEach(x => { x.classList.toggle('is-on', x === b); x.setAttribute('aria-checked', String(x === b)); });
  });
  const running = sessions.filter(s => s.agent === 'claude' && s.state === 'running' && !s.archived).length;
  let modeTouched = false;
  $('#new-mode').onchange = () => { modeTouched = true; };
  const update = () => {
    if (!modeTouched) $('#new-mode').value = selected === 'local' ? 'manual' : 'local';   // kleine Modelle fragen lieber
    $('#new-effort').closest('.form-field').hidden = selected === 'local' || selected === 'shell';
    $$('[data-pick]').forEach(b => b.classList.toggle('selected', b.dataset.pick === selected));
    $('#mode-field').hidden = selected === 'claude';
    $('#claude-modes').hidden = selected !== 'claude';
    $('#agent-hint').textContent = selected === 'claude' && running >= 3 ? t('cm_many') : hints[selected] || '';
  };
  update();
  $$('[data-pick]').forEach(b => b.onclick = () => { selected = b.dataset.pick; update(); });
  $('#new-form').onsubmit = async e => {
    e.preventDefault();
    $('#create-button').disabled = true;
    try {
      const s = await post('/sessions', {
        agent: selected,
        cwd: $('#new-cwd').value,
        title: $('#new-title').value,
        mode: selected === 'claude' ? claudeMode : $('#new-mode').value,
        model: $('#new-model').value,
        effort: $('#new-effort').value,
        worktree: $('#new-worktree').checked,
        ...(resume ? { nativeId: resume.id } : {})
      });
      closeModal();
      await refresh();
      // Mitgenommenes steht im Eingabefeld bereit. Abgeschickt wird es nie von selbst.
      if (prefill?.draft) window.DeckChat?.composer?.seedDraft?.(s.id, prefill.draft(s.agent));
      selectSession(s, prefill?.draft ? { preferChat: true } : {});
      toast(t('toast_session_started'));
    } catch (err) {
      error(err);
      $('#create-button').disabled = false;
    }
  };
}

$('#new-side').onclick = () => newSession();
if ($('#new-welcome')) $('#new-welcome').onclick = () => newSession();

// Pixel-block mosaic wordmark for "AGENT DECK" using the 4 Agent Deck brand colors (blue, orange, teal, red)
(function renderMosaicWordmark() {
  const host = $('#mosaic-wordmark');
  if (!host) return;
  const COLORS = ['#3B82F6', '#FB923C', '#14B8A6', '#F43F5E'];
  const GLYPHS = {
    A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
    G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
    E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
    N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
    T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
    D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
    C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
    K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001']
  };
  const STEP = 10, SIZE = 8.4, RX = 1.35, ROW_GAP = 2, CHAR_GAP = 1;
  const lines = ['AGENT', 'DECK'];
  const rects = [];
  let maxCols = 0;
  lines.forEach((word, li) => {
    let colOffset = 0;
    const rowOffset = li * (7 + ROW_GAP);
    for (const ch of word) {
      const g = GLYPHS[ch];
      for (let r = 0; r < g.length; r++) {
        for (let c = 0; c < g[r].length; c++) {
          if (g[r][c] === '1') {
            const gx = colOffset + c;
            const gy = rowOffset + r;
            const ci = (gx + gy) % COLORS.length;
            const color = COLORS[ci];
            rects.push(`<rect class="m-px" x="${gx * STEP}" y="${gy * STEP}" width="${SIZE}" height="${SIZE}" rx="${RX}" fill="${color}"/>`);
          }
        }
      }
      colOffset += g[0].length + CHAR_GAP;
    }
    maxCols = Math.max(maxCols, colOffset - CHAR_GAP);
  });
  const totalW = (maxCols - 1) * STEP + SIZE;
  const totalH = (lines.length * 7 + (lines.length - 1) * ROW_GAP - 1) * STEP + SIZE;
  host.innerHTML = `<svg viewBox="0 0 ${totalW} ${totalH}" xmlns="http://www.w3.org/2000/svg">${rects.join('')}</svg>`;
})();

// Sterile calibrated optical-lattice background animation on #welcome
const welcomeBg = (function initWelcomeCanvas() {
  const canvas = $('#welcome-bg');
  const host = $('#welcome');
  if (!canvas || !host) return { sync() {} };
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return { sync() {} };

  const ACCENTS = [
    [59, 130, 246],  // cobalt
    [251, 146, 60],  // amber
    [20, 184, 166],  // teal
    [244, 63, 94]    // crimson
  ];
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let w = 0, h = 0, dpr = 1, raf = 0, lastFrame = 0, inViewport = true;
  let pulse = null; // { x, y, t }
  let timer = 0, clock = 0, restAt = 0, hero = null;

  function resize() {
    const r = host.getBoundingClientRect();
    if (!r.width || !r.height) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = Math.round(r.width);
    h = Math.round(r.height);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const el = $('.mosaic-title')?.getBoundingClientRect();
    hero = el && el.width > 10 && el.height > 10 ? { x: el.left - r.left + el.width * 0.5, y: el.top - r.top + el.height * 0.5, rx: el.width * 0.56 + 18, ry: el.height * 0.62 + 16 } : null;
  }

  function visible() {
    return inViewport && !document.hidden && !host.hidden &&
      !document.body.classList.contains('has-session') &&
      !document.body.classList.contains('deck-list');
  }

  function draw(now) {
    if (!w || !h) resize();
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);

    const t = now * 0.001;

    // Locate the mosaic hero so the lattice & sanctuary lock onto the real optical axes
    const hx = hero?.x ?? w * 0.5, hy = hero?.y ?? h * 0.36, hrx = hero?.rx ?? w * 0.38, hry = hero?.ry ?? 92;

    // Center-anchored architectural pitch: aligns major fiducial axes symmetrically with hero & 2x2 tile centers
    const pitch = w < 520 ? 23 : 26;
    const major = 4;
    const cx0 = Math.round(w * 0.5);
    const cy0 = Math.round(hy);
    const cMin = -Math.ceil(cx0 / pitch) - 1;
    const cMax = Math.ceil((w - cx0) / pitch) + 1;
    const rMin = -Math.ceil(cy0 / pitch) - 1;
    const rMax = Math.ceil((h - cy0) / pitch) + 1;

    // Whisper-subtle neutral studio luminance plane (zero colored glow, pure optical depth)
    const isLight = document.documentElement.dataset.theme === 'light';
    const baseRgb = isLight ? '17,17,24' : '242,242,240';
    const studio = ctx.createRadialGradient(hx, hy, 12, hx, hy, Math.max(w, h) * 0.72);
    studio.addColorStop(0, isLight ? 'rgba(17, 17, 24, 0.025)' : 'rgba(255, 255, 255, 0.028)');
    studio.addColorStop(0.55, isLight ? 'rgba(17, 17, 24, 0.008)' : 'rgba(255, 255, 255, 0.009)');
    studio.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = studio;
    ctx.fillRect(0, 0, w, h);

    // Symmetric 1-physical-pixel architectural drafting hairlines along major fiducial axes
    const hairline = 1 / dpr;
    const snap = v => Math.round(v * dpr) / dpr;
    ctx.fillStyle = isLight
      ? (dpr > 1 ? 'rgba(17, 17, 24, 0.055)' : 'rgba(17, 17, 24, 0.04)')
      : (dpr > 1 ? 'rgba(255, 255, 255, 0.048)' : 'rgba(255, 255, 255, 0.032)');
    for (let c = cMin; c <= cMax; c++) {
      if (c % major === 0) ctx.fillRect(snap(cx0 + c * pitch), 0, hairline, h);
    }
    for (let r = rMin; r <= rMax; r++) {
      if (r % major === 0) ctx.fillRect(0, snap(cy0 + r * pitch), w, hairline);
    }

    if (pulse && t - pulse.t > 2.4) pulse = null;

    const rx = Math.max(w * 0.64, 215);
    const ry = Math.max(h * 0.54, 265);
    const span = (cMax - cMin) + (rMax - rMin);
    const sweep1 = ((t * 0.095 + 0.28) % 1) * (span + 12) - 6 + cMin + rMin;
    const sweep2 = (1 - ((t * 0.062 + 0.65) % 1)) * (span + 12) - 6 + cMin + rMin;

    for (let r = rMin; r <= rMax; r++) {
      const y = cy0 + r * pitch;
      if (y < -4 || y > h + 4) continue;
      const ny = (y - h * 0.44) / ry;
      const ny2 = ny * ny;
      const shy = (y - hy) / hry;
      const shy2 = shy * shy;

      for (let c = cMin; c <= cMax; c++) {
        const x = cx0 + c * pitch;
        if (x < -4 || x > w + 4) continue;
        const nx = (x - w * 0.5) / rx;
        const env = Math.exp(-(nx * nx + ny2) * 0.4);
        if (env < 0.08) continue;

        const shx = (x - hx) / hrx;
        const heroDist = Math.sqrt(shx * shx + shy2);
        const heroMask = heroDist < 1 ? 0.14 + 0.86 * Math.pow(heroDist, 2.8) : 1;

        // Dual opposing serene diagonal wavefronts so the field breathes evenly at all times
        const diag = c * 0.88 + r * 0.66;
        const band1 = Math.exp(-Math.pow(diag - sweep1, 2) / 20);
        const band2 = Math.exp(-Math.pow(diag - sweep2, 2) / 28) * 0.48;
        const harm = 0.5 + 0.5 * Math.sin(c * 0.25 - r * 0.19 + t * 0.42) * Math.cos(c * 0.14 + r * 0.23 - t * 0.27);
        const crest = Math.max(0, harm - 0.54) / 0.46;

        let rip = 0;
        if (pulse) {
          const dt = t - pulse.t;
          const dist = Math.hypot(x - pulse.x, y - pulse.y);
          const front = dt * 210;
          const rBand = Math.exp(-Math.pow((dist - front) / 34, 2));
          rip = rBand * Math.exp(-dt * 1.45);
        }

        const energy = Math.min(1, band1 * 0.82 + band2 + crest * crest * 0.36 + rip);
        const isFiducial = (r % major === 0) && (c % major === 0);

        if (isFiducial) {
          const a = (0.11 + energy * 0.24) * env * (0.35 + 0.65 * heroMask);
          ctx.fillStyle = `rgba(${baseRgb},${a.toFixed(3)})`;
          const px = snap(x);
          const py = snap(y);
          ctx.fillRect(snap(px - 2.5), py, 5 + hairline, hairline);
          ctx.fillRect(px, snap(py - 2.5), hairline, 5 + hairline);
        } else if (energy > 0.62 && heroMask > 0.9 && (((c + r) & 1) === 0)) {
          // Spatial quadrant chromatic echo mirroring the 2x2 agent grid & 2x2 logo
          const qi = (y >= hy ? 2 : 0) + (x >= cx0 ? 1 : 0);
          const col = ACCENTS[qi];
          const a = (0.18 + (energy - 0.62) * 0.68) * env;
          ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},${a.toFixed(3)})`;
          ctx.fillRect(snap(x - 1), snap(y - 1), 2, 2);
        } else {
          // Sterile crisp monochrome lattice micro-square snapped to physical pixels
          const a = (0.068 + energy * 0.20) * env * heroMask;
          const sz = energy > 0.42 ? 2 : 1.5;
          ctx.fillStyle = `rgba(${baseRgb},${a.toFixed(3)})`;
          ctx.fillRect(snap(x - sz * 0.5), snap(y - sz * 0.5), sz, sz);
        }
      }
    }
  }

  // 15 Bilder je Sekunde genügen für die ruhige Welle. Nach 20 s ohne Berührung bleibt sie stehen und kostet nichts mehr.
  function loop(now) {
    raf = 0;
    if (!visible()) return;
    clock += Math.min(100, now - (lastFrame || now));
    lastFrame = now;
    draw(clock);
    if (now < restAt) timer = setTimeout(() => { timer = 0; raf = requestAnimationFrame(loop); }, 60);
  }
  function stop() { clearTimeout(timer); cancelAnimationFrame(raf); timer = raf = 0; }
  function sync() {
    if (!visible()) { stop(); return; }
    resize();
    if (reduceMotion?.matches || DeckMotion.prefs.calm) { stop(); draw(1200); return; }
    restAt = performance.now() + 20000;
    if (!raf && !timer) { lastFrame = 0; raf = requestAnimationFrame(loop); }
  }

  host.addEventListener('pointerdown', e => {
    if (reduceMotion?.matches || DeckMotion.prefs.calm) return;
    const r = host.getBoundingClientRect();
    pulse = { x: e.clientX - r.left, y: e.clientY - r.top, t: clock * 0.001 };
    sync();
  }, { passive: true });

  new ResizeObserver(() => {
    resize();
    if (visible()) draw(reduceMotion?.matches ? 1200 : clock);
  }).observe(host);
  if (typeof IntersectionObserver === 'function') {
    new IntersectionObserver(entries => {
      inViewport = entries.some(e => e.isIntersecting);
      sync();
    }, { threshold: 0.01 }).observe(host);
  }
  document.addEventListener('visibilitychange', sync);
  reduceMotion?.addEventListener?.('change', sync);
  requestAnimationFrame(sync);
  return { sync };
})();

async function quickStartSession(agent) {
  if (agent === 'local') {
    const v = await data('/local/').catch(() => null);
    return v && !v.models.some(m => m.task === 'chat') ? openLocal({ task: 'chat' }) : startLocal();
  }
  const cwd = localStorage.getItem('deck-last-cwd-' + agent) || localStorage.getItem('deck-last-cwd') || current?.cwd || homeDir;
  try {
    DeckMotion.haptic('click');
    toast(t('starting_in', { name: A[agent].name, path: shortPath(cwd) }));
    const s = await post('/sessions', { agent, cwd, mode: agent === 'claude' ? (config?.claude?.mode || 'local') : 'local' });
    await refresh();
    selectSession(s);
  } catch (err) {
    error(err);
    newSession(agent);
  }
}

function renderAgentGrid() {
  $('#agent-grid').innerHTML = Object.entries(A).map(([k, a]) => `
  <button class="agent-tile${a.usage === false ? ' no-usage' : ''}" data-new="${k}" style="--a:${a.color}">
    <span class="tile-opts" role="button" tabindex="0" aria-label="${esc(t('tile_opts_title'))}" title="${esc(t('tile_opts_title'))}">⋯</span>
    <div class="tile-body">
      ${avatar(k)}
      <div class="tile-meta">
        <strong>${a.name}</strong>
        <div class="tile-subrow">
          <small>${a.vendor}</small>
          <span class="tile-live" hidden title="${esc(t('tile_live_title'))}"><i aria-hidden="true"></i><span>0</span></span>
        </div>
      </div>
    </div>${a.usage === false ? '' : `
    <div class="tile-usage" data-usage="${k}" aria-label="${esc(a.name)}">
      <div class="usage-row">
        <span class="usage-lbl">${esc(t('usage_weekly'))}</span>
        <div class="usage-bar na loading" data-bar="weekly">
          <div class="usage-fill"></div>
          <span class="usage-pct">…</span>
        </div>
        <span class="usage-reset na" data-reset="weekly">—</span>
      </div>
      <div class="usage-row">
        <span class="usage-lbl">${esc(t('usage_5h'))}</span>
        <div class="usage-bar na loading" data-bar="fiveHour">
          <div class="usage-fill"></div>
          <span class="usage-pct">…</span>
        </div>
        <span class="usage-reset na" data-reset="fiveHour">—</span>
      </div>
    </div>`}
  </button>`).join('');
  $$('[data-new]').forEach(b => {
    const k = b.dataset.new;
    let holdTimer = 0, held = false;
    const clearHold = () => { clearTimeout(holdTimer); holdTimer = 0; };
    b.addEventListener('pointerdown', e => {
      if (e.target.closest('.tile-live') || e.target.closest('.tile-opts')) return;
      held = false;
      clearHold();
      holdTimer = setTimeout(() => {
        held = true;
        DeckMotion.haptic('click');
        newSession(k);
      }, 460);
    });
    b.addEventListener('pointerup', clearHold);
    b.addEventListener('pointerleave', clearHold);
    b.addEventListener('pointercancel', clearHold);
    b.onclick = e => {
      clearHold();
      if (held) { held = false; return; }
      if (e.target.closest('.tile-opts')) {
        e.stopPropagation();
        DeckMotion.haptic('click');
        newSession(k);
        return;
      }
      if (e.target.closest('.tile-live') && b.classList.contains('is-running')) {
        e.stopPropagation();
        DeckMotion.haptic('click');
        list = 'active';
        filter = k;
        $$('.side-tabs button').forEach(x => x.classList.toggle('active', x.dataset.list === 'active'));
        renderFilters();
        renderSessions();
        document.body.classList.add('deck-list');
        welcomeBg.sync();
        return;
      }
      if (uiPrefs.quickStart && online) quickStartSession(k);
      else newSession(k);
    };
  });
  if (lastUsagePayload) applyUsage(lastUsagePayload);
}

let usagePollTimer = 0, lastUsagePayload = null;
function formatResetHours(resetAtMs, fallbackText, baseMs) {
  let targetMs = typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > 0 ? resetAtMs : null;
  if (targetMs === null && fallbackText) {
    const rel = String(fallbackText).trim().replace(/^in\s+/i, '');
    if (/^(?:\d+\s*[wdhms]\s*)+$/i.test(rel)) {
      let sec = 0;
      for (const [, num, unit] of rel.matchAll(/(\d+)\s*([wdhms])/gi)) {
        const v = Number(num), u = unit.toLowerCase();
        if (u === 'w') sec += v * 7 * 86400;
        else if (u === 'd') sec += v * 86400;
        else if (u === 'h') sec += v * 3600;
        else if (u === 'm') sec += v * 60;
        else if (u === 's') sec += v;
      }
      targetMs = (baseMs || Date.now()) + sec * 1000;
    }
  }
  if (targetMs === null) return null;
  const hrs = Math.max(0, (targetMs - Date.now()) / 3600000);
  if (hrs <= 0.02) return '0h';
  if (hrs >= 10) return Math.round(hrs) + 'h';
  const rounded = Math.round(hrs * 10) / 10;
  return (rounded % 1 === 0 ? String(Math.round(rounded)) : rounded.toFixed(1)) + 'h';
}

function applyUsage(payload) {
  lastUsagePayload = payload;
  const agents = payload?.agents || {};
  for (const k of Object.keys(A)) {
    const box = $(`[data-usage="${k}"]`);
    if (!box) continue;
    const u = agents[k] || {};
    const baseMs = u.updatedAt || payload?.updatedAt || Date.now();
    for (const [field, resetField, resetAtField] of [['weekly', 'weeklyReset', 'weeklyResetAt'], ['fiveHour', 'fiveHourReset', 'fiveHourResetAt']]) {
      const bar = box.querySelector(`[data-bar="${field}"]`);
      const resetEl = box.querySelector(`[data-reset="${field}"]`);
      if (!bar) continue;
      const fill = bar.querySelector('.usage-fill');
      const pctEl = bar.querySelector('.usage-pct');
      const val = typeof u[field] === 'number' && Number.isFinite(u[field]) ? Math.max(0, Math.min(100, Math.round(u[field]))) : null;
      bar.classList.remove('na', 'low', 'mid', 'narrow', 'loading');
      if (val === null) {
        bar.classList.add('na');
        if (payload?.refreshing && !u.ok) bar.classList.add('loading');
        fill.style.width = '0%';
        pctEl.textContent = payload?.refreshing && !u.ok ? '…' : '—';
        bar.title = '';
      } else {
        fill.style.width = val + '%';
        pctEl.textContent = val + '%';
        if (val <= 15) bar.classList.add('low');
        else if (val <= 35) bar.classList.add('mid');
        if (val > 0 && val < 25) bar.classList.add('narrow');
        bar.title = u[resetField] ? t('usage_reset', { val: u[resetField] }) : '';
      }
      if (resetEl) {
        const hoursText = val === null ? null : formatResetHours(u[resetAtField], u[resetField], baseMs);
        resetEl.textContent = hoursText || '—';
        resetEl.classList.toggle('na', !hoursText);
        resetEl.title = u[resetField] ? t('usage_reset', { val: u[resetField] }) : '';
      }
    }
  }
}
setInterval(() => {
  if (!document.hidden && !$('#welcome').hidden && lastUsagePayload) applyUsage(lastUsagePayload);
}, 60000);

async function loadUsage(force = false) {
  if (!cfg.token) return;
  clearTimeout(usagePollTimer);
  const btn = $('#refresh-usage');
  if (force) {
    if (btn) { btn.classList.remove('done'); btn.classList.add('spinning'); }
    $$('.usage-bar').forEach(b => b.classList.add('loading'));
  }
  try {
    const res = await data('/usage' + (force ? '?refresh=1' : ''), { signal: AbortSignal.timeout(force ? 125000 : 10000) });
    applyUsage(res);
    if (btn) btn.classList.toggle('spinning', !!res.refreshing);
    if (force && btn) {
      btn.classList.add('done');
      setTimeout(() => btn.classList.remove('done'), 750);
    }
    if (res.refreshing && !force) {
      usagePollTimer = setTimeout(() => loadUsage(false), 3500);
    }
  } catch {
    if (btn) btn.classList.remove('spinning');
    $$('.usage-bar.loading').forEach(b => b.classList.remove('loading'));
  } finally {
    if (force && btn) btn.classList.remove('spinning');
  }
}
if ($('#refresh-usage')) {
  $('#refresh-usage').onclick = () => {
    DeckMotion.haptic('click');
    loadUsage(true);
  };
}

if ($('#import-live')) $('#import-live').onclick = async () => {
  try {
    const s = await post('/import');
    await refresh();
    document.body.classList.add('deck-list');
    syncPresence();
    toast(s.length ? t('toast_imported', { count: s.length }) : t('toast_no_tmux'));
  } catch (e) { error(e); }
};

$('#terminal-bottom').onclick = () => termStyle === 'smart' ? dt.jumpLive() : term.scrollToBottom();

function currentTermFontSize() {
  return termStyle === 'smart' ? dt.fontSize : fontSize;
}
function stepTermFont(delta) {
  if (termStyle === 'smart') { dt.setFont(delta); terminalSize(); dt.refresh(true); return currentTermFontSize(); }
  fontSize = Math.max(8, Math.min(24, fontSize + delta));
  term.options.fontSize = fontSize;
  localStorage.setItem('deck-font', fontSize);
  fit.fit();
  return fontSize;
}
function toggleTermStyle() {
  termStyle = termStyle === 'smart' ? 'classic' : 'smart';
  localStorage.setItem('deck-term-mode', termStyle);
  applyTermStyle();
  requestAnimationFrame(() => { syncTerminal(); if (termStyle === 'classic') term.refresh(0, term.rows - 1); });
  toast(termStyle === 'smart' ? t('toast_term_smart') : t('toast_term_classic'));
}
function requestTerminalResync() {
  if (!current || ws?.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'resync' }));
  toast(t('toast_term_sync'));
}

if ($('#font-up')) $('#font-up').onclick = () => stepTermFont(1);
if ($('#font-down')) $('#font-down').onclick = () => stepTermFont(-1);

$('#find-terminal').onclick = () => {
  modal(t('find_title'), `
    <form id="find-form">
      <label class="form-field">${esc(t('find_query'))}<input id="find-query" autofocus></label>
      <label class="check-field"><input id="find-case" type="checkbox">${esc(t('find_case'))}</label>
      <div class="form-actions">
        <button class="btn" id="find-prev" type="button">${esc(t('find_prev'))}</button>
        <button class="btn accent" type="submit">${esc(t('find_next'))}</button>
      </div>
    </form>`);
  const find = prev => {
    const q = $('#find-query').value;
    const opts = { caseSensitive: $('#find-case').checked };
    const ok = termStyle === 'smart'
      ? dt.find(q, { caseSensitive: opts.caseSensitive, previous: prev })
      : prev ? search.findPrevious(q, opts) : search.findNext(q, opts);
    if (!ok) toast(t('toast_no_match'));
  };
  $('#find-form').onsubmit = e => { e.preventDefault(); find(false); };
  $('#find-prev').onclick = () => find(true);
};

function resolveChatLocalPath(href, { allowRelative = false } = {}) {
  if (typeof href !== 'string') return null;
  let raw = href.trim();
  if (!raw || /^(?:https?|mailto|javascript|data|blob):/i.test(raw)) return null;
  let lines = '';
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    const frag = raw.slice(hashIdx + 1);
    if (/^L?\d+(?:-L?\d+)?$/i.test(frag)) lines = frag;
    raw = raw.slice(0, hashIdx);
  }
  if (/^file:\/\//i.test(raw)) {
    try { raw = decodeURIComponent(raw.replace(/^file:\/\//i, '')); } catch { raw = raw.replace(/^file:\/\//i, ''); }
  } else if (raw.startsWith('~/')) {
    raw = homeDir + raw.slice(1);
  } else if (!raw.startsWith('/')) {
    if (!allowRelative || !current?.cwd) return null;
    raw = current.cwd.replace(/\/$/, '') + '/' + raw.replace(/^\.\//, '');
  }
  if (!raw.startsWith('/')) return null;
  return { path: raw, lines };
}

function alertLabel(kind) {
  return t('alert_' + kind);
}

const chatMd = new marked.Marked({
  gfm: true,
  breaks: true,
  renderer: {
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const local = resolveChatLocalPath(href, { allowRelative: false });
      if (local) {
        const loc = local.lines ? `<span class="file-loc">${esc(local.lines)}</span>` : '';
        return `<a class="chat-file-link" href="#file" data-file-path="${esc(local.path)}"${local.lines ? ` data-file-lines="${esc(local.lines)}"` : ''}${title ? ` title="${esc(title)}"` : ''}>${inner}${loc}</a>`;
      }
      const safeHref = typeof href === 'string' ? href : '#';
      return `<a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${esc(title)}"` : ''}>${inner}</a>`;
    },
    image({ href, title, text }) {
      const raw = String(href || '').trim();
      const alt = String(text || '').trim();
      const local = resolveChatLocalPath(raw, { allowRelative: true });
      if (local) {
        const base = local.path.split('/').pop() || 'Bild';
        const cap = alt && alt !== base ? alt : base;
        return `<figure class="chat-figure"><button type="button" class="chat-img-btn" data-local-img="${esc(local.path)}" data-img-name="${esc(base)}"${title ? ` title="${esc(title)}"` : ''}><img alt="${esc(alt || base)}" loading="lazy"><span class="chat-img-cap">${esc(cap)}</span></button></figure>`;
      }
      if (/^(?:https?:\/\/|data:image\/)/i.test(raw)) {
        return `<figure class="chat-figure"><button type="button" class="chat-img-btn" data-src-img="${esc(raw)}" data-img-name="${esc(alt || 'Bild')}"${title ? ` title="${esc(title)}"` : ''}><img src="${esc(raw)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer">${alt ? `<span class="chat-img-cap">${esc(alt)}</span>` : ''}</button></figure>`;
      }
      return alt ? `<span>${esc(alt)}</span>` : '';
    },
    blockquote({ tokens }) {
      const body = this.parser.parse(tokens);
      const m = body.match(/^<p>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s+)/i);
      if (m) {
        const kind = m[1].toLowerCase();
        const rest = '<p>' + body.slice(m[0].length);
        return `<blockquote class="md-alert md-alert-${kind}"><div class="md-alert-title">${esc(alertLabel(kind))}</div>${rest}</blockquote>`;
      }
      return `<blockquote>${body}</blockquote>`;
    }
  }
});

function markdown(text) {
  return DOMPurify.sanitize(chatMd.parse(String(text || '')), {
    FORBID_TAGS: ['iframe', 'object', 'embed', 'form', 'style', 'script'],
    FORBID_ATTR: ['style'],
    ADD_ATTR: ['target', 'rel', 'loading', 'referrerpolicy', 'data-file-path', 'data-file-lines', 'data-local-img', 'data-src-img', 'data-img-name'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto):|data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,|#)/i
  });
}

let lastChatLiveState = '';
function updateChatLive() {
  const bar = $('#chat-live-bar');
  if (!bar) return;
  if (!current || view !== 'chat' || (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.())) { bar.hidden = true; return; }
  const st = sessionLiveState(current);
  if (lastChatLiveState === 'working' && st !== 'working') {
    refreshChat();
  }
  lastChatLiveState = st;
  if (st !== 'working' && st !== 'input') {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const detail = current.liveStatus || current.liveDetail || '';
  const name = A[current.agent]?.name || current.agent;
  bar.hidden = false;
  bar.className = 'chat-live-bar state-' + st;
  bar.style.setProperty('--a', A[current.agent]?.color || 'var(--teal)');
  if (st === 'input') {
    bar.innerHTML = `
      <i class="s-dot input" aria-hidden="true"></i>
      <span class="chat-live-text"><strong>${esc(t('chat_waiting_input', { name }))}</strong>${detail ? `<span class="chat-live-sub">${esc(detail)}</span>` : ''}</span>
      <button type="button" class="chat-live-jump" id="chat-jump-term">${esc(t('chat_jump_term'))}</button>`;
    const jmp = $('#chat-jump-term');
    if (jmp) jmp.onclick = () => setView('terminal');
  } else {
    bar.innerHTML = `
      <i class="s-dot working" aria-hidden="true"></i>
      <span class="chat-live-text"><strong>${esc(t('chat_working', { name }))}</strong>${detail ? `<span class="chat-live-sub">${esc(detail)}</span>` : ''}</span>`;
  }
}

function summarizeStepsGroup(steps) {
  const counts = { read: 0, edit: 0, cmd: 0, search: 0, web: 0, agent: 0, reasoning: 0, other: 0 };
  const toolSteps = [];
  for (const s of steps) {
    if (s.role === 'reasoning') { counts.reasoning++; continue; }
    if (s.role === 'system') continue;
    toolSteps.push(s);
    const k = s.kind || 'other';
    if (k in counts) counts[k]++;
    else counts.other++;
  }
  if (toolSteps.length === 1 && !counts.reasoning) {
    return toolSteps[0].summary || toolSteps[0].name || t('step_action_one');
  }
  const parts = [];
  if (counts.read) parts.push(counts.read === 1 ? t('step_read_one') : t('step_read_many', { n: counts.read }));
  if (counts.edit) parts.push(counts.edit === 1 ? t('step_edit_one') : t('step_edit_many', { n: counts.edit }));
  if (counts.cmd) parts.push(counts.cmd === 1 ? t('step_cmd_one') : t('step_cmd_many', { n: counts.cmd }));
  if (counts.search) parts.push(counts.search === 1 ? t('step_search_one') : t('step_search_many', { n: counts.search }));
  if (counts.web) parts.push(counts.web === 1 ? t('step_web_one') : t('step_web_many', { n: counts.web }));
  if (counts.agent) parts.push(counts.agent === 1 ? t('step_agent_one') : t('step_agent_many', { n: counts.agent }));
  if (counts.other) parts.push(counts.other === 1 ? t('step_action_one') : t('step_action_many', { n: counts.other }));
  if (!parts.length && counts.reasoning) return t('step_thought');
  if (counts.reasoning && parts.length <= 2) return t('step_thought_with', { parts: parts.join(', ') });
  if (parts.length > 3) return t('step_count_many', { n: toolSteps.length, parts: parts.slice(0, 2).join(', ') });
  return parts.join(' · ') || t('step_count_plain', { n: steps.length });
}

function stripEmbeddedImages(text, images) {
  if (!Array.isArray(images) || !images.length) return [];
  const src = String(text || '');
  return images.filter(img => {
    if (!img) return false;
    if (img.path && src.includes('](') && (src.includes(img.path) || src.includes(encodeURI(img.path)))) {
      const escaped = img.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp('!\\[[^\\]]*\\]\\((?:file://)?' + escaped, 'i').test(src)) return false;
    }
    return true;
  });
}

function cleanUserMediaText(text, images) {
  let out = String(text || '');
  if (!Array.isArray(images) || !images.length) return out;
  for (const img of images) {
    if (img?.path && img.path.includes('/uploads/')) {
      out = out.split(img.path).join('').trim();
    }
  }
  return out;
}

function buildChatBlocks(rawMessages, query) {
  const q = String(query || '').trim().toLowerCase();
  const blocks = [];
  let pendingSteps = [];

  const flushSteps = () => {
    if (!pendingSteps.length) return;
    blocks.push({ kind: 'steps', steps: pendingSteps });
    pendingSteps = [];
  };

  const pushMedia = imgs => {
    if (!imgs || !imgs.length) return;
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === 'media') {
      const seen = new Set(prev.images.map(x => x.path || (x.dataUrl || '').slice(0, 120)));
      for (const img of imgs) {
        const key = img.path || (img.dataUrl || '').slice(0, 120);
        if (key && !seen.has(key)) { seen.add(key); prev.images.push(img); }
      }
      return;
    }
    blocks.push({ kind: 'media', images: [...imgs] });
  };

  for (const m of rawMessages) {
    if (['tool', 'reasoning', 'system'].includes(m.role)) {
      if (m.images?.length) {
        flushSteps();
        pushMedia(m.images);
      }
      if (!q || (m.summary || m.text || m.name || '').toLowerCase().includes(q)) {
        pendingSteps.push(m);
      }
      continue;
    }
    if (m.role === 'media') {
      if (!q && m.images?.length) {
        flushSteps();
        pushMedia(m.images);
      }
      continue;
    }
    if (q && !(m.text || '').toLowerCase().includes(q)) continue;
    flushSteps();
    if (m.role === 'assistant') {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'assistant') {
        prev.text = [prev.text, m.text].filter(Boolean).join('\n\n');
        if (m.images?.length) {
          prev.images = [...(prev.images || []), ...m.images];
        }
        continue;
      }
    }
    blocks.push({ kind: m.role, text: m.text || '', images: m.images ? [...m.images] : [], time: m.time });
  }
  flushSteps();
  return blocks;
}

function renderGalleryHTML(images) {
  if (!Array.isArray(images) || !images.length) return '';
  const seen = new Set();
  const items = [];
  for (const img of images) {
    const key = img?.blob ? ('blob:' + img.blob) : (img?.path || (img?.dataUrl || '').slice(0, 120));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const name = img.name || (img.path ? img.path.split('/').pop() : 'Bild');
    if (img.blob) {
      items.push(`<figure class="chat-figure"><button type="button" class="chat-img-btn" data-blob="${esc(img.blob)}"${img.path ? ` data-local-img="${esc(img.path)}"` : ''} data-img-name="${esc(name)}"><img alt="${esc(name)}" loading="lazy"><span class="chat-img-cap">${esc(name)}</span></button></figure>`);
    } else if (img.path) {
      items.push(`<figure class="chat-figure"><button type="button" class="chat-img-btn" data-local-img="${esc(img.path)}" data-img-name="${esc(name)}"><img alt="${esc(name)}" loading="lazy"><span class="chat-img-cap">${esc(name)}</span></button></figure>`);
    } else if (img.dataUrl && /^(?:data:image\/|https?:\/\/)/i.test(img.dataUrl)) {
      items.push(`<figure class="chat-figure"><button type="button" class="chat-img-btn" data-src-img="${esc(img.dataUrl)}" data-img-name="${esc(name)}"><img src="${esc(img.dataUrl)}" alt="${esc(name)}" loading="lazy" referrerpolicy="no-referrer"></button></figure>`);
    }
  }
  if (!items.length) return '';
  return `<div class="chat-gallery${items.length > 1 ? ' multi' : ''}">${items.join('')}</div>`;
}

function syncChatStepsToggle() {
  const btn = $('#toggle-chat-steps');
  if (!btn) return;
  btn.classList.toggle('active', !!uiPrefs.chatSteps);
  btn.setAttribute('aria-pressed', uiPrefs.chatSteps ? 'true' : 'false');
}

async function refreshChat() {
  if (!current || polling) return;
  polling = true;
  const active = current.id;
  try {
    const t = await data(sid() + '/transcript');
    if (active !== current?.id) return;
    if (chatBefore === null) chatBefore = t.pagination?.before || 0;
    const combined = new Map([...chatOlder, ...t.messages].map(m => [m.id, m]));
    chatData = { ...t, messages: [...combined.values()] };
    renderChat();
  } catch (e) {
    if (view === 'chat') $('#chat-note').textContent = e.message;
  } finally {
    polling = false;
  }
}

function renderChat() {
  if (!chatData) return;
  const _t0 = perfHud.enabled ? performance.now() : 0;
  syncChatStepsToggle();
  const q = $('#chat-search').value.toLowerCase();
  const showSteps = !!uiPrefs.chatSteps;
  const sig = JSON.stringify([chatData.messages, q, showSteps, current?.agent]);
  if (sig === chatSignature) { updateChatLive(); return; }
  chatSignature = sig;
  const chatView = $('#chat-view');
  const atBottom = chatView.scrollHeight - chatView.scrollTop - chatView.clientHeight < 64;
  const blocks = buildChatBlocks(chatData.messages, q);
  const copyTexts = [];
  const agentColor = A[current.agent]?.color || 'var(--teal)';
  const agentName = A[current.agent]?.name || current.agent;

  const html = blocks.map(b => {
    if (b.kind === 'steps') {
      const label = summarizeStepsGroup(b.steps);
      const listHtml = b.steps.map(s => {
        const icon = s.role === 'reasoning' ? '✦' : s.kind === 'read' ? '▤' : s.kind === 'edit' ? '✎' : s.kind === 'cmd' ? '›' : s.kind === 'search' ? '⌕' : s.kind === 'web' ? '◎' : '•';
        const title = s.summary || (s.role === 'reasoning' ? t('step_thought') : s.name || t('step_action_one'));
        const detail = String(s.text || '').trim();
        if (detail && detail !== title && (s.role === 'reasoning' || detail.length > 2)) {
          return `<details class="step-item"><summary><span class="step-ico" aria-hidden="true">${icon}</span><span class="step-title">${esc(title)}</span></summary><pre>${esc(detail.slice(0, 2500))}</pre></details>`;
        }
        return `<div class="step-item static"><span class="step-ico" aria-hidden="true">${icon}</span><span class="step-title">${esc(title)}</span></div>`;
      }).join('');
      return `<div class="message chat-steps-wrap" style="--a:${agentColor}"><details class="chat-steps"${showSteps ? ' open' : ''}><summary><span class="steps-dot" aria-hidden="true"></span><span class="steps-label">${esc(label)}</span><span class="steps-chev" aria-hidden="true">▸</span></summary><div class="steps-list">${listHtml}</div></details></div>`;
    }
    if (b.kind === 'media') {
      return `<div class="message chat-media-msg" style="--a:${agentColor}">${renderGalleryHTML(b.images)}</div>`;
    }
    if (b.kind === 'user') {
      const ci = copyTexts.push(b.text) - 1;
      const cleanTxt = cleanUserMediaText(b.text, b.images);
      const extraImgs = stripEmbeddedImages(cleanTxt, b.images);
      return `<article class="message user" style="--a:${agentColor}">
        <div class="user-bubble">
          ${cleanTxt ? `<div class="message-md">${markdown(cleanTxt)}</div>` : ''}
          ${renderGalleryHTML(extraImgs)}
          ${b.text ? `<button type="button" class="msg-copy" data-copy="${ci}" aria-label="${esc(t('chat_copy'))}" title="${esc(t('chat_copy'))}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>` : ''}
        </div>
      </article>`;
    }
    const ci = copyTexts.push(b.text) - 1;
    const extraImgs = stripEmbeddedImages(b.text, b.images);
    return `<article class="message assistant" style="--a:${agentColor}">
      <div class="message-head">
        <span class="msg-agent-dot" aria-hidden="true"></span>
        <span>${esc(agentName)}</span>
        <button type="button" class="msg-copy" data-copy="${ci}" aria-label="${esc(t('chat_copy'))}" title="${esc(t('chat_copy'))}"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button>
      </div>
      <div class="message-md">${markdown(b.text)}</div>
      ${renderGalleryHTML(extraImgs)}
    </article>`;
  }).join('');

  $('#chat-messages').innerHTML =
    (chatBefore > 0 ? `<button class="btn small chat-older-btn" id="load-older">${esc(t('chat_older_btn'))}</button>` : '') +
    (html || `<div class="chat-empty">${esc(q ? t('chat_empty_search') : t('chat_empty'))}</div>`);

  // Codeblöcke mit Sprach-Header & Kopieren-Button
  $$('#chat-messages .message-md pre').forEach(pre => {
    const code = pre.querySelector('code');
    const langMatch = (code?.className || '').match(/language-([\w+-]+)/);
    const lang = langMatch ? langMatch[1] : 'code';
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-head';
    head.innerHTML = `<span>${esc(lang)}</span><button type="button">${esc(t('chat_copy'))}</button>`;
    const copyBtn = head.querySelector('button');
    copyBtn.onclick = () => {
      copy(code ? code.textContent : pre.textContent);
      copyBtn.textContent = t('chat_copied');
      copyBtn.classList.add('copied');
      setTimeout(() => { copyBtn.textContent = t('chat_copy'); copyBtn.classList.remove('copied'); }, 1500);
    };
    pre.parentNode.insertBefore(wrap, pre);
    wrap.append(head, pre);
  });

  // Tabellen horizontal scrollbar verpacken
  $$('#chat-messages .message-md table').forEach(tbl => {
    if (tbl.parentElement?.classList.contains('md-table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    tbl.parentNode.insertBefore(wrap, tbl);
    wrap.append(tbl);
  });

  // Lokale Bilder authentifiziert laden + Lightbox binden
  $$('#chat-messages [data-blob]').forEach(btn => {
    const blob = btn.dataset.blob;
    const p = btn.dataset.localImg || '';
    const name = btn.dataset.imgName || (p ? p.split('/').pop() : 'Bild');
    const img = btn.querySelector('img');
    const fig = btn.closest('.chat-figure');
    fetchChatBlob(current.id, blob).then(url => {
      if (img) {
        img.src = url;
        img.onload = () => {
          fig?.classList.add('loaded');
          if (atBottom) chatView.scrollTop = chatView.scrollHeight;
        };
      }
    }).catch(() => {
      fig?.remove();
    });
    btn.onclick = () => {
      if (window.DeckChat?.media?.openSessionImage) {
        window.DeckChat.media.openSessionImage(current.id, { blob, path: p, name });
      } else if (p) {
        openFile({ path: p, name, mime: 'image/unknown' });
      }
    };
  });
  $$('#chat-messages [data-local-img]:not([data-blob])').forEach(btn => {
    const p = btn.dataset.localImg;
    const name = btn.dataset.imgName || p.split('/').pop() || 'Bild';
    const img = btn.querySelector('img');
    const fig = btn.closest('.chat-figure');
    fileBlob({ path: p, name }).then(url => {
      if (img) {
        img.src = url;
        img.onload = () => {
          fig?.classList.add('loaded');
          if (atBottom) chatView.scrollTop = chatView.scrollHeight;
        };
      }
    }).catch(() => {
      fig?.remove();
    });
    btn.onclick = () => openFile({ path: p, name, mime: 'image/unknown' });
  });
  $$('#chat-messages [data-src-img]').forEach(btn => {
    const src = btn.dataset.srcImg;
    const name = btn.dataset.imgName || 'Bild';
    const img = btn.querySelector('img');
    const fig = btn.closest('.chat-figure');
    if (img) {
      if (img.complete) fig?.classList.add('loaded');
      else img.onload = () => { fig?.classList.add('loaded'); if (atBottom) chatView.scrollTop = chatView.scrollHeight; };
      img.onerror = () => fig?.remove();
    }
    btn.onclick = () => {
      modal(name, `<img class="lightbox" src="${esc(src)}" alt="${esc(name)}">`);
    };
  });

  if ($('#load-older')) {
    $('#load-older').onclick = async () => {
      try {
        const part = await data(sid() + '/transcript?before=' + chatBefore);
        chatBefore = part.pagination?.before || 0;
        chatOlder = [...part.messages, ...chatData.messages];
        chatData = { ...chatData, messages: chatOlder };
        chatSignature = '';
        renderChat();
      } catch (e) { error(e); }
    };
  }
  $$('#chat-messages [data-copy]').forEach(b => b.onclick = () => copy(copyTexts[Number(b.dataset.copy)] || ''));
  $$('#chat-messages a').forEach(a => a.onclick = e => {
    e.preventDefault();
    const fp = a.dataset.filePath;
    if (fp) { openFile({ path: fp, name: fp.split('/').pop() || fp }); return; }
    const href = a.getAttribute('href');
    if (href?.startsWith(homeDir + '/') || href?.startsWith('/storage/')) openFile({ path: href, name: href.split('/').pop() });
    else if (href && href !== '#file') openURL(a.href);
  });

  updateChatLive();
  $('#chat-note').textContent = chatData.usage?.model ? chatData.usage.model : '';
  if (atBottom) chatView.scrollTop = chatView.scrollHeight;
  if (perfHud.enabled) perfHud.recordRender(performance.now() - _t0);
}
if ($('#toggle-chat-steps')) {
  $('#toggle-chat-steps').onclick = () => {
    DeckMotion.haptic('click');
    uiPrefs.chatSteps = !uiPrefs.chatSteps;
    saveUiPrefs();
    syncChatStepsToggle();
    if (window.DeckChat?.isActiveForCurrent?.()) {
      window.DeckChat.onStepsPrefChanged?.();
      return;
    }
    chatSignature = '';
    renderChat();
  };
}
$('#chat-search').oninput = () => {
  if (window.DeckChat?.isActiveForCurrent?.()) {
    window.DeckChat.onSearch?.($('#chat-search').value);
    return;
  }
  renderChat();
};
$('#chat-search').addEventListener('keydown', e => {
  if (e.key === 'Enter' && window.DeckChat?.isActiveForCurrent?.()) {
    e.preventDefault();
    window.DeckChat.onSearchSubmit?.($('#chat-search').value);
  }
});

async function fileBlob(f) {
  const hasMtime = f && f.modified !== undefined && f.modified !== null && f.modified !== '';
  if (!hasMtime) {
    const r = await api(sid() + '/file?path=' + encodeURIComponent(f.path));
    const url = URL.createObjectURL(await r.blob());
    transientBlobURLs.push(url);
    if (transientBlobURLs.length > 40) {
      URL.revokeObjectURL(transientBlobURLs.shift());
    }
    return url;
  }
  const key = current.id + ':' + f.path + ':' + f.modified + ':' + (f.size ?? '');
  if (blobURLs.has(key)) return blobURLs.get(key);
  const r = await api(sid() + '/file?path=' + encodeURIComponent(f.path));
  const url = URL.createObjectURL(await r.blob());
  blobURLs.set(key, url);
  if (blobURLs.size > 100) {
    const first = blobURLs.keys().next().value;
    URL.revokeObjectURL(blobURLs.get(first));
    blobURLs.delete(first);
  }
  return url;
}

async function fetchChatBlob(sessionId, sha1) {
  const sidStr = String(sessionId || current?.id || '');
  const hash = String(sha1 || '');
  if (!sidStr || !/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid blob reference');
  const key = sidStr + ':' + hash;
  if (chatBlobURLs.has(key)) {
    const existing = chatBlobURLs.get(key);
    chatBlobURLs.delete(key);
    chatBlobURLs.set(key, existing);
    return existing;
  }
  const r = await api('/sessions/' + encodeURIComponent(sidStr) + '/chat/blob/' + hash);
  const url = URL.createObjectURL(await r.blob());
  chatBlobURLs.set(key, url);
  if (chatBlobURLs.size > 120) {
    const first = chatBlobURLs.keys().next().value;
    URL.revokeObjectURL(chatBlobURLs.get(first));
    chatBlobURLs.delete(first);
  }
  return url;
}

function size(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? Math.round(n / 1024) + ' KB' : n + ' B'; }

let artifactsSig = '';
async function refreshArtifacts() {
  if (!current) return;
  const active = current.id;
  try {
    const items = await data(sid() + '/artifacts');
    if (current?.id !== active) return;
    const sig = active + '|' + items.map(f => `${f.path}:${f.modified}:${f.size}`).join(',');
    if (sig === artifactsSig) return;
    artifactsSig = sig;
    $('#artifact-list').innerHTML = items.map((f, i) => `
      <button class="artifact" data-artifact="${i}">
        ${f.mime.startsWith('image/') ? `<img data-thumb="${i}" alt="${esc(f.name)}" loading="lazy">` : `<div class="placeholder">${esc(f.name.split('.').pop().toUpperCase())}</div>`}
        <span>${esc(f.name)}</span>
      </button>`).join('') || `<p class="dim small-text">${esc(t('files_empty_artifacts'))}</p>`;
    $$('[data-artifact]').forEach(b => b.onclick = () => openFile(items[Number(b.dataset.artifact)]));
    const images = items.filter(f => f.mime.startsWith('image/')).slice(0, 6);
    $('#artifact-tray').hidden = !images.length;
    $('#artifact-tray').innerHTML = images.map((f, i) => `<button data-tray="${i}"><img alt="${esc(f.name)}"><span>${esc(f.name)}</span></button>`).join('');
    for (const el of $$('[data-thumb]')) fileBlob(items[Number(el.dataset.thumb)]).then(url => el.src = url).catch(() => {});
    for (const el of $$('[data-tray]')) {
      const f = images[Number(el.dataset.tray)];
      fileBlob(f).then(url => el.querySelector('img').src = url).catch(() => {});
      el.onclick = () => openFile(f);
    }
  } catch {}
}

async function refreshFiles() {
  if (!current || filesBusy) return;
  filesBusy = true;
  try {
    const active = current.id;
    const d = await data(sid() + '/files?path=' + encodeURIComponent(browsePath || current.cwd));
    if (current?.id !== active) return;
    browsePath = d.path;
    $('#browse-path').textContent = shortPath(d.path);
    $('#file-list').innerHTML = d.entries.map((f, i) => `
      <button class="file-row" data-file="${i}">
        <span class="file-icon">${f.directory ? '▸' : '·'}</span>
        <span class="grow">${esc(f.name)}</span>
        <span class="dim">${f.directory ? 'DIR' : size(f.size)}</span>
      </button>`).join('') || `<p class="dim small-text">${esc(t('files_empty_dir'))}</p>`;
    $$('[data-file]').forEach(b => b.onclick = () => {
      const f = d.entries[Number(b.dataset.file)];
      if (f.directory) { browsePath = f.path; refreshFiles(); }
      else openFile(f);
    });
    await refreshArtifacts();
  } catch (e) { error(e); }
  finally { filesBusy = false; }
}
$('#folder-up').onclick = () => {
  if (![homeDir, '/storage/emulated/0', '/tmp'].includes(browsePath)) {
    browsePath = browsePath.slice(0, browsePath.lastIndexOf('/')) || homeDir;
    refreshFiles();
  }
};
$('#refresh-files').onclick = refreshFiles;
$('#session-folder').onclick = () => setView('files');

async function openFile(f) {
  try {
    const type = f.mime || (/\.(png|jpg|jpeg|gif|webp|svg|bmp|avif)$/i.test(f.path) ? 'image/unknown' : '');
    if (type.startsWith('image/')) {
      if (window.DeckChat?.media?.openFileLightbox) {
        window.DeckChat.media.openFileLightbox({ ...f, mime: type });
        return;
      }
      const url = await fileBlob(f);
      modal(f.name, `<img class="lightbox" src="${url}" alt="${esc(f.name)}"><div class="file-actions"><button class="btn" id="download-file">${esc(t('file_download'))}</button><button class="btn accent" id="attach-result">${esc(t('file_insert_path'))}</button></div>`);
      $('#download-file').onclick = () => download(sid() + '/file?path=' + encodeURIComponent(f.path), f.name);
      $('#attach-result').onclick = async () => { closeModal(); await pasteText(f.path + ' '); setView('terminal'); toast(t('file_path_inserted')); };
    } else if (type === 'application/pdf' || type.startsWith('video/') || type.startsWith('audio/')) {
      modal(f.name, `<p class="dim">${esc(f.name)}</p><div class="file-actions"><button class="btn accent" id="open-document">${esc(t('file_open_android'))}</button><button class="btn" id="attach-result">${esc(t('file_insert_path'))}</button><button class="btn" id="download-file">${esc(t('file_download'))}</button></div>`);
      $('#open-document').onclick = () => {
        if (window.Android) Android.openDocument(cfg.url + '/api' + sid() + '/file?path=' + encodeURIComponent(f.path), f.name, type);
        else fileBlob(f).then(openURL);
      };
      $('#attach-result').onclick = async () => { closeModal(); await pasteText(f.path + ' '); setView('terminal'); toast(t('file_path_inserted')); };
      $('#download-file').onclick = () => download(sid() + '/file?path=' + encodeURIComponent(f.path), f.name);
    } else {
      const tMeta = await data(sid() + '/file-meta?path=' + encodeURIComponent(f.path));
      modal(f.name, `<textarea class="file-editor" id="file-editor" aria-label="${esc(t('file_content_aria'))}" spellcheck="false"></textarea><p class="form-help">${esc(t('file_backup_help'))}</p><div class="file-actions"><button class="btn accent" id="save-file">${esc(t('file_save'))}</button><button class="btn" id="download-file">${esc(t('file_export'))}</button><button class="btn" id="attach-result">${esc(t('file_insert_path'))}</button></div>`);
      $('#file-editor').value = tMeta.text;
      $('#save-file').onclick = async () => {
        try {
          await data(sid() + '/file', { method: 'PATCH', body: JSON.stringify({ path: f.path, text: $('#file-editor').value, hash: tMeta.hash }) });
          toast(t('file_saved'));
          closeModal();
        } catch (e) { error(e); }
      };
      $('#download-file').onclick = () => download(sid() + '/file?path=' + encodeURIComponent(f.path), f.name);
      $('#attach-result').onclick = async () => {
        closeModal();
        if (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
          window.DeckChat.composer.insertText(f.path + ' ');
          setView('chat');
        } else {
          await pasteText(f.path + ' ');
          setView('terminal');
        }
        toast(t('file_path_inserted'));
      };
    }
  } catch (e) {
    modal(f.name, `<p class="dim">${esc(e.message)}</p><button class="btn" id="download-file">${esc(t('file_download_btn'))}</button>`);
    $('#download-file').onclick = () => download(sid() + '/file?path=' + encodeURIComponent(f.path), f.name);
  }
}

async function upload(files, target = null) {
  if (!current || !files.length) return;
  const resolvedTarget = target || ((view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.()) ? 'composer' : 'terminal');
  try {
    toast(t('upload_progress'));
    const form = new FormData();
    for (const f of files) form.append('file', f, f.name || 'file.bin');
    const items = await data(sid() + '/uploads', { method: 'POST', body: form, signal: AbortSignal.timeout(120000) });
    if (resolvedTarget === 'composer' && window.DeckChat?.composer) {
      window.DeckChat.composer.addAttachments(items, files);
    } else {
      const paths = items.map(f => f.path).join(' ');
      await pasteText(paths + ' ');
      setView('terminal');
    }
    toast(t('upload_done', { count: items.length }));
    refreshArtifacts();
  } catch (e) { error(e); }
}

$('#file-input').onchange = e => { upload([...e.target.files]); e.target.value = ''; };
$('#upload-files').onclick = () => $('#file-input').click();

document.addEventListener('paste', e => { if (e.clipboardData?.files.length) { e.preventDefault(); upload([...e.clipboardData.files]); } });
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); upload([...e.dataTransfer.files]); });

async function refreshGit() {
  try {
    const d = await data(sid() + '/git');
    const claude = current?.agent === 'claude' && window.DeckClaude?.linkOf?.(current)?.linked;
    $('#review-code').textContent = t(claude ? 'cm_review' : 'git_review_btn');
    $('#try-code').hidden = !claude;
    $('#git-status').textContent = d.status + (d.tooBig ? '\n' + t('cm_diff_big') : d.newFiles ? '\n' + t('cm_diff_new', { n: d.newFiles }) : '');
    $('#diff').innerHTML = d.diff.split('\n').map((l, i) => `
      <button class="diff-line ${l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff') ? 'file' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : ''}" data-line="${i}">${esc(l) || ' '}</button>`).join('');
    $$('[data-line]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.line);
      const diffLines = d.diff.split('\n');
      const context = diffLines.slice(Math.max(0, i - 3), i + 4).join('\n');
      let diffFile = 'git-diff';
      let hunkIdx = -1;
      for (let k = i; k >= 0; k--) {
        if (hunkIdx < 0 && diffLines[k].startsWith('@@')) hunkIdx = k;
        if (diffLines[k].startsWith('+++ b/')) {
          diffFile = diffLines[k].slice(6).trim();
          break;
        }
      }
      let diffLine = i + 1;
      if (hunkIdx >= 0) {
        const hm = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(diffLines[hunkIdx]);
        if (hm) {
          let oldLn = Number(hm[1]) || 1;
          let newLn = Number(hm[2]) || 1;
          for (let k = hunkIdx + 1; k < i; k++) {
            if (diffLines[k].startsWith('-')) oldLn++;
            else if (diffLines[k].startsWith('+')) newLn++;
            else { oldLn++; newLn++; }
          }
          diffLine = diffLines[i]?.startsWith('-') ? oldLn : newLn;
        }
      }
      const canTray = !!(uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.select);
      modal(t('git_comment_title'), `
        <pre class="small-text" style="overflow:auto">${esc(context)}</pre>
        <form id="comment-form">
          <label class="form-field">${esc(t('git_comment_label'))}<textarea id="diff-comment" required></textarea></label>
          <div class="form-actions">
            ${canTray ? `<button class="btn" type="button" id="diff-send-now">${esc(t('annot_send_now'))}</button><button class="btn accent" type="submit">${esc(t('annot_add_tray'))}</button>` : `<button class="btn accent" type="submit">${esc(t('git_send_agent'))}</button>`}
          </div>
        </form>`);
      const sendDirectly = async () => {
        const note = $('#diff-comment').value.trim();
        if (!note) return;
        const msg = t('git_comment_prompt_prefix') + context + t('git_comment_prompt_suffix') + note;
        closeModal();
        if (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
          setView('chat');
          await window.DeckChat.composer.sendDirect(msg);
        } else {
          await pasteText(msg, true);
          setView('terminal');
        }
      };
      if (canTray) {
        $('#diff-send-now').onclick = sendDirectly;
        $('#comment-form').onsubmit = e => {
          e.preventDefault();
          const note = $('#diff-comment').value.trim();
          if (!note) return;
          window.DeckChat.select.add(current?.id, {
            kind: 'line',
            file: diffFile,
            line: diffLine,
            source: 'diff',
            quote: diffLines[i] || '',
            note
          });
          window.DeckChat.select.syncTray(current?.id);
          window.DeckChat.composer?.syncState?.();
          closeModal();
          setView('chat');
          toast(t('annot_added'));
        };
      } else {
        $('#comment-form').onsubmit = async e => {
          e.preventDefault();
          await sendDirectly();
        };
      }
    });
  } catch (e) { error(e); }
}
$('#refresh-git').onclick = refreshGit;
$('#try-code').onclick = () => { setView('chat'); window.DeckChat?.composer?.sendDirect?.('/verify'); };
$('#review-code').onclick = async () => {
  if (current?.agent === 'claude' && uiPrefs.chatV2 && window.DeckClaude?.linkOf?.(current)?.linked) { window.DeckClaude.review(current); return; }
  if (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
    setView('chat');
    await window.DeckChat.composer.sendDirect(t('git_review_prompt'));
  } else {
    await pasteText(t('git_review_prompt'), true);
    setView('terminal');
  }
};

$('#preview-form').onsubmit = async e => {
  e.preventDefault();
  try {
    const d = await post(sid() + '/preview', { port: Number($('#preview-port').value) });
    openURL(d.url || new URL(d.path, cfg.url).href);
  } catch (e) { error(e); }
};
$('#start-preview').onclick = async () => {
  if (uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.() && window.DeckChat?.composer) {
    setView('chat');
    await window.DeckChat.composer.sendDirect(t('preview_ask_prompt'));
  } else {
    await pasteText(t('preview_ask_prompt'), true);
    setView('terminal');
  }
};

function openURL(url) {
  if (!/^(https?:|blob:)/.test(url)) return;
  if (window.Android) Android.openUrl(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}
function copy(text) {
  if (window.Android) Android.copy(text);
  else navigator.clipboard.writeText(text).catch(error);
  toast(t('toast_copied'));
}
async function download(p, name) {
  if (window.Android) { Android.download(cfg.url + '/api' + p, name); return; }
  try {
    const r = await api(p);
    const u = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = u;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  } catch (e) { error(e); }
}

function exportSession(target = current) {
  if (!target) return;
  const sp = '/sessions/' + target.id;
  modal(t('export_title'), `<div class="menu-list"><button id="export-md">${esc(t('export_md'))}</button><button id="export-json">${esc(t('export_json'))}</button></div>`);
  $('#export-md').onclick = () => { closeModal(); download(sp + '/export?format=md', 'Agent-Deck-Local-' + target.id + '.md'); };
  $('#export-json').onclick = () => { closeModal(); download(sp + '/export?format=json', 'Agent-Deck-Local-' + target.id + '.json'); };
}
$('#export-chat').onclick = () => exportSession(current);

function openSessionManage(target = current) {
  if (!target) return;
  const sp = '/sessions/' + target.id;
  modal(t('manage_title'), `
    <div class="manage-session-head">
      ${avatar(target.agent, sessionLiveState(target))}
      <div class="grow">
        <strong>${esc(target.title)}</strong>
        <small>${esc(shortPath(target.cwd))}</small>
      </div>
    </div>
    <div class="term-sheet-panel">
      <div class="term-sheet-row">
        <span>${esc(t('manage_font'))}</span>
        <div class="term-sheet-controls">
          <button type="button" class="term-sheet-pill" id="sheet-font-down" aria-label="A-">A−</button>
          <span class="term-sheet-val" id="sheet-font-val">${currentTermFontSize().toFixed(1)} px</span>
          <button type="button" class="term-sheet-pill" id="sheet-font-up" aria-label="A+">A+</button>
        </div>
      </div>
      <div class="term-sheet-row">
        <span>${esc(t('manage_mode'))}</span>
        <div class="term-sheet-controls">
          <button type="button" class="term-sheet-pill" id="sheet-term-style">${esc(termStyle === 'smart' ? t('manage_mode_smart') : t('manage_mode_classic'))}</button>
          <button type="button" class="term-sheet-pill" id="sheet-term-resync">↻ Sync</button>
        </div>
      </div>
    </div>
    <div class="menu-list">
      <button id="rename-session">${esc(t('manage_rename'))}</button>
      <button id="pin-session">${esc(target.pinned ? t('manage_unpin') : t('manage_pin'))}</button>
      <button id="archive-session">${esc(target.archived ? t('manage_unarchive') : t('manage_archive'))}</button>
      ${target.nativeId && target.state === 'ended' ? `<button id="resume-session">${esc(t('manage_resume'))}</button>` : ''}
      <button id="terminal-log">${esc(t('manage_term_log'))}</button>
      ${target.nativeId && target.agent !== 'shell' ? `<button id="brain-session">${esc(t('brain_show_in'))}</button>` : ''}
      ${uiPrefs.chatV2 && window.DeckChat?.media && target.agent !== 'shell' ? `<button id="gallery-session">${esc(t('manage_gallery'))}</button>` : ''}
      <button id="duplicate-session">${esc(t('manage_duplicate', { name: A[target.agent].name }))}</button>
      <button id="usage-session">${esc(t('manage_usage'))}</button>
      <button id="schedule-session">${esc(t('manage_schedule'))}</button>
      <button id="export-session">${esc(t('manage_export'))}</button>
      <button id="kill-session" class="crimson" ${target.state === 'ended' ? 'disabled' : ''}>${esc(t('manage_kill'))}</button>
      <button id="delete-session" class="crimson">${esc(t('manage_delete'))}</button>
    </div>`);
  $('#sheet-font-down').onclick = () => {
    const v = stepTermFont(-1);
    $('#sheet-font-val').textContent = v.toFixed(1) + ' px';
  };
  $('#sheet-font-up').onclick = () => {
    const v = stepTermFont(1);
    $('#sheet-font-val').textContent = v.toFixed(1) + ' px';
  };
  $('#sheet-term-style').onclick = () => {
    toggleTermStyle();
    $('#sheet-term-style').textContent = termStyle === 'smart' ? t('manage_mode_smart') : t('manage_mode_classic');
    $('#sheet-font-val').textContent = currentTermFontSize().toFixed(1) + ' px';
  };
  $('#sheet-term-resync').onclick = () => { closeModal(); if (current) requestTerminalResync(); };
  if ($('#brain-session')) $('#brain-session').onclick = () => { closeModal(); openBrain(`s:${target.agent}:${target.nativeId}`); };
  $('#rename-session').onclick = () => {
    modal(t('rename_title'), `<form id="rename-form"><label class="form-field">${esc(t('rename_label'))}<input id="rename-value" value="${esc(target.title)}" required></label><div class="form-actions"><button class="btn accent" type="submit">${esc(t('btn_save'))}</button></div></form>`);
    $('#rename-form').onsubmit = async e => {
      e.preventDefault();
      try {
        const updated = await data(sp, { method: 'PATCH', body: JSON.stringify({ title: $('#rename-value').value }) });
        if (current?.id === target.id) {
          current = updated;
          $('#session-title').textContent = current.title;
        }
        await refresh();
        closeModal();
      } catch (err) { error(err); }
    };
  };
  $('#pin-session').onclick = async () => {
    try { await data(sp, { method: 'PATCH', body: JSON.stringify({ pinned: !target.pinned }) }); await refresh(); closeModal(); } catch (e) { error(e); }
  };
  $('#archive-session').onclick = async () => {
    try {
      await data(sp, { method: 'PATCH', body: JSON.stringify({ archived: !target.archived }) });
      await refresh();
      closeModal();
      if (current?.id === target.id) home();
    } catch (e) { error(e); }
  };
  if ($('#resume-session')) $('#resume-session').onclick = () => newSession(target.agent, { id: target.nativeId, title: target.title, cwd: target.cwd });
  $('#terminal-log').onclick = () => { closeModal(); download(sp + '/terminal-log', 'Terminal-' + target.id + '.ansi'); };
  if ($('#gallery-session')) $('#gallery-session').onclick = () => { closeModal(); window.DeckChat.media.openGallery(target.id); };
  $('#duplicate-session').onclick = () => newSession(target.agent);
  $('#export-session').onclick = () => exportSession(target);
  $('#usage-session').onclick = async () => {
    try {
      const tr = await data(sp + '/transcript');
      modal(t('usage_modal_title'), `
        <p class="form-help">${esc(t('usage_modal_help'))}</p>
        <pre class="small-text" style="overflow:auto">${esc(JSON.stringify(tr.usage, null, 2))}</pre>
        <div class="menu-list">${(config.agents[target.agent].commands || []).map(c => `<button data-command="${esc(c)}">${esc(c)}</button>`).join('')}</div>`);
      $$('[data-command]').forEach(b => b.onclick = async () => {
        closeModal();
        if (current?.id !== target.id) await selectSession(target);
        await pasteText(b.dataset.command, true);
        setView('terminal');
      });
    } catch (e) { error(e); }
  };
  $('#schedule-session').onclick = () => schedule(target);
  $('#delete-session').onclick = () => deleteSession(target);
  $('#kill-session').onclick = () => {
    modal(t('kill_title'), `
      <p>${esc(t('kill_body', { title: target.title }))}</p>
      <div class="form-actions">
        <button class="btn" id="keep-session">${esc(t('btn_keep_running'))}</button>
        <button class="btn danger" id="confirm-kill">${esc(t('btn_stop_session'))}</button>
      </div>`);
    $('#keep-session').onclick = closeModal;
    $('#confirm-kill').onclick = async () => {
      try { await post(sp + '/stop', { confirm: target.id }); await refresh(); closeModal(); toast(t('toast_session_ended')); } catch (e) { error(e); }
    };
  };
}
$('#session-more').onclick = () => openSessionManage(current);

function clearSession(id) {
  if (localStorage.getItem('deck-last') === id) localStorage.removeItem('deck-last');
  for (const [key, url] of blobURLs) if (key.startsWith(id + ':')) { URL.revokeObjectURL(url); blobURLs.delete(key); }
  for (const [key, url] of chatBlobURLs) if (key.startsWith(id + ':')) { URL.revokeObjectURL(url); chatBlobURLs.delete(key); }
  if (current?.id === id) {
    while (transientBlobURLs.length) URL.revokeObjectURL(transientBlobURLs.shift());
  }
  window.DeckChat?.close?.(id);
  sessions = sessions.filter(s => s.id !== id);
  if (current?.id === id) {
    current = null;
    chatData = null;
    chatOlder = [];
    chatSignature = '';
    $('#artifact-tray').hidden = true;
    term.reset();
    dt.reset();
    closeModal();
    home();
    document.body.classList.remove('chat-compact');
    document.body.classList.add('deck-list');
    syncPresence();
  }
  renderSessions();
}

function deleteSession(selected) {
  const id = selected.id;
  modal(t('delete_title'), `
    <p>${esc(t('delete_body', { title: selected.title }))}${selected.state !== 'ended' ? esc(t('delete_body_running')) : ''}</p>
    <p class="form-help">${esc(t('delete_help'))}</p>
    <div class="form-actions">
      <button class="btn" id="keep-session">${esc(t('btn_cancel'))}</button>
      <button class="btn danger" id="confirm-delete">${esc(selected.state === 'ended' ? t('btn_delete') : t('btn_stop_and_delete'))}</button>
    </div>`);
  $('#keep-session').onclick = closeModal;
  $('#confirm-delete').onclick = async () => {
    const button = $('#confirm-delete');
    button.disabled = true;
    try {
      await data('/sessions/' + id, { method: 'DELETE', body: JSON.stringify({ confirm: id }) });
      clearSession(id);
      closeModal();
      await refresh();
      toast(t('toast_session_deleted'));
    } catch (e) { error(e); button.disabled = false; }
  };
}

async function schedule(target = current) {
  if (!target) return;
  const sp = '/sessions/' + target.id;
  modal(t('schedule_title'), `
    <form id="schedule-form">
      <label class="form-field">${esc(t('schedule_msg'))}<textarea id="schedule-text" required></textarea></label>
      <label class="form-field">${esc(t('schedule_when'))}<input id="schedule-time" type="datetime-local" required></label>
      <label class="check-field"><input id="schedule-daily" type="checkbox">${esc(t('schedule_daily'))}</label>
      <p class="form-help">${esc(t('schedule_help'))}</p>
      <div class="form-actions"><button class="btn accent" type="submit">${esc(t('schedule_submit'))}</button></div>
    </form>
    <div id="scheduled-list"></div>`);
  $('#schedule-form').onsubmit = async e => {
    e.preventDefault();
    try {
      await post(sp + '/schedule', { text: $('#schedule-text').value, due: new Date($('#schedule-time').value).getTime(), daily: $('#schedule-daily').checked });
      closeModal();
      toast(t('toast_schedule_saved'));
    } catch (err) { error(err); }
  };
  try {
    const items = await data(sp + '/schedule');
    $('#scheduled-list').innerHTML = items.map(x => `
      <div class="file-row">
        <span class="grow">${esc(x.text.slice(0, 60))}<br><small>${new Date(x.due).toLocaleString(currentLocale())} · ${esc(x.state)}</small></span>
        <button data-cancel-schedule="${x.id}">×</button>
      </div>`).join('');
    $$('[data-cancel-schedule]').forEach(b => b.onclick = async () => {
      try { await data(sp + '/schedule/' + b.dataset.cancelSchedule, { method: 'DELETE' }); schedule(target); } catch (e) { error(e); }
    });
  } catch {}
}

function positionDrawerTermScroll() {
  if (termStyle !== 'smart') return;
  try {
    const buf = term.buffer.active;
    const viewH = dt.scroller.clientHeight;
    if (viewH <= 0) return;
    const total = buf.type === 'alternate' ? term.rows : buf.length;
    const scanStart = Math.max(0, total - Math.max(term.rows + 16, 40));
    let firstContentY = -1;
    let lastContentY = -1;
    for (let y = scanStart; y < total; y++) {
      const line = buf.getLine(y);
      if (line && line.translateToString(true).trim().length > 0) {
        if (firstContentY < 0) firstContentY = y;
        lastContentY = y;
      }
    }
    const cursorRow = buf.type === 'alternate' ? buf.cursorY : (buf.baseY + buf.cursorY);
    const anchorEnd = lastContentY >= 0 ? lastContentY : cursorRow;
    let targetTop;
    if (firstContentY >= 0 && (anchorEnd - firstContentY + 2) * dt.lh <= viewH) {
      targetTop = Math.max(0, firstContentY * dt.lh - 4);
    } else {
      targetTop = Math.max(0, (anchorEnd + 2) * dt.lh + 12 - viewH);
    }
    dt.follow = targetTop >= dt.scroller.scrollHeight - viewH - 4;
    dt.scroller.scrollTop = Math.max(0, targetTop);
    dt.refresh(true);
  } catch {}
}

function attachTermToDrawer(stageEl) {
  if (!stageEl) return false;
  const targetEl = termStyle === 'smart' ? $('#dterm') : $('#terminal');
  if (!targetEl) return false;
  targetEl.hidden = false;
  if (targetEl.parentElement !== stageEl) {
    stageEl.appendChild(targetEl);
  }
  if (termStyle === 'smart') {
    const dpr = window.devicePixelRatio || 1;
    dt.lh = Math.max(10, Math.round(dt.fontSize * 1.32 * dpr) / dpr);
    dt.root.style.setProperty('--df', dt.fontSize + 'px');
    dt.root.style.setProperty('--dl', dt.lh + 'px');
    dt.setActive(true);
    requestAnimationFrame(() => {
      dt.onViewportResize();
      positionDrawerTermScroll();
    });
  } else {
    requestAnimationFrame(() => {
      try { term.refresh(0, term.rows - 1); } catch {}
    });
  }
  return true;
}

function detachTermFromDrawer() {
  const tv = $('#terminal-view');
  const termBottom = $('#terminal-bottom');
  const dtermEl = $('#dterm');
  const classicEl = $('#terminal');
  if (tv && classicEl && classicEl.parentElement !== tv) {
    tv.insertBefore(classicEl, dtermEl || termBottom || null);
  }
  if (tv && dtermEl && dtermEl.parentElement !== tv) {
    tv.insertBefore(dtermEl, termBottom || null);
  }
  if (dtermEl) dtermEl.hidden = (termStyle !== 'smart');
  dt.setActive(termStyle === 'smart' && view === 'terminal');
  if (view === 'terminal') requestAnimationFrame(() => syncTerminal(true));
}

window.deckBack = () => {
  if (window.DeckTalk?.isOpen && !sheet.isOpen) return window.DeckTalk.back();
  if (window.DeckLocal?.isOpen && !sheet.isOpen) return window.DeckLocal.back();
  if (window.DeckBrain?.isOpen && !sheet.isOpen) return window.DeckBrain.back();
  if (window.DeckChat?.annotate?.closeIfOpen?.()) return true;
  if (window.DeckChat?.media?.closeIfOpen?.()) return true;
  if (window.DeckChat?.interact?.closeDrawer?.()) return true;
  if (sheet.isOpen) { closeModal(); return true; }
  if (focusMode) { setFocusMode(false); return true; }
  if (document.body.classList.contains('has-session') && !document.body.classList.contains('deck-list')) {
    DeckNav.showList();
    return true;
  }
  if (document.body.classList.contains('deck-list')) { home(); return true; }
  return false;
};

function applyLanguage(code, { syncServer = true } = {}) {
  if (!window.DeckI18n) return;
  const saved = DeckI18n.setLang(code);
  A.shell.tagline = t('tagline_shell');
  A.local.vendor = A.local.tagline = t('tagline_local');
  DeckI18n.applyDom();
  if (window.Android && Android.setLanguage) {
    try { Android.setLanguage(saved); } catch {}
  }
  if (syncServer && online && cfg.token) {
    data('/settings', { method: 'PATCH', body: JSON.stringify({ language: saved }) })
      .then(s => { serverSettings = s; })
      .catch(() => {});
  }
  connection(online);
  lastListSig = '';
  lastStripSig = '';
  lastResumeSig = '';
  chatSignature = '';
  renderFilters();
  renderAgentGrid();
  renderSessions();
  syncDock();
  if (current) {
    $('#terminal-state').textContent = current.state === 'ended'
      ? t('term_ended_state')
      : current.imported ? t('term_imported_state') : t('term_local_state');
  }
  if (view === 'chat' && chatData) renderChat();
  window.DeckChat?.onLanguageChanged?.();
}

function readNativeNotifyState() {
  try {
    if (window.Android && Android.notificationSettings) return JSON.parse(Android.notificationSettings());
  } catch {}
  return { granted: true, lockscreen: true, popups: uiPrefs.popups };
}

function keyBadgeHtml(info) {
  if (!info || !info.configured) {
    return `<span class="key-badge">${esc(t('stt_status_not_set'))}</span>`;
  }
  const key = info.source === 'env' ? 'stt_status_env' : 'stt_status_configured';
  return `<span class="key-badge is-set">${esc(t(key, { hint: info.hint || '••••' }))}</span>`;
}

async function openSettingsModal() {
  if (online && cfg.token) {
    try { serverSettings = await data('/settings'); } catch {}
  }
  const ns = readNativeNotifyState();
  const hasNative = !!(window.Android && Android.saveNotificationSettings);
  const currentLang = window.DeckI18n ? DeckI18n.getLang() : 'auto';
  const langs = window.DeckI18n ? DeckI18n.LANGUAGES : [{ code: 'en', name: 'English' }];
  const dictLangs = window.DeckI18n ? DeckI18n.DICTATION_LANGUAGES : [{ code: 'auto', name: '' }];
  const stt = serverSettings?.stt || {
    provider: config?.stt || NATIVE_STT,
    model: '',
    endpoint: '',
    language: 'auto',
    providers: {}
  };
  const agentKeys = serverSettings?.agentKeys || {};
  const AGENT_KEY_ROWS = [
    ['ANTHROPIC_API_KEY', t('agent_key_claude'), 'sk-ant-…'],
    ['OPENAI_API_KEY', t('agent_key_codex'), 'sk-…'],
    ['XAI_API_KEY', t('agent_key_grok'), 'xai-…'],
    ['GEMINI_API_KEY', t('agent_key_gemini'), 'AIza…'],
    ['OPENROUTER_API_KEY', t('agent_key_openrouter'), 'sk-or-…']
  ];

  modal(t('settings_modal_title'), `
    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_appearance_group'))}</div>
      <div class="seg-control" id="theme-picker" role="radiogroup">
        <button type="button" data-theme-pick="dark" class="${uiPrefs.theme === 'dark' ? 'active' : ''}">${esc(t('theme_dark'))}</button>
        <button type="button" data-theme-pick="amoled" class="${uiPrefs.theme === 'amoled' ? 'active' : ''}">${esc(t('theme_amoled'))}</button>
        <button type="button" data-theme-pick="light" class="${uiPrefs.theme === 'light' ? 'active' : ''}">${esc(t('theme_light'))}</button>
      </div>
      <label class="form-field">${esc(t('settings_app_lang'))}
        <select id="opt-language">
          <option value="auto" ${currentLang === 'auto' ? 'selected' : ''}>${esc(t('lang_auto'))}</option>
          ${langs.map(l => `<option value="${esc(l.code)}" ${currentLang === l.code ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}
        </select>
      </label>
      <label class="toggle-row">
        <span>${esc(t('opt_quickstart'))}<small>${esc(t('opt_quickstart_sub'))}</small></span>
        <input type="checkbox" id="opt-quickstart" ${uiPrefs.quickStart ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span>${esc(t('opt_gestures'))}<small>${esc(t('opt_gestures_sub'))}</small></span>
        <input type="checkbox" id="opt-gestures" ${uiPrefs.gestures ? 'checked' : ''}>
      </label>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('mo_group'))}</div>
      <label class="slider-row"><span>${esc(t('mo_speed'))}<output id="mo-speed-out"></output></span>
        <input type="range" id="mo-speed" min="0.5" max="1.8" step="0.05" value="${DeckMotion.prefs.speed}"></label>
      <label class="slider-row"><span>${esc(t('mo_depth'))}<output id="mo-depth-out"></output></span>
        <input type="range" id="mo-depth" min="0" max="1" step="0.05" value="${DeckMotion.prefs.depth}"></label>
      <label class="toggle-row">
        <span>${esc(t('mo_calm'))}<small>${esc(t('mo_calm_sub'))}</small></span>
        <input type="checkbox" id="mo-calm" ${DeckMotion.prefs.calm ? 'checked' : ''}>
      </label>
      <div class="form-field">${esc(t('mo_haptics'))}
        <div class="seg-control" id="mo-haptics" role="radiogroup">
          ${['off', 'light', 'full'].map(h => `<button type="button" data-haptics="${h}" class="${DeckMotion.prefs.haptics === h ? 'active' : ''}">${esc(t('mo_haptics_' + h))}</button>`).join('')}
        </div>
      </div>
    </div>

    ${serverSettings?.claude ? `<div class="settings-group">
      <div class="settings-group-title">Claude Code</div>
      <p class="form-help">${esc(t('cm_mode_quick'))}</p>
      ${claudeModeCards(serverSettings.claude.mode)}
      <label class="toggle-row">
        <span>${esc(t('cm_guard'))}<small>${esc(t('cm_guard_sub'))}</small></span>
        <input type="checkbox" id="opt-claude-guard" ${serverSettings.claude.guard ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span>${esc(t('cm_link_opt'))}<small>${esc(t('cm_link_opt_sub'))}</small></span>
        <input type="checkbox" id="opt-claude-link" ${serverSettings.claude.link ? 'checked' : ''}>
      </label>
      <p class="form-help">${esc(t('cm_next_session'))}</p>
    </div>` : ''}

    ${serverSettings?.brain ? `<div class="settings-group">
      <div class="settings-group-title">${esc(t('brain_title'))}</div>
      <label class="toggle-row">
        <span>${esc(t('brain_opt_index'))}<small>${esc(t('brain_opt_index_sub'))}</small></span>
        <input type="checkbox" id="opt-brain-index" ${serverSettings.brain.index ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span>${esc(t('brain_opt_cli'))}<small>${esc(t('brain_opt_cli_sub'))}</small></span>
        <input type="checkbox" id="opt-brain-agents" ${serverSettings.brain.agents ? 'checked' : ''}>
      </label>
      <button type="button" class="btn small" id="brain-clear">${esc(t('brain_opt_clear'))}</button>
    </div>` : ''}

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_chat_group'))}</div>
      <label class="toggle-row">
        <span>${esc(t('opt_chat_v2'))}<small>${esc(t('opt_chat_v2_sub'))}</small></span>
        <input type="checkbox" id="opt-chat-v2" ${uiPrefs.chatV2 ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span>${esc(t('opt_chat_steps_always'))}<small>${esc(t('opt_chat_steps_always_sub'))}</small></span>
        <input type="checkbox" id="opt-chat-steps-always" ${uiPrefs.chatSteps ? 'checked' : ''}>
      </label>
      <div class="form-field">${esc(t('opt_chat_font_size'))}
        <div class="seg-control seg-4" id="chat-font-picker" role="radiogroup">
          ${[14, 15, 16, 17].map(sz => `<button type="button" data-chat-font="${sz}" class="${uiPrefs.chatFontSize === sz ? 'active' : ''}">${sz} px</button>`).join('')}
        </div>
      </div>
      <label class="form-field">${esc(t('opt_enter_send'))}
        <select id="opt-enter-send">
          <option value="off" ${uiPrefs.enterSend === 'off' ? 'selected' : ''}>${esc(t('opt_enter_send_off'))}</option>
          <option value="hardware" ${uiPrefs.enterSend === 'hardware' ? 'selected' : ''}>${esc(t('opt_enter_send_hw'))}</option>
          <option value="always" ${uiPrefs.enterSend === 'always' ? 'selected' : ''}>${esc(t('opt_enter_send_always'))}</option>
        </select>
      </label>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_dictation_group'))}</div>
      <form id="stt-form">
        <label class="form-field">${esc(t('stt_provider_label'))}
          <select id="stt-provider">
            <option value="${NATIVE_STT}" ${stt.provider === NATIVE_STT ? 'selected' : ''}>${esc(t('stt_provider_claude'))}</option>
            <option value="${PHONE_STT}" ${stt.provider === PHONE_STT ? 'selected' : ''}>${esc(t('stt_provider_phone'))}</option>
            <option value="openrouter" ${stt.provider === 'openrouter' ? 'selected' : ''}>${esc(t('stt_provider_openrouter'))}</option>
            <option value="openai" ${stt.provider === 'openai' ? 'selected' : ''}>${esc(t('stt_provider_openai'))}</option>
            <option value="groq" ${stt.provider === 'groq' ? 'selected' : ''}>${esc(t('stt_provider_groq'))}</option>
            <option value="custom" ${stt.provider === 'custom' ? 'selected' : ''}>${esc(t('stt_provider_custom'))}</option>
          </select>
        </label>
        <label class="form-field">${esc(t('stt_lang_label'))}
          <select id="stt-lang">
            ${dictLangs.map(d => `<option value="${esc(d.code)}" ${(stt.language || 'auto') === d.code ? 'selected' : ''}>${esc(d.code === 'auto' ? t('stt_lang_auto') : d.name)}</option>`).join('')}
          </select>
        </label>
        <p class="form-help" id="stt-lang-note" hidden></p>
        <label class="toggle-row" id="stt-direct-row">
          <span>${esc(t('opt_dict_direct'))}<small>${esc(t('opt_dict_direct_sub'))}</small></span>
          <input type="checkbox" id="stt-direct" ${stt.direct !== false ? 'checked' : ''}>
        </label>
        <div id="stt-cloud-fields" class="stt-cloud-fields" ${[NATIVE_STT, PHONE_STT].includes(stt.provider) ? 'hidden' : ''}>
          <label class="form-field">
            <span class="key-header">
              <span>${esc(t('stt_apikey_label'))}</span>
              <span id="stt-key-badge"></span>
            </span>
            <div class="key-input-row">
              <input id="stt-apikey" type="password" autocomplete="off" placeholder="${esc(t('stt_apikey_placeholder'))}">
              <button type="button" class="key-clear-btn" id="stt-clear-key" title="${esc(t('stt_clear_key'))}">×</button>
            </div>
          </label>
          <label class="form-field">${esc(t('stt_model_label'))}
            <input id="stt-model" list="stt-model-list" value="${esc(stt.model || '')}" placeholder="microsoft/mai-transcribe-2.5">
            <datalist id="stt-model-list"></datalist>
          </label>
          <label class="form-field" id="stt-endpoint-field" ${stt.provider === 'custom' ? '' : 'hidden'}>${esc(t('stt_endpoint_label'))}
            <input id="stt-endpoint" type="url" value="${esc(stt.endpoint || '')}" placeholder="${esc(t('stt_endpoint_placeholder'))}">
          </label>
        </div>
        <p class="form-help" id="stt-mode-help"></p>
        <button type="button" class="btn small" id="stt-phone-models" hidden>${esc(t('lo_open'))}</button>
        <p class="form-help" id="stt-privacy">${esc(t('stt_help_privacy'))}</p>
        <div class="form-actions"><button class="btn accent" type="submit">${esc(t('stt_save_btn'))}</button></div>
      </form>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_agent_keys_group'))}</div>
      <details class="settings-details" id="agent-keys-details">
        <summary>${esc(t('settings_agent_keys_summary'))}</summary>
        <div class="settings-details-body">
          <p class="form-help" style="margin-bottom:12px">${esc(t('settings_agent_keys_help'))}</p>
          <form id="agent-keys-form">
            ${AGENT_KEY_ROWS.map(([name, label, ph]) => {
              const info = agentKeys[name] || { configured: false, source: 'none', hint: '' };
              return `
                <label class="form-field">
                  <span class="key-header">
                    <span>${esc(label)}</span>
                    <span data-akey-badge="${name}">${keyBadgeHtml(info)}</span>
                  </span>
                  <div class="key-input-row">
                    <input type="password" autocomplete="off" data-akey-input="${name}" placeholder="${esc(info.configured ? t('stt_apikey_placeholder_set', { hint: info.hint || '••••' }) : ph)}">
                    <button type="button" class="key-clear-btn" data-akey-clear="${name}" title="${esc(t('stt_clear_key'))}" ${info.source === 'saved' ? '' : 'hidden'}>×</button>
                  </div>
                </label>`;
            }).join('')}
            <div class="form-actions"><button class="btn accent" type="submit">${esc(t('agent_keys_save_btn'))}</button></div>
          </form>
        </div>
      </details>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_notify_group'))}</div>
      <label class="toggle-row">
        <span>${esc(t('opt_lockscreen'))}<small>${esc(t('opt_lockscreen_sub'))}</small></span>
        <input type="checkbox" id="opt-lockscreen" ${ns.lockscreen ? 'checked' : ''}>
      </label>
      <label class="toggle-row">
        <span>${esc(t('opt_popups'))}<small>${esc(t('opt_popups_sub'))}</small></span>
        <input type="checkbox" id="opt-popups" ${(hasNative ? ns.popups : uiPrefs.popups) ? 'checked' : ''}>
      </label>
      <div class="menu-list" style="margin-top:8px">
        <button type="button" id="test-notify">${esc(t('btn_test_notify'))}</button>
        ${window.Android && Android.requestNotifications
          ? `<button type="button" id="req-notify">${esc(ns.granted ? t('btn_cfg_android_notify') : t('btn_allow_android_notify'))}</button>`
          : ''}
      </div>
    </div>

    <div class="settings-group">
      <div class="settings-group-title">${esc(t('settings_conn_group'))}</div>
      <form id="config-form">
        <label class="form-field">${esc(t('field_gateway_url'))}
          <input id="config-url" type="url" value="${esc(cfg.url)}" required>
        </label>
        <label class="form-field">${esc(t('field_conn_token'))}
          <input id="config-token" type="password" autocomplete="off" value="${esc(cfg.token)}" required>
        </label>
        <p class="form-help">${t('conn_local_help', { url: esc(window.DECK_DEFAULT_URL || '127.0.0.1:8805') })}</p>
        <div class="form-actions"><button class="btn accent" type="submit">${esc(t('btn_connect'))}</button></div>
      </form>
      <p class="form-help">${t('settings_about_line', { version: esc(config?.version || '3.5.2') })}</p>
      <div class="menu-list" style="margin-top:10px">
        <button type="button" id="show-all-sessions">${esc(t('btn_show_sessions'))}</button>
        ${window.Android && Android.pinWidget ? `<button type="button" id="pin-widget">${esc(t('btn_pin_widget'))}</button>` : ''}
      </div>
    </div>`);

  const syncSttFormUI = (providerChanged = false) => {
    const prov = $('#stt-provider').value;
    const phone = prov === PHONE_STT, isCloud = prov !== NATIVE_STT && !phone, lang = $('#stt-lang').value;
    const unsupported = prov === NATIVE_STT && lang !== 'auto' && window.DeckI18n && !DeckI18n.CLAUDE_DICTATION.has(lang);
    $('#stt-lang-note').hidden = !unsupported;
    $('#stt-lang-note').textContent = unsupported ? t('dict_lang_unsupported', { lang: $('#stt-lang').selectedOptions[0]?.textContent || lang }) : '';
    $('#stt-direct-row').hidden = isCloud || phone;
    $('#stt-phone-models').hidden = !phone;
    $('#stt-privacy').hidden = phone;
    $('#stt-cloud-fields').hidden = !isCloud;
    $('#stt-endpoint-field').hidden = prov !== 'custom';
    $('#stt-mode-help').textContent = isCloud ? t('stt_help_cloud') : t(phone ? 'stt_help_phone' : 'stt_help_claude');
    const pInfo = serverSettings?.stt?.providers?.[prov];
    const badgeEl = $('#stt-key-badge');
    const keyInput = $('#stt-apikey');
    const clearBtn = $('#stt-clear-key');
    const modelInput = $('#stt-model');
    if (pInfo) {
      badgeEl.innerHTML = keyBadgeHtml({ configured: pInfo.keyConfigured, source: pInfo.keySource, hint: pInfo.keyHint });
      keyInput.placeholder = pInfo.keyConfigured
        ? t('stt_apikey_placeholder_set', { hint: pInfo.keyHint || '••••' })
        : t('stt_apikey_placeholder');
      clearBtn.hidden = pInfo.keySource !== 'saved';
      if (providerChanged || !modelInput.value) {
        modelInput.value = pInfo.defaultModel || '';
      }
      modelInput.placeholder = pInfo.defaultModel || 'microsoft/mai-transcribe-2.5';
      const dl = $('#stt-model-list');
      if (dl) {
        dl.innerHTML = (Array.isArray(pInfo.models) ? pInfo.models : []).map(m => `<option value="${esc(m)}"></option>`).join('');
      }
    } else {
      badgeEl.innerHTML = keyBadgeHtml(null);
      clearBtn.hidden = true;
    }
  };
  syncSttFormUI(false);
  $('#stt-provider').onchange = () => {
    $('#stt-apikey').value = '';
    syncSttFormUI(true);
  };
  $('#stt-lang').onchange = () => syncSttFormUI(false);
  $('#stt-phone-models').onclick = () => { closeModal(); openLocal({ task: 'listen' }); };
  $('#stt-clear-key').onclick = async () => {
    const prov = $('#stt-provider').value;
    try {
      serverSettings = await data('/settings', {
        method: 'PATCH',
        body: JSON.stringify({ stt: { keyProvider: prov, apiKey: '' } })
      });
      if (config) {
        config.stt = serverSettings.stt.cloudReady || serverSettings.stt.provider === PHONE_STT ? serverSettings.stt.provider : NATIVE_STT;
        config.sttConfig = serverSettings.stt;
      }
      $('#stt-apikey').value = '';
      syncSttFormUI(false);
      toast(t('toast_key_cleared'));
    } catch (err) { error(err); }
  };
  $('#stt-form').onsubmit = async e => {
    e.preventDefault();
    const prov = $('#stt-provider').value;
    const payload = {
      stt: {
        provider: prov,
        language: $('#stt-lang').value,
        direct: $('#stt-direct').checked,
        model: $('#stt-model').value.trim(),
        endpoint: prov === 'custom' ? $('#stt-endpoint').value.trim() : (serverSettings?.stt?.endpoint || '')
      }
    };
    const newKey = $('#stt-apikey').value.trim();
    if (prov !== NATIVE_STT && prov !== PHONE_STT && newKey) {
      payload.stt.keyProvider = prov;
      payload.stt.apiKey = newKey;
    }
    try {
      serverSettings = await data('/settings', { method: 'PATCH', body: JSON.stringify(payload) });
      if (config) {
        config.stt = serverSettings.stt.cloudReady || serverSettings.stt.provider === PHONE_STT ? serverSettings.stt.provider : NATIVE_STT;
        config.sttConfig = serverSettings.stt;
      }
      $('#stt-apikey').value = '';
      syncSttFormUI(false);
      toast(t('toast_settings_saved'));
    } catch (err) { error(err); }
  };

  $$('[data-akey-clear]').forEach(btn => {
    btn.onclick = async () => {
      const name = btn.dataset.akeyClear;
      try {
        serverSettings = await data('/settings', { method: 'PATCH', body: JSON.stringify({ agentKeys: { [name]: '' } }) });
        const info = serverSettings.agentKeys?.[name];
        const badge = $(`[data-akey-badge="${name}"]`);
        if (badge) badge.innerHTML = keyBadgeHtml(info);
        btn.hidden = info?.source !== 'saved';
        const inp = $(`[data-akey-input="${name}"]`);
        if (inp) { inp.value = ''; inp.placeholder = ''; }
        toast(t('toast_key_cleared'));
      } catch (err) { error(err); }
    };
  });
  $('#agent-keys-form').onsubmit = async e => {
    e.preventDefault();
    const updates = {};
    $$('[data-akey-input]').forEach(inp => {
      const val = inp.value.trim();
      if (val) updates[inp.dataset.akeyInput] = val;
    });
    if (!Object.keys(updates).length) { toast(t('toast_settings_saved')); return; }
    try {
      serverSettings = await data('/settings', { method: 'PATCH', body: JSON.stringify({ agentKeys: updates }) });
      $$('[data-akey-input]').forEach(inp => {
        const name = inp.dataset.akeyInput;
        const info = serverSettings.agentKeys?.[name];
        inp.value = '';
        if (info?.configured) inp.placeholder = t('stt_apikey_placeholder_set', { hint: info.hint || '••••' });
        const badge = $(`[data-akey-badge="${name}"]`);
        if (badge) badge.innerHTML = keyBadgeHtml(info);
        const clr = $(`[data-akey-clear="${name}"]`);
        if (clr) clr.hidden = info?.source !== 'saved';
      });
      toast(t('toast_settings_saved'));
    } catch (err) { error(err); }
  };

  $$('[data-theme-pick]').forEach(btn => btn.onclick = () => {
    DeckMotion.haptic('click');
    applyTheme(btn.dataset.themePick);
    $$('[data-theme-pick]').forEach(x => x.classList.toggle('active', x === btn));
  });
  $('#opt-language').onchange = e => {
    DeckMotion.haptic('click');
    applyLanguage(e.target.value, { syncServer: true });
    openSettingsModal();
  };
  const motionOut = () => {
    $('#mo-speed-out').textContent = Math.round(DeckMotion.prefs.speed * 100) + ' %';
    $('#mo-depth-out').textContent = Math.round(DeckMotion.prefs.depth * 100) + ' %';
  };
  motionOut();
  $('#mo-speed').oninput = e => { setMotion({ speed: Number(e.target.value) }); motionOut(); };
  $('#mo-depth').oninput = e => { setMotion({ depth: Number(e.target.value) }); motionOut(); };
  $('#mo-calm').onchange = e => setMotion({ calm: e.target.checked });
  $$('[data-haptics]').forEach(b => b.onclick = () => {
    setMotion({ haptics: b.dataset.haptics });
    DeckMotion.haptic('confirm');
    $$('[data-haptics]').forEach(x => x.classList.toggle('active', x === b));
  });
  const patchClaude = async patch => {
    try {
      serverSettings = await data('/settings', { method: 'PATCH', body: JSON.stringify({ claude: patch }) });
      if (config) config.claude = serverSettings.claude;
    } catch (err) { error(err); }
  };
  $$('#modal-body [data-cmode]').forEach(b => b.onclick = () => {
    DeckMotion.haptic('tick');
    $$('#modal-body [data-cmode]').forEach(x => { x.classList.toggle('is-on', x === b); x.setAttribute('aria-checked', String(x === b)); });
    patchClaude({ mode: b.dataset.cmode });
  });
  const patchBrain = async patch => {
    try { serverSettings = await data('/settings', { method: 'PATCH', body: JSON.stringify({ brain: patch }) }); } catch (err) { error(err); }
  };
  if ($('#opt-brain-index')) $('#opt-brain-index').onchange = e => patchBrain({ index: e.target.checked });
  if ($('#opt-brain-agents')) $('#opt-brain-agents').onchange = e => patchBrain({ agents: e.target.checked });
  if ($('#brain-clear')) $('#brain-clear').onclick = async () => { try { await data('/brain', { method: 'DELETE' }); toast(t('brain_opt_cleared')); } catch (err) { error(err); } };
  if ($('#opt-claude-guard')) $('#opt-claude-guard').onchange = e => patchClaude({ guard: e.target.checked });
  if ($('#opt-claude-link')) $('#opt-claude-link').onchange = e => patchClaude({ link: e.target.checked });
  $('#opt-quickstart').onchange = e => { uiPrefs.quickStart = e.target.checked; saveUiPrefs(); };
  $('#opt-gestures').onchange = e => { uiPrefs.gestures = e.target.checked; saveUiPrefs(); };
  $('#opt-chat-v2').onchange = e => {
    uiPrefs.chatV2 = e.target.checked;
    saveUiPrefs();
    syncChatV2Mode();
    if (view === 'chat' && !uiPrefs.chatV2) {
      updateChatLive();
      refreshChat();
    }
  };
  $('#opt-chat-steps-always').onchange = e => {
    uiPrefs.chatSteps = e.target.checked;
    saveUiPrefs();
    syncChatStepsToggle();
    if (window.DeckChat?.isActiveForCurrent?.()) window.DeckChat.onStepsPrefChanged?.();
    else { chatSignature = ''; renderChat(); }
  };
  $$('[data-chat-font]').forEach(btn => btn.onclick = () => {
    DeckMotion.haptic('click');
    uiPrefs.chatFontSize = Number(btn.dataset.chatFont) || 15;
    saveUiPrefs();
    syncChatV2Mode();
    $$('[data-chat-font]').forEach(x => x.classList.toggle('active', x === btn));
  });
  $('#opt-enter-send').onchange = e => {
    uiPrefs.enterSend = VALID_ENTER_SEND.has(e.target.value) ? e.target.value : 'hardware';
    saveUiPrefs();
    window.DeckChat?.composer?.syncState?.();
  };
  const syncNotifyPrefs = () => {
    const lockscreen = $('#opt-lockscreen').checked;
    const popups = $('#opt-popups').checked;
    uiPrefs.popups = popups;
    saveUiPrefs();
    if (window.Android && Android.saveNotificationSettings) {
      Android.saveNotificationSettings(JSON.stringify({ lockscreen, popups }));
    }
  };
  $('#opt-lockscreen').onchange = syncNotifyPrefs;
  $('#opt-popups').onchange = syncNotifyPrefs;
  $('#test-notify').onclick = async () => {
    DeckMotion.haptic('click');
    if (window.Android && Android.sendTestNotification) Android.sendTestNotification();
    try {
      await post('/notify/test');
    } catch {
      showPopup({
        id: 'test-' + Date.now(),
        agent: current?.agent || 'antigravity',
        sessionId: current?.id || '',
        kind: 'done',
        test: true,
        headline: t('popup_test_headline'),
        title: current?.title || 'Agent Deck Local',
        detail: t('popup_test_detail')
      });
    }
  };
  if ($('#req-notify')) $('#req-notify').onclick = () => Android.requestNotifications();
  $('#config-form').onsubmit = e => {
    e.preventDefault();
    try {
      const url = $('#config-url').value.replace(/\/$/, '');
      new URL(url);
      cfg = { url, token: $('#config-token').value };
      if (window.Android) Android.saveConfig(JSON.stringify(cfg));
      else localStorage.setItem('deck-config', JSON.stringify(cfg));
      current = null;
      closeModal();
      connect();
    } catch (err) { error(err); }
  };
  $('#show-all-sessions').onclick = () => { closeModal(); document.body.classList.add('deck-list'); welcomeBg.sync(); syncPresence(); };
  if ($('#pin-widget')) $('#pin-widget').onclick = () => { closeModal(); Android.pinWidget(); };
}
$('#settings').onclick = openSettingsModal;
window.deckNotifyStateChanged = () => { if ($('#modal').open && $('#theme-picker')) openSettingsModal(); };

// Pinch-to-Zoom auch im klassischen xterm.js-Modus
(function initClassicPinch() {
  const el = $('#terminal');
  if (!el) return;
  let pinch = null;
  el.addEventListener('touchstart', e => {
    if (termStyle !== 'classic' || e.touches.length !== 2) return;
    const a = e.touches[0], b = e.touches[1];
    pinch = { dist: Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)), size: fontSize };
  }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (!pinch || termStyle !== 'classic' || e.touches.length !== 2) return;
    e.preventDefault();
    const a = e.touches[0], b = e.touches[1];
    const dist = Math.max(10, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
    const next = Math.max(8, Math.min(24, Math.round(pinch.size * (dist / pinch.dist))));
    if (next !== fontSize) {
      fontSize = next;
      term.options.fontSize = fontSize;
      localStorage.setItem('deck-font', fontSize);
      fit.fit();
      toast(t('toast_font_size', { size: fontSize }));
    }
  }, { passive: false });
  el.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });
})();

// Wischgesten: Kopfleiste = Sitzung wechseln, Inhalt = Ansicht wechseln
(function initGestures() {
  const VIEWS = ['chat', 'terminal', 'files', 'changes', 'preview'];
  /** Sitzungsliste zeigen oder schließen. Die Bewegung dazu macht DeckNav, hier steht nur der Zustand. */
  function setList(open) {
    document.body.classList.toggle('deck-list', open);
    document.body.classList.remove('chat-compact');
    welcomeBg.sync();
    syncPresence();
    renderSessions();
    syncNativeBrowserLayout();
  }
  DeckNav.init({
    gestures: () => uiPrefs.gestures,
    current: () => current,
    view: () => view,
    views: () => (current?.agent === 'shell' ? VIEWS.filter(v => v !== 'chat') : VIEWS),
    setView,
    markTab: v => $$('#view-tabs button').forEach(b => {
      b.classList.toggle('active', b.dataset.view === v);
      if (b.dataset.view !== v) return;
      const n = b.parentElement, l = b.offsetLeft;
      if (l < n.scrollLeft || l + b.offsetWidth > n.scrollLeft + n.clientWidth) n.scrollTo({ left: l - 24, behavior: 'smooth' });
    }),
    focus: () => focusMode,
    layout: syncNativeBrowserLayout,
    dropTouch: () => { dt.touch = null; },
    renderList: () => renderSessions(),
    setList,
    running: () => sessions.filter(s => !s.archived && s.state === 'running'),
    headHtml: s => `<span class="session-avatar" style="color:${A[s.agent].color}">${agentIcon(s.agent)}</span><span class="grow"><b>${esc(s.title)}</b><small>${esc(shortPath(s.cwd))}</small></span>`,
    select: s => selectSession(s)
  });
})();

$('#retry').onclick = connect;
if ($('#start-local-svc')) {
  $('#start-local-svc').hidden = !(window.Android && Android.startLocalService);
  $('#start-local-svc').onclick = () => {
    toast(t('toast_service_starting'));
    Android.startLocalService();
  };
}
window.deckServiceReady = () => { toast(t('toast_service_ready')); connect(); };

document.addEventListener('visibilitychange', () => {
  syncPresence({ keepalive: document.hidden });
  if (document.hidden) window.deckAppHidden?.();        // das Mikrofon hört im Hintergrund nie weiter zu
  if (!document.hidden) {
    refresh();
    if (!ws || ws.readyState > 1) {
      connect();
    } else if (wsReady && ws.readyState === 1 && current) {
      if (view === 'terminal' || window.DeckChat?.isDrawerOpen?.()) {
        const size = view === 'terminal' ? terminalSize() : {};
        if (view === 'terminal' && size.cols && size.rows) lastSentSize = size.cols + 'x' + size.rows;
        ws.send(JSON.stringify({ type: 'resync', full: true, ...size }));
      }
      if (view === 'chat' && uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.()) {
        window.DeckChat?.resync?.();
      }
    }
  }
});
window.addEventListener('pagehide', () => syncPresence({ forceHidden: true, keepalive: true }));
window.addEventListener('pageshow', () => syncPresence());
document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.key === 'n') { e.preventDefault(); newSession(); }
  if (e.ctrlKey && e.shiftKey && (e.key === 'F' || e.key === 'f')) { e.preventDefault(); setFocusMode(!focusMode); }
  if (e.ctrlKey && e.key === 'Tab') {
    e.preventDefault();
    const active = sessions.filter(s => !s.archived);
    if (active.length) selectSession(active[(active.findIndex(s => s.id === current?.id) + (e.shiftKey ? -1 : 1) + active.length) % active.length]);
  }
});

setInterval(() => {
  if (document.visibilityState === 'visible' && !document.hidden && wsReady && ws?.readyState === 1) syncPresence({ heartbeat: true });
}, 6000);
setInterval(() => {
  if (!document.hidden && (!wsReady || ws?.readyState !== 1) && (Date.now() - lastSessionsRefreshAt > 30000)) refresh();
}, 30000);
setInterval(() => {
  if (!document.hidden && online && current && view === 'chat' && !(uiPrefs.chatV2 && window.DeckChat?.isActiveForCurrent?.())) refreshChat();
}, 5000);

if ($('#term-type')) {
  $('#term-type').onclick = () => { term.focus(); toast(t('toast_term_focus')); };
}
term.textarea?.addEventListener('focus', () => $('#term-type')?.classList.add('on'));
term.textarea?.addEventListener('blur', () => {
  $('#term-type')?.classList.remove('on');
  dt.setComposition('');
});
term.textarea?.addEventListener('compositionstart', () => {
  if (termStyle === 'smart') dt.setComposition('');
});
term.textarea?.addEventListener('compositionupdate', e => {
  if (termStyle === 'smart') dt.setComposition(e.data || '');
});
term.textarea?.addEventListener('compositionend', () => dt.setComposition(''));

if ($('#term-style')) {
  $('#term-style').onclick = toggleTermStyle;
}

function openInFiles(fp) {
  if (!current || !fp) return;
  const idx = fp.lastIndexOf('/');
  browsePath = idx > 0 ? fp.slice(0, idx) : (current.cwd || homeDir);
  setView('files');
}

window.DeckApp = {
  t,
  esc,
  api,
  data,
  post,
  markdown,
  toast,
  error,
  modal,
  closeModal,
  openFile,
  openInFiles,
  fileBlob,
  setView,
  sendViewState,
  attachTermToDrawer,
  detachTermFromDrawer,
  download,
  syncDock,
  pasteText,
  sendKey,
  agentIcon,
  shortPath,
  size,
  sessionLiveState,
  fetchChatBlob,
  perfHud,
  copy,
  triggerLiveVoice,
  toggleLiveVoiceMute,
  stopVoiceSession,
  isLiveVoiceActive,
  isLiveVoiceConnecting,
  getServerVoiceState: () => serverVoiceState,
  onMicPermission: granted => {
    if (!liveAsked || liveGranted) return false;
    if (granted) startLiveKey();
    else { endLiveWait(); refreshLiveVoice(); toast(t('dict_err_permission')); }
    return true;
  },
  cloudDictation,
  voicePlace,
  onDictation,
  insertIntoSession,
  composerDictation: (...args) => window.DeckChat?.composer?.dictation?.(...args),
  composerSubmit: id => window.DeckChat?.composer?.submit?.(id),
  hoverSend: on => window.DeckChat?.composer?.hoverSend?.(on),
  getCurrent: () => current,
  getView: () => view,
  getAgents: () => A,
  getConfig: () => config,
  getUiPrefs: () => uiPrefs,
  saveUiPrefs,
  openSession,
  newSession,
  openBrain,
  openLocal,
  openTalk,
  startLocal,
  talkLang: () => { const l = (serverSettings?.stt || config?.sttConfig)?.language; return l && l !== 'auto' ? l : ''; },
  onBrain: () => { syncNativeBrowserLayout(); welcomeBg.sync(); syncPresence(); },
  sendWs: msg => {
    if (wsReady && ws?.readyState === 1) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }
};

applyTheme(uiPrefs.theme);
syncChatV2Mode();
applyExtraKeys();
applyTermStyle();
applyLanguage(window.DeckI18n ? DeckI18n.getLang() : 'auto', { syncServer: false });
if (window.Android && typeof Android.browserStatus === 'function') {
  try { updateBrowserStatus(JSON.parse(Android.browserStatus())); } catch {}
}
connect();
