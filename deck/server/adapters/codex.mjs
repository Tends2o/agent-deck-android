import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  extractImagePaths, parseApplyPatch, parseAttachmentBlock, parsePatchStat,
  parseTsMs, relPath, stripAgentWrapperTags, toolKind, toolSubtitle,
  toolTitle, truncateInputStrings, truncatePreview
} from './common.mjs';

const IGNORED_EVENT_TYPES = new Set([
  'agent_message', 'agent_reasoning', 'user_message',
  'exec_command_begin', 'exec_command_output_delta', 'patch_apply_begin',
  'item_started', 'item_completed', 'mcp_tool_call_begin', 'mcp_tool_call_end',
  'web_search_begin', 'web_search_end', 'turn_started'
]);

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i;

function codexRoot(env = process.env) {
  const home = env?.HOME || os.homedir();
  return env?.DECK_CODEX_HOME || path.join(home, '.codex');
}

function capText(s, max = 512 * 1024) {
  const str = String(s ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  return { text: str.slice(0, max) + '\n… [gekürzt bei 512 KB]', truncated: true };
}

function parseDataUrlImage(urlStr) {
  if (typeof urlStr !== 'string') return null;
  const m = urlStr.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  return { mime: m[1].toLowerCase(), data: m[2].replace(/\s+/g, '') };
}

function extractMessageTextAndMedia(content, homeDir, cwd) {
  if (typeof content === 'string') {
    return { text: content, blobs: [], imgPaths: [] };
  }
  if (!Array.isArray(content)) return { text: '', blobs: [], imgPaths: [] };
  const parts = [];
  const blobs = [];
  const imgPaths = [];
  for (const p of content) {
    if (!p) continue;
    if (typeof p === 'string') {
      parts.push(p);
      continue;
    }
    if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') {
      parts.push(p.text);
    } else if (p.type === 'input_image' || p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : (p.image_url?.url || p.url || '');
      const dataImg = parseDataUrlImage(url);
      if (dataImg) {
        blobs.push(dataImg);
      } else if (url && (url.startsWith('/') || url.startsWith('~/'))) {
        const resolved = url.startsWith('~/') ? path.join(homeDir, url.slice(2)) : url;
        if (IMAGE_EXT_RE.test(resolved)) imgPaths.push(resolved);
      }
    }
  }
  const text = parts.join('\n');
  for (const p of extractImagePaths(text, homeDir, cwd)) {
    if (!imgPaths.includes(p)) imgPaths.push(p);
  }
  return { text, blobs, imgPaths };
}

function parseCodexCommandOutput(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out = typeof raw.output === 'string' ? raw.output : JSON.stringify(raw, null, 2);
    const ec = raw.metadata?.exit_code;
    const durS = raw.metadata?.duration_seconds;
    return {
      text: out,
      exitCode: Number.isFinite(Number(ec)) ? Number(ec) : null,
      durationMs: Number.isFinite(Number(durS)) ? Math.round(Number(durS) * 1000) : null
    };
  }
  if (Array.isArray(raw)) {
    const { text, blobs, imgPaths } = extractMessageTextAndMedia(raw, os.homedir(), '');
    return { text, exitCode: null, durationMs: null, blobs, imgPaths };
  }
  const str = String(raw ?? '').trim();
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object') {
        const out = typeof parsed.output === 'string' ? parsed.output : str;
        const ec = parsed.metadata?.exit_code;
        const durS = parsed.metadata?.duration_seconds;
        return {
          text: out,
          exitCode: Number.isFinite(Number(ec)) ? Number(ec) : null,
          durationMs: Number.isFinite(Number(durS)) ? Math.round(Number(durS) * 1000) : null
        };
      }
    } catch {}
  }
  const ecM = str.match(/^(?:Exit code:|Process exited with code)\s+(-?\d+)/im);
  const wtM = str.match(/^Wall time:\s*([0-9.]+)\s*s/im);
  const outSplit = str.match(/\nOutput:\n([\s\S]*)$/);
  return {
    text: outSplit ? outSplit[1] : str,
    exitCode: ecM ? Number(ecM[1]) : null,
    durationMs: wtM ? Math.round(Number(wtM[1]) * 1000) : null
  };
}

function findRolloutRecursive(dir, threadId) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = findRolloutRecursive(full, threadId);
      if (sub) return sub;
    } else if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(threadId)) {
      return full;
    }
  }
  return null;
}

function collectRolloutsRecursive(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collectRolloutsRecursive(full, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function readJsonlHead(file) {
  let buf = '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.allocUnsafe(24 * 1024);
    const n = fs.readSync(fd, b, 0, b.length, 0);
    buf = b.subarray(0, n).toString('utf8');
  } catch {
    return { id: '', cwd: '', firstPrompt: '' };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
  let id = '';
  let cwd = '';
  let firstPrompt = '';
  for (const line of buf.split('\n').slice(0, 30)) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'session_meta' && rec.payload) {
      id ||= rec.payload.id || '';
      cwd ||= rec.payload.cwd || '';
    } else if (rec.type === 'turn_context' && rec.payload?.cwd) {
      cwd ||= rec.payload.cwd;
    } else if (rec.type === 'response_item' && rec.payload?.type === 'message' && rec.payload.role === 'user' && !firstPrompt) {
      const raw = extractMessageTextAndMedia(rec.payload.content, os.homedir(), cwd).text;
      const clean = stripAgentWrapperTags(raw);
      if (clean) firstPrompt = clean.slice(0, 240);
    }
    if (id && cwd && firstPrompt) break;
  }
  if (!id) {
    const m = path.basename(file, '.jsonl').match(/([0-9a-f]{8}-[0-9a-f-]{12,})$/i);
    id = m ? m[1] : path.basename(file, '.jsonl');
  }
  return { id, cwd, firstPrompt };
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

export const codexAdapter = {
  name: 'codex',

  async locate(session, env = process.env) {
    const id = session?.nativeId;
    if (!id) return null;
    const root = codexRoot(env);
    const dbPath = path.join(root, 'state_5.sqlite');
    let meta = {};
    let filePath = '';

    if (fs.existsSync(dbPath)) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare('SELECT rollout_path, cwd, title, updated_at, model_provider FROM threads WHERE id = ?').get(id);
        if (row?.rollout_path && fs.existsSync(row.rollout_path)) {
          filePath = row.rollout_path;
          meta = {
            ...(row.title ? { title: row.title } : {}),
            ...(row.model_provider ? { modelProvider: row.model_provider } : {})
          };
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
    }

    if (!filePath) {
      filePath = findRolloutRecursive(path.join(root, 'sessions'), id) || '';
    }
    if (!filePath || !fs.existsSync(filePath)) return null;
    return {
      kind: 'jsonl',
      file: filePath,
      dir: path.dirname(filePath),
      watchDir: false,
      meta
    };
  },

  async listCandidates(cwd = '', sinceMs = 0, env = process.env) {
    const root = codexRoot(env);
    const dbPath = path.join(root, 'state_5.sqlite');
    const seenIds = new Set();
    const out = [];

    if (fs.existsSync(dbPath)) {
      let db;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = db.prepare('SELECT id, rollout_path, cwd, title, created_at, updated_at FROM threads ORDER BY updated_at DESC LIMIT 200').all();
        for (const r of rows) {
          if (!r?.id || !r.rollout_path || !fs.existsSync(r.rollout_path)) continue;
          if (cwd && r.cwd && r.cwd !== cwd) continue;
          const updatedMs = parseTsMs(r.updated_at || r.created_at);
          if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs - 2000) continue;
          seenIds.add(r.id);
          const head = readJsonlHead(r.rollout_path);
          out.push({
            id: r.id,
            file: r.rollout_path,
            cwd: r.cwd || head.cwd || cwd,
            updatedMs,
            firstPrompt: head.firstPrompt || r.title || ''
          });
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
    }

    for (const file of collectRolloutsRecursive(path.join(root, 'sessions'))) {
      let st;
      try { st = await fsp.stat(file); } catch { continue; }
      if (sinceMs > 0 && st.mtimeMs < sinceMs - 2000) continue;
      const head = readJsonlHead(file);
      if (!head.id || seenIds.has(head.id)) continue;
      if (cwd && head.cwd && head.cwd !== cwd) continue;
      seenIds.add(head.id);
      out.push({
        id: head.id,
        file,
        cwd: head.cwd || cwd,
        updatedMs: st.mtimeMs,
        firstPrompt: head.firstPrompt
      });
    }

    return out.sort((a, b) => b.updatedMs - a.updatedMs).slice(0, 40);
  },

  createParser({ cwd = '', homeDir = os.homedir(), onUnknownType = null } = {}) {
    let currentTurn = 'turn-0';
    let turnIdx = 0;
    let lastModel = '';
    let activeCwd = cwd;
    let turnStartedAt = 0;
    let turnMsgCount = 0;
    let seq = 0;
    const seenUnknown = new Set();
    const pendingTools = new Map();

    function extractFileFromInput(inp, name) {
      if (typeof inp === 'string' && name?.toLowerCase() === 'apply_patch') {
        return parseApplyPatch(inp).primaryFile || '';
      }
      if (!inp || typeof inp !== 'object') return '';
      if (name?.toLowerCase() === 'apply_patch' && typeof (inp.patch || inp.input || inp.raw) === 'string') {
        const pf = parseApplyPatch(inp.patch || inp.input || inp.raw).primaryFile;
        if (pf) return pf;
      }
      return inp.file_path || inp.Path || inp.path || '';
    }

    function push(record, src = { offset: 0, length: 0 }) {
      if (!record || typeof record !== 'object') return [];
      const type = record.type;
      if (!type || typeof type !== 'string') return [];

      seq += 1;
      const ops = [];
      const ts = parseTsMs(record.timestamp) || Date.now();
      const order = Number(src?.offset) > 0 ? Number(src.offset) : seq;
      const p = record.payload && typeof record.payload === 'object' ? record.payload : {};

      if (type === 'session_meta') {
        if (p.cwd) activeCwd = p.cwd;
        ops.push({
          op: 'meta',
          patch: {
            ...(p.id ? { nativeId: p.id } : {}),
            ...(p.model_provider ? { modelProvider: p.model_provider } : {}),
            ...(p.cli_version ? { cliVersion: p.cli_version } : {}),
            ...(p.cwd ? { cwd: p.cwd } : {})
          }
        });
        return ops;
      }

      if (type === 'turn_context') {
        if (p.cwd) activeCwd = p.cwd;
        if (p.model) lastModel = p.model;
        ops.push({
          op: 'meta',
          patch: {
            ...(p.model ? { model: p.model } : {}),
            ...(p.effort ? { reasoningEffort: p.effort } : {}),
            ...(p.cwd ? { cwd: p.cwd } : {})
          }
        });
        return ops;
      }

      if (type === 'token_usage_record') {
        ops.push({
          op: 'meta',
          patch: {
            usage: {
              inputTokens: p.input_tokens ?? record.input_tokens,
              outputTokens: p.output_tokens ?? record.output_tokens,
              cachedInputTokens: p.cached_input_tokens ?? record.cached_input_tokens,
              reasoningTokens: p.reasoning_output_tokens ?? record.reasoning_output_tokens
            }
          }
        });
        return ops;
      }

      if (type === 'compacted') {
        ops.push({
          op: 'upsert',
          item: {
            id: `cx-cmp:${order}`,
            order,
            kind: 'system',
            turn: currentTurn,
            time: ts,
            text: 'Unterhaltung komprimiert',
            src,
            meta: { isCompactSummary: true }
          }
        });
        return ops;
      }

      if (type === 'event_msg') {
        const sub = p.type;
        if (!sub) return ops;

        if (sub === 'task_started') {
          turnIdx += 1;
          currentTurn = `turn-${p.turn_id || turnIdx}`;
          turnStartedAt = ts;
          turnMsgCount = 0;
          ops.push({ op: 'meta', patch: { turnStartedAt: ts } });
          return ops;
        }

        if (sub === 'task_complete') {
          const durationMs = Number.isFinite(Number(p.duration_ms))
            ? Number(p.duration_ms)
            : (turnStartedAt ? Math.max(0, ts - turnStartedAt) : 0);
          const endItem = {
            id: `cx-end:${p.turn_id || currentTurn}:${order}`,
            order,
            kind: 'turn-end',
            turn: currentTurn,
            time: ts,
            src,
            meta: { durationMs, messageCount: turnMsgCount }
          };
          ops.push({ op: 'upsert', item: endItem });
          ops.push({ op: 'turn-end', turn: currentTurn, durationMs, messageCount: turnMsgCount });
          return ops;
        }

        if (sub === 'turn_aborted') {
          ops.push({
            op: 'upsert',
            item: {
              id: `cx-abort:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: p.reason ? `Unterbrochen (${p.reason})` : 'Unterbrochen',
              src,
              meta: { subtype: 'interrupted', reason: p.reason || '' }
            }
          });
          const endItem = {
            id: `cx-end-abort:${order}`,
            order: order + 0.5,
            kind: 'turn-end',
            turn: currentTurn,
            time: ts,
            src,
            meta: {
              durationMs: turnStartedAt ? Math.max(0, ts - turnStartedAt) : 0,
              messageCount: turnMsgCount,
              interrupted: true
            }
          };
          ops.push({ op: 'upsert', item: endItem });
          ops.push({ op: 'turn-end', turn: currentTurn, durationMs: endItem.meta.durationMs, messageCount: turnMsgCount });
          return ops;
        }

        if (sub === 'token_count') {
          const usage = p.info?.total_token_usage || p.info?.last_token_usage;
          if (usage && typeof usage === 'object') {
            ops.push({
              op: 'meta',
              patch: {
                usage: {
                  inputTokens: usage.input_tokens,
                  outputTokens: usage.output_tokens,
                  cachedInputTokens: usage.cached_input_tokens,
                  reasoningTokens: usage.reasoning_output_tokens,
                  totalTokens: usage.total_tokens
                }
              }
            });
          }
          return ops;
        }

        if (sub === 'context_compacted') {
          ops.push({
            op: 'upsert',
            item: {
              id: `cx-ctx-cmp:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: 'Kontext komprimiert',
              src,
              meta: { isCompactSummary: true }
            }
          });
          return ops;
        }

        if (sub === 'exec_command_end' || sub === 'patch_apply_end') {
          const callId = p.call_id;
          const toolItem = callId ? pendingTools.get(callId) : null;
          if (toolItem) {
            const rawOut = p.aggregated_output || p.formatted_output || [p.stdout, p.stderr].filter(Boolean).join('\n') || '';
            const pv = truncatePreview(rawOut, { chars: 2000, lines: 40 });
            const failed = sub === 'exec_command_end'
              ? (Number.isFinite(Number(p.exit_code)) && Number(p.exit_code) !== 0)
              : (p.success === false);
            toolItem.tool.status = failed ? 'error' : 'ok';
            if (pv.text) {
              toolItem.tool.preview = pv.text;
              toolItem.tool.resultBytes = pv.bytes;
              toolItem.tool.resultLines = pv.lines;
              toolItem.tool.truncated = pv.truncated;
            }
            if (p.stderr) toolItem.tool.stderr = truncatePreview(p.stderr, { chars: 1200, lines: 25 }).text;
            toolItem.tool.srcResult = src;
            if (!toolItem.tool.durationMs && toolItem.time && ts >= toolItem.time) {
              toolItem.tool.durationMs = ts - toolItem.time;
            }
            pendingTools.delete(callId);
            ops.push({ op: 'upsert', item: toolItem });
            const imgPaths = extractImagePaths(rawOut, homeDir, activeCwd);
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
          }
          return ops;
        }

        if (IGNORED_EVENT_TYPES.has(sub)) return ops;
        return ops;
      }

      if (type === 'response_item') {
        const sub = p.type;
        if (!sub) return ops;

        if (sub === 'message') {
          if (p.role === 'developer' || p.role === 'system') return ops;
          if (p.role === 'user') {
            const ext = extractMessageTextAndMedia(p.content, homeDir, activeCwd);
            const unwrapped = stripAgentWrapperTags(ext.text);
            if (!unwrapped && !ext.blobs.length && !ext.imgPaths.length) return ops;
            const parsedAtt = parseAttachmentBlock(unwrapped);
            if (!parsedAtt.cleanText && !parsedAtt.attachments.length && !ext.blobs.length && !ext.imgPaths.length) {
              return ops;
            }
            turnMsgCount += 1;
            const item = {
              id: `cx-u:${order}`,
              order,
              kind: 'user',
              turn: currentTurn,
              time: ts,
              text: parsedAtt.cleanText,
              attachments: parsedAtt.attachments,
              src
            };
            ops.push({ op: 'upsert', item });
            for (const b of ext.blobs) {
              ops.push({ op: 'blob', itemId: item.id, target: 'item', data: b.data, mime: b.mime, origin: 'input-image', time: ts });
            }
            const attImgs = parsedAtt.attachments.map(a => a.path).filter(x => IMAGE_EXT_RE.test(x));
            const allImgs = [...new Set([...attImgs, ...ext.imgPaths])];
            if (allImgs.length) {
              ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: allImgs, origin: 'attachment', time: ts });
            }
            return ops;
          }

          if (p.role === 'assistant') {
            const ext = extractMessageTextAndMedia(p.content, homeDir, activeCwd);
            if (!ext.text.trim() && !ext.blobs.length && !ext.imgPaths.length) return ops;
            turnMsgCount += 1;
            const item = {
              id: `cx-a:${order}`,
              order,
              kind: 'assistant',
              turn: currentTurn,
              time: ts,
              text: ext.text,
              ...(lastModel ? { model: lastModel } : {}),
              src
            };
            ops.push({ op: 'upsert', item });
            for (const b of ext.blobs) {
              ops.push({ op: 'blob', itemId: item.id, target: 'item', data: b.data, mime: b.mime, origin: 'assistant-image', time: ts });
            }
            if (ext.imgPaths.length) {
              ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: ext.imgPaths, origin: 'output-path', time: ts });
            }
            return ops;
          }
          return ops;
        }

        if (sub === 'reasoning') {
          const texts = [];
          for (const s of p.summary || []) {
            if (s?.text) texts.push(s.text);
          }
          if (!texts.length && Array.isArray(p.content)) {
            for (const c of p.content) {
              if (c?.text) texts.push(c.text);
            }
          }
          const combined = texts.join('\n').trim();
          if (combined) {
            turnMsgCount += 1;
            ops.push({
              op: 'upsert',
              item: {
                id: `cx-t:${order}`,
                order,
                kind: 'thinking',
                turn: currentTurn,
                time: ts,
                text: combined,
                src
              }
            });
          }
          return ops;
        }

        if (sub === 'function_call' || sub === 'custom_tool_call') {
          const callId = p.call_id || `cx-call:${order}`;
          const name = p.name || 'Tool';
          const rawArgs = sub === 'custom_tool_call' ? p.input : p.arguments;
          let inputObj = {};
          let parsedPatch = null;

          if (name.toLowerCase() === 'apply_patch') {
            const patchText = typeof rawArgs === 'string' ? rawArgs : (rawArgs?.patch || rawArgs?.input || '');
            parsedPatch = parseApplyPatch(patchText);
            inputObj = { patch: patchText };
          } else if (typeof rawArgs === 'string') {
            try { inputObj = JSON.parse(rawArgs); } catch { inputObj = { raw: rawArgs }; }
          } else if (rawArgs && typeof rawArgs === 'object') {
            inputObj = rawArgs;
          }

          const rawFile = extractFileFromInput(inputObj, name);
          const item = {
            id: callId,
            order,
            kind: 'tool',
            turn: currentTurn,
            time: ts,
            src,
            tool: {
              callId,
              name,
              kind: toolKind(name),
              title: parsedPatch?.primaryFile ? relPath(parsedPatch.primaryFile, activeCwd) : toolTitle(name, inputObj, activeCwd),
              subtitle: toolSubtitle(name, inputObj),
              status: p.status === 'failed' ? 'error' : 'pending',
              input: truncateInputStrings(inputObj, 4096),
              ...(rawFile ? { file: relPath(rawFile, activeCwd, homeDir) } : {}),
              ...(parsedPatch?.hunks?.length ? { diff: parsedPatch.hunks, ...(parsedPatch.stat ? { stat: parsedPatch.stat } : {}) } : {})
            }
          };
          pendingTools.set(callId, item);
          turnMsgCount += 1;
          ops.push({ op: 'upsert', item });
          return ops;
        }

        if (sub === 'function_call_output' || sub === 'custom_tool_call_output') {
          const callId = p.call_id || `cx-res:${order}`;
          const parsedOut = parseCodexCommandOutput(p.output);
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
                name: 'Tool',
                kind: 'other',
                title: 'Tool-Ausgabe',
                subtitle: '',
                status: 'ok'
              }
            };
          } else {
            toolItem = { ...toolItem, tool: { ...toolItem.tool }, srcResult: src };
          }

          const isErr = (parsedOut.exitCode !== null && parsedOut.exitCode !== 0) || !!p.is_error;
          toolItem.tool.status = isErr ? 'error' : 'ok';
          const pv = truncatePreview(parsedOut.text, { chars: 2000, lines: 40 });
          toolItem.tool.preview = pv.text;
          toolItem.tool.resultBytes = pv.bytes;
          toolItem.tool.resultLines = pv.lines;
          toolItem.tool.truncated = pv.truncated;
          if (parsedOut.durationMs !== null) toolItem.tool.durationMs = parsedOut.durationMs;
          else if (!toolItem.tool.durationMs && toolItem.time && ts >= toolItem.time) toolItem.tool.durationMs = ts - toolItem.time;
          if (toolItem.tool.diff && !toolItem.tool.stat) {
            const st = parsePatchStat(toolItem.tool.diff);
            if (st) toolItem.tool.stat = st;
          }

          pendingTools.delete(callId);
          ops.push({ op: 'upsert', item: toolItem });

          for (const b of parsedOut.blobs || []) {
            ops.push({ op: 'blob', itemId: toolItem.id, target: 'tool', data: b.data, mime: b.mime, origin: 'tool-result', source: toolItem.tool.title || toolItem.tool.name });
          }
          const imgs = new Set([...(parsedOut.imgPaths || []), ...extractImagePaths(parsedOut.text, homeDir, activeCwd)]);
          if (imgs.size) {
            ops.push({
              op: 'image-paths',
              itemId: toolItem.id,
              target: 'tool',
              paths: [...imgs],
              origin: 'output-path',
              source: toolItem.tool.title || toolItem.tool.name,
              time: ts
            });
          }
          return ops;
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
      return {
        currentTurn,
        turnIdx,
        lastModel,
        activeCwd,
        turnStartedAt,
        turnMsgCount,
        seq,
        pendingTools: [...pendingTools.entries()]
      };
    }

    function restoreState(st) {
      if (!st || typeof st !== 'object') return;
      if (st.currentTurn) currentTurn = st.currentTurn;
      if (Number.isFinite(st.turnIdx)) turnIdx = st.turnIdx;
      if (st.lastModel) lastModel = st.lastModel;
      if (st.activeCwd) activeCwd = st.activeCwd;
      if (Number.isFinite(st.turnStartedAt)) turnStartedAt = st.turnStartedAt;
      if (Number.isFinite(st.turnMsgCount)) turnMsgCount = st.turnMsgCount;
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

    if (item.kind === 'tool' && item.tool) {
      const tool = { ...item.tool };
      const pMain = recMain?.payload;
      if (pMain) {
        const rawArgs = pMain.type === 'custom_tool_call' ? pMain.input : pMain.arguments;
        if (typeof rawArgs === 'string') {
          try { tool.input = JSON.parse(rawArgs); } catch { tool.input = { raw: rawArgs }; }
        } else if (rawArgs && typeof rawArgs === 'object') {
          tool.input = rawArgs;
        }
      }
      const pRes = recRes?.payload;
      if (pRes && (pRes.output !== undefined || pRes.aggregated_output !== undefined)) {
        const parsedOut = pRes.type === 'exec_command_end' || pRes.type === 'patch_apply_end'
          ? { text: pRes.aggregated_output || pRes.formatted_output || pRes.stdout || '' }
          : parseCodexCommandOutput(pRes.output);
        if (parsedOut.text) {
          const cap = capText(parsedOut.text);
          tool.fullOutput = cap.text;
          if (cap.truncated) fullTruncated = true;
        }
      }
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
