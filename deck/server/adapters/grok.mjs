import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  extractImagePaths, parseAttachmentBlock, parseTsMs, relPath,
  toolKind, toolSubtitle, toolTitle, truncateInputStrings, truncatePreview
} from './common.mjs';

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i;

function grokRoot(env = process.env) {
  const home = env?.HOME || os.homedir();
  return env?.DECK_GROK_HOME || path.join(home, '.grok');
}

function capText(s, max = 512 * 1024) {
  const str = String(s ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  return { text: str.slice(0, max) + '\n… [gekürzt bei 512 KB]', truncated: true };
}

function extractGrokText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (typeof c === 'string') parts.push(c);
    else if (c && typeof c === 'object') {
      if (typeof c.text === 'string') parts.push(c.text);
      else if (typeof c.content === 'string') parts.push(c.content);
    }
  }
  return parts.join('\n');
}

function findSessionDirForId(sessionsDir, id) {
  const direct = path.join(sessionsDir, id, 'chat_history.jsonl');
  if (fs.existsSync(direct)) return path.join(sessionsDir, id);
  let buckets;
  try { buckets = fs.readdirSync(sessionsDir, { withFileTypes: true }); } catch { return null; }
  for (const b of buckets) {
    if (!b.isDirectory()) continue;
    const nested = path.join(sessionsDir, b.name, id);
    if (fs.existsSync(path.join(nested, 'chat_history.jsonl'))) return nested;
  }
  return null;
}

function readSummaryMeta(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    return {
      raw,
      cwd: raw?.info?.cwd || '',
      title: raw?.title || raw?.session_summary || '',
      model: raw?.current_model_id || '',
      reasoningEffort: raw?.reasoning_effort || '',
      updatedMs: parseTsMs(raw?.updated_at)
    };
  } catch {
    return { raw: null, cwd: '', title: '', model: '', reasoningEffort: '', updatedMs: 0 };
  }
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

function readFirstPrompt(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n').slice(0, 12)) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      if (rec?.type === 'user') {
        const txt = extractGrokText(rec.content).trim();
        if (txt) return txt.slice(0, 240);
      }
    }
  } catch {} finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  return '';
}

export const grokAdapter = {
  name: 'grok',

  async locate(session, env = process.env) {
    const id = session?.nativeId;
    if (!id) return null;
    const sessionsDir = path.join(grokRoot(env), 'sessions');
    const dir = findSessionDirForId(sessionsDir, id);
    if (!dir) return null;
    const file = path.join(dir, 'chat_history.jsonl');
    const s = readSummaryMeta(dir);
    return {
      kind: 'jsonl',
      file,
      dir,
      watchDir: false,
      meta: {
        ...(s.model ? { model: s.model } : {}),
        ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
        ...(s.title ? { title: s.title } : {})
      }
    };
  },

  async listCandidates(cwd = '', sinceMs = 0, env = process.env) {
    const sessionsDir = path.join(grokRoot(env), 'sessions');
    let level1;
    try { level1 = await fsp.readdir(sessionsDir, { withFileTypes: true }); } catch { return []; }
    const dirs = [];
    for (const d of level1) {
      if (!d.isDirectory()) continue;
      const p1 = path.join(sessionsDir, d.name);
      if (fs.existsSync(path.join(p1, 'chat_history.jsonl'))) {
        dirs.push({ id: d.name, dir: p1 });
      } else {
        let level2;
        try { level2 = await fsp.readdir(p1, { withFileTypes: true }); } catch { continue; }
        for (const d2 of level2) {
          if (!d2.isDirectory()) continue;
          const p2 = path.join(p1, d2.name);
          if (fs.existsSync(path.join(p2, 'chat_history.jsonl'))) {
            dirs.push({ id: d2.name, dir: p2 });
          }
        }
      }
    }

    const candidates = [];
    for (const entry of dirs) {
      const file = path.join(entry.dir, 'chat_history.jsonl');
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      const sum = readSummaryMeta(entry.dir);
      const updatedMs = sum.updatedMs || st.mtimeMs;
      if (sinceMs > 0 && updatedMs < sinceMs - 2000) continue;
      if (cwd && sum.cwd && sum.cwd !== cwd) continue;
      candidates.push({
        id: entry.id,
        file,
        cwd: sum.cwd || cwd,
        updatedMs,
        firstPrompt: sum.title || readFirstPrompt(file)
      });
    }
    return candidates.sort((a, b) => b.updatedMs - a.updatedMs).slice(0, 40);
  },

  createParser({ cwd = '', homeDir = os.homedir(), onUnknownType = null } = {}) {
    let currentTurn = 'turn-0';
    let turnIdx = 0;
    let lastModel = '';
    let seq = 0;
    const seenUnknown = new Set();
    const pendingTools = new Map();

    function extractFileFromInput(inp) {
      if (!inp || typeof inp !== 'object') return '';
      return inp.file_path || inp.Path || inp.path || '';
    }

    function push(record, src = { offset: 0, length: 0 }) {
      if (!record || typeof record !== 'object') return [];
      const type = record.type;
      if (!type || typeof type !== 'string') return [];
      if (type === 'system') return [];

      seq += 1;
      const ops = [];
      const ts = parseTsMs(record.timestamp || record.created_at) || Date.now();
      const order = Number(src?.offset) > 0 ? Number(src.offset) : seq * 10;

      if (type === 'user') {
        const rawText = extractGrokText(record.content).trim();
        if (record.synthetic_reason && !rawText) return ops;
        const parsedAtt = parseAttachmentBlock(rawText);
        if (!parsedAtt.cleanText && !parsedAtt.attachments.length) return ops;
        turnIdx += 1;
        currentTurn = `grok-turn-${turnIdx}`;
        const item = {
          id: record.id || `gk-u:${order}`,
          order,
          kind: 'user',
          turn: currentTurn,
          time: ts,
          text: parsedAtt.cleanText,
          attachments: parsedAtt.attachments,
          src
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

      if (type === 'reasoning') {
        let texts = [];
        if (Array.isArray(record.summary)) {
          texts = record.summary.map(s => s?.text || (typeof s === 'string' ? s : '')).filter(Boolean);
        }
        const rawText = texts.length ? texts.join('\n') : extractGrokText(record.content || record.text || '');
        if (rawText.trim()) {
          ops.push({
            op: 'upsert',
            item: {
              id: record.id || `gk-t:${order}`,
              order,
              kind: 'thinking',
              turn: currentTurn,
              time: ts,
              text: rawText.trim(),
              src
            }
          });
        }
        return ops;
      }

      if (type === 'assistant') {
        const mdl = record.model_id || record.model || '';
        if (mdl && mdl !== lastModel) {
          lastModel = mdl;
          ops.push({ op: 'meta', patch: { model: mdl } });
        }

        let subOrd = 0;
        const inlineThink = extractGrokText(record.thinking || record.reasoning || '').trim();
        if (inlineThink) {
          subOrd += 0.1;
          ops.push({
            op: 'upsert',
            item: {
              id: `gk-at:${order}`,
              order: order + subOrd,
              kind: 'thinking',
              turn: currentTurn,
              time: ts,
              text: inlineThink,
              src
            }
          });
        }

        const txt = extractGrokText(record.content);
        if (txt.trim()) {
          subOrd += 0.1;
          const item = {
            id: record.id || `gk-a:${order}`,
            order: order + subOrd,
            kind: 'assistant',
            turn: currentTurn,
            time: ts,
            text: txt,
            ...(lastModel ? { model: lastModel } : {}),
            src
          };
          ops.push({ op: 'upsert', item });
          const imgPaths = extractImagePaths(txt, homeDir, cwd);
          if (imgPaths.length) {
            ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: imgPaths, origin: 'output-path', time: ts });
          }
        }

        const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i] || {};
          const callId = tc.id || `gk-call:${order}:${i}`;
          const name = tc.function?.name || tc.name || 'Tool';
          const rawArgs = tc.function?.arguments ?? tc.arguments ?? tc.input ?? {};
          let inputObj = {};
          if (typeof rawArgs === 'string') {
            try { inputObj = JSON.parse(rawArgs); } catch { inputObj = { raw: rawArgs }; }
          } else if (rawArgs && typeof rawArgs === 'object') {
            inputObj = rawArgs;
          }
          const rawFile = extractFileFromInput(inputObj);
          subOrd += 0.1;
          const toolItem = {
            id: callId,
            order: order + subOrd,
            kind: 'tool',
            turn: currentTurn,
            time: ts,
            src,
            tool: {
              callId,
              name,
              kind: toolKind(name),
              title: toolTitle(name, inputObj, cwd),
              subtitle: toolSubtitle(name, inputObj),
              status: 'pending',
              input: truncateInputStrings(inputObj, 4096),
              ...(rawFile ? { file: relPath(rawFile, cwd, homeDir) } : {})
            }
          };
          pendingTools.set(callId, toolItem);
          ops.push({ op: 'upsert', item: toolItem });
        }

        if (!toolCalls.length && !pendingTools.size) {
          subOrd += 0.1;
          ops.push({
            op: 'upsert',
            item: {
              id: `gk-end:${order}`,
              order: order + subOrd,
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

      if (type === 'tool_result' || type === 'tool') {
        const callId = record.tool_call_id || record.call_id || `gk-res:${order}`;
        const contentStr = extractGrokText(record.content);
        let toolItem = pendingTools.get(callId);
        if (!toolItem) {
          toolItem = {
            id: callId,
            order,
            kind: 'tool',
            turn: currentTurn,
            time: ts,
            src,
            tool: {
              callId,
              name: record.name || 'Tool',
              kind: toolKind(record.name || 'Tool'),
              title: record.name || 'Tool-Ausgabe',
              subtitle: '',
              status: 'ok'
            }
          };
        } else {
          toolItem = { ...toolItem, tool: { ...toolItem.tool }, srcResult: src };
        }
        const isErr = !!record.is_error || /^error:/i.test(contentStr.trim());
        const pv = truncatePreview(contentStr, { chars: 2000, lines: 40 });
        toolItem.tool.status = isErr ? 'error' : 'ok';
        toolItem.tool.preview = pv.text;
        toolItem.tool.resultBytes = pv.bytes;
        toolItem.tool.resultLines = pv.lines;
        toolItem.tool.truncated = pv.truncated;
        if (!toolItem.tool.durationMs && toolItem.time && ts >= toolItem.time) {
          toolItem.tool.durationMs = ts - toolItem.time;
        }
        pendingTools.delete(callId);
        ops.push({ op: 'upsert', item: toolItem });

        const imgPaths = extractImagePaths(contentStr, homeDir, cwd);
        if (imgPaths.length) {
          ops.push({
            op: 'image-paths',
            itemId: toolItem.id,
            target: 'tool',
            paths: imgPaths,
            origin: 'output-path',
            source: toolItem.tool.title || toolItem.tool.name,
            time: ts
          });
        }
        return ops;
      }

      if (!seenUnknown.has(type)) {
        seenUnknown.add(type);
        onUnknownType?.(type);
      }
      return ops;
    }

    function getState() {
      return { currentTurn, turnIdx, lastModel, seq, pendingTools: [...pendingTools.entries()] };
    }

    function restoreState(st) {
      if (!st || typeof st !== 'object') return;
      if (st.currentTurn) currentTurn = st.currentTurn;
      if (Number.isFinite(st.turnIdx)) turnIdx = st.turnIdx;
      if (st.lastModel) lastModel = st.lastModel;
      if (Number.isFinite(st.seq)) seq = st.seq;
      pendingTools.clear();
      if (Array.isArray(st.pendingTools)) {
        for (const [k, v] of st.pendingTools) {
          if (k && v) pendingTools.set(k, v);
        }
      }
    }

    return { push, getState, restoreState };
  },

  async loadFull(file, item) {
    if (!item) return null;
    const recMain = readRecordAt(file, item.src);
    const recRes = readRecordAt(file, item.srcResult || item.tool?.srcResult);
    let fullTruncated = false;
    const out = { ...item };

    if (item.kind === 'tool' && item.tool && recRes) {
      const tool = { ...item.tool };
      const cap = capText(extractGrokText(recRes.content));
      tool.fullOutput = cap.text;
      if (cap.truncated) fullTruncated = true;
      out.tool = tool;
    } else if (recMain && (item.kind === 'assistant' || item.kind === 'user' || item.kind === 'thinking')) {
      const cap = capText(item.text || '');
      out.fullText = cap.text;
      if (cap.truncated) fullTruncated = true;
    }

    const rawCap = capText(JSON.stringify({ record: recMain, ...(recRes ? { resultRecord: recRes } : {}) }, null, 2));
    out.raw = rawCap.text;
    out.fullTruncated = fullTruncated || rawCap.truncated;
    return out;
  }
};
