import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const IMAGE_PATH_RE = /(?:file:\/\/)?((?:\/(?:data|storage|sdcard|tmp|home|var|opt)\/|~\/)[^\s'"<>()\[\]`]+\.(?:png|jpe?g|webp|gif|svg|bmp|avif))/gi;
const MD_REL_IMAGE_RE = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
const REL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)(?:[?#][^)\s]*)?$/i;

export function extractImagePaths(text, homeDir = os.homedir(), cwd = '') {
  if (!text) return [];
  const src = String(text);
  const seen = new Set();
  const out = [];
  const add = p => {
    if (!p || p.includes('/.system_generated/') || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };

  IMAGE_PATH_RE.lastIndex = 0;
  let m;
  while ((m = IMAGE_PATH_RE.exec(src))) {
    let p = m[1];
    try { p = decodeURIComponent(p); } catch {}
    p = p.replace(/[.,;:!?]+$/, '');
    if (p.startsWith('~/')) p = path.join(homeDir, p.slice(2));
    add(p);
  }

  if (cwd) {
    MD_REL_IMAGE_RE.lastIndex = 0;
    let mm;
    while ((mm = MD_REL_IMAGE_RE.exec(src))) {
      let rel = mm[1];
      if (!rel || /^(?:https?:|data:|blob:|mailto:|file:|#|\/|~\/)/i.test(rel)) continue;
      if (!REL_IMAGE_EXT_RE.test(rel)) continue;
      rel = rel.replace(/[?#].*$/, '');
      try { rel = decodeURIComponent(rel); } catch {}
      if (!rel) continue;
      add(path.resolve(cwd, rel));
    }
  }

  return out;
}

export function sha1(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

export function parseTsMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
  }
  if (typeof ts === 'string' && ts) {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

export function truncatePreview(text, { chars = 2000, lines = 40 } = {}) {
  const s = String(text ?? '');
  if (!s) return { text: '', bytes: 0, lines: 0, truncated: false };
  const bytes = Buffer.byteLength(s, 'utf8');
  const split = s.split('\n');
  const totalLines = split.length;
  let out = s;
  let truncated = false;
  if (totalLines > lines) {
    out = split.slice(0, lines).join('\n');
    truncated = true;
  }
  if (out.length > chars) {
    out = out.slice(0, chars);
    truncated = true;
  }
  return { text: out, bytes, lines: totalLines, truncated };
}

export function truncateInputStrings(obj, maxBytes = 4096) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    if (Buffer.byteLength(obj, 'utf8') <= maxBytes) return obj;
    // Slice conservatively so UTF-8 stays well within maxBytes
    const buf = Buffer.from(obj, 'utf8').subarray(0, maxBytes);
    return buf.toString('utf8') + '…';
  }
  if (Array.isArray(obj)) {
    return obj.map(x => truncateInputStrings(x, maxBytes));
  }
  if (typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'originalFile') continue;
      out[k] = truncateInputStrings(v, maxBytes);
    }
    return out;
  }
  return obj;
}

export function parseAttachmentBlock(text) {
  const s = String(text ?? '');
  const m = s.match(/(?:^|\n\n)\[(?:Anhänge|Attachments)\]\n([\s\S]*)$/);
  if (!m) return { cleanText: s, attachments: [] };
  const body = m[1];
  const lines = body.split('\n').map(l => l.trim()).filter(Boolean);
  const attachments = [];
  for (const l of lines) {
    const lm = l.match(/^-\s+(\/[^\n]+?)(?:\s+\(([^)]+)\))?$/);
    if (!lm) return { cleanText: s, attachments: [] };
    attachments.push({ path: lm[1].trim(), meta: lm[2] ? lm[2].trim() : '' });
  }
  if (!attachments.length) return { cleanText: s, attachments: [] };
  const cleanText = s.slice(0, m.index).trimEnd();
  return { cleanText, attachments };
}

export function relPath(absPath, cwd = '', homeDir = os.homedir()) {
  const p = String(absPath || '');
  if (!p) return '';
  if (cwd) {
    const base = cwd.endsWith('/') ? cwd : cwd + '/';
    if (p.startsWith(base)) return p.slice(base.length);
    if (p === cwd) return '.';
  }
  if (homeDir) {
    const h = homeDir.endsWith('/') ? homeDir : homeDir + '/';
    if (p.startsWith(h)) return '~/' + p.slice(h.length);
  }
  return p;
}

export function toolKind(name) {
  const n = String(name || '');
  const nl = n.toLowerCase();
  if (nl.startsWith('mcp__')) return 'mcp';
  if (nl === 'bash' || nl === 'shell' || nl === 'shell_command' || nl === 'local_shell' || nl === 'run_shell_command' || nl === 'run_command' || nl === 'exec_command' || nl === 'commandexecution') return 'shell';
  if (nl === 'edit' || nl === 'multiedit' || nl === 'notebookedit' || nl === 'edit_file' || nl === 'apply_patch' || nl === 'replace_file_content' || nl === 'multi_replace_file_content') return 'edit';
  if (nl === 'write' || nl === 'write_file' || nl === 'write_to_file') return 'write';
  if (nl === 'read' || nl === 'read_file' || nl === 'view_file' || nl === 'open_file') return 'read';
  if (nl === 'grep' || nl === 'glob' || nl === 'grep_search' || nl === 'find_by_name' || nl === 'list_dir' || nl === 'list_files' || nl === 'find_files' || nl === 'search_files' || nl === 'rg' || nl === 'ripgrep') return 'search';
  if (nl === 'webfetch' || nl === 'websearch' || nl === 'web_search' || nl === 'search_web' || nl === 'read_url_content') return 'web';
  if (nl === 'task' || nl === 'agent' || nl === 'invoke_subagent') return 'agent';
  if (nl === 'todowrite' || nl === 'todo_write' || nl === 'update_plan') return 'todo';
  if (nl === 'askuserquestion') return 'question';
  if (nl === 'exitplanmode') return 'plan';
  return 'other';
}

function shortLine(v, max = 120) {
  const first = String(v ?? '').trim().split(/\r?\n/)[0].trim();
  return first.length > max ? first.slice(0, max - 1) + '…' : first;
}

export function toolTitle(name, input = {}, cwd = '') {
  const n = String(name || 'Tool');
  const nl = n.toLowerCase();
  const inp = input && typeof input === 'object' ? input : {};

  if (nl.startsWith('mcp__')) {
    const parts = n.split('__').filter(Boolean);
    if (parts.length >= 3) return `${parts[1]} · ${parts.slice(2).join('__')}`;
    return n;
  }

  if (nl === 'bash' || nl === 'shell' || nl === 'shell_command' || nl === 'local_shell' || nl === 'run_shell_command' || nl === 'run_command' || nl === 'exec_command' || nl === 'commandexecution') {
    const cmd = inp.command || inp.CommandLine || inp.cmd || '';
    return cmd ? shortLine(cmd, 120) : 'Bash';
  }

  if (nl === 'apply_patch') {
    const patchText = typeof input === 'string' ? input : (inp.patch || inp.input || inp.raw || '');
    const parsed = patchText ? parseApplyPatch(patchText) : null;
    if (parsed?.primaryFile) return relPath(parsed.primaryFile, cwd);
    const fp = inp.file_path || inp.Path || inp.path || '';
    return fp ? relPath(fp, cwd) : 'apply_patch';
  }

  if (nl === 'edit' || nl === 'multiedit' || nl === 'write' || nl === 'notebookedit' || nl === 'edit_file' || nl === 'write_file' || nl === 'write_to_file' || nl === 'replace_file_content' || nl === 'multi_replace_file_content') {
    const fp = inp.file_path || inp.notebook_path || inp.TargetFile || inp.AbsolutePath || inp.Path || inp.path || '';
    return fp ? relPath(fp, cwd) : n;
  }

  if (nl === 'read' || nl === 'read_file' || nl === 'view_file' || nl === 'open_file') {
    const fp = inp.file_path || inp.AbsolutePath || inp.TargetFile || inp.Path || inp.path || '';
    const rp = fp ? relPath(fp, cwd) : 'Read';
    const off = Number(inp.offset || inp.StartLine);
    const lim = Number(inp.limit);
    const endL = Number(inp.EndLine);
    if (Number.isFinite(off) && off > 0) {
      if (Number.isFinite(lim) && lim > 0) return `${rp} (${off}–${off + lim - 1})`;
      if (Number.isFinite(endL) && endL >= off) return `${rp} (${off}–${endL})`;
      return `${rp} (${off}+)`;
    }
    if (Number.isFinite(lim) && lim > 0) return `${rp} (1–${lim})`;
    return rp;
  }

  if (nl === 'grep' || nl === 'glob' || nl === 'grep_search' || nl === 'find_by_name' || nl === 'list_dir' || nl === 'list_files' || nl === 'find_files' || nl === 'search_files' || nl === 'rg' || nl === 'ripgrep') {
    const pat = inp.pattern || inp.Pattern || inp.query || inp.Query || '';
    const p = inp.path || inp.SearchPath || inp.SearchDirectory || inp.DirectoryPath || '';
    const rp = p ? relPath(p, cwd) : '';
    if (pat && rp) return `${shortLine(pat, 70)} in ${rp}`;
    return pat ? shortLine(pat, 100) : (rp || n);
  }

  if (nl === 'webfetch' || nl === 'read_url_content') {
    return shortLine(inp.url || inp.Url || 'WebFetch', 120);
  }
  if (nl === 'websearch' || nl === 'web_search' || nl === 'search_web') {
    return shortLine(inp.query || inp.Query || 'WebSearch', 120);
  }
  if (nl === 'task' || nl === 'agent' || nl === 'invoke_subagent') {
    return shortLine(inp.description || inp.Role || inp.subagent_type || inp.TypeName || 'Agent', 100);
  }
  if (nl === 'todowrite' || nl === 'todo_write' || nl === 'update_plan') {
    const todos = Array.isArray(inp.todos) ? inp.todos : (Array.isArray(inp.plan) ? inp.plan : []);
    const done = todos.filter(x => x?.status === 'completed').length;
    return todos.length ? `Aufgabenliste (${done}/${todos.length} erledigt)` : (inp.explanation ? shortLine(inp.explanation, 80) : 'Aufgabenliste');
  }
  if (nl === 'askuserquestion') {
    const q = Array.isArray(inp.questions) ? inp.questions[0]?.question : inp.question;
    return shortLine(q || 'Rückfrage', 120);
  }
  if (nl === 'exitplanmode') {
    return 'Plan zur Freigabe';
  }

  for (const v of Object.values(inp)) {
    if (typeof v === 'string' && v.trim()) return `${n}: ${shortLine(v, 80)}`;
  }
  return n;
}

export function toolSubtitle(name, input = {}) {
  const nl = String(name || '').toLowerCase();
  const inp = input && typeof input === 'object' ? input : {};
  if (nl === 'bash' || nl === 'shell' || nl === 'run_command') {
    return inp.description ? shortLine(inp.description, 120) : '';
  }
  if (nl === 'task' || nl === 'agent') {
    return inp.subagent_type ? String(inp.subagent_type) : '';
  }
  return '';
}

export function stripClaudeMeta(text) {
  let s = String(text ?? '');
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  s = s.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '');
  s = s.trim();

  const cmdMatch = s.match(/<command-name>\s*([^<]+?)\s*<\/command-name>/i);
  if (cmdMatch) {
    const command = cmdMatch[1].trim();
    const argsMatch = s.match(/<command-args>\s*([\s\S]*?)\s*<\/command-args>/i);
    const cmdArgs = argsMatch ? argsMatch[1].trim() : '';
    return { kind: 'command', command, args: cmdArgs };
  }

  const stdoutMatch = s.match(/^<local-command-stdout>\s*([\s\S]*?)\s*<\/local-command-stdout>$/i);
  if (stdoutMatch) {
    return { kind: 'command-stdout', stdout: stdoutMatch[1].trim() };
  }

  return { kind: 'text', text: s };
}

export function parsePatchStat(hunks) {
  if (!Array.isArray(hunks)) return null;
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    if (!Array.isArray(h?.lines)) continue;
    for (const l of h.lines) {
      if (typeof l !== 'string') continue;
      if (l.startsWith('+') && !l.startsWith('+++')) added++;
      else if (l.startsWith('-') && !l.startsWith('---')) removed++;
    }
  }
  return { added, removed };
}

export function stripAgentWrapperTags(text) {
  let s = String(text ?? '');
  if (!s) return '';
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '');
  s = s.replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, '');
  s = s.replace(/<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/gi, '');
  s = s.replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, '');
  s = s.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, '');
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  s = s.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  s = s.replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi, '$1');
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

export function parseApplyPatch(patchText) {
  const raw = String(patchText ?? '');
  if (!raw.trim()) return { files: [], primaryFile: '', hunks: [], stat: null };
  const lines = raw.split(/\r?\n/);
  const files = [];
  let curFile = null;
  let curHunk = null;
  let nextFallbackLine = 1;

  const flushHunk = () => {
    if (!curHunk || !curFile) return;
    let oldCount = 0;
    let newCount = 0;
    for (const l of curHunk.lines) {
      if (l.startsWith('-')) oldCount++;
      else if (l.startsWith('+')) newCount++;
      else { oldCount++; newCount++; }
    }
    if (!curHunk.oldLines) curHunk.oldLines = oldCount;
    if (!curHunk.newLines) curHunk.newLines = newCount;
    curFile.hunks.push(curHunk);
    nextFallbackLine = curHunk.newStart + newCount;
    curHunk = null;
  };

  const ensureFile = (p, op = 'update') => {
    flushHunk();
    curFile = { path: p.trim(), op, hunks: [] };
    files.push(curFile);
    nextFallbackLine = 1;
  };

  for (const line of lines) {
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') {
      continue;
    }
    const upd = line.match(/^\*\*\*\s+(Update|Add|Delete)\s+File:\s*(.+)$/);
    if (upd) {
      ensureFile(upd[2], upd[1].toLowerCase());
      continue;
    }
    const mv = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
    if (mv && curFile) {
      curFile.moveTo = mv[1].trim();
      continue;
    }
    if (line.startsWith('@@')) {
      if (!curFile) ensureFile('patch', 'update');
      flushHunk();
      const numM = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
      const oldStart = numM ? Number(numM[1]) : nextFallbackLine;
      const oldLines = numM && numM[2] ? Number(numM[2]) : 0;
      const newStart = numM ? Number(numM[3]) : nextFallbackLine;
      const newLines = numM && numM[4] ? Number(numM[4]) : 0;
      curHunk = { oldStart, oldLines, newStart, newLines, lines: [] };
      continue;
    }
    if (curFile && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
      if (!curHunk) {
        curHunk = { oldStart: nextFallbackLine, oldLines: 0, newStart: nextFallbackLine, newLines: 0, lines: [] };
      }
      curHunk.lines.push(line);
    }
  }
  flushHunk();

  const allHunks = files.flatMap(f => f.hunks);
  const primaryFile = files[0]?.moveTo || files[0]?.path || '';
  const stat = allHunks.length ? parsePatchStat(allHunks) : null;
  return { files, primaryFile, hunks: allHunks, stat };
}
