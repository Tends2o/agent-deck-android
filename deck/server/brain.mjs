// Zweites Gehirn: Verzeichnis aus Sitzungen, Dateien, Notizen und Dokumenten. Liest nur, was hier steht, und verlässt das Gerät nie.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripAgentWrapperTags, stripClaudeMeta, toolKind } from './adapters/common.mjs';
import { placeNodes } from './brain-layout.mjs';
import { linkNote, memoryDir, parseNote, projectDirName, saveNote } from './brain-notes.mjs';

const CHUNK = 1 << 20;
const MAX_LINE = 512 * 1024;
const SLICE_MS = 4;
const MAX_NODES = 3000;
const PROMPT_CHARS = 400;
const SESSION_CHARS = 64 * 1024;
const VERSION = 1;

/* ---------- Schutz ---------- */
const SECRET_PATH =
  /(^|\/)(\.ssh|\.gnupg|\.aws|\.git|\.claude|\.codex|\.grok|\.gemini|\.antigravity|\.config|\.local|\.cache|\.agent-deck|signing|node_modules|__pycache__|\.venv)(\/|$)|(^|\/)(\.env[^/]*|\.[^/]*history|\.netrc|\.npmrc|\.pypirc|auth\.json|local-token|[^/]*(token|secret|credential|passwor[dt]|api[-_]?key)[^/]*|[^/]*\.(pem|key|jks|keystore|p12|pfx|asc|gpg|pass))$/i;
export const secretPath = p => SECRET_PATH.test(p);

const REDACT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[A-Z0-9]{12,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b[0-9a-f]{40,}\b/gi
];
const REDACT_PAIR =
  /\b([\w-]*(?:passwor[dt]|passphrase|kennwort|token|secret|geheimnis|api[-_ ]?key|pin)[\w-]*)(\s*(?:[:=]|\bis\b|\bist\b|\blautet\b)\s*)(["']?)([^\s"',;]{4,})\3/gi;
export function redact(text) {
  let s = String(text ?? '');
  for (const r of REDACT) s = s.replace(r, '•••');
  return s.replace(REDACT_PAIR, (all, name, sep, q) => `${name}${sep}${q}•••${q}`);
}

/* ---------- Kleinkram ---------- */
const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
export const fold = s =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss');
/** Ganze Pfade in einem Titel auf den Dateinamen kürzen. */
const plain = s => String(s || '').replace(/(^|\s)['"]?(?:~|\/)[^\s'"]*\/([^\s\/'"]+)\/?['"]?/g, '$1$2');
const clip = (s, n) => {
  s = String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
};
const pause = () => new Promise(r => setImmediate(r));
const ms = v => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v || '')) || 0;
const textOf = c =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .filter(x => x && /^(text|input_text|output_text)$/.test(x.type))
          .map(x => x.text || '')
          .join('\n')
      : '';
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* ---------- Dateien in Befehlen finden ---------- */
export function createPathFinder(home) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ABS = new RegExp(`(?:~|\\$HOME|\\$\\{HOME\\}|${esc(home)}|/storage/emulated/0|/sdcard)/[\\w.@%+\\-/]+`, 'g');
  const abs = (p, cwd) => {
    p = String(p)
      .trim()
      .replace(/^file:\/\//, '')
      .replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home)
      .replace(/^\/sdcard(?=\/|$)/, '/storage/emulated/0')
      .replace(/[.,;:/]+$/, '');
    if (!p) return '';
    return p.startsWith('/') ? path.normalize(p) : path.resolve(cwd || home, p);
  };
  function inCommand(cmd, cwd) {
    const out = new Set();
    let dir = cwd || home;
    for (const part of String(cmd || '')
      .slice(0, 20000)
      .split(/&&|\|\||[;\n|]/)
      .slice(0, 200)) {
      const cd = part.match(/^\s*\(?\s*cd\s+(?:--\s+)?["']?([^\s"')]+)/);
      if (cd) {
        if (!/[`$](?!HOME)/.test(cd[1])) dir = abs(cd[1], dir);
        continue;
      }
      for (const m of part.match(ABS) || []) out.add(abs(m, dir));
      const rest = part.replace(ABS, ' ');
      let n = 0;
      for (const m of rest.matchAll(
        /(?:^|[\s"'=(<>])((?:\.{1,2}\/)?[\w@%+-][\w.@%+-]*(?:\/[\w.@%+-]+)*\.[A-Za-z][A-Za-z0-9]{0,6})(?=$|[\s"')<>:,])/g
      )) {
        if (++n > 40) break;
        out.add(abs(m[1], dir));
      }
      if (out.size > 80) break;
    }
    return [...out];
  }
  return { abs, inCommand };
}

/* ---------- Mitschriften lesen ---------- */
const has = (b, ...xs) => xs.some(x => b.includes(x));
const B = s => Buffer.from(s);
const T = {
  asst: B('"type":"assistant"'),
  user: B('"type":"user"'),
  result: B('"tool_result"'),
  use: B('"tool_use"'),
  text: B('"type":"text"'),
  ai: B('"ai-title"'),
  custom: B('"custom-title"'),
  side: B('"isSidechain":true'),
  call: B('tool_call"'),
  fn: B('"function_call"'),
  ru: B('"role":"user"'),
  ra: B('"role":"assistant"'),
  done: B('last_agent_message'),
  meta: B('"session_meta"'),
  um: B('"user_message"'),
  ui: B('"USER_INPUT"'),
  pr: B('"PLANNER_RESPONSE"')
};

function addPrompt(s, time, raw, uuid) {
  const x = clip(redact(raw), PROMPT_CHARS);
  if (!x || (/^[<\[](?!\w+[^>\]]*[\]>]\s*\S{12,})/.test(x) && !/\s/.test(x))) return;
  const last = s.prompts.at(-1);
  if (last && last.x === x && Math.abs(last.t - time) < 60000) return;
  s.prompts.push({ u: uuid || '', t: time, x, a: '' });
  s.chars = (s.chars || 0) + x.length;
  // Sehr lange Sitzungen behalten die Zeiten, aber von den ältesten nur den Anfang.
  for (const p of s.prompts) {
    if (s.chars <= SESSION_CHARS) break;
    if (p.a || p.x.length > 60) {
      s.chars -= p.a.length + Math.max(0, p.x.length - 60);
      p.a = '';
      p.x = clip(p.x, 60);
    }
  }
}
function setAnswer(s, raw) {
  const last = s.prompts.at(-1),
    a = clip(redact(raw), PROMPT_CHARS);
  if (!last || !a) return;
  s.chars = (s.chars || 0) + a.length - last.a.length;
  last.a = a;
}

export function createReaders({ home, touch }) {
  const { abs, inCommand } = createPathFinder(home);
  const seen = (s, t) => {
    if (t) {
      s.last = Math.max(s.last || 0, t);
      s.first = Math.min(s.first || t, t);
    }
  };
  function tool(s, name, input, cwd, t) {
    const kind = toolKind(name),
      i = input && typeof input === 'object' ? input : {};
    const file = i.file_path || i.notebook_path || i.TargetFile || i.AbsolutePath || i.Path || (kind === 'read' ? i.path : '');
    const write = kind === 'edit' || kind === 'write';
    if (typeof file === 'string' && file && kind !== 'search') touch(s, abs(file, cwd), t, write);
    const cmd = typeof input === 'string' ? input : i.command || i.cmd || i.CommandLine || i.input || '';
    const text = Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '');
    if (!text) return;
    for (const m of text.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)) touch(s, abs(m[1], cwd), t, true);
    if (kind === 'shell' || typeof input === 'string') for (const p of inCommand(text, cwd)) touch(s, p, t, false);
  }
  const parse = b => {
    try {
      return JSON.parse(b.toString('utf8'));
    } catch {
      return null;
    }
  };
  return {
    claude(b, s, sub) {
      if (b.includes(T.asst)) {
        if (!has(b, T.use, T.text)) return;
      } else if (b.length < 262144 && b.includes(T.user)) {
        if (b.includes(T.result)) return;
      } else if (b.length > 4096 || !has(b, T.ai, T.custom)) return;
      const r = parse(b);
      if (!r) return;
      if (r.type === 'ai-title') {
        if (r.aiTitle) s.ai = clip(redact(r.aiTitle), 140);
        return;
      }
      if (r.type === 'custom-title') {
        if (r.customTitle) s.custom = clip(redact(r.customTitle), 140);
        return;
      }
      const t = ms(r.timestamp);
      if (r.cwd && !s.cwd) s.cwd = r.cwd;
      if (r.type === 'assistant') {
        seen(s, t);
        const list = Array.isArray(r.message?.content) ? r.message.content : [];
        for (const c of list) if (c?.type === 'tool_use') tool(s, c.name, c.input, r.cwd, t);
        if (!sub && !r.isSidechain) {
          const a = textOf(list);
          if (a) setAnswer(s, a);
        }
      } else if (r.type === 'user' && !sub && !r.isSidechain && !r.isMeta && !r.isCompactSummary) {
        const m = stripClaudeMeta(textOf(r.message?.content));
        const text = m.kind === 'command' ? (/\s/.test(m.args) ? m.args : '') : m.kind === 'text' ? m.text : '';
        if (
          !text ||
          text.startsWith('<') ||
          text.startsWith('[Request interrupted') ||
          text.startsWith('This session is being continued')
        )
          return;
        seen(s, t);
        addPrompt(s, t, text, r.uuid);
      }
    },
    codex(b, s) {
      if (!has(b, T.call, T.fn, T.ru, T.ra, T.done, T.meta, T.um) || (b.length > 262144 && !has(b, T.call, T.fn))) return;
      const r = parse(b),
        p = r?.payload;
      if (!p) return;
      const t = ms(r.timestamp);
      if (r.type === 'session_meta') {
        s.cwd ||= p.cwd || '';
        return;
      }
      if (p.type === 'user_message' || (p.type === 'message' && p.role === 'user')) {
        const text = stripAgentWrapperTags(p.type === 'message' ? textOf(p.content) : p.message);
        if (text && !/^(<|# AGENTS\.md|# Context from)/.test(text)) {
          seen(s, t);
          addPrompt(s, t, text, p.id);
        }
      } else if (p.type === 'message' && p.role === 'assistant') {
        seen(s, t);
        setAnswer(s, textOf(p.content));
      } else if (p.type === 'task_complete') setAnswer(s, p.last_agent_message);
      else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        seen(s, t);
        let input = p.input ?? p.arguments ?? p.action ?? '';
        if (typeof input === 'string' && input.startsWith('{')) {
          try {
            input = JSON.parse(input);
          } catch {}
        }
        const cwd = input?.workdir || s.cwd;
        tool(s, typeof input === 'string' ? 'shell' : p.name || 'shell', input, cwd, t);
      }
    },
    antigravity(b, s) {
      if (!has(b, T.ui, T.pr)) return;
      const r = parse(b);
      if (!r) return;
      const t = ms(r.created_at);
      seen(s, t);
      s.steps = (s.steps || 0) + 1;
      if (r.type === 'USER_INPUT') {
        const x = stripAgentWrapperTags(r.content);
        if (x && !x.startsWith('<')) addPrompt(s, t, x, String(r.step_index ?? ''));
        return;
      }
      if (r.content) setAnswer(s, r.content);
      for (const c of Array.isArray(r.tool_calls) ? r.tool_calls : []) {
        let a = c.args ?? c.arguments ?? {};
        if (typeof a === 'string') {
          try {
            a = JSON.parse(a);
          } catch {
            a = {};
          }
        }
        if (a && typeof a === 'object')
          a = Object.fromEntries(
            Object.entries(a).map(([k, v]) => [k, typeof v === 'string' && /^".*"$/s.test(v) ? v.slice(1, -1) : v])
          );
        tool(s, c.name, a, a?.Cwd || s.cwd, t);
      }
    },
    grok(b, s, sub, mtime) {
      const r = b.length < 262144 ? parse(b) : null;
      if (!r) return;
      const t = ms(r.timestamp) || mtime;
      if (r.type === 'user' && !r.synthetic_reason) {
        const x = stripAgentWrapperTags(textOf(r.content)).replace(/<\/?user_query>/g, '');
        if (x.trim() && !x.trim().startsWith('<')) {
          seen(s, t);
          addPrompt(s, t, x, '');
        }
      } else if (r.type === 'assistant') {
        seen(s, t);
        setAnswer(s, textOf(r.content));
        for (const c of r.tool_calls || []) {
          let a = c.function?.arguments ?? c.arguments ?? {};
          if (typeof a === 'string') {
            try {
              a = JSON.parse(a);
            } catch {
              a = {};
            }
          }
          tool(s, c.function?.name || c.name, a, s.cwd, t);
        }
      }
    }
  };
}

/** Liest ab `from` alle vollständigen Zeilen. Gibt den Stand hinter der letzten ganzen Zeile zurück. */
export async function readLines(file, from, onLine, shared) {
  const fh = await fsp.open(file, 'r');
  let pos = from,
    done = from,
    parts = [],
    len = 0,
    skip = false,
    slice = performance.now();
  try {
    for (;;) {
      const { bytesRead: n } = await fh.read(shared, 0, shared.length, pos);
      if (!n) break;
      let i = 0;
      while (i < n) {
        let j = shared.indexOf(10, i);
        if (j < 0 || j >= n) j = -1;
        const e = j < 0 ? n : j;
        if (!skip) {
          if (len + e - i > MAX_LINE) {
            skip = true;
            parts = [];
          } else if (e > i) {
            parts.push(j < 0 ? Buffer.from(shared.subarray(i, e)) : shared.subarray(i, e));
            len += e - i;
          }
        }
        if (j < 0) break;
        if (!skip && len) onLine(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        parts = [];
        len = 0;
        skip = false;
        i = j + 1;
        done = pos + i;
        // Kein await mitten im Puffer nötig, solange die Scheibe kurz bleibt.
        if (performance.now() - slice > SLICE_MS) {
          await pause();
          slice = performance.now();
        }
      }
      pos += n;
    }
  } finally {
    await fh.close();
  }
  return done;
}

/* ---------- Das Verzeichnis ---------- */
export function createBrain({
  state,
  home = os.homedir(),
  prefix = process.env.PREFIX || '',
  tmp = path.resolve(process.env.TMPDIR || os.tmpdir()),
  shared = '/storage/emulated/0',
  deckSessions = () => [],
  onChange = () => {},
  onLive = () => {},
  log = () => {}
} = {}) {
  const dir = path.join(state, 'brain');
  const file = {
    index: path.join(dir, 'index.json'),
    layout: path.join(dir, 'layout.json'),
    links: path.join(dir, 'links.json')
  };
  const context = path.join(dir, 'context'),
    backupDir = path.join(dir, 'backup');
  const buf = { b: null };
  let sources = {},
    sessions = new Map(),
    files = new Map(),
    texts = new Map(),
    links = [];
  let layout = { cells: {}, regions: {} };
  let rev = Date.now(),
    whole = false,
    loaded = false,
    running = null,
    again = false,
    progress = 100,
    view = null,
    folded = null,
    closed = false,
    saveTimer = null;
  let liveOut = [];
  const stats = new Map(); // Pfad → Id oder '' (abgelehnt); gilt für einen Lauf

  const inTmp = p => (!!tmp && (p === tmp || p.startsWith(tmp + '/'))) || p.startsWith('/tmp/');
  // Claude benennt Projektordner nach dem Arbeitsordner; Versuche aus dem Zwischenspeicher zählen nicht.
  const noise = name => (!!tmp && name.startsWith(projectDirName(tmp) + '-')) || /^-tmp-|-scribe-cwd$/.test(name);
  const projectOf = p => {
    const roots = [
      [home + '/projects', 1],
      [home, 1],
      [shared + '/Documents', 1]
    ];
    if (prefix && p.startsWith(prefix + '/')) return '_env';
    for (const [root] of roots) {
      if (!p.startsWith(root + '/')) continue;
      const seg = p.slice(root.length + 1).split('/');
      if (seg.length < 2) return '_general';
      if (seg[0].startsWith('.')) return '_env';
      return seg[0];
    }
    return '_general';
  };

  function fileId(p) {
    if (stats.has(p)) return stats.get(p);
    let id = '';
    if (stats.size < 20000 && p && p.length < 400 && !secretPath(p) && !inTmp(p)) {
      try {
        const real = fs.realpathSync(p);
        if (
          !secretPath(real) &&
          !inTmp(real) &&
          (real.startsWith(home + '/') || real.startsWith(shared + '/')) &&
          !/\/(build|dist|out|target)\/.*\/|\/\.gradle\//.test(real)
        ) {
          const st = fs.statSync(real);
          if (st.isFile()) {
            id = 'f:' + sha(real);
            if (!files.has(id)) files.set(id, { path: real, first: 0, last: 0, agent: '' });
          }
        }
      } catch {}
    }
    stats.set(p, id);
    return id;
  }
  function touch(s, p, t, write) {
    const id = fileId(p);
    if (!id) return;
    const e = (s.touch[id] ||= [0, t, 0, 0]); // Gewicht, zuerst, zuletzt, geschrieben
    e[0] += write ? 3 : 1;
    e[1] = Math.min(e[1] || t, t);
    e[2] = Math.max(e[2], t);
    if (write) e[3] = 1;
    if (s.live) liveOut.push({ s: s.key, f: id, w: write ? 1 : 0, t });
  }
  const readers = createReaders({ home, touch });
  readers.local = readers.claude;

  /* Welche Mitschriften gibt es? */
  async function transcripts() {
    const out = [],
      ls = async d => {
        try {
          return await fsp.readdir(d, { withFileTypes: true });
        } catch {
          return [];
        }
      };
    const claude = path.join(home, '.claude', 'projects');
    for (const d of await ls(claude)) {
      if (!d.isDirectory() || noise(d.name)) continue;
      for (const f of await ls(path.join(claude, d.name))) {
        if (f.name.endsWith('.jsonl'))
          out.push({ agent: 'claude', id: f.name.slice(0, -6), file: path.join(claude, d.name, f.name) });
        else if (f.isDirectory() && f.name !== 'memory') {
          for (const a of await ls(path.join(claude, d.name, f.name, 'subagents'))) {
            if (a.name.endsWith('.jsonl'))
              out.push({ agent: 'claude', id: f.name, sub: true, file: path.join(claude, d.name, f.name, 'subagents', a.name) });
          }
        }
      }
    }
    // Der eingebaute Agent schreibt im selben Format, aber beim Zustand der App.
    const own = path.join(state, 'local', 'chats', 'projects');
    for (const d of await ls(own))
      if (d.isDirectory() && !noise(d.name))
        for (const f of await ls(path.join(own, d.name)))
          if (f.name.endsWith('.jsonl'))
            out.push({ agent: 'local', id: f.name.slice(0, -6), file: path.join(own, d.name, f.name) });
    const walk = async d => {
      for (const e of await ls(d)) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else {
          const m = e.name.match(/([0-9a-f-]{36})\.jsonl$/);
          if (m) out.push({ agent: 'codex', id: m[1], file: p });
        }
      }
    };
    await walk(path.join(home, '.codex', 'sessions'));
    const agy = path.join(home, '.gemini', 'antigravity-cli', 'brain');
    for (const d of await ls(agy))
      if (d.isDirectory())
        out.push({
          agent: 'antigravity',
          id: d.name,
          file: path.join(agy, d.name, '.system_generated', 'logs', 'transcript.jsonl')
        });
    const grok = path.join(home, '.grok', 'sessions');
    for (const d of await ls(grok))
      for (const e of d.isDirectory() ? await ls(path.join(grok, d.name)) : [])
        if (e.isDirectory())
          out.push({
            agent: 'grok',
            id: e.name,
            dir: path.join(grok, d.name, e.name),
            file: path.join(grok, d.name, e.name, 'chat_history.jsonl')
          });
    return out;
  }

  const blank = src => ({
    key: `s:${src.agent}:${src.id}`,
    agent: src.agent,
    id: src.id,
    cwd: '',
    first: 0,
    last: 0,
    prompts: [],
    touch: {},
    title: ''
  });
  const headHash = async f => {
    const fh = await fsp.open(f, 'r');
    try {
      const b = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(b, 0, 4096, 0);
      return bytesRead < 4096 ? '' : sha(b);
    } finally {
      await fh.close();
    }
  };

  /** Eine Mitschrift nachlesen. true = es kam etwas dazu. */
  async function readSource(src, live = false) {
    let st;
    try {
      st = await fsp.stat(src.file);
    } catch {
      return false;
    }
    let k = sources[src.file];
    if (k && k.size === st.size && k.mtime === st.mtimeMs) return false;
    const key = `s:${src.agent}:${src.id}`;
    if (k && (st.size < k.offset || k.ino !== st.ino || (k.head && k.head !== (await headHash(src.file))))) {
      // Umgeschrieben: Diese Sitzung ganz neu lesen, samt ihrer Unteragenten.
      for (const [f, o] of Object.entries(sources)) if (o.key === key) delete sources[f];
      sessions.delete(key);
      k = null;
      again = true;
    }
    let s = sessions.get(key);
    if (!s) sessions.set(key, (s = blank(src)));
    if (src.dir && !s.meta) {
      try {
        const j = JSON.parse(await fsp.readFile(path.join(src.dir, 'summary.json'), 'utf8'));
        s.title = clip(redact(j.title || j.session_summary || ''), 140);
        s.cwd = j.info?.cwd || '';
        s.meta = 1;
      } catch {}
    }
    const from = k ? k.offset : 0;
    s.live = live && from > 0;
    buf.b ||= Buffer.allocUnsafe(CHUNK);
    const offset = await readLines(src.file, from, line => readers[src.agent](line, s, !!src.sub, st.mtimeMs), buf.b);
    delete s.live;
    sources[src.file] = {
      key,
      size: st.size,
      mtime: st.mtimeMs,
      ino: st.ino,
      offset,
      head: k?.head || (st.size >= 4096 ? await headHash(src.file) : '')
    };
    return true;
  }

  /* Notizen, Pläne, Fertigkeiten, Dokumente */
  async function readTexts() {
    const next = new Map(),
      ls = async d => {
        try {
          return await fsp.readdir(d, { withFileTypes: true });
        } catch {
          return [];
        }
      };
    const add = async (type, id, p, make) => {
      let st;
      try {
        st = await fsp.stat(p);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > 1024 * 1024) return;
      const old = texts.get(id);
      if (old && old.t === st.mtimeMs && old.size === st.size && old.path === p) {
        next.set(id, old);
        return;
      }
      let raw = '';
      try {
        raw = await fsp.readFile(p, 'utf8');
      } catch {
        return;
      }
      const m = make(raw);
      next.set(id, {
        type,
        path: p,
        t: st.mtimeMs,
        size: st.size,
        first: Math.min(st.birthtimeMs || st.mtimeMs, st.mtimeMs),
        title: clip(redact(m.title), 120),
        sub: clip(redact(m.sub || ''), 240),
        x: clip(redact(m.body), 6000),
        links: m.links || [],
        name: m.name || ''
      });
    };
    const h1 = (raw, p) => raw.match(/^#{1,2}\s+(.+)$/m)?.[1].replace(/[*_`]/g, '') || path.basename(p, '.md');
    const claude = path.join(home, '.claude', 'projects');
    for (const d of await ls(claude)) {
      if (!d.isDirectory() || noise(d.name)) continue;
      for (const f of await ls(path.join(claude, d.name, 'memory'))) {
        if (!f.isFile() || !f.name.endsWith('.md') || f.name === 'MEMORY.md') continue;
        await add('note', `n:${d.name}/${f.name}`, path.join(claude, d.name, 'memory', f.name), raw => {
          const n = parseNote(raw);
          return {
            title: noteTitle(d.name, f.name) || n.name || f.name.slice(0, -3),
            name: n.name || f.name.slice(0, -3),
            sub: n.description,
            body: n.body,
            links: n.links
          };
        });
      }
    }
    for (const f of await ls(path.join(home, '.claude', 'plans')))
      if (f.isFile() && f.name.endsWith('.md')) {
        const p = path.join(home, '.claude', 'plans', f.name);
        await add('plan', 'l:' + f.name, p, raw => ({ title: h1(raw, p), body: raw }));
      }
    const skills = async (d, depth) => {
      for (const e of await ls(d)) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) await skills(p, depth + 1);
        else if (e.name === 'SKILL.md') {
          const name = path.basename(d);
          await add('skill', 'k:' + name, p, raw => {
            const n = parseNote(raw);
            return { title: n.name || name, sub: n.description, body: '' };
          });
        }
      }
    };
    await skills(path.join(home, '.claude', 'skills'), 0);
    const roots = [];
    for (const [root, skip] of [
      [home, true],
      [path.join(home, 'projects'), false],
      [path.join(shared, 'Documents'), false]
    ]) {
      for (const e of await ls(root))
        if (e.isDirectory() && !e.name.startsWith('.') && !(skip && e.name === 'projects')) roots.push(path.join(root, e.name));
    }
    for (const root of roots.slice(0, 80)) {
      const found = [];
      const walk = async (d, depth) => {
        for (const e of await ls(d)) {
          if (e.name.startsWith('.') || e.name === 'node_modules' || found.length > 400) continue;
          const p = path.join(d, e.name);
          if (e.isDirectory()) {
            if (depth < 2 && !secretPath(p) && !/^(build|dist|out|target|vendor)$/.test(e.name)) await walk(p, depth + 1);
          } else if (e.isFile() && /\.md$/i.test(e.name) && !secretPath(p)) {
            try {
              found.push([p, (await fsp.stat(p)).mtimeMs]);
            } catch {}
          }
        }
      };
      await walk(root, 0);
      for (const [p] of found.sort((a, b) => b[1] - a[1]).slice(0, 40)) {
        let real;
        try {
          real = fs.realpathSync(p);
        } catch {
          continue;
        }
        if (secretPath(real) || inTmp(real)) continue;
        await add('doc', 'f:' + sha(real), real, raw => ({ title: h1(raw, p), body: raw }));
      }
      await pause();
    }
    const sig = m => [...m].map(([id, x]) => id + x.t + ':' + x.size).join();
    const changed = sig(next) !== sig(texts);
    texts = next;
    return changed;
  }
  const titles = new Map();
  function noteTitle(d, f) {
    if (!titles.has(d)) {
      const m = new Map();
      try {
        for (const x of fs
          .readFileSync(path.join(home, '.claude', 'projects', d, 'memory', 'MEMORY.md'), 'utf8')
          .matchAll(/\[([^\]]+)\]\(([^)]+\.md)\)/g))
          m.set(x[2], x[1]);
      } catch {}
      titles.set(d, m);
    }
    return titles.get(d).get(f);
  }

  /* ---------- Zusammenstellen ---------- */
  function sessionTitle(s, deck) {
    return clip(
      redact(
        plain(
          deck?.title && !/^(Claude Code|Codex|Grok|Antigravity)( ·|$)/.test(deck.title)
            ? deck.title
            : s.custom || s.ai || s.title || s.prompts[0]?.x || ''
        )
      ),
      140
    );
  }
  function keepSession(s) {
    if (!s.prompts.length || inTmp(s.cwd || '') || (s.cwd || '').includes('/.agent-deck/')) return false;
    if (s.agent === 'grok' && s.prompts.length < 2 && !Object.keys(s.touch).length) return false;
    if (s.agent === 'antigravity' && (s.steps || 0) <= 2) return false;
    return true;
  }

  async function build() {
    const deck = new Map(
      deckSessions()
        .filter(d => d.nativeId)
        .map(d => [`s:${d.agent}:${d.nativeId}`, d])
    );
    const nodes = [],
      edges = [],
      byFile = new Map();
    for (const s of sessions.values()) {
      if (!keepSession(s)) continue;
      const weight = new Map();
      for (const [id, e] of Object.entries(s.touch)) {
        const f = files.get(id);
        if (!f) continue;
        const p = projectOf(f.path);
        weight.set(p, (weight.get(p) || 0) + e[0]);
        const x = byFile.get(id) || { first: Infinity, last: 0, agent: '', n: 0 };
        x.first = Math.min(x.first, e[1]);
        x.n += e[0];
        if (e[2] >= x.last) {
          x.last = e[2];
          x.agent = s.agent;
        }
        byFile.set(id, x);
      }
      const real = [...weight].filter(([p]) => !p.startsWith('_')).sort((a, b) => b[1] - a[1])[0];
      const own = s.cwd && s.cwd !== home ? projectOf(s.cwd + '/x') : '';
      const proj = real && real[1] >= 3 ? real[0] : own && !own.startsWith('_') ? own : '_general';
      nodes.push({
        id: s.key,
        type: 'session',
        proj,
        dir: 'ses',
        agent: s.agent,
        first: s.first || s.last,
        last: s.last,
        label: sessionTitle(s, deck.get(s.key)),
        beads: s.prompts.map(p => p.t)
      });
    }
    // Einmal kurz angesehen und nie wieder: In großen Projekten verdeckt das nur, was zählt.
    const perProject = new Map();
    for (const id of byFile.keys()) {
      const p = projectOf(files.get(id).path);
      perProject.set(p, (perProject.get(p) || 0) + 1);
    }
    for (const [id, x] of [...byFile])
      if (x.n < 2 && !texts.has(id) && perProject.get(projectOf(files.get(id).path)) > 30) byFile.delete(id);
    const cut = [...byFile]
      .sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last)
      .slice(0, Math.max(100, MAX_NODES - nodes.length - texts.size));
    const keep = new Set(cut.map(x => x[0]));
    for (const [id, x] of cut) {
      const f = files.get(id),
        doc = texts.get(id);
      nodes.push({
        id,
        type: doc ? 'doc' : 'file',
        proj: projectOf(f.path),
        dir: path.dirname(f.path),
        agent: doc ? '' : x.agent,
        first: x.first,
        last: Math.max(x.last, doc?.t || 0),
        label: path.basename(f.path)
      });
    }
    for (const [id, x] of texts) {
      if (keep.has(id)) continue;
      const inMemory = x.type === 'note' || x.type === 'plan' || x.type === 'skill';
      const noteDir = id.slice(2).split('/')[0];
      let proj = inMemory ? '_general' : projectOf(x.path);
      if (x.type === 'note') {
        const base = home.replace(/[^A-Za-z0-9]/g, '-');
        if (noteDir.startsWith(base + '-'))
          proj =
            [...new Set(nodes.map(n => n.proj))].find(p =>
              noteDir.slice(base.length + 1).startsWith(p.replace(/[^A-Za-z0-9]/g, '-'))
            ) || '_general';
      }
      nodes.push({
        id,
        type: x.type,
        proj,
        dir: inMemory ? 'mem' : path.dirname(x.path),
        agent: '',
        first: x.first,
        last: x.t,
        label: x.type === 'doc' ? path.basename(x.path) : x.title
      });
    }
    await pause();
    // Eine Sitzung ohne Projekt darf genau einmal umziehen, sobald klar ist, wohin sie gehört.
    for (const n of nodes) {
      const c = layout.cells[n.id];
      if (n.type === 'session' && c && c[2] === '_general' && n.proj !== '_general') delete layout.cells[n.id];
    }
    if (await placeNodes(nodes, layout, { pause })) dirty.layout = true;
    const at = new Map();
    nodes.forEach((n, i) => at.set(n.id, i));
    for (const s of sessions.values()) {
      if (!at.has(s.key)) continue;
      for (const [id, e] of Object.entries(s.touch))
        if (at.has(id)) edges.push([at.get(s.key), at.get(id), e[0], min(e[1]), min(e[2]), e[3]]);
    }
    const names = new Map(),
      linkOut = [];
    for (const [id, x] of texts) if (x.name) names.set(x.name, id);
    for (const [id, x] of texts)
      for (const l of x.links || []) {
        const b = names.get(l);
        if (b && b !== id && at.has(id) && at.has(b)) linkOut.push([at.get(id), at.get(b)]);
      }
    for (const [a, b] of links) if (at.has(a) && at.has(b)) linkOut.push([at.get(a), at.get(b)]);
    const count = new Map();
    nodes.forEach(n => count.set(layout.cells[n.id]?.[2] ?? n.proj, (count.get(layout.cells[n.id]?.[2] ?? n.proj) || 0) + 1));
    const col = k => nodes.map(n => n[k]);
    view = {
      rev: ++rev,
      projects: [...count].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ id, n })),
      nodes: {
        id: col('id'),
        type: col('type'),
        agent: col('agent'),
        label: col('label'),
        first: nodes.map(n => min(n.first)),
        last: nodes.map(n => min(n.last)),
        x: nodes.map(n => layout.cells[n.id]?.[0] ?? 0),
        y: nodes.map(n => layout.cells[n.id]?.[1] ?? 0),
        proj: nodes.map(n => layout.cells[n.id]?.[2] ?? n.proj)
      },
      beads: nodes.filter(n => n.beads?.length > 1).map(n => [at.get(n.id), ...n.beads.map(min)]),
      touch: edges,
      links: linkOut
    };
    folded = null;
    onChange(view.rev);
  }
  const min = t => Math.round((t || 0) / 60000);

  /* ---------- Sichern ---------- */
  const dirty = { index: false, layout: false };
  function load() {
    if (loaded) return;
    loaded = true;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      layout = { cells: {}, regions: {}, ...JSON.parse(fs.readFileSync(file.layout, 'utf8')) };
    } catch {}
    try {
      links = JSON.parse(fs.readFileSync(file.links, 'utf8')).filter(l => Array.isArray(l) && l.length === 2);
    } catch {}
    try {
      const j = JSON.parse(fs.readFileSync(file.index, 'utf8'));
      if (j.v === VERSION) {
        whole = j.whole !== false;
        sources = j.sources;
        sessions = new Map(j.sessions.map(s => [s.key, s]));
        files = new Map(j.files);
        texts = new Map(j.texts);
      }
    } catch {}
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      if (dirty.index) {
        dirty.index = false;
        writeAtomic(
          file.index,
          JSON.stringify({ v: VERSION, whole, sources, sessions: [...sessions.values()], files: [...files], texts: [...texts] })
        );
      }
      if (dirty.layout) {
        dirty.layout = false;
        writeAtomic(file.layout, JSON.stringify(layout));
      }
    } catch (e) {
      log('brain: ' + e.message);
    }
  }
  const saveSoon = () => {
    if (!saveTimer && !closed) {
      saveTimer = setTimeout(save, 5000);
      saveTimer.unref?.();
    }
  };

  /** Nur den gesicherten Stand zeigen, ohne etwas zu lesen. */
  async function open() {
    if (view) return view;
    load();
    // Ein abgebrochener erster Lauf wird erst zu Ende gelesen: Plätze sind für immer und sollen gut verteilt sein.
    if (whole && (sessions.size || texts.size)) await build();
    return view;
  }

  /** Alles nachlesen. Mehrere Aufrufe werden zu einem Lauf und höchstens einem weiteren. */
  async function run() {
    const t0 = performance.now();
    load();
    stats.clear();
    titles.clear();
    const list = await transcripts(),
      there = new Set(list.map(s => s.file));
    let changed = false,
      i = 0;
    for (const src of list) {
      if (closed) return;
      try {
        changed = (await readSource(src)) || changed;
      } catch (e) {
        log(`brain: ${src.agent} ${e.message}`);
      }
      progress = Math.round((++i / list.length) * 90);
    }
    for (const f of Object.keys(sources)) {
      if (there.has(f)) continue;
      const key = sources[f].key;
      delete sources[f];
      if (!Object.values(sources).some(o => o.key === key)) sessions.delete(key);
      changed = true;
    }
    changed = (await readTexts()) || changed || !whole;
    if (closed) return;
    whole = true;
    buf.b = null;
    if (changed || !view) await build();
    progress = 100;
    if (changed) {
      dirty.index = true;
      saveSoon();
    }
    log(`brain: ${view.nodes.id.length} Einträge, ${Math.round(performance.now() - t0)} ms`);
  }
  function refresh() {
    if (closed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await run();
      } while (again && !closed);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  /** Nur die laufenden Sitzungen, solange jemand zusieht. */
  async function followLive() {
    if (running || closed || !view) return;
    const want = new Set(
      deckSessions()
        .filter(d => d.running && d.nativeId)
        .map(d => `s:${d.agent}:${d.nativeId}`)
    );
    if (!want.size) return;
    running = (async () => {
      liveOut = [];
      stats.clear();
      let changed = false;
      const known = Object.entries(sources)
        .filter(([, o]) => want.has(o.key))
        .map(([f, o]) => {
          const [, agent, id] = o.key.match(/^s:([^:]+):(.+)$/);
          return { agent, id, file: f, sub: f.includes('/subagents/') };
        });
      for (const src of known) changed = (await readSource(src, true)) || changed;
      buf.b = null;
      if (!changed) return;
      dirty.index = true;
      saveSoon();
      const have = new Set(view.nodes.id);
      const cut = Date.now() - 10 * 60000,
        out = new Map();
      for (const l of liveOut) if (l.t > cut) out.set(l.s + l.f, { ...l, w: l.w || out.get(l.s + l.f)?.w || 0 });
      if (liveOut.some(l => !have.has(l.f)) || known.some(k => !have.has(`s:${k.agent}:${k.id}`))) await build();
      if (out.size) onLive([...out.values()].slice(-40));
      liveOut = [];
    })()
      .catch(e => log('brain: ' + e.message))
      .finally(() => {
        running = null;
        if (again) refresh();
      });
    return running;
  }

  /* ---------- Suchen ---------- */
  function docs() {
    if (folded) return folded;
    folded = [];
    const now = Date.now();
    const add = (id, last, fields) =>
      folded.push({
        id,
        fresh: 2 / (1 + Math.max(0, now - last) / 864e5 / 14),
        f: fields.filter(x => x[1]).map(([w, raw, u]) => ({ w, raw, u, t: fold(raw) }))
      });
    view.nodes.id.forEach((id, i) => {
      const last = view.nodes.last[i] * 60000,
        label = view.nodes.label[i];
      if (id.startsWith('s:')) {
        const s = sessions.get(id);
        add(id, last, [
          [8, label],
          ...(s?.prompts || []).flatMap(p => [
            [4, p.x, p.u],
            [2, p.a, p.u]
          ])
        ]);
        return;
      }
      const x = texts.get(id);
      if (x)
        add(id, last, [
          [8, x.title],
          [4, label],
          [6, x.sub],
          [6, x.x]
        ]);
      else
        add(id, last, [
          [4, label],
          [2, short(files.get(id)?.path || '')]
        ]);
    });
    return folded;
  }
  const short = p => (p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p.replace(/^\/storage\/emulated\/0\//, ''));
  function search(q, limit = 60) {
    const words = fold(q).split(/\s+/).filter(Boolean).slice(0, 8);
    if (!words.length || !view) return [];
    const hits = [];
    for (const d of docs()) {
      let score = 0,
        best = null,
        ok = true;
      for (const w of words) {
        let top = 0;
        for (const f of d.f) {
          const at = f.t.indexOf(w);
          if (at < 0) continue;
          const start = at === 0 || !/[a-z0-9]/.test(f.t[at - 1]) || f.t.includes(' ' + w);
          const v = f.w * (start ? 1.5 : 1);
          if (v > top) top = v;
          if (!best || v > best.v || (v === best.v && f.u && !best.f.u)) best = { v, f, at, len: w.length };
        }
        if (!top) {
          ok = false;
          break;
        }
        score += top;
      }
      if (!ok) continue;
      const { f, at, len } = best;
      // Beim Vereinfachen kann sich die Länge ändern (ß, Akzente); dann ohne Hervorhebung.
      const same = f.t.length === f.raw.length,
        from = Math.max(0, at - 42);
      const snippet = same
        ? [(from ? '…' : '') + f.raw.slice(from, at), f.raw.slice(at, at + len), f.raw.slice(at + len, at + len + 90)]
        : [clip(f.raw.slice(from), 120), '', ''];
      hits.push({ id: d.id, score: score + d.fresh, snippet, uuid: f.u || '' });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /* ---------- Einzelheiten ---------- */
  function node(id) {
    const i = view?.nodes.id.indexOf(id) ?? -1;
    if (i < 0) return null;
    const n = view.nodes,
      base = {
        id,
        type: n.type[i],
        label: n.label[i],
        agent: n.agent[i],
        proj: n.proj[i],
        first: n.first[i] * 60000,
        last: n.last[i] * 60000
      };
    base.links = view.links.filter(l => l[0] === i || l[1] === i).map(l => n.id[l[0] === i ? l[1] : l[0]]);
    if (id.startsWith('s:')) {
      const s = sessions.get(id),
        d = deckSessions().find(x => x.nativeId === s.id && x.agent === s.agent);
      return {
        ...base,
        nativeId: s.id,
        cwd: s.cwd || home,
        session: d ? { id: d.id, running: !!d.running } : null,
        prompts: s.prompts.slice(-200).map(p => ({ uuid: p.u, time: p.t, text: p.x, answer: p.a })),
        files: view.touch
          .filter(e => e[0] === i)
          .sort((a, b) => b[5] - a[5] || b[2] - a[2])
          .slice(0, 80)
          .map(e => ({ id: n.id[e[1]], label: n.label[e[1]], written: !!e[5] }))
      };
    }
    const x = texts.get(id),
      p = files.get(id)?.path || x?.path || '';
    let st = null,
      text;
    try {
      st = fs.statSync(p);
    } catch {}
    if (x && st) {
      try {
        text = fs.readFileSync(p, 'utf8').slice(0, 200000);
      } catch {}
    }
    const note = x?.type === 'note' && text !== undefined ? parseNote(text) : null;
    return {
      ...base,
      path: p,
      short: short(p),
      gone: !st,
      size: st?.size || 0,
      mtime: st?.mtimeMs || 0,
      ...(x ? { title: x.title, sub: x.sub, text: note ? note.body : text?.replace(/^---\n[\s\S]*?\n---\n/, '') } : {}),
      ...(note
        ? { note: { file: path.basename(p), description: note.description, own: path.dirname(p) === memoryDir(home) } }
        : {}),
      sessions: view.touch
        .filter(e => e[1] === i)
        .sort((a, b) => b[4] - a[4])
        .slice(0, 40)
        .map(e => ({ id: n.id[e[0]], label: n.label[e[0]], agent: n.agent[e[0]], last: e[4] * 60000, written: !!e[5] }))
    };
  }

  /* ---------- Mitnehmen ---------- */
  function digest(s, title) {
    const day = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
    const src = Object.entries(sources).find(([f, o]) => o.key === s.key && !f.includes('/subagents/'))?.[0] || '';
    const list = Object.entries(s.touch)
      .filter(([id]) => files.has(id))
      .sort((a, b) => b[1][3] - a[1][3] || b[1][0] - a[1][0])
      .slice(0, 25);
    const turns = s.prompts.length > 9 ? [s.prompts[0], null, ...s.prompts.slice(-8)] : s.prompts;
    return [
      `## ${title}`,
      '',
      `${s.agent}, ${day(s.first)} – ${day(s.last)}, folder ${short(s.cwd || home)}`,
      '',
      ...turns.flatMap(p => (p ? [`**${day(p.t)} – user:** ${p.x}`, ...(p.a ? ['', `**answer:** ${p.a}`] : []), ''] : ['…', ''])),
      ...(list.length
        ? ['Files:', ...list.map(([id, e]) => `- ${short(files.get(id).path)}${e[3] ? ' (changed)' : ''}`), '']
        : []),
      ...(src ? [`Full transcript: ${short(src)}`, ''] : [])
    ].join('\n');
  }
  function takeAlong(ids) {
    const paths = [],
      parts = [],
      dirs = new Map();
    for (const id of [...new Set(ids)].slice(0, 24)) {
      const n = node(id);
      if (!n) continue;
      if (id.startsWith('s:')) {
        parts.push(digest(sessions.get(id), n.label));
        if (n.cwd) dirs.set(n.cwd, (dirs.get(n.cwd) || 0) + 1);
      } else if (!n.gone) {
        paths.push(n.path);
        const p = projectOf(n.path);
        if (!p.startsWith('_')) {
          const root = [home + '/projects/' + p, home + '/' + p, shared + '/Documents/' + p].find(r =>
            n.path.startsWith(r + '/')
          );
          if (root) dirs.set(root, (dirs.get(root) || 0) + 2);
        }
      }
    }
    let digestFile = '';
    if (parts.length) {
      fs.mkdirSync(context, { recursive: true, mode: 0o700 });
      for (const f of fs.readdirSync(context)) {
        const p = path.join(context, f);
        try {
          if (Date.now() - fs.statSync(p).mtimeMs > 30 * 864e5) fs.rmSync(p);
        } catch {}
      }
      let text = '# Earlier work, taken along from Agent Deck\n\n' + parts.join('\n');
      const room = 12 * 1024 * Math.min(4, parts.length);
      if (text.length > room) text = text.slice(0, room) + '\n…\n';
      digestFile = path.join(context, new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-') + '.md');
      writeAtomic(digestFile, text);
    }
    const cwd = [...dirs].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    return { paths: [...(digestFile ? [digestFile] : []), ...paths], digest: digestFile, cwd };
  }

  /* ---------- Schreiben ---------- */
  async function putNote(b) {
    const mem = memoryDir(home),
      own = projectNoteFile(b.id);
    if (b.id && !own) return { error: 'name' };
    const r = saveNote({
      dir: own ? path.dirname(own) : mem,
      backupDir,
      file: own ? path.basename(own) : '',
      title: b.title,
      description: b.description,
      body: b.body,
      baseMtime: b.baseMtime,
      type: b.type
    });
    if (!r.ok) return r;
    titles.clear();
    texts.delete(b.id);
    await readTexts();
    await build();
    dirty.index = true;
    saveSoon();
    return { ok: true, id: `n:${path.basename(path.dirname(path.dirname(r.path)))}/${r.file}`, mtime: r.mtime };
  }
  const projectNoteFile = id => {
    const x = String(id || '').startsWith('n:') ? texts.get(id) : null;
    return x?.path || '';
  };
  async function connect(a, b, remove = false) {
    const have = new Set(view?.nodes.id || []);
    if (a === b || !have.has(a) || !have.has(b)) return false;
    const na = texts.get(a),
      nb = texts.get(b);
    if (na?.type === 'note' && nb?.type === 'note') {
      linkNote({ full: na.path, target: nb.name, backupDir, remove });
      if (remove) linkNote({ full: nb.path, target: na.name, backupDir, remove });
      await readTexts();
    } else {
      links = links.filter(l => !((l[0] === a && l[1] === b) || (l[0] === b && l[1] === a)));
      if (!remove) links.push([a, b]);
      writeAtomic(file.links, JSON.stringify(links));
    }
    await build();
    return true;
  }

  return {
    open,
    refresh,
    followLive,
    search,
    node,
    takeAlong,
    putNote,
    connect,
    save,
    get: () => view,
    progress: () => progress,
    busy: () => !!running,
    async clear() {
      if (running) await running.catch(() => {});
      sources = {};
      sessions = new Map();
      files = new Map();
      texts = new Map();
      view = null;
      folded = null;
      fs.rmSync(file.index, { force: true });
      fs.rmSync(context, { recursive: true, force: true });
      onChange(++rev);
    },
    close() {
      closed = true;
      save();
    }
  };
}
