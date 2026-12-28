import fs from 'node:fs';
import path from 'node:path';
import { parseAttachmentBlock } from './adapters/common.mjs';

export function normalizeForMatch(text) {
  const { cleanText } = parseAttachmentBlock(String(text ?? ''));
  return cleanText.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export function createOutbox({
  stateDir,
  onChange = null,
  sendFn = null,
  nowFn = Date.now,
  failTimeoutMs = 90000,
  fallbackWindowMs = 60000,
  checkIntervalMs = 10000
} = {}) {
  const filePath = stateDir ? path.join(stateDir, 'outbox.json') : null;
  // sessionId -> Map<clientMsgId, entry>
  const bySession = new Map();
  const draining = new Set();

  function getSessionMap(sessionId) {
    let m = bySession.get(sessionId);
    if (!m) {
      m = new Map();
      bySession.set(sessionId, m);
    }
    return m;
  }

  function clonePublic(e) {
    return {
      clientMsgId: e.clientMsgId,
      text: e.text,
      attachments: Array.isArray(e.attachments) ? e.attachments : [],
      created: e.created,
      sentAt: e.sentAt || 0,
      state: e.state,
      ...(e.accepted && e.state === 'sent' ? { accepted: true } : {}),
      ...(e.error ? { error: e.error } : {})
    };
  }

  function list(sessionId) {
    const m = bySession.get(sessionId);
    if (!m || !m.size) return [];
    return [...m.values()]
      .sort((a, b) => (a.created || 0) - (b.created || 0))
      .map(clonePublic);
  }

  function saveSync() {
    if (!filePath) return;
    try {
      const flat = [];
      for (const m of bySession.values()) {
        for (const e of m.values()) {
          if (e.state === 'delivered') continue;
          flat.push(e);
        }
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath + '.tmp', JSON.stringify(flat), { mode: 0o600 });
      fs.renameSync(filePath + '.tmp', filePath);
    } catch {}
  }

  function loadSync() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(raw)) return;
      let changed = false;
      for (const row of raw) {
        if (!row || !row.sessionId || !row.clientMsgId) continue;
        if (row.state === 'delivered') { changed = true; continue; }
        const entry = {
          sessionId: String(row.sessionId),
          clientMsgId: String(row.clientMsgId),
          text: String(row.text || ''),
          attachments: Array.isArray(row.attachments) ? row.attachments : [],
          created: Number(row.created) || nowFn(),
          sentAt: Number(row.sentAt) || 0,
          accepted: !!row.accepted,
          state: row.state === 'sending' ? 'failed' : (row.state || 'queued'),
          error: row.state === 'sending' ? 'Server neu gestartet' : String(row.error || '')
        };
        if (row.state === 'sending') changed = true;
        getSessionMap(entry.sessionId).set(entry.clientMsgId, entry);
      }
      if (changed) saveSync();
    } catch {}
  }

  loadSync();

  function notify(sessionId) {
    saveSync();
    try { onChange?.(sessionId, list(sessionId)); } catch {}
  }

  function hasQueued(sessionId) {
    const m = bySession.get(sessionId);
    if (!m) return false;
    for (const e of m.values()) {
      if (e.state === 'queued') return true;
    }
    return false;
  }

  /** Wartet noch etwas, das mit dem Ende der Sitzung verloren wäre? */
  function hasOpen(sessionId) {
    for (const e of bySession.get(sessionId)?.values() || []) {
      if (e.state === 'queued' || (e.state === 'sent' && e.accepted)) return true;
    }
    return false;
  }

  function enqueue(sessionId, { clientMsgId, text, attachments = [], state = 'queued' }) {
    if (!sessionId || !clientMsgId) return null;
    const m = getSessionMap(sessionId);
    const existing = m.get(clientMsgId);
    if (existing) return clonePublic(existing);
    const now = nowFn();
    const entry = {
      sessionId,
      clientMsgId: String(clientMsgId),
      text: String(text || ''),
      attachments: Array.isArray(attachments) ? attachments : [],
      created: now,
      sentAt: state === 'sent' || state === 'sending' ? now : 0,
      state,
      error: ''
    };
    m.set(entry.clientMsgId, entry);
    notify(sessionId);
    return clonePublic(entry);
  }

  function updateState(sessionId, clientMsgId, patch) {
    const m = bySession.get(sessionId);
    const entry = m?.get(clientMsgId);
    if (!entry) return null;
    Object.assign(entry, patch);
    notify(sessionId);
    return clonePublic(entry);
  }

  function markSending(sessionId, clientMsgId) {
    return updateState(sessionId, clientMsgId, { state: 'sending', sentAt: nowFn(), error: '' });
  }

  function markSent(sessionId, clientMsgId) {
    return updateState(sessionId, clientMsgId, { state: 'sent', sentAt: nowFn(), error: '' });
  }

  function markFailed(sessionId, clientMsgId, errorMsg = 'Fehlgeschlagen') {
    return updateState(sessionId, clientMsgId, { state: 'failed', error: String(errorMsg || 'Fehlgeschlagen') });
  }

  function markDelivered(sessionId, clientMsgId) {
    const m = bySession.get(sessionId);
    if (!m || !m.has(clientMsgId)) return false;
    m.delete(clientMsgId);
    if (!m.size) bySession.delete(sessionId);
    notify(sessionId);
    return true;
  }

  function withdraw(sessionId, clientMsgId) {
    const m = bySession.get(sessionId);
    const entry = m?.get(clientMsgId);
    if (!entry) return null;
    if (entry.state !== 'queued' && entry.state !== 'failed') return null;
    m.delete(clientMsgId);
    if (!m.size) bySession.delete(sessionId);
    notify(sessionId);
    return { ok: true, entry: clonePublic(entry) };
  }

  function attachmentNamesOverlap(entryAtts = [], item) {
    const entryPaths = (entryAtts || []).map(a => path.basename(a?.path || a?.name || '')).filter(Boolean);
    if (!entryPaths.length) return false;
    const itemPaths = new Set([
      ...(item?.meta?.attachments || []).map(a => path.basename(a?.path || '')),
      ...(item?.media || []).map(m => path.basename(m?.path || ''))
    ].filter(Boolean));
    return entryPaths.some(n => itemPaths.has(n));
  }

  function onUserItem(sessionId, item) {
    const m = bySession.get(sessionId);
    if (!m || !m.size || !item) return false;
    const candidates = [...m.values()]
      .filter(e => e.state === 'sent' || e.state === 'sending')
      .sort((a, b) => (a.created || 0) - (b.created || 0));

    const cleanItem = normalizeForMatch(item.text || '');
    for (const e of candidates) {
      const cleanEntry = normalizeForMatch(e.text);
      if (cleanEntry && cleanEntry === cleanItem) {
        return markDelivered(sessionId, e.clientMsgId);
      }
      if (!cleanEntry && !cleanItem && attachmentNamesOverlap(e.attachments, item)) {
        return markDelivered(sessionId, e.clientMsgId);
      }
    }

    // Schon als „nicht bestätigt“ gemeldet, aber doch angekommen: Dann darf niemand sie ein zweites Mal schicken.
    if (cleanItem) {
      for (const e of m.values()) {
        if (e.state === 'failed' && e.sentAt && normalizeForMatch(e.text) === cleanItem) return markDelivered(sessionId, e.clientMsgId);
      }
    }

    const now = nowFn();
    if (candidates.length === 1) {
      const only = candidates[0];
      const refTime = only.sentAt || only.created || 0;
      if (now - refTime <= fallbackWindowMs) {
        return markDelivered(sessionId, only.clientMsgId);
      }
    }
    return false;
  }

  function onQueueOperation(sessionId, op) {
    const m = bySession.get(sessionId);
    if (!m || !m.size || !op) return false;
    const candidates = [...m.values()]
      .filter(e => e.state === 'sent' || e.state === 'sending')
      .sort((a, b) => (a.created || 0) - (b.created || 0));
    if (!candidates.length) return false;
    const needle = normalizeForMatch(op.content || '');
    const target = (needle && candidates.find(e => normalizeForMatch(e.text) === needle)) || candidates[0];
    if (!target) return false;
    target.sentAt = nowFn();
    // Steht in der Warteschlange des Agenten selbst: Das kann lange dauern und ist kein Fehler.
    target.accepted = op.operation === 'enqueue' || !op.operation;
    notify(sessionId);
    return true;
  }

  async function drainOnIdle(sessionId, { isEnded = false, hasInteraction = false } = {}) {
    const m = bySession.get(sessionId);
    if (!m || !m.size) return { drained: false };
    const queued = [...m.values()]
      .filter(e => e.state === 'queued')
      .sort((a, b) => (a.created || 0) - (b.created || 0));

    if (isEnded) {
      const lost = [...m.values()].filter(e => e.state === 'queued' || (e.state === 'sent' && e.accepted));
      if (!lost.length) return { drained: false };
      for (const e of lost) {
        e.state = 'failed';
        e.error = 'Sitzung beendet';
      }
      notify(sessionId);
      return { drained: false, failed: true };
    }
    if (!queued.length) return { drained: false };

    if (hasInteraction || draining.has(sessionId)) {
      return { drained: false, blocked: true };
    }

    for (const e of m.values()) {
      if (e.state === 'sending') return { drained: false, busy: true };
    }

    const next = queued[0];
    if (!sendFn) return { drained: false };
    draining.add(sessionId);
    try {
      markSending(sessionId, next.clientMsgId);
      const res = await sendFn(sessionId, clonePublic(next));
      if (res?.immediateDeliver) {
        markDelivered(sessionId, next.clientMsgId);
      } else if (m.has(next.clientMsgId)) {
        markSent(sessionId, next.clientMsgId);
      }
      return { drained: true, clientMsgId: next.clientMsgId };
    } catch (err) {
      if (m.has(next.clientMsgId)) {
        markFailed(sessionId, next.clientMsgId, err?.message || 'Senden fehlgeschlagen');
      }
      return { drained: false, error: err?.message };
    } finally {
      draining.delete(sessionId);
    }
  }

  function checkTimeouts(now = nowFn()) {
    const touched = new Set();
    for (const [sid, m] of bySession) {
      for (const e of m.values()) {
        if ((e.state === 'sent' && !e.accepted) || e.state === 'sending') {
          const refTime = e.sentAt || e.created || 0;
          if (now - refTime > failTimeoutMs) {
            e.state = 'failed';
            e.error = 'Keine Zustellbestätigung nach 90 s';
            touched.add(sid);
          }
        }
      }
    }
    if (touched.size) {
      saveSync();
      for (const sid of touched) {
        try { onChange?.(sid, list(sid)); } catch {}
      }
    }
    return touched.size;
  }

  function clearSession(sessionId) {
    if (!bySession.has(sessionId)) return;
    bySession.delete(sessionId);
    saveSync();
  }

  let timer = null;
  if (checkIntervalMs > 0) {
    timer = setInterval(() => checkTimeouts(nowFn()), checkIntervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    saveSync();
  }

  return {
    list,
    hasQueued,
    hasOpen,
    enqueue,
    markSending,
    markSent,
    markDelivered,
    markFailed,
    withdraw,
    onUserItem,
    onQueueOperation,
    drainOnIdle,
    checkTimeouts,
    clearSession,
    stop
  };
}
