import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import Busboy from 'busboy';
import {
  AGENTS, HOME, PREFIX, TMUX_BIN, ENV_BIN, ApiError, authOK, boundedNumber,
  agentArgs, safePath, defaultRoots, cleanPath, sanitizedEnv, safeLdPreload,
  publicSession, formatHexChunks, safeTmuxTarget, collectDescendants, hasModeSequence,
  hasVisibleOutput, hasScrollDesync,
  run, tmux, tmuxAsync, tmuxSocketArgs, readScreen, mime, decodeControlOutput
} from './core.mjs';
import { createSettingsStore } from './settings.mjs';
import { serverT } from './i18n-server.mjs';

const VERSION = process.env.DECK_VERSION || '3.3.0';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const STATE = process.env.DECK_STATE || path.join(ROOT, 'state');
const PREFIX_PATH = '/agenten-deck';
const PORT = Number(process.env.DECK_PORT || 8795);
const PREVIEW_PORT = Number(process.env.DECK_PREVIEW_PORT || 8796);
const PTY_BRIDGE = path.join(ROOT, 'server', 'pty-bridge.py');

fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
const settingsStore = createSettingsStore(STATE);
const activeLang = () => settingsStore.getLanguage();

function resolveToken() {
  if (process.env.DECK_TOKEN && process.env.DECK_TOKEN.length >= 32) return process.env.DECK_TOKEN;
  const tokenFile = path.join(STATE, 'local-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch {}
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, fresh, { mode: 0o600 });
  return fresh;
}

const TOKEN = resolveToken();
const sessions = new Map();
const previews = new Map();

let schedules = [];
try { schedules = JSON.parse(fs.readFileSync(path.join(STATE, 'schedules.json'), 'utf8')); } catch {}
function saveSchedules() {
  const p = path.join(STATE, 'schedules.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify(schedules), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}

try {
  for (const s of JSON.parse(fs.readFileSync(path.join(STATE, 'sessions.json'), 'utf8'))) {
    if (Object.hasOwn(AGENTS, s.agent)) sessions.set(s.id, { ...s, clients: new Set() });
  }
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}

function save() {
  const p = path.join(STATE, 'sessions.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify([...sessions.values()].map(publicSession), null, 2), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}

function append(s, event) {
  fs.appendFileSync(path.join(STATE, s.id + '.jsonl'), JSON.stringify({ ...event, time: Date.now() }) + '\n', { mode: 0o600 });
}

function exists(s) {
  try { tmux(s, ['has-session', '-t', '=' + s.tmux]); return true; } catch { return false; }
}

function info(s) {
  try {
    const fields = tmux(s, ['display-message', '-p', '-t', s.target || (s.tmux + ':0.0'), '#{pane_dead}\t#{pane_current_path}\t#{pane_id}\t#{pane_current_command}\t#{session_name}\t#{pane_pid}']).trim().split('\t');
    if (/^[01]$/.test(fields[0]) && /^%\d+$/.test(fields[2]) && fields[4] === s.tmux) {
      s.infoCache = { at: Date.now(), fields };
      return fields;
    }
  } catch {}
  return ['1', s.cwd, '', '', '', ''];
}

async function infoAsync(s, maxAgeMs = 2000) {
  if (s.infoCache && Date.now() - s.infoCache.at < maxAgeMs) return s.infoCache.fields;
  try {
    const fields = (await tmuxAsync(s, ['display-message', '-p', '-t', s.target || (s.tmux + ':0.0'), '#{pane_dead}\t#{pane_current_path}\t#{pane_id}\t#{pane_current_command}\t#{session_name}\t#{pane_pid}'])).trim().split('\t');
    if (/^[01]$/.test(fields[0]) && /^%\d+$/.test(fields[2]) && fields[4] === s.tmux) {
      s.infoCache = { at: Date.now(), fields };
      return fields;
    }
  } catch {}
  const fallback = ['1', s.cwd, '', '', '', ''];
  s.infoCache = { at: Date.now(), fields: fallback };
  return fallback;
}

function readProcStartTime(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    if (end < 0) return '';
    return raw.slice(end + 2).split(' ')[19] || '';
  } catch {
    return '';
  }
}

function readProcessTable() {
  try {
    return run('ps', ['-e', '-o', 'pid=,ppid='])
      .split('\n')
      .map(line => line.trim().match(/^(\d+)\s+(\d+)$/))
      .filter(Boolean)
      .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
  } catch {
    return [];
  }
}

// Cleanly terminate a session's entire process tree (crucial for proot+grok, because proot
// ignores SIGHUP/SIGTERM and grok spins at 100% CPU forever if its PTY vanishes while alive).
function terminateSession(s, { killSession = false } = {}) {
  const data = info(s);
  const paneDead = data[0] === '1';
  const panePid = Number(data[5]);
  const selfPid = process.pid;
  const targets = [];

  if (Number.isInteger(panePid) && panePid > 1 && panePid !== selfPid) {
    const descendants = collectDescendants(panePid, readProcessTable()).filter(pid => pid > 1 && pid !== selfPid);
    for (const pid of descendants) {
      const startTime = readProcStartTime(pid);
      targets.push({ pid, startTime });
    }
  }

  // 1. Send SIGTERM to children first (e.g., grok before proot) BEFORE closing PTY so agents can flush.
  for (const t of targets) {
    try { process.kill(t.pid, 'SIGTERM'); } catch {}
  }

  // 2. Tear down tmux pane/session (on DELETE always kill-session even if pane_dead=1 so dead sessions don't leak).
  if (killSession && s.socket !== 'default') {
    try { tmux(s, ['kill-session', '-t', '=' + s.tmux]); } catch {}
  } else if (!paneDead) {
    try { tmux(s, ['kill-pane', '-t', s.target || (s.tmux + ':0.0')]); } catch {}
  }
  s.infoCache = null;

  // 3. Guaranteed SIGKILL fallback for any survivor (verified by /proc/<pid>/stat starttime to avoid PID reuse).
  if (targets.length) {
    setTimeout(() => {
      for (const t of targets) {
        try {
          process.kill(t.pid, 0);
          if (t.startTime && readProcStartTime(t.pid) !== t.startTime) continue;
          process.kill(t.pid, 'SIGKILL');
        } catch {}
      }
    }, 1500).unref();
  }
}

function pruneDeadOrphanSessions() {
  try {
    const known = new Set([...sessions.values()].filter(s => s.socket !== 'default').map(s => s.tmux));
    const rows = run(TMUX_BIN, ['-L', 'agentendeck', 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}'], { env: sanitizedEnv() })
      .trim().split('\n').filter(Boolean);
    const seen = new Map();
    for (const row of rows) {
      const [name, dead] = row.split('\t');
      if (!name || !name.startsWith('deck-') || known.has(name)) continue;
      seen.set(name, (seen.get(name) ?? true) && dead === '1');
    }
    for (const [name, allDead] of seen) {
      if (allDead) {
        try { run(TMUX_BIN, ['-L', 'agentendeck', 'kill-session', '-t', '=' + name], { env: sanitizedEnv() }); } catch {}
      }
    }
  } catch {}
}

// Continuous status & screen sampler (powers live UI indicators, lock-screen notification, pop-up alerts & home widget)
const screens = new Map();
const statusTrack = new Map();
const recentEvents = [];
let eventSeq = 0;
let overviewUntil = 0;
let sampling = null;
let lastStatusSig = '';

const PRESENCE_TTL_MS = 18000;
const BUSY_SETTLE_MS = 1350;
const ACTIVE_QUIET_MS = 5000;

function updateWsPresence(ws, { clientId, visible, sessionId } = {}, now = Date.now()) {
  if (!ws) return;
  if (typeof clientId === 'string' && clientId.length <= 80) ws._clientId = clientId;
  if (typeof visible === 'boolean') ws._visible = visible;
  if (visible === false) {
    ws._viewedSessionId = null;
  } else if (sessionId === null || sessionId === '') {
    ws._viewedSessionId = null;
  } else if (typeof sessionId === 'string' && sessionId.length <= 80) {
    ws._viewedSessionId = sessionId;
  }
  ws._presenceAt = now;
}

function isClientForeground(ws, now = Date.now()) {
  return ws.readyState === 1 && !!ws._authed && !!ws._visible && (now - (ws._presenceAt || 0) < PRESENCE_TTL_MS);
}

function isAppInForeground(now = Date.now()) {
  for (const ws of wss.clients) {
    if (isClientForeground(ws, now)) return true;
  }
  return false;
}

function isSessionBeingViewed(sessionId, now = Date.now()) {
  if (!sessionId) return false;
  for (const ws of wss.clients) {
    if (isClientForeground(ws, now) && ws._viewedSessionId === sessionId) return true;
  }
  return false;
}

function broadcastAll(msg) {
  const raw = JSON.stringify(msg);
  for (const ws of wss.clients) {
    if (ws.readyState === 1 && ws._authed) {
      if (ws.bufferedAmount > 4 * 1024 * 1024) continue;
      try { ws.send(raw); } catch {}
    }
  }
}

function broadcastEvent(evt, now = Date.now()) {
  const raw = JSON.stringify({ type: 'event', event: evt });
  for (const ws of wss.clients) {
    if (ws.readyState !== 1 || !ws._authed) continue;
    if (!evt.test) {
      if (!isClientForeground(ws, now)) continue;
      if (evt.sessionId && ws._viewedSessionId === evt.sessionId) continue;
    }
    if (ws.bufferedAmount > 4 * 1024 * 1024) continue;
    try { ws.send(raw); } catch {}
  }
}

function pushEvent(evt) {
  const now = Date.now();
  if (!evt.test && isSessionBeingViewed(evt.sessionId, now)) return null;
  const inForeground = !evt.test && isAppInForeground(now);
  const seq = inForeground ? eventSeq : ++eventSeq;
  const full = { seq, id: crypto.randomUUID(), time: now, ...evt };
  if (evt.test || !inForeground) {
    recentEvents.push(full);
    if (recentEvents.length > 40) recentEvents.splice(0, recentEvents.length - 40);
  }
  if (evt.test || inForeground) {
    broadcastEvent(full, now);
  }
  return full;
}

function computeSessionLive(s, now = Date.now()) {
  const v = screens.get(s.id);
  let state = 'ended';
  if (s.state === 'running') {
    let recentlyActive = false;
    if (v?.hadBusy && !v.busy) {
      const quietSince = Math.max(v.changed || 0, s.lastOutput || 0, v.busyEndedAt || 0);
      recentlyActive = quietSince > 0 && (now - quietSince) < BUSY_SETTLE_MS;
    } else {
      recentlyActive =
        (v?.changed && now - v.changed < ACTIVE_QUIET_MS) ||
        (s.lastOutput && now - s.lastOutput < ACTIVE_QUIET_MS);
    }
    state = v?.input ? 'input' : (v?.busy || recentlyActive) ? 'working' : 'idle';
  }
  if (v) {
    if (state === 'working' && !v.workingSince) v.workingSince = v.changed || s.lastOutput || now;
    if (state !== 'working') v.workingSince = 0;
  }
  const status = state === 'ended' ? '' : v?.status || '';
  const detail = state === 'ended' ? '' : v?.detail || '';
  const since = state === 'working'
    ? (v?.workingSince || now)
    : state === 'ended'
      ? (s.updated || s.created)
      : (v?.changed || v?.since || now);
  s.liveState = state;
  s.liveStatus = status;
  s.liveDetail = detail;
  s.liveSince = since;
  return { state, status, detail, since };
}

function evaluateTransitions(now = Date.now()) {
  const summary = [];
  for (const s of sessions.values()) {
    if (s.archived) { statusTrack.delete(s.id); continue; }
    const vBefore = screens.get(s.id);
    const seenBusy = !!vBefore?.busy || !!vBefore?.hadBusy;
    const live = computeSessionLive(s, now);
    summary.push({
      id: s.id,
      liveState: live.state,
      liveStatus: live.status,
      liveDetail: live.detail,
      liveSince: live.since,
      state: s.state
    });

    const prev = statusTrack.get(s.id);
    if (!prev) {
      statusTrack.set(s.id, {
        state: live.state,
        workingSince: live.state === 'working' ? now : 0,
        hadBusy: live.state === 'working' && seenBusy,
        lastNotifyAt: 0,
        lastKind: ''
      });
      continue;
    }

    if (live.state === 'working') {
      if (!prev.workingSince) prev.workingSince = now;
      if (seenBusy) prev.hadBusy = true;
    }

    const a = AGENTS[s.agent] || { name: s.agent, alias: '?', color: '#14B8A6' };
    const project = path.basename(s.cwd || '');
    const cooldownOk = now - (prev.lastNotifyAt || 0) >= 20000;

    if (prev.state !== 'input' && live.state === 'input' && (cooldownOk || prev.lastKind !== 'input')) {
      if (!isSessionBeingViewed(s.id, now)) {
        prev.lastNotifyAt = now;
        prev.lastKind = 'input';
        pushEvent({
          sessionId: s.id,
          agent: s.agent,
          agentName: a.name,
          alias: a.alias,
          color: a.color,
          title: s.title,
          project,
          kind: 'input',
          headline: serverT(activeLang(), 'waiting_input', { name: a.name }),
          status: live.status || serverT(activeLang(), 'status_question'),
          detail: live.detail || serverT(activeLang(), 'detail_approval')
        });
      }
    } else if (prev.state === 'working' && live.state === 'idle') {
      const workedMs = prev.workingSince ? now - prev.workingSince : 0;
      const minWorkedMs = (prev.hadBusy || seenBusy) ? 2000 : 4000;
      if (workedMs >= minWorkedMs && (cooldownOk || prev.lastKind !== 'done')) {
        if (!isSessionBeingViewed(s.id, now)) {
          prev.lastNotifyAt = now;
          prev.lastKind = 'done';
          pushEvent({
            sessionId: s.id,
            agent: s.agent,
            agentName: a.name,
            alias: a.alias,
            color: a.color,
            title: s.title,
            project,
            kind: 'done',
            headline: serverT(activeLang(), 'agent_done', { name: a.name }),
            status: serverT(activeLang(), 'status_ready'),
            detail: live.detail || serverT(activeLang(), 'detail_done')
          });
        }
      }
      prev.workingSince = 0;
      prev.hadBusy = false;
    } else if (prev.state === 'working' && live.state === 'ended') {
      const workedMs = prev.workingSince ? now - prev.workingSince : 0;
      const minWorkedMs = (prev.hadBusy || seenBusy) ? 2000 : 4000;
      if (workedMs >= minWorkedMs) {
        if (!isSessionBeingViewed(s.id, now)) {
          prev.lastNotifyAt = now;
          prev.lastKind = 'ended';
          pushEvent({
            sessionId: s.id,
            agent: s.agent,
            agentName: a.name,
            alias: a.alias,
            color: a.color,
            title: s.title,
            project,
            kind: 'ended',
            headline: serverT(activeLang(), 'agent_ended', { name: a.name }),
            status: serverT(activeLang(), 'status_ended'),
            detail: serverT(activeLang(), 'detail_ended')
          });
        }
      }
      prev.workingSince = 0;
      prev.hadBusy = false;
    } else if (live.state !== 'working') {
      prev.workingSince = 0;
      prev.hadBusy = false;
    }
    prev.state = live.state;
  }

  for (const id of statusTrack.keys()) {
    if (!sessions.has(id)) statusTrack.delete(id);
  }

  const sig = summary.map(x => `${x.id}:${x.state}:${x.liveState}:${x.liveStatus}:${x.liveDetail}`).join('\n');
  if (sig !== lastStatusSig) {
    lastStatusSig = sig;
    broadcastAll({ type: 'status', sessions: summary });
  }
}

async function sampleScreens() {
  if (sampling) return sampling;
  sampling = (async () => {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (s.archived) { screens.delete(s.id); continue; }
      const data = await infoAsync(s, 2500);
      const nextState = data[0] === '1' ? 'ended' : 'running';
      if (s.state !== nextState) {
        s.state = nextState;
        save();
      }
      if (s.state !== 'running') { screens.delete(s.id); continue; }
      let text;
      try { text = await tmuxAsync(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0')]); } catch { continue; }
      const hash = crypto.createHash('sha1').update(text).digest('hex');
      const old = screens.get(s.id);
      const hashChanged = !!old && old.hash !== hash;
      const changed = !old ? 0 : hashChanged ? now : old.changed;
      const parsed = readScreen(text);
      let hadBusy = false;
      let busyEndedAt = 0;
      if (parsed.busy) {
        hadBusy = true;
      } else if (old?.busy) {
        hadBusy = true;
        busyEndedAt = now;
      } else if (old?.hadBusy && old.busyEndedAt && (!hashChanged || old.workingSince)) {
        hadBusy = true;
        busyEndedAt = old.busyEndedAt;
      }
      screens.set(s.id, {
        hash,
        changed,
        sampled: now,
        since: old?.since || now,
        workingSince: old?.workingSince || 0,
        hadBusy,
        busyEndedAt,
        ...parsed
      });
    }
    evaluateTransitions(Date.now());
  })().finally(() => { sampling = null; });
  return sampling;
}

let statusLoopTick = 0;
setInterval(() => {
  statusLoopTick++;
  const active = [...sessions.values()].filter(s => !s.archived && s.state === 'running');
  if (!active.length) return;
  const now = Date.now();
  const anyHot = active.some(s =>
    s.liveState === 'working' ||
    s.liveState === 'input' ||
    (s.lastOutput && now - s.lastOutput < 10000) ||
    (s.lastInputAt && now - s.lastInputAt < 10000)
  );
  const hasClients = [...wss.clients].some(c => c.readyState === 1 && c._authed);
  const inWindow = now < overviewUntil;
  if (anyHot || ((hasClients || inWindow) && statusLoopTick % 3 === 0) || (statusLoopTick % 9 === 0)) {
    sampleScreens().catch(() => {});
  }
}, 1500).unref();

async function overview(sinceSeq = null) {
  for (const s of sessions.values()) {
    if (s.archived) continue;
    const data = await infoAsync(s, 3000);
    s.state = data[0] === '1' ? 'ended' : 'running';
  }
  const nowStart = Date.now();
  const fresh = [...screens.values()].some(v => nowStart - v.sampled < 18000);
  overviewUntil = nowStart + 90000;
  await sampleScreens();
  if (!fresh) {
    const needsSecondSample = [...sessions.values()].some(s => {
      if (s.archived || s.state !== 'running') return false;
      if (s.lastOutput && nowStart - s.lastOutput < ACTIVE_QUIET_MS) return false;
      const v = screens.get(s.id);
      return !(v?.busy || v?.input);
    });
    if (needsSecondSample) {
      await new Promise(r => setTimeout(r, 700));
      await sampleScreens();
    }
  }
  const now = Date.now();
  const rank = { input: 0, working: 1, idle: 2, ended: 3 };
  const counts = { running: 0, working: 0, input: 0, idle: 0, ended: 0 };
  const agents = {};
  const list = [...sessions.values()].filter(s => !s.archived).map(s => {
    const live = computeSessionLive(s, now);
    if (s.state === 'running') {
      counts.running++;
      (agents[s.agent] ??= 0);
      agents[s.agent]++;
    }
    counts[live.state]++;
    return {
      id: s.id,
      agent: s.agent,
      alias: AGENTS[s.agent].alias,
      short: AGENTS[s.agent].short,
      color: AGENTS[s.agent].color,
      title: s.title,
      project: path.basename(s.cwd || ''),
      state: live.state,
      status: live.status,
      detail: live.detail,
      since: live.since
    };
  }).sort((a, b) => rank[a.state] - rank[b.state] || b.since - a.since);
  const events = Number.isFinite(sinceSeq)
    ? recentEvents.filter(e => e.seq > sinceSeq)
    : recentEvents.slice(-15);
  return { version: VERSION, mode: 'local', time: now, counts, agents, sessions: list, eventSeq, events };
}

// Pane mode tracking for touch-scroll mirror terminal (alternate screen & mouse mode)
const paneModes = new Map();
async function paneMode(s) {
  try {
    const [alt, any, button, standard, sgr] = (await tmuxAsync(s, [
      'display-message', '-p', '-t', s.target || (s.tmux + ':0.0'),
      '#{alternate_on} #{mouse_any_flag} #{mouse_button_flag} #{mouse_standard_flag} #{mouse_sgr_flag}'
    ])).trim().split(' ');
    return { alt: alt === '1', mouse: any === '1' ? 'any' : button === '1' ? 'drag' : standard === '1' ? 'vt200' : 'none', sgr: sgr === '1' };
  } catch { return null; }
}
async function checkMode(s, ws) {
  const mode = await paneMode(s);
  if (!mode) return;
  const entry = paneModes.get(s.id) || {};
  entry.checkedAt = Date.now();
  const key = JSON.stringify(mode);
  if (ws) {
    entry.key = key;
    paneModes.set(s.id, entry);
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'mode', mode, sessionId: s.id }));
    return;
  }
  if (entry.key !== key) {
    entry.key = key;
    paneModes.set(s.id, entry);
    broadcast(s, { type: 'mode', mode });
  }
}
function watchMode(s, data = '') {
  if (!s.clients?.size) return;
  const windowStr = (s.modeTail || '') + data;
  s.modeTail = windowStr.slice(-16);
  const entry = paneModes.get(s.id) || {};
  const modeHint = hasModeSequence(windowStr);
  const now = Date.now();
  if (!modeHint) {
    if (entry.timer || (entry.checkedAt && now - entry.checkedAt < 12000)) return;
    entry.timer = setTimeout(() => { entry.timer = null; checkMode(s); }, 2000);
    paneModes.set(s.id, entry);
    return;
  }
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { entry.timer = null; checkMode(s); }, 250);
  paneModes.set(s.id, entry);
}

function broadcast(s, msg) {
  const raw = JSON.stringify({ ...msg, sessionId: s.id });
  for (const c of s.clients || []) {
    if (c.readyState === 1) {
      if (c.bufferedAmount > 4 * 1024 * 1024) { c.close(1013, 'Verbindung zu langsam; neu verbinden.'); continue; }
      try { c.send(raw); } catch {}
    }
  }
}

async function sendSnapshot(s, ws, { soft = false } = {}) {
  let text = '';
  try {
    if (!(await infoAsync(s, 0))[2]) throw new Error('Kein zugehöriges Terminal.');
    const target = s.target || (s.tmux + ':0.0');
    const [curRaw, capRaw] = await Promise.all([
      tmuxAsync(s, ['display-message', '-p', '-t', target, '#{cursor_x}\t#{cursor_y}\t#{cursor_flag}\t#{alternate_on}\t#{history_size}']),
      tmuxAsync(s, ['capture-pane', '-p', '-e', '-t', target, '-S', '-5000'])
    ]);
    const [x, y, visible, altOn, histRaw] = curRaw.trim().split('\t');
    if (soft && altOn === '1') return;
    const histSize = Number(histRaw) || 0;
    const capLines = capRaw.replace(/\n$/, '').split('\n');
    const histIdx = Math.min(histSize, 5000) - 1;
    s.lastSyncedHistory = histSize;
    s.lastSyncedLastHistLine = histIdx >= 0 && histIdx < capLines.length ? capLines[histIdx] : '';
    s.forceScrollSync = false;
    text = capRaw.replace(/\n$/, '').replace(/\n/g, '\r\n');
    text += '\x1b[0m\x1b[' + (Number(y) + 1) + ';' + (Number(x) + 1) + 'H\x1b[?25' + (visible === '0' ? 'l' : 'h');
  } catch { return; }
  if (ws) {
    if (ws.readyState === 1 && s.clients?.has(ws)) {
      try { ws.send(JSON.stringify({ type: 'snapshot', soft, data: text, sessionId: s.id })); } catch {}
    }
  } else {
    broadcast(s, { type: 'snapshot', soft, data: text });
  }
}

function clearScrollSync(s) {
  if (!s) return;
  if (s.scrollSyncTimer) { clearTimeout(s.scrollSyncTimer); s.scrollSyncTimer = null; }
  if (s.scrollSyncMaxTimer) { clearTimeout(s.scrollSyncMaxTimer); s.scrollSyncMaxTimer = null; }
  s.scrollDesyncPending = false;
}

async function runScrollSync(s) {
  if (!s || !sessions.has(s.id) || s.state !== 'running' || !s.clients?.size) return;
  if (paneModes.get(s.id)?.alt) return;
  if (s.scrollSyncBusy) { s.scrollDesyncPending = true; return; }
  s.scrollSyncBusy = true;
  if (s.scrollSyncTimer) { clearTimeout(s.scrollSyncTimer); s.scrollSyncTimer = null; }
  if (s.scrollSyncMaxTimer) { clearTimeout(s.scrollSyncMaxTimer); s.scrollSyncMaxTimer = null; }
  const seqBefore = s.outputSeq || 0;
  try {
    const target = s.target || (s.tmux + ':0.0');
    const [metaRaw, lastHistRaw] = await Promise.all([
      tmuxAsync(s, ['display-message', '-p', '-t', target, '#{alternate_on}\t#{history_size}']),
      tmuxAsync(s, ['capture-pane', '-p', '-e', '-t', target, '-S', '-1', '-E', '-1'])
    ]);
    const [altOn, histRaw] = metaRaw.trim().split('\t');
    if (altOn === '1') return;
    const histSize = Number(histRaw) || 0;
    const lastHistLine = lastHistRaw.replace(/\n$/, '');
    const changed = histSize !== s.lastSyncedHistory || lastHistLine !== s.lastSyncedLastHistLine || s.forceScrollSync;
    if (changed) {
      await sendSnapshot(s, null, { soft: true });
    }
  } catch {}
  finally {
    s.scrollSyncBusy = false;
    if (s.scrollDesyncPending || ((s.outputSeq || 0) !== seqBefore && s.clients?.size)) {
      s.scrollDesyncPending = false;
      scheduleScrollSync(s, false);
    }
  }
}

function scheduleScrollSync(s, force = false) {
  if (!s || !s.clients?.size || s.state !== 'running') return;
  if (paneModes.get(s.id)?.alt) return;
  if (force) s.forceScrollSync = true;
  if (s.scrollSyncTimer) clearTimeout(s.scrollSyncTimer);
  s.scrollSyncTimer = setTimeout(() => {
    s.scrollSyncTimer = null;
    runScrollSync(s).catch(() => {});
  }, 480);
  s.scrollSyncTimer.unref?.();
  if (!s.scrollSyncMaxTimer) {
    s.scrollSyncMaxTimer = setTimeout(() => {
      s.scrollSyncMaxTimer = null;
      runScrollSync(s).catch(() => {});
    }, 2000);
    s.scrollSyncMaxTimer.unref?.();
  }
}

function resizeTerminal(s, size) {
  if (s.socket === 'default') return false;
  const cols = boundedNumber(size.cols, 20, 300, 100);
  const rows = boundedNumber(size.rows, 2, 150, 30);
  if (cols === s.cols && rows === s.rows) return false;
  s.cols = cols;
  s.rows = rows;
  s.bridge?.resize?.(s.cols, s.rows);
  return true;
}

function enqueueTmux(s, args) {
  const prev = s.tmuxQueue || Promise.resolve();
  const next = prev.catch(() => {}).then(() => tmuxAsync(s, args)).catch(() => {});
  s.tmuxQueue = next;
  return next;
}

function refreshPaneStateIfStale(s, maxAgeMs = 4000) {
  if (s.infoRefreshing) return;
  if (maxAgeMs > 0 && s.infoCache && Date.now() - s.infoCache.at < maxAgeMs) return;
  s.infoRefreshing = true;
  infoAsync(s, maxAgeMs).then(data => {
    if (!sessions.has(s.id)) return;
    const nextState = data[0] === '1' ? 'ended' : 'running';
    if (s.state !== nextState) {
      s.state = nextState;
      save();
      broadcast(s, { type: 'session', session: publicSession(s) });
    }
  }).catch(() => {}).finally(() => { s.infoRefreshing = false; });
}

function closeCmdBridge(s) {
  if (!s?.cmdBridge) return;
  const cb = s.cmdBridge;
  s.cmdBridge = null;
  cb.closed = true;
  try { cb.kill(); } catch {}
}

function spawnCmdBridge(s) {
  const child = spawn(TMUX_BIN, [
    ...tmuxSocketArgs(s, { withConfig: false }),
    '-C', 'attach-session', '-f', 'ignore-size,no-output', '-t', '=' + s.tmux
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: sanitizedEnv()
  });

  const cmdBridge = {
    closed: false,
    send(line) {
      if (this.closed || child.killed || !child.stdin?.writable) return false;
      try {
        child.stdin.write(line + '\n');
        return true;
      } catch {
        return false;
      }
    },
    kill() {
      this.closed = true;
      try { child.stdin?.end(); } catch {}
      try { child.kill('SIGTERM'); } catch {}
    }
  };

  child.stdin.on('error', () => {
    if (s.cmdBridge === cmdBridge) s.cmdBridge = null;
  });
  let outBuf = '';
  child.stdout.on('data', chunk => {
    outBuf += chunk.toString('utf8');
    let nl;
    while ((nl = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, nl);
      outBuf = outBuf.slice(nl + 1);
      if (line.startsWith('%exit') || line.startsWith('%pane-died') || line.startsWith('%session-closed') || line.includes('[dead]')) {
        s.infoCache = null;
        refreshPaneStateIfStale(s, 0);
      }
    }
    if (outBuf.length > 16384) outBuf = outBuf.slice(-4096);
  });
  child.stderr.resume();
  child.on('error', () => { if (s.cmdBridge === cmdBridge) s.cmdBridge = null; });
  child.on('exit', () => { if (s.cmdBridge === cmdBridge) s.cmdBridge = null; });
  return cmdBridge;
}

function ensureCmdBridge(s) {
  if (s.cmdBridge && !s.cmdBridge.closed) return s.cmdBridge;
  if (s.state === 'ended') return null;
  const cb = spawnCmdBridge(s);
  s.cmdBridge = cb;
  if (!s.clients?.size) scheduleBridgeIdle(s);
  return cb;
}

function redrawTerminal(s) {
  const pty = s.bridge?.pty;
  if (s.socket === 'default' || !pty || !/^\/dev\/[\w/.-]+$/.test(pty)) return;
  if (s.cmdBridge?.send(`refresh-client -t ${pty}`)) return;
  enqueueTmux(s, ['refresh-client', '-t', pty]);
}

function spawnPtyBridge(s) {
  const cwd = fs.existsSync(s.cwd) ? s.cwd : HOME;
  const child = spawn('python3', [
    PTY_BRIDGE,
    String(s.cols || 100),
    String(s.rows || 30),
    cwd,
    TMUX_BIN, '-L', 'agentendeck', 'attach-session', '-t', '=' + s.tmux
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: sanitizedEnv()
  });

  const bridge = {
    pty: '',
    resize(cols, rows) {
      if (!child.killed && child.stdin?.writable) {
        try { child.stdin.write(JSON.stringify({ resize: [cols, rows] }) + '\n'); } catch {}
      }
    },
    kill() {
      try { child.kill('SIGTERM'); } catch {}
    }
  };

  let errBuf = '';
  child.stderr.on('data', chunk => {
    errBuf += chunk.toString('utf8');
    const nl = errBuf.indexOf('\n');
    if (nl >= 0) {
      const first = errBuf.slice(0, nl);
      errBuf = errBuf.slice(nl + 1);
      try {
        const meta = JSON.parse(first);
        if (meta.tty) bridge.pty = meta.tty;
      } catch {}
    }
  });

  const decoder = new StringDecoder('utf8');
  child.stdout.on('data', chunk => {
    const data = decoder.write(chunk);
    if (!data) return;
    s.outputSeq = (s.outputSeq || 0) + 1;
    const visible = hasVisibleOutput(data);
    if (visible) s.lastOutput = Date.now();
    broadcast(s, { type: 'output', data });
    watchMode(s, data);
    if (visible && hasScrollDesync(data, s.rows)) {
      scheduleScrollSync(s, /\x1b\[[23]J/.test(data));
    }
  });

  child.on('error', () => { s.bridge = null; });
  child.on('exit', () => {
    if (s.bridge === bridge) s.bridge = null;
    if (!sessions.has(s.id)) return;
    if (bridge.idleClosed) return;
    closeCmdBridge(s);
    s.state = exists(s) && info(s)[0] !== '1' ? 'running' : 'ended';
    save();
    broadcast(s, { type: 'session', session: publicSession(s) });
  });

  return bridge;
}

function cancelBridgeIdle(s) {
  if (s?.bridgeIdleTimer) {
    clearTimeout(s.bridgeIdleTimer);
    s.bridgeIdleTimer = null;
  }
}

function scheduleBridgeIdle(s) {
  if (!s || s.clients?.size) return;
  clearScrollSync(s);
  cancelBridgeIdle(s);
  s.bridgeIdleTimer = setTimeout(() => {
    s.bridgeIdleTimer = null;
    if (s.clients?.size) return;
    if (s.bridge) {
      s.bridge.idleClosed = true;
      try { s.bridge.kill(); } catch {}
      s.bridge = null;
    }
    closeCmdBridge(s);
  }, 30000);
  s.bridgeIdleTimer.unref?.();
}

function connect(s) {
  cancelBridgeIdle(s);
  if (!s.bridge && !exists(s)) return;
  if (!s.cmdBridge && s.state !== 'ended') s.cmdBridge = spawnCmdBridge(s);
  if (s.bridge) return;
  if (s.socket === 'default') {
    const child = spawn(TMUX_BIN, ['-C', 'attach-session', '-f', 'ignore-size,read-only', '-t', '=' + s.tmux], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: sanitizedEnv()
    });
    s.bridge = child;
    let pending = Buffer.alloc(0);
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      let at;
      while ((at = pending.indexOf(10)) >= 0) {
        const line = pending.subarray(0, at);
        pending = pending.subarray(at + 1);
        const header = line.subarray(0, 80).toString('ascii').match(/^%output (%\d+) /);
        if (header && header[1] === s.target) {
          const data = decoder.write(decodeControlOutput(line.subarray(header[0].length)));
          s.outputSeq = (s.outputSeq || 0) + 1;
          const visible = hasVisibleOutput(data);
          if (visible) s.lastOutput = Date.now();
          broadcast(s, { type: 'output', data });
          watchMode(s, data);
          if (visible && hasScrollDesync(data, s.rows)) {
            scheduleScrollSync(s, /\x1b\[[23]J/.test(data));
          }
        }
      }
    });
    child.on('error', () => { s.bridge = null; });
    child.on('exit', () => {
      if (s.bridge === child) s.bridge = null;
      if (!child.idleClosed) {
        closeCmdBridge(s);
        broadcast(s, { type: 'session', session: publicSession(s) });
      }
    });
    return;
  }
  s.bridge = spawnPtyBridge(s);
}

function session(id) {
  const s = sessions.get(id);
  if (!s) throw new ApiError(404, 'Sitzung nicht gefunden.');
  return s;
}

function history(req) {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', [path.join(ROOT, 'server', 'history.py')], {
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      env: sanitizedEnv()
    }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify(req));
  });
}

const indexCache = new Map();
async function index(agent) {
  const hit = indexCache.get(agent);
  if (hit && Date.now() - hit.at < 8000) return hit.value;
  const value = await history({ action: 'index', agent });
  indexCache.set(agent, { at: Date.now(), value });
  return value;
}

const USAGE_FILE = path.join(STATE, 'usage-cache.json');
const USAGE_TTL_MS = 5 * 60 * 1000;
let usageCache = { updatedAt: 0, agents: {} };
try {
  const saved = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  if (saved && typeof saved === 'object' && saved.agents) usageCache = saved;
} catch {}
let usagePending = null;

function runUsageProbe() {
  return new Promise((resolve, reject) => {
    execFile('python3', [path.join(ROOT, 'server', 'usage.py')], {
      timeout: 32000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...sanitizedEnv(), DECK_STATE: STATE }
    }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}

function refreshUsage({ force = false } = {}) {
  const fresh = usageCache.updatedAt && (Date.now() - usageCache.updatedAt < USAGE_TTL_MS);
  if (!force && fresh && Object.keys(usageCache.agents || {}).length >= 4) {
    return Promise.resolve(usageCache);
  }
  if (usagePending) return usagePending;
  usagePending = runUsageProbe().then(res => {
    if (res && typeof res === 'object' && res.agents) {
      const merged = { ...(usageCache.agents || {}) };
      for (const k of Object.keys(AGENTS)) {
        const next = res.agents[k];
        if (next && next.ok) merged[k] = { ...next, updatedAt: res.updatedAt || Date.now() };
        else if (!merged[k]) merged[k] = next || { weekly: null, fiveHour: null, ok: false };
      }
      usageCache = { updatedAt: res.updatedAt || Date.now(), agents: merged };
      try {
        fs.writeFileSync(USAGE_FILE + '.tmp', JSON.stringify(usageCache, null, 2), { mode: 0o600 });
        fs.renameSync(USAGE_FILE + '.tmp', USAGE_FILE);
      } catch {}
    }
    return usageCache;
  }).catch(() => usageCache).finally(() => { usagePending = null; });
  return usagePending;
}

async function transcript(s) {
  if (s.nativeCache && Date.now() - s.nativeCache.at < 4000) return s.nativeCache.data;
  if (!s.nativeId) {
    const candidates = await index(s.agent);
    const found = Array.isArray(candidates)
      ? candidates.filter(x =>
          x.cwd === s.cwd &&
          x.updated >= s.created - 2000 &&
          !(s.baselineIds || []).includes(x.id) &&
          !([...sessions.values()].some(other => other.id !== s.id && other.nativeId === x.id))
        )
      : [];
    if (found.length === 1) {
      s.nativeId = found[0].id;
      save();
    } else if (found.length > 1) {
      let first = '';
      try {
        first = fs.readFileSync(path.join(STATE, s.id + '.jsonl'), 'utf8')
          .trim().split('\n').map(JSON.parse).find(x => x.type === 'prompt')?.text || '';
      } catch {}
      if (first) {
        const matches = [];
        for (const candidate of found.slice(0, 12)) {
          const h = await history({ action: 'messages', agent: s.agent, id: candidate.id });
          if (h.messages?.some(m => m.role === 'user' && m.text.includes(first))) matches.push(candidate);
        }
        if (matches.length === 1) { s.nativeId = matches[0].id; save(); }
      }
    }
  }
  const data = s.nativeId ? await history({ action: 'messages', agent: s.agent, id: s.nativeId }) : { messages: [], usage: {} };
  if (!data.messages?.length) {
    try {
      data.messages = fs.readFileSync(path.join(STATE, s.id + '.jsonl'), 'utf8')
        .trim().split('\n').filter(Boolean).map(JSON.parse)
        .filter(x => x.type === 'prompt')
        .map((x, i) => ({ id: String(i), role: 'user', text: x.text, time: x.time }));
    } catch { data.messages = []; }
    data.pending = true;
  }
  s.nativeCache = { at: Date.now(), data };
  return data;
}

async function create(body) {
  const agent = body.agent;
  if (!Object.hasOwn(AGENTS, agent)) throw new ApiError(400, 'Unzulässiger Agent.');
  const cwd = safePath(body.cwd || HOME);
  if (!fs.statSync(cwd).isDirectory()) throw new ApiError(400, 'Arbeitsordner fehlt.');
  if ([...sessions.values()].filter(x => x.state === 'running' && x.socket !== 'default').length >= 24) {
    throw new ApiError(409, '24 Sitzungen laufen bereits.');
  }
  const id = crypto.randomUUID();
  const nativeId = body.nativeId;
  if (nativeId && !/^[a-zA-Z0-9_-]{6,150}$/.test(nativeId)) throw new ApiError(400, 'Ungültige Verlaufs-ID.');
  if (nativeId) {
    const found = (await index(agent)).find(x => x.id === nativeId);
    if (!found) throw new ApiError(404, 'Verlauf nicht gefunden.');
  }
  const s = {
    id,
    agent,
    cwd,
    title: String(body.title || `${AGENTS[agent].name} · ${path.basename(cwd)}`).slice(0, 120),
    created: Date.now(),
    updated: Date.now(),
    tmux: 'deck-' + id.slice(0, 12),
    socket: 'deck',
    state: 'running',
    pinned: false,
    archived: false,
    cols: 100,
    rows: 30,
    mode: body.mode || 'local',
    nativeId: nativeId || (agent === 'claude' || agent === 'grok' ? id : null),
    clients: new Set()
  };
  if (!s.nativeId) s.baselineIds = (await index(agent)).map(x => x.id);

  let worktree = null;
  if (body.worktree) {
    const top = run('git', ['-C', cwd, 'rev-parse', '--show-toplevel']).trim();
    const dest = path.join(STATE, 'worktrees', id.slice(0, 12));
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    run('git', ['-C', top, 'worktree', 'add', '-b', 'deck/' + id.slice(0, 12), dest]);
    s.cwd = dest;
    s.worktree = { source: top, branch: 'deck/' + id.slice(0, 12) };
    worktree = dest;
  }

  const args = agentArgs(agent, { ...body, nativeId, sessionId: s.nativeId });
  const agentExtraEnv = settingsStore.getAgentEnv(agent);
  let envSecretFile = null;
  let launchCmd = [AGENTS[agent].executable, ...args];
  if (Object.keys(agentExtraEnv).length > 0) {
    envSecretFile = path.join(STATE, 'env-' + id.slice(0, 12) + '-' + crypto.randomBytes(4).toString('hex'));
    const lines = Object.entries(agentExtraEnv)
      .map(([k, v]) => `export ${k}='${String(v).replaceAll("'", "'\\''")}'`);
    fs.writeFileSync(envSecretFile, lines.join('\n') + '\n', { mode: 0o600 });
    launchCmd = [
      path.join(PREFIX, 'bin', 'bash'),
      '-c',
      'f="$1"; shift; [ -f "$f" ] && . "$f"; rm -f "$f"; exec "$@"',
      '_',
      envSecretFile,
      AGENTS[agent].executable,
      ...args
    ];
  }
  const envArgs = [
    ENV_BIN,
    `HOME=${HOME}`,
    `PREFIX=${PREFIX}`,
    `PATH=${cleanPath()}`,
    'TERM=xterm-256color',
    'COLORTERM=truecolor',
    'LANG=en_US.UTF-8',
    ...(process.env.TMPDIR ? [`TMPDIR=${process.env.TMPDIR}`] : []),
    ...(safeLdPreload() ? [`LD_PRELOAD=${safeLdPreload()}`] : []),
    ...(agent === 'claude' ? ['IS_SANDBOX=1'] : []),
    ...launchCmd
  ];
  const argv = ['new-session', '-d', '-s', s.tmux, '-c', s.cwd, '-x', '100', '-y', '30', ...envArgs];
  try {
    tmux(s, argv);
  } catch (e) {
    if (envSecretFile) { try { fs.unlinkSync(envSecretFile); } catch {} }
    if (worktree) s.worktreeError = 'Worktree bleibt zur Kontrolle bestehen.';
    throw new ApiError(500, 'Agent konnte nicht gestartet werden: ' + String(e.stderr || e.message).slice(0, 700));
  }
  tmux(s, ['set-window-option', '-t', '=' + s.tmux, 'remain-on-exit', 'on']);
  const logfile = path.join(STATE, id + '.terminal');
  fs.writeFileSync(logfile, '', { mode: 0o600 });
  try {
    tmux(s, ['pipe-pane', '-o', '-t', s.tmux + ':0.0', `exec cat >> '${logfile.replaceAll("'", "'\\''")}'`]);
  } catch {
    try { tmux(s, ['kill-session', '-t', '=' + s.tmux]); } catch {}
    throw new ApiError(500, 'Terminalprotokoll konnte nicht angelegt werden.');
  }
  sessions.set(id, s);
  append(s, { type: 'created', agent, cwd: s.cwd });
  save();
  connect(s);
  scheduleBridgeIdle(s);
  return publicSession(s);
}

// Strip automated terminal-emulator query replies (OSC 10/11/12, DA1/DA2, CPR, XTVERSION, focus)
// so xterm.js responses never leak into agent prompts.
const TERM_REPLY_RE = /\x1b\]1[012];[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[?>=][\d;]*c|\x1bP>\|[^\x1b]*\x1b\\|\x1b\[\?\d+;\d+\$y|\x1b\[\d+;\d+R|\x1b\[[IO]/g;

function stripTermReplies(data) {
  return typeof data === 'string' ? data.replace(TERM_REPLY_RE, '') : '';
}

// Raw terminal bytes (typing, Backspace, arrows, SGR mouse wheel, Ctrl keys):
// Always send verbatim hex via `send-keys -H` over a persistent tmux control-mode pipe
// (zero fork/exec, <1ms latency, non-blocking) with an ordered async fallback.
function input(s, data) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > 256 * 1024) throw new ApiError(400, 'Eingabe zu groß.');
  if (s.state === 'ended' || s.infoCache?.fields?.[0] === '1') {
    throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
  }
  refreshPaneStateIfStale(s, 4000);
  const clean = stripTermReplies(data);
  if (!clean) return;
  if (clean.includes('\r') || clean.includes('\n')) s.lastInputAt = Date.now();
  const buf = Buffer.from(clean, 'utf8');
  const chunks = formatHexChunks(buf, 256);
  const safeTarget = safeTmuxTarget(s);
  const cmdBridge = safeTarget ? ensureCmdBridge(s) : null;
  if (cmdBridge) {
    let allSent = true;
    for (let i = 0; i < chunks.length; i++) {
      if (!cmdBridge.send(`send-keys -t ${safeTarget} -H ${chunks[i]}`)) {
        allSent = false;
        const rawTarget = s.target || (s.tmux + ':0.0');
        for (let j = i; j < chunks.length; j++) {
          enqueueTmux(s, ['send-keys', '-t', rawTarget, '-H', ...chunks[j].split(' ')]);
        }
        break;
      }
    }
    if (allSent) return;
  } else {
    const rawTarget = s.target || (s.tmux + ':0.0');
    for (const hex of chunks) {
      enqueueTmux(s, ['send-keys', '-t', rawTarget, '-H', ...hex.split(' ')]);
    }
  }
}

// Structured user prompt from composer / schedule:
// Uses `tmux paste-buffer -p -r` so tmux itself wraps in real bracketed paste (\x1b[200~...\x1b[201~)
// only when the target agent enabled ?2004h, without ever printing literal `^[[200~`.
async function pastePrompt(s, text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024) throw new ApiError(400, 'Nachricht zu groß.');
  if ((await infoAsync(s, 1500))[0] === '1') throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
  s.lastInputAt = Date.now();
  const temp = path.join(STATE, s.id + '.prompt-' + crypto.randomBytes(4).toString('hex'));
  await fsp.writeFile(temp, text, { mode: 0o600 });
  try {
    await tmuxAsync(s, ['load-buffer', '-b', 'deck-' + s.id, temp]);
    await tmuxAsync(s, ['paste-buffer', '-p', '-r', '-d', '-b', 'deck-' + s.id, '-t', s.target || (s.tmux + ':0.0')]);
  } finally {
    await fsp.unlink(temp).catch(() => {});
  }
}

function key(s, name) {
  if (s.state === 'ended' || s.infoCache?.fields?.[0] === '1') {
    throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
  }
  const allowed = {
    'enter': 'Enter', 'escape': 'Escape', 'tab': 'Tab', 'shift-tab': 'BTab',
    'up': 'Up', 'down': 'Down', 'left': 'Left', 'right': 'Right',
    'ctrl-c': 'C-c', 'ctrl-d': 'C-d', 'ctrl-o': 'C-o', 'ctrl-r': 'C-r',
    'ctrl-t': 'C-t', 'ctrl-b': 'C-b', 'ctrl-l': 'C-l', 'ctrl-v': 'C-v',
    'ctrl-s': 'C-s', 'page-up': 'PPage', 'page-down': 'NPage',
    'home': 'Home', 'end': 'End', 'backspace': 'BSpace', 'rewind': 'Escape',
    'f5': 'F5', 'f6': 'F6', 'f7': 'F7'
  };
  if (!Object.hasOwn(allowed, name)) throw new ApiError(400, 'Unbekannte Taste.');
  refreshPaneStateIfStale(s, 4000);
  if (name === 'enter') s.lastInputAt = Date.now();
  const keys = name === 'rewind' ? [allowed[name], 'Escape'] : [allowed[name]];
  const safeTarget = safeTmuxTarget(s);
  const cmdBridge = safeTarget ? ensureCmdBridge(s) : null;
  if (cmdBridge && cmdBridge.send(`send-keys -t ${safeTarget} ${keys.join(' ')}`)) return;
  enqueueTmux(s, ['send-keys', '-t', s.target || (s.tmux + ':0.0'), ...keys]);
}

async function importLive() {
  let rows;
  try {
    rows = run(TMUX_BIN, ['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_pid}\t#{session_created}']).trim().split('\n').filter(Boolean);
  } catch { return []; }
  const found = [];
  let tree = '';
  try { tree = run('ps', ['-e', '-o', 'pid=,ppid=,comm=,args=']); } catch {}
  const lines = tree.split('\n').map(x => x.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean);

  for (const line of rows) {
    const [name, target, cwd, command, pid, started] = line.split('\t');
    let agent = /^claude(?:-|$)/.test(name) ? 'claude'
      : /^codex(?:-|$)/.test(name) ? 'codex'
      : /^grok(?:-|$)/.test(name) ? 'grok'
      : /^(?:agy|antigravity)(?:-|$)/.test(name) ? 'antigravity'
      : /^(?:oc|opencode)(?:-|$)/.test(name) ? 'opencode'
      : /^(?:hm|hermes)(?:-|$)/.test(name) ? 'hermes'
      : null;

    const descendants = new Set([pid]);
    for (let n = 0; n < 10; n++) {
      for (const p of lines) if (descendants.has(p[2])) descendants.add(p[1]);
    }
    const patterns = {
      antigravity: /(^|\/)agy(?:\.|\s|$)/,
      claude: /(^|\/)claude(?:\s|$)/,
      codex: /(^|\/)codex(?:\s|$)/,
      grok: /(^|\/)grok(?:\s|$)/,
      opencode: /(^|\/)opencode(?:\s|$)/,
      hermes: /(^|\/)hermes(?:\s|$)/
    };
    const nativeCommands = {
      antigravity: ['agy'],
      claude: ['claude'],
      codex: ['codex', 'codex.exe'],
      grok: ['grok'],
      opencode: ['opencode'],
      hermes: ['hermes']
    };

    if (!agent) {
      // Also detect by running process inside pane even if tmux session name is custom
      for (const candidate of Object.keys(nativeCommands)) {
        if (nativeCommands[candidate].includes(command) || lines.some(p => descendants.has(p[1]) && patterns[candidate].test(p[4]))) {
          agent = candidate;
          break;
        }
      }
    }
    if (!agent || !nativeCommands[agent]) continue;
    if (!nativeCommands[agent].includes(command) && !lines.some(p => descendants.has(p[1]) && patterns[agent].test(p[4]))) continue;

    let s = [...sessions.values()].find(x => x.target === target && x.socket === 'default');
    if (!s) {
      s = {
        id: crypto.randomUUID(),
        agent,
        cwd,
        title: `${AGENTS[agent].name} · Termux (${name})`,
        tmux: name,
        target,
        socket: 'default',
        state: 'running',
        created: Number(started) * 1000 || Date.now(),
        updated: Date.now(),
        imported: true,
        clients: new Set()
      };
      sessions.set(s.id, s);
      append(s, { type: 'imported' });
    }
    found.push(publicSession(s));
  }
  save();
  return found;
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function body(req, max = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new ApiError(413, 'Anfrage zu groß.');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks) || '{}'); } catch { throw new ApiError(400, 'Ungültiges JSON.'); }
}

async function multipart(req, s) {
  const folder = path.join(STATE, 'uploads', s.id);
  await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
  const files = [];
  let failure;
  const pending = [];
  await new Promise((resolve, reject) => {
    const b = Busboy({ headers: req.headers, limits: { fileSize: 128 * 1024 * 1024, files: 12, fields: 10 } });
    b.on('file', (field, stream, meta) => {
      const name = path.basename(meta.filename || 'datei').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 140);
      const dest = path.join(folder, crypto.randomBytes(5).toString('hex') + '-' + name);
      const out = fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 });
      files.push({ name, path: dest, mime: mime(dest) });
      stream.on('limit', () => { failure = new ApiError(413, 'Datei ist größer als 128 MB.'); });
      pending.push(new Promise((ok, no) => { out.on('finish', ok); out.on('error', no); stream.on('error', no); stream.pipe(out); }));
    });
    b.on('filesLimit', () => { failure = new ApiError(413, 'Höchstens 12 Dateien pro Upload.'); });
    b.on('error', reject);
    b.on('close', resolve);
    req.on('aborted', () => reject(new Error('Upload abgebrochen')));
    req.pipe(b);
  });
  await Promise.all(pending);
  if (failure) {
    await Promise.all(files.map(f => fsp.unlink(f.path).catch(() => {})));
    throw failure;
  }
  append(s, { type: 'upload', files });
  return files;
}

function sessionBrainDir(s) {
  if (!s || s.agent !== 'antigravity' || !s.nativeId || !/^[a-zA-Z0-9_-]{6,150}$/.test(s.nativeId)) return null;
  const dir = path.join(HOME, '.gemini', 'antigravity-cli', 'brain', s.nativeId);
  try { return fs.realpathSync(dir); } catch { return null; }
}

function filePath(s, inputPath, missing = false) {
  try {
    return safePath(inputPath, defaultRoots(), { allowMissing: missing });
  } catch (err) {
    if (!missing && err instanceof ApiError && err.status === 403 && typeof inputPath === 'string' && !inputPath.includes('\0') && path.isAbsolute(inputPath)) {
      const brainDir = sessionBrainDir(s);
      if (brainDir) {
        try {
          const resolved = fs.realpathSync(inputPath);
          if (
            resolved.startsWith(brainDir + '/') &&
            !resolved.includes('/.system_generated/') &&
            /\.(png|jpe?g|webp|gif|svg)$/i.test(resolved)
          ) {
            return resolved;
          }
        } catch {}
      }
    }
    throw err;
  }
}

async function artifacts(s) {
  const found = [];
  const stack = [s.cwd, path.join(STATE, 'uploads', s.id)];
  const brainDir = sessionBrainDir(s);
  if (brainDir) stack.push(brainDir);
  let visited = 0;
  while (stack.length && visited < 240) {
    const dir = stack.shift();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    visited++;
    const inBrain = !!(brainDir && (dir === brainDir || dir.startsWith(brainDir + '/')));
    for (const e of entries) {
      if (e.name.startsWith('.') || ['node_modules', 'vendor', 'build', 'target', 'dist-cache', '__pycache__', 'venv', 'state'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const baseDepth = inBrain ? brainDir.split('/').length : s.cwd.split('/').length;
        if (p.split('/').length - baseDepth < 5) stack.push(p);
        continue;
      }
      const extRe = inBrain ? /\.(png|jpe?g|webp|gif|svg)$/i : /\.(png|jpe?g|webp|gif|svg|pdf|mp4|webm|html|apk|zip|csv|xlsx|pptx|docx|md)$/i;
      if (!e.isFile() || !extRe.test(p)) continue;
      try {
        const st = await fsp.stat(p);
        if (st.mtimeMs >= s.created - 2000 || p.includes('/uploads/' + s.id + '/') || inBrain) {
          found.push({ path: p, name: e.name, size: st.size, modified: st.mtimeMs, mime: mime(p) });
        }
      } catch {}
    }
  }
  return found.sort((a, b) => b.modified - a.modified).slice(0, 100);
}

async function transcribe(wav, langOverride = null) {
  const uiLang = activeLang();
  const rt = settingsStore.resolveSttRuntime(langOverride);
  if (!rt.cloud) throw new ApiError(503, serverT(uiLang, 'stt_local_only'));
  if (!rt.endpoint) throw new ApiError(503, serverT(uiLang, 'stt_bad_endpoint'));
  if (!rt.apiKey && !rt.loopback) {
    throw new ApiError(503, serverT(uiLang, 'stt_no_key', { provider: rt.label }));
  }
  const form = new FormData();
  if (rt.model) form.set('model', rt.model);
  if (rt.language && rt.language !== 'auto') form.set('language', rt.language);
  if (rt.prompt) form.set('prompt', rt.prompt);
  form.set('file', new Blob([wav], { type: 'audio/wav' }), 'recording.wav');
  const headers = {};
  if (rt.apiKey) headers.Authorization = 'Bearer ' + rt.apiKey;
  if (rt.provider === 'openrouter') headers['X-Title'] = 'Agent Deck';
  const response = await fetch(rt.endpoint, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(90000)
  });
  if (!response.ok) {
    let detail = '';
    try {
      const errBody = await response.json();
      detail = errBody?.error?.message || errBody?.error || '';
    } catch {}
    const msg = serverT(uiLang, 'stt_http_error', { status: response.status });
    throw new ApiError(502, detail ? `${msg} ${String(detail).slice(0, 180)}` : msg);
  }
  const parsed = await response.json();
  return { text: parsed.text || '', model: rt.model, provider: rt.provider };
}

function isTrustedOrigin(origin) {
  if (!origin) return true;
  return [
    'http://deck.local',
    'https://deck.local',
    'http://127.0.0.1:' + PORT,
    'http://localhost:' + PORT
  ].includes(origin);
}

async function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1:' + PORT);
  let p = url.pathname;
  if (p.startsWith(PREFIX_PATH + '/')) p = p.slice(PREFIX_PATH.length);
  else if (p === PREFIX_PATH) p = '/';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  const origin = req.headers.origin;
  if (origin && isTrustedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    if (!isTrustedOrigin(origin)) throw new ApiError(403, 'Origin abgelehnt.');
    res.writeHead(204, {
      'Access-Control-Allow-Headers': 'Authorization,Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Max-Age': '600'
    });
    return res.end();
  }
  if (p === '/health') return json(res, 200, { ok: true, name: 'Agent Deck Local', version: VERSION, mode: 'local', home: HOME, agents: Object.keys(AGENTS) });
  if (p.startsWith('/preview/')) {
    const [, , ticket, ...rest] = p.split('/');
    const t = previews.get(ticket);
    if (!t || t.expires < Date.now()) throw new ApiError(403, 'Vorschau abgelaufen.');
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: t.port,
      path: '/' + rest.join('/') + url.search,
      method: req.method,
      headers: { 'Content-Type': req.headers['content-type'] || 'text/html', Accept: req.headers.accept || '*/*', Host: 'localhost:' + t.port }
    }, r => {
      const h = { ...r.headers };
      delete h['set-cookie'];
      delete h['access-control-allow-origin'];
      res.writeHead(r.statusCode, h);
      r.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'Vorschau-Server nicht erreichbar.' }); else res.destroy(); });
    req.pipe(upstream);
    return;
  }
  if (!p.startsWith('/api/')) {
    const assets = path.join(ROOT, 'app', 'src', 'main', 'assets');
    const file = path.resolve(assets, '.' + (p === '/' ? '/index.html' : p));
    if (!file.startsWith(assets + '/')) throw new ApiError(403, 'Pfad abgelehnt.');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ApiError(404, 'Nicht gefunden.');
    res.setHeader('Content-Type', mime(file));
    res.setHeader('Cache-Control', 'no-cache');
    return fs.createReadStream(file).pipe(res);
  }
  if (!authOK(req.headers.authorization, TOKEN)) throw new ApiError(401, 'Verbindungsschlüssel fehlt oder ist ungültig.');
  if (origin && !isTrustedOrigin(origin)) throw new ApiError(403, 'Origin abgelehnt.');

  // Nur in Test-Builds (DECK_DEV_EXEC=1): Befehl in der App-Umgebung ausführen.
  if (p === '/api/dev/exec' && req.method === 'POST' && process.env.DECK_DEV_EXEC === '1') {
    const b = await body(req, 64 * 1024);
    const timeout = boundedNumber(b.timeout, 1, 1800, 120) * 1000;
    const result = await new Promise(resolve => {
      execFile(path.join(PREFIX, 'bin', 'bash'), ['-lc', String(b.cmd || '')], {
        cwd: HOME, timeout, maxBuffer: 8 * 1024 * 1024, env: process.env
      }, (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        signal: err?.signal || null,
        stdout: String(stdout).slice(-200000),
        stderr: String(stderr).slice(-50000)
      }));
    });
    return json(res, 200, result);
  }

  if (p === '/api/config') {
    const pub = settingsStore.getPublicSettings();
    return json(res, 200, {
      agents: AGENTS,
      home: HOME,
      mode: 'local',
      language: pub.language,
      stt: pub.stt.cloudReady ? pub.stt.provider : 'android-local',
      sttConfig: pub.stt,
      limits: { sessions: 24, fileMB: 128 },
      version: VERSION
    });
  }
  if (p === '/api/settings' && req.method === 'GET') {
    return json(res, 200, settingsStore.getPublicSettings());
  }
  if (p === '/api/settings' && req.method === 'PATCH') {
    const b = await body(req, 64 * 1024);
    return json(res, 200, settingsStore.patchSettings(b, activeLang()));
  }
  if (p === '/api/overview' && req.method === 'GET') {
    const rawSince = url.searchParams.get('since');
    const sinceSeq = rawSince !== null && /^\d+$/.test(rawSince) ? Number(rawSince) : null;
    return json(res, 200, await overview(sinceSeq));
  }
  if (p === '/api/presence' && req.method === 'POST') {
    const b = await body(req, 8 * 1024);
    const now = Date.now();
    const cid = typeof b.clientId === 'string' ? b.clientId : '';
    for (const ws of wss.clients) {
      if (ws.readyState === 1 && ws._authed && (!cid || ws._clientId === cid)) {
        updateWsPresence(ws, {
          clientId: cid || ws._clientId,
          visible: !!b.visible,
          sessionId: b.visible ? (b.sessionId || null) : null
        }, now);
      }
    }
    return json(res, 200, { ok: true });
  }
  if (p === '/api/notify/test' && req.method === 'POST') {
    const active = [...sessions.values()].find(s => !s.archived && s.state === 'running');
    const agent = active?.agent || 'antigravity';
    const a = AGENTS[agent] || AGENTS.antigravity;
    const evt = pushEvent({
      sessionId: active?.id || '',
      agent,
      agentName: a.name,
      alias: a.alias,
      color: a.color,
      title: active?.title || 'Agent Deck Local',
      project: active ? path.basename(active.cwd || '') : 'home',
      kind: 'done',
      test: true,
      headline: serverT(activeLang(), 'test_headline', { name: a.name }),
      status: serverT(activeLang(), 'status_ready'),
      detail: serverT(activeLang(), 'test_detail')
    });
    return json(res, 200, { ok: true, event: evt });
  }
  if (p === '/api/usage' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    if (force) {
      const data = await refreshUsage({ force: true });
      return json(res, 200, { ...data, refreshing: false });
    }
    const stale = !usageCache.updatedAt || (Date.now() - usageCache.updatedAt >= USAGE_TTL_MS);
    if (stale && !usagePending) refreshUsage({ force: false }).catch(() => {});
    return json(res, 200, { ...usageCache, refreshing: !!usagePending });
  }
  if (p === '/api/sessions' && req.method === 'GET') {
    const now = Date.now();
    await Promise.all([...sessions.values()].map(async s => {
      const data = await infoAsync(s, 2000);
      s.state = data[0] === '1' ? 'ended' : 'running';
      if (data[1] && data[0] !== '1') s.cwd = data[1];
      computeSessionLive(s, now);
    }));
    return json(res, 200, [...sessions.values()].map(publicSession));
  }
  if (p === '/api/sessions' && req.method === 'POST') return json(res, 201, await create(await body(req)));
  if (p === '/api/import' && req.method === 'POST') return json(res, 200, await importLive());
  if (p === '/api/history') {
    const agent = url.searchParams.get('agent');
    if (!Object.hasOwn(AGENTS, agent)) throw new ApiError(400, 'Unbekannter Agent.');
    return json(res, 200, await index(agent));
  }
  if (p === '/api/projects') {
    const list = [HOME];
    for (const base of [path.join(HOME, 'projects'), HOME]) {
      try {
        for (const e of await fsp.readdir(base, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith('.')) {
            const dir = path.join(base, e.name);
            if (dir !== path.join(HOME, 'projects')) list.push(dir);
          }
        }
      } catch {}
    }
    return json(res, 200, [...new Set(list)]);
  }
  if (p === '/api/transcribe' && req.method === 'POST') {
    const chunks = [];
    let count = 0;
    for await (const c of req) {
      count += c.length;
      if (count > 12 * 1024 * 1024) throw new ApiError(413, serverT(activeLang(), 'recording_too_long'));
      chunks.push(c);
    }
    const wav = Buffer.concat(chunks);
    if (wav.subarray(0, 4).toString() !== 'RIFF') throw new ApiError(400, serverT(activeLang(), 'wav_expected'));
    const langOverride = url.searchParams.get('lang') || null;
    return json(res, 200, await transcribe(wav, langOverride));
  }

  const m = p.match(/^\/api\/sessions\/([a-f0-9-]+)(?:\/(.*))?$/);
  if (!m) throw new ApiError(404, 'Unbekannter Endpunkt.');
  const s = session(m[1]);
  const action = m[2] || '';

  if (!action && req.method === 'PATCH') {
    const b = await body(req);
    if (typeof b.title === 'string') s.title = b.title.slice(0, 120);
    if (typeof b.archived === 'boolean') s.archived = b.archived;
    if (typeof b.pinned === 'boolean') s.pinned = b.pinned;
    s.updated = Date.now();
    save();
    return json(res, 200, publicSession(s));
  }
  if (!action && req.method === 'DELETE') {
    const b = await body(req);
    if (b.confirm !== s.id) throw new ApiError(400, 'Bestätigung fehlt.');
    clearScrollSync(s);
    cancelBridgeIdle(s);
    closeCmdBridge(s);
    terminateSession(s, { killSession: true });
    sessions.delete(s.id);
    paneModes.delete(s.id);
    screens.delete(s.id);
    statusTrack.delete(s.id);
    schedules = schedules.filter(x => x.session !== s.id);
    saveSchedules();
    save();
    broadcast(s, { type: 'deleted' });
    s.clients.clear();
    try { s.bridge?.kill(); } catch {}
    for (const ext of ['.jsonl', '.terminal']) await fsp.rm(path.join(STATE, s.id + ext), { force: true });
    return json(res, 200, { ok: true });
  }
  if (action === 'stop' && req.method === 'POST') {
    const b = await body(req);
    if (b.confirm !== s.id) throw new ApiError(400, 'Bestätigung fehlt.');
    clearScrollSync(s);
    cancelBridgeIdle(s);
    closeCmdBridge(s);
    terminateSession(s, { killSession: false });
    s.state = 'ended';
    append(s, { type: 'stopped' });
    save();
    return json(res, 200, { ok: true });
  }
  if (action === 'input' && req.method === 'POST') { const b = await body(req); input(s, b.data); return json(res, 200, { ok: true }); }
  if (action === 'key' && req.method === 'POST') { key(s, (await body(req)).key); return json(res, 200, { ok: true }); }
  if (action === 'paste' && req.method === 'POST') {
    const b = await body(req, 512 * 1024);
    const text = String(b.text || '');
    if (!text || text.includes('\0')) throw new ApiError(400, 'Text ist leer.');
    await pastePrompt(s, text);
    if (b.enter) {
      await new Promise(r => setTimeout(r, 60));
      key(s, 'enter');
      append(s, { type: 'prompt', text });
    }
    s.updated = Date.now();
    save();
    return json(res, 200, { ok: true });
  }
  if (action === 'prompt' && req.method === 'POST') {
    const b = await body(req, 512 * 1024);
    const text = String(b.text || '');
    if (!text.trim() || text.includes('\0')) throw new ApiError(400, 'Nachricht ist leer.');
    await pastePrompt(s, text);
    await new Promise(r => setTimeout(r, 60));
    key(s, 'enter');
    append(s, { type: 'prompt', text });
    s.updated = Date.now();
    save();
    return json(res, 200, { ok: true });
  }
  if (action === 'transcript') {
    if (url.searchParams.has('before') && s.nativeId) {
      return json(res, 200, await history({ action: 'messages', agent: s.agent, id: s.nativeId, before: boundedNumber(url.searchParams.get('before'), 0, 1000000, 0), limit: 300 }));
    }
    return json(res, 200, await transcript(s));
  }
  if (action === 'terminal-log') {
    const lp = path.join(STATE, s.id + '.terminal');
    if (!fs.existsSync(lp)) throw new ApiError(404, 'Für übernommene Sitzungen ist nur der tmux-Verlauf verfügbar.');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="terminal-${s.id}.ansi"`);
    return fs.createReadStream(lp).pipe(res);
  }
  if (action === 'snapshot') return json(res, 200, { text: info(s)[2] ? tmux(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0'), '-S', '-5000']) : '' });
  if (action === 'export') {
    const type = url.searchParams.get('format') || 'md';
    let t = await transcript(s);
    if (s.nativeId) {
      const parts = [];
      let before = 1000000;
      do {
        const part = await history({ action: 'messages', agent: s.agent, id: s.nativeId, before, limit: 1000 });
        parts.unshift(...part.messages);
        before = part.pagination?.before || 0;
      } while (before > 0);
      t = { ...t, messages: parts };
    }
    const data = type === 'json'
      ? JSON.stringify({ session: publicSession(s), ...t }, null, 2)
      : '# ' + s.title + '\n\n' + t.messages.map(m => '## ' + (m.name || m.role) + '\n\n' + m.text).join('\n\n');
    res.setHeader('Content-Type', type === 'json' ? 'application/json' : 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="agent-deck-local-${s.id}.${type === 'json' ? 'json' : 'md'}"`);
    return res.end(data);
  }
  if (action === 'uploads' && req.method === 'POST') return json(res, 201, await multipart(req, s));
  if (action === 'schedule' && req.method === 'GET') return json(res, 200, schedules.filter(x => x.session === s.id));
  if (action === 'schedule' && req.method === 'POST') {
    const b = await body(req);
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 50000) throw new ApiError(400, 'Nachricht fehlt oder ist zu lang.');
    if (!Number.isFinite(b.due) || b.due < Date.now() + 10000) throw new ApiError(400, 'Zeitpunkt muss mindestens 10 Sekunden in der Zukunft liegen.');
    const task = { id: crypto.randomUUID(), session: s.id, text: b.text, due: b.due, daily: !!b.daily, state: 'geplant' };
    schedules.push(task);
    saveSchedules();
    return json(res, 201, task);
  }
  if (action.startsWith('schedule/') && req.method === 'DELETE') {
    schedules = schedules.filter(x => x.session !== s.id || x.id !== action.slice(9));
    saveSchedules();
    return json(res, 200, { ok: true });
  }
  if (action === 'artifacts') return json(res, 200, await artifacts(s));
  if (action === 'files') {
    const dir = filePath(s, url.searchParams.get('path') || s.cwd);
    if (!fs.statSync(dir).isDirectory()) throw new ApiError(400, 'Kein Ordner.');
    const list = [];
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      try {
        const fp = filePath(s, path.join(dir, e.name));
        const st = await fsp.stat(fp);
        list.push({ name: e.name, path: fp, directory: st.isDirectory(), size: st.size, modified: st.mtimeMs, mime: mime(fp) });
      } catch {}
    }
    return json(res, 200, { path: dir, root: s.cwd, entries: list.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)) });
  }
  if (action === 'file' && req.method === 'GET') {
    const fp = filePath(s, url.searchParams.get('path'));
    const st = await fsp.stat(fp);
    if (!st.isFile()) throw new ApiError(400, 'Kein Dokument.');
    res.setHeader('Content-Type', mime(fp));
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox");
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) throw new ApiError(416, 'Ungültiger Bereich.');
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
      return fs.createReadStream(fp, { start, end }).pipe(res);
    }
    res.setHeader('Content-Length', st.size);
    return fs.createReadStream(fp).pipe(res);
  }
  if (action === 'file' && req.method === 'PATCH') {
    const b = await body(req, 2 * 1024 * 1024);
    const fp = filePath(s, b.path, true);
    if (typeof b.text !== 'string') throw new ApiError(400, 'Text fehlt.');
    const current = fs.existsSync(fp) ? fs.readFileSync(fp) : Buffer.alloc(0);
    const hash = crypto.createHash('sha256').update(current).digest('hex');
    if (b.hash !== hash) throw new ApiError(409, 'Datei wurde zwischenzeitlich geändert. Neu laden.');
    await fsp.writeFile(fp + '.deck-backup', current, { mode: 0o600 });
    await fsp.writeFile(fp, b.text);
    return json(res, 200, { ok: true });
  }
  if (action === 'file-meta') {
    const fp = filePath(s, url.searchParams.get('path'));
    const data = await fsp.readFile(fp);
    if (data.length > 2 * 1024 * 1024) throw new ApiError(413, 'Für den Editor zu groß.');
    if (data.includes(0)) throw new ApiError(400, 'Binärdatei bitte herunterladen.');
    return json(res, 200, { text: data.toString('utf8'), hash: crypto.createHash('sha256').update(data).digest('hex') });
  }
  if (action === 'git') {
    try {
      const opts = { cwd: s.cwd, maxBuffer: 4 * 1024 * 1024 };
      const status = run('git', ['status', '--short', '--branch'], opts);
      const diff = run('git', ['diff', '--no-ext-diff', '--no-color', 'HEAD'], opts);
      return json(res, 200, { status, diff });
    } catch {
      return json(res, 200, { status: 'Kein Git-Repository oder noch kein Commit.', diff: '' });
    }
  }
  if (action === 'preview' && req.method === 'POST') {
    const b = await body(req);
    const port = Number(b.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || [8791, 8795, 8796, PORT, PREVIEW_PORT, 5037, 9843].includes(port)) {
      throw new ApiError(400, 'Ungültiger Vorschauport.');
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    previews.set(ticket, { port, expires: Date.now() + 3600000 });
    return json(res, 201, {
      url: `http://127.0.0.1:${PREVIEW_PORT}/_deck/${ticket}`,
      path: `/preview/${ticket}/`,
      expires: Date.now() + 3600000
    });
  }
  throw new ApiError(404, 'Unbekannte Aktion.');
}

const server = http.createServer((req, res) => route(req, res).catch(e => {
  if (res.headersSent) { res.destroy(); return; }
  const code = e instanceof ApiError ? e.status : 500;
  json(res, code, { error: e instanceof ApiError ? e.message : 'Lokaler Gateway-Fehler.' });
  if (!(e instanceof ApiError)) console.error(e.stack);
}));
server.requestTimeout = 120000;
server.headersTimeout = 15000;

function previewTicket(req) {
  const value = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('DeckPreview='))?.slice(12);
  const t = previews.get(value);
  return t && t.expires > Date.now() ? t : null;
}

const previewServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:' + PREVIEW_PORT);
  if (url.pathname.startsWith('/_deck/')) {
    const key = url.pathname.slice(7);
    const t = previews.get(key);
    if (!t || t.expires < Date.now()) { res.writeHead(403); return res.end('Vorschau abgelaufen. Im Agent Deck Local erneut öffnen.'); }
    res.writeHead(302, {
      'Set-Cookie': `DeckPreview=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
      Location: '/',
      'Cache-Control': 'no-store'
    });
    return res.end();
  }
  const t = previewTicket(req);
  if (!t) { res.writeHead(403); return res.end('Vorschau bitte aus Agent Deck Local öffnen.'); }
  const headers = { ...req.headers, host: 'localhost:' + t.port };
  delete headers.authorization;
  delete headers.cookie;
  const upstream = http.request({ hostname: '127.0.0.1', port: t.port, path: req.url, method: req.method, headers }, r => {
    const h = { ...r.headers };
    delete h['set-cookie'];
    res.writeHead(r.statusCode, h);
    r.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Lokaler Projektserver nicht erreichbar.'); });
  req.pipe(upstream);
});

previewServer.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const t = previewTicket(req);
  if (!t) { socket.destroy(); return; }
  const upstream = net.connect(t.port, '127.0.0.1', () => {
    const headers = { ...req.headers, host: 'localhost:' + t.port };
    delete headers.authorization;
    delete headers.cookie;
    upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});
previewServer.listen(PREVIEW_PORT, '127.0.0.1');

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  socket.setNoDelay(true);
  const p = new URL(req.url, 'http://127.0.0.1:' + PORT).pathname;
  if (p !== '/ws' && p !== PREFIX_PATH + '/ws') { socket.destroy(); return; }
  const origin = req.headers.origin;
  if (origin && !isTrustedOrigin(origin)) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  ws.on('error', () => {});
  let selected = null, authenticated = false, alive = true;
  const timeout = setTimeout(() => { if (!authenticated) ws.close(1008, 'Anmeldung erforderlich'); }, 5000);
  ws.on('pong', () => { alive = true; });
  ws.isAlive = () => alive;
  ws.pingCheck = () => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch {} };
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      if (!authenticated) {
        if (msg.type !== 'auth' || !authOK('Bearer ' + msg.token, TOKEN)) {
          ws.close(1008, 'Ungültiger Schlüssel');
          return;
        }
        authenticated = true;
        ws._authed = true;
        if (typeof msg.visible === 'boolean' || typeof msg.clientId === 'string') {
          updateWsPresence(ws, {
            clientId: msg.clientId,
            visible: typeof msg.visible === 'boolean' ? msg.visible : false,
            sessionId: msg.visible ? (msg.sessionId || null) : null
          });
        }
        clearTimeout(timeout);
        ws.send(JSON.stringify({ type: 'ready' }));
        const now = Date.now();
        const statusList = [...sessions.values()].filter(x => !x.archived).map(x => {
          const live = computeSessionLive(x, now);
          return { id: x.id, state: x.state, liveState: live.state, liveStatus: live.status, liveDetail: live.detail, liveSince: live.since };
        });
        if (statusList.length) ws.send(JSON.stringify({ type: 'status', sessions: statusList }));
        return;
      }
      if (selected && !sessions.has(selected.id)) selected = null;
      if (msg.type === 'subscribe') {
        if (selected && selected.id !== msg.id) {
          selected.clients.delete(ws);
          scheduleBridgeIdle(selected);
        }
        selected = session(msg.id);
        selected.clients.add(ws);
        if (msg.cols && msg.rows) resizeTerminal(selected, msg);
        connect(selected);
        sendSnapshot(selected, ws).catch(() => {});
        checkMode(selected, ws);
        redrawTerminal(selected);
        ws.send(JSON.stringify({ type: 'session', session: publicSession(selected) }));
      } else if (msg.type === 'input' && selected) {
        input(selected, msg.data);
      } else if (msg.type === 'key' && selected) {
        key(selected, msg.key);
      } else if (msg.type === 'resize' && selected && selected.socket !== 'default') {
        if (resizeTerminal(selected, msg)) redrawTerminal(selected);
      } else if (msg.type === 'resync' && selected) {
        sendSnapshot(selected, ws, { soft: true }).catch(() => {});
      } else if (msg.type === 'presence') {
        updateWsPresence(ws, {
          clientId: msg.clientId,
          visible: !!msg.visible,
          sessionId: msg.visible ? (msg.sessionId || null) : null
        });
      }
    } catch (e) {
      try { ws.send(JSON.stringify({ type: 'error', error: e.status ? e.message : 'Verbindung konnte nicht verarbeitet werden.' })); } catch {}
    }
  });
  ws.on('close', () => {
    clearTimeout(timeout);
    if (selected) {
      selected.clients.delete(ws);
      scheduleBridgeIdle(selected);
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) ws.pingCheck?.();
  for (const [id, t] of previews) if (t.expires < Date.now()) previews.delete(id);
}, 25000).unref();

setInterval(async () => {
  for (const task of schedules) {
    if (task.state !== 'geplant' || task.due > Date.now()) continue;
    const s = sessions.get(task.session);
    try {
      if (!s || !exists(s) || (await infoAsync(s, 0))[0] === '1') throw new Error('Sitzung beendet');
      await pastePrompt(s, task.text);
      key(s, 'enter');
      append(s, { type: 'prompt', text: task.text, scheduled: true });
      task.state = task.daily ? 'geplant' : 'gesendet';
      if (task.daily) task.due = Math.max(task.due + 86400000, Date.now() + 86400000);
    } catch {
      task.state = 'fehlgeschlagen';
    }
    saveSchedules();
  }
}, 15000).unref();

pruneDeadOrphanSessions();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent Deck Local ${VERSION} ready on http://127.0.0.1:${PORT} (preview :${PREVIEW_PORT})`);
  if (!usageCache.updatedAt || Date.now() - usageCache.updatedAt >= USAGE_TTL_MS) {
    setTimeout(() => refreshUsage({ force: false }).catch(() => {}), 2500).unref();
  }
});

process.on('uncaughtException', err => { console.error('[uncaughtException]', err?.stack || err); });
process.on('unhandledRejection', err => { console.error('[unhandledRejection]', err?.stack || err); });
process.on('SIGTERM', () => {
  save();
  for (const s of sessions.values()) {
    try { s.bridge?.kill(); } catch {}
    closeCmdBridge(s);
  }
  server.close();
  previewServer.close();
  setTimeout(() => process.exit(0), 250).unref();
});
