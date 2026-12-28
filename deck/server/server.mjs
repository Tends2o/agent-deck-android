import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {StringDecoder} from 'node:string_decoder';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import Busboy from 'busboy';
import {
  AGENTS, HOME, PREFIX, TMUX_BIN, TMUX_SOCKET, ENV_BIN, ApiError, authOK, boundedNumber,
  agentArgs, safePath, defaultRoots, cleanPath, sanitizedEnv, safeLdPreload,
  publicSession, formatHexChunks, safeTmuxTarget, collectDescendants, hasModeSequence,
  hasVisibleOutput, hasScrollDesync, normalizeScreenForChange,
  runAsync, tmuxAsync as tmuxSpawn, tmuxSocketArgs, readScreen, mime, decodeControlOutput, setProcHook
} from './core.mjs';
import {
  BUSY_SETTLE_MS, STREAM_QUIET_MS, recordSubmit, trackTerminalInput, recordScreenSample,
  computeSessionState, stepSessionTransition
} from './activity.mjs';
import { createSettingsStore, NATIVE_STT, PHONE_STT } from './settings.mjs';
import { serverT } from './i18n-server.mjs';
import { createNativeBrowserProxy } from './native-browser-proxy.mjs';
import { createPerf, normalizeRoute } from './perf.mjs';
import { rotateTermLog, streamTermLog } from './termlog.mjs';
import { createBlobStore } from './blobs.mjs';
import { createTranscriptHub } from './transcripts.mjs';
import { createOutbox } from './outbox.mjs';
import { createClaudeLink } from './claude.mjs';
import { createBrain } from './brain.mjs';
import { setAgentsHint } from './brain-cli.mjs';
import { applyPresets, copyWorktreeIncludes, gitChanges, projectPresets } from './project-kit.mjs';
import { quickActions } from './link.mjs';
import { parseInteraction, parseVoiceState, buildAnswerPlan } from './interaction.mjs';
import { newTask, runDue } from './schedule.mjs';
import { TmuxLink, isGone } from './tmux-link.mjs';
import { DictationService } from './dictation.mjs';
import { createLocal } from './local/index.mjs';
import { PhoneDictation } from './local/dictate.mjs';
import { createTalk } from './local/talk.mjs';

const RG_BIN = fs.existsSync(path.join(PREFIX, 'bin', 'rg')) ? path.join(PREFIX, 'bin', 'rg') : 'rg';

const VERSION = process.env.DECK_VERSION || '4.1.0';
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const STATE = process.env.DECK_STATE || path.join(ROOT, 'state');
const PREFIX_PATH = '/agenten-deck';
const PORT = Number(process.env.DECK_PORT || 8795);
const PREVIEW_PORT = Number(process.env.DECK_PREVIEW_PORT || 8796);
const PTY_BRIDGE = path.join(ROOT, 'server', 'pty-bridge.py');
const NO_USAGE = process.env.DECK_NO_USAGE === '1';
const TERMLOG_MAX_BYTES = boundedNumber(process.env.DECK_TERMLOG_MAX, 1024, 1024 * 1024 * 1024, 8 * 1024 * 1024);
const SOFT_SNAP_MIN_MS = 1500;
const ALLOWED_VIEWS = new Set(['chat', 'terminal', 'files', 'changes', 'preview', 'browser']);
const ASSETS_DIR = path.join(ROOT, 'app', 'src', 'main', 'assets');

function computeAssetVersion(assetsDir, version) {
  const h = crypto.createHash('sha1');
  h.update(String(version || ''));
  const list = [];
  function walk(dir, relBase) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const rel = relBase ? relBase + '/' + e.name : e.name;
      if (e.isDirectory()) {
        walk(path.join(dir, e.name), rel);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(path.join(dir, e.name));
          list.push(`${rel}:${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch {}
      }
    }
  }
  walk(assetsDir, '');
  list.sort();
  h.update(list.join('\n'));
  return `${version}-${h.digest('hex').slice(0, 10)}`;
}
const ASSET_VERSION = computeAssetVersion(ASSETS_DIR, VERSION);

const publicConfig = (pub = settingsStore.getPublicSettings()) => ({
  agents: AGENTS,
  home: HOME,
  mode: 'local',
  language: pub.language,
  stt: pub.stt.cloudReady || pub.stt.provider === PHONE_STT ? pub.stt.provider : NATIVE_STT,
  sttConfig: pub.stt,
  claude: pub.claude,
  limits: { sessions: 24, fileMB: 128 },
  version: VERSION
});
async function projectDirs() {
  const root = path.join(HOME, 'projects'), list = [HOME];
  for (const base of [root, HOME]) {
    try {
      for (const e of await fsp.readdir(base, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && path.join(base, e.name) !== root) list.push(path.join(base, e.name));
    } catch {}
  }
  return [...new Set(list)];
}
let shuttingDown = false;

const perf = createPerf();
if (perf.enabled) {
  setProcHook((cmd, args = []) => {
    const base = path.basename(String(cmd || ''));
    if (base === 'tmux' || cmd === TMUX_BIN) {
      let sub = 'other';
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-L' || a === '-f' || a === '-S' || a === '-t') { i++; continue; }
        if (typeof a === 'string' && a.startsWith('-')) continue;
        sub = String(a || 'other');
        break;
      }
      const key = ['capture-pane', 'display-message', 'has-session', 'send-keys'].includes(sub) ? sub : 'other';
      perf.countProc('tmux ' + key);
    } else {
      perf.countProc(base);
    }
  });
}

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
const nativeBrowser = createNativeBrowserProxy({
  stateDir: STATE,
  token: TOKEN,
  onStatus: st => broadcastAll({ type: 'browser:status', status: st })
});
const sessions = new Map();
const previews = new Map();

const blobStore = createBlobStore({
  stateDir: STATE,
  safePathFn: p => safePath(p)
});

const transcriptHub = createTranscriptHub({
  STATE,
  HOME,
  log: msg => console.log('[hub]', msg),
  perf,
  blobStore,
  allowFileFn: (s, p) => filePath(s, p),
  isSessionWorking: id => sessions.get(id)?.liveState === 'working',
  isLinked: id => claude.has(id),
  getAllSessions: () => [...sessions.values()],
  onSessionSwitch: (s, newNativeId) => {
    s.nativeId = newNativeId;
    save();
  }
});

const outbox = createOutbox({
  stateDir: STATE,
  onChange: (sessionId, entries) => {
    broadcastChatSubs(sessionId, { type: 'chat:outbox', id: sessionId, entries });
  },
  sendFn: async (sessionId, entry) => {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('Sitzung nicht gefunden.');
    if (s.state === 'ended' || (await infoAsync(s, 1000))[0] === '1') {
      throw new Error('Sitzung beendet.');
    }
    transcriptHub.notePromptSent(s.id, entry.text);
    await pastePrompt(s, entry.text);
    const pasteDelay = Math.min(200, 60 + Math.floor(String(entry.text || '').length / 2000) * 20);
    await new Promise(r => setTimeout(r, pasteDelay));
    key(s, 'enter');
    append(s, { type: 'prompt', text: entry.text, clientMsgId: entry.clientMsgId });
    s.updated = Date.now();
    s.lastInputAt = Date.now();
    save();
    scheduleFastSample(350);
    return { immediateDeliver: !transcriptHub.hasAdapter(s.agent) };
  }
});

// Die direkte Leitung zu laufenden Claude-Sitzungen: exakter Zustand, Fragen als Karten, Verbrauch, Befehle.
const claude = createClaudeLink({
  stateDir: STATE,
  home: HOME,
  serverDir: path.join(ROOT, 'server'),
  sessions,
  hub: transcriptHub,
  settings: settingsStore,
  broadcast: broadcastVoice,
  interactionChanged: setSessionInteraction,
  stateChanged: () => {
    evaluateTransitions(Date.now());
    scheduleFastSample(120);
  },
  save,
  isWatched: s => [...wss.clients].some(ws => ws._authed && ws._visible && (ws._chatSubs?.has(s.id) || s.clients?.has(ws))),
  log: message => console.log('[' + new Date().toISOString() + '] ' + message)
});

function broadcastChatSubs(sessionId, msg) {
  const raw = JSON.stringify(msg);
  const bytes = Buffer.byteLength(raw);
  for (const ws of wss.clients) {
    if (ws.readyState !== 1 || !ws._authed || !ws._chatSubs?.has(sessionId)) continue;
    if (ws.bufferedAmount > 4 * 1024 * 1024) continue;
    try {
      ws.send(raw);
      perf.countWsOut(msg.type, bytes, ws._view || 'terminal');
    } catch {}
  }
}

function interactionMetaKey(inter) {
  if (!inter) return '';
  return `${inter.sig}:${inter.more || 0}:${inter.kind}:${inter.toolCallId || ''}:${inter.questions?.length || 0}:${inter.plan ? inter.plan.length : 0}`;
}

function clearSessionInteraction(s) {
  if (!s?.rt) return;
  if (s.rt.interaction) {
    s.rt.interaction = null;
    broadcastChatSubs(s.id, { type: 'chat:interaction', id: s.id, interaction: null });
  }
}

function setSessionInteraction(s, next) {
  s.rt ||= {};
  if (!next && !s.rt.interaction) return;
  if (next && interactionMetaKey(next) === interactionMetaKey(s.rt.interaction)) return;
  s.rt.interaction = next;
  broadcastChatSubs(s.id, { type: 'chat:interaction', id: s.id, interaction: next });
}

function syncSessionInteraction(s, rawText, parsed) {
  if (!s) return null;
  s.rt ||= {};
  if (typeof rawText === 'string') {
    s.rt.lastRawScreen = rawText;
    s.rt.lastParsedScreen = parsed || s.rt.lastParsedScreen || null;
  }
  if (s.agent === 'shell' || s.state !== 'running') {
    clearSessionInteraction(s);
    return null;
  }
  const pendingTool = transcriptHub.hasAdapter(s.agent) ? transcriptHub.pendingToolItem(s.id) : null;
  let nextInt = parseInteraction(rawText, parsed, pendingTool);
  const linked = claude.interactionOverride(s, nextInt);
  if (linked !== undefined) nextInt = linked;
  if (nextInt?.via === 'link') return nextInt;
  if (nextInt && nextInt.kind === 'plan' && transcriptHub.hasAdapter(s.agent)) {
    const filePlan = transcriptHub.latestPlanContent(s.id);
    if (filePlan && (!nextInt.plan || filePlan.length > nextInt.plan.length)) {
      nextInt.plan = filePlan;
    }
  }
  if (nextInt && nextInt.kind !== 'overlay' && parsed) {
    parsed.input = true;
  }
  const prevKey = interactionMetaKey(s.rt.interaction);
  const nextKey = interactionMetaKey(nextInt);
  s.rt.interaction = nextInt;
  if (prevKey !== nextKey) {
    broadcastChatSubs(s.id, { type: 'chat:interaction', id: s.id, interaction: nextInt });
  }
  return nextInt;
}

function voiceStateKey(v) {
  if (!v || !v.active) return '';
  return `${v.sig || ''}:${v.mode || ''}:${v.phase || ''}:${v.muted ? 1 : 0}`;
}

function broadcastVoice(s, payload) {
  const sent = new Set();
  for (const ws of wss.clients) {
    if (ws.readyState !== 1 || !ws._authed) continue;
    if (ws._chatSubs?.has(s.id) || s.clients?.has(ws)) {
      if (sent.has(ws)) continue;
      sent.add(ws);
      wsSend(ws, payload);
    }
  }
}

function clearSessionVoice(s) {
  if (!s?.rt) return;
  if (s.rt.voice) {
    const wasActive = !!s.rt.voice.active;
    s.rt.voice = null;
    broadcastVoice(s, { type: 'chat:voice', id: s.id, voice: null });
    if (wasActive && transcriptHub.hasAdapter(s.agent)) {
      transcriptHub.refresh(s).catch(() => {});
    }
  }
}

function syncSessionVoice(s, rawText) {
  if (!s) return null;
  s.rt ||= {};
  if (s.agent !== 'antigravity' || s.state !== 'running') {
    clearSessionVoice(s);
    return null;
  }
  const prev = s.rt.voice || null;
  const parsed = parseVoiceState(rawText);
  if (parsed && parsed.active === false && parsed.error) {
    const prevWasActive = !!prev?.active;
    s.rt.voice = null;
    const isNewErr = parsed.sig && parsed.sig !== s.rt.lastVoiceErrSig;
    if (isNewErr) s.rt.lastVoiceErrSig = parsed.sig;
    if (prevWasActive || isNewErr) {
      broadcastVoice(s, { type: 'chat:voice', id: s.id, voice: null, ...(isNewErr ? { error: parsed.error } : {}) });
    }
    if (prevWasActive && transcriptHub.hasAdapter(s.agent)) {
      setTimeout(() => transcriptHub.refresh(s).catch(() => {}), 350).unref?.();
      setTimeout(() => transcriptHub.refresh(s).catch(() => {}), 1400).unref?.();
    }
    return null;
  }
  let resolvedParsed = parsed;
  if (parsed && parsed.active && parsed.mode === 'connecting') {
    const inferredMode = s.rt.lastVoiceKey === 'f5' ? 'dictating' : 'live';
    resolvedParsed = { ...parsed, mode: inferredMode };
  }
  const next = resolvedParsed && resolvedParsed.active
    ? {
        ...resolvedParsed,
        startedAt: (prev?.active && prev.mode === resolvedParsed.mode && prev.startedAt) ? prev.startedAt : Date.now()
      }
    : null;
  const prevKey = voiceStateKey(prev);
  const nextKey = voiceStateKey(next);
  s.rt.voice = next;
  if (prevKey !== nextKey) {
    broadcastVoice(s, { type: 'chat:voice', id: s.id, voice: next });
    if (prev?.active && !next?.active && transcriptHub.hasAdapter(s.agent)) {
      setTimeout(() => transcriptHub.refresh(s).catch(() => {}), 350).unref?.();
      setTimeout(() => transcriptHub.refresh(s).catch(() => {}), 1400).unref?.();
    }
  }
  return next;
}

function applyTurnEndSettle(s, next, now) {
  if (s?.rt?.lastTurnEndAt && s.rt.lastTurnEndAt >= (s.lastRealSubmitAt || 0) && next && !next.busy && !next.shellBusy && !next.input) {
    next.changeCount = 0;
    next.firstChangeAt = 0;
    next.lastChangeAt = 0;
    if (next.hadBusy && next.busyEndedAt) {
      next.busyEndedAt = Math.min(next.busyEndedAt, now - BUSY_SETTLE_MS);
    }
  }
}

let fastSampleTimer = null;
function scheduleFastSample(delayMs = 100) {
  if (shuttingDown || fastSampleTimer) return;
  fastSampleTimer = setTimeout(() => {
    fastSampleTimer = null;
    if (!shuttingDown) sampleScreens().catch(() => {});
  }, delayMs);
  fastSampleTimer.unref?.();
}

transcriptHub.on('items', (sessionId, items, rev) => {
  broadcastChatSubs(sessionId, { type: 'chat:items', id: sessionId, rev, items });
  const s = sessions.get(sessionId);
  if (s?.rt?.interaction && s.rt.lastRawScreen && items.some(it => it.kind === 'tool')) {
    syncSessionInteraction(s, s.rt.lastRawScreen, s.rt.lastParsedScreen);
  }
  if (s && s.state === 'running' && items.some(it => (it.kind === 'tool' && it.tool?.status === 'pending') || it.kind === 'turn-end')) {
    scheduleFastSample(100);
  }
});

transcriptHub.on('user-item', (sessionId, item) => {
  outbox.onUserItem(sessionId, item);
});

transcriptHub.on('queue', (sessionId, op) => {
  outbox.onQueueOperation(sessionId, op);
});

transcriptHub.on('meta', (sessionId, meta) => {
  const s = sessions.get(sessionId);
  if (s && meta?.aiTitle && !s.titleCustom) {
    const nextTitle = String(meta.aiTitle).slice(0, 120);
    if (nextTitle && s.title !== nextTitle) {
      s.title = nextTitle;
      save();
      broadcast(s, { type: 'session', session: publicSession(s) });
    }
  }
  broadcastChatSubs(sessionId, { type: 'chat:meta', id: sessionId, meta });
});

transcriptHub.on('turn-end', sessionId => {
  brainSoon(10000);
  const s = sessions.get(sessionId);
  if (!s) return;
  s.rt ||= {};
  s.rt.lastTurnEndAt = Date.now();
  scheduleFastSample(100);
  captureTurnArtifactImages(s).catch(() => {});
});

// Zweites Gehirn: Verzeichnis auf diesem Gerät. Gelesen wird in Ruhe, live nur, solange jemand hinsieht.
const brainClients = new Set();
let brainTimer = null, brainLive = null;
const brain = createBrain({
  state: STATE,
  deckSessions: () => [...sessions.values()].map(s => ({ id: s.id, agent: s.agent, nativeId: s.nativeId, title: s.title, running: s.state === 'running' })),
  onChange: rev => { for (const ws of brainClients) wsSend(ws, { type: 'brain:rev', rev }); },
  onLive: live => { for (const ws of brainClients) wsSend(ws, { type: 'brain:live', live }); },
  log: line => { if (perf.enabled) console.log(line); }
});
function brainSoon(ms) {
  if (shuttingDown || brainTimer || !settingsStore.brain().index) return;
  brainTimer = setTimeout(() => { brainTimer = null; brain.refresh().catch(e => console.error('[brain]', e.message)); }, ms);
  brainTimer.unref?.();
}
function brainSubscribe(ws, on) {
  if (on) brainClients.add(ws); else brainClients.delete(ws);
  if (brainClients.size && !brainLive) { brainLive = setInterval(() => { if (settingsStore.brain().index) brain.followLive(); }, 1500); brainLive.unref?.(); }
  if (!brainClients.size && brainLive) { clearInterval(brainLive); brainLive = null; }
}

// Lokale Modelle: Engines und Modelle auf diesem Gerät (server/local).
const local = createLocal({ state: STATE, prefix: PREFIX, language: () => settingsStore.dictationLanguage(Intl.DateTimeFormat().resolvedOptions().locale), onEvent: msg => broadcastAll(msg) });
const MIC_SOCKET = process.env.DECK_MIC_SOCKET || path.join(STATE, 'run', 'mic.sock');
const talk = createTalk({ local, micSocket: MIC_SOCKET, send: wsSend, log: line => console.log('[' + new Date().toISOString() + '] ' + line) });

let schedules = [];
try { schedules = JSON.parse(fs.readFileSync(path.join(STATE, 'schedules.json'), 'utf8')); } catch {}
function saveSchedules() {
  const p = path.join(STATE, 'schedules.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify(schedules), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}

try {
  for (const s of JSON.parse(fs.readFileSync(path.join(STATE, 'sessions.json'), 'utf8'))) {
    if (Object.hasOwn(AGENTS, s.agent)) sessions.set(s.id, { ...s, clients: new Set(), rt: { lastArtifactsSig: '' } });
  }
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}

let sessionsChangedTimer = null;
function scheduleSessionsChanged() {
  if (shuttingDown || sessionsChangedTimer) return;
  sessionsChangedTimer = setTimeout(() => {
    sessionsChangedTimer = null;
    if (!shuttingDown) broadcastAll({ type: 'sessions:changed' });
  }, 500);
  sessionsChangedTimer.unref?.();
}

function save() {
  const p = path.join(STATE, 'sessions.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify([...sessions.values()].map(publicSession), null, 2), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
  scheduleSessionsChanged();
}

function append(s, event) {
  fs.appendFileSync(path.join(STATE, s.id + '.jsonl'), JSON.stringify({ ...event, time: Date.now() }) + '\n', { mode: 0o600 });
}

// Eine Steuerleitung je tmux-Server (der eigene und der des Nutzers für übernommene Sitzungen).
const tmuxLinks = new Map();
function tmuxLink(s) {
  const own = s?.socket !== 'default';
  const key = own ? 'deck' : 'default';
  let link = tmuxLinks.get(key);
  if (!link) {
    const ref = { socket: own ? undefined : 'default' };
    link = new TmuxLink({
      bin: TMUX_BIN,
      socketArgs: tmuxSocketArgs(ref, { withConfig: false }),
      env: sanitizedEnv,
      fallback: args => tmuxSpawn(ref, args),
      onOpen: () => perf.countProc('tmux-link')
    });
    tmuxLinks.set(key, link);
  }
  return link;
}
const tmuxAsync = (s, args) => tmuxLink(s).exec(args);

async function existsAsync(s) {
  try { await tmuxAsync(s, ['has-session', '-t', '=' + s.tmux]); return true; }
  catch (err) { return !isGone(err) && s.state !== 'ended'; }
}

// Zustand aller Fenster in einer einzigen Abfrage.
const PANE_FORMAT = '#{pane_dead}\t#{pane_current_path}\t#{pane_id}\t#{pane_current_command}\t#{session_name}\t#{pane_pid}\t#{window_index}.#{pane_index}';
const paneTables = new Map();
function paneTable(s, maxAgeMs) {
  const key = s.socket === 'default' ? 'default' : 'deck';
  const old = paneTables.get(key);
  if (old && Date.now() - old.at < maxAgeMs) return old.table;
  const entry = { at: Date.now(), table: null };
  entry.table = tmuxAsync(s, ['list-panes', '-a', '-F', PANE_FORMAT]).then(out => {
    const table = new Map();
    for (const row of out.split('\n')) {
      const f = row.split('\t');
      if (f.length < 7) continue;
      table.set(f[2], f.slice(0, 6));
      table.set(f[4] + ':' + f[6], f.slice(0, 6));
    }
    return table;
  });
  entry.table.catch(() => { if (paneTables.get(key) === entry) paneTables.delete(key); });
  paneTables.set(key, entry);
  return entry.table;
}

/** Felder des Fensters · null = tmux kennt es nicht mehr · undefined = tmux hat nicht geantwortet. */
async function findPane(s, maxAgeMs) {
  try {
    const fields = (await paneTable(s, maxAgeMs)).get(s.target || (s.tmux + ':0.0'));
    return fields && fields[4] === s.tmux ? fields : null;
  } catch (err) {
    return isGone(err) ? null : undefined;
  }
}

async function infoAsync(s, maxAgeMs = 2000) {
  if (s.infoCache && Date.now() - s.infoCache.at < maxAgeMs) return s.infoCache.fields;
  let fields = await findPane(s, maxAgeMs);
  // „Beendet“ schließt Dialoge und verwirft wartende Nachrichten. Darum zählt es erst beim zweiten Mal.
  if (fields === null && s.state !== 'ended') {
    await new Promise(r => setTimeout(r, 150));
    fields = await findPane(s, 0);
  }
  if (fields === undefined) {
    const last = s.infoCache?.fields;
    fields = last?.[2] ? last : [s.state === 'ended' ? '1' : '0', s.cwd, '', '', s.tmux, ''];
  }
  fields ||= ['1', s.cwd, '', '', '', ''];
  s.infoCache = { at: Date.now(), fields };
  return fields;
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

async function readProcessTableAsync() {
  try {
    return (await runAsync('ps', ['-e', '-o', 'pid=,ppid=']))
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
async function terminateSession(s, { killSession = false } = {}) {
  const data = await infoAsync(s, 0);
  const paneDead = data[0] === '1';
  const panePid = Number(data[5]);
  const selfPid = process.pid;
  const targets = [];

  if (Number.isInteger(panePid) && panePid > 1 && panePid !== selfPid) {
    const descendants = collectDescendants(panePid, await readProcessTableAsync()).filter(pid => pid > 1 && pid !== selfPid);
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
    try { await tmuxAsync(s, ['kill-session', '-t', '=' + s.tmux]); } catch {}
  } else if (!paneDead) {
    try { await tmuxAsync(s, ['kill-pane', '-t', s.target || (s.tmux + ':0.0')]); } catch {}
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

async function pruneDeadOrphanSessionsAsync() {
  try {
    const known = new Set([...sessions.values()].filter(s => s.socket !== 'default').map(s => s.tmux));
    const rows = (await runAsync(TMUX_BIN, ['-L', TMUX_SOCKET, 'list-panes', '-a', '-F', '#{session_name}\t#{pane_dead}'], { env: sanitizedEnv() }))
      .trim().split('\n').filter(Boolean);
    const seen = new Map();
    for (const row of rows) {
      const [name, dead] = row.split('\t');
      if (!name || !name.startsWith('deck-') || known.has(name)) continue;
      seen.set(name, (seen.get(name) ?? true) && dead === '1');
    }
    for (const [name, allDead] of seen) {
      if (allDead) {
        try { await runAsync(TMUX_BIN, ['-L', TMUX_SOCKET, 'kill-session', '-t', '=' + name], { env: sanitizedEnv() }); } catch {}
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

function updateWsPresence(ws, { clientId, visible, sessionId } = {}, now = Date.now()) {
  if (!ws) return;
  const wasVisible = !!ws._visible;
  const prevSessionId = ws._viewedSessionId || null;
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
  if (wasVisible && prevSessionId && (!ws._visible || ws._viewedSessionId !== prevSessionId)) {
    const prevS = sessions.get(prevSessionId);
    if (prevS) prevS.lastViewedAt = now;
  }
  if (ws._visible && ws._viewedSessionId) {
    const curS = sessions.get(ws._viewedSessionId);
    if (curS) curS.lastViewedAt = now;
  }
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

function wsSend(ws, msg) {
  if (!ws || ws.readyState !== 1) return false;
  const raw = JSON.stringify(msg);
  try {
    ws.send(raw);
    perf.countWsOut(msg.type, Buffer.byteLength(raw), ws._view || 'terminal');
    return true;
  } catch {
    return false;
  }
}

function broadcastAll(msg) {
  const raw = JSON.stringify(msg);
  const bytes = Buffer.byteLength(raw);
  for (const ws of wss.clients) {
    if (ws.readyState === 1 && ws._authed) {
      if (ws.bufferedAmount > 4 * 1024 * 1024) continue;
      try {
        ws.send(raw);
        perf.countWsOut(msg.type, bytes, ws._view || 'terminal');
      } catch {}
    }
  }
}

function broadcastEvent(evt, now = Date.now()) {
  const raw = JSON.stringify({ type: 'event', event: evt });
  const bytes = Buffer.byteLength(raw);
  for (const ws of wss.clients) {
    if (ws.readyState !== 1 || !ws._authed) continue;
    if (!evt.test) {
      if (!isClientForeground(ws, now)) continue;
      if (evt.sessionId && ws._viewedSessionId === evt.sessionId) continue;
    }
    if (ws.bufferedAmount > 4 * 1024 * 1024) continue;
    try {
      ws.send(raw);
      perf.countWsOut('event', bytes, ws._view || 'terminal');
    } catch {}
  }
}

/** Worum es geht, in einem Satz für die Benachrichtigung. */
function askText(inter) {
  if (inter?.via !== 'link') return '';
  if (inter.kind === 'question') return inter.questions.map(q => q.question).join(' · ').slice(0, 300);
  if (inter.kind === 'plan') return (String(inter.plan).match(/^#+\s*(.+)$/m)?.[1] || '').slice(0, 200);
  return String(inter.input?.command || inter.input?.file_path || inter.input?.url || inter.input?.description || inter.tool).slice(0, 300);
}
function askEvent(inter) {
  if (inter?.via !== 'link') return {};
  const actions = quickActions(inter).map(a => ({
    id: a.id, label: a.label || serverT(activeLang(), a.id === 'allow' ? 'ask_allow' : 'ask_deny')
  }));
  return { ask: { sig: inter.sig, kind: inter.kind, actions } };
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
    setImmediate(wakeOverview);
  }
  if (evt.test || inForeground) {
    broadcastEvent(full, now);
  }
  return full;
}

function computeSessionLive(s, now = Date.now()) {
  return computeSessionState(s, screens.get(s.id), now);
}

function artifactsSig(list) {
  return (list || []).map(f => `${f.path}:${f.modified}:${f.size}`).join(',');
}

async function captureTurnArtifactImages(s) {
  if (!s) return;
  s.rt ||= {};
  if (s.rt.artifactsChecking) {
    s.rt.artifactsCheckQueued = true;
    return;
  }
  s.rt.artifactsChecking = true;
  try {
    const list = await artifacts(s, { force: true });
    const sig = artifactsSig(list);
    let changed = s.rt.lastArtifactsSig !== undefined && s.rt.lastArtifactsSig !== sig;
    s.rt.lastArtifactsSig = sig;

    if (transcriptHub.hasAdapter(s.agent)) {
      if (!s.rt.turnArtifactBaseline) {
        const seed = new Map();
        const cutoff = s.lastRealSubmitAt || 0;
        for (const f of list) {
          if (f.mime?.startsWith('image/') && f.modified <= cutoff) {
            seed.set(f.path, f.modified);
          }
        }
        s.rt.turnArtifactBaseline = seed;
      }
      const baseline = s.rt.turnArtifactBaseline;
      const uploadPrefix = path.join(STATE, 'uploads', s.id) + '/';
      const candidates = [];
      for (const f of list) {
        if (!f.mime?.startsWith('image/') || f.path.startsWith(uploadPrefix) || f.path.includes('/uploads/' + s.id + '/')) continue;
        const prevMod = baseline.get(f.path);
        const isNew = prevMod === undefined || f.modified > prevMod;
        baseline.set(f.path, f.modified);
        if (isNew) candidates.push(f);
      }
      if (candidates.length) {
        await transcriptHub.attach(s);
        const newMedia = [];
        const seenBlobs = new Set();
        for (const f of candidates) {
          const ref = await blobStore.putFile(f.path, {
            itemTimeMs: f.modified,
            origin: 'turn-artifact',
            allowFileFn: p => filePath(s, p)
          });
          if (!ref || seenBlobs.has(ref.blob) || transcriptHub.turnHasBlob(s.id, ref.blob)) continue;
          seenBlobs.add(ref.blob);
          newMedia.push({ ...ref, source: 'turn-artifact', time: f.modified });
        }
        if (newMedia.length) {
          transcriptHub.addSyntheticItem(s.id, {
            kind: 'media',
            text: '',
            media: newMedia,
            meta: { subtype: 'turn-artifacts' }
          });
          changed = true;
        }
      }
    }

    if (changed) {
      broadcastAll({ type: 'artifacts:changed', id: s.id });
    }
  } catch {} finally {
    const rerun = !!s.rt?.artifactsCheckQueued;
    if (s.rt) {
      s.rt.artifactsChecking = false;
      s.rt.artifactsCheckQueued = false;
    }
    if (rerun) captureTurnArtifactImages(s).catch(() => {});
  }
}

function evaluateTransitions(now = Date.now()) {
  const summary = [];
  for (const s of sessions.values()) {
    if (s.archived) { statusTrack.delete(s.id); continue; }
    const v = screens.get(s.id);
    const beingViewed = isSessionBeingViewed(s.id, now);
    const prev = statusTrack.get(s.id) || null;
    const prevState = prev?.state;
    const { live, track, notifyKind } = stepSessionTransition(prev, s, v, { now, beingViewed });
    if (!prev) statusTrack.set(s.id, track);
    if (prevState === 'working' && live.state === 'idle') {
      captureTurnArtifactImages(s).catch(() => {});
    }
    if ((live.state === 'ended' || s.state === 'ended') ? outbox.hasOpen(s.id) : outbox.hasQueued(s.id) && (live.state === 'idle' || live.state === 'ended' || s.state === 'ended')) {
      s.rt ||= {};
      const lastDrain = s.rt.lastOutboxDrainAt || 0;
      if (live.state === 'ended' || s.state === 'ended' || (now - lastDrain >= 1500)) {
        s.rt.lastOutboxDrainAt = now;
        outbox.drainOnIdle(s.id, {
          isEnded: live.state === 'ended' || s.state === 'ended',
          hasInteraction: !!s.rt.interaction || live.state === 'input'
        }).catch(() => {});
      }
    }

    summary.push({
      id: s.id,
      liveState: live.state,
      liveStatus: live.status,
      liveDetail: live.detail,
      liveSince: live.since,
      state: s.state
    });

    if (notifyKind) {
      const a = AGENTS[s.agent] || { name: s.agent, alias: '?', color: '#14B8A6' };
      const project = path.basename(s.cwd || '');
      if (notifyKind === 'input') {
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
          detail: askText(s.rt?.interaction) || live.detail || serverT(activeLang(), 'detail_approval'),
          ...askEvent(s.rt?.interaction)
        });
      } else if (notifyKind === 'done') {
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
      } else if (notifyKind === 'ended') {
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
  }

  for (const id of statusTrack.keys()) {
    if (!sessions.has(id)) statusTrack.delete(id);
  }

  const sig = summary.map(x => `${x.id}:${x.state}:${x.liveState}:${x.liveStatus}:${x.liveDetail}`).join('\n');
  if (sig !== lastStatusSig) {
    lastStatusSig = sig;
    broadcastAll({ type: 'status', sessions: summary });
    wakeOverview();
  }
}

async function sampleSession(s) {
  const now = Date.now();
  const data = await infoAsync(s, 400);
  if (!sessions.has(s.id)) return;
  const nextState = data[0] === '1' ? 'ended' : 'running';
  if (s.state !== nextState) {
    s.state = nextState;
    save();
  }
  if (s.state !== 'running') { clearSessionInteraction(s); clearSessionVoice(s); screens.delete(s.id); return; }
  let text;
  try { text = await tmuxAsync(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0')]); } catch { return; }
  recordScreen(s, text, data[3] || '', now);
}

function recordScreen(s, text, paneCommand, now) {
  const hash = crypto.createHash('sha1').update(normalizeScreenForChange(text)).digest('hex');
  const parsed = readScreen(text);
  syncSessionVoice(s, text);
  syncSessionInteraction(s, text, parsed);
  const next = recordScreenSample(screens.get(s.id), s, { hash, parsed, paneCommand, now });
  applyTurnEndSettle(s, next, now);
  screens.set(s.id, next);
}

// Wer mitten in einer laufenden Runde fragt, will einen Stand von *danach*: Dann folgt genau eine weitere Runde.
let resampling = null;
function sampleScreens() {
  if (sampling) {
    resampling ||= sampling.catch(() => {}).then(() => { resampling = null; return sampleScreens(); });
    return resampling;
  }
  sampling = (async () => {
    const list = [];
    for (const s of sessions.values()) {
      if (s.archived) screens.delete(s.id);
      else list.push(sampleSession(s));
    }
    await Promise.all(list);
    evaluateTransitions(Date.now());
  })().finally(() => { sampling = null; });
  return sampling;
}

/** Wie oft hinschauen? In Takten zu 1,5 s. Ohne Zuschauer und ohne Arbeit genügt alle 30 Sekunden ein Blick. */
function sampleEvery(active, now = Date.now()) {
  const busy = active.some(s =>
    s.liveState === 'working' ||
    !!s.rt?.voice?.active ||
    (outbox.hasQueued(s.id) && s.liveState !== 'input') ||
    (transcriptHub.hasAdapter(s.agent) && !!transcriptHub.pendingToolItem(s.id) && s.liveState !== 'input') ||
    (s.lastOutput && now - s.lastOutput < 10000) ||
    (s.lastInputAt && now - s.lastInputAt < 10000)
  );
  if (busy) return 1;
  const watched = isAppInForeground(now);
  const asking = active.some(s => s.liveState === 'input' || !!s.rt?.interaction);
  if (asking) return watched ? 1 : 7;
  if (watched) return 3;
  return now < overviewUntil ? 6 : 20;
}

let statusLoopTick = 0;
setInterval(() => {
  statusLoopTick++;
  const active = [...sessions.values()].filter(s => !s.archived && s.state === 'running');
  if (active.length && statusLoopTick % sampleEvery(active) === 0) sampleScreens().catch(() => {});
}, 1500).unref();

// --- Übersicht für Benachrichtigung und Widget -----------------------------------------------------
// Der Dienst hält eine Anfrage offen und bekommt Änderungen sofort, statt alle paar Sekunden zu fragen.
const overviewWaiters = new Set();
const overviewSig = () => crypto.createHash('sha1').update(lastStatusSig).digest('hex').slice(0, 12);
function wakeOverview() {
  for (const wake of [...overviewWaiters]) wake();
}
async function waitForOverview(sinceSeq, sig, waitMs, res) {
  const fresh = () => (sinceSeq !== null && eventSeq > sinceSeq) || overviewSig() !== sig;
  if (fresh()) return;
  await new Promise(resolve => {
    const done = () => { clearTimeout(timer); overviewWaiters.delete(check); res.off('close', done); resolve(); };
    const check = () => { if (fresh()) done(); };
    const timer = setTimeout(done, waitMs);
    overviewWaiters.add(check);
    res.on('close', done);
  });
}

async function overview(sinceSeq = null, { polled = true } = {}) {
  const nowStart = Date.now();
  const fresh = [...screens.values()].some(v => nowStart - v.sampled < 40000);
  if (polled) overviewUntil = nowStart + 90000;
  await sampleScreens();
  if (!fresh) {
    const needsSecondSample = [...sessions.values()].some(s => {
      if (s.archived || s.state !== 'running') return false;
      if (s.lastOutput && nowStart - s.lastOutput < STREAM_QUIET_MS) return false;
      const v = screens.get(s.id);
      return !(v?.busy || v?.shellBusy || v?.input);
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
  return { version: VERSION, mode: 'local', time: now, counts, agents, sessions: list, eventSeq, events, openAsks: claude.openAsks(), sig: overviewSig() };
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
    wsSend(ws, { type: 'mode', mode, sessionId: s.id });
    return;
  }
  if (entry.key !== key) {
    entry.key = key;
    paneModes.set(s.id, entry);
    broadcast(s, { type: 'mode', mode });
  }
}
function wantsTerminal(ws) {
  return (ws?._view ?? 'terminal') === 'terminal' || !!ws?._drawer;
}

function anyClientWantsTerminal(s) {
  for (const c of s?.clients || []) {
    if (c.readyState === 1 && wantsTerminal(c)) return true;
  }
  return false;
}

function watchMode(s, data = '') {
  if (!anyClientWantsTerminal(s)) return;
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
  const isTermMsg = msg.type === 'output' || msg.type === 'snapshot' || msg.type === 'mode';
  const raw = JSON.stringify({ ...msg, sessionId: s.id });
  const bytes = Buffer.byteLength(raw);
  for (const c of s.clients || []) {
    if (c.readyState !== 1) continue;
    if (isTermMsg && (!wantsTerminal(c) || c._awaitingSnapshot)) {
      c._termDirty = true;
      continue;
    }
    if (c.bufferedAmount > 4 * 1024 * 1024) { c.close(1013, 'Verbindung zu langsam; neu verbinden.'); continue; }
    try {
      c.send(raw);
      perf.countWsOut(msg.type, bytes, c._view || 'terminal');
    } catch {}
  }
}

async function sendSnapshot(s, ws, { soft = false } = {}) {
  const nowCheck = Date.now();
  let eligible = null;
  if (ws) {
    if (ws.readyState !== 1 || !s.clients?.has(ws) || !wantsTerminal(ws)) return;
    if (soft && nowCheck - (ws._lastSoftSnapAt || 0) < SOFT_SNAP_MIN_MS) {
      perf.countSnapshot({ soft: true, view: ws._view || 'terminal', skipped: 'throttle' });
      return;
    }
  } else {
    eligible = [...(s.clients || [])].filter(c =>
      c.readyState === 1 &&
      wantsTerminal(c) &&
      (!soft || nowCheck - (c._lastSoftSnapAt || 0) >= SOFT_SNAP_MIN_MS)
    );
    if (!eligible.length) {
      if (soft && anyClientWantsTerminal(s)) {
        perf.countSnapshot({ soft: true, view: 'terminal', skipped: 'throttle' });
      }
      return;
    }
  }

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

  const snapHash = crypto.createHash('sha1').update(text).digest('hex');
  const sentAt = Date.now();

  if (ws) {
    if (ws.readyState !== 1 || !s.clients?.has(ws) || !wantsTerminal(ws)) return;
    if (soft && ws._lastSnapHash === snapHash) {
      perf.countSnapshot({ soft: true, view: ws._view || 'terminal', skipped: 'sameHash' });
      return;
    }
    if (wsSend(ws, { type: 'snapshot', soft, data: text, sessionId: s.id })) {
      ws._lastSnapHash = snapHash;
      ws._hasTermSnapshot = true;
      if (soft) ws._lastSoftSnapAt = sentAt;
      perf.countSnapshot({ soft, view: ws._view || 'terminal' });
    }
  } else {
    const raw = JSON.stringify({ type: 'snapshot', soft, data: text, sessionId: s.id });
    const bytes = Buffer.byteLength(raw);
    for (const c of eligible) {
      if (c.readyState !== 1 || !wantsTerminal(c)) continue;
      if (soft && c._lastSnapHash === snapHash) {
        perf.countSnapshot({ soft: true, view: c._view || 'terminal', skipped: 'sameHash' });
        continue;
      }
      if (c.bufferedAmount > 4 * 1024 * 1024) continue;
      try {
        c.send(raw);
        perf.countWsOut('snapshot', bytes, c._view || 'terminal');
        c._lastSnapHash = snapHash;
        c._hasTermSnapshot = true;
        if (soft) c._lastSoftSnapAt = sentAt;
        perf.countSnapshot({ soft, view: c._view || 'terminal' });
      } catch {}
    }
  }
}

function clearScrollSync(s) {
  if (!s) return;
  if (s.scrollSyncTimer) { clearTimeout(s.scrollSyncTimer); s.scrollSyncTimer = null; }
  if (s.scrollSyncMaxTimer) { clearTimeout(s.scrollSyncMaxTimer); s.scrollSyncMaxTimer = null; }
  s.scrollDesyncPending = false;
}

async function runScrollSync(s) {
  if (!s || !sessions.has(s.id) || s.state !== 'running' || !anyClientWantsTerminal(s)) return;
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
    if (s.scrollDesyncPending || ((s.outputSeq || 0) !== seqBefore && anyClientWantsTerminal(s))) {
      s.scrollDesyncPending = false;
      scheduleScrollSync(s, false);
    }
  }
}

function scheduleScrollSync(s, force = false) {
  if (!s || !anyClientWantsTerminal(s) || s.state !== 'running') return;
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
  s.suppressOutputUntil = Date.now() + 1200;
  s.bridge?.resize?.(s.cols, s.rows);
  return true;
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

function redrawTerminal(s) {
  if (!s || s.socket === 'default') return;
  const doRefresh = pty => {
    if (!pty || !/^\/dev\/[\w/.-]+$/.test(pty)) return;
    s.suppressOutputUntil = Date.now() + 1200;
    tmuxLink(s).cast(['refresh-client', '-t', pty]);
  };
  const pty = s.bridge?.pty;
  if (pty) {
    doRefresh(pty);
  } else if (s.bridge?.ready) {
    const br = s.bridge;
    br.ready.then(() => {
      if (s.bridge === br && br.pty) doRefresh(br.pty);
    }).catch(() => {});
  }
}

function spawnPtyBridge(s) {
  perf.countProc('pty-bridge.py');
  const cwd = fs.existsSync(s.cwd) ? s.cwd : HOME;
  const child = spawn('python3', [
    PTY_BRIDGE,
    String(s.cols || 100),
    String(s.rows || 30),
    cwd,
    TMUX_BIN, '-L', TMUX_SOCKET, 'attach-session', '-t', '=' + s.tmux
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: sanitizedEnv()
  });

  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const readyTimer = setTimeout(() => resolveReady(), 400);
  readyTimer.unref?.();
  const markReady = () => {
    clearTimeout(readyTimer);
    resolveReady();
  };

  const bridge = {
    pty: '',
    ready,
    resize(cols, rows) {
      if (!child.killed && child.stdin?.writable) {
        try { child.stdin.write(JSON.stringify({ resize: [cols, rows] }) + '\n'); } catch {}
      }
    },
    kill() {
      markReady();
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
      markReady();
    }
  });

  const decoder = new StringDecoder('utf8');
  child.stdout.on('data', chunk => {
    const data = decoder.write(chunk);
    if (!data) return;
    s.outputSeq = (s.outputSeq || 0) + 1;
    const visible = hasVisibleOutput(data);
    const now = Date.now();
    if (visible && now >= (s.suppressOutputUntil || 0)) s.lastOutput = now;
    broadcast(s, { type: 'output', data });
    watchMode(s, data);
    if (visible && hasScrollDesync(data, s.rows)) {
      scheduleScrollSync(s, /\x1b\[[23]J/.test(data));
    }
  });

  child.on('error', () => { s.bridge = null; });
  child.on('exit', async () => {
    if (s.bridge === bridge) s.bridge = null;
    if (!sessions.has(s.id)) return;
    if (bridge.idleClosed) return;
    const alive = (await existsAsync(s)) && (await infoAsync(s, 0))[0] !== '1';
    s.state = alive ? 'running' : 'ended';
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
  if (!s || anyClientWantsTerminal(s)) return;
  clearScrollSync(s);
  cancelBridgeIdle(s);
  s.bridgeIdleTimer = setTimeout(() => {
    s.bridgeIdleTimer = null;
    if (anyClientWantsTerminal(s)) return;
    if (s.bridge) {
      s.bridge.idleClosed = true;
      try { s.bridge.kill(); } catch {}
      s.bridge = null;
      for (const c of s.clients || []) c._termDirty = true;
    }
  }, 30000);
  s.bridgeIdleTimer.unref?.();
}

async function connect(s) {
  cancelBridgeIdle(s);
  if (s.bridge) return;
  s.rt ||= {};
  if (s.rt.connecting) return s.rt.connecting;
  s.rt.connecting = (async () => {
    if (!(await existsAsync(s))) return;
    if (s.bridge) return;
    s.suppressOutputUntil = Date.now() + 1200;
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
            const now = Date.now();
            if (visible && now >= (s.suppressOutputUntil || 0)) s.lastOutput = now;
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
          broadcast(s, { type: 'session', session: publicSession(s) });
        }
      });
      return;
    }
    s.bridge = spawnPtyBridge(s);
  })().finally(() => {
    if (s.rt) s.rt.connecting = null;
  });
  return s.rt.connecting;
}

function session(id) {
  const s = sessions.get(id);
  if (!s) throw new ApiError(404, 'Sitzung nicht gefunden.');
  return s;
}

function history(req) {
  const t0 = performance.now();
  perf.countProc('history.py');
  return new Promise((resolve, reject) => {
    const child = execFile('python3', [path.join(ROOT, 'server', 'history.py')], {
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
      env: sanitizedEnv()
    }, (err, stdout) => {
      perf.recordTiming('history', performance.now() - t0);
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify(req));
  });
}

const indexCache = new Map();
async function index(agent) {
  if (agent === 'shell' || agent === 'hermes') return [];
  const hit = indexCache.get(agent);
  if (hit && Date.now() - hit.at < 8000) return hit.value;
  const value = agent === 'local' ? await transcriptHub.chats('local') : await history({ action: 'index', agent });
  indexCache.set(agent, { at: Date.now(), value });
  return value;
}

const USAGE_FILE = path.join(STATE, 'usage-cache.json');
const USAGE_TTL_MS = 20 * 60 * 1000;
const USAGE_NEG_TTL_MS = 6 * 60 * 60 * 1000;
const USAGE_AGENTS = ['antigravity', 'claude', 'codex', 'grok'];
let usageCache = { updatedAt: 0, agents: {} };
try {
  const saved = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
  if (saved && typeof saved === 'object' && saved.agents) usageCache = saved;
} catch {}
let usagePending = null;
let usageDeferTimer = null;
let usageDeferCount = 0;

function anySessionWorking() {
  for (const s of sessions.values()) {
    if (!s.archived && s.state === 'running' && s.liveState === 'working') return true;
  }
  return false;
}

function runUsageProbe(skipAgents = []) {
  perf.countProc('usage.py');
  return new Promise((resolve, reject) => {
    execFile('python3', [path.join(ROOT, 'server', 'usage.py')], {
      timeout: 120000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...sanitizedEnv(), DECK_STATE: STATE, DECK_USAGE_SKIP: skipAgents.join(',') }
    }, (err, stdout) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}

function refreshUsage({ force = false } = {}) {
  if (NO_USAGE) return Promise.resolve(usageCache);
  const now = Date.now();
  const skipAgents = [];
  if (!force) {
    for (const k of USAGE_AGENTS) {
      const entry = usageCache.agents?.[k];
      if (entry?.ok) {
        if (now - (entry.updatedAt || usageCache.updatedAt || 0) < USAGE_TTL_MS) skipAgents.push(k);
      } else if (entry && !entry.ok && entry.failedAt) {
        if (now - entry.failedAt < USAGE_NEG_TTL_MS) skipAgents.push(k);
      }
    }
    if (skipAgents.length === USAGE_AGENTS.length) {
      return Promise.resolve(usageCache);
    }
  }
  if (usagePending) return usagePending;
  if (!force && (!isAppInForeground(now) || anySessionWorking())) {
    if (!usageDeferTimer && usageDeferCount < 1) {
      usageDeferCount += 1;
      usageDeferTimer = setTimeout(() => {
        usageDeferTimer = null;
        refreshUsage({ force: false }).catch(() => {});
      }, 2 * 60 * 1000);
      usageDeferTimer.unref?.();
    }
    return Promise.resolve(usageCache);
  }
  usageDeferCount = 0;
  if (usageDeferTimer) {
    clearTimeout(usageDeferTimer);
    usageDeferTimer = null;
  }
  usagePending = runUsageProbe(skipAgents).then(res => {
    if (res && typeof res === 'object' && res.agents) {
      const merged = { ...(usageCache.agents || {}) };
      const resNow = res.updatedAt || Date.now();
      for (const k of Object.keys(AGENTS)) {
        if (!Object.hasOwn(res.agents, k)) continue;
        const next = res.agents[k];
        if (next && next.ok) {
          const clean = { ...next, updatedAt: resNow };
          delete clean.failedAt;
          merged[k] = clean;
        } else if (next) {
          const prev = merged[k];
          if (!prev?.ok || next.reason === 'not_installed' || next.reason === 'unauthenticated') {
            merged[k] = { weekly: null, fiveHour: null, ...next, ok: false, failedAt: resNow };
          }
        }
      }
      usageCache = { updatedAt: resNow, agents: merged };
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
  const t0 = performance.now();
  try {
    if (transcriptHub.hasAdapter(s.agent)) {
      if (!s.nativeId) {
        const candidates = (await transcriptHub.listCandidates(s.agent, s.cwd, s.created, process.env))
          .filter(x =>
            !(s.baselineIds || []).includes(x.id) &&
            !([...sessions.values()].some(other => other.id !== s.id && other.nativeId === x.id))
          );
        if (candidates.length === 1) {
          s.nativeId = candidates[0].id;
          save();
        } else if (candidates.length > 1) {
          let first = '';
          try {
            first = fs.readFileSync(path.join(STATE, s.id + '.jsonl'), 'utf8')
              .trim().split('\n').map(JSON.parse).find(x => x.type === 'prompt')?.text || '';
          } catch {}
          if (first) {
            const norm = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 200);
            const needle = norm(first);
            const matches = candidates.filter(c => norm(c.firstPrompt).includes(needle) || needle.includes(norm(c.firstPrompt)));
            if (matches.length === 1) { s.nativeId = matches[0].id; save(); }
          }
        }
      }
      return await transcriptHub.toLegacyTranscript(s);
    }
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
  } finally {
    perf.recordTiming('transcript', performance.now() - t0);
  }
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
    let found = transcriptHub.hasAdapter(agent)
      ? await transcriptHub.canLocate(agent, nativeId, process.env)
      : false;
    if (!found) {
      found = !!(await index(agent)).find(x => x.id === nativeId);
    }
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
    nativeId: nativeId || (agent === 'claude' || agent === 'grok' || agent === 'fake' || agent === 'local' ? id : null),
    clients: new Set(),
    rt: { lastArtifactsSig: '', turnArtifactBaseline: new Map() }
  };
  if (!s.nativeId) {
    s.baselineIds = transcriptHub.hasAdapter(agent)
      ? (await transcriptHub.listCandidates(agent, cwd, 0, process.env)).map(x => x.id)
      : (await index(agent)).map(x => x.id);
  }

  let worktree = null;
  if (body.worktree) {
    const top = (await runAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'])).trim();
    const dest = path.join(STATE, 'worktrees', id.slice(0, 12));
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    await runAsync('git', ['-C', top, 'worktree', 'add', '-b', 'deck/' + id.slice(0, 12), dest]);
    await copyWorktreeIncludes(top, dest).catch(() => {});
    s.cwd = dest;
    s.worktree = { source: top, branch: 'deck/' + id.slice(0, 12) };
    worktree = dest;
  }

  const extra = agent === 'claude' ? claude.startOptions(id) : { opts: agent === 'local' ? { localRoot: local.root } : {}, env: [] };
  const args = agentArgs(agent, { ...body, nativeId, sessionId: s.nativeId, ...extra.opts });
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
    ...(process.env.DECK_CLAUDE_HOME ? [`DECK_CLAUDE_HOME=${process.env.DECK_CLAUDE_HOME}`] : []),
    ...(process.env.DECK_TEST_AGENTS ? [`DECK_TEST_AGENTS=${process.env.DECK_TEST_AGENTS}`] : []),
    ...(safeLdPreload() ? [`LD_PRELOAD=${safeLdPreload()}`] : []),
    ...(agent === 'claude' ? ['IS_SANDBOX=1'] : []),
    ...extra.env,
    ...launchCmd
  ];
  sessions.set(id, s);          // schon jetzt: Claude meldet sich über den Deck Link, bevor tmux antwortet
  const argv = ['new-session', '-d', '-s', s.tmux, '-c', s.cwd, '-x', '100', '-y', '30', ...envArgs];
  try {
    await tmuxAsync(s, argv);
  } catch (e) {
    sessions.delete(id);
    if (envSecretFile) { try { fs.unlinkSync(envSecretFile); } catch {} }
    if (worktree) s.worktreeError = 'Worktree bleibt zur Kontrolle bestehen.';
    throw new ApiError(500, 'Agent konnte nicht gestartet werden: ' + String(e.stderr || e.message).slice(0, 700));
  }
  await tmuxAsync(s, ['set-window-option', '-t', '=' + s.tmux, 'remain-on-exit', 'on']);
  const logfile = path.join(STATE, id + '.terminal');
  fs.writeFileSync(logfile, '', { mode: 0o600 });
  try {
    await tmuxAsync(s, ['pipe-pane', '-o', '-t', s.tmux + ':0.0', `exec cat >> '${logfile.replaceAll("'", "'\\''")}'`]);
  } catch {
    try { await tmuxAsync(s, ['kill-session', '-t', '=' + s.tmux]); } catch {}
    sessions.delete(id);
    throw new ApiError(500, 'Terminalprotokoll konnte nicht angelegt werden.');
  }
  append(s, { type: 'created', agent, cwd: s.cwd });
  save();
  await connect(s);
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
// Always send verbatim hex via `send-keys -H` over the shared tmux link
// (zero fork/exec, <1ms latency, strictly in order).
function input(s, data) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > 256 * 1024) throw new ApiError(400, 'Eingabe zu groß.');
  if (s.state === 'ended' || s.infoCache?.fields?.[0] === '1') {
    throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
  }
  refreshPaneStateIfStale(s, 4000);
  const prevBuf = typeof s.inputBuf === 'string' ? s.inputBuf : '';
  const clean = stripTermReplies(data);
  if (!clean) return;
  trackTerminalInput(s, clean, Date.now());
  if (clean.includes('\r') || clean.includes('\n')) {
    const submitted = (prevBuf + clean.replace(/[\r\n][\s\S]*/, '')).trim().slice(0, 200);
    s.rt ||= {};
    if (submitted) s.rt.lastPrompt = submitted;
    transcriptHub.notePromptSent(s.id, submitted);
    scheduleFastSample(250);
  }
  const target = s.target || (s.tmux + ':0.0');
  for (const hex of formatHexChunks(Buffer.from(clean, 'utf8'), 256)) {
    tmuxLink(s).cast(['send-keys', '-t', target, '-H', ...hex.split(' ')]);
  }
}

// Structured user prompt from composer / schedule:
// Uses `tmux paste-buffer -p -r` so tmux itself wraps in real bracketed paste (\x1b[200~...\x1b[201~)
// only when the target agent enabled ?2004h, without ever printing literal `^[[200~`.
async function pastePrompt(s, text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024) throw new ApiError(400, 'Nachricht zu groß.');
  if ((await infoAsync(s, 1500))[0] === '1') throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
  s.inputBuf = text.trim().slice(0, 200);
  const temp = path.join(STATE, s.id + '.prompt-' + crypto.randomBytes(4).toString('hex'));
  await fsp.writeFile(temp, text, { mode: 0o600 });
  try {
    await tmuxAsync(s, ['load-buffer', '-b', 'deck-' + s.id, temp]);
    await tmuxAsync(s, ['paste-buffer', '-p', '-r', '-d', '-b', 'deck-' + s.id, '-t', s.target || (s.tmux + ':0.0')]);
  } finally {
    await fsp.unlink(temp).catch(() => {});
  }
}

// Diktierten Text an die Eingabe einer Sitzung anhängen – ohne Eingabetaste, der Nutzer schickt selbst ab.
// Bei einer offenen Frage bleibt der Text in der Oberfläche: Im Dialog würde er sonst Auswahltasten auslösen.
async function insertDictated(id, text) {
  const s = sessions.get(id);
  if (!s || s.state !== 'running') return { ok: false, code: 'ended' };
  await sampleScreens().catch(() => {});
  if (s.rt?.interaction) return { ok: false, code: 'dialog' };
  const before = typeof s.inputBuf === 'string' ? s.inputBuf : '';
  const spaced = before && !/\s$/.test(before) ? ' ' + text : text;
  await pastePrompt(s, spaced);
  s.inputBuf = (before + spaced).slice(0, 200);
  return { ok: true };
}

const dictation = new DictationService({
  stateDir: STATE,
  serverDir: path.join(ROOT, 'server'),
  tmuxBin: TMUX_BIN,
  tmuxSocket: TMUX_SOCKET,
  claudeBin: AGENTS.claude.executable,
  claudeDir: process.env.DECK_CLAUDE_HOME || path.join(HOME, '.claude'),
  micSocket: process.env.DECK_MIC_SOCKET || '',
  env: sanitizedEnv,
  language: () => settingsStore.dictationLanguage(Intl.DateTimeFormat().resolvedOptions().locale),
  directEnabled: () => settingsStore.dictationDirect(),
  session: id => {
    const s = sessions.get(id);
    if (!s) return null;
    return {
      id: s.id, agent: s.agent, state: s.state, cwd: s.cwd, dialog: !!s.rt?.interaction,
      tmux: s.socket === 'default' ? null : '=' + s.tmux,
      target: safeTmuxTarget(s),
      apiKey: s.agent === 'claude' && !!settingsStore.getAgentEnv('claude').ANTHROPIC_API_KEY
    };
  },
  insertText: insertDictated,
  phone: {
    on: () => settingsStore.dictationOnPhone(),
    ready: () => local.has('listen'),
    create: post => new PhoneDictation({ micSocket: MIC_SOCKET, hear: local.hearPiece, warm: local.warmEar, post })
  },
  log: message => console.log('[' + new Date().toISOString() + '] ' + message)
});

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
  if (name === 'enter') {
    const submitted = String(s.inputBuf || '').trim();
    recordSubmit(s, submitted, Date.now());
    s.rt ||= {};
    if (submitted) s.rt.lastPrompt = submitted;
    transcriptHub.notePromptSent(s.id, submitted);
    scheduleFastSample(250);
    s.inputBuf = '';
  } else if (name === 'f5' || name === 'f6' || name === 'f7') {
    s.lastInputAt = Date.now();
    s.rt ||= {};
    if (name === 'f5' || name === 'f6') s.rt.lastVoiceKey = name;
    for (const d of [200, 600, 1400, 2800]) {
      const t = setTimeout(() => sampleScreens().catch(() => {}), d);
      t.unref?.();
    }
    if ((name === 'f5' || name === 'f7') && transcriptHub.hasAdapter(s.agent)) {
      for (const d of [500, 1600]) {
        const t = setTimeout(() => transcriptHub.refresh(s).catch(() => {}), d);
        t.unref?.();
      }
    }
  } else if (name === 'escape' || name === 'ctrl-c' || name === 'rewind') {
    s.inputBuf = '';
    const hadVoice = !!s.rt?.voice?.active;
    if (outbox.hasQueued(s.id) || hadVoice) {
      for (const d of hadVoice ? [180, 550, 1200] : [320]) {
        const t = setTimeout(() => sampleScreens().catch(() => {}), d);
        t.unref?.();
      }
      if (hadVoice && transcriptHub.hasAdapter(s.agent)) {
        for (const d of [450, 1500]) {
          const t = setTimeout(() => transcriptHub.refresh(s).catch(() => {}), d);
          t.unref?.();
        }
      }
    }
  } else if (name === 'backspace') {
    s.inputBuf = typeof s.inputBuf === 'string' ? s.inputBuf.slice(0, -1) : '';
  }
  const keys = name === 'rewind' ? [allowed[name], 'Escape'] : [allowed[name]];
  tmuxLink(s).cast(['send-keys', '-t', s.target || (s.tmux + ':0.0'), ...keys]);
}

async function importLive() {
  let rows;
  try {
    rows = (await runAsync(TMUX_BIN, ['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_pid}\t#{session_created}'])).trim().split('\n').filter(Boolean);
  } catch { return []; }
  const found = [];
  let tree = '';
  try { tree = await runAsync('ps', ['-e', '-o', 'pid=,ppid=,comm=,args=']); } catch {}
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
      hermes: /(^|\/)hermes(?:\s|$)/,
      local: /\/server\/local\/agent\.mjs(?:\s|$)/
    };
    const nativeCommands = {
      antigravity: ['agy'],
      claude: ['claude'],
      codex: ['codex', 'codex.exe'],
      grok: ['grok'],
      opencode: ['opencode'],
      hermes: ['hermes'],
      local: []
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
        clients: new Set(),
        rt: { lastArtifactsSig: '', turnArtifactBaseline: new Map() }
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
  await Promise.all(files.map(async f => {
    try {
      const st = await fsp.stat(f.path);
      f.size = st.size;
      if (f.mime && f.mime.startsWith('image/')) {
        const ref = await blobStore.putFile(f.path, {
          itemTimeMs: st.mtimeMs || Date.now(),
          origin: 'upload',
          allowFileFn: p => filePath(s, p)
        });
        if (ref) {
          f.blob = ref.blob;
          if (ref.w) f.w = ref.w;
          if (ref.h) f.h = ref.h;
        }
      }
    } catch {}
  }));
  append(s, { type: 'upload', files });
  s.rt ||= {};
  s.rt.artifactsCache = null;
  broadcastAll({ type: 'artifacts:changed', id: s.id });
  return files;
}

async function listSessionFiles(s) {
  s.rt ||= {};
  const now = Date.now();
  if (s.rt.findFilesCache && (now - s.rt.findFilesCache.at < 30000)) {
    return s.rt.findFilesCache.files;
  }
  if (!s.cwd || !fs.existsSync(s.cwd)) return [];
  const raw = await new Promise(resolve => {
    if (perf.enabled) perf.countProc('rg');
    execFile(RG_BIN, ['--files', '--hidden', '--glob', '!.git'], {
      cwd: s.cwd,
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024
    }, (err, stdout) => {
      resolve(String(stdout || ''));
    });
  });
  const lines = raw.split('\n').filter(Boolean).slice(0, 20000);
  s.rt.findFilesCache = { at: now, files: lines };
  return lines;
}

async function refreshLiveBeforePrompt(s) {
  const cached = screens.get(s.id);
  const now = Date.now();
  if (s.state !== 'ended' && s.agent !== 'shell' && (!cached || now - (cached.sampled || 0) > 250)) {
    try {
      const text = await tmuxAsync(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0')]);
      recordScreen(s, text, cached?.paneCommand || '', now);
    } catch {}
  }
  return computeSessionLive(s, Date.now());
}

/** Die Eingabetaste würde bei offener Frage eine Antwort geben – im schlimmsten Fall eine Erlaubnis. */
async function requireNoDialog(s) {
  const live = await refreshLiveBeforePrompt(s);
  if (s.rt?.interaction || live.state === 'input') throw new ApiError(409, 'Erst die offene Frage beantworten.');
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

async function artifacts(s, { force = false } = {}) {
  s.rt ||= {};
  const cached = s.rt.artifactsCache;
  if (!force && cached && (Date.now() - cached.at) < 10000) {
    return cached.list;
  }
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
  const list = found.sort((a, b) => b.modified - a.modified).slice(0, 100);
  const sig = artifactsSig(list);
  s.rt.artifactsCache = { at: Date.now(), list, sig };
  if (s.rt.lastArtifactsSig === undefined) s.rt.lastArtifactsSig = sig;
  return list;
}

async function transcribe(wav, langOverride = null) {
  const uiLang = activeLang();
  const rt = settingsStore.resolveSttRuntime(langOverride);
  if (!rt.cloud) throw new ApiError(503, serverT(uiLang, 'stt_local_only'));
  if (!rt.endpoint) throw new ApiError(503, serverT(uiLang, 'stt_bad_endpoint'));
  if (!rt.apiKey && !rt.loopback) {
    throw new ApiError(503, serverT(uiLang, 'stt_no_key', { provider: rt.label }));
  }
  const isOpenRouter = rt.provider === 'openrouter' || /(?:^|\/\/)openrouter\.ai\//i.test(rt.endpoint);
  const headers = {};
  if (rt.apiKey) headers.Authorization = 'Bearer ' + rt.apiKey;
  let reqBody;
  if (isOpenRouter) {
    headers['Content-Type'] = 'application/json';
    headers['HTTP-Referer'] = 'https://github.com/Tends2o/agent-deck-android';
    headers['X-Title'] = 'Agent Deck';
    const payload = {
      model: rt.model || 'microsoft/mai-transcribe-2.5',
      input_audio: {
        data: wav.toString('base64'),
        format: 'wav'
      }
    };
    if (rt.language && rt.language !== 'auto') payload.language = rt.language;
    reqBody = JSON.stringify(payload);
  } else {
    const form = new FormData();
    if (rt.model) form.set('model', rt.model);
    if (rt.language && rt.language !== 'auto') form.set('language', rt.language);
    if (rt.prompt) form.set('prompt', rt.prompt);
    form.set('file', new Blob([wav], { type: 'audio/wav' }), 'recording.wav');
    reqBody = form;
  }
  const response = await fetch(rt.endpoint, {
    method: 'POST',
    headers,
    body: reqBody,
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
  return { text: parsed.text || parsed.transcript || '', model: rt.model, provider: rt.provider };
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
  perf.countHttp(req.method, normalizeRoute(p));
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
  // Adresse für Programme auf diesem Gerät, wie bei OpenAI. Eigener Schlüssel: Er öffnet nur die Modelle, nicht die App.
  if (p.startsWith('/local/v1/')) {
    if (origin && !isTrustedOrigin(origin)) throw new ApiError(403, 'Origin abgelehnt.');
    if (!local.bearerOK(req.headers.authorization || req.headers['x-api-key'] || '')) return json(res, 401, { error: { message: 'Wrong or missing key. Agent Deck shows it under "Local models".', type: 'authentication_error', code: 'key' } });
    return local.handle(req, res, p.slice('/local'.length), url.searchParams);
  }
  if (!p.startsWith('/api/')) {
    const assets = ASSETS_DIR;
    const file = path.resolve(assets, '.' + (p === '/' ? '/index.html' : p));
    if (!file.startsWith(assets + '/')) throw new ApiError(403, 'Pfad abgelehnt.');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ApiError(404, 'Nicht gefunden.');
    res.setHeader('Content-Type', mime(file));
    if (file === path.join(assets, 'index.html')) {
      let html = await fsp.readFile(file, 'utf8');
      html = html.replace(/\?v=[A-Za-z0-9._-]+/g, '?v=' + ASSET_VERSION);
      html = html.replace('</head>', `  <meta name="deck-asset" content="${ASSET_VERSION}">\n</head>`);
      res.setHeader('Cache-Control', 'no-cache, no-store');
      return res.end(html);
    }
    // Mit der laufenden Fassung in der Adresse darf der WebView die Datei samt übersetztem Code behalten.
    const st = await fsp.stat(file), etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', url.searchParams.get('v') === ASSET_VERSION ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (req.headers['if-none-match'] === etag) { res.statusCode = 304; return res.end(); }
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

  if (p === '/api/debug/perf' && req.method === 'GET') {
    if (!perf.enabled) throw new ApiError(404, 'Perf deaktiviert.');
    const snap = perf.snapshot();
    if (url.searchParams.get('reset') === '1') perf.reset();
    return json(res, 200, snap);
  }
  // Alles für den ersten Bildschirm in einer Antwort. Wartet auf nichts: Der Zustand der Sitzungen ist der zuletzt bekannte.
  if (p === '/api/boot' && req.method === 'GET') {
    const settings = settingsStore.getPublicSettings();
    return json(res, 200, { config: publicConfig(settings), settings, sessions: [...sessions.values()].map(publicSession), projects: await projectDirs() });
  }
  if (p === '/api/config') return json(res, 200, publicConfig());
  if (p === '/api/local' || p.startsWith('/api/local/')) return local.handle(req, res, p.slice('/api/local'.length) || '/', url.searchParams);
  if (p === '/api/browser/status' && req.method === 'GET') {
    return json(res, 200, await nativeBrowser.getStatus());
  }
  if (p === '/api/browser/native-event' && req.method === 'POST') {
    const b = await body(req, 64 * 1024);
    nativeBrowser.setNativeStatus(b);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/browser/stop' && req.method === 'POST') {
    return json(res, 200, await nativeBrowser.forward('POST', '/stop', {}));
  }
  if (p === '/api/browser/resume' && req.method === 'POST') {
    return json(res, 200, await nativeBrowser.forward('POST', '/resume', {}));
  }
  if (p === '/api/settings' && req.method === 'GET') {
    return json(res, 200, settingsStore.getPublicSettings());
  }
  if (p === '/api/settings' && req.method === 'PATCH') {
    const b = await body(req, 64 * 1024);
    const next = settingsStore.patchSettings(b, activeLang());
    if (typeof b.brain?.agents === 'boolean') setAgentsHint(HOME, b.brain.agents);
    if (b.brain?.index === true) brainSoon(0);
    return json(res, 200, next);
  }
  if (p === '/api/brain' && req.method === 'GET') {
    if (!settingsStore.brain().index) return json(res, 200, { off: true });
    const v = await brain.open();
    if (!v || url.searchParams.get('fresh') === '1') brainSoon(0);
    if (!v) return json(res, 200, { rev: 0, progress: brain.progress() });
    if (url.searchParams.get('rev') === String(v.rev)) return json(res, 200, { rev: v.rev, same: true });
    return json(res, 200, { ...v, progress: brain.busy() ? brain.progress() : 100 });
  }
  if (p === '/api/brain/search' && req.method === 'GET') return json(res, 200, { hits: brain.search(String(url.searchParams.get('q') || '').slice(0, 200)) });
  if (p === '/api/brain/node' && req.method === 'GET') {
    const n = brain.node(String(url.searchParams.get('id') || ''));
    if (!n) throw new ApiError(404, 'Nicht gefunden.');
    return json(res, 200, n);
  }
  if (p === '/api/brain/context' && req.method === 'POST') {
    const b = await body(req, 64 * 1024);
    return json(res, 200, brain.takeAlong(Array.isArray(b.ids) ? b.ids.map(String) : []));
  }
  if (p === '/api/brain/note' && req.method === 'PUT') {
    const r = await brain.putNote(await body(req, 512 * 1024));
    if (r.conflict) return json(res, 409, { conflict: true, mtime: r.mtime, text: r.text });
    if (r.error) throw new ApiError(400, 'Titel und Text fehlen.');
    return json(res, 200, r);
  }
  if (p === '/api/brain/link' && (req.method === 'POST' || req.method === 'DELETE')) {
    const b = await body(req, 8 * 1024);
    if (!await brain.connect(String(b.a || ''), String(b.b || ''), req.method === 'DELETE')) throw new ApiError(400, 'Das lässt sich nicht verbinden.');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/brain' && req.method === 'DELETE') { await brain.clear(); return json(res, 200, { ok: true }); }
  if (p === '/api/overview' && req.method === 'GET') {
    const rawSince = url.searchParams.get('since');
    const sinceSeq = rawSince !== null && /^\d+$/.test(rawSince) ? Number(rawSince) : null;
    const waitSec = Math.min(55, Number(url.searchParams.get('wait')) || 0);
    if (waitSec > 0) await waitForOverview(sinceSeq, url.searchParams.get('sig') || '', waitSec * 1000, res);
    if (res.destroyed) return undefined;
    return json(res, 200, await overview(sinceSeq, { polled: !waitSec }));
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
    if (NO_USAGE) return json(res, 200, { ...usageCache, refreshing: false });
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
  if (p === '/api/projects') return json(res, 200, await projectDirs());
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
    if (typeof b.title === 'string') {
      s.title = b.title.slice(0, 120);
      s.titleCustom = true;
    }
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
    outbox.clearSession(s.id);
    claude.forget(s.id);
    transcriptHub.detach(s.id, { deleteCache: true });
    clearSessionInteraction(s);
    clearSessionVoice(s);
    await terminateSession(s, { killSession: true });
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
    for (const ext of ['.jsonl', '.terminal', '.terminal.1']) await fsp.rm(path.join(STATE, s.id + ext), { force: true });
    return json(res, 200, { ok: true });
  }
  if (action === 'stop' && req.method === 'POST') {
    const b = await body(req);
    if (b.confirm !== s.id) throw new ApiError(400, 'Bestätigung fehlt.');
    clearScrollSync(s);
    cancelBridgeIdle(s);
    await terminateSession(s, { killSession: false });
    s.state = 'ended';
    clearSessionInteraction(s);
    clearSessionVoice(s);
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
    if (b.dictation) {
      const placed = await insertDictated(s.id, text);
      if (!placed.ok) throw new ApiError(409, placed.code === 'ended' ? 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.' : 'Erst die offene Frage beantworten.');
      return json(res, 200, { ok: true });
    }
    if (b.enter) await requireNoDialog(s);
    await pastePrompt(s, text);
    if (b.enter) {
      const pasteDelay = Math.min(200, 60 + Math.floor(text.length / 2000) * 20);
      await new Promise(r => setTimeout(r, pasteDelay));
      key(s, 'enter');
      append(s, { type: 'prompt', text });
      scheduleFastSample(250);
    }
    s.updated = Date.now();
    save();
    return json(res, 200, { ok: true });
  }
  if (action === 'prompt' && req.method === 'POST') {
    const b = await body(req, 512 * 1024);
    const text = String(b.text || '');
    if (!text.trim() || text.includes('\0')) throw new ApiError(400, 'Nachricht ist leer.');
    const clientMsgId = typeof b.clientMsgId === 'string' && b.clientMsgId.trim() ? b.clientMsgId.trim().slice(0, 128) : '';
    if (!clientMsgId) {
      await requireNoDialog(s);
      transcriptHub.notePromptSent(s.id, text);
      await pastePrompt(s, text);
      const pasteDelay = Math.min(200, 60 + Math.floor(text.length / 2000) * 20);
      await new Promise(r => setTimeout(r, pasteDelay));
      key(s, 'enter');
      append(s, { type: 'prompt', text });
      s.updated = Date.now();
      save();
      return json(res, 200, { ok: true });
    }

    if (s.state === 'ended' || (await infoAsync(s, 1000))[0] === '1') {
      throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
    }
    const attachments = Array.isArray(b.attachments) ? b.attachments : [];
    const when = b.when === 'idle' ? 'idle' : 'now';
    const live = await refreshLiveBeforePrompt(s);
    const hasInteraction = !!(s.rt?.interaction || live.state === 'input');

    if (hasInteraction && when !== 'idle') {
      return json(res, 409, { error: 'Interaktion offen.', interaction: s.rt?.interaction || null });
    }

    const queueMode = AGENTS[s.agent]?.queue || 'deck';
    const shouldQueue = when === 'idle' || hasInteraction || (live.state === 'working' && queueMode === 'deck');
    if (shouldQueue) {
      outbox.enqueue(s.id, { clientMsgId, text, attachments, state: 'queued' });
      scheduleFastSample(500);
      return json(res, 200, { ok: true, clientMsgId, state: 'queued' });
    }

    outbox.enqueue(s.id, { clientMsgId, text, attachments, state: 'sending' });
    try {
      transcriptHub.notePromptSent(s.id, text);
      await pastePrompt(s, text);
      const pasteDelay = Math.min(200, 60 + Math.floor(text.length / 2000) * 20);
      await new Promise(r => setTimeout(r, pasteDelay));
      key(s, 'enter');
      append(s, { type: 'prompt', text, clientMsgId });
      s.updated = Date.now();
      s.lastInputAt = Date.now();
      save();
      scheduleFastSample(350);
      if (transcriptHub.hasAdapter(s.agent)) {
        outbox.markSent(s.id, clientMsgId);
        return json(res, 200, { ok: true, clientMsgId, state: 'sent' });
      }
      outbox.markDelivered(s.id, clientMsgId);
      return json(res, 200, { ok: true, clientMsgId, state: 'delivered' });
    } catch (err) {
      outbox.markFailed(s.id, clientMsgId, err?.message || 'Senden fehlgeschlagen');
      throw err;
    }
  }
  if (action.startsWith('outbox/') && req.method === 'DELETE') {
    const clientMsgId = decodeURIComponent(action.slice('outbox/'.length));
    if (!clientMsgId) throw new ApiError(400, 'ID fehlt.');
    const removed = outbox.withdraw(s.id, clientMsgId);
    if (!removed) throw new ApiError(404, 'Nachricht nicht in Warteschlange.');
    return json(res, 200, removed);
  }
  if (action === 'answer' && req.method === 'POST') {
    if (s.state === 'ended' || (await infoAsync(s, 1000))[0] === '1') {
      throw new ApiError(409, 'Diese Sitzung ist beendet. Im Verlauf fortsetzen.');
    }
    const b = await body(req, 512 * 1024);
    if (typeof b.sig === 'string' && b.sig.startsWith('ask:')) {
      const done = claude.answer(s, b);
      if (done.conflict) return json(res, 409, { error: 'Schon beantwortet.', interaction: done.interaction });
      if (done.error) throw new ApiError(400, done.error);
      append(s, { type: 'answer', kind: done.kind, label: done.label });
      s.updated = Date.now();
      save();
      return json(res, 200, done);
    }
    let rawText = '';
    try {
      rawText = await tmuxAsync(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0')]);
    } catch {
      throw new ApiError(409, 'Terminal nicht erreichbar.');
    }
    const parsed = readScreen(rawText);
    const fresh = syncSessionInteraction(s, rawText, parsed);
    const plan = buildAnswerPlan(fresh, b);
    if (plan.conflict) {
      return json(res, 409, { error: 'Dialog hat sich geändert.', interaction: plan.interaction });
    }
    if (plan.error) {
      throw new ApiError(plan.error, plan.message);
    }

    for (const st of plan.steps) {
      if (st.type === 'delay') {
        await new Promise(r => setTimeout(r, st.ms));
      } else if (st.type === 'input') {
        input(s, st.data);
      } else if (st.type === 'key') {
        key(s, st.key);
      } else if (st.type === 'paste') {
        await pastePrompt(s, st.text);
      }
    }

    s.updated = Date.now();
    s.lastInputAt = Date.now();
    save();

    if (plan.shouldLog) {
      append(s, {
        type: 'answer',
        kind: fresh.kind,
        option: plan.option,
        label: plan.label
      });
      if (transcriptHub.hasAdapter(s.agent)) {
        const prefixMap = {
          approval: 'Freigabe',
          question: 'Frage',
          plan: 'Plan',
          trust: 'Vertrauen',
          yesno: 'Abfrage',
          overlay: 'Menü'
        };
        const prefix = prefixMap[fresh.kind] || 'Antwort';
        transcriptHub.addSyntheticItem(s.id, {
          kind: 'system',
          text: `${prefix}: ${plan.label}`,
          meta: {
            subtype: 'answer',
            kind: fresh.kind,
            option: plan.option,
            label: plan.label
          }
        });
      }
    }

    setTimeout(() => sampleScreens().catch(() => {}), 260).unref?.();
    setTimeout(() => sampleScreens().catch(() => {}), 850).unref?.();
    return json(res, 200, { ok: true, kind: fresh.kind, label: plan.label });
  }
  if (action === 'link' && req.method === 'GET') {
    if (claude.has(s.id)) await claude.usage(s).catch(() => {});
    return json(res, 200, claude.view(s));
  }
  if (action === 'agents' && req.method === 'GET') {
    const list = claude.has(s.id) ? await claude.agents(s).catch(() => []) : [];
    return json(res, 200, list.map(a => ({
      id: a.id, description: a.description, type: a.type, status: a.taskStatus, startTime: a.startTime, tokens: a.tokenCount
    })));
  }
  if (action === 'commands' && req.method === 'GET') {
    return json(res, 200, s.agent === 'claude' ? await claude.commands(s) : []);
  }
  if (action === 'claude' && req.method === 'POST') {
    const b = await body(req, 64 * 1024);
    if (b.op === 'new') await claude.newConversation(s);
    else if (b.op === 'compact') await claude.compact(s, b.instructions);
    else if (b.op === 'goal') await claude.goal(s, b.condition ?? null, b.rounds);
    else throw new ApiError(400, 'Unbekannte Aktion.');
    s.updated = Date.now();
    save();
    return json(res, 200, { ok: true, nativeId: s.nativeId });
  }
  if (action === 'find-files' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const all = await listSessionFiles(s);
    const matches = [];
    for (const rel of all) {
      if (!q) {
        matches.push({ rel, path: path.join(s.cwd, rel), score: 0 });
      } else {
        const low = rel.toLowerCase();
        const idx = low.indexOf(q);
        if (idx >= 0) {
          const baseIdx = path.basename(low).indexOf(q);
          matches.push({ rel, path: path.join(s.cwd, rel), score: baseIdx >= 0 ? baseIdx : 100 + idx });
        } else {
          // Simple fuzzy subsequence match
          let qi = 0;
          for (let i = 0; i < low.length && qi < q.length; i++) {
            if (low[i] === q[qi]) qi++;
          }
          if (qi === q.length) matches.push({ rel, path: path.join(s.cwd, rel), score: 500 + low.length });
        }
      }
      if (!q && matches.length >= 50) break;
    }
    if (q) matches.sort((a, b) => a.score - b.score || a.rel.length - b.rel.length);
    return json(res, 200, { files: matches.slice(0, 50).map(({ rel, path: fullPath }) => ({ rel, path: fullPath })) });
  }
  if (action === 'chat' && req.method === 'GET') {
    if (!transcriptHub.hasAdapter(s.agent)) {
      return json(res, 200, { supported: false, items: [], hasMore: false, rev: 0, meta: {}, interaction: s.rt?.interaction || null, voice: s.rt?.voice || null, outbox: outbox.list(s.id) });
    }
    await transcriptHub.refresh(s);
    const beforeRaw = url.searchParams.get('before');
    const before = beforeRaw !== null && /^\d+(\.\d+)?$/.test(beforeRaw) ? Number(beforeRaw) : null;
    const limit = boundedNumber(url.searchParams.get('limit'), 1, 400, 80);
    const q = url.searchParams.get('q') || '';
    const pg = transcriptHub.page(s, { before, limit, q });
    return json(res, 200, { supported: true, ...pg, interaction: s.rt?.interaction || null, voice: s.rt?.voice || null, outbox: outbox.list(s.id) });
  }
  if (action.startsWith('chat/item/') && req.method === 'GET') {
    const itemId = decodeURIComponent(action.slice('chat/item/'.length));
    if (!itemId) throw new ApiError(400, 'Item-ID fehlt.');
    const item = await transcriptHub.full(s, itemId);
    if (!item) throw new ApiError(404, 'Eintrag nicht gefunden.');
    return json(res, 200, item);
  }
  if (action.startsWith('chat/blob/') && req.method === 'GET') {
    const sha1 = action.slice('chat/blob/'.length);
    if (!/^[a-f0-9]{40}$/.test(sha1)) throw new ApiError(400, 'Ungültige Blob-ID.');
    const info = transcriptHub.blobPath(sha1);
    if (!info) throw new ApiError(404, 'Bild nicht gefunden.');
    const etag = `"${sha1}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=31536000, immutable' });
      return res.end();
    }
    res.setHeader('Content-Type', info.mime);
    res.setHeader('Content-Length', info.bytes);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    return fs.createReadStream(info.filePath).pipe(res);
  }
  if (action === 'transcript') {
    if (url.searchParams.has('before') && s.nativeId) {
      if (transcriptHub.hasAdapter(s.agent)) {
        return json(res, 200, await transcriptHub.toLegacyTranscript(s, {
          before: boundedNumber(url.searchParams.get('before'), 0, 1000000000, 0),
          limit: 300
        }));
      }
      return json(res, 200, await history({ action: 'messages', agent: s.agent, id: s.nativeId, before: boundedNumber(url.searchParams.get('before'), 0, 1000000, 0), limit: 300 }));
    }
    return json(res, 200, await transcript(s));
  }
  if (action === 'terminal-log') {
    const lp = path.join(STATE, s.id + '.terminal');
    if (!fs.existsSync(lp) && !fs.existsSync(lp + '.1')) {
      throw new ApiError(404, 'Für übernommene Sitzungen ist nur der tmux-Verlauf verfügbar.');
    }
    res.setHeader('Content-Disposition', `attachment; filename="terminal-${s.id}.ansi"`);
    const ok = await streamTermLog(lp, res);
    if (!ok) throw new ApiError(404, 'Für übernommene Sitzungen ist nur der tmux-Verlauf verfügbar.');
    return;
  }
  if (action === 'snapshot') {
    const d = await infoAsync(s, 0);
    return json(res, 200, { text: d[2] ? await tmuxAsync(s, ['capture-pane', '-p', '-t', s.target || (s.tmux + ':0.0'), '-S', '-5000']) : '' });
  }
  if (action === 'export') {
    const type = url.searchParams.get('format') || 'md';
    if (transcriptHub.hasAdapter(s.agent)) {
      await transcriptHub.attach(s);
      const fullData = transcriptHub.allItems(s);
      let data;
      if (type === 'json') {
        data = JSON.stringify({ session: publicSession(s), meta: fullData.meta, items: fullData.items }, null, 2);
      } else {
        const blocks = [`# ${s.title}`];
        for (const it of fullData.items) {
          if (it.kind === 'turn-end') continue;
          if (it.kind === 'user') {
            blocks.push(`## User\n\n${it.text || ''}`);
          } else if (it.kind === 'assistant') {
            blocks.push(`## ${AGENTS[s.agent]?.name || s.agent}\n\n${it.text || ''}`);
          } else if (it.kind === 'thinking') {
            blocks.push(`### Thinking\n\n${it.text || '_Denkprozess (verborgen)_'}`);
          } else if (it.kind === 'tool' && it.tool) {
            const tl = [`### Tool: ${it.tool.name} — ${it.tool.title} [${it.tool.status}]`];
            if (it.tool.subtitle) tl.push(it.tool.subtitle);
            if (Array.isArray(it.tool.diff) && it.tool.diff.length) {
              const diffTxt = it.tool.diff.map(h => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${(h.lines || []).join('\n')}`).join('\n');
              tl.push('```diff\n' + diffTxt + '\n```');
            } else if (it.tool.preview) {
              tl.push('```\n' + it.tool.preview + '\n```');
            }
            blocks.push(tl.join('\n\n'));
          } else if (it.kind === 'media' && Array.isArray(it.media) && it.media.length) {
            const imgs = it.media.map(m => `- ${m.path ? path.basename(m.path) : 'Bild'}${m.path ? ` (${m.path})` : ''}`).join('\n');
            blocks.push(`### ${serverT(activeLang(), 'media_new_in_step')}\n\n${imgs}`);
          } else if (it.kind === 'system' && it.text) {
            blocks.push(`_${it.text}_`);
          }
        }
        data = blocks.join('\n\n');
      }
      res.setHeader('Content-Type', type === 'json' ? 'application/json' : 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="agent-deck-local-${s.id}.${type === 'json' ? 'json' : 'md'}"`);
      return res.end(data);
    }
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
  if (action === 'browser-shot' && req.method === 'POST') {
    const b = await body(req, 16 * 1024);
    let shot;
    try {
      shot = await nativeBrowser.forward('POST', '/screenshot', { format: 'jpeg', fullPage: !!(b.fullPage ?? b.full) }, 20000);
    } catch {
      throw new ApiError(503, serverT(activeLang(), 'browser_offline'));
    }
    const rawB64 = typeof shot?.data === 'string' ? shot.data.replace(/^data:[^;]+;base64,/i, '').trim() : '';
    const buf = rawB64 ? Buffer.from(rawB64, 'base64') : Buffer.alloc(0);
    if (!buf.length || buf.length > 12 * 1024 * 1024) {
      throw new ApiError(502, serverT(activeLang(), 'browser_offline'));
    }
    const folder = path.join(STATE, 'uploads', s.id);
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const name = `browser-${stamp}-${crypto.randomBytes(2).toString('hex')}.jpg`;
    const dest = path.join(folder, name);
    await fsp.writeFile(dest, buf, { mode: 0o600 });
    const fileObj = { name, path: dest, mime: 'image/jpeg', size: buf.length };
    const ref = await blobStore.putFile(dest, {
      itemTimeMs: Date.now(),
      origin: 'upload',
      allowFileFn: p => filePath(s, p)
    }).catch(() => null);
    if (ref) {
      fileObj.blob = ref.blob;
      if (ref.w) fileObj.w = ref.w;
      if (ref.h) fileObj.h = ref.h;
    }
    append(s, { type: 'upload', files: [fileObj] });
    s.rt ||= {};
    s.rt.artifactsCache = null;
    broadcastAll({ type: 'artifacts:changed', id: s.id });
    return json(res, 201, fileObj);
  }
  if (action === 'schedule' && req.method === 'GET') return json(res, 200, schedules.filter(x => x.session === s.id));
  if (action === 'schedule' && req.method === 'POST') {
    const b = await body(req);
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 50000) throw new ApiError(400, 'Nachricht fehlt oder ist zu lang.');
    if (!Number.isFinite(b.due) || b.due < Date.now() + 10000) throw new ApiError(400, 'Zeitpunkt muss mindestens 10 Sekunden in der Zukunft liegen.');
    const task = newTask({ id: crypto.randomUUID(), session: s.id, text: b.text, due: b.due, daily: b.daily });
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
  if (action === 'git') return json(res, 200, await gitChanges(s.cwd));
  if (action === 'presets' && req.method === 'GET') return json(res, 200, await projectPresets(s.cwd));
  if (action === 'presets' && req.method === 'POST') {
    const b = await body(req);
    return json(res, 200, { written: await applyPresets(s.cwd, Array.isArray(b.ids) ? b.ids.map(String) : []) });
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
  ws._view = 'terminal';
  ws._drawer = false;
  ws._termDirty = false;
  ws._awaitingSnapshot = false;
  ws._hasTermSnapshot = false;
  ws._lastSoftSnapAt = 0;
  ws._lastSnapHash = '';
  ws._chatSubs = new Set();
  let selected = null, authenticated = false, alive = true;

  async function syncClientTerminal(s, { cols, rows, forceFull = false } = {}) {
    if (!s || ws.readyState !== 1 || !s.clients?.has(ws) || !wantsTerminal(ws)) return;
    cancelBridgeIdle(s);
    const resized = (cols && rows) ? resizeTerminal(s, { cols, rows }) : false;
    const neededConnect = !s.bridge;
    const needsSnapshot = forceFull || resized || neededConnect || ws._termDirty || !ws._hasTermSnapshot;
    if (!needsSnapshot) return;
    ws._awaitingSnapshot = true;
    let seqBefore = s.outputSeq || 0;
    try {
      await connect(s);
      if (s.bridge?.ready && (neededConnect || !s.bridge.pty)) {
        await s.bridge.ready;
      }
      if (resized || neededConnect) {
        await new Promise(r => setTimeout(r, 65));
      }
      if (ws.readyState !== 1 || !s.clients?.has(ws) || !wantsTerminal(ws)) return;
      seqBefore = s.outputSeq || 0;
      ws._termDirty = false;
      ws._hasTermSnapshot = true;
      await sendSnapshot(s, ws, { soft: false });
      checkMode(s, ws);
      if (neededConnect || resized) redrawTerminal(s);
    } finally {
      ws._awaitingSnapshot = false;
    }
    if ((s.outputSeq || 0) !== seqBefore && wantsTerminal(ws)) {
      scheduleScrollSync(s, true);
    }
  }
  const timeout = setTimeout(() => { if (!authenticated) ws.close(1008, 'Anmeldung erforderlich'); }, 5000);
  ws.on('pong', () => { alive = true; });
  ws.isAlive = () => alive;
  ws.pingCheck = () => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch {} };
  ws.on('message', async raw => {
    try {
      const msg = JSON.parse(raw);
      if (!authenticated) {
        if (msg.type !== 'auth' || !authOK('Bearer ' + msg.token, TOKEN)) {
          ws.close(1008, 'Ungültiger Schlüssel');
          return;
        }
        authenticated = true;
        ws._authed = true;
        if (ALLOWED_VIEWS.has(msg.view)) ws._view = msg.view;
        if (typeof msg.drawer === 'boolean') ws._drawer = msg.drawer;
        if (typeof msg.visible === 'boolean' || typeof msg.clientId === 'string') {
          updateWsPresence(ws, {
            clientId: msg.clientId,
            visible: typeof msg.visible === 'boolean' ? msg.visible : false,
            sessionId: msg.visible ? (msg.sessionId || null) : null
          });
        }
        clearTimeout(timeout);
        wsSend(ws, { type: 'ready', assetVersion: ASSET_VERSION });
        const now = Date.now();
        const statusList = [...sessions.values()].filter(x => !x.archived).map(x => {
          const live = computeSessionLive(x, now);
          return { id: x.id, state: x.state, liveState: live.state, liveStatus: live.status, liveDetail: live.detail, liveSince: live.since };
        });
        if (statusList.length) wsSend(ws, { type: 'status', sessions: statusList });
        return;
      }
      if (selected && !sessions.has(selected.id)) selected = null;
      if (typeof msg.type === 'string' && msg.type.startsWith('dict:')) {
        dictation.handle(ws, msg);
        return;
      }
      if (typeof msg.type === 'string' && msg.type.startsWith('talk:')) { talk.handle(ws, msg); return; }
      if (msg.type === 'view') {
        if (ALLOWED_VIEWS.has(msg.view)) ws._view = msg.view;
        if (typeof msg.drawer === 'boolean') ws._drawer = msg.drawer;
        if (selected) {
          if (wantsTerminal(ws)) {
            await syncClientTerminal(selected, { cols: msg.cols, rows: msg.rows });
          } else {
            ws._termDirty = true;
            ws._awaitingSnapshot = false;
            if (!anyClientWantsTerminal(selected)) {
              clearScrollSync(selected);
              scheduleBridgeIdle(selected);
            }
          }
        }
      } else if (msg.type === 'subscribe') {
        if (selected && selected.id !== msg.id) {
          selected.clients.delete(ws);
          scheduleBridgeIdle(selected);
        }
        if (ALLOWED_VIEWS.has(msg.view)) ws._view = msg.view;
        if (typeof msg.drawer === 'boolean') ws._drawer = msg.drawer;
        selected = session(msg.id);
        selected.clients.add(ws);
        if (wantsTerminal(ws)) {
          await syncClientTerminal(selected, { cols: msg.cols, rows: msg.rows, forceFull: true });
        } else {
          ws._termDirty = true;
          ws._hasTermSnapshot = false;
          ws._awaitingSnapshot = false;
          if (!anyClientWantsTerminal(selected)) scheduleBridgeIdle(selected);
        }
        wsSend(ws, { type: 'session', session: publicSession(selected) });
      } else if (msg.type === 'input' && selected) {
        input(selected, msg.data);
      } else if (msg.type === 'key' && selected) {
        key(selected, msg.key);
      } else if (msg.type === 'resize' && selected && selected.socket !== 'default') {
        if (resizeTerminal(selected, msg)) redrawTerminal(selected);
      } else if (msg.type === 'resync' && selected) {
        if (wantsTerminal(ws)) {
          if (msg.full) {
            await syncClientTerminal(selected, { cols: msg.cols, rows: msg.rows, forceFull: true });
          } else {
            sendSnapshot(selected, ws, { soft: true }).catch(() => {});
            checkMode(selected, ws);
          }
        }
      } else if (msg.type === 'presence') {
        updateWsPresence(ws, {
          clientId: msg.clientId,
          visible: !!msg.visible,
          sessionId: msg.visible ? (msg.sessionId || null) : null
        });
      } else if (msg.type === 'chat:subscribe' || msg.type === 'chat:resync') {
        const target = session(msg.id);
        if (!ws._chatSubs.has(target.id)) {
          ws._chatSubs.add(target.id);
          await transcriptHub.subscribe(target);
        }
        await transcriptHub.refresh(target);
        if (target.state === 'running' && target.agent !== 'shell') {
          await refreshLiveBeforePrompt(target);
        }
        const since = msg.since !== undefined && msg.since !== null ? Number(msg.since) : null;
        const limit = boundedNumber(msg.limit, 1, 400, 80);
        const pg = transcriptHub.page(target, { since, limit });
        wsSend(ws, {
          type: 'chat:init',
          id: target.id,
          supported: transcriptHub.hasAdapter(target.agent),
          rev: pg.rev,
          items: pg.items,
          hasMore: pg.hasMore,
          meta: pg.meta,
          interaction: target.rt?.interaction || null,
          voice: target.rt?.voice || null,
          outbox: outbox.list(target.id),
          link: target.agent === 'claude' ? claude.view(target) : null
        });
      } else if (msg.type === 'brain:subscribe' || msg.type === 'brain:unsubscribe') {
        brainSubscribe(ws, msg.type === 'brain:subscribe');
      } else if (msg.type === 'chat:unsubscribe') {
        if (msg.id && ws._chatSubs.delete(msg.id)) {
          transcriptHub.unsubscribe(msg.id);
        }
      } else if (msg.type === 'perf' && perf.enabled) {
        perf.recordClient(msg);
      }
    } catch (e) {
      wsSend(ws, { type: 'error', error: e.status ? e.message : 'Verbindung konnte nicht verarbeitet werden.' });
    }
  });
  ws.on('close', () => {
    clearTimeout(timeout);
    dictation.clientGone(ws);
    talk.gone(ws);
    brainSubscribe(ws, false);
    if (ws._visible && ws._viewedSessionId) {
      const viewed = sessions.get(ws._viewedSessionId);
      if (viewed) viewed.lastViewedAt = Date.now();
    }
    if (ws._chatSubs?.size) {
      for (const sid of ws._chatSubs) transcriptHub.unsubscribe(sid);
      ws._chatSubs.clear();
    }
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
  for (const s of sessions.values()) {
    try {
      await rotateTermLog(path.join(STATE, s.id + '.terminal'), TERMLOG_MAX_BYTES);
    } catch {}
  }
}, 5 * 60 * 1000).unref();

let schedulesRunning = false;
async function runSchedules() {
  if (schedulesRunning || shuttingDown) return;
  schedulesRunning = true;
  try {
    const changed = await runDue([...schedules], {
      deliver: async task => {
        const s = sessions.get(task.session);
        if (!s || (await infoAsync(s, 0))[0] === '1') throw new Error('Sitzung beendet');
        // Über die Warteschlange: Sie wartet, bis der Agent fertig ist und keine Frage offen steht.
        outbox.enqueue(s.id, { clientMsgId: 'schedule-' + task.id + '-' + Date.now().toString(36), text: task.text, state: 'queued' });
        append(s, { type: 'prompt', text: task.text, scheduled: true });
        s.updated = Date.now();
        scheduleFastSample(200);
      }
    });
    if (changed) saveSchedules();
  } finally {
    schedulesRunning = false;
  }
}
setInterval(() => { runSchedules().catch(() => {}); }, 15000).unref();

pruneDeadOrphanSessionsAsync().catch(() => {});
await claude.listen();
await local.listenSocket().catch(e => console.error('[local]', e.message));
setTimeout(() => dictation.cleanStale(), 4000).unref();
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Agent Deck Local ${VERSION} ready on http://127.0.0.1:${PORT} (preview :${PREVIEW_PORT})`);
  if (process.env.DECK_NO_BRAIN !== '1') brainSoon(20000);
  if (!NO_USAGE && (!usageCache.updatedAt || Date.now() - usageCache.updatedAt >= USAGE_TTL_MS)) {
    setTimeout(() => refreshUsage({ force: false }).catch(() => {}), 2500).unref();
  }
});

process.on('uncaughtException', err => { console.error('[uncaughtException]', err?.stack || err); });
process.on('unhandledRejection', err => { console.error('[unhandledRejection]', err?.stack || err); });
process.on('SIGTERM', () => {
  shuttingDown = true;
  if (fastSampleTimer) { clearTimeout(fastSampleTimer); fastSampleTimer = null; }
  if (sessionsChangedTimer) { clearTimeout(sessionsChangedTimer); sessionsChangedTimer = null; }
  if (usageDeferTimer) { clearTimeout(usageDeferTimer); usageDeferTimer = null; }
  perf.stop();
  try { outbox.stop(); } catch {}
  try { transcriptHub.stop(); } catch {}
  try { claude.close(); } catch {}
  try { brain.close(); } catch {}
  try { talk.close(); local.close(); } catch {}
  save();
  try { nativeBrowser.shutdownSync(); } catch {}
  dictation.shutdown().catch(() => {});
  for (const s of sessions.values()) {
    try { s.bridge?.kill(); } catch {}
  }
  server.close();
  previewServer.close();
  setTimeout(() => process.exit(0), 250).unref();
});
