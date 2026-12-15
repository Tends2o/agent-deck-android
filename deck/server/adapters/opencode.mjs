import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  extractImagePaths, parseApplyPatch, parseAttachmentBlock, parseTsMs,
  relPath, toolKind, toolSubtitle, toolTitle, truncateInputStrings, truncatePreview
} from './common.mjs';

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif)$/i;

function opencodeDbPath(env = process.env) {
  const home = env?.HOME || os.homedir();
  return env?.DECK_OPENCODE_DB || path.join(home, '.local', 'share', 'opencode', 'opencode.db');
}

function capText(s, max = 512 * 1024) {
  const str = String(s ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  return { text: str.slice(0, max) + '\n… [gekürzt bei 512 KB]', truncated: true };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withReadOnlyDb(dbPath, fn) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      return fn(db);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const isBusy = err?.code === 'SQLITE_BUSY' || /database is locked/i.test(msg);
      if (isBusy && attempt < 3) {
        await sleep(200);
        continue;
      }
      throw err;
    } finally {
      try { db?.close(); } catch {}
    }
  }
  throw lastErr;
}

function safeJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function computeOrder(timeCreated, rowid) {
  const t = parseTsMs(timeCreated) || Date.now();
  return t * 100 + (Math.max(0, Number(rowid) || 0) % 100);
}

export const opencodeAdapter = {
  name: 'opencode',
  kind: 'sqlite',

  async locate(session, env = process.env) {
    const id = session?.nativeId;
    if (!id) return null;
    const dbPath = opencodeDbPath(env);
    if (!fs.existsSync(dbPath)) return null;
    try {
      const row = await withReadOnlyDb(dbPath, db =>
        db.prepare('SELECT id, directory, title, time_updated FROM session WHERE id = ?').get(id)
      );
      if (!row) return null;
      return {
        kind: 'sqlite',
        dbPath,
        sessionId: row.id,
        watchDir: false,
        meta: {
          ...(row.title ? { title: row.title } : {}),
          ...(row.directory ? { cwd: row.directory } : {})
        }
      };
    } catch {
      return null;
    }
  },

  async listCandidates(cwd = '', sinceMs = 0, env = process.env) {
    const dbPath = opencodeDbPath(env);
    if (!fs.existsSync(dbPath)) return [];
    try {
      return await withReadOnlyDb(dbPath, db => {
        const rows = db.prepare(
          'SELECT id, directory, title, time_created, time_updated, parent_id FROM session WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 200'
        ).all();
        const out = [];
        const firstMsgStmt = db.prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, rowid ASC LIMIT 4');
        const firstPartStmt = db.prepare('SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, rowid ASC LIMIT 4');

        for (const r of rows) {
          if (!r?.id) continue;
          if (cwd && r.directory && r.directory !== cwd) continue;
          const updatedMs = parseTsMs(r.time_updated || r.time_created);
          if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs - 2000) continue;

          let firstPrompt = '';
          try {
            const msgs = firstMsgStmt.all(r.id);
            for (const m of msgs) {
              const md = safeJson(m.data);
              if (md.role === 'user') {
                const parts = firstPartStmt.all(m.id);
                const txt = parts.map(p => safeJson(p.data)).find(pd => pd.type === 'text' && pd.text)?.text || '';
                if (txt) { firstPrompt = txt.trim().slice(0, 240); break; }
              }
            }
          } catch {}

          out.push({
            id: r.id,
            file: dbPath,
            cwd: r.directory || cwd,
            updatedMs,
            firstPrompt: firstPrompt || r.title || ''
          });
        }
        return out.slice(0, 40);
      }) || [];
    } catch {
      return [];
    }
  },

  createPoller({ dbPath, sessionId, cwd = '', homeDir = os.homedir(), onUnknownType = null } = {}) {
    let lastMsgUpdated = 0;
    let lastPartUpdated = 0;
    let lastModel = '';
    const msgCache = new Map();
    const partSeen = new Map();
    const msgTurnMap = new Map();
    const seenUnknown = new Set();

    async function poll() {
      const snap = await withReadOnlyDb(dbPath, db => {
        const msgs = db.prepare(
          'SELECT rowid, id, time_created, time_updated, data FROM message WHERE session_id = ? AND time_updated >= ? ORDER BY time_created ASC, rowid ASC'
        ).all(sessionId, lastMsgUpdated);
        const parts = db.prepare(
          'SELECT rowid, id, message_id, time_created, time_updated, data FROM part WHERE session_id = ? AND time_updated >= ? ORDER BY time_created ASC, rowid ASC'
        ).all(sessionId, lastPartUpdated);
        return { msgs, parts };
      });
      if (!snap) return [];

      const ops = [];

      for (const m of snap.msgs) {
        const upd = Number(m.time_updated) || 0;
        if (upd > lastMsgUpdated) lastMsgUpdated = upd;
        const d = safeJson(m.data);
        const prev = msgCache.get(m.id);
        const info = {
          role: d.role || 'assistant',
          timeCreated: parseTsMs(m.time_created) || Date.now(),
          modelID: d.modelID || d.model?.modelID || '',
          providerID: d.providerID || d.model?.providerID || '',
          tokens: d.tokens || null,
          cost: d.cost ?? null
        };
        msgCache.set(m.id, info);
        if (!prev || prev.modelID !== info.modelID) {
          if (info.modelID && info.modelID !== lastModel) {
            lastModel = info.modelID;
            ops.push({ op: 'meta', patch: { model: lastModel } });
          }
        }
      }

      for (const p of snap.parts) {
        const upd = Number(p.time_updated) || 0;
        if (upd > lastPartUpdated) lastPartUpdated = upd;
        if (partSeen.get(p.id) === upd && upd > 0) continue;
        partSeen.set(p.id, upd || 1);

        const d = safeJson(p.data);
        const typ = d.type;
        if (!typ) continue;

        const msg = msgCache.get(p.message_id) || { role: 'assistant', timeCreated: parseTsMs(p.time_created) || Date.now() };
        const ts = parseTsMs(p.time_created) || msg.timeCreated || Date.now();
        const order = computeOrder(p.time_created || msg.timeCreated, p.rowid);
        const turn = msgTurnMap.get(p.message_id) || `oc-msg-${p.message_id}`;
        const src = { dbPath, partId: p.id, messageId: p.message_id };

        if (typ === 'step-start') {
          msgTurnMap.set(p.message_id, d.id || `oc-turn-${p.message_id}`);
          continue;
        }

        if (typ === 'step-finish') {
          if (d.tokens || Number.isFinite(d.cost)) {
            ops.push({
              op: 'meta',
              patch: {
                ...(Number.isFinite(d.cost) ? { cost: { totalCostUSD: d.cost } } : {}),
                ...(d.tokens ? {
                  usage: {
                    inputTokens: d.tokens.input,
                    outputTokens: d.tokens.output,
                    reasoningTokens: d.tokens.reasoning,
                    cachedInputTokens: d.tokens.cache?.read
                  }
                } : {})
              }
            });
          }
          ops.push({
            op: 'upsert',
            item: {
              id: `oc-end:${p.id}`,
              order,
              kind: 'turn-end',
              turn,
              time: ts,
              src,
              meta: { durationMs: 0 }
            }
          });
          ops.push({ op: 'turn-end', turn, durationMs: 0 });
          continue;
        }

        if (typ === 'text') {
          const rawText = String(d.text || '');
          if (!rawText.trim()) continue;
          if (msg.role === 'user') {
            const parsedAtt = parseAttachmentBlock(rawText);
            const item = {
              id: `oc:${p.id}`,
              order,
              kind: 'user',
              turn,
              time: ts,
              text: parsedAtt.cleanText,
              attachments: parsedAtt.attachments,
              src
            };
            ops.push({ op: 'upsert', item });
            const imgs = [
              ...parsedAtt.attachments.map(a => a.path).filter(x => IMAGE_EXT_RE.test(x)),
              ...extractImagePaths(rawText, homeDir, cwd)
            ];
            if (imgs.length) {
              ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: [...new Set(imgs)], origin: 'attachment', time: ts });
            }
          } else {
            const item = {
              id: `oc:${p.id}`,
              order,
              kind: 'assistant',
              turn,
              time: ts,
              text: rawText,
              ...(msg.modelID || lastModel ? { model: msg.modelID || lastModel } : {}),
              src
            };
            ops.push({ op: 'upsert', item });
            const imgs = extractImagePaths(rawText, homeDir, cwd);
            if (imgs.length) {
              ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: imgs, origin: 'output-path', time: ts });
            }
          }
          continue;
        }

        if (typ === 'reasoning') {
          const txt = String(d.text || '').trim();
          if (!txt) continue;
          ops.push({
            op: 'upsert',
            item: {
              id: `oc:${p.id}`,
              order,
              kind: 'thinking',
              turn,
              time: ts,
              text: txt,
              src
            }
          });
          continue;
        }

        if (typ === 'tool') {
          const st = d.state && typeof d.state === 'object' ? d.state : {};
          const name = d.tool || d.name || 'Tool';
          const inp = (st.input && typeof st.input === 'object') ? st.input : {};
          const status = (st.status === 'pending' || st.status === 'running') ? 'pending'
            : (st.status === 'error' ? 'error' : 'ok');
          const outRaw = typeof st.output === 'string'
            ? st.output
            : (typeof st.error === 'string' ? st.error : (st.output ? JSON.stringify(st.output, null, 2) : ''));
          const pv = truncatePreview(outRaw, { chars: 2000, lines: 40 });
          const rawFile = inp.filePath || inp.file_path || inp.path || '';
          const durationMs = (st.time?.end && st.time?.start && st.time.end >= st.time.start)
            ? (st.time.end - st.time.start)
            : undefined;
          const item = {
            id: `oc:${p.id}`,
            order,
            kind: 'tool',
            turn,
            time: parseTsMs(st.time?.start) || ts,
            src,
            tool: {
              callId: d.callID || p.id,
              name,
              kind: toolKind(name),
              title: st.title || toolTitle(name, inp, cwd),
              subtitle: toolSubtitle(name, inp),
              status,
              input: truncateInputStrings(inp, 4096),
              ...(rawFile ? { file: relPath(rawFile, cwd, homeDir) } : {}),
              ...(pv.text ? {
                preview: pv.text,
                resultBytes: pv.bytes,
                resultLines: pv.lines,
                truncated: pv.truncated
              } : {}),
              ...(durationMs !== undefined ? { durationMs } : {})
            }
          };
          ops.push({ op: 'upsert', item });
          const imgs = extractImagePaths(outRaw, homeDir, cwd);
          if (imgs.length) {
            ops.push({
              op: 'image-paths',
              itemId: item.id,
              target: 'tool',
              paths: imgs,
              origin: 'output-path',
              source: item.tool.title || item.tool.name,
              time: ts
            });
          }
          continue;
        }

        if (typ === 'patch') {
          const patchRaw = typeof d.patch === 'string' ? d.patch : (typeof d.diff === 'string' ? d.diff : '');
          const parsed = patchRaw ? parseApplyPatch(patchRaw) : null;
          const filesList = Array.isArray(d.files) ? d.files : [];
          const primary = parsed?.primaryFile || filesList[0] || '';
          const item = {
            id: `oc:${p.id}`,
            order,
            kind: 'tool',
            turn,
            time: ts,
            src,
            tool: {
              callId: p.id,
              name: 'patch',
              kind: 'edit',
              title: primary ? relPath(primary, cwd, homeDir) : 'Patch',
              subtitle: filesList.length > 1 ? `${filesList.length} Dateien` : '',
              status: 'ok',
              ...(primary ? { file: relPath(primary, cwd, homeDir) } : {}),
              ...(parsed?.hunks?.length ? { diff: parsed.hunks, ...(parsed.stat ? { stat: parsed.stat } : {}) } : {}),
              ...(filesList.length && !parsed?.hunks?.length ? { preview: filesList.join('\n') } : {})
            }
          };
          ops.push({ op: 'upsert', item });
          continue;
        }

        if (typ === 'file') {
          const fp = d.url?.startsWith('file://') ? decodeURIComponent(new URL(d.url).pathname) : (d.path || d.filename || '');
          if (fp && (String(d.mime || '').startsWith('image/') || IMAGE_EXT_RE.test(fp))) {
            const item = {
              id: `oc:${p.id}`,
              order,
              kind: 'media',
              turn,
              time: ts,
              text: d.filename || path.basename(fp),
              src
            };
            ops.push({ op: 'upsert', item });
            ops.push({ op: 'image-paths', itemId: item.id, target: 'item', paths: [fp], origin: 'tool-result', time: ts });
          }
          continue;
        }

        if (!seenUnknown.has(typ)) {
          seenUnknown.add(typ);
          onUnknownType?.(typ);
        }
      }

      return ops;
    }

    function getState() {
      const entries = [...partSeen.entries()].slice(-1500);
      return {
        lastMsgUpdated,
        lastPartUpdated,
        lastModel,
        partSeen: entries
      };
    }

    function restoreState(st) {
      if (!st || typeof st !== 'object') return;
      if (Number.isFinite(st.lastMsgUpdated)) lastMsgUpdated = st.lastMsgUpdated;
      if (Number.isFinite(st.lastPartUpdated)) lastPartUpdated = st.lastPartUpdated;
      if (st.lastModel) lastModel = st.lastModel;
      partSeen.clear();
      if (Array.isArray(st.partSeen)) {
        for (const [k, v] of st.partSeen) {
          if (k) partSeen.set(k, v);
        }
      }
    }

    function close() {
      msgCache.clear();
      partSeen.clear();
      msgTurnMap.clear();
    }

    return { poll, getState, restoreState, close };
  },

  async loadFull(dbPath, item) {
    const dbFile = item?.src?.dbPath || dbPath;
    if (!dbFile || !item?.src?.partId) return item;
    let row = null;
    try {
      row = await withReadOnlyDb(dbFile, db => {
        const part = db.prepare('SELECT id, message_id, time_created, time_updated, data FROM part WHERE id = ?').get(item.src.partId);
        const msg = item.src.messageId
          ? db.prepare('SELECT id, time_created, time_updated, data FROM message WHERE id = ?').get(item.src.messageId)
          : null;
        return { part, msg };
      });
    } catch {
      return item;
    }
    if (!row?.part) return item;

    const pd = safeJson(row.part.data);
    const out = { ...item };
    let fullTruncated = false;

    if (item.kind === 'tool' && item.tool && pd.type === 'tool') {
      const st = pd.state && typeof pd.state === 'object' ? pd.state : {};
      const outRaw = typeof st.output === 'string'
        ? st.output
        : (typeof st.error === 'string' ? st.error : (st.output ? JSON.stringify(st.output, null, 2) : ''));
      const cap = capText(outRaw);
      out.tool = {
        ...item.tool,
        ...(st.input ? { input: st.input } : {}),
        ...(cap.text ? { fullOutput: cap.text } : {})
      };
      if (cap.truncated) fullTruncated = true;
    } else if (item.kind === 'assistant' || item.kind === 'user' || item.kind === 'thinking') {
      const cap = capText(pd.text || item.text || '');
      out.fullText = cap.text;
      if (cap.truncated) fullTruncated = true;
    }

    const rawCap = capText(JSON.stringify({ part: pd, ...(row.msg ? { message: safeJson(row.msg.data) } : {}) }, null, 2));
    out.raw = rawCap.text;
    out.fullTruncated = fullTruncated || rawCap.truncated;
    return out;
  }
};
