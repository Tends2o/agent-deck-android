import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  extractImagePaths, parseAttachmentBlock, parseTsMs, relPath,
  stripAgentWrapperTags, toolKind, toolSubtitle, toolTitle,
  truncateInputStrings, truncatePreview
} from './common.mjs';

const IGNORED_TYPES = new Set(['CHECKPOINT', 'SYSTEM_MESSAGE', 'METADATA', 'TASK_BOUNDARY']);
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i;

function agyRoot(env = process.env) {
  const home = env?.HOME || os.homedir();
  return env?.DECK_ANTIGRAVITY_HOME || path.join(home, '.gemini', 'antigravity-cli');
}

function capText(s, max = 512 * 1024) {
  const str = String(s ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  return { text: str.slice(0, max) + '\n… [gekürzt bei 512 KB]', truncated: true };
}

function normalizeUriToPath(uri) {
  let u = String(uri || '').trim();
  if (!u) return '';
  if (u.startsWith('file://')) {
    try { u = decodeURIComponent(new URL(u).pathname); } catch { u = u.slice(7); }
  }
  return u.replace(/\/+$/, '');
}

function matchWorkspaceUris(urisRaw, cwd) {
  if (!cwd) return true;
  const cleanCwd = String(cwd).replace(/\/+$/, '');
  if (!urisRaw) return false;
  let arr = [];
  if (Array.isArray(urisRaw)) arr = urisRaw;
  else {
    const s = String(urisRaw).trim();
    if (s.startsWith('[')) {
      try { arr = JSON.parse(s); } catch { arr = [s]; }
    } else {
      arr = s.split(',').map(x => x.trim()).filter(Boolean);
    }
  }
  return arr.some(u => normalizeUriToPath(u) === cleanCwd);
}

function readRecordAt(file, coord) {
  if (!file || !coord || !Number.isFinite(coord.offset) || !Number.isFinite(coord.length) || coord.length <= 0) {
    return null;
  }
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(coord.length);
    const n = fs.readSync(fd, buf, 0, coord.length, coord.offset);
    const line = buf.subarray(0, n).toString('utf8').replace(/\r?\n$/, '');
    return JSON.parse(line);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function findStepInFullFile(fullFile, stepIndex) {
  if (!fullFile || !Number.isFinite(stepIndex) || !fs.existsSync(fullFile)) return null;
  try {
    const raw = fs.readFileSync(fullFile, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (Number(rec?.step_index) === stepIndex) return rec;
    }
  } catch {}
  return null;
}

function readFirstPromptFromTranscript(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const lines = buf.subarray(0, n).toString('utf8').split('\n').slice(0, 10);
    for (const l of lines) {
      if (!l.trim()) continue;
      const rec = JSON.parse(l);
      if (rec?.type === 'USER_INPUT' && rec.content) {
        return stripAgentWrapperTags(rec.content).slice(0, 240);
      }
    }
  } catch {} finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  return '';
}

export const antigravityAdapter = {
  name: 'antigravity',

  async locate(session, env = process.env) {
    const id = session?.nativeId;
    if (!id) return null;
    const root = agyRoot(env);
    const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(file)) return null;

    let meta = {};
    const dbPath = path.join(root, 'conversation_summaries.db');
    if (fs.existsSync(dbPath)) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare('SELECT title, step_count FROM conversation_summaries WHERE conversation_id = ?').get(id);
        if (row) {
          meta = {
            ...(row.title ? { title: row.title } : {}),
            ...(Number.isFinite(row.step_count) ? { stepCount: row.step_count } : {})
          };
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
    }

    return {
      kind: 'jsonl',
      file,
      dir: path.dirname(file),
      watchDir: false,
      voiceChatsFile: path.join(root, 'voice_chats', `${id}.json`),
      meta
    };
  },

  parseVoiceChats(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return [];
    }
    const chats = Array.isArray(raw?.chats) ? raw.chats : (Array.isArray(raw) ? raw : []);
    const items = [];
    for (let ci = 0; ci < chats.length; ci++) {
      const chat = chats[ci];
      const lines = Array.isArray(chat?.lines) ? chat.lines : [];
      const startedMs = parseTsMs(chat?.startedAt) || Date.now();
      const turnId = `agy-vc-turn-${ci}-${startedMs}`;
      for (let li = 0; li < lines.length; li++) {
        const ln = lines[li];
        const text = String(ln?.text || '').trim();
        if (!text) continue;
        const isUser = ln?.role === 'ROLE_USER' || ln?.role === 'user';
        const ts = parseTsMs(ln?.time) || (startedMs + li);
        items.push({
          id: `agy-vc:${ci}:${li}`,
          kind: isUser ? 'user' : 'assistant',
          turn: turnId,
          time: ts,
          text,
          meta: { voice: true, voiceChatIndex: ci, ...(chat?.summary ? { voiceSummary: chat.summary } : {}) }
        });
      }
    }
    return items;
  },

  async listCandidates(cwd = '', sinceMs = 0, env = process.env) {
    const root = agyRoot(env);
    const dbPath = path.join(root, 'conversation_summaries.db');
    const seenIds = new Set();
    const out = [];

    if (fs.existsSync(dbPath)) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db.prepare('SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 200').all();
        for (const r of rows) {
          if (!r?.conversation_id || r.parent_conversation_id) continue;
          const file = path.join(root, 'brain', r.conversation_id, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(file)) continue;
          if (cwd && !matchWorkspaceUris(r.workspace_uris, cwd)) continue;
          const updatedMs = parseTsMs(r.last_modified_time);
          if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs - 2000) continue;
          seenIds.add(r.conversation_id);
          out.push({
            id: r.conversation_id,
            file,
            cwd,
            updatedMs,
            firstPrompt: readFirstPromptFromTranscript(file) || r.title || r.preview || ''
          });
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
    }

    // Fallback scan for dev/test temp homes without SQLite summaries
    const brainRoot = path.join(root, 'brain');
    let dirs;
    try { dirs = await fsp.readdir(brainRoot, { withFileTypes: true }); } catch { dirs = []; }
    for (const d of dirs) {
      if (!d.isDirectory() || seenIds.has(d.name)) continue;
      const file = path.join(brainRoot, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      if (sinceMs > 0 && st.mtimeMs < sinceMs - 2000) continue;
      out.push({
        id: d.name,
        file,
        cwd,
        updatedMs: st.mtimeMs,
        firstPrompt: readFirstPromptFromTranscript(file)
      });
    }

    return out.sort((a, b) => b.updatedMs - a.updatedMs).slice(0, 40);
  },

  createParser({ cwd = '', homeDir = os.homedir(), onUnknownType = null } = {}) {
    let currentTurn = 'turn-0';
    let lastModel = '';
    let seq = 0;
    let pendingQueue = [];
    const seenUnknown = new Set();

    function extractFileFromArgs(inp) {
      if (!inp || typeof inp !== 'object') return '';
      return inp.file_path || inp.TargetFile || inp.AbsolutePath || inp.Path || inp.path || '';
    }

    function push(record, src = { offset: 0, length: 0 }) {
      if (!record || typeof record !== 'object') return [];
      const type = record.type;
      if (!type || typeof type !== 'string') return [];
      if (IGNORED_TYPES.has(type)) return [];

      seq += 1;
      const ops = [];
      const ts = parseTsMs(record.created_at || record.timestamp) || Date.now();
      const baseOrder = Number.isFinite(Number(src?.offset)) ? Number(src.offset) : seq * 10;
      const stepIdx = Number.isFinite(Number(record.step_index)) ? Number(record.step_index) : seq;

      if (type === 'USER_INPUT') {
        pendingQueue = [];
        currentTurn = `agy-turn-${stepIdx}`;
        const rawText = stripAgentWrapperTags(record.content || '');
        const parsedAtt = parseAttachmentBlock(rawText);
        if (!parsedAtt.cleanText && !parsedAtt.attachments.length) return ops;
        const item = {
          id: `agy-u:${stepIdx}`,
          order: baseOrder,
          kind: 'user',
          turn: currentTurn,
          time: ts,
          text: parsedAtt.cleanText,
          attachments: parsedAtt.attachments,
          src,
          stepIndex: stepIdx
        };
        ops.push({ op: 'upsert', item });
        const imgPaths = [
          ...parsedAtt.attachments.map(a => a.path).filter(x => IMAGE_EXT_RE.test(x)),
          ...extractImagePaths(rawText, homeDir, cwd)
        ];
        if (imgPaths.length) {
          ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: [...new Set(imgPaths)], origin: 'attachment', time: ts });
        }
        return ops;
      }

      if (type === 'PLANNER_RESPONSE') {
        if (record.model) lastModel = record.model;
        if (record.model || Number.isFinite(record.input_tokens) || Number.isFinite(record.output_tokens)) {
          ops.push({
            op: 'meta',
            patch: {
              ...(record.model ? { model: record.model } : {}),
              usage: {
                ...(Number.isFinite(record.input_tokens) ? { inputTokens: record.input_tokens } : {}),
                ...(Number.isFinite(record.output_tokens) ? { outputTokens: record.output_tokens } : {})
              }
            }
          });
        }

        let subOrd = 0;
        if (typeof record.thinking === 'string' && record.thinking.trim()) {
          subOrd += 0.1;
          ops.push({
            op: 'upsert',
            item: {
              id: `agy-th:${stepIdx}`,
              order: baseOrder + subOrd,
              kind: 'thinking',
              turn: currentTurn,
              time: ts,
              text: record.thinking.trim(),
              src,
              stepIndex: stepIdx
            }
          });
        }

        const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i] || {};
          const name = tc.name || 'Tool';
          const inp = (tc.args && typeof tc.args === 'object') ? tc.args
            : (tc.arguments && typeof tc.arguments === 'object') ? tc.arguments
              : {};
          const rawFile = extractFileFromArgs(inp);
          subOrd += 0.1;
          const item = {
            id: tc.id || `agy-tool:${stepIdx}:${i}`,
            order: baseOrder + subOrd,
            kind: 'tool',
            turn: currentTurn,
            time: ts,
            src,
            stepIndex: stepIdx,
            tool: {
              callId: tc.id || `agy-tool:${stepIdx}:${i}`,
              name,
              kind: toolKind(name),
              title: toolTitle(name, inp, cwd),
              subtitle: toolSubtitle(name, inp),
              status: 'pending',
              input: truncateInputStrings(inp, 4096),
              ...(rawFile ? { file: relPath(rawFile, cwd, homeDir) } : {}),
              ...(Array.isArray(record.truncated_fields) && record.truncated_fields.includes('tool_calls') ? { truncated: true } : {})
            }
          };
          pendingQueue.push(item);
          ops.push({ op: 'upsert', item });
        }

        if (typeof record.content === 'string' && record.content.trim()) {
          subOrd += 0.1;
          const item = {
            id: `agy-a:${stepIdx}`,
            order: baseOrder + subOrd,
            kind: 'assistant',
            turn: currentTurn,
            time: ts,
            text: record.content,
            ...(lastModel ? { model: lastModel } : {}),
            src,
            stepIndex: stepIdx,
            ...(Array.isArray(record.truncated_fields) && record.truncated_fields.includes('content') ? { truncated: true } : {})
          };
          ops.push({ op: 'upsert', item });
          const imgPaths = extractImagePaths(record.content, homeDir, cwd);
          if (imgPaths.length) {
            ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: imgPaths, origin: 'output-path', time: ts });
          }
        }

        if (record.status === 'DONE' && !toolCalls.length && !pendingQueue.length) {
          subOrd += 0.1;
          ops.push({
            op: 'upsert',
            item: {
              id: `agy-end:${stepIdx}`,
              order: baseOrder + subOrd,
              kind: 'turn-end',
              turn: currentTurn,
              time: ts,
              src,
              meta: { durationMs: 0 }
            }
          });
          ops.push({ op: 'turn-end', turn: currentTurn, durationMs: 0 });
        }
        return ops;
      }

      if (type === 'GENERIC' || type === 'TOOL_RESULT') {
        const statusStr = String(record.status || '');
        const isRunning = /^RUNNING$/i.test(statusStr);
        const isCanceled = /CANCEL|ABORT|INTERRUPT/i.test(statusStr);
        const queued = isRunning ? pendingQueue[0] : pendingQueue.shift();
        const contentStr = typeof record.content === 'string'
          ? record.content
          : (record.content ? JSON.stringify(record.content, null, 2) : '');
        if (queued) {
          const updated = {
            ...queued,
            srcResult: src,
            meta: { ...(queued.meta || {}), resultStepIndex: stepIdx },
            tool: { ...queued.tool }
          };
          const pv = truncatePreview(contentStr, { chars: 2000, lines: 40 });
          updated.tool.status = isRunning
            ? 'pending'
            : isCanceled
              ? 'interrupted'
              : /error|fail/i.test(statusStr)
                ? 'error'
                : 'ok';
          updated.tool.preview = pv.text;
          updated.tool.resultBytes = pv.bytes;
          updated.tool.resultLines = pv.lines;
          updated.tool.truncated = pv.truncated || (Array.isArray(record.truncated_fields) && record.truncated_fields.includes('content'));
          if (!isRunning && !updated.tool.durationMs && updated.time && ts >= updated.time) {
            updated.tool.durationMs = ts - updated.time;
          }
          if (isRunning) {
            pendingQueue[0] = updated;
          }
          ops.push({ op: 'upsert', item: updated });
          const imgPaths = extractImagePaths(contentStr, homeDir, cwd);
          if (imgPaths.length) {
            ops.push({
              op: 'image-paths',
              itemId: updated.id,
              target: 'tool',
              paths: imgPaths,
              origin: 'output-path',
              source: updated.tool.title || updated.tool.name,
              time: ts
            });
          }
        }
        return ops;
      }

      if (type === 'ERROR_MESSAGE') {
        ops.push({
          op: 'upsert',
          item: {
            id: `agy-err:${stepIdx}`,
            order: baseOrder,
            kind: 'system',
            turn: currentTurn,
            time: ts,
            text: String(record.error || record.content || 'Fehler'),
            src,
            meta: { subtype: 'error' }
          }
        });
        return ops;
      }

      if (!seenUnknown.has(type)) {
        seenUnknown.add(type);
        onUnknownType?.(type);
      }
      return ops;
    }

    function getState() {
      return { currentTurn, lastModel, seq, pendingQueue };
    }

    function restoreState(st) {
      if (!st || typeof st !== 'object') return;
      if (st.currentTurn) currentTurn = st.currentTurn;
      if (st.lastModel) lastModel = st.lastModel;
      if (Number.isFinite(st.seq)) seq = st.seq;
      pendingQueue = Array.isArray(st.pendingQueue) ? [...st.pendingQueue] : [];
    }

    return { push, getState, restoreState };
  },

  async loadFull(file, item) {
    if (!item) return null;
    const recMain = readRecordAt(file, item.src);
    const recRes = readRecordAt(file, item.srcResult || item.tool?.srcResult);
    const fullFile = file ? path.join(path.dirname(file), 'transcript_full.jsonl') : '';
    const fullMain = item.stepIndex !== undefined ? findStepInFullFile(fullFile, item.stepIndex) : null;
    const fullRes = item.meta?.resultStepIndex !== undefined ? findStepInFullFile(fullFile, item.meta.resultStepIndex) : null;

    let fullTruncated = false;
    const out = { ...item };
    const mainRec = fullMain || recMain;
    const resRec = fullRes || recRes;

    if (item.kind === 'tool' && item.tool) {
      const tool = { ...item.tool };
      if (resRec && resRec.content !== undefined) {
        const fullOut = typeof resRec.content === 'string' ? resRec.content : JSON.stringify(resRec.content, null, 2);
        const cap = capText(fullOut);
        tool.fullOutput = cap.text;
        if (cap.truncated) fullTruncated = true;
      }
      out.tool = tool;
    } else if (mainRec && (item.kind === 'assistant' || item.kind === 'user' || item.kind === 'thinking')) {
      const fullStr = item.kind === 'thinking'
        ? (mainRec.thinking || item.text || '')
        : (mainRec.content || item.text || '');
      const cap = capText(fullStr);
      out.fullText = cap.text;
      if (cap.truncated) fullTruncated = true;
    }

    const rawCap = capText(JSON.stringify({ record: mainRec, ...(resRec ? { resultRecord: resRec } : {}) }, null, 2));
    out.raw = rawCap.text;
    out.fullTruncated = fullTruncated || rawCap.truncated;
    return out;
  }
};
