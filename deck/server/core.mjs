import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFile,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export const HOME = os.homedir();
export const PREFIX = process.env.PREFIX || '/data/data/app.agdeck/files/usr';
export const TMP_ROOT = process.env.TMPDIR || path.join(PREFIX, 'tmp');
export const TMUX_BIN = fs.existsSync(path.join(PREFIX, 'bin', 'tmux')) ? path.join(PREFIX, 'bin', 'tmux') : '/usr/bin/tmux';
export const TMUX_SOCKET = process.env.DECK_TMUX_SOCKET || 'agentendeck';
export const ENV_BIN = fs.existsSync(path.join(PREFIX, 'bin', 'env')) ? path.join(PREFIX, 'bin', 'env') : '/usr/bin/env';
const GROK_WRAPPER = fileURLToPath(new URL('./grok-wrapper.sh', import.meta.url));

function findBin(candidates) {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export const AGENTS = Object.freeze({
  antigravity: {
    name: 'Antigravity',
    alias: 'ag',
    short: 'AG',
    index: '01',
    executable: findBin([
      path.join(PREFIX, 'bin', 'agy'),
      path.join(HOME, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy'
    ]),
    color: '#3B82F6',
    tagline: 'Google Antigravity CLI',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/help','/model','/effort','/permissions','/plan','/context','/usage','/credits','/resume','/rewind','/fork','/diff','/mcp','/skills','/agents','/btw','/goal','/compact','/config']
  },
  claude: {
    name: 'Claude Code',
    alias: 'cc',
    short: 'CC',
    index: '02',
    executable: findBin([
      path.join(PREFIX, 'bin', 'claude'),
      path.join(HOME, '.local', 'bin', 'claude'),
      '/usr/local/bin/claude'
    ]),
    color: '#FB923C',
    tagline: 'Anthropic Claude Code',
    interrupt: 'escape',
    queue: 'native',
    commands: ['/help','/model','/effort','/permissions','/plan','/context','/cost','/usage','/compact','/resume','/rewind','/tasks','/agents','/mcp','/plugin','/skills','/diff','/review','/btw','/config']
  },
  codex: {
    name: 'Codex',
    alias: 'cx',
    short: 'CX',
    index: '03',
    executable: findBin([
      path.join(PREFIX, 'bin', 'codex'),
      path.join(HOME, '.local', 'bin', 'codex'),
      '/usr/local/bin/codex'
    ]),
    color: '#14B8A6',
    tagline: 'OpenAI Codex CLI',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/help','/model','/permissions','/plan','/status','/compact','/resume','/fork','/review','/diff','/mention','/mcp','/skills','/new','/rename']
  },
  grok: {
    name: 'Grok',
    alias: 'gk',
    short: 'GK',
    index: '04',
    executable: findBin([
      GROK_WRAPPER,
      path.join(HOME, '.grok', 'bin', 'grok'),
      path.join(PREFIX, 'bin', 'grok'),
      path.join(HOME, '.local', 'bin', 'grok')
    ]),
    color: '#F43F5E',
    tagline: 'xAI Grok Build TUI',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/new','/resume','/models','/plan','/context','/compact','/fork','/rewind','/always-approve','/memory','/skills','/mcps','/plugins','/goal','/workflow','/btw','/export','/doctor']
  },
  opencode: {
    name: 'OpenCode',
    alias: 'oc',
    short: 'OC',
    index: '05',
    executable: findBin([
      path.join(PREFIX, 'bin', 'opencode'),
      path.join(HOME, '.local', 'bin', 'opencode'),
      '/usr/local/bin/opencode'
    ]),
    color: '#A78BFA',
    tagline: 'OpenCode Coding Harness',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/help','/models','/connect','/agents','/sessions','/new','/compact','/undo','/redo','/diff','/init','/share','/themes']
  },
  hermes: {
    name: 'Hermes',
    alias: 'hm',
    short: 'HM',
    index: '06',
    executable: findBin([
      path.join(PREFIX, 'bin', 'hermes'),
      path.join(HOME, '.local', 'bin', 'hermes'),
      '/usr/local/bin/hermes'
    ]),
    color: '#F59E0B',
    tagline: 'Nous Research Hermes Agent',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/help','/model','/provider','/skills','/memory','/tools','/new','/resume','/compact','/status','/cron','/mcp','/doctor','/setup']
  },
  local: {
    name: 'Local',
    alias: 'lo',
    short: 'LO',
    index: '08',
    executable: process.execPath,
    color: '#38BDF8',
    tagline: 'Models on this phone',
    interrupt: 'escape',
    queue: 'deck',
    commands: ['/help','/model','/mode','/tools','/think','/clear']
  },
  shell: {
    name: 'Terminal',
    alias: 'sh',
    short: 'SH',
    index: '07',
    executable: path.join(PREFIX, 'bin', 'bash'),
    color: '#A3E635',
    tagline: 'Linux-Terminal (bash)',
    interrupt: 'ctrl-c',
    queue: 'deck',
    commands: []
  },
  ...(process.env.DECK_TEST_AGENTS === '1' ? {
    fake: {
      name: 'Fake Agent',
      alias: 'fk',
      short: 'FK',
      index: '99',
      executable: process.execPath,
      color: '#22D3EE',
      tagline: 'Deterministic Test Agent',
      interrupt: 'escape',
      queue: 'deck',
      commands: ['/help', '/model', '/clear']
    }
  } : {})
});

export function defaultRoots() {
  const candidates = [HOME, TMP_ROOT, '/storage/emulated/0', '/tmp'];
  const out = [];
  for (const c of candidates) {
    try {
      const r = fs.realpathSync(c);
      if (!out.includes(r)) out.push(r);
    } catch {}
  }
  return out;
}

export function cleanPath() {
  const parts = [
    process.env.DECK_PATH_FIRST,                 // nur für Tests: z. B. ein nachgebauter Rekorder
    path.join(HOME, '.grok', 'bin'),
    path.join(HOME, '.local', 'bin'),
    path.join(PREFIX, 'bin'),
    ...(process.env.PATH || '').split(':')
  ].filter(Boolean);
  return [...new Set(parts)].join(':');
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function authOK(header, token) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function boundedNumber(n, min, max, fallback) {
  if (n === null || n === undefined || n === '') return fallback;
  n = Number(n);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}

export function decodeControlOutput(bytes) {
  const output = [];
  for (let i = 0; i < bytes.length; i++) {
    if (
      bytes[i] === 92 &&
      i + 3 < bytes.length &&
      bytes[i + 1] >= 48 && bytes[i + 1] <= 55 &&
      bytes[i + 2] >= 48 && bytes[i + 2] <= 55 &&
      bytes[i + 3] >= 48 && bytes[i + 3] <= 55
    ) {
      output.push((bytes[i + 1] - 48) * 64 + (bytes[i + 2] - 48) * 8 + (bytes[i + 3] - 48));
      i += 3;
    } else {
      output.push(bytes[i]);
    }
  }
  return Buffer.from(output);
}

export function agentArgs(agent, opts = {}) {
  if (!Object.hasOwn(AGENTS, agent)) {
    throw new ApiError(400, 'Nur Antigravity, Claude Code, Codex, Grok, OpenCode, Hermes, Local und Terminal sind erlaubt.');
  }
  const args = [];
  const model = String(opts.model || '').trim();
  if (model && (!/^[a-zA-Z0-9_./:@+\-]{1,180}$/.test(model) || model.startsWith('-'))) {
    throw new ApiError(400, 'Ungültiges Modell.');
  }
  const mode = opts.mode || 'local';
  if (!['local', 'server', 'manual', 'plan', 'edit', 'auto', 'guarded'].includes(mode)) {
    throw new ApiError(400, 'Unbekannter Berechtigungsmodus.');
  }
  // „guarded“: Claudes Auto-Modus, in dem ein zweites Modell riskante Schritte prüft. „auto“ heißt aus alter
  // Gewohnheit „ohne jede Prüfung“; andere Agenten kennen den geprüften Modus nicht und fragen dann nach.
  const effectiveMode = mode === 'server' ? 'local' : mode === 'guarded' && agent !== 'claude' ? 'manual' : mode;
  const effort = String(opts.effort || '').trim();
  if (effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    throw new ApiError(400, 'Ungültiger Effort.');
  }

  if (agent === 'shell') {
    return ['-l'];
  }
  if (agent === 'antigravity') {
    if (opts.nativeId) args.push('--conversation', opts.nativeId);
    if (effectiveMode === 'local' || effectiveMode === 'auto') args.push('--dangerously-skip-permissions');
    else if (effectiveMode === 'plan') args.push('--mode', 'plan');
    else if (effectiveMode === 'edit') args.push('--mode', 'accept-edits');
    if (effort) args.push('--effort', effort);
  } else if (agent === 'claude') {
    if (opts.nativeId) args.push('--resume', opts.nativeId);
    else if (opts.sessionId) args.push('--session-id', opts.sessionId);
    if (effectiveMode === 'local' || effectiveMode === 'auto') args.push('--dangerously-skip-permissions');
    else if (effectiveMode === 'manual') args.push('--permission-mode', 'manual');
    else if (effectiveMode === 'guarded') args.push('--permission-mode', 'auto');
    else args.push('--permission-mode', effectiveMode === 'edit' ? 'acceptEdits' : 'plan');
    if (effort) args.push('--effort', effort);
    if (opts.pluginDir) args.push('--plugin-dir', opts.pluginDir);
    if (opts.settingsFile) args.push('--settings', opts.settingsFile);
  } else if (agent === 'codex') {
    if (opts.nativeId) args.push('resume', opts.nativeId);
    if (effectiveMode === 'auto') args.push('--dangerously-bypass-approvals-and-sandbox');
    else if (effectiveMode === 'plan') args.push('-s', 'read-only');
    else if (effectiveMode === 'manual') args.push('-a', 'on-request');
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  } else if (agent === 'grok') {
    if (opts.nativeId) args.push('--resume', opts.nativeId);
    else if (opts.sessionId) args.push('--session-id', opts.sessionId);
    if (effectiveMode === 'local' || effectiveMode === 'auto') args.push('--always-approve');
    else if (effectiveMode === 'plan') args.push('--permission-mode', 'plan');
    else if (effectiveMode === 'edit') args.push('--permission-mode', 'acceptEdits');
    if (effort) args.push('--reasoning-effort', effort);
  } else if (agent === 'opencode') {
    if (opts.nativeId) args.push('-s', opts.nativeId);
    if (effectiveMode === 'local' || effectiveMode === 'auto') args.push('--auto');
  } else if (agent === 'hermes') {
    args.push('--tui');
    if (opts.nativeId) args.push('--resume', opts.nativeId);
    if (effectiveMode === 'local' || effectiveMode === 'auto') args.push('--yolo');
    if (effort) args.push('--reasoning', effort);
  } else if (agent === 'local') {
    // Kleine Modelle irren sich öfter. Ohne ausdrückliche Wahl fragt dieser Agent deshalb vor jeder Änderung.
    const script = fileURLToPath(new URL('./local/agent.mjs', import.meta.url));
    args.push(script, '--root', String(opts.localRoot || ''), '--session-id', String(opts.nativeId || opts.sessionId), '--mode', opts.mode ? effectiveMode : 'manual');
  } else if (agent === 'fake') {
    const script = fileURLToPath(new URL('../tests/tools/fake-agent.mjs', import.meta.url));
    args.push(script, '--session-id', String(opts.nativeId || opts.sessionId || 'fake-session'));
    if (effectiveMode) args.push('--mode', effectiveMode);
  }
  if (model) args.push('--model', model);
  return args;
}

const forbidden = /(^|\/)(\.ssh|\.aws|\.gnupg|\.codex|\.claude|\.grok|\.gemini|\.antigravity|\.config|\.local|\.cache|\.git)(\/|$)|(^|\/)\.agent-deck\/(local-token|secrets\.json|settings\.json|sessions\.json|schedules\.json|usage-cache\.json|env-[^/]+|brain\/(?!context\/).*|brain|local\/(?:key|ctl\.sock|chats(?:\/.*)?))$|(^|\/)(\.env(?:\..*)?|local-token|secrets\.json|api-keys\.json|secrets\.properties|keystore\.properties|keystore\.pass|auth\.json|credentials[^/]*|[^/]*\.(?:pem|key|keystore|jks))($|\/)/i;

export function safePath(input, roots = defaultRoots(), { allowMissing = false } = {}) {
  if (typeof input !== 'string' || input.includes('\0') || !path.isAbsolute(input)) {
    throw new ApiError(400, 'Absoluter Dateipfad erforderlich.');
  }
  let resolved;
  try {
    resolved = fs.realpathSync(input);
  } catch (e) {
    if (!allowMissing || e.code !== 'ENOENT') throw new ApiError(404, 'Datei nicht gefunden.');
    resolved = path.join(fs.realpathSync(path.dirname(input)), path.basename(input));
  }
  if (!roots.some(r => resolved === r || resolved.startsWith(r + '/')) || forbidden.test(resolved)) {
    throw new ApiError(403, 'Dieser Pfad ist nicht für den Dateibrowser freigegeben.');
  }
  return resolved;
}

export const PUBLIC_SESSION_KEYS = Object.freeze([
  'id', 'agent', 'cwd', 'title', 'titleCustom', 'created', 'updated', 'tmux', 'target', 'socket',
  'state', 'pinned', 'archived', 'cols', 'rows', 'mode', 'nativeId', 'baselineIds',
  'worktree', 'worktreeError', 'imported', 'liveState', 'liveStatus', 'liveDetail', 'liveSince'
]);

export function publicSession(s) {
  if (!s || typeof s !== 'object') return {};
  const data = {};
  for (const k of PUBLIC_SESSION_KEYS) {
    if (s[k] !== undefined) data[k] = s[k];
  }
  return data;
}

export function formatHexChunks(buf, chunkSize = 256) {
  const chunks = [];
  for (let off = 0; off < buf.length; off += chunkSize) {
    const end = Math.min(buf.length, off + chunkSize);
    const hex = new Array(end - off);
    for (let i = off; i < end; i++) hex[i - off] = buf[i].toString(16).padStart(2, '0');
    chunks.push(hex.join(' '));
  }
  return chunks;
}

export function safeTmuxTarget(s) {
  const target = s.target || (s.tmux + ':0.0');
  return /^[A-Za-z0-9_.:%-]+$/.test(target) ? target : null;
}

export function collectDescendants(rootPid, rows) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 1) return [];
  const childrenByParent = new Map();
  for (const row of rows || []) {
    const pid = Number(row.pid);
    const ppid = Number(row.ppid);
    if (!Number.isInteger(pid) || pid <= 1 || !Number.isInteger(ppid)) continue;
    let list = childrenByParent.get(ppid);
    if (!list) {
      list = [];
      childrenByParent.set(ppid, list);
    }
    list.push(pid);
  }
  const visited = new Set([root]);
  const order = [];
  const dfs = pid => {
    for (const child of childrenByParent.get(pid) || []) {
      if (visited.has(child)) continue;
      visited.add(child);
      dfs(child);
    }
    order.push(pid);
  };
  dfs(root);
  return order;
}

const MODE_SEQ_RE = /\x1b\[\?(?:47|104[79]|9|100[0236]|101[56])[hl]/;

export function hasModeSequence(chunk) {
  return typeof chunk === 'string' && chunk.includes('\x1b[?') && MODE_SEQ_RE.test(chunk);
}

// Strips ANSI CSI/OSC/DCS/control sequences to check whether PTY output contains visible text.
// Prevents idle mode heartbeats (e.g. Antigravity CLI emitting \x1b[?2004h\x1b[>4;2m every ~2s)
// from keeping session liveState stuck on "working".
const VISIBLE_STRIP_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x1f\x7f]/g;
export function hasVisibleOutput(chunk) {
  if (typeof chunk !== 'string' || !chunk) return false;
  return chunk.replace(VISIBLE_STRIP_RE, '').trim().length > 0;
}

// Detects tmux attach sequences that repaint/shift viewport rows in-place (CSI H cursor jumps,
// CSI 2J/3J clears, partial DECSTBM scroll regions, DL/IL) which can desync xterm.js scrollback.
const SCROLL_DESYNC_RE = /\x1b\[(?:[23]J|\d*;\d*H|H|\d*[ML])/;
const DECSTBM_RE = /\x1b\[(\d+)(?:;(\d*))?r/g;
export function hasScrollDesync(chunk, rows = 0) {
  if (typeof chunk !== 'string' || !chunk || !chunk.includes('\x1b[')) return false;
  if (SCROLL_DESYNC_RE.test(chunk)) return true;
  if (chunk.includes('r')) {
    DECSTBM_RE.lastIndex = 0;
    let m;
    while ((m = DECSTBM_RE.exec(chunk))) {
      const top = Number(m[1] || 1);
      const bottom = m[2] ? Number(m[2]) : rows;
      if (top > 1 || (rows > 0 && bottom > 0 && bottom < rows)) return true;
    }
  }
  return false;
}

let procHook = null;
export function setProcHook(fn) {
  procHook = typeof fn === 'function' ? fn : null;
}

export function run(cmd, args, opts = {}) {
  procHook?.(cmd, args);
  return execFileSync(cmd, args, {
    timeout: 12000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts
  });
}

export function runAsync(cmd, args, opts = {}) {
  procHook?.(cmd, args);
  return new Promise((resolve, reject) =>
    execFile(cmd, args, {
      timeout: 12000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      ...opts
    }, (e, out) => (e ? reject(e) : resolve(out)))
  );
}

// termux-exec über LD_PRELOAD, ohne glibc-Programme (Claude Code, Antigravity) abstürzen zu lassen:
// Androids Linker nimmt "$PLATFORM" wörtlich (→ termux-exec), glibc setzt "aarch64" ein
// (→ glibc-libc.so.6, ohnehin geladen). Ob das auf diesem Gerät so ist, prüft libexec/agdeck/preload.sh
// (nach jedem Gerätestart und jedem termux-exec-/glibc-Update) – sonst null = altes Verhalten.
let safePreloadCache;
export function safeLdPreload() {
  if (safePreloadCache === undefined) {
    try {
      safePreloadCache = execFileSync(path.join(PREFIX, 'bin', 'sh'),
        ['-c', '. "$1" && agdeck_safe_preload', 'sh', path.join(PREFIX, 'libexec', 'agdeck', 'preload.sh')],
        { encoding: 'utf8', timeout: 15000 }).trim() || null;
    } catch { safePreloadCache = null; }
  }
  return safePreloadCache;
}

export function sanitizedEnv() {
  const env = { ...process.env, HOME, PATH: cleanPath(), TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  const preload = safeLdPreload();
  if (preload && (!env.LD_PRELOAD || /\/libtermux-exec[^/]*\.so$/.test(env.LD_PRELOAD))) env.LD_PRELOAD = preload;
  else if (!preload && env.LD_PRELOAD && env.LD_PRELOAD.includes('/agdeck-preload/')) {
    env.LD_PRELOAD = path.join(PREFIX, 'lib', 'libtermux-exec-ld-preload.so');
  }
  delete env.DECK_TOKEN;
  delete env.BRIDGE_TOKEN;
  delete env.OPENROUTER_API_KEY;
  delete env.STT_API_KEY;
  delete env.TMUX;
  delete env.TMUX_PANE;
  delete env.CLAUDECODE;
  return env;
}

const TMUX_CONF_PATH = new URL('./tmux.conf', import.meta.url).pathname;

export const tmuxSocketArgs = (s, { withConfig = true } = {}) => s?.socket === 'default'
  ? []
  : withConfig ? ['-L', TMUX_SOCKET, '-f', TMUX_CONF_PATH] : ['-L', TMUX_SOCKET];

export function tmux(s, args) {
  return run(TMUX_BIN, [...tmuxSocketArgs(s), ...args], { env: sanitizedEnv() });
}

export function tmuxAsync(s, args) {
  const fullArgs = [...tmuxSocketArgs(s), ...args];
  procHook?.(TMUX_BIN, fullArgs);
  return new Promise((resolve, reject) =>
    execFile(TMUX_BIN, fullArgs, {
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      env: sanitizedEnv()
    }, (e, out) => (e ? reject(e) : resolve(out)))
  );
}

// Normalizes a captured terminal screen before change hashing so volatile idle UI elements
// (e.g. /usage "Refreshes in 4h 56m" countdowns, rotating tips, clocks, voice recording timers)
// never look like active agent work.
export function normalizeScreenForChange(text) {
  const lines = String(text || '')
    .split('\n')
    .map(l => l.replace(/\s+$/, ''))
    .map(l => {
      const trimmed = l.trim();
      if (!trimmed) return '';
      if (/^(?:[└⎿●•✦]\s*)?Tip(?:[:\s]|$)/i.test(trimmed)) return '';
      if (/^(?:[●○•]\s*)?Recording\s+\d{1,2}:\d{2}\b/i.test(trimmed)) return '[recording]';
      if (/\b(?:Refreshes|Resets)\s+in\b/i.test(trimmed)) {
        return l.replace(/(\b(?:Refreshes|Resets)\s+in\s+)(?:\d+\s*[wdhms]\s*)+/gi, '$1#');
      }
      if (/^Total\s+duration\s*\(wall\):/i.test(trimmed)) {
        return 'Total duration (wall): #';
      }
      return l.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '##:##');
    });
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
}

// Reads a visible terminal screen for the live status engine & home-screen widget.
const frame = /^[\s│┃╹╻╰╭╮╯─━▀▄█▌▐░▒▓]+|[\s│┃╹╻╰╭╮╯─━▀▄█▌▐░▒▓]+$/g;
const hints = /^(☤|\?|←|⏵⏵|shift\+tab|ctrl\+|esc |tab |enter |↑|⎿\s+Tip:|Tip:|✦ Tip:|Keyboard:)/i;
const NON_WORK_SPINNER_RE = /^(?:[*✻✶✳✢✽·●•◦⏺⠁-⣿◐◓◑◒]\s*)?(?:signing in|logging in|authenticat(?:ing|ion)|summoning\b|checking for updates|loading (?:usage|models?|quota|history|sessions?|settings?|config|skills?|mcps?|plugins?)|refreshing (?:usage|quota|models?)|fetching (?:usage|quota|models?)|recording\s+\d)/i;
const DIALOG_OVERLAY_RE = /(?:↑\/↓|←\/→|\bpgup\/pgdown\b|\besc\s+(?:close|go back|to close|to discard)\b|\benter\s+(?:select|to select|to insert|to confirm)\b|\bkeyboard:\s*↑|\bswitch model\b|\bmodels\s*&\s*quota\b|\bweekly\s+limit\s+remaining\b|\bfive\s+hour\s+limit\s+remaining\b|\bsettings\s+status\s+config\s+usage\b|(?:^|\n)[●○•]\s*recording\s+\d{1,2}:\d{2}\b)/im;
const DIALOG_CANCEL_LINE_RE = /(?:↑\/↓|←\/→|\benter\b|\bselect\b|\bnavigate\b|\bswitch\b|\bdiscard\b|\bgo back\b|\bclose\b|\bscroll\b|\bconfirm\b|\btab\s+to\b)/i;
const STATUS_META_RE = /(?:\d+\s*[hms]\b|\besc\b|\bctrl\+c\b|\binterrupt\b|\bcancel\b|\btokens?\b|\bthought\b)/i;

export function readScreen(text) {
  const lines = String(text || '')
    .split('\n')
    .map(l => l.replace(frame, '').replace(/\s+/g, ' ').trim())
    .filter(l => l && !/^[-_=~.·•*\s]+$/.test(l));
  let prompt = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
    if (/^[❯›>]( |$)|^Ask anything|^Ask Grok|^Message /i.test(lines[i])) {
      prompt = i;
      break;
    }
  }
  const body = prompt >= 0 ? lines.slice(0, prompt) : lines;
  const tailLines = lines.slice(-16);
  const tail = tailLines.join('\n');
  const nearBottomLines = lines.slice(-8);
  const belowPromptLines = prompt >= 0 ? lines.slice(prompt + 1) : lines.slice(-3);
  const belowPrompt = belowPromptLines.join('\n');

  const uiOverlay = DIALOG_OVERLAY_RE.test(tail);
  const isIdleChatPrompt = prompt >= 0 &&
    /(?:\?\s+for\s+shortcuts|shift\+tab\s+to\s+cycle)/i.test(belowPrompt) &&
    !/^[❯›>]\s*(?:\d+\.\s*)?(?:yes|no|allow|approve|always|once)\b/i.test(lines[prompt]);

  const input = !isIdleChatPrompt && (
    /Do you want to (proceed|make this edit|create|allow)|Would you like to (run|proceed|make)|Allow (this|command|once)|Approve (this|command)|Yes, I trust this folder|Press enter to confirm|Allow tool/i.test(tail) ||
    tailLines.some(l => /(?:\[y\/n\]|\(y\/n\))\s*:?\s*$/i.test(l))
  );

  const spinnerBusy = body.slice(-4).some(l =>
    !NON_WORK_SPINNER_RE.test(l) && (
      /^[⠁-⣿◐◓◑◒]\s+\S/.test(l) ||
      /^(?:[*✻✶✳✢✽·●•◦⏺⠁-⣿◐◓◑◒]\s*)?(?:Streaming|Generating|Thinking|Reasoning|Working|Running)(?:…|\.\.\.)\s*$/i.test(l)
    )
  );

  const hasInterruptHint = nearBottomLines.some(l =>
    /esc to interr|esc interrupt|ctrl\+c to (cancel|interrupt|stop)/i.test(l) &&
    !DIALOG_CANCEL_LINE_RE.test(l)
  );
  const hasEscCancelWork = !uiOverlay && belowPromptLines.some(l =>
    /^esc to cancel\b/i.test(l) && !DIALOG_CANCEL_LINE_RE.test(l)
  );
  const hasStreamingBelow = !uiOverlay && /^(?:streaming|generating)\b/im.test(belowPrompt);

  let status = '', at = -1;
  for (let i = body.length - 1; i >= Math.max(0, body.length - 6) && !status; i--) {
    if (NON_WORK_SPINNER_RE.test(body[i])) continue;
    const m = body[i].match(/^(?:[*✻✶✳✢✽·●•◦⏺⠁-⣿◐◓◑◒]\s*)?([A-Za-zÄÖÜäöüß][\wÄÖÜäöüß-]{2,30}(?:…|\.\.\.)|Working|Thinking|Reasoning|Running)\s*\(([^)]*)\)/);
    if (m && STATUS_META_RE.test(m[2])) {
      status = (m[1] + ' ' + (m[2].match(/\d+h\s*\d+m|\d+m\s*\d+s|\d+s/)?.[0] || '')).trim();
      at = i;
    }
  }
  if (!status) {
    for (let i = body.length - 1; i >= Math.max(0, body.length - 4); i--) {
      if (NON_WORK_SPINNER_RE.test(body[i])) continue;
      const m = body[i].match(/^[⠁-⣿◐◓◑◒]\s+(.+)$/);
      if (m) {
        status = m[1].trim();
        at = i;
        break;
      }
    }
  }
  const busy = hasInterruptHint || hasEscCancelWork || hasStreamingBelow || spinnerBusy || !!status;
  let detail = '';
  for (let i = (at >= 0 ? at : body.length) - 1; i >= 0 && !detail; i--) {
    const l = body[i];
    if (/^[●•⏺✦⚡⏳⏩▶◆]\s*\S/.test(l) && !hints.test(l) && !NON_WORK_SPINNER_RE.test(l)) {
      detail = l.replace(/^[●•⏺✦⚡⏳⏩▶◆]\s*/, '');
    }
  }
  if (!detail) {
    for (let i = (at >= 0 ? at : body.length) - 1; i >= 0 && !detail; i--) {
      const l = body[i];
      if (
        !hints.test(l) &&
        !DIALOG_CANCEL_LINE_RE.test(l) &&
        !/^[⎿└├(]|^\/[\w-]+ |^[~/][^ ]*$|^>_ |update available|^To get started|^Welcome to|ctrl\+|esc to|to run in background|^auto\s*·/i.test(l) &&
        /[A-Za-zÄÖÜäöü]{3}/.test(l)
      ) {
        detail = l;
      }
    }
  }
  const cut = v => (v.length > 110 ? v.slice(0, 109) + '…' : v);
  return { input, busy, uiOverlay, status: cut(status), detail: cut(detail) };
}

export const mime = p => ({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive'
}[path.extname(p).toLowerCase()] || 'application/octet-stream');
