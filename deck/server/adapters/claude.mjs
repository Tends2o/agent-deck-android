import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  extractImagePaths, parseAttachmentBlock, parsePatchStat, parseTsMs,
  stripClaudeMeta, toolKind, toolSubtitle, toolTitle, truncateInputStrings, truncatePreview
} from './common.mjs';

const IGNORED_TYPES = new Set([
  'api-request', 'api-request-blob', 'api-request-route', 'api-request-shape',
  'data-flow-records', 'atis-latch', 'session-owner', 'file-history-snapshot',
  'file-history-delta', 'attachment', 'tools-used', 'last-prompt', 'derived-from',
  'summary', 'progress'
]);

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i;

function projectsRoot(env = process.env) {
  const home = env?.HOME || os.homedir();
  const base = env?.DECK_CLAUDE_HOME || path.join(home, '.claude');
  return path.join(base, 'projects');
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const p of content) {
    if (typeof p === 'string') parts.push(p);
    else if (p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string') parts.push(p.text);
  }
  return parts.join('\n');
}

function formatCompactBoundary(record) {
  const meta = record?.compactMetadata;
  const pre = Number(meta?.preTokens);
  const post = Number(meta?.postTokens);
  if (Number.isFinite(pre) && Number.isFinite(post) && pre > 0) {
    const fmt = n => n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
    return `Kontext komprimiert (${fmt(pre)} → ${fmt(post)} Tokens)`;
  }
  return 'Unterhaltung komprimiert';
}

function cloneTool(t) {
  return { ...t };
}

function sanitizeRawForExport(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeRawForExport);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'originalFile') {
      out[k] = typeof v === 'string' ? `[omitted ${Buffer.byteLength(v)} bytes]` : '[omitted]';
    } else if (k === 'data' && typeof v === 'string' && v.length > 512 && obj.type === 'base64') {
      out[k] = `[base64 ${v.length} chars]`;
    } else {
      out[k] = sanitizeRawForExport(v);
    }
  }
  return out;
}

async function readSliceAt(filePath, src) {
  if (!src || !Number.isFinite(src.offset) || !Number.isFinite(src.length) || src.length <= 0) return null;
  const fh = await fsp.open(filePath, 'r');
  try {
    const cap = Math.min(src.length, 16 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(cap);
    const { bytesRead } = await fh.read(buf, 0, cap, src.offset);
    const rawLine = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!rawLine) return null;
    return JSON.parse(rawLine);
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

export const claudeAdapter = {
  name: 'claude',

  async locate(session, env = process.env) {
    const nativeId = session?.nativeId;
    if (!nativeId || !/^[a-zA-Z0-9_-]{4,180}$/.test(nativeId)) return null;
    if (session._claudeFile && fs.existsSync(session._claudeFile)) {
      return { kind: 'jsonl', file: session._claudeFile, dir: path.dirname(session._claudeFile) };
    }
    const root = projectsRoot(env);
    let dirs;
    try {
      dirs = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      return null;
    }
    const targetName = nativeId + '.jsonl';
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(root, d.name);
      const file = path.join(dirPath, targetName);
      try {
        const st = await fsp.stat(file);
        if (st.isFile()) {
          session._claudeFile = file;
          return { kind: 'jsonl', file, dir: dirPath };
        }
      } catch {}
    }
    return null;
  },

  async readFirstUserPrompt(filePath) {
    let fh;
    try {
      fh = await fsp.open(filePath, 'r');
      const buf = Buffer.allocUnsafe(65536);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      let cwd = '';
      let firstPrompt = '';
      let createdMs = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!cwd && typeof rec.cwd === 'string') cwd = rec.cwd;
        if (!createdMs && rec.timestamp) createdMs = parseTsMs(rec.timestamp);
        if (rec.type === 'user' && !rec.isMeta && !rec.isCompactSummary) {
          const content = rec.message?.content;
          if (Array.isArray(content) && content.some(p => p?.type === 'tool_result')) continue;
          const raw = extractTextFromContent(content);
          const stripped = stripClaudeMeta(raw);
          if (stripped.kind === 'text' && stripped.text) {
            firstPrompt = parseAttachmentBlock(stripped.text).cleanText.trim();
            if (firstPrompt) break;
          }
        }
      }
      return { cwd, firstPrompt, createdMs };
    } catch {
      return { cwd: '', firstPrompt: '', createdMs: 0 };
    } finally {
      await fh?.close().catch(() => {});
    }
  },

  async listCandidates(cwd = '', sinceMs = 0, env = process.env) {
    const root = projectsRoot(env);
    let dirs;
    try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch { return []; }
    const candidates = [];
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dirPath = path.join(root, d.name);
      let entries;
      try { entries = await fsp.readdir(dirPath, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        const file = path.join(dirPath, e.name);
        let st;
        try { st = await fsp.stat(file); } catch { continue; }
        if (sinceMs > 0 && st.mtimeMs < sinceMs - 2000) continue;
        const head = await this.readFirstUserPrompt(file);
        if (cwd && head.cwd && head.cwd !== cwd) continue;
        candidates.push({
          id: e.name.slice(0, -6),
          file,
          cwd: head.cwd || cwd,
          updatedMs: st.mtimeMs,
          firstPrompt: head.firstPrompt
        });
      }
    }
    return candidates.sort((a, b) => b.updatedMs - a.updatedMs).slice(0, 30);
  },

  createParser({ cwd = '', homeDir = os.homedir(), onUnknownType = null } = {}) {
    let currentTurn = 'turn-0';
    let lastAgentToolId = null;
    const seenUnknown = new Set();
    const pendingTools = new Map();
    const thinkingCache = new Map();

    function extractFileFromInput(inp) {
      if (!inp || typeof inp !== 'object') return '';
      return inp.file_path || inp.notebook_path || inp.Path || inp.path || '';
    }

    function push(record, src = { offset: 0, length: 0 }) {
      if (!record || typeof record !== 'object') return [];
      const type = record.type;
      if (!type || typeof type !== 'string') return [];

      // „Fertig, wenn …“ (/goal): gesetzt, beendet oder erreicht.
      if (type === 'attachment' && record.attachment?.type === 'goal_status') {
        const g = record.attachment;
        const at = parseTsMs(record.timestamp) || Date.now();
        const condition = String(g.condition || '').slice(0, 4000);
        const reached = g.met === true && !g.sentinel;
        const patch = [{ op: 'meta', patch: { goal: g.met ? null : { condition, since: at } } }];
        if (reached && condition) {
          patch.push({ op: 'upsert', item: { id: `${record.uuid || 'goal:' + src.offset}`, order: Number(src?.offset) || 0, kind: 'system', turn: currentTurn, time: at, text: condition, src, meta: { subtype: 'goal_met' } } });
        }
        return patch;
      }

      if (IGNORED_TYPES.has(type) || type.startsWith('api-request') || type.startsWith('file-history-')) {
        return [];
      }

      const ops = [];
      const ts = parseTsMs(record.timestamp) || Date.now();
      const order = Number(src?.offset) || 0;
      const isSidechain = !!record.isSidechain;
      const parentToolId = isSidechain ? (record.parentToolUseID || lastAgentToolId || null) : null;

      if (type === 'ai-title') {
        if (typeof record.aiTitle === 'string' && record.aiTitle.trim()) {
          ops.push({ op: 'meta', patch: { aiTitle: record.aiTitle.trim() } });
        }
        return ops;
      }
      if (type === 'permission-mode') {
        if (record.permissionMode) ops.push({ op: 'meta', patch: { permissionMode: record.permissionMode } });
        return ops;
      }
      if (type === 'mode') {
        if (record.mode) ops.push({ op: 'meta', patch: { mode: record.mode } });
        return ops;
      }
      if (type === 'cost-state') {
        ops.push({
          op: 'meta',
          patch: {
            cost: {
              totalCostUSD: record.totalCostUSD,
              totalDuration: record.totalDuration,
              modelUsage: record.modelUsage
            }
          }
        });
        return ops;
      }
      if (type === 'queue-operation') {
        ops.push({
          op: 'queue',
          operation: record.operation || 'enqueue',
          content: typeof record.content === 'string' ? record.content : '',
          time: ts
        });
        return ops;
      }

      if (type === 'system') {
        const sub = record.subtype;
        if (sub === 'turn_duration') {
          const item = {
            id: record.uuid || `turn-end:${order}`,
            order,
            kind: 'turn-end',
            turn: currentTurn,
            time: ts,
            text: '',
            src,
            meta: {
              durationMs: Number(record.durationMs) || 0,
              messageCount: Number(record.messageCount) || 0
            }
          };
          ops.push({ op: 'upsert', item });
          ops.push({
            op: 'turn-end',
            turn: currentTurn,
            durationMs: item.meta.durationMs,
            messageCount: item.meta.messageCount
          });
          return ops;
        }
        if (sub === 'compact_boundary') {
          ops.push({
            op: 'upsert',
            item: {
              id: record.uuid || `compact:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: formatCompactBoundary(record),
              src,
              meta: { subtype: 'compact_boundary', compactMetadata: record.compactMetadata || null }
            }
          });
          return ops;
        }
        if (sub === 'local_command') {
          const parsed = stripClaudeMeta(record.content || '');
          const label = parsed.kind === 'command'
            ? `${parsed.command}${parsed.args ? ' ' + parsed.args : ''} ausgeführt`
            : String(record.content || 'Befehl ausgeführt');
          ops.push({
            op: 'upsert',
            item: {
              id: record.uuid || `local-cmd:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: label,
              src,
              meta: {
                subtype: 'local_command',
                ...(parsed.kind === 'command' ? { command: parsed.command, args: parsed.args } : {})
              }
            }
          });
          return ops;
        }
        if (sub === 'informational') {
          ops.push({
            op: 'upsert',
            item: {
              id: record.uuid || `info:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: String(record.content || ''),
              src,
              meta: { subtype: 'informational', level: record.level || 'info', tag: record.tag || '' }
            }
          });
          return ops;
        }
        return ops;
      }

      if (type === 'user') {
        const msg = record.message || {};
        const msgContent = msg.content;
        const hasToolResult = Array.isArray(msgContent) && msgContent.some(p => p && p.type === 'tool_result');

        if (record.isCompactSummary) {
          const rawSummary = extractTextFromContent(msgContent);
          const pv = truncatePreview(rawSummary, { chars: 2000, lines: 40 });
          ops.push({
            op: 'upsert',
            item: {
              id: record.uuid || `compact-summary:${order}`,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: 'Unterhaltung komprimiert',
              src,
              meta: { isCompactSummary: true, summary: pv.text, truncated: pv.truncated }
            }
          });
          return ops;
        }

        if (hasToolResult) {
          for (let i = 0; i < msgContent.length; i++) {
            const part = msgContent[i];
            if (!part || part.type !== 'tool_result') continue;
            const callId = part.tool_use_id || `${record.uuid || order}:result:${i}`;
            const existing = pendingTools.get(callId);
            const toolItem = existing ? { ...existing, tool: cloneTool(existing.tool) } : {
              id: callId,
              order,
              kind: 'tool',
              turn: currentTurn,
              time: ts,
              src,
              ...(isSidechain ? { meta: { sidechain: true, parentToolId } } : {}),
              tool: {
                callId,
                name: 'Tool',
                kind: 'other',
                title: 'Tool',
                subtitle: '',
                input: {},
                status: 'pending'
              }
            };

            const tur = record.toolUseResult;
            const interrupted = Boolean(tur && typeof tur === 'object' && tur.interrupted);
            toolItem.tool.status = part.is_error ? 'error' : interrupted ? 'interrupted' : 'ok';
            toolItem.srcResult = src;

            // Collect raw text from part.content
            let contentText = '';
            const partImages = [];
            if (typeof part.content === 'string') {
              contentText = part.content;
            } else if (Array.isArray(part.content)) {
              const texts = [];
              for (const subPart of part.content) {
                if (typeof subPart === 'string') texts.push(subPart);
                else if (subPart?.type === 'text' && typeof subPart.text === 'string') texts.push(subPart.text);
                else if (subPart?.type === 'image' && subPart.source?.type === 'base64' && subPart.source.data) {
                  partImages.push({
                    data: subPart.source.data,
                    mime: subPart.source.media_type || 'image/png',
                    origin: 'tool-result'
                  });
                }
              }
              contentText = texts.join('\n');
            }

            let previewSource = contentText;
            let imageScanText = contentText;
            const tKind = toolItem.tool.kind;

            if (tKind === 'shell') {
              if (tur && typeof tur === 'object') {
                const stdout = typeof tur.stdout === 'string' ? tur.stdout : '';
                const stderr = typeof tur.stderr === 'string' ? tur.stderr : '';
                if (stderr) {
                  const spv = truncatePreview(stderr, { chars: 1000, lines: 20 });
                  toolItem.tool.stderrPreview = spv.text;
                }
                if (Number.isFinite(tur.exitCode)) toolItem.tool.exitCode = tur.exitCode;
                if (Number.isFinite(tur.durationMs)) toolItem.tool.durationMs = tur.durationMs;
                previewSource = stdout || stderr || contentText;
                imageScanText = [stdout, stderr, contentText].filter(Boolean).join('\n');
              } else if (typeof tur === 'string' && tur) {
                previewSource = tur;
                imageScanText = [tur, contentText].filter(Boolean).join('\n');
              }
            } else if (tKind === 'edit' || tKind === 'write') {
              if (tur && typeof tur === 'object') {
                if (tur.filePath) toolItem.tool.file = tur.filePath;
                if (Array.isArray(tur.structuredPatch) && tur.structuredPatch.length) {
                  toolItem.tool.diff = tur.structuredPatch;
                  toolItem.tool.stat = parsePatchStat(tur.structuredPatch);
                }
                if (!part.is_error && !previewSource) {
                  previewSource = tur.type === 'create' ? 'Datei erstellt' : 'Datei aktualisiert';
                }
              }
              if (toolItem.tool.file && IMAGE_EXT_RE.test(toolItem.tool.file)) {
                ops.push({
                  op: 'image-paths',
                  itemId: toolItem.id,
                  target: 'tool',
                  paths: [toolItem.tool.file],
                  origin: 'output-path',
                  source: toolItem.tool.name,
                  time: ts
                });
              }
            } else if (tKind === 'read') {
              if (tur && typeof tur === 'object' && tur.type === 'image' && tur.file) {
                if (tur.file.filePath) toolItem.tool.file = tur.file.filePath;
                if (tur.file.base64 && !partImages.length) {
                  partImages.push({
                    data: tur.file.base64,
                    mime: tur.file.type || 'image/png',
                    path: tur.file.filePath || toolItem.tool.file,
                    origin: 'tool-result',
                    source: 'Read'
                  });
                } else if (partImages.length && tur.file.filePath) {
                  partImages[0].path = tur.file.filePath;
                  partImages[0].source ||= 'Read';
                }
                previewSource = '';
                imageScanText = '';
              } else if (tur && typeof tur === 'object' && tur.type === 'text' && tur.file) {
                if (tur.file.filePath) toolItem.tool.file = tur.file.filePath;
                toolItem.tool.startLine = Number(tur.file.startLine) || 1;
                toolItem.tool.numLines = Number(tur.file.numLines) || 0;
                toolItem.tool.totalLines = Number(tur.file.totalLines) || 0;
                previewSource = typeof tur.file.content === 'string' ? tur.file.content : contentText;
                imageScanText = previewSource;
              }
            } else if (tKind === 'todo') {
              if (Array.isArray(toolItem.tool.input?.todos)) {
                toolItem.tool.todos = toolItem.tool.input.todos;
              } else if (tur && typeof tur === 'object' && Array.isArray(tur.newTodos)) {
                toolItem.tool.todos = tur.newTodos;
              }
              imageScanText = '';
            } else if (!previewSource && tur && typeof tur === 'object') {
              previewSource = JSON.stringify(sanitizeRawForExport(tur), null, 2);
              imageScanText = previewSource;
            } else if (!previewSource && typeof tur === 'string') {
              previewSource = tur;
              imageScanText = previewSource;
            }

            const pv = truncatePreview(previewSource, { chars: 2000, lines: 40 });
            toolItem.tool.preview = pv.text;
            toolItem.tool.resultBytes = pv.bytes;
            toolItem.tool.resultLines = pv.lines;
            toolItem.tool.truncated = pv.truncated;
            if (!toolItem.tool.durationMs && toolItem.time && ts >= toolItem.time) {
              toolItem.tool.durationMs = ts - toolItem.time;
            }

            pendingTools.delete(callId);
            ops.push({ op: 'upsert', item: toolItem });

            for (const img of partImages) {
              ops.push({
                op: 'blob',
                itemId: toolItem.id,
                target: 'tool',
                data: img.data,
                mime: img.mime,
                ...(img.path ? { path: img.path } : {}),
                origin: img.origin || 'tool-result',
                ...(img.source ? { source: img.source } : {})
              });
            }

            const imgPaths = extractImagePaths(imageScanText, homeDir, cwd);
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

        if (record.isMeta) return ops;

        // Regular user text / images
        const rawText = extractTextFromContent(msgContent);
        const stripped = stripClaudeMeta(rawText);
        const itemId = record.uuid || `user:${order}`;

        if (stripped.kind === 'command') {
          // Ein Befehl mit einem Satz dahinter („/plan Baue …“) ist eine Nachricht des Nutzers.
          const isMessage = !isSidechain && /\s/.test(String(stripped.args || '').trim());
          if (isMessage) currentTurn = itemId;
          ops.push({
            op: 'upsert',
            item: {
              id: itemId,
              order,
              kind: isMessage ? 'user' : 'system',
              turn: currentTurn,
              time: ts,
              text: `${stripped.command}${stripped.args ? ' ' + stripped.args : ''}`,
              src,
              meta: { command: stripped.command, args: stripped.args }
            }
          });
          return ops;
        }
        if (stripped.kind === 'command-stdout') {
          const pv = truncatePreview(stripped.stdout, { chars: 1200, lines: 25 });
          ops.push({
            op: 'upsert',
            item: {
              id: itemId,
              order,
              kind: 'system',
              turn: currentTurn,
              time: ts,
              text: pv.text || 'Befehl ausgeführt',
              src,
              meta: { commandStdout: true, truncated: pv.truncated }
            }
          });
          return ops;
        }

        const { cleanText, attachments } = parseAttachmentBlock(stripped.text);
        const b64Images = Array.isArray(msgContent)
          ? msgContent.filter(p => p?.type === 'image' && p.source?.type === 'base64' && p.source.data)
          : [];

        if (!cleanText && !attachments.length && !b64Images.length) return ops;

        if (!isSidechain) currentTurn = itemId;
        const userItem = {
          id: itemId,
          order,
          kind: 'user',
          turn: currentTurn,
          time: ts,
          text: cleanText,
          src,
          meta: {
            ...(attachments.length ? { attachments } : {}),
            ...(isSidechain ? { sidechain: true, parentToolId } : {})
          }
        };
        ops.push({ op: 'upsert', item: userItem });
        if (!isSidechain) ops.push({ op: 'meta', patch: { spec: null } });

        for (const img of b64Images) {
          ops.push({
            op: 'blob',
            itemId,
            target: 'media',
            data: img.source.data,
            mime: img.source.media_type || 'image/png',
            origin: 'user-paste'
          });
        }
        const attachImgPaths = attachments
          .map(a => a.path)
          .filter(p => IMAGE_EXT_RE.test(p));
        if (attachImgPaths.length) {
          ops.push({
            op: 'image-paths',
            itemId,
            target: 'media',
            paths: attachImgPaths,
            origin: 'upload',
            time: ts
          });
        }
        return ops;
      }

      if (type === 'assistant') {
        const msg = record.message || {};
        const msgId = msg.id || '';
        const metaPatch = {};
        if (msg.model) metaPatch.model = msg.model;
        if (msg.usage) metaPatch.usage = msg.usage;
        const effort = typeof record.effort === 'string' ? record.effort : record.effort?.level;
        if (effort && !isSidechain) metaPatch.effort = String(effort);
        if (Object.keys(metaPatch).length) ops.push({ op: 'meta', patch: metaPatch });

        const blocks = Array.isArray(msg.content)
          ? msg.content
          : (typeof msg.content === 'string' && msg.content ? [{ type: 'text', text: msg.content }] : []);

        for (let i = 0; i < blocks.length; i++) {
          const part = blocks[i];
          if (!part || typeof part !== 'object') continue;

          if (part.type === 'thinking') {
            const id = msgId ? `${msgId}:thinking:${i}` : `${record.uuid || order}:thinking:${i}`;
            const prev = thinkingCache.get(id);
            const rawThinking = typeof part.thinking === 'string' ? part.thinking : '';
            const mergedText = rawThinking || prev?.text || '';
            const durAdd = Number(record.thinkingDurationMs) || 0;
            const prevDur = Number(prev?.meta?.durationMs) || 0;
            const durationMs = prevDur + durAdd;
            const item = {
              id,
              order: prev ? prev.order : order,
              kind: 'thinking',
              turn: currentTurn,
              time: prev ? prev.time : ts,
              text: mergedText,
              src: prev ? prev.src : src,
              meta: {
                redacted: !mergedText,
                ...(durationMs > 0 ? { durationMs } : {}),
                ...(isSidechain ? { sidechain: true, parentToolId } : {})
              }
            };
            thinkingCache.set(id, item);
            ops.push({ op: 'upsert', item });
            continue;
          }

          if (part.type === 'text') {
            const id = msgId ? `${msgId}:text:${i}` : `${record.uuid || order}:text:${i}`;
            const txt = typeof part.text === 'string' ? part.text : '';
            ops.push({
              op: 'upsert',
              item: {
                id,
                order,
                kind: 'assistant',
                turn: currentTurn,
                time: ts,
                text: txt,
                src,
                meta: {
                  ...(msg.model ? { model: msg.model } : {}),
                  ...(msg.stop_reason ? { stopReason: msg.stop_reason } : {}),
                  ...(isSidechain ? { sidechain: true, parentToolId } : {})
                }
              }
            });
            const imgPaths = extractImagePaths(txt, homeDir, cwd);
            if (imgPaths.length) {
              ops.push({
                op: 'image-paths',
                itemId: id,
                target: 'media',
                paths: imgPaths,
                origin: 'markdown',
                time: ts
              });
            }
            continue;
          }

          if (part.type === 'tool_use') {
            const callId = part.id || `${record.uuid || order}:tool:${i}`;
            const rawInput = part.input && typeof part.input === 'object' ? part.input : {};
            const kind = toolKind(part.name);
            const file = extractFileFromInput(rawInput);
            const subtitle = toolSubtitle(part.name, rawInput);
            const tool = {
              callId,
              name: part.name || 'Tool',
              kind,
              title: toolTitle(part.name, rawInput, cwd),
              ...(subtitle ? { subtitle } : {}),
              input: truncateInputStrings(rawInput, 4096),
              status: 'pending',
              ...(file ? { file } : {}),
              ...(kind === 'todo' && Array.isArray(rawInput.todos) ? { todos: rawInput.todos } : {})
            };
            if (kind === 'agent') lastAgentToolId = callId;
            const item = {
              id: callId,
              order,
              kind: 'tool',
              turn: currentTurn,
              time: ts,
              src,
              ...(isSidechain ? { meta: { sidechain: true, parentToolId } } : {}),
              tool
            };
            pendingTools.set(callId, item);
            ops.push({ op: 'upsert', item });
            // Eine fertige Vorgabe (specs/*.md) bietet die App nach der Runde zum Bauen an.
            const spec = !isSidechain && (kind === 'write' || kind === 'edit') && /(?:^|\/)(specs\/[^/]+\.md)$/.exec(file || '');
            if (spec) ops.push({ op: 'meta', patch: { spec: { file, name: spec[1], at: ts } } });
          }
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
        lastAgentToolId,
        pendingTools: [...pendingTools.entries()],
        thinkingCache: [...thinkingCache.entries()]
      };
    }

    function restoreState(st) {
      if (!st || typeof st !== 'object') return;
      if (typeof st.currentTurn === 'string') currentTurn = st.currentTurn;
      if (st.lastAgentToolId) lastAgentToolId = st.lastAgentToolId;
      pendingTools.clear();
      if (Array.isArray(st.pendingTools)) {
        for (const [k, v] of st.pendingTools) pendingTools.set(k, v);
      }
      thinkingCache.clear();
      if (Array.isArray(st.thinkingCache)) {
        for (const [k, v] of st.thinkingCache) thinkingCache.set(k, v);
      }
    }

    return { push, getState, restoreState };
  },

  async loadFull(filePath, item, { maxBytes = 2 * 1024 * 1024 } = {}) {
    if (!item || !filePath) return item || null;
    const [recMain, recRes] = await Promise.all([
      readSliceAt(filePath, item.src),
      item.srcResult ? readSliceAt(filePath, item.srcResult) : Promise.resolve(null)
    ]);

    const out = { ...item };
    let fullTruncated = false;
    const capText = txt => {
      const s = String(txt ?? '');
      if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
      fullTruncated = true;
      return Buffer.from(s, 'utf8').subarray(0, maxBytes).toString('utf8');
    };

    if (item.kind === 'tool' && item.tool) {
      const callId = item.tool.callId;
      const tool = { ...item.tool };
      if (recMain && Array.isArray(recMain.message?.content)) {
        const tu = recMain.message.content.find(p => p?.type === 'tool_use' && p.id === callId);
        if (tu?.input) tool.input = tu.input;
      }
      if (recRes) {
        const tur = recRes.toolUseResult;
        const trPart = Array.isArray(recRes.message?.content)
          ? recRes.message.content.find(p => p?.type === 'tool_result' && p.tool_use_id === callId)
          : null;
        let fullOutput = '';
        if (tool.kind === 'shell' && tur && typeof tur === 'object') {
          fullOutput = String(tur.stdout || '');
          if (tur.stderr) tool.stderr = capText(tur.stderr);
        } else if (tool.kind === 'read' && tur && typeof tur === 'object' && tur.type === 'text' && tur.file) {
          fullOutput = String(tur.file.content || '');
          tool.startLine = Number(tur.file.startLine) || 1;
          tool.numLines = Number(tur.file.numLines) || 0;
          tool.totalLines = Number(tur.file.totalLines) || 0;
        } else if (typeof trPart?.content === 'string') {
          fullOutput = trPart.content;
        } else if (Array.isArray(trPart?.content)) {
          fullOutput = trPart.content.filter(p => p?.type === 'text').map(p => p.text).join('\n');
        } else if (tur && typeof tur === 'object') {
          fullOutput = JSON.stringify(sanitizeRawForExport(tur), null, 2);
        } else if (typeof tur === 'string') {
          fullOutput = tur;
        }
        if (fullOutput) tool.fullOutput = capText(fullOutput);
        if (tur && typeof tur === 'object' && Array.isArray(tur.structuredPatch)) {
          tool.diff = tur.structuredPatch;
        }
      }
      out.tool = tool;
    } else if (item.kind === 'system' && item.meta?.isCompactSummary && recMain) {
      out.fullText = capText(extractTextFromContent(recMain.message?.content));
    } else if (recMain && (item.kind === 'assistant' || item.kind === 'user' || item.kind === 'thinking')) {
      out.fullText = item.text || '';
    }

    const rawObj = {
      record: recMain ? sanitizeRawForExport(recMain) : null,
      ...(recRes ? { resultRecord: sanitizeRawForExport(recRes) } : {})
    };
    out.raw = capText(JSON.stringify(rawObj, null, 2));
    out.fullTruncated = fullTruncated;
    return out;
  }
};
